// === Communication with background.js ===

function sendToBackground(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (response) => {
      resolve(response);
    });
  });
}

// === Rendering ===

function renderStats(stats) {
  document.getElementById('stat-pages').textContent = stats.pageCount.toLocaleString();
  document.getElementById('stat-storage').textContent = stats.storageMb + ' MB';
  document.getElementById('stat-oldest').textContent = stats.oldestCapture
    ? new Date(stats.oldestCapture).toLocaleDateString()
    : '—';
  document.getElementById('stat-newest').textContent = stats.newestCapture
    ? new Date(stats.newestCapture).toLocaleDateString()
    : '—';

  const topDomainsEl = document.getElementById('top-domains');
  if (stats.topDomains && stats.topDomains.length > 0) {
    let html = '<h3>Top Domains</h3>';
    for (const d of stats.topDomains) {
      html += `<div class="domain-row"><span>${escapeHtml(d.domain)}</span><span class="count">${d.count}</span></div>`;
    }
    topDomainsEl.innerHTML = html;
  } else {
    topDomainsEl.innerHTML = '';
  }
}

function renderBlocklist(domains) {
  const container = document.getElementById('blocklist-tags');
  if (!domains || domains.length === 0) {
    container.innerHTML = '<span class="hint">No blocked domains</span>';
    return;
  }
  container.innerHTML = '';
  for (const domain of domains) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.innerHTML = `${escapeHtml(domain)} <button class="remove-btn" data-domain="${escapeHtml(domain)}">&times;</button>`;
    container.appendChild(tag);
  }

  // Attach remove handlers
  container.querySelectorAll('.remove-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const domain = btn.getAttribute('data-domain');
      const result = await sendToBackground({ type: 'remove_blocked_domain', domain });
      if (result && result.type === 'blocklist_updated') {
        renderBlocklist(result.domains);
      }
    });
  });
}

function updateConnectionStatus(connected) {
  const indicator = document.getElementById('connection-status');
  const dot = indicator.querySelector('.dot');
  const label = indicator.querySelector('.label');
  if (connected) {
    dot.className = 'dot connected';
    label.textContent = 'Connected to native host';
  } else {
    dot.className = 'dot disconnected';
    label.textContent = 'Not connected';
  }
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// === TTL Slider ===

let ttlDebounceTimer = null;

function setupTtlSlider() {
  const slider = document.getElementById('ttl-slider');
  const valueLabel = document.getElementById('ttl-value');

  slider.addEventListener('input', () => {
    valueLabel.textContent = slider.value;
  });

  slider.addEventListener('change', () => {
    if (ttlDebounceTimer) {
      clearTimeout(ttlDebounceTimer);
    }
    ttlDebounceTimer = setTimeout(async () => {
      await sendToBackground({ type: 'set_config', ttlDays: parseInt(slider.value, 10) });
    }, 300);
  });
}

// === Add Domain ===

function setupAddDomain() {
  const input = document.getElementById('domain-input');
  const btn = document.getElementById('add-domain-btn');

  async function addDomain() {
    const domain = input.value.trim().toLowerCase();
    if (!domain) return;
    input.value = '';
    const result = await sendToBackground({ type: 'add_blocked_domain', domain });
    if (result && result.type === 'blocklist_updated') {
      renderBlocklist(result.domains);
    }
  }

  btn.addEventListener('click', addDomain);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      addDomain();
    }
  });
}

// === API Keys ===

function setupApiKeys(hasGeminiKey) {
  const statusEl = document.getElementById('gemini-key-status');
  const input = document.getElementById('gemini-key-input');
  const btn = document.getElementById('save-gemini-key-btn');
  const feedback = document.getElementById('gemini-key-feedback');

  function updateStatus(has) {
    if (has) {
      statusEl.textContent = 'saved';
      statusEl.className = 'key-status saved';
      input.placeholder = '••••••••  (enter new key to replace)';
    } else {
      statusEl.textContent = 'not set';
      statusEl.className = 'key-status not-set';
      input.placeholder = 'AIza...';
    }
  }

  updateStatus(hasGeminiKey);

  btn.addEventListener('click', async () => {
    const key = input.value.trim();
    if (!key) {
      feedback.textContent = 'Enter a key first.';
      feedback.style.color = '#f38ba8';
      setTimeout(() => { feedback.textContent = ''; }, 2000);
      return;
    }
    const result = await sendToBackground({ type: 'set_config', geminiApiKey: key });
    if (result && result.type === 'config_result') {
      input.value = '';
      updateStatus(result.hasGeminiKey);
      feedback.textContent = 'Key saved.';
      feedback.style.color = '#a6e3a1';
      setTimeout(() => { feedback.textContent = ''; }, 3000);
    } else {
      feedback.textContent = 'Save failed — native host not connected?';
      feedback.style.color = '#f38ba8';
      setTimeout(() => { feedback.textContent = ''; }, 3000);
    }
  });
}

// === Init ===

document.addEventListener('DOMContentLoaded', async () => {
  setupTtlSlider();
  setupAddDomain();

  const [stats, blocklist, config] = await Promise.all([
    sendToBackground({ type: 'get_stats' }),
    sendToBackground({ type: 'get_blocklist' }),
    sendToBackground({ type: 'get_config' }),
  ]);

  if (stats && stats.type === 'stats_result') {
    renderStats(stats);
  }
  if (blocklist && blocklist.type === 'blocklist_result') {
    renderBlocklist(blocklist.domains);
  }
  if (config && config.type === 'config_result') {
    document.getElementById('ttl-slider').value = config.ttlDays;
    document.getElementById('ttl-value').textContent = config.ttlDays;
    setupApiKeys(config.hasGeminiKey ?? false);
  }

  // Connection status based on whether we got a valid stats response
  updateConnectionStatus(stats && stats.type === 'stats_result');
});
