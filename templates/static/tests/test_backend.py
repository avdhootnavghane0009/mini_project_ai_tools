"""Backend tests. Run from the project root:  python -m pytest templates/static/tests -v"""

import re
import sys
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[3]
STATIC_DIR = PROJECT_ROOT / "templates" / "static"
sys.path.insert(0, str(PROJECT_ROOT))

import app as app_module  # noqa: E402

VALID_PAYLOAD = {"text": "Some study material.", "options": {"style": "simple", "summary_length": "medium"}}


@pytest.fixture(autouse=True)
def fresh_state(monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "true")  # never call Gemini in these tests
    app_module._request_log.clear()


@pytest.fixture
def client():
    app_module.app.config["TESTING"] = True
    return app_module.app.test_client()


def norm(text):
    return " ".join(text.lower().split())


def all_items(data):
    for note in data["notes"]:
        for point in note["points"]:
            yield point
    for key in ("summary", "key_takeaways", "glossary", "qa"):
        for item in data[key]:
            yield item


def test_homepage_returns_200(client):
    page = client.get("/").get_data(as_text=True)
    assert "Generate notes" in page and "Load sample text" in page
    assert "[[Page 1]]" in page  # the sample text has location tags


def test_static_files_are_served(client):
    for name in ["app", "extract", "verify", "ui", "export"]:
        assert client.get(f"/static/js/{name}.js").status_code == 200
    assert client.get("/static/css/style.css").status_code == 200


def test_private_folders_are_not_served(client):
    for path in ["tests/test_backend.py", "prompts/v3.md", "reports/test-log.md", "README.md"]:
        assert client.get("/static/" + path).status_code == 404, path


def test_api_accepts_valid_json_in_mock_mode(client):
    response = client.post("/api/generate", json=VALID_PAYLOAD)
    assert response.status_code == 200 and response.is_json


@pytest.mark.parametrize("bad_text", ["", "  \n ", None, 5])
def test_empty_or_invalid_text_is_rejected(client, bad_text):
    assert client.post("/api/generate", json={"text": bad_text}).status_code == 400


def test_text_over_limit_is_rejected_and_exact_limit_accepted(client):
    assert client.post("/api/generate", json={"text": "a" * 45_001}).status_code == 400
    assert client.post("/api/generate", json={"text": "a" * 45_000}).status_code == 200


def test_invalid_json_and_wrong_types_are_rejected(client):
    assert client.post("/api/generate", data="{bad", content_type="application/json").status_code == 400
    assert client.post("/api/generate", data="hi", content_type="text/plain").status_code == 400
    assert client.post("/api/generate", json=["x"]).status_code == 400


@pytest.mark.parametrize("options", [{"style": "pirate"}, {"summary_length": "huge"}, "nope"])
def test_invalid_options_are_rejected(client, options):
    assert client.post("/api/generate", json={"text": "hi", "options": options}).status_code == 400


def test_mock_response_has_all_five_outputs_in_the_new_schema(client):
    data = client.post("/api/generate", json=VALID_PAYLOAD).get_json()
    for key in ("notes", "summary", "key_takeaways", "glossary", "qa", "not_found"):
        assert key in data and isinstance(data[key], list)
    assert data["notes"] and data["notes"][0]["heading"] and data["notes"][0]["points"]
    for item in all_items(data):
        assert item["text"] and item["quote"] and item["location"]
    assert "term" in data["glossary"][0] and "question" in data["qa"][0]


def test_mock_quotes_and_locations_exist_in_the_sample_text(client):
    data = client.post("/api/generate", json=VALID_PAYLOAD).get_json()
    source = norm(app_module.SAMPLE_TEXT)
    for item in all_items(data):
        assert norm(item["quote"]) in source, item["quote"]
        assert len(item["quote"].split()) <= 25
        assert item["location"] in app_module.SAMPLE_TEXT, item["location"]


def test_summary_length_option_changes_mock_summary(client):
    sizes = []
    for length in ("short", "medium", "detailed"):
        payload = {"text": "x", "options": {"style": "exam", "summary_length": length}}
        sizes.append(len(client.post("/api/generate", json=payload).get_json()["summary"]))
    assert sizes == sorted(sizes) and len(set(sizes)) == 3


def test_unexpected_error_returns_safe_500(client, monkeypatch):
    def boom(text, options):
        raise RuntimeError("secret internal detail")

    monkeypatch.setattr(app_module, "generate_notes", boom)
    response = client.post("/api/generate", json=VALID_PAYLOAD)
    assert response.status_code == 500
    assert "secret internal detail" not in response.get_data(as_text=True)


def test_real_mode_without_key_or_model_gives_friendly_503(client, monkeypatch):
    monkeypatch.setenv("MOCK_MODE", "false")
    monkeypatch.setenv("GEMINI_API_KEY", "")
    monkeypatch.setenv("GEMINI_MODEL", "some-model")
    response = client.post("/api/generate", json=VALID_PAYLOAD)
    assert response.status_code == 503 and "GEMINI_API_KEY" in response.get_json()["error"]
    monkeypatch.setenv("GEMINI_API_KEY", "key")
    monkeypatch.setenv("GEMINI_MODEL", "")
    response = client.post("/api/generate", json=VALID_PAYLOAD)
    assert response.status_code == 503 and "GEMINI_MODEL" in response.get_json()["error"]


# ---------- rate limiting: 6 requests per 120 seconds ----------
def test_rate_limit_allows_six_then_blocks_then_recovers(client, monkeypatch):
    clock = {"now": 1000.0}
    monkeypatch.setattr(app_module.time, "monotonic", lambda: clock["now"])
    for _ in range(6):
        assert client.post("/api/generate", json=VALID_PAYLOAD).status_code == 200
    blocked = client.post("/api/generate", json=VALID_PAYLOAD)
    assert blocked.status_code == 429
    assert "too quickly" in blocked.get_json()["error"]
    assert int(blocked.headers["Retry-After"]) >= 1
    clock["now"] += 121
    assert client.post("/api/generate", json=VALID_PAYLOAD).status_code == 200


def test_invalid_requests_do_not_use_up_the_rate_limit(client):
    for _ in range(10):
        client.post("/api/generate", json={"text": ""})
    assert client.post("/api/generate", json=VALID_PAYLOAD).status_code == 200


# ---------- security ----------
def test_frontend_uses_the_correct_endpoint_and_headers():
    js = (STATIC_DIR / "js" / "app.js").read_text()
    assert re.search(r"fetch\(\s*['\"]/api/generate['\"]", js)
    assert re.search(r"method:\s*['\"]POST['\"]", js)
    assert re.search(r"['\"]Content-Type['\"]:\s*['\"]application/json['\"]", js)
    assert "sourceEl.value" in js  # sends the edited text box content


def test_no_api_key_or_model_name_in_frontend_code():
    for path in list((STATIC_DIR / "js").glob("*.js")) + [STATIC_DIR / "css" / "style.css"]:
        text = path.read_text()
        assert "GEMINI_API_KEY" not in text and "AIza" not in text, path
        assert "gemini-" not in text.lower(), path


def test_frontend_never_uses_unsafe_html_methods_for_ai_text():
    for name in ["ui.js", "app.js", "export.js"]:
        text = (STATIC_DIR / "js" / name).read_text()
        assert "innerHTML" not in text and "insertAdjacentHTML" not in text and "document.write" not in text, name


def test_env_file_is_ignored_by_git():
    lines = (PROJECT_ROOT / ".gitignore").read_text().splitlines()
    assert ".env" in [line.strip() for line in lines]