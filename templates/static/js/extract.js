/*
 * extract.js - reads a file in the browser and turns it into editable text with location tags.
 *
 *   PDF  -> [[Page N]]       (PDF.js)
 *   PPTX -> [[Slide N]]      (JSZip, slides in presentation order)
 *   DOCX -> [[Section: X]]   (Mammoth; Word has no fixed page numbers, so headings are used)
 *   TXT  -> plain text, no tags
 *
 * The original file is never uploaded. Only the text the user finally sends is posted to Flask.
 */
const Extract = (function () {
  const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
  const MAX_EXTRACT_CHARS = 300000;        // safety cap while reading very large files
  const SCANNED_THRESHOLD_CHARS = 30;      // a PDF with less text than this is treated as scanned
  const ALLOWED_EXTENSIONS = ['pdf', 'pptx', 'docx', 'txt'];

  const LIB_URLS = {
    pdf: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/pdf.min.mjs',
    pdfWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/pdf.worker.min.mjs',
    jszip: 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js',
    mammoth: 'https://cdn.jsdelivr.net/npm/mammoth@1.6.0/mammoth.browser.min.js'
  };

  const MESSAGES = {
    unsupported: 'Please upload a PDF, PPTX, DOCX or TXT file.',
    empty: 'The file is empty.',
    tooLarge: 'This file is larger than 10 MB.',
    noText: 'No readable text was found in this file.',
    scanned: 'No readable text was found. This may be a scanned PDF. OCR (reading text from images) is not supported yet, so please upload a text-based PDF or use another supported format (PPTX, DOCX or TXT).',
    badPdf: 'This file is not a valid PDF. It may be damaged or have the wrong extension.',
    badPptx: 'This file is not a valid PPTX file. It may be damaged or renamed from another format.',
    badDocx: 'This file is not a valid DOCX file. It may be damaged or renamed from another format.',
    badTxt: 'This does not look like a plain text file.',
    pdfPassword: 'This PDF is password protected. Please remove the password and try again.',
    pdfNoPages: 'This PDF has no pages.',
    pptxNoSlides: 'This PowerPoint file has no slides.',
    pptxNoText: 'No readable text was found. The slides may contain only images.',
    libPdf: 'Could not download the helper needed to read PDFs. Check your internet connection.',
    libZip: 'Could not download the helper needed to read this file. Check your internet connection.',
    libDocx: 'Could not download the helper needed to read Word files. Check your internet connection.'
  };

  function createError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  // ---------- validation ----------
  function getExtension(name) {
    const match = /\.([a-z0-9]+)$/i.exec(name || '');
    return match ? match[1].toLowerCase() : '';
  }

  // Checks name and size only. Returns a friendly message, or null if fine.
  function validateFileInfo(name, size) {
    if (ALLOWED_EXTENSIONS.indexOf(getExtension(name)) === -1) return MESSAGES.unsupported;
    if (size === 0) return MESSAGES.empty;
    if (size > MAX_FILE_BYTES) return MESSAGES.tooLarge;
    return null;
  }

  // Checks the real file contents (not just the extension). `bytes` is a Uint8Array.
  function checkSignature(ext, bytes) {
    if (ext === 'pdf') {
      let head = '';
      const limit = Math.min(bytes.length, 1024);
      for (let i = 0; i < limit; i += 1) head += String.fromCharCode(bytes[i]);
      return head.indexOf('%PDF-') !== -1 ? null : MESSAGES.badPdf;
    }
    if (ext === 'pptx' || ext === 'docx') {
      const isZip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
      return isZip ? null : (ext === 'pptx' ? MESSAGES.badPptx : MESSAGES.badDocx);
    }
    if (ext === 'txt') {
      const limit = Math.min(bytes.length, 8192);
      for (let i = 0; i < limit; i += 1) {
        if (bytes[i] === 0) return MESSAGES.badTxt;
      }
    }
    return null;
  }

  // ---------- text helpers ----------
  function cleanText(text) {
    return String(text)
      .replace(/\r\n?/g, '\n')
      .replace(/\u00ad/g, '')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function safeLabel(text) {
    return String(text).replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  // Joins the text pieces PDF.js gives for one page into lines.
  function pdfItemsToText(items) {
    let out = '';
    let lastY = null;
    items.forEach(function (item) {
      if (!item || typeof item.str !== 'string') return;
      const y = item.transform ? item.transform[5] : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) {
        if (!out.endsWith('\n')) out += '\n';
      } else if (out && !/\s$/.test(out) && item.str && !/^\s/.test(item.str)) {
        out += ' ';
      }
      out += item.str;
      if (y !== null) lastY = y;
      if (item.hasEOL) out += '\n';
    });
    return out;
  }

  function decodeXmlEntities(text) {
    return text
      .replace(/&#x([0-9a-f]+);/gi, function (m, hex) { return String.fromCodePoint(parseInt(hex, 16)); })
      .replace(/&#(\d+);/g, function (m, num) { return String.fromCodePoint(parseInt(num, 10)); })
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  // Only the text inside <a:t> tags is kept, so no XML markup leaks into the notes.
  function pptxSlideXmlToText(xml) {
    const lines = [];
    xml.split(/<\/a:p>/).forEach(function (paragraph) {
      const pieces = [];
      const pattern = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
      let match;
      while ((match = pattern.exec(paragraph)) !== null) pieces.push(decodeXmlEntities(match[1]));
      const line = pieces.join('').trim();
      if (line) lines.push(line);
    });
    return lines.join('\n');
  }

  function slideNumber(path) {
    const match = /slide(\d+)\.xml$/i.exec(path);
    return match ? parseInt(match[1], 10) : 0;
  }

  function getAttribute(tag, name) {
    const match = new RegExp('(?:^|\\s)' + name + '="([^"]*)"').exec(tag);
    return match ? match[1] : null;
  }

  // The real slide order comes from presentation.xml (file names like slide3.xml can be reordered).
  function pptxSlideOrder(presentationXml, relsXml) {
    const targets = {};
    (relsXml.match(/<Relationship\b[^>]*>/g) || []).forEach(function (tag) {
      const id = getAttribute(tag, 'Id');
      const target = getAttribute(tag, 'Target');
      if (id && target) targets[id] = target;
    });
    const order = [];
    (presentationXml.match(/<p:sldId\b[^>]*>/g) || []).forEach(function (tag) {
      const rid = getAttribute(tag, 'r:id');
      const target = rid ? targets[rid] : null;
      if (target) order.push(target.charAt(0) === '/' ? target.slice(1) : 'ppt/' + target);
    });
    return order;
  }

  // Turns Word blocks into text with [[Section: ...]] tags.
  // blocks: [{ type: 'heading' | 'paragraph', text }]
  function blocksToText(blocks) {
    const content = blocks.filter(function (b) { return b.text && b.text.replace(/\s+/g, ' ').trim(); });
    if (!content.length) return '';
    const hasHeading = content.some(function (b) { return b.type === 'heading' && safeLabel(b.text); });
    const out = [];
    let opened = false;
    if (!hasHeading) {
      out.push('[[Section: Document]]');
      opened = true;
    }
    content.forEach(function (block) {
      const text = block.text.replace(/\s+/g, ' ').trim();
      if (block.type === 'heading' && safeLabel(text)) {
        out.push('', '[[Section: ' + safeLabel(text) + ']]');
        opened = true;
      } else {
        if (!opened) {
          out.push('[[Section: Beginning]]');
          opened = true;
        }
        out.push(text, '');
      }
    });
    return cleanText(out.join('\n'));
  }

  // Browser only: Mammoth gives HTML; we read headings, paragraphs, lists and tables from it.
  function htmlToBlocks(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const blocks = [];
    Array.prototype.forEach.call(doc.body.children, function (node) {
      const tag = node.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        blocks.push({ type: 'heading', text: node.textContent });
      } else if (tag === 'ul' || tag === 'ol') {
        Array.prototype.forEach.call(node.querySelectorAll('li'), function (li) {
          blocks.push({ type: 'paragraph', text: '- ' + li.textContent });
        });
      } else if (tag === 'table') {
        Array.prototype.forEach.call(node.querySelectorAll('tr'), function (row) {
          const cells = Array.prototype.map.call(row.children, function (c) { return c.textContent.trim(); }).filter(Boolean);
          if (cells.length) blocks.push({ type: 'paragraph', text: cells.join(' | ') });
        });
      } else {
        blocks.push({ type: 'paragraph', text: node.textContent });
      }
    });
    return blocks;
  }

  // ---------- loading helper libraries only when needed ----------
  const loadedScripts = {};
  function loadScript(url, failMessage) {
    if (!loadedScripts[url]) {
      loadedScripts[url] = new Promise(function (resolve, reject) {
        const tag = document.createElement('script');
        tag.src = url;
        tag.onload = resolve;
        tag.onerror = function () {
          delete loadedScripts[url];
          reject(createError(failMessage, 'library'));
        };
        document.head.appendChild(tag);
      });
    }
    return loadedScripts[url];
  }

  async function openZip(bytes, badMessage) {
    await loadScript(LIB_URLS.jszip, MESSAGES.libZip);
    try {
      return await window.JSZip.loadAsync(bytes);
    } catch (error) {
      throw createError(badMessage, 'invalid');
    }
  }

  // ---------- readers ----------
  async function readPdf(bytes) {
    let pdfjs;
    try {
      pdfjs = await import(LIB_URLS.pdf);
    } catch (error) {
      throw createError(MESSAGES.libPdf, 'library');
    }
    pdfjs.GlobalWorkerOptions.workerSrc = LIB_URLS.pdfWorker;

    let pdf;
    try {
      pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
    } catch (error) {
      if (error && error.name === 'PasswordException') throw createError(MESSAGES.pdfPassword, 'invalid');
      throw createError(MESSAGES.badPdf, 'invalid');
    }
    if (!pdf.numPages) throw createError(MESSAGES.pdfNoPages, 'empty');

    const pages = [];
    const notices = [];
    let emptyPages = 0;
    let chars = 0;
    for (let n = 1; n <= pdf.numPages; n += 1) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const text = cleanText(pdfItemsToText(content.items));
      if (text) {
        pages.push('[[Page ' + n + ']]\n' + text);
        chars += text.length;
      } else {
        emptyPages += 1;
      }
      if (chars > MAX_EXTRACT_CHARS) {
        notices.push('Reading stopped after page ' + n + ' because the text is very long.');
        break;
      }
    }
    if (chars < SCANNED_THRESHOLD_CHARS) throw createError(MESSAGES.scanned, 'scanned');
    if (emptyPages) {
      notices.push(emptyPages + ' page(s) had no selectable text (images or scans) and were skipped.');
    }
    return { text: pages.join('\n\n'), detail: pdf.numPages + ' page' + (pdf.numPages === 1 ? '' : 's'), notices: notices };
  }

  async function readPptx(bytes) {
    const zip = await openZip(bytes, MESSAGES.badPptx);
    if (!zip.file('[Content_Types].xml') || !zip.file('ppt/presentation.xml')) {
      throw createError(MESSAGES.badPptx, 'invalid');
    }
    const presentationXml = await zip.file('ppt/presentation.xml').async('string');
    const relsFile = zip.file('ppt/_rels/presentation.xml.rels');
    const relsXml = relsFile ? await relsFile.async('string') : '';
    let slidePaths = pptxSlideOrder(presentationXml, relsXml).filter(function (p) { return zip.file(p); });
    if (!slidePaths.length) {
      slidePaths = Object.keys(zip.files)
        .filter(function (p) { return /^ppt\/slides\/slide\d+\.xml$/i.test(p); })
        .sort(function (a, b) { return slideNumber(a) - slideNumber(b); });
    }
    if (!slidePaths.length) throw createError(MESSAGES.pptxNoSlides, 'empty');

    const slides = [];
    let emptySlides = 0;
    for (let i = 0; i < slidePaths.length; i += 1) {
      const xml = await zip.file(slidePaths[i]).async('string');
      const text = cleanText(pptxSlideXmlToText(xml));
      if (text) slides.push('[[Slide ' + (i + 1) + ']]\n' + text);
      else emptySlides += 1;
    }
    if (!slides.length) throw createError(MESSAGES.pptxNoText, 'empty');
    const notices = emptySlides ? [emptySlides + ' slide(s) had no text and were skipped.'] : [];
    return { text: slides.join('\n\n'), detail: slidePaths.length + ' slide' + (slidePaths.length === 1 ? '' : 's'), notices: notices };
  }

  async function readDocx(bytes) {
    const zip = await openZip(bytes, MESSAGES.badDocx);
    if (!zip.file('[Content_Types].xml') || !zip.file('word/document.xml')) {
      throw createError(MESSAGES.badDocx, 'invalid');
    }
    await loadScript(LIB_URLS.mammoth, MESSAGES.libDocx);
    let html;
    try {
      html = (await window.mammoth.convertToHtml({ arrayBuffer: bytes.slice().buffer })).value;
    } catch (error) {
      throw createError(MESSAGES.badDocx, 'invalid');
    }
    const text = blocksToText(htmlToBlocks(html));
    const sections = (text.match(/\[\[Section: /g) || []).length;
    return {
      text: text,
      detail: sections + ' section' + (sections === 1 ? '' : 's'),
      notices: ['Word files have no fixed page numbers, so sections (headings) are used as locations.']
    };
  }

  function readTxt(bytes) {
    const notices = [];
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
      text = new TextDecoder('windows-1252').decode(bytes);
      notices.push('This file is not UTF-8, so it was read as Windows-1252. Some characters may look different.');
    }
    text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    const lines = text ? text.split('\n').length : 0;
    return { text: text, detail: lines + ' line' + (lines === 1 ? '' : 's'), notices: notices };
  }

  /*
   * Reads one file. Resolves with { text, detail, notices, kind }.
   * Rejects with an Error whose message is safe to show (error.code says what kind).
   */
  async function readFile(file) {
    const problem = validateFileInfo(file.name, file.size);
    if (problem) throw createError(problem, 'validation');

    const ext = getExtension(file.name);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const signatureProblem = checkSignature(ext, bytes);
    if (signatureProblem) throw createError(signatureProblem, 'invalid');

    let result;
    if (ext === 'pdf') result = await readPdf(bytes);
    else if (ext === 'pptx') result = await readPptx(bytes);
    else if (ext === 'docx') result = await readDocx(bytes);
    else result = readTxt(bytes);

    let text = result.text;
    if (!text || !text.trim()) throw createError(MESSAGES.noText, 'empty');
    if (text.length > MAX_EXTRACT_CHARS) {
      text = text.slice(0, MAX_EXTRACT_CHARS);
      result.notices.push('Only the first ' + MAX_EXTRACT_CHARS.toLocaleString('en-US') + ' characters were loaded.');
    }
    return { text: text, detail: result.detail, notices: result.notices, kind: ext };
  }

  return {
    MAX_FILE_BYTES: MAX_FILE_BYTES,
    MESSAGES: MESSAGES,
    LIB_URLS: LIB_URLS,
    getExtension: getExtension,
    validateFileInfo: validateFileInfo,
    checkSignature: checkSignature,
    cleanText: cleanText,
    pdfItemsToText: pdfItemsToText,
    pptxSlideXmlToText: pptxSlideXmlToText,
    pptxSlideOrder: pptxSlideOrder,
    blocksToText: blocksToText,
    readFile: readFile
  };
})();

// Lets Node.js load this file for testing. Browsers ignore it.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Extract;
}