# Prompt changelog

Prompts live in `templates/static/prompts/`. The default is v3; set `PROMPT_VERSION=v1`, `v2` or
`v3` in `.env` to choose another. All versions are kept. `combine.md` is used only to merge the
parts of a long document.

**Status of evidence:** no prompt version has been measured yet. Every "expected" statement below
is a goal, not a result. Use the table at the end to record real numbers before claiming anything.

## v1 (baseline)

**Why created:** the first working prompt, to get valid JSON with quote and location for every item.

**What it does**
- Works only from the supplied material and treats it as untrusted data
- Asks for text, quote and location on every item, quotes of at most 25 words
- Asks for fewer items instead of invented ones, and "Not found in the material" when unusable
- Returns the agreed JSON schema

**Known limitations (to check by testing)**
- Allows quotes of any length up to 25 words, so very short quotes may be too generic
- Does not say what to do with repeated headers, footers and broken PDF line endings
- Location rule is short, so wrong tags may be chosen
- JSON rules are minimal (null values, extra keys, fences)

## v2

**Why created:** to reduce likely weaknesses of v1 before any testing.

**Changes from v1**
- "One item, one quote": each item must be supported by its own quote
- Quote length 8 to 20 words (hard limit still 25), taken from one sentence
- Quotes must be copied character for character; never shortened with "..."
- Location must be the nearest tag above the quote, copied exactly; never invented
- Stricter JSON rules: exactly six keys, no null, no extra keys

**Expected effect (not yet measured):** fewer unverified quotes caused by paraphrased or
over-short or over-long quotes, and fewer wrong locations.

**Tests that support it:** none yet. Run the same chapters with `PROMPT_VERSION=v1` and `v2` and
record both in the table below.

## v3

**Why created:** to address failure patterns that are likely with PDF-derived text, and to make
grounding rules more explicit.

**Changes from v2**
- Explicit warning about broken line endings, repeated headers/footers, page numbers and split
  words in PDF text; the AI is told to choose a clean sentence instead
- Glossary: the term must appear in the quote. Q&A: the answer must be found in the quote
- Prefer quotes that contain the item's key term
- Quote must come from a single sentence
- Escape double quotes, no trailing commas, and do not add a "verified" field
- Extra injection wording (examples of hostile text to ignore)
- Guide for how many note headings and points to give on long material

**Expected effect (not yet measured):** fewer unverified quotes on PDFs and tighter
glossary/Q&A grounding.

**Tests that support it:** only the automated checks that all three files contain the core rules.
These do not show that v3 is more accurate.

## combine.md

Used after splitting a long document. It tells the AI to merge parts, remove duplicates, never
write new quotes and never edit existing quotes or locations. As a second safeguard, the server
rejects a combined result that contains any quote not present in the part results, and falls back
to a plain Python merge instead.

## Known limitations of all versions

- A prompt can only ask for exact quotes. The AI can still fail, which is why the browser checks.
- A verified quote does not prove the note wording is right.
- Scanned PDFs have no text, so no prompt can help.

## Ideas for a future v4

- Add 1 or 2 short worked examples if tests show a consistent format problem
- Tune item counts per style (simple, exam, detailed) after seeing real output

## Measured comparison (fill in with real results)

| Date | Chapter name | Format | Prompt | Items | Verified | Unverified | Verified % | Observations |
|------|--------------|--------|--------|-------|----------|------------|------------|--------------|
|      |              |        | v1     |       |          |            |            |              |
|      |              |        | v2     |       |          |            |            |              |
|      |              |        | v3     |       |          |            |            |              |

Use the same chapter and the same options for each prompt version. Only write that a version is
better if these numbers show it.