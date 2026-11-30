# AI Notes Assistant

Upload a PDF, PowerPoint, Word or text file (or paste text). Get notes, a summary, key
takeaways, a glossary and revision Q&A. **Every item carries a quote, and your browser checks
that each quote really exists in your material.**

## Features

- Browser-side extraction for PDF, PPTX, DOCX and TXT, with location tags such as `[[Page 3]]`, `[[Slide 4]]`, `[[Section: Introduction]]`
- Editable text preview: what is in the box is exactly what gets sent
- Five outputs: Structured Notes, Summary, Key Takeaways, Glossary, Revision Q&A
- Independent quote verification in JavaScript, Verified / Unverified badges and an accuracy gauge
- A Verify view that shows each quote against your original text
- Copy (all or per section), Download TXT, Download Markdown
- Dark and light themes, mobile-friendly layout
- Mock mode (no API key needed)

## Technology

HTML, CSS, plain JavaScript, Python 3, Flask, PDF.js, JSZip, Mammoth.js, Gemini API (REST).

## Folder structure

```
ai-notes-assistant/
├── app.py                 Flask server, validation, rate limiter, mock data
├── gemini_service.py      Gemini calls, prompt loading, JSON checking, long documents
├── requirements.txt
├── .env / .env.example    settings (the real .env is never committed)
└── templates/
    ├── index.html
    └── static/
        ├── css/style.css
        ├── js/            app.js  extract.js  verify.js  ui.js  export.js
        ├── prompts/       v1.md  v2.md  v3.md  combine.md
        ├── reports/       test-log.md  prompt-changelog.md
        └── tests/         test_backend.py  test_gemini.py  test_frontend.js
```

Only `css/`, `js/` and `assets/` are served to the browser. Tests, prompts and reports are private.

## Install

```bash
cd ai-notes-assistant
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

## Environment variables (`.env`)

```
GEMINI_API_KEY=your-key       # secret, stays on the server
GEMINI_MODEL=exact-model-name # you choose it; the code never invents one
MOCK_MODE=true                # true = sample data, false = real Gemini
# PROMPT_VERSION=v3           # optional: v1, v2 or v3 (default v3)
```

Never commit `.env`. Never put the key in any JavaScript file.

## Mock mode

With `MOCK_MODE=true` the server returns built-in sample notes and never contacts Gemini.
Click **Load sample text**, then **Generate notes**. The sample quotes really exist in the
sample text, so the Verify view shows genuine results. Set `MOCK_MODE=false` and restart
Flask to use the real Gemini API.

## Run

```bash
python app.py
```

Open http://127.0.0.1:5001. Restart `python app.py` after changing `.env`.

## Test

```bash
python -m pytest templates/static/tests -v                  # Python
node --test templates/static/tests/test_frontend.js         # browser logic (needs Node)
```

Real file extraction and the screen layouts need a browser. Follow the manual checklist in
`templates/static/reports/test-log.md`.

## How Gemini integration works

1. The browser sends the text in the box (and your options) to `POST /api/generate`.
2. Flask checks the request, then `gemini_service.py` loads the prompt (`prompts/v3.md` by default) and fills in your options.
3. Your text is wrapped in `<source_text>` tags and sent to Gemini together with the prompt. The API key goes in a request header from the server; it never reaches the browser.
4. Gemini answers with JSON. The server parses it safely (no `eval`), checks its structure and returns it.
5. The browser then verifies every quote itself. The AI is never trusted to grade itself.

Long text (over 15,000 characters) is split at page or slide tags into up to 3 parts, each part
starts with its location tag, and one extra "combine" request merges the results. A generation
never makes more than 4 Gemini requests (plus at most one retry after a 429).

## API endpoint

`POST /api/generate` with header `Content-Type: application/json`

Request:

```json
{ "text": "study material", "options": { "style": "simple", "summary_length": "medium" } }
```

- `style`: `simple`, `exam` or `detailed`
- `summary_length`: `short`, `medium` or `detailed`
- `text`: required, at most 45,000 characters

Response (`200`): `notes` (groups with `heading` and `points`), `summary`, `key_takeaways`,
`glossary`, `qa` and `not_found`. Every item has `text`, `quote` and `location`.

Errors always look like `{ "error": "friendly message" }`. Codes: `400` bad input, `429` rate
limit, `422` material refused by the AI, `500`/`502`/`503`/`504` server or AI problems.

## Privacy

- Files are read inside your browser. The original file is never uploaded.
- Only the text in the box is sent to the Flask server, and from there to Gemini.
- Do not paste confidential or personal material.
- The server does not store your text or log it.

## Security notes

- The API key lives only in `.env` on the server, and `.env` is ignored by Git.
- AI text is shown with `textContent`, never as raw HTML.
- Rate limit: 6 requests per 120 seconds per IP address, plus a 20-second cooldown in the browser.
  The limiter is kept in the memory of one Python process. It resets when the server restarts and
  is not shared between several servers, so it is fine for local use but is not production-grade.
- Quote verification proves a quote exists in your material. It does not prove the AI's wording
  of the note is correct, so read the notes critically.

## Limitations

- Scanned PDFs are not supported (there is no OCR). Use a text-based PDF, PPTX, DOCX or TXT.
- Word files have no fixed page numbers, so DOCX locations are sections (headings), not pages.
- If you delete or change a location tag in the text box, locations in the results may be wrong.
- PDF text order can be imperfect for multi-column pages, tables and equations.
- The helper libraries (PDF.js, JSZip, Mammoth) are downloaded from a CDN, so file upload needs internet.
- The AI can still write a wrong note that happens to carry a real quote.

## Future improvements

- OCR for scanned PDFs
- Rate limiting that works across several servers
- PDF download
- Saving past notes
- Measured comparison of prompt versions on real chapters