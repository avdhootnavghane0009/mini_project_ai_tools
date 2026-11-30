/*
 * export.js - builds plain TXT and Markdown from the DATA (never from page HTML),
 * so downloaded files never contain HTML tags from the website.
 */
const Export = (function () {
  const SECTION_ORDER = ['notes', 'summary', 'key_takeaways', 'glossary', 'qa'];
  const LABELS = {
    notes: 'Structured Notes',
    summary: 'Summary',
    key_takeaways: 'Key Takeaways',
    glossary: 'Glossary',
    qa: 'Revision Q&A'
  };

  function qualityLine(verification) {
    if (verification.total === 0) return 'Quote verification: there were no items to verify.';
    return 'Quote verification: ' + verification.verified + ' of ' + verification.total +
      ' quotes verified (' + verification.percentage + '%). This checks that quotes appear in the source; ' +
      'it does not guarantee that every statement is correct.';
  }

  function statusText(result) {
    return result.quote.verified ? 'Verified' : 'Unverified - ' + result.quote.message;
  }

  function quoteText(entry) {
    return typeof entry.quote === 'string' && entry.quote.trim() ? '"' + entry.quote.trim() + '"' : '(none)';
  }

  function locationText(entry, md) {
    const value = typeof entry.location === 'string' && entry.location.trim() ? entry.location.trim() : '(none)';
    return md && value !== '(none)' ? '`' + value + '`' : value;
  }

  function mainLines(entry) {
    const text = entry.text || '';
    if (entry.section === 'glossary') return [(entry.term || '') + ': ' + text];
    if (entry.section === 'qa') return ['Q: ' + (entry.question || ''), 'A: ' + text];
    return [text];
  }

  function itemBlock(entry, result, md) {
    const lines = [];
    mainLines(entry).forEach(function (line, i) {
      lines.push(i === 0 ? '- ' + line : (md ? '  - ' : '  ') + line);
    });
    const prefix = md ? '  - ' : '  ';
    lines.push(prefix + 'Quote: ' + quoteText(entry));
    lines.push(prefix + 'Location: ' + locationText(entry, md));
    lines.push(prefix + 'Status: ' + statusText(result));
    return lines.join('\n');
  }

  function heading(label, level, md) {
    if (md) return new Array(level + 1).join('#') + ' ' + label;
    return level === 1 ? label.toUpperCase() + '\n' + new Array(label.length + 1).join('-') : label;
  }

  // format: 'txt' or 'md'
  function buildSection(key, verification, format) {
    const md = format === 'md';
    const items = verification.items.filter(function (item) { return item.section === key; });
    const lines = [heading(LABELS[key], md ? 2 : 1, md), ''];
    if (!items.length) {
      lines.push('(nothing was generated for this section)');
      return lines.join('\n');
    }
    let currentNote = null;
    items.forEach(function (entry) {
      if (key === 'notes' && entry.noteIndex !== currentNote) {
        currentNote = entry.noteIndex;
        lines.push(heading(entry.heading || 'Notes', 3, md), '');
      }
      lines.push(itemBlock(entry, verification.results[entry.id], md), '');
    });
    return lines.join('\n').trim();
  }

  function buildDocument(data, verification, format) {
    const md = format === 'md';
    const parts = [md ? '# AI Notes' : 'AI NOTES\n========', qualityLine(verification)];
    SECTION_ORDER.forEach(function (key) { parts.push(buildSection(key, verification, format)); });
    const notFound = data && Array.isArray(data.not_found) ? data.not_found : [];
    if (notFound.length) {
      const lines = [heading('Not found in the material', md ? 2 : 1, md), ''];
      notFound.forEach(function (entry) { lines.push('- ' + entry); });
      parts.push(lines.join('\n'));
    }
    return parts.join('\n\n') + '\n';
  }

  function download(filename, text, mime) {
    const blob = new Blob([text], { type: mime + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const box = document.createElement('textarea');
    box.value = text;
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.appendChild(box);
    box.select();
    const ok = document.execCommand('copy');
    box.remove();
    if (!ok) throw new Error('Copy failed');
  }

  return {
    SECTION_ORDER: SECTION_ORDER,
    LABELS: LABELS,
    buildSection: buildSection,
    buildDocument: buildDocument,
    download: download,
    copyText: copyText
  };
})();

// Lets Node.js load this file for testing. Browsers ignore it.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Export;
}