/*
 * ui.js - everything that changes what the user sees.
 *
 * AI text is ONLY ever added with textContent (never as raw HTML), so nothing the AI
 * returns can inject HTML or scripts into the page.
 */

const UI = (function () {
  const LABELS = {
    notes: 'Structured Notes',
    summary: 'Summary',
    key_takeaways: 'Key Takeaways',
    glossary: 'Glossary',
    qa: 'Revision Q&A'
  };
  const TAB_ORDER = ['notes', 'summary', 'key_takeaways', 'glossary', 'qa'];
  const STAGE_NAMES = ['Reading', 'Understanding', 'Writing notes', 'Verifying quotes'];
  const STAGE_DELAYS_MS = [2500, 7000]; // when stages 2 and 3 begin, if the answer has not arrived
  const GAUGE_LENGTH = 2 * Math.PI * 52;

  const state = { verification: null, source: '', filter: 'all', selectedId: null };
  let stageTimers = [];
  let toastTimer = null;

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  // ---------- theme, navigation, tabs ----------
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const toggle = $('theme-toggle');
    toggle.setAttribute('aria-pressed', String(theme === 'light'));
    toggle.textContent = theme === 'light' ? 'Dark mode' : 'Light mode';
  }

  function setupTheme() {
    applyTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark');
    $('theme-toggle').addEventListener('click', function () {
      const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      applyTheme(next);
      try { localStorage.setItem('theme', next); } catch (e) { /* storage may be blocked */ }
    });
  }

  function showView(name) {
    ['notes', 'verify'].forEach(function (view) {
      $('view-' + view).hidden = view !== name;
      const button = $('nav-' + view);
      if (view === name) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  function showTab(name) {
    TAB_ORDER.forEach(function (key) {
      const selected = key === name;
      const tab = $('tab-' + key);
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      $('panel-' + key).hidden = !selected;
    });
  }

  function setupTabs() {
    TAB_ORDER.forEach(function (key, index) {
      const tab = $('tab-' + key);
      tab.addEventListener('click', function () { showTab(key); });
      tab.addEventListener('keydown', function (event) {
        let next = null;
        if (event.key === 'ArrowRight') next = (index + 1) % TAB_ORDER.length;
        if (event.key === 'ArrowLeft') next = (index - 1 + TAB_ORDER.length) % TAB_ORDER.length;
        if (next === null) return;
        event.preventDefault();
        showTab(TAB_ORDER[next]);
        $('tab-' + TAB_ORDER[next]).focus();
      });
    });
  }

  // ---------- messages ----------
  function showError(message, kind) {
    const box = $('error-box');
    box.textContent = message;
    box.classList.toggle('is-warning', kind === 'warning');
    box.hidden = false;
  }
  function clearError() { const box = $('error-box'); box.textContent = ''; box.hidden = true; }
  function showNotice(message) { const box = $('notice-box'); box.textContent = message; box.hidden = false; }
  function clearNotice() { const box = $('notice-box'); box.textContent = ''; box.hidden = true; }

  function toast(message, isError) {
    const node = $('toast');
    node.textContent = message;
    node.classList.toggle('is-error', Boolean(isError));
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { node.hidden = true; }, 2600);
  }

  // ---------- input panel ----------
  function setCharCount(count, max) {
    const node = $('char-count');
    node.textContent = count.toLocaleString('en-US') + ' / ' + max.toLocaleString('en-US');
    node.classList.toggle('is-over', count > max);
    $('trim-btn').hidden = count <= max;
  }

  function setTagCount(count) {
    $('tag-count').textContent = count + ' location tag' + (count === 1 ? '' : 's');
  }

  function setDragOver(isOver) { $('dropzone').classList.toggle('is-dragover', isOver); }

  function setReading(isReading, fileName) {
    $('dropzone').classList.toggle('is-busy', isReading);
    $('choose-file-btn').disabled = isReading;
    if (isReading) showNotice('Reading ' + fileName + '…');
  }

  function showFileInfo(name, size, detail) {
    $('file-name').textContent = name;
    $('file-meta').textContent = formatSize(size) + (detail ? ' · ' + detail : '');
    $('file-info').hidden = false;
  }
  function clearFileInfo() { $('file-info').hidden = true; }

  // ---------- loading orb ----------
  function setStage(index) {
    Array.prototype.forEach.call(document.querySelectorAll('#stage-list li'), function (li, i) {
      li.classList.toggle('is-done', i < index);
      li.classList.toggle('is-active', i === index);
    });
    $('loading-label').textContent = STAGE_NAMES[index];
  }

  function startLoading() {
    $('empty-state').hidden = true;
    $('results').hidden = true;
    clearResultsError();
    $('loading').hidden = false;
    $('results-panel').setAttribute('aria-busy', 'true');
    setStage(0);
    stageTimers.forEach(clearTimeout);
    stageTimers = [
      setTimeout(function () { setStage(1); }, STAGE_DELAYS_MS[0]),
      setTimeout(function () { setStage(2); }, STAGE_DELAYS_MS[1])
    ];
  }

  function stopLoading() {
    stageTimers.forEach(clearTimeout);
    stageTimers = [];
    $('loading').hidden = true;
    $('results-panel').setAttribute('aria-busy', 'false');
  }

  function showResultsError(message) {
    const box = $('results-error');
    box.textContent = message;
    box.hidden = false;
    $('results').hidden = true;
    $('empty-state').hidden = true;
  }
  function clearResultsError() { const box = $('results-error'); box.textContent = ''; box.hidden = true; }

  // ---------- accuracy gauge ----------
  function updateGauges(verification) {
    const pct = verification ? verification.percentage : null;
    Array.prototype.forEach.call(document.querySelectorAll('[data-gauge]'), function (gauge) {
      const fill = gauge.querySelector('.gauge-fill');
      fill.style.strokeDasharray = String(GAUGE_LENGTH);
      fill.style.strokeDashoffset = String(GAUGE_LENGTH * (1 - (pct === null ? 0 : pct) / 100));
      gauge.querySelector('.gauge-value').textContent = pct === null ? '—' : pct + '%';
      gauge.classList.remove('gauge--high', 'gauge--mid', 'gauge--low', 'gauge--none');
      gauge.classList.add(pct === null ? 'gauge--none' : pct >= 80 ? 'gauge--high' : pct >= 50 ? 'gauge--mid' : 'gauge--low');
      gauge.setAttribute('aria-label', pct === null ? 'No items to verify' : 'Quote verification: ' + pct + ' percent');
    });
  }

  function bannerText(verification) {
    if (verification.total === 0) return 'There were no generated items to verify.';
    return verification.verified + ' of ' + verification.total +
      ' generated items have a quote that was found in your material. ' +
      'This measures quote matching, not whether every statement is perfectly accurate.';
  }

  // ---------- result cards ----------
  function badge(isVerified) {
    return el('span', 'badge ' + (isVerified ? 'badge-verified' : 'badge-unverified'), isVerified ? 'Verified' : 'Unverified');
  }

  function locationChip(entry, check) {
    if (check.status === 'ok') return el('span', 'loc-chip', entry.location.trim());
    if (check.status === 'none') return el('span', 'loc-chip loc-muted', 'No location tags');
    const labels = { missing: 'Location missing', invalid: 'Invalid location', not_in_source: 'Location not in material' };
    const chip = el('span', 'loc-chip loc-warn', labels[check.status] || 'Location problem');
    chip.title = check.message;
    return chip;
  }

  function renderItem(entry) {
    const result = state.verification.results[entry.id];
    const article = el('article', 'item');
    if (entry.section === 'glossary') article.appendChild(el('h4', 'item-title', entry.term || '(no term)'));
    if (entry.section === 'qa') article.appendChild(el('h4', 'item-title', entry.question || '(no question)'));
    article.appendChild(el('p', 'item-text', typeof entry.text === 'string' ? entry.text : ''));

    if (typeof entry.quote === 'string' && entry.quote.trim()) {
      article.appendChild(el('blockquote', 'quote ' + (result.quote.verified ? 'is-verified' : 'is-unverified'), entry.quote));
    } else {
      article.appendChild(el('p', 'quote-missing', 'No quote was provided for this item.'));
    }

    const meta = el('div', 'item-meta');
    meta.appendChild(badge(result.quote.verified));
    meta.appendChild(locationChip(entry, result.location));
    const seeButton = el('button', 'btn btn-quiet', 'See in source');
    seeButton.type = 'button';
    seeButton.addEventListener('click', function () {
      showView('verify');
      selectVerifyItem(entry.id);
    });
    meta.appendChild(seeButton);
    article.appendChild(meta);

    if (!result.quote.verified) article.appendChild(el('p', 'item-reason', result.quote.message));
    if (result.location.status !== 'ok' && result.location.status !== 'none') {
      article.appendChild(el('p', 'item-reason', result.location.message));
    }
    return article;
  }

  function renderSection(key) {
    const body = document.querySelector('#panel-' + key + ' .panel-body');
    body.textContent = '';
    const items = state.verification.items.filter(function (item) { return item.section === key; });
    if (!items.length) body.appendChild(el('p', 'empty-section', 'Nothing was generated for this section.'));

    if (key === 'notes') {
      let group = null;
      let currentNote = null;
      items.forEach(function (entry) {
        if (entry.noteIndex !== currentNote) {
          currentNote = entry.noteIndex;
          group = el('section', 'note-group');
          group.appendChild(el('h4', null, entry.heading || 'Notes'));
          body.appendChild(group);
        }
        group.appendChild(renderItem(entry));
      });
    } else {
      items.forEach(function (entry) { body.appendChild(renderItem(entry)); });
    }

    const tab = $('tab-' + key);
    tab.textContent = LABELS[key] + ' ';
    tab.appendChild(el('span', 'tab-count', String(items.length)));
  }

  function renderNotFound(list) {
    const ul = $('not-found-list');
    ul.textContent = '';
    (Array.isArray(list) ? list : []).forEach(function (entry) { ul.appendChild(el('li', null, String(entry))); });
    $('not-found').hidden = ul.children.length === 0;
  }

  // ---------- verify view ----------
  function renderSourceViewer(entry, result) {
    const viewer = $('source-viewer');
    const source = state.source;
    viewer.textContent = '';

    const quoteRange = result.quote.verified ? { start: result.quote.start, end: result.quote.end } : null;
    const passageRange = Verify.findLocationPassage(source, entry.location);

    const points = [0, source.length];
    [quoteRange, passageRange].forEach(function (range) {
      if (range) points.push(range.start, range.end);
    });
    const sorted = Array.from(new Set(points)).sort(function (a, b) { return a - b; });

    let target = null;
    for (let i = 0; i < sorted.length - 1; i += 1) {
      const start = sorted[i];
      const end = sorted[i + 1];
      if (end <= start) continue;
      const piece = source.slice(start, end);
      const inQuote = quoteRange && start >= quoteRange.start && end <= quoteRange.end;
      const inPassage = passageRange && start >= passageRange.start && end <= passageRange.end;
      if (inQuote || inPassage) {
        const span = el('span', inQuote ? 'source-hit' : 'source-passage', piece);
        viewer.appendChild(span);
        if (inQuote && !target) target = span;
        if (!inQuote && !target) target = span;
      } else {
        viewer.appendChild(document.createTextNode(piece));
      }
    }
    if (target) viewer.scrollTop = Math.max(0, target.offsetTop - viewer.clientHeight / 3);

    let note;
    if (result.quote.verified) {
      note = 'The quote was found in your material and is highlighted below.';
    } else if (passageRange) {
      note = 'No matching quote was found. Your material is shown below; the shaded part is the text under ' +
        entry.location.trim() + ', where the quote was expected.';
    } else {
      note = 'No matching passage was identified, so nothing is highlighted. Your material is shown below.';
    }
    $('source-note').textContent = note;
  }

  function selectVerifyItem(id) {
    const entry = state.verification.items.find(function (item) { return item.id === id; });
    if (!entry) return;
    state.selectedId = id;
    Array.prototype.forEach.call(document.querySelectorAll('.verify-row'), function (row) {
      row.classList.toggle('is-selected', row.dataset.id === id);
    });

    const result = state.verification.results[id];
    const detail = $('verify-detail');
    detail.textContent = '';
    detail.appendChild(el('p', 'detail-label', LABELS[entry.section]));
    if (entry.term) detail.appendChild(el('h3', null, entry.term));
    if (entry.question) detail.appendChild(el('h3', null, entry.question));
    detail.appendChild(el('p', 'item-text', typeof entry.text === 'string' ? entry.text : ''));

    detail.appendChild(el('p', 'detail-label', 'AI quote'));
    if (typeof entry.quote === 'string' && entry.quote.trim()) {
      detail.appendChild(el('blockquote', 'quote ' + (result.quote.verified ? 'is-verified' : 'is-unverified'), entry.quote));
    } else {
      detail.appendChild(el('p', 'quote-missing', 'No quote was provided.'));
    }

    const status = el('div', 'item-meta');
    status.appendChild(badge(result.quote.verified));
    status.appendChild(el('span', null, result.quote.message));
    detail.appendChild(status);

    const where = el('div', 'item-meta');
    where.appendChild(locationChip(entry, result.location));
    where.appendChild(el('span', null, result.location.message));
    detail.appendChild(where);

    renderSourceViewer(entry, result);
  }

  function renderVerifyList() {
    const list = $('verify-list');
    list.textContent = '';
    const items = state.verification.items.filter(function (item) {
      return state.filter === 'all' || !state.verification.results[item.id].quote.verified;
    });
    if (!items.length) list.appendChild(el('p', 'empty-section', 'No items to show.'));
    items.forEach(function (entry) {
      const result = state.verification.results[entry.id];
      const row = el('button', 'verify-row');
      row.type = 'button';
      row.dataset.id = entry.id;
      const label = entry.term || entry.question || entry.text || '(empty)';
      row.appendChild(el('span', 'verify-row-text', String(label).slice(0, 90)));
      const meta = el('span', 'verify-row-meta');
      meta.appendChild(badge(result.quote.verified));
      meta.appendChild(locationChip(entry, result.location));
      row.appendChild(meta);
      row.addEventListener('click', function () { selectVerifyItem(entry.id); });
      list.appendChild(row);
    });
    return items;
  }

  function setFilter(filter) {
    state.filter = filter;
    $('filter-all').classList.toggle('is-active', filter === 'all');
    $('filter-unverified').classList.toggle('is-active', filter === 'unverified');
    if (!state.verification) return;
    const items = renderVerifyList();
    if (items.length) selectVerifyItem(items[0].id);
    else { $('verify-detail').textContent = ''; $('source-viewer').textContent = ''; $('source-note').textContent = ''; }
  }

  function setupVerifyView() {
    $('filter-all').addEventListener('click', function () { setFilter('all'); });
    $('filter-unverified').addEventListener('click', function () { setFilter('unverified'); });
    $('nav-notes').addEventListener('click', function () { showView('notes'); });
    $('nav-verify').addEventListener('click', function () { showView('verify'); });
  }

  function renderVerifyView() {
    const verification = state.verification;
    $('verify-empty').hidden = true;
    $('verify-content').hidden = false;
    $('verify-summary').textContent = bannerText(verification);
    state.filter = 'all';
    $('filter-all').classList.add('is-active');
    $('filter-unverified').classList.remove('is-active');
    renderVerifyList();
    const firstBad = verification.items.find(function (item) { return !verification.results[item.id].quote.verified; });
    const first = firstBad || verification.items[0];
    if (first) selectVerifyItem(first.id);
  }

  // ---------- main entry ----------
  function renderResults(data, verification, source) {
    state.verification = verification;
    state.source = source;
    TAB_ORDER.forEach(renderSection);
    renderNotFound(data.not_found);
    $('verify-banner').textContent = bannerText(verification);
    updateGauges(verification);
    renderVerifyView();
    $('empty-state').hidden = true;
    clearResultsError();
    $('results').hidden = false;
    showTab('notes');
  }

  return {
    setupTheme: setupTheme,
    setupTabs: setupTabs,
    setupVerifyView: setupVerifyView,
    showView: showView,
    showError: showError,
    clearError: clearError,
    showNotice: showNotice,
    clearNotice: clearNotice,
    toast: toast,
    setCharCount: setCharCount,
    setTagCount: setTagCount,
    setDragOver: setDragOver,
    setReading: setReading,
    showFileInfo: showFileInfo,
    clearFileInfo: clearFileInfo,
    startLoading: startLoading,
    setStage: setStage,
    stopLoading: stopLoading,
    showResultsError: showResultsError,
    clearResultsError: clearResultsError,
    updateGauges: updateGauges,
    renderResults: renderResults
  };
})();