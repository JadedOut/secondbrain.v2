// Module-level state
let overlayHost = null;
let shadowRoot = null;
let debounceTimer = null;
let currentQuery = '';
let selectedIndex = -1;
let currentResults = [];

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === 'extract') {
    try {
      const result = extractPage();
      sendResponse(result);
    } catch (err) {
      sendResponse({ error: err.message });
    }
  } else if (request.type === 'toggle-overlay') {
    if (overlayHost) {
      destroyOverlay();
    } else {
      createOverlay();
    }
  } else if (request.type === 'search_result') {
    if (shadowRoot) {
      renderResults(request.results);
    }
  } else if (request.type === 'search_error') {
    if (shadowRoot) {
      renderError(request.error);
    }
  }
  return true;
});

function createOverlay() {
  overlayHost = document.createElement('div');
  overlayHost.id = 'secondbrain-overlay-host';
  shadowRoot = overlayHost.attachShadow({ mode: 'closed' });

  // Styles
  const style = document.createElement('style');
  style.textContent = `
.sb-overlay {
  position: fixed;
  top: 0; left: 0; right: 0; bottom: 0;
  background: rgba(0, 0, 0, 0.5);
  z-index: 999999;
  display: flex;
  justify-content: center;
  padding-top: 80px;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}
.sb-panel {
  width: 580px;
  max-height: 480px;
  background: #1e1e2e;
  border: 1px solid #313244;
  border-radius: 12px;
  box-shadow: 0 25px 50px rgba(0,0,0,0.5);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  align-self: flex-start;
}
.sb-header {
  padding: 16px;
  border-bottom: 1px solid #313244;
  display: flex;
  align-items: center;
  gap: 8px;
}
.sb-input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  color: #cdd6f4;
  font-size: 16px;
  font-family: inherit;
}
.sb-input::placeholder { color: #6c7086; }
.sb-shortcut {
  color: #6c7086;
  font-size: 11px;
  white-space: nowrap;
}
.sb-results {
  flex: 1;
  overflow-y: auto;
  padding: 4px 0;
}
.sb-result-item {
  padding: 10px 16px;
  cursor: pointer;
  border-bottom: 1px solid #313244;
}
.sb-result-item:last-child { border-bottom: none; }
.sb-result-item:hover, .sb-result-item.sb-selected {
  background: #313244;
}
.sb-result-title {
  color: #cdd6f4;
  font-size: 14px;
  font-weight: 500;
  margin-bottom: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-result-meta {
  color: #6c7086;
  font-size: 12px;
  margin-bottom: 4px;
  display: flex;
  gap: 8px;
}
.sb-result-snippet {
  color: #a6adc8;
  font-size: 13px;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.sb-result-snippet mark {
  background: rgba(249, 226, 175, 0.25);
  color: #f9e2af;
  border-radius: 2px;
  padding: 0 1px;
}
.sb-empty, .sb-loading, .sb-error {
  color: #6c7086;
  font-size: 14px;
  text-align: center;
  padding: 32px 16px;
}
.sb-loading::after {
  content: '';
  display: inline-block;
  width: 16px; height: 16px;
  border: 2px solid #6c7086;
  border-top-color: #cdd6f4;
  border-radius: 50%;
  animation: sb-spin 0.6s linear infinite;
  vertical-align: middle;
  margin-left: 8px;
}
@keyframes sb-spin { to { transform: rotate(360deg); } }
.sb-footer {
  padding: 8px 16px;
  border-top: 1px solid #313244;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.sb-footer-text { color: #6c7086; font-size: 11px; }
.sb-footer-hint { color: #585b70; font-size: 11px; }
`;
  shadowRoot.appendChild(style);

  // Build DOM structure
  const overlay = document.createElement('div');
  overlay.className = 'sb-overlay';

  const panel = document.createElement('div');
  panel.className = 'sb-panel';

  // Header
  const header = document.createElement('div');
  header.className = 'sb-header';

  const input = document.createElement('input');
  input.className = 'sb-input';
  input.type = 'text';
  input.placeholder = 'Search your browsing history...';
  input.setAttribute('autofocus', '');

  const shortcut = document.createElement('span');
  shortcut.className = 'sb-shortcut';
  shortcut.textContent = 'ESC to close';

  header.appendChild(input);
  header.appendChild(shortcut);

  // Results
  const results = document.createElement('div');
  results.className = 'sb-results';

  const empty = document.createElement('div');
  empty.className = 'sb-empty';
  empty.textContent = 'Type to search your captured pages';
  results.appendChild(empty);

  // Footer
  const footer = document.createElement('div');
  footer.className = 'sb-footer';

  const footerText = document.createElement('span');
  footerText.className = 'sb-footer-text';
  footerText.textContent = 'Second Brain';

  const footerHint = document.createElement('span');
  footerHint.className = 'sb-footer-hint';
  footerHint.textContent = '\u2191\u2193 navigate \u00B7 Enter open \u00B7 Esc close';

  footer.appendChild(footerText);
  footer.appendChild(footerHint);

  // Assemble
  panel.appendChild(header);
  panel.appendChild(results);
  panel.appendChild(footer);
  overlay.appendChild(panel);
  shadowRoot.appendChild(overlay);

  document.body.appendChild(overlayHost);

  // Focus input
  input.focus();

  // Event listeners

  // Input debounce
  input.addEventListener('input', (e) => {
    const query = e.target.value.trim();
    clearTimeout(debounceTimer);
    if (!query) {
      currentQuery = '';
      renderEmpty('Type to search your captured pages');
      return;
    }
    currentQuery = query;
    debounceTimer = setTimeout(() => {
      renderLoading();
      chrome.runtime.sendMessage({ type: 'search_fts', query: query, limit: 5 });
    }, 300);
  });

  // Keydown navigation
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      destroyOverlay();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (currentResults.length > 0) {
        selectedIndex = Math.min(selectedIndex + 1, currentResults.length - 1);
        updateSelection();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIndex = Math.max(selectedIndex - 1, -1);
      updateSelection();
    } else if (e.key === 'Enter') {
      if (selectedIndex >= 0 && currentResults[selectedIndex]) {
        window.open(currentResults[selectedIndex].url, '_blank');
        destroyOverlay();
      }
    }
  });

  // Click backdrop to dismiss
  overlay.addEventListener('click', (e) => {
    if (!panel.contains(e.target)) {
      destroyOverlay();
    }
  });
}

function destroyOverlay() {
  if (overlayHost) {
    overlayHost.remove();
    overlayHost = null;
    shadowRoot = null;
    currentResults = [];
    selectedIndex = -1;
    currentQuery = '';
    clearTimeout(debounceTimer);
  }
}

function renderResults(results) {
  const container = shadowRoot.querySelector('.sb-results');
  container.innerHTML = '';

  if (results.length === 0) {
    const emptyDiv = document.createElement('div');
    emptyDiv.className = 'sb-empty';
    emptyDiv.textContent = "No results for '" + currentQuery + "'";
    container.appendChild(emptyDiv);
    currentResults = [];
    selectedIndex = -1;
    return;
  }

  currentResults = results;
  selectedIndex = -1;

  results.forEach((result, index) => {
    const item = document.createElement('div');
    item.className = 'sb-result-item';

    const title = document.createElement('div');
    title.className = 'sb-result-title';
    title.textContent = result.title || result.url;

    const meta = document.createElement('div');
    meta.className = 'sb-result-meta';
    meta.textContent = result.domain + ' \u00B7 ' + formatRelativeDate(result.capturedAt);

    const snippet = document.createElement('div');
    snippet.className = 'sb-result-snippet';
    snippet.innerHTML = highlightTerms(result.snippet || '', currentQuery);

    item.appendChild(title);
    item.appendChild(meta);
    item.appendChild(snippet);

    item.addEventListener('click', () => {
      window.open(result.url, '_blank');
      destroyOverlay();
    });

    container.appendChild(item);
  });
}

function renderLoading() {
  const container = shadowRoot.querySelector('.sb-results');
  container.innerHTML = '<div class="sb-loading">Searching</div>';
}

function renderEmpty(text) {
  const container = shadowRoot.querySelector('.sb-results');
  container.innerHTML = '<div class="sb-empty">' + text + '</div>';
}

function renderError(error) {
  const container = shadowRoot.querySelector('.sb-results');
  container.innerHTML = '<div class="sb-error">Search error: ' + error + '</div>';
}

function highlightTerms(text, query) {
  if (!query) return text;
  const words = query.split(/\s+/).filter(Boolean);
  const escaped = words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (escaped.length === 0) return text;
  const pattern = new RegExp('(' + escaped.join('|') + ')', 'gi');
  return text.replace(pattern, '<mark>$&</mark>');
}

function formatRelativeDate(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  const now = new Date();
  const diff = Math.floor((now - date) / 1000);

  if (diff < 60) return 'just now';
  if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
  if (diff < 604800) return Math.floor(diff / 86400) + 'd ago';

  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function updateSelection() {
  if (!shadowRoot) return;
  const items = shadowRoot.querySelectorAll('.sb-result-item');
  items.forEach((item, i) => {
    if (i === selectedIndex) {
      item.classList.add('sb-selected');
      item.scrollIntoView({ block: 'nearest' });
    } else {
      item.classList.remove('sb-selected');
    }
  });
}

function extractPage() {
  const docClone = document.cloneNode(true);
  const reader = new Readability(docClone);
  const article = reader.parse();

  if (!article || !article.textContent || article.textContent.trim().length < 50) {
    return {
      error: 'extraction_empty',
      title: document.title,
      url: location.href,
      textContent: ''
    };
  }

  return {
    title: article.title || document.title,
    textContent: article.textContent.trim(),
    url: location.href,
    excerpt: article.excerpt || '',
    byline: article.byline || '',
    siteName: article.siteName || ''
  };
}
