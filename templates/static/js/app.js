/*
 * app.js - connects the page to the Flask backend.
 *
 * The text box is the ONE source of truth. Whatever is in it when you press Generate
 * (extracted, pasted or edited by you) is exactly what is sent to Flask.
 * The original file never leaves the browser.
 */
(function () {
  const REQUIRED_KEYS = ['notes', 'summary', 'key_takeaways', 'glossary', 'qa', 'not_found'];
  const COOLDOWN_SECONDS = 20;

  const sourceEl = document.getElementById('source-text');
  const generateBtn = document.getElementById('generate-btn');
  const generateLabel = document.getElementById('generate-label');
  const fileInput = document.getElementById('file-input');
  const dropzone = document.getElementById('dropzone');
  const maxLength = Number(sourceEl.dataset.maxLength) || 45000;

  let isGenerating = false;
  let isReadingFile = false;
  let cooldownLeft = 0;
  let cooldownTimer = null;
  let lastTagCount = 0;
  let lastResult = null; // { data, verification, source }

  // ---------- generate button ----------
  function refreshGenerateButton() {
    generateBtn.disabled = isGenerating || isReadingFile || cooldownLeft > 0;
    if (isGenerating) generateLabel.textContent = 'Generating…';
    else if (cooldownLeft > 0) generateLabel.textContent = 'Wait ' + cooldownLeft + 's';
    else generateLabel.textContent = 'Generate notes';
  }

  function startCooldown(seconds) {
    cooldownLeft = seconds;
    refreshGenerateButton();
    clearInterval(cooldownTimer);
    cooldownTimer = setInterval(function () {
      cooldownLeft -= 1;
      if (cooldownLeft <= 0) {
        cooldownLeft = 0;
        clearInterval(cooldownTimer);
      }
      refreshGenerateButton();
    }, 1000);
  }

  // ---------- text box ----------
  function updateCounters() {
    UI.setCharCount(sourceEl.value.length, maxLength);
    UI.setTagCount(Verify.countLocationTags(sourceEl.value));
  }

    function setSourceText(text) {
    sourceEl.value = text;
    lastTagCount = Verify.countLocationTags(text);
    UI.clearError();
    UI.clearNotice();
    updateCounters();
  }

  function handleSourceInput() {
    const tags = Verify.countLocationTags(sourceEl.value);
    if (tags < lastTagCount) {
      UI.showNotice('A location tag was removed or changed. Locations in the results may be wrong or missing.');
    }
    lastTagCount = tags;
    updateCounters();
  }

  function trimToLimit() {
    const text = sourceEl.value;
    if (text.length <= maxLength) return;
    let cut = text.lastIndexOf('\n', maxLength);
    if (cut < maxLength * 0.5) cut = maxLength;
    setSourceText(text.slice(0, cut).trimEnd());
    UI.showNotice('The text was cut to the first ' + maxLength.toLocaleString('en-US') + ' characters.');
  }

  // ---------- generation ----------
  async function handleGenerate() {
    if (isGenerating || isReadingFile || cooldownLeft > 0) return;

    const text = sourceEl.value; // always the current, possibly edited text
    if (!text.trim()) {
      UI.showError('Please paste or load some study material first.');
      return;
    }
    if (text.length > maxLength) {
      UI.showError('That text is ' + text.length.toLocaleString('en-US') + ' characters long. The limit is ' +
        maxLength.toLocaleString('en-US') + '. Use "Keep first ' + maxLength.toLocaleString('en-US') + ' characters" or shorten it.');
      return;
    }

    const payload = {
      text: text,
      options: {
        style: document.getElementById('opt-style').value,
        summary_length: document.getElementById('opt-length').value
      }
    };

    isGenerating = true;
    let sentRequest = false;
    let cooldownSeconds = COOLDOWN_SECONDS;
    UI.clearError();
    UI.startLoading();
    refreshGenerateButton();

    try {
      sentRequest = true;
      const response = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      let data = null;
      try {
        data = await response.json();
      } catch (parseError) {
        data = null;
      }

      if (!response.ok) {
        const retryAfter = Number(response.headers.get('Retry-After'));
        if (response.status === 429 && retryAfter > 0) cooldownSeconds = Math.max(COOLDOWN_SECONDS, retryAfter);
        throw new Error((data && data.error) || 'The server returned an error (' + response.status + '). Please try again.');
      }
      if (!data || REQUIRED_KEYS.some(function (key) { return !(key in data); })) {
        throw new Error('The server sent an incomplete response. Please try again.');
      }

      // Stage 4 is real: the quotes are checked in this browser right now.
      UI.setStage(3);
      await new Promise(function (resolve) { setTimeout(resolve, 50); });
      const verification = Verify.verifyAll(data, text);
      lastResult = { data: data, verification: verification, source: text };
      UI.renderResults(data, verification, text);
      UI.showView('notes');
    } catch (error) {
      UI.showResultsError(error instanceof TypeError
        ? 'Could not reach the server. Make sure Flask is running (python app.py) and try again.'
        : error.message);
    } finally {
      isGenerating = false;
      UI.stopLoading();
      if (sentRequest) startCooldown(cooldownSeconds);
      else refreshGenerateButton();
    }
  }

  // ---------- files ----------
  async function handleFile(file) {
    if (!file || isReadingFile || isGenerating) return;
    isReadingFile = true;
    refreshGenerateButton();
    UI.clearError();
    UI.setReading(true, file.name);
    try {
      const result = await Extract.readFile(file);
      setSourceText(result.text);
      UI.showFileInfo(file.name, file.size, result.detail);
      if (result.notices.length) UI.showNotice(result.notices.join(' '));
      else UI.clearNotice();
    } catch (error) {
      UI.clearNotice();
      UI.clearFileInfo();
      UI.showError(error.message, error.code === 'scanned' ? 'warning' : 'error');
    } finally {
      isReadingFile = false;
      UI.setReading(false);
      refreshGenerateButton();
    }
  }

  function setupDropzone() {
    ['dragenter', 'dragover'].forEach(function (type) {
      dropzone.addEventListener(type, function (event) { event.preventDefault(); UI.setDragOver(true); });
    });
    dropzone.addEventListener('dragleave', function (event) {
      event.preventDefault();
      if (event.relatedTarget && dropzone.contains(event.relatedTarget)) return;
      UI.setDragOver(false);
    });
    dropzone.addEventListener('drop', function (event) {
      event.preventDefault();
      UI.setDragOver(false);
      const files = event.dataTransfer ? event.dataTransfer.files : [];
      if (files.length > 1) {
        UI.showError('Please drop one file at a time.');
        return;
      }
      handleFile(files[0]);
    });
    // Stop the browser from opening a file that is dropped outside the box.
    window.addEventListener('dragover', function (event) { event.preventDefault(); });
    window.addEventListener('drop', function (event) { event.preventDefault(); });

    document.getElementById('choose-file-btn').addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () {
      const file = fileInput.files[0];
      fileInput.value = ''; // lets the same file be chosen again
      handleFile(file);
    });
  }

  // ---------- copy and download ----------
  async function copyToClipboard(text, successMessage) {
    try {
      await Export.copyText(text);
      UI.toast(successMessage, false);
    } catch (error) {
      UI.toast('Copy failed. Try Download instead.', true);
    }
  }

  function setupExport() {
    document.getElementById('copy-all-btn').addEventListener('click', function () {
      if (lastResult) copyToClipboard(Export.buildDocument(lastResult.data, lastResult.verification, 'txt'), 'All notes copied.');
    });
    Array.prototype.forEach.call(document.querySelectorAll('.copy-section'), function (button) {
      button.addEventListener('click', function () {
        if (!lastResult) return;
        const key = button.dataset.section;
        copyToClipboard(Export.buildSection(key, lastResult.verification, 'txt'), Export.LABELS[key] + ' copied.');
      });
    });
    document.getElementById('download-txt-btn').addEventListener('click', function () {
      if (!lastResult) return;
      Export.download('ai-notes.txt', Export.buildDocument(lastResult.data, lastResult.verification, 'txt'), 'text/plain');
      UI.toast('Downloaded ai-notes.txt', false);
    });
    document.getElementById('download-md-btn').addEventListener('click', function () {
      if (!lastResult) return;
      Export.download('ai-notes.md', Export.buildDocument(lastResult.data, lastResult.verification, 'md'), 'text/markdown');
      UI.toast('Downloaded ai-notes.md', false);
    });
  }

  // ---------- start ----------
  UI.setupTheme();
  UI.setupTabs();
  UI.setupVerifyView();
  setupDropzone();
  setupExport();
  updateCounters();
  refreshGenerateButton();

  sourceEl.addEventListener('input', handleSourceInput);
  generateBtn.addEventListener('click', handleGenerate);
  document.getElementById('trim-btn').addEventListener('click', trimToLimit);
  document.getElementById('sample-btn').addEventListener('click', function () {
    UI.clearNotice();
    UI.clearFileInfo();
    setSourceText(JSON.parse(document.getElementById('sample-text').textContent));
  });
  document.getElementById('clear-btn').addEventListener('click', function () {
    UI.clearNotice();
    UI.clearFileInfo();
    setSourceText('');
  });
})();