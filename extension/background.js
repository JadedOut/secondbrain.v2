// === Constants ===
const NATIVE_HOST_NAME = 'com.secondbrain.host';
const FOCUS_THRESHOLD_MS = 10_000;       // 10 seconds
const RECONNECT_INITIAL_MS = 30_000;     // 30 seconds
const RECONNECT_MAX_MS = 300_000;        // 5 minutes
const BADGE_FLASH_MS = 3_000;            // 3 seconds

// === State ===
let port = null;
let reconnectDelay = RECONNECT_INITIAL_MS;
let reconnectTimer = null;
let tabFocusTimes = new Map(); // tabId -> { focusStart, url, captured }
let activeTabId = null;
let pendingSearchTabId = null;
let pendingCallbacks = new Map(); // responseType -> sendResponse callback

// === Native Messaging Port Lifecycle ===

function connectNative() {
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port.onMessage.addListener(onNativeMessage);
    port.onDisconnect.addListener(onNativeDisconnect);
    reconnectDelay = RECONNECT_INITIAL_MS;
    console.log('[secondbrain] Connected to native host');
  } catch (err) {
    console.error('[secondbrain] Failed to connect to native host:', err);
    scheduleReconnect();
  }
}

function onNativeDisconnect() {
  const errorMsg = chrome.runtime.lastError?.message;
  console.warn('[secondbrain] Native host disconnected:', errorMsg || 'unknown reason');
  port = null;
  scheduleReconnect();
}

function scheduleReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }
  console.log(`[secondbrain] Reconnecting in ${reconnectDelay / 1000}s`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNative();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}

function onNativeMessage(msg) {
  if (!msg || !msg.type) {
    console.warn('[secondbrain] Received unknown message from native host:', msg);
    return;
  }

  switch (msg.type) {
    case 'capture_result':
      if (msg.status === 'written') {
        flashBadge('#4CAF50', '\u2713');
      } else if (msg.status === 'skipped_duplicate') {
        // No badge flash for duplicates
        console.log('[secondbrain] Skipped duplicate:', msg.url);
      } else if (msg.status === 'skipped_blocked') {
        flashBadge('#F44336', '\u2717');
        console.log('[secondbrain] Skipped blocked URL:', msg.url);
      }
      break;

    case 'capture_error':
      flashBadge('#F44336', '\u2717');
      console.error('[secondbrain] Capture error:', msg.error);
      break;

    case 'pong':
      console.log('[secondbrain] Received pong from native host');
      break;

    case 'search_result':
      console.log('[secondbrain] Search results:', msg.results.length, 'found');
      if (pendingSearchTabId != null) {
        chrome.tabs.sendMessage(pendingSearchTabId, {
          type: 'search_result',
          results: msg.results,
          totalCount: msg.totalCount
        });
      }
      break;

    case 'search_error':
      console.error('[secondbrain] Search error:', msg.error);
      if (pendingSearchTabId != null) {
        chrome.tabs.sendMessage(pendingSearchTabId, {
          type: 'search_error',
          error: msg.error
        });
      }
      break;

    case 'stats_result':
    case 'blocklist_result':
    case 'blocklist_updated':
    case 'config_result': {
      const callback = pendingCallbacks.get(msg.type);
      if (callback) {
        pendingCallbacks.delete(msg.type);
        callback(msg);
      }
      break;
    }

    default:
      console.warn('[secondbrain] Unknown message type:', msg.type);
  }
}

// === Badge Feedback ===

function flashBadge(color, text) {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
  setTimeout(() => {
    chrome.action.setBadgeText({ text: '' });
  }, BADGE_FLASH_MS);
}

// === Capture Trigger ===

async function triggerCapture(tabId) {
  if (!port) {
    console.warn('[secondbrain] Cannot capture: native host not connected');
    return;
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (err) {
    console.warn('[secondbrain] Cannot get tab info:', err);
    return;
  }

  if (tab.incognito) {
    console.log('[secondbrain] Skipping incognito tab');
    return;
  }

  // Skip non-http(s) pages
  if (!tab.url || (!tab.url.startsWith('http://') && !tab.url.startsWith('https://'))) {
    return;
  }

  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, { type: 'extract' });
  } catch (err) {
    console.warn('[secondbrain] Content script extraction failed:', err.message);
    flashBadge('#F44336', '\u2717');
    return;
  }

  if (!response || response.error || !response.textContent || response.textContent.length < 50) {
    if (response?.error && response.error !== 'extraction_empty') {
      flashBadge('#F44336', '\u2717');
    }
    return;
  }

  try {
    port.postMessage({
      type: 'capture_page',
      url: response.url,
      title: response.title,
      text: response.textContent,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('[secondbrain] Failed to send to native host:', err);
    flashBadge('#F44336', '\u2717');
  }

  // Mark as captured
  const entry = tabFocusTimes.get(tabId);
  if (entry) {
    entry.captured = true;
  }
}

function sendSearchQuery(query, limit = 5) {
  if (!port) {
    console.warn('[secondbrain] Cannot search: native host not connected');
    return;
  }
  try {
    port.postMessage({ type: 'search_fts', query, limit });
  } catch (err) {
    console.error('[secondbrain] Failed to send search query:', err);
  }
}

// === Tab Focus Tracking ===

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const previousTabId = activeTabId;
  activeTabId = activeInfo.tabId;

  // Finalize previous tab
  if (previousTabId !== null && tabFocusTimes.has(previousTabId)) {
    const entry = tabFocusTimes.get(previousTabId);
    const focusDuration = Date.now() - entry.focusStart;
    if (focusDuration >= FOCUS_THRESHOLD_MS && !entry.captured) {
      triggerCapture(previousTabId);
    }
  }

  // Start tracking new tab
  let tab;
  try {
    tab = await chrome.tabs.get(activeInfo.tabId);
  } catch (err) {
    return;
  }

  tabFocusTimes.set(activeInfo.tabId, {
    focusStart: Date.now(),
    url: tab.url || '',
    captured: false
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabFocusTimes.has(tabId)) {
    const entry = tabFocusTimes.get(tabId);
    const focusDuration = Date.now() - entry.focusStart;
    if (focusDuration >= FOCUS_THRESHOLD_MS && !entry.captured) {
      triggerCapture(tabId);
    }
    tabFocusTimes.delete(tabId);
  }
  if (activeTabId === tabId) {
    activeTabId = null;
  }
});

// Periodic check: capture active tab if it has exceeded threshold
setInterval(() => {
  if (activeTabId !== null && tabFocusTimes.has(activeTabId)) {
    const entry = tabFocusTimes.get(activeTabId);
    const focusDuration = Date.now() - entry.focusStart;
    if (focusDuration >= FOCUS_THRESHOLD_MS && !entry.captured) {
      triggerCapture(activeTabId);
    }
  }
}, 1000);

// === SPA Navigation Detection ===

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId !== 0) return;
  const entry = tabFocusTimes.get(details.tabId);
  if (entry) {
    entry.url = details.url;
    entry.focusStart = Date.now();
    entry.captured = false;
  } else {
    tabFocusTimes.set(details.tabId, {
      focusStart: Date.now(),
      url: details.url,
      captured: false
    });
  }
});

chrome.webNavigation.onCompleted.addListener((details) => {
  if (details.frameId !== 0) return;
  const entry = tabFocusTimes.get(details.tabId);
  if (entry) {
    entry.url = details.url;
    entry.focusStart = Date.now();
    entry.captured = false;
  } else {
    tabFocusTimes.set(details.tabId, {
      focusStart: Date.now(),
      url: details.url,
      captured: false
    });
  }
});

// === Manual Capture Command ===

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'capture-now') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      triggerCapture(tab.id);
    }
  } else if (command === 'toggle-overlay') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'toggle-overlay' });
    }
  }
});

// === Content Script Messages ===

// Map of request type -> expected response type
const SETTINGS_RESPONSE_MAP = {
  'get_stats': 'stats_result',
  'get_blocklist': 'blocklist_result',
  'add_blocked_domain': 'blocklist_updated',
  'remove_blocked_domain': 'blocklist_updated',
  'get_config': 'config_result',
  'set_config': 'config_result',
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'search_fts' && sender.tab?.id != null) {
    pendingSearchTabId = sender.tab.id;
    sendSearchQuery(msg.query, msg.limit || 5);
    return false;
  }

  // Settings messages from options page
  const expectedResponse = SETTINGS_RESPONSE_MAP[msg.type];
  if (expectedResponse) {
    if (!port) {
      sendResponse({ type: 'error', error: 'Native host not connected' });
      return false;
    }
    pendingCallbacks.set(expectedResponse, sendResponse);
    try {
      port.postMessage(msg);
    } catch (err) {
      pendingCallbacks.delete(expectedResponse);
      sendResponse({ type: 'error', error: err.message });
    }
    return true; // async sendResponse
  }

  return false;
});

// === Startup ===
connectNative();
