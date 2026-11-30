"""Talks to the Gemini API (REST) and turns its answer into the project's JSON structure.

The API key and model name come ONLY from environment variables (.env).
Nothing in this file is sent to the browser.
"""

import json
import math
import os
import re
import socket
import time
import urllib.error
import urllib.request
from pathlib import Path

API_BASE = "https://generativelanguage.googleapis.com/v1beta"
REQUEST_TIMEOUT_SECONDS = 120
RETRY_DELAY_SECONDS = 3
MAX_RETRIES_PER_GENERATION = 1  # one 429 retry in total, never more

# Short text = one request. Longer text = up to 3 parts + 1 combine request.
SINGLE_REQUEST_CHARS = 15_000
MAX_PARTS = 3

PROMPTS_DIR = Path(__file__).resolve().parent / "templates" / "static" / "prompts"
DEFAULT_PROMPT_VERSION = "v3"
COMBINE_PROMPT_FILE = "combine.md"

STYLE_INSTRUCTIONS = {
    "simple": "Write in plain, simple language that a first-year student can follow.",
    "exam": "Write exam-focused notes: stress definitions, differences, steps and likely exam questions.",
    "detailed": "Write detailed notes that keep important technical terms and reasoning.",
}
SUMMARY_COUNTS = {"short": 3, "medium": 5, "detailed": 8}

REQUIRED_KEYS = ("notes", "summary", "key_takeaways", "glossary", "qa", "not_found")
# section name -> extra required field (besides text, quote, location)
FLAT_SECTIONS = {"summary": None, "key_takeaways": None, "glossary": "term", "qa": "question"}
MAX_TEXT_FIELD = 2000
MAX_LOCATION_LENGTH = 100
MAX_ITEMS_PER_SECTION = 30
MAX_NOT_FOUND = 10

# A location tag on its own line, e.g. [[Page 3]]
TAG_LINE = re.compile(r"^\[\[[^\]\n]{1,100}\]\][ \t]*$", re.MULTILINE)


class GeminiError(Exception):
    """A problem we can explain to the user. `message` is safe to show in the browser.

    fatal=True means retrying or continuing is pointless (bad key, bad model, ...).
    """

    def __init__(self, message: str, status: int = 502, fatal: bool = False):
        super().__init__(message)
        self.message = message
        self.status = status
        self.fatal = fatal


# ---------------------------------------------------------------------------
# Configuration and prompts
# ---------------------------------------------------------------------------
def get_config():
    """Return (api_key, model). Raises a friendly error if either is missing."""
    api_key = (os.getenv("GEMINI_API_KEY") or "").strip()
    if not api_key:
        raise GeminiError("Gemini is not set up yet. Add GEMINI_API_KEY to your .env file.", 503, fatal=True)
    model = (os.getenv("GEMINI_MODEL") or "").strip()
    if not model:
        raise GeminiError("No Gemini model is configured. Add GEMINI_MODEL to your .env file.", 503, fatal=True)
    return api_key, model


def get_prompt_version() -> str:
    version = (os.getenv("PROMPT_VERSION") or "").strip() or DEFAULT_PROMPT_VERSION
    if not re.fullmatch(r"v[0-9]+", version):  # also blocks path tricks like ../x
        raise GeminiError("PROMPT_VERSION must look like v3.", 500, fatal=True)
    return version


def load_prompt(file_name: str) -> str:
    path = PROMPTS_DIR / file_name
    if not path.is_file():
        raise GeminiError(f"The prompt file {file_name} is missing.", 500, fatal=True)
    return path.read_text(encoding="utf-8")


def build_system_prompt(options: dict, file_name: str) -> str:
    return (
        load_prompt(file_name)
        .replace("{style_instruction}", STYLE_INSTRUCTIONS[options["style"]])
        .replace("{summary_count}", str(SUMMARY_COUNTS[options["summary_length"]]))
    )


def build_user_message(text: str) -> str:
    # Strip any <source_text> tag inside the material so it cannot close our data block.
    cleaned = re.sub(r"</?\s*source_text\s*>", "", text, flags=re.IGNORECASE)
    return f"<source_text>\n{cleaned}\n</source_text>"


def build_request_body(system_prompt: str, user_message: str) -> dict:
    return {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": [{"role": "user", "parts": [{"text": user_message}]}],
        "generationConfig": {"responseMimeType": "application/json", "temperature": 0.2},
    }


# ---------------------------------------------------------------------------
# Talking to Gemini
# ---------------------------------------------------------------------------
def error_for_http_status(status: int, body: str, model: str) -> GeminiError:
    """Turn an HTTP error from Gemini into a friendly message (no raw details)."""
    lowered = body.lower()
    if status in (401, 403) or (status == 400 and "api key" in lowered):
        return GeminiError("The Gemini API key was rejected. Check GEMINI_API_KEY and try again.", 500, fatal=True)
    if status == 404:
        return GeminiError(f"The model '{model}' was not found. Check GEMINI_MODEL.", 500, fatal=True)
    if status == 429:
        return GeminiError("The AI service is busy or the free limit was reached. Wait a minute and try again.", 429)
    if status >= 500:
        return GeminiError("The AI service is having trouble right now. Please try again shortly.", 502)
    return GeminiError("The AI service could not process this request.", 502)


def _post_json(url: str, headers: dict, payload: dict, timeout: int) -> dict:
    """Send one HTTP POST and return the parsed JSON answer. Tests replace this function."""
    data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers=headers, method="POST")
    model = url.rsplit("/models/", 1)[-1].split(":")[0]
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", errors="replace")
        raise error_for_http_status(error.code, body, model) from None
    except (socket.timeout, TimeoutError):
        raise GeminiError("The AI took too long to answer. Try again with a shorter text.", 504) from None
    except urllib.error.URLError as error:
        if isinstance(error.reason, (socket.timeout, TimeoutError)):
            raise GeminiError("The AI took too long to answer. Try again with a shorter text.", 504) from None
        raise GeminiError("Could not reach the AI service. Check your internet connection.", 502) from None
    except ValueError:
        raise GeminiError("The AI service sent an unreadable reply. Please try again.", 502) from None


def call_gemini(api_key: str, model: str, system_prompt: str, user_message: str, ctx: dict) -> dict:
    """One Gemini call. A 429 is retried once (shared across the whole generation)."""
    url = f"{API_BASE}/models/{model}:generateContent"
    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
    body = build_request_body(system_prompt, user_message)
    while True:
        try:
            return _post_json(url, headers, body, REQUEST_TIMEOUT_SECONDS)
        except GeminiError as error:
            if error.status == 429 and ctx["retries_left"] > 0:
                ctx["retries_left"] -= 1
                time.sleep(RETRY_DELAY_SECONDS)
                continue
            raise


# ---------------------------------------------------------------------------
# Reading and checking the answer
# ---------------------------------------------------------------------------
def _unexpected() -> GeminiError:
    return GeminiError("The AI answered in an unexpected structure. Please try again.", 502)


def extract_answer_text(response) -> str:
    if not isinstance(response, dict):
        raise _unexpected()
    feedback = response.get("promptFeedback") or {}
    candidates = response.get("candidates") or []
    if feedback.get("blockReason") or not candidates:
        raise GeminiError("The AI declined to process this material. Try different text.", 422)
    parts = (candidates[0].get("content") or {}).get("parts") or []
    text = "".join(part.get("text", "") for part in parts if isinstance(part, dict))
    if not text.strip():
        raise GeminiError("The AI returned an empty answer. Please try again.", 502)
    return text


def parse_json_text(text: str):
    """Parse JSON safely (never eval). Tolerates a ```json fence around it."""
    cleaned = text.strip()
    fenced = re.match(r"^```(?:json)?\s*(.*?)\s*```$", cleaned, flags=re.DOTALL | re.IGNORECASE)
    if fenced:
        cleaned = fenced.group(1)
    return json.loads(cleaned)


def _clean(value) -> str:
    return value.strip()[:MAX_TEXT_FIELD] if isinstance(value, str) else ""


def _normalize_item(raw, extra_key):
    """Keep text/quote/location. A missing quote or location is kept as "" so the
    browser can flag it; only items without any text are dropped."""
    if not isinstance(raw, dict):
        return None
    text = _clean(raw.get("text"))
    if not text:
        return None
    item = {}
    if extra_key:
        label = _clean(raw.get(extra_key))
        if not label:
            return None
        item[extra_key] = label
    item["text"] = text
    item["quote"] = _clean(raw.get("quote"))
    item["location"] = _clean(raw.get("location"))[:MAX_LOCATION_LENGTH]
    return item


def normalize_response(data) -> dict:
    """Check the structure and return a clean copy. Raises GeminiError with a friendly message."""
    if not isinstance(data, dict):
        raise _unexpected()
    missing = [key for key in REQUIRED_KEYS if key not in data]
    if missing:
        raise GeminiError(f"The AI's answer was incomplete (missing: {', '.join(missing)}). Please try again.", 502)

    if not isinstance(data["notes"], list):
        raise _unexpected()
    notes = []
    for raw_note in data["notes"][:MAX_ITEMS_PER_SECTION]:
        if not isinstance(raw_note, dict) or not isinstance(raw_note.get("points"), list):
            raise _unexpected()
        points = [_normalize_item(p, None) for p in raw_note["points"][:MAX_ITEMS_PER_SECTION]]
        points = [p for p in points if p]
        if points:
            notes.append({"heading": _clean(raw_note.get("heading")) or "Notes", "points": points})

    result = {"notes": notes}
    for section, extra_key in FLAT_SECTIONS.items():
        raw_items = data[section]
        if not isinstance(raw_items, list):
            raise _unexpected()
        items = [_normalize_item(raw, extra_key) for raw in raw_items[:MAX_ITEMS_PER_SECTION]]
        result[section] = [item for item in items if item]

    if not isinstance(data["not_found"], list):
        raise _unexpected()
    result["not_found"] = [_clean(entry) for entry in data["not_found"] if _clean(entry)][:MAX_NOT_FOUND]

    has_content = any(result[key] for key in ("notes", "summary", "key_takeaways", "glossary", "qa"))
    if not has_content and not result["not_found"]:
        raise GeminiError("The AI returned an empty answer. Try a longer or clearer text.", 502)
    return result


def parse_answer(response) -> dict:
    text = extract_answer_text(response)
    try:
        data = parse_json_text(text)
    except ValueError:
        raise GeminiError("The AI answered in an invalid format. Please try again.", 502) from None
    return normalize_response(data)


# ---------------------------------------------------------------------------
# Long documents: split -> generate each part -> combine
# ---------------------------------------------------------------------------
def _find_cut(text: str, ideal: int, window: int) -> int:
    """Find a good place to cut near `ideal`: a location tag line, then a blank line,
    then a line break, then a space."""
    low, high = max(1, ideal - window), min(len(text) - 1, ideal + window)
    candidate_groups = (
        [m.start() for m in TAG_LINE.finditer(text)],
        [m.end() for m in re.finditer(r"\n\s*\n", text)],
        [m.end() for m in re.finditer(r"\n", text)],
        [m.end() for m in re.finditer(r" ", text)],
    )
    for positions in candidate_groups:
        inside = [p for p in positions if low <= p <= high]
        if inside:
            return min(inside, key=lambda p: abs(p - ideal))
    return ideal


def _last_tag_before(text: str, position: int):
    matches = list(TAG_LINE.finditer(text, 0, position))
    return matches[-1].group(0).strip() if matches else None


def split_into_chunks(text: str) -> list:
    """Short text -> [text]. Long text -> 2 or 3 parts.

    A part that starts in the middle of a page/slide/section gets the last location
    tag in front of it, so the AI still knows where its first sentences came from.
    """
    text = text.strip()
    if len(text) <= SINGLE_REQUEST_CHARS:
        return [text]
    parts_needed = min(MAX_PARTS, math.ceil(len(text) / SINGLE_REQUEST_CHARS))
    window = max(200, len(text) // (parts_needed * 8))
    cuts = []
    previous = 0
    for k in range(1, parts_needed):
        ideal = round(len(text) * k / parts_needed)
        cut = _find_cut(text, ideal, window)
        if cut <= previous:
            cut = ideal
        cuts.append(cut)
        previous = cut

    bounds = [0] + cuts + [len(text)]
    chunks = []
    for start, end in zip(bounds, bounds[1:]):
        piece = text[start:end].strip()
        if not piece:
            continue
        if start > 0 and not piece.startswith("[["):
            tag = _last_tag_before(text, start)
            if tag:
                piece = tag + "\n" + piece
        chunks.append(piece)
    return chunks


def _norm(value: str) -> str:
    return " ".join(str(value).lower().split())


def _iter_items(result: dict):
    for note in result["notes"]:
        for point in note["points"]:
            yield point
    for section in FLAT_SECTIONS:
        for item in result[section]:
            yield item


def _dedupe_key(section: str, item: dict) -> str:
    if section == "glossary":
        return _norm(item.get("term", ""))
    if section == "qa":
        return _norm(item.get("question", ""))
    return _norm(item.get("quote") or item.get("text", ""))


def merge_results(results: list, options: dict) -> dict:
    """Plain Python merge with duplicate removal. Used if the combine request fails."""
    merged = {"notes": [], "summary": [], "key_takeaways": [], "glossary": [], "qa": [], "not_found": []}
    seen = {key: set() for key in ("notes", "summary", "key_takeaways", "glossary", "qa", "not_found")}
    groups = {}
    for result in results:
        for note in result["notes"]:
            key = _norm(note["heading"])
            group = groups.get(key)
            if group is None:
                group = {"heading": note["heading"], "points": []}
                groups[key] = group
                merged["notes"].append(group)
            for point in note["points"]:
                k = _dedupe_key("notes", point)
                if k not in seen["notes"]:
                    seen["notes"].add(k)
                    group["points"].append(point)
        for section in FLAT_SECTIONS:
            for item in result[section]:
                k = _dedupe_key(section, item)
                if k not in seen[section]:
                    seen[section].add(k)
                    merged[section].append(item)
        for entry in result["not_found"]:
            if _norm(entry) not in seen["not_found"]:
                seen["not_found"].add(_norm(entry))
                merged["not_found"].append(entry)
    merged["summary"] = merged["summary"][: SUMMARY_COUNTS[options["summary_length"]]]
    merged["not_found"] = merged["not_found"][:MAX_NOT_FOUND]
    return merged


def _quotes_are_known(combined: dict, results: list) -> bool:
    """The combine step may only reuse quotes that already exist in the part results."""
    known = {_norm(item["quote"]) for result in results for item in _iter_items(result)}
    return all(_norm(item["quote"]) in known for item in _iter_items(combined))


def _combine(results: list, options: dict, api_key: str, model: str, ctx: dict) -> dict:
    try:
        system_prompt = build_system_prompt(options, COMBINE_PROMPT_FILE)
        user_message = "<parts_json>\n" + json.dumps(results, ensure_ascii=False) + "\n</parts_json>"
        combined = parse_answer(call_gemini(api_key, model, system_prompt, user_message, ctx))
    except GeminiError:
        return merge_results(results, options)
    if not _quotes_are_known(combined, results):
        return merge_results(results, options)
    combined["summary"] = combined["summary"][: SUMMARY_COUNTS[options["summary_length"]]]
    return combined


def _generate_part(chunk: str, api_key: str, model: str, system_prompt: str, ctx: dict) -> dict:
    response = call_gemini(api_key, model, system_prompt, build_user_message(chunk), ctx)
    return parse_answer(response)


def generate(text: str, options: dict) -> dict:
    """Ask Gemini for the five outputs. Raises GeminiError with a friendly message.

    Gemini calls per generation: 1 for short text; at most 3 parts + 1 combine for long text.
    """
    api_key, model = get_config()
    system_prompt = build_system_prompt(options, f"{get_prompt_version()}.md")
    chunks = split_into_chunks(text)
    ctx = {"retries_left": MAX_RETRIES_PER_GENERATION}

    if len(chunks) == 1:
        return _generate_part(chunks[0], api_key, model, system_prompt, ctx)

    results, failures = [], []
    for number, chunk in enumerate(chunks, start=1):
        try:
            results.append(_generate_part(chunk, api_key, model, system_prompt, ctx))
        except GeminiError as error:
            if error.fatal:
                raise
            failures.append((number, error))

    if not results:
        raise failures[0][1]

    merged = results[0] if len(results) == 1 else _combine(results, options, api_key, model, ctx)
    if failures:
        warnings = [
            f"Incomplete: part {number} of {len(chunks)} could not be processed ({error.message}), "
            "so some of the material is missing from these notes."
            for number, error in failures
        ]
        merged["not_found"] = (warnings + merged["not_found"])[:MAX_NOT_FOUND]
    return merged