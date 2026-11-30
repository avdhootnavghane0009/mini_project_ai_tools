/*
 * verify.js - independent quote verification.
 *
 * The browser checks every quote against the user's real source text.
 * It NEVER reads any "verified" field from the AI, so the AI cannot grade itself.
 *
 * Normalization (the ONLY changes made before comparing):
 *   - UPPER/lower case differences are ignored
 *   - runs of spaces, tabs and new lines count as one space
 *   - leading and trailing whitespace is ignored
 * Words and punctuation are NOT changed, removed or guessed, so there is no fuzzy matching.
 * A quote must also start and end on whole words.
 */
const Verify = (function () {
  const MAX_QUOTE_WORDS = 25;
  const SECTION_KEYS = ['notes', 'summary', 'key_takeaways', 'glossary', 'qa'];
  const LOCATION_PATTERN = /^\[\[(?:Page \d+|Slide \d+|Section: [^\[\]\n]+)\]\]$/;
  const TAG_FINDER = /\[\[(?:Page \d+|Slide \d+|Section: [^\[\]\n]+)\]\]/g;
  const HAS_TAG = /\[\[(?:Page \d+|Slide \d+|Section: [^\[\]\n]+)\]\]/;

  // Lowercases and collapses whitespace. `map[i]` is the position in the ORIGINAL
  // text of normalized character i, so matches can be highlighted in the original.
  function normalizeWithMap(text) {
    const out = [];
    const map = [];
    let pendingSpace = -1;
    let started = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (/\s/.test(ch)) {
        if (started && pendingSpace === -1) pendingSpace = i;
        continue;
      }
      if (pendingSpace !== -1) {
        out.push(' ');
        map.push(pendingSpace);
        pendingSpace = -1;
      }
      const lower = ch.toLowerCase();
      for (let k = 0; k < lower.length; k += 1) {
        out.push(lower[k]);
        map.push(i);
      }
      started = true;
    }
    return { text: out.join(''), map: map };
  }

  function normalize(text) {
    return normalizeWithMap(String(text)).text;
  }

  let cachedSource = null;
  let cachedNormalized = null;
  function normalizedSource(sourceText) {
    if (cachedSource !== sourceText) {
      cachedSource = sourceText;
      cachedNormalized = normalizeWithMap(sourceText);
    }
    return cachedNormalized;
  }

  function isWordChar(ch) {
    return ch !== undefined && /[\p{L}\p{M}\p{N}_]/u.test(ch);
  }

  // Finds the quote as whole words (so "rocess is" cannot match inside "process is").
  function findWholeWords(haystack, needle) {
    let from = 0;
    for (;;) {
      const index = haystack.indexOf(needle, from);
      if (index === -1) return -1;
      const before = haystack[index - 1];
      const after = haystack[index + needle.length];
      const startOk = !(isWordChar(needle[0]) && isWordChar(before));
      const endOk = !(isWordChar(needle[needle.length - 1]) && isWordChar(after));
      if (startOk && endOk) return index;
      from = index + 1;
    }
  }

  function fail(code, message) {
    return { verified: false, status: 'unverified', code: code, message: message, start: null, end: null };
  }

  // Returns { verified, status, code, message, start, end }. start/end are positions in the original source.
  function verifyQuote(quote, sourceText) {
    if (quote === undefined || quote === null) return fail('missing', 'Quote missing: the AI did not give a quote.');
    if (typeof quote !== 'string') return fail('invalid', 'Invalid quote format: the quote is not text.');
    const normalizedQuote = normalize(quote);
    if (!normalizedQuote) return fail('missing', 'Quote missing: the quote is empty.');
    const wordCount = normalizedQuote.split(' ').length;
    if (wordCount > MAX_QUOTE_WORDS) {
      return fail('too_long', 'Quote too long: ' + wordCount + ' words (the limit is ' + MAX_QUOTE_WORDS + ').');
    }
    const source = normalizedSource(String(sourceText || ''));
    const index = findWholeWords(source.text, normalizedQuote);
    if (index === -1) return fail('not_found', 'Quote not found in the source text.');
    return {
      verified: true,
      status: 'verified',
      code: 'ok',
      message: 'Quote found in the source text.',
      start: source.map[index],
      end: source.map[index + normalizedQuote.length - 1] + 1
    };
  }

  // The location is checked separately. It never decides whether a quote is verified.
  function checkLocation(location, sourceText) {
    const source = String(sourceText || '');
    const isBlank = location === undefined || location === null || (typeof location === 'string' && !location.trim());
    if (isBlank) {
      if (!HAS_TAG.test(source)) {
        return { status: 'none', message: 'This material has no location tags (plain text), so no location is expected.' };
      }
      return { status: 'missing', message: 'Location missing: the AI did not say where this came from.' };
    }
    if (typeof location !== 'string' || !LOCATION_PATTERN.test(location.trim())) {
      return { status: 'invalid', message: 'Invalid location format. Expected [[Page 3]], [[Slide 4]] or [[Section: Name]].' };
    }
    if (source.indexOf(location.trim()) === -1) {
      return { status: 'not_in_source', message: 'This location tag does not appear in your material.' };
    }
    return { status: 'ok', message: 'Location tag found in your material.' };
  }

  // The text between a location tag and the next tag (real source text, never invented).
  function findLocationPassage(sourceText, location) {
    if (typeof location !== 'string' || !LOCATION_PATTERN.test(location.trim())) return null;
    const tag = location.trim();
    const index = sourceText.indexOf(tag);
    if (index === -1) return null;
    const after = index + tag.length;
    const next = /\[\[[^\]\n]{1,100}\]\]/.exec(sourceText.slice(after));
    return { start: index, end: next ? after + next.index : sourceText.length };
  }

  function countLocationTags(text) {
    return (String(text).match(TAG_FINDER) || []).length;
  }

  function makeItem(section, id, extra, raw) {
    return {
      id: id,
      section: section,
      noteIndex: extra.noteIndex,
      heading: extra.heading || '',
      term: raw.term,
      question: raw.question,
      text: raw.text,
      quote: raw.quote,
      location: raw.location
      // Any other field the AI sends (such as "verified") is deliberately NOT copied.
    };
  }

  // Turns the AI response into one flat list of items to verify.
  function flattenItems(data) {
    const items = [];
    const notes = data && Array.isArray(data.notes) ? data.notes : [];
    notes.forEach(function (note, i) {
      const points = note && Array.isArray(note.points) ? note.points : [];
      points.forEach(function (point, j) {
        if (point && typeof point === 'object') {
          items.push(makeItem('notes', 'notes-' + i + '-' + j, { noteIndex: i, heading: note.heading }, point));
        }
      });
    });
    ['summary', 'key_takeaways', 'glossary', 'qa'].forEach(function (section) {
      const list = data && Array.isArray(data[section]) ? data[section] : [];
      list.forEach(function (raw, i) {
        if (raw && typeof raw === 'object') items.push(makeItem(section, section + '-' + i, {}, raw));
      });
    });
    return items;
  }

  // Verified items / total items, as a whole number. null when there are no items (never divides by zero).
  function accuracyPercentage(verified, total) {
    if (!total) return null;
    return Math.round((verified / total) * 100);
  }

  function verifyAll(data, sourceText) {
    const items = flattenItems(data);
    const results = {};
    let verified = 0;
    items.forEach(function (item) {
      const quoteResult = verifyQuote(item.quote, sourceText);
      results[item.id] = { quote: quoteResult, location: checkLocation(item.location, sourceText) };
      if (quoteResult.verified) verified += 1;
    });
    return {
      items: items,
      results: results,
      verified: verified,
      total: items.length,
      percentage: accuracyPercentage(verified, items.length)
    };
  }

  return {
    MAX_QUOTE_WORDS: MAX_QUOTE_WORDS,
    SECTION_KEYS: SECTION_KEYS,
    normalize: normalize,
    verifyQuote: verifyQuote,
    checkLocation: checkLocation,
    findLocationPassage: findLocationPassage,
    countLocationTags: countLocationTags,
    flattenItems: flattenItems,
    accuracyPercentage: accuracyPercentage,
    verifyAll: verifyAll
  };
})();

// Lets Node.js load this file for testing. Browsers ignore it.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Verify;
}