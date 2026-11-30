"""AI Notes Generation Assistant - Flask backend.

MOCK_MODE=true  -> returns built-in sample data (no API key needed).
MOCK_MODE=false -> calls the Gemini API through gemini_service.py.
"""

import copy
import math
import os
import time
from collections import defaultdict, deque
from pathlib import Path

from flask import Flask, abort, jsonify, render_template, request, send_from_directory

import gemini_service
from gemini_service import GeminiError

# Load variables from the .env file (if python-dotenv is installed).
try:
    from dotenv import load_dotenv

    load_dotenv()
except ImportError:
    pass


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------
MAX_TEXT_LENGTH = 45_000
VALID_STYLES = {"simple", "exam", "detailed"}
VALID_SUMMARY_LENGTHS = {"short", "medium", "detailed"}
MOCK_SUMMARY_COUNT = {"short": 2, "medium": 3, "detailed": 4}

# Simple in-memory rate limit: 6 requests per 120 seconds per IP address.
# Limitation: it lives in this one Python process, so it resets when the server
# restarts and is NOT shared between several server copies. It is fine for local
# development but is not production-grade protection.
RATE_LIMIT_REQUESTS = 6
RATE_LIMIT_WINDOW_SECONDS = 120
_request_log = defaultdict(deque)

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "templates" / "static"
# Only these sub-folders can be opened from the browser. tests, prompts,
# reports and the README stay private.
PUBLIC_STATIC_FOLDERS = {"css", "js", "assets"}

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = 1 * 1024 * 1024  # reject bodies over 1 MB


# ---------------------------------------------------------------------------
# Sample data for the "Load sample text" button AND for mock mode.
# Every quote and location below is copied exactly from SAMPLE_TEXT.
# ---------------------------------------------------------------------------
SAMPLE_TEXT = (
    "[[Page 1]]\n"
    "An operating system is system software that manages computer hardware and "
    "provides services for application programs. A process is a program in "
    "execution, and it needs resources such as CPU time, memory and "
    "input/output devices.\n\n"
    "[[Page 2]]\n"
    "A thread is the smallest unit of execution within a process. Threads of "
    "the same process share code, data and open files, but each thread has its "
    "own stack and registers. Because of this sharing, creating a thread is "
    "cheaper than creating a new process.\n\n"
    "[[Page 3]]\n"
    "CPU scheduling decides which process in the ready queue gets the CPU next. "
    "In Round Robin scheduling, each process receives a fixed time slice called "
    "a time quantum, and then the CPU moves to the next process.\n\n"
    "[[Page 4]]\n"
    "A deadlock occurs when a set of processes are each waiting for a resource "
    "held by another process in the set, so none of them can proceed."
)

DEADLOCK_QUOTE = "a set of processes are each waiting for a resource held by another process in the set"

MOCK_RESPONSE = {
    "notes": [
        {
            "heading": "Operating systems and processes",
            "points": [
                {
                    "text": "An operating system manages the hardware and gives services to programs.",
                    "quote": "system software that manages computer hardware",
                    "location": "[[Page 1]]",
                },
                {
                    "text": "A process is a running program that needs resources like CPU time and memory.",
                    "quote": "A process is a program in execution",
                    "location": "[[Page 1]]",
                },
            ],
        },
        {
            "heading": "Threads",
            "points": [
                {
                    "text": "A thread is the smallest unit of execution inside a process.",
                    "quote": "A thread is the smallest unit of execution within a process",
                    "location": "[[Page 2]]",
                },
                {
                    "text": "Threads of one process share code, data and open files, but each has its own stack.",
                    "quote": "Threads of the same process share code, data and open files",
                    "location": "[[Page 2]]",
                },
            ],
        },
        {
            "heading": "CPU scheduling",
            "points": [
                {
                    "text": "Round Robin gives each process a fixed time slice called a time quantum.",
                    "quote": "each process receives a fixed time slice called a time quantum",
                    "location": "[[Page 3]]",
                },
            ],
        },
    ],
    "summary": [
        {
            "text": "A process is a running program that needs resources.",
            "quote": "it needs resources such as CPU time, memory and input/output devices",
            "location": "[[Page 1]]",
        },
        {
            "text": "Threads are cheaper to create than processes.",
            "quote": "creating a thread is cheaper than creating a new process",
            "location": "[[Page 2]]",
        },
        {
            "text": "CPU scheduling chooses which process runs next.",
            "quote": "CPU scheduling decides which process in the ready queue gets the CPU next",
            "location": "[[Page 3]]",
        },
        {
            "text": "A deadlock leaves processes waiting on each other.",
            "quote": DEADLOCK_QUOTE,
            "location": "[[Page 4]]",
        },
    ],
    "key_takeaways": [
        {
            "text": "Threads share memory with their process, so they are cheap to create.",
            "quote": "creating a thread is cheaper than creating a new process",
            "location": "[[Page 2]]",
        },
        {
            "text": "In Round Robin, the CPU moves on when a process uses up its time quantum.",
            "quote": "and then the CPU moves to the next process",
            "location": "[[Page 3]]",
        },
        {
            "text": "In a deadlock, none of the waiting processes can continue.",
            "quote": "so none of them can proceed",
            "location": "[[Page 4]]",
        },
    ],
    "glossary": [
        {
            "term": "Process",
            "text": "A program that is currently running.",
            "quote": "A process is a program in execution",
            "location": "[[Page 1]]",
        },
        {
            "term": "Thread",
            "text": "The smallest unit of execution within a process.",
            "quote": "the smallest unit of execution within a process",
            "location": "[[Page 2]]",
        },
        {
            "term": "Deadlock",
            "text": "A state where processes wait on each other and none can continue.",
            "quote": DEADLOCK_QUOTE,
            "location": "[[Page 4]]",
        },
    ],
    "qa": [
        {
            "question": "Why is creating a thread cheaper than creating a process?",
            "text": "Threads share code, data and open files with their process.",
            "quote": "Threads of the same process share code, data and open files",
            "location": "[[Page 2]]",
        },
        {
            "question": "What is a time quantum?",
            "text": "The fixed time slice each process gets in Round Robin scheduling.",
            "quote": "a fixed time slice called a time quantum",
            "location": "[[Page 3]]",
        },
        {
            "question": "What is a deadlock?",
            "text": "A situation where processes wait for each other's resources and none can proceed.",
            "quote": "so none of them can proceed",
            "location": "[[Page 4]]",
        },
    ],
    "not_found": [
        "Methods to prevent or recover from deadlock",
        "Priority scheduling and Shortest Job First",
    ],
}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def is_mock_mode() -> bool:
    """Read MOCK_MODE every time so tests (and .env edits) take effect."""
    return os.getenv("MOCK_MODE", "true").strip().lower() == "true"


def error_response(message: str, status: int):
    return jsonify({"error": message}), status


def build_mock_response(options: dict) -> dict:
    result = copy.deepcopy(MOCK_RESPONSE)
    result["summary"] = result["summary"][: MOCK_SUMMARY_COUNT[options["summary_length"]]]
    return result


def check_rate_limit(client_id: str):
    """Sliding window. Returns (allowed, seconds_to_wait)."""
    now = time.monotonic()
    recent = _request_log[client_id]
    while recent and now - recent[0] >= RATE_LIMIT_WINDOW_SECONDS:
        recent.popleft()
    if len(recent) >= RATE_LIMIT_REQUESTS:
        wait = math.ceil(RATE_LIMIT_WINDOW_SECONDS - (now - recent[0]))
        return False, max(1, wait)
    recent.append(now)
    return True, 0


def generate_notes(text: str, options: dict) -> dict:
    """Produce the five outputs: mock data, or a real Gemini answer."""
    if is_mock_mode():
        return build_mock_response(options)
    return gemini_service.generate(text, options)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
@app.get("/static/<path:filename>")
def static(filename):
    """Serve CSS, JS and images from templates/static/ (public folders only)."""
    if filename.split("/")[0] not in PUBLIC_STATIC_FOLDERS:
        abort(404)
    return send_from_directory(STATIC_DIR, filename)


@app.get("/")
def index():
    return render_template("index.html", sample_text=SAMPLE_TEXT, max_length=MAX_TEXT_LENGTH)


@app.post("/api/generate")
def api_generate():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return error_response(
            "We could not read that request. Send valid JSON with the header "
            "Content-Type: application/json.",
            400,
        )

    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        return error_response("Please paste or load some study material first.", 400)
    if len(text) > MAX_TEXT_LENGTH:
        return error_response(
            f"That text is too long ({len(text):,} characters). "
            f"The limit is {MAX_TEXT_LENGTH:,} characters.",
            400,
        )

    raw_options = data.get("options", {})
    if raw_options is None:
        raw_options = {}
    if not isinstance(raw_options, dict):
        return error_response("The options field must be an object.", 400)

    style = raw_options.get("style", "simple")
    summary_length = raw_options.get("summary_length", "medium")
    if style not in VALID_STYLES:
        return error_response(f"Style must be one of: {', '.join(sorted(VALID_STYLES))}.", 400)
    if summary_length not in VALID_SUMMARY_LENGTHS:
        return error_response(
            f"Summary length must be one of: {', '.join(sorted(VALID_SUMMARY_LENGTHS))}.", 400
        )

    allowed, wait = check_rate_limit(request.remote_addr or "unknown")
    if not allowed:
        response, status = error_response(
            f"You are sending requests too quickly. Please wait {wait} seconds and try again.", 429
        )
        response.headers["Retry-After"] = str(wait)
        return response, status

    try:
        result = generate_notes(text, {"style": style, "summary_length": summary_length})
    except GeminiError as error:
        return error_response(error.message, error.status)
    except Exception:  # never leak a stack trace to the browser
        app.logger.exception("Unexpected error while generating notes")
        return error_response("Something went wrong on the server. Please try again.", 500)

    return jsonify(result)


# JSON errors for API paths, so the frontend never parses an HTML error page.
@app.errorhandler(404)
def handle_404(error):
    if request.path.startswith("/api/"):
        return error_response("That API route does not exist.", 404)
    return error


@app.errorhandler(405)
def handle_405(error):
    if request.path.startswith("/api/"):
        return error_response("That method is not allowed for this route.", 405)
    return error


@app.errorhandler(413)
def handle_413(error):
    return error_response("That request is too large to process.", 413)


if __name__ == "__main__":
    app.run(debug=True, port=5001)