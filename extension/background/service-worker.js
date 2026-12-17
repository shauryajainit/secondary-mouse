/**
 * extension/background/service-worker.js — Manifest V3 background coordinator.
 *
 * Key guarantees:
 * - Persistent chrome.runtime.connect port ('air-mouse-tracker') + 20s heartbeat.
 * - Strictly targets the active tab of the focused NORMAL browser window,
 *   re-resolving on tab activation, window focus changes, and stale/restricted states.
 * - Programmatically injects content/content.bundle.js into already-open tabs on
 *   install/update AND retries once on sendMessage failure when no receiver exists.
 * - Skips restricted pages (chrome://, Web Store, etc.) quietly with a clear badge
 *   & popup notice ("Air Mouse can't run on this page").
 * - Per-second SW hop diagnostics (rx/s, sendOk/s, sendFail/s, active tab, lastError).
 */

import { DEFAULT_CONFIG } from '../shared/config.js';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const WINDOW_TRACKER_URL = 'offscreen/offscreen.html?mode=window';
const SETUP_URL = 'setup/setup.html';
const INJECT_RETRY_COOLDOWN_MS = 1500;

let trackerPort = null;
let creatingOffscreenPromise = null;
let cachedActiveTabId = null;
let cachedActiveTabUrl = null;
let lastActiveTabCheckMs = 0;
let cachedShowDiagnostics = false;
let lastBadgeKey = null;
const lastInjectAttemptByTab = new Map();
const popupPorts = new Set();

// Per-second SW hop counters
let swRxWindow = 0;
let swSendOkWindow = 0;
let swSendFailWindow = 0;
let swCounterWindowStartMs = Date.now();
let swRxPerSec = 0;
let swSendOkPerSec = 0;
let swSendFailPerSec = 0;
let lastSendError = null;
let latestDiagnostics = null;

function isRestrictedUrl(url) {
  if (!url || typeof url !== 'string') return true;
  if (!/^https?:\/\//i.test(url)) return true;
  if (/^https?:\/\/chromewebstore\.google\.com(\/|$)/i.test(url)) return true;
  if (/^https?:\/\/chrome\.google\.com\/webstore(\/|$)/i.test(url)) return true;
  return false;
}

function flushSwCountersIfDue(force = false) {
  const now = Date.now();
  const elapsed = now - swCounterWindowStartMs;
  if (!force && elapsed < 1000) return;

  const denom = Math.max(250, elapsed);
  swRxPerSec = Math.round((swRxWindow * 1000) / denom);
  swSendOkPerSec = Math.round((swSendOkWindow * 1000) / denom);
  swSendFailPerSec = Math.round((swSendFailWindow * 1000) / denom);
  swRxWindow = 0;
  swSendOkWindow = 0;
  swSendFailWindow = 0;
  swCounterWindowStartMs = now;

  if (cachedShowDiagnostics) {
    console.info(
      `[Air Mouse SW] rx=${swRxPerSec}/s | sendOk=${swSendOkPerSec}/s fail=${swSendFailPerSec}/s | tab=${cachedActiveTabId ?? 'none'} ${cachedActiveTabUrl || '(none)'} | lastErr=${lastSendError || 'none'}`
    );
  }
}

function getSwStats() {
  if (Date.now() - swCounterWindowStartMs > 1500) {
    flushSwCountersIfDue(true);
  }
  return {
    swRxPerSec,
    relayedPerSec: swSendOkPerSec,
    swSendFailPerSec,
    activeTabId: cachedActiveTabId,
    activeTabUrl: cachedActiveTabUrl || '(none)',
    activeTabRestricted: isRestrictedUrl(cachedActiveTabUrl),
    lastSendError: lastSendError || null,
  };
}

async function getSettings() {
  const stored = await chrome.storage.sync.get('settings');
  const merged = { ...DEFAULT_CONFIG, ...(stored.settings || {}) };
  cachedShowDiagnostics = Boolean(merged.showDiagnostics);
  return merged;
}

async function getRuntimeState() {
  const data = await chrome.storage.local.get([
    'enabled',
    'cameraGranted',
    'status',
    'lastError',
    'lastErrorCode',
    'activeHostMode',
    'activeTabRestricted',
  ]);
  return {
    enabled: Boolean(data.enabled),
    cameraGranted: Boolean(data.cameraGranted),
    status: data.status || 'idle',
    lastError: data.lastError || null,
    lastErrorCode: data.lastErrorCode || null,
    activeHostMode: data.activeHostMode || 'offscreen',
    activeTabRestricted: Boolean(data.activeTabRestricted),
  };
}

async function setBadge(enabled, { error = false, restricted = false } = {}) {
  const key = error ? 'err' : enabled ? (restricted ? 'restricted' : 'on') : 'off';
  if (key === lastBadgeKey) return;
  lastBadgeKey = key;
  try {
    if (error) {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
      await chrome.action.setTitle({ title: 'Air Mouse — Error (open popup for details)' });
      return;
    }
    if (enabled && restricted) {
      await chrome.action.setBadgeText({ text: '—' });
      await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      await chrome.action.setTitle({ title: "Air Mouse can't run on this page" });
      return;
    }
    if (enabled) {
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ color: '#0ea5e9' });
      await chrome.action.setTitle({ title: 'Air Mouse — ON (Alt+Shift+A)' });
    } else {
      await chrome.action.setBadgeText({ text: 'OFF' });
      await chrome.action.setBadgeBackgroundColor({ color: '#475569' });
      await chrome.action.setTitle({ title: 'Air Mouse — OFF (Alt+Shift+A)' });
    }
  } catch {
    // Ignore badge errors during startup/shutdown
  }
}

function sendToTracker(msg) {
  if (trackerPort) {
    try {
      trackerPort.postMessage(msg);
      return true;
    } catch {
      trackerPort = null;
    }
  }
  chrome.runtime.sendMessage({ target: 'offscreen', ...msg }).catch(() => {});
  return false;
}

function broadcastToPopups(msg) {
  for (const port of popupPorts) {
    try {
      port.postMessage(msg);
    } catch {
      popupPorts.delete(port);
    }
  }
}

// --- Offscreen Document & Popup-Window Host Management ---

async function hasOffscreenDocument() {
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return false;
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return false;
  }

  creatingOffscreenPromise = (async () => {
    if (await hasOffscreenDocument()) return;
    console.info('[Air Mouse SW] Creating offscreen tracker document');
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA'],
      justification: 'Run local MediaPipe webcam hand tracking continuously across tabs.',
    });
  })();

  try {
    await creatingOffscreenPromise;
    return true;
  } finally {
    creatingOffscreenPromise = null;
  }
}

async function closeOffscreenDocument() {
  if (!(await hasOffscreenDocument())) return;
  sendToTracker({ type: 'OFFSCREEN_STOP' });
  try {
    await chrome.offscreen.closeDocument();
  } catch {
    // Ignore if already closed
  }
}

async function getTrackerWindowId() {
  const { trackerWindowId = null } = await chrome.storage.session.get('trackerWindowId');
  if (!trackerWindowId) return null;
  try {
    const win = await chrome.windows.get(trackerWindowId);
    return win?.id ?? null;
  } catch {
    await chrome.storage.session.set({ trackerWindowId: null });
    return null;
  }
}

async function ensureTrackerWindow() {
  const existingId = await getTrackerWindowId();
  if (existingId) return existingId;

  console.info('[Air Mouse SW] Opening 320x240 unfocused tracker popup window');
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(WINDOW_TRACKER_URL),
    type: 'popup',
    width: 320,
    height: 240,
    focused: false,
  });
  await chrome.storage.session.set({ trackerWindowId: win?.id ?? null });
  return win?.id ?? null;
}

async function closeTrackerWindow() {
  const winId = await getTrackerWindowId();
  if (!winId) return;
  sendToTracker({ type: 'OFFSCREEN_STOP' });
  await chrome.storage.session.set({ trackerWindowId: null });
  try {
    await chrome.windows.remove(winId);
  } catch {
    // Already closed
  }
}

// --- Active Tab Resolution & Robust Injection ---

async function updateRestrictedIndicator(tabUrl) {
  const restricted = isRestrictedUrl(tabUrl);
  const { enabled, activeTabRestricted } = await getRuntimeState();
  if (restricted !== activeTabRestricted) {
    await chrome.storage.local.set({ activeTabRestricted: restricted });
  }
  if (enabled) {
    await setBadge(true, { restricted });
  }
}

/**
 * Always resolves the active tab of the focused NORMAL browser window
 * (ignoring extension popups, DevTools windows, and the 320x240 tracker popup).
 */
async function refreshActiveTab() {
  lastActiveTabCheckMs = Date.now();
  const trackerWinId = await getTrackerWindowId();

  // 1. Prefer the last-focused NORMAL browser window
  try {
    const win = await chrome.windows.getLastFocused({
      populate: true,
      windowTypes: ['normal'],
    });
    if (win && win.id !== trackerWinId) {
      const activeTab = win.tabs?.find((t) => t.active);
      if (activeTab) {
        cachedActiveTabId = activeTab.id;
        cachedActiveTabUrl = activeTab.url || null;
        await updateRestrictedIndicator(cachedActiveTabUrl);
        return activeTab;
      }
    }
  } catch {
    // Fallback below
  }

  // 2. Fallback: query active tabs across normal windows
  try {
    const tabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
    const candidate =
      tabs.find((t) => t.windowId !== trackerWinId && !isRestrictedUrl(t.url)) ||
      tabs.find((t) => t.windowId !== trackerWinId) ||
      null;
    cachedActiveTabId = candidate?.id ?? null;
    cachedActiveTabUrl = candidate?.url ?? null;
    await updateRestrictedIndicator(cachedActiveTabUrl);
    return candidate;
  } catch {
    cachedActiveTabId = null;
    cachedActiveTabUrl = null;
    return null;
  }
}

async function injectContentScriptIntoTab(tabId, tabUrl) {
  if (!tabId || isRestrictedUrl(tabUrl)) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/content.bundle.js'],
    });
    if (cachedShowDiagnostics) {
      console.info(`[Air Mouse SW] Programmatically injected content script into tab ${tabId}`);
    }
    return true;
  } catch (err) {
    lastSendError = `inject failed (tab ${tabId}): ${err?.message || err}`;
    if (cachedShowDiagnostics) {
      console.warn(`[Air Mouse SW] ${lastSendError}`);
    }
    return false;
  }
}

/**
 * Inject content script into all already-open http/https tabs on install or update
 * so users do not need to reload existing tabs.
 */
async function injectIntoOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const tab of tabs) {
      if (!tab.id || isRestrictedUrl(tab.url)) continue;
      await injectContentScriptIntoTab(tab.id, tab.url);
    }
  } catch {
    // Ignore errors during startup sweep
  }
}

async function sendToTabSafe(tabId, tabUrl, message, allowLazyInject = false) {
  if (!tabId || isRestrictedUrl(tabUrl)) return false;

  try {
    await chrome.tabs.sendMessage(tabId, message);
    lastSendError = null;
    return true;
  } catch (err) {
    const errMsg = String(err?.message || err || 'Unknown sendMessage error');
    lastSendError = errMsg;

    const missingReceiver =
      errMsg.includes('Receiving end does not exist') ||
      errMsg.includes('Could not establish connection');

    if (allowLazyInject && missingReceiver) {
      const now = Date.now();
      const prevAttempt = lastInjectAttemptByTab.get(tabId) || 0;
      if (now - prevAttempt >= INJECT_RETRY_COOLDOWN_MS) {
        lastInjectAttemptByTab.set(tabId, now);
        const injected = await injectContentScriptIntoTab(tabId, tabUrl);
        if (injected) {
          try {
            const settings = await getSettings();
            await chrome.tabs.sendMessage(tabId, { type: 'AIR_MOUSE_SETTINGS', settings });
            await chrome.tabs.sendMessage(tabId, message);
            lastSendError = null;
            return true;
          } catch (retryErr) {
            lastSendError = `retry failed: ${retryErr?.message || retryErr}`;
            if (cachedShowDiagnostics) {
              console.warn(`[Air Mouse SW] sendMessage retry failed on tab ${tabId}:`, lastSendError);
            }
          }
        }
      }
    } else if (cachedShowDiagnostics) {
      console.warn(`[Air Mouse SW] sendMessage failed on tab ${tabId} (${tabUrl}):`, errMsg);
    }

    return false;
  }
}

async function notifyPreviousTabDeactivate(tabId, tabUrl) {
  if (!tabId || isRestrictedUrl(tabUrl)) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'AIR_MOUSE_DEACTIVATE' });
  } catch {
    // Fail quietly
  }
}

async function openSetupPage() {
  const setupUrl = chrome.runtime.getURL(SETUP_URL);
  const existing = await chrome.tabs.query({ url: setupUrl });
  if (existing.length > 0 && existing[0].id) {
    await chrome.tabs.update(existing[0].id, { active: true });
    if (existing[0].windowId) {
      await chrome.windows.update(existing[0].windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: setupUrl });
}

// --- Start / Stop / Fallback Host Switch ---

async function startAirMouse(forcedHostMode = null, reason = 'user-start') {
  const { transitionLock = false } = await chrome.storage.session.get('transitionLock');
  if (transitionLock) return { ok: false, reason: 'busy' };

  await chrome.storage.session.set({ transitionLock: true });
  try {
    const settings = await getSettings();
    const hostMode =
      forcedHostMode || (settings.trackerHostMode === 'window' ? 'window' : 'offscreen');

    const activeTab = await refreshActiveTab();
    const restricted = isRestrictedUrl(activeTab?.url);

    await chrome.storage.local.set({
      enabled: true,
      status: 'starting',
      activeHostMode: hostMode,
      activeTabRestricted: restricted,
      lastError: null,
      lastErrorCode: null,
    });
    await setBadge(true, { restricted });

    if (hostMode === 'window') {
      await closeOffscreenDocument();
      await ensureTrackerWindow();
    } else {
      await closeTrackerWindow();
      await ensureOffscreenDocument();
    }

    if (trackerPort) {
      sendToTracker({
        type: 'OFFSCREEN_START',
        settings,
        previewEnabled: popupPorts.size > 0,
        reason,
      });
    }

    if (activeTab?.id && !restricted) {
      await sendToTabSafe(
        activeTab.id,
        activeTab.url,
        { type: 'AIR_MOUSE_SETTINGS', settings },
        true
      );
    }

    return { ok: true, hostMode };
  } catch (err) {
    const message = err?.message || 'Could not start Air Mouse tracker.';
    await chrome.storage.local.set({
      enabled: false,
      status: 'error',
      lastError: message,
      lastErrorCode: 'START_FAILED',
    });
    await setBadge(false, { error: true });
    await closeOffscreenDocument();
    await closeTrackerWindow();
    return { ok: false, error: message };
  } finally {
    await chrome.storage.session.set({ transitionLock: false });
  }
}

async function stopAirMouse() {
  const { transitionLock = false } = await chrome.storage.session.get('transitionLock');
  if (transitionLock) return { ok: false, reason: 'busy' };

  await chrome.storage.session.set({ transitionLock: true });
  try {
    await chrome.storage.local.set({
      enabled: false,
      status: 'idle',
      activeTabRestricted: false,
    });
    await setBadge(false);
    await closeOffscreenDocument();
    await closeTrackerWindow();
    trackerPort = null;
    latestDiagnostics = null;
    swRxPerSec = 0;
    swSendOkPerSec = 0;
    swSendFailPerSec = 0;

    const activeTab = await refreshActiveTab();
    if (activeTab?.id) {
      await notifyPreviousTabDeactivate(activeTab.id, activeTab.url);
    }
    return { ok: true };
  } finally {
    await chrome.storage.session.set({ transitionLock: false });
  }
}

async function switchToPopupWindowFallback(reason) {
  console.warn(
    `[Air Mouse SW] Offscreen throttled (${reason}) — switching to 320x240 popup window host`
  );
  await closeOffscreenDocument();
  trackerPort = null;
  await startAirMouse('window', `fallback-${reason}`);
}

async function toggleAirMouse() {
  const state = await getRuntimeState();
  if (state.enabled) {
    return stopAirMouse();
  }
  return startAirMouse();
}

// --- Extension Lifecycle ---

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  const existing = await chrome.storage.sync.get('settings');
  await chrome.storage.sync.set({
    settings: { ...DEFAULT_CONFIG, ...(existing.settings || {}) },
  });
  await chrome.storage.local.set({
    enabled: false,
    status: 'idle',
    activeHostMode: 'offscreen',
    activeTabRestricted: false,
    lastError: null,
  });
  await setBadge(false);

  // Inject into already-open http/https tabs so users don't need to reload pages
  await injectIntoOpenTabs();

  if (reason === 'install') {
    await openSetupPage();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.local.set({
    enabled: false,
    status: 'idle',
    activeTabRestricted: false,
    lastError: null,
  });
  await chrome.storage.session.set({ transitionLock: false, trackerWindowId: null });
  await setBadge(false);
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-air-mouse') {
    await toggleAirMouse();
  }
});

// --- Tab & Window Focus Tracking ---

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const trackerWinId = await getTrackerWindowId();
  if (windowId === trackerWinId) return;

  const prevTabId = cachedActiveTabId;
  const prevTabUrl = cachedActiveTabUrl;
  if (prevTabId && prevTabId !== tabId) {
    await notifyPreviousTabDeactivate(prevTabId, prevTabUrl);
  }

  try {
    const tab = await chrome.tabs.get(tabId);
    cachedActiveTabId = tab.id;
    cachedActiveTabUrl = tab.url || null;
    lastActiveTabCheckMs = Date.now();
    await updateRestrictedIndicator(cachedActiveTabUrl);

    const { enabled } = await getRuntimeState();
    if (enabled && !isRestrictedUrl(cachedActiveTabUrl)) {
      const settings = await getSettings();
      await sendToTabSafe(
        cachedActiveTabId,
        cachedActiveTabUrl,
        { type: 'AIR_MOUSE_SETTINGS', settings },
        true
      );
    }
  } catch {
    cachedActiveTabId = null;
    cachedActiveTabUrl = null;
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (tabId === cachedActiveTabId && changeInfo.url) {
    cachedActiveTabUrl = changeInfo.url;
    await updateRestrictedIndicator(cachedActiveTabUrl);
  }
  if (changeInfo.status === 'loading') {
    lastInjectAttemptByTab.delete(tabId);
  }
  if (changeInfo.status === 'complete' && tabId === cachedActiveTabId) {
    cachedActiveTabUrl = tab.url || cachedActiveTabUrl;
    await updateRestrictedIndicator(cachedActiveTabUrl);
    const { enabled } = await getRuntimeState();
    if (enabled && !isRestrictedUrl(cachedActiveTabUrl)) {
      const settings = await getSettings();
      await sendToTabSafe(tabId, cachedActiveTabUrl, { type: 'AIR_MOUSE_SETTINGS', settings }, true);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  lastInjectAttemptByTab.delete(tabId);
  if (tabId === cachedActiveTabId) {
    cachedActiveTabId = null;
    cachedActiveTabUrl = null;
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const trackerWinId = await getTrackerWindowId();
  if (windowId === trackerWinId) return;

  const prevTabId = cachedActiveTabId;
  const prevTabUrl = cachedActiveTabUrl;
  const activeTab = await refreshActiveTab();
  if (prevTabId && prevTabId !== activeTab?.id) {
    await notifyPreviousTabDeactivate(prevTabId, prevTabUrl);
  }
  const { enabled } = await getRuntimeState();
  if (enabled && activeTab?.id && !isRestrictedUrl(activeTab.url)) {
    const settings = await getSettings();
    await sendToTabSafe(activeTab.id, activeTab.url, { type: 'AIR_MOUSE_SETTINGS', settings }, true);
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const { trackerWindowId = null } = await chrome.storage.session.get('trackerWindowId');
  if (trackerWindowId && windowId === trackerWindowId) {
    await chrome.storage.session.set({ trackerWindowId: null });
    const { enabled } = await getRuntimeState();
    if (enabled) {
      console.info('[Air Mouse SW] Tracker popup window closed by user — stopping Air Mouse');
      await stopAirMouse();
    }
  }
});

// --- Live Settings Sync Broadcast ---

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== 'sync' || !changes.settings) return;
  const prev = { ...DEFAULT_CONFIG, ...(changes.settings.oldValue || {}) };
  const settings = { ...DEFAULT_CONFIG, ...(changes.settings.newValue || {}) };
  cachedShowDiagnostics = Boolean(settings.showDiagnostics);

  sendToTracker({ type: 'OFFSCREEN_SETTINGS', settings });

  if (cachedActiveTabId && !isRestrictedUrl(cachedActiveTabUrl)) {
    await sendToTabSafe(cachedActiveTabId, cachedActiveTabUrl, {
      type: 'AIR_MOUSE_SETTINGS',
      settings,
    });
  }

  if (prev.trackerHostMode !== settings.trackerHostMode) {
    const { enabled } = await getRuntimeState();
    if (enabled) {
      await stopAirMouse();
      await startAirMouse(
        settings.trackerHostMode === 'window' ? 'window' : 'offscreen',
        'host-mode-setting-changed'
      );
    }
  }
});

// --- Persistent Ports: Tracker ('air-mouse-tracker') & Popup ('popup-preview') ---

chrome.runtime.onConnect.addListener(async (port) => {
  if (port.name === 'air-mouse-tracker') {
    trackerPort = port;

    port.onMessage.addListener(async (message) => {
      if (!message) return;

      switch (message.type) {
        case 'TRACKER_HELLO': {
          const state = await getRuntimeState();
          const settings = await getSettings();
          await chrome.storage.local.set({ activeHostMode: message.hostMode || 'offscreen' });
          if (state.enabled && !message.running) {
            sendToTracker({
              type: 'OFFSCREEN_START',
              settings,
              previewEnabled: popupPorts.size > 0,
              reason: 'port-hello-start',
            });
          } else if (state.enabled && message.running) {
            sendToTracker({ type: 'OFFSCREEN_SETTINGS', settings });
            sendToTracker({ type: 'OFFSCREEN_SET_PREVIEW', enabled: popupPorts.size > 0 });
          }
          break;
        }
        case 'HEARTBEAT': {
          try {
            port.postMessage({ type: 'HEARTBEAT_ACK', ts: Date.now() });
          } catch {
            // Ignore
          }
          break;
        }
        case 'AIR_MOUSE_FRAME': {
          swRxWindow += 1;
          // While the toolbar popup is open, pause relaying frames to the webpage so
          // page events can never steal focus or fight with the user's real mouse.
          if (popupPorts.size > 0) {
            flushSwCountersIfDue(false);
            break;
          }

          const now = Date.now();
          // Re-resolve active tab (read-only) if missing, or every 1s on a restricted tab
          if (
            !cachedActiveTabId ||
            (isRestrictedUrl(cachedActiveTabUrl) && now - lastActiveTabCheckMs >= 1000)
          ) {
            await refreshActiveTab();
          }

          if (cachedActiveTabId && !isRestrictedUrl(cachedActiveTabUrl)) {
            const ok = await sendToTabSafe(cachedActiveTabId, cachedActiveTabUrl, message, true);
            if (ok) {
              swSendOkWindow += 1;
            } else {
              swSendFailWindow += 1;
            }
          }
          flushSwCountersIfDue(false);
          break;
        }
        case 'OFFSCREEN_PREVIEW_FRAME': {
          broadcastToPopups(message);
          break;
        }
        case 'TRACKER_DIAGNOSTICS': {
          latestDiagnostics = {
            ...(message.diagnostics || {}),
            ...getSwStats(),
          };
          broadcastToPopups({
            type: 'TRACKER_DIAGNOSTICS',
            diagnostics: latestDiagnostics,
          });
          break;
        }
        case 'TRACKER_THROTTLED': {
          // Never create a fallback popup window while the toolbar popup is open (would steal focus)
          if (popupPorts.size > 0) break;
          const state = await getRuntimeState();
          if (state.enabled && state.activeHostMode === 'offscreen') {
            await switchToPopupWindowFallback(message.reason || 'stalled');
          }
          break;
        }
        case 'OFFSCREEN_STATUS': {
          const activeTab = await refreshActiveTab();
          const restricted = isRestrictedUrl(activeTab?.url);
          const update = {
            status: message.state,
            activeHostMode: message.hostMode || 'offscreen',
            activeTabRestricted: restricted,
          };
          if (message.state === 'running') {
            update.cameraGranted = true;
            update.lastError = null;
            update.lastErrorCode = null;
            await setBadge(true, { restricted });
          }
          await chrome.storage.local.set(update);
          break;
        }
        case 'OFFSCREEN_ERROR': {
          const isDenied = message.code === 'CAMERA_DENIED';
          await chrome.storage.local.set({
            enabled: false,
            status: 'error',
            lastError: message.message || 'Camera tracking failed.',
            lastErrorCode: message.code || 'UNKNOWN_ERROR',
            ...(isDenied ? { cameraGranted: false } : {}),
          });
          await setBadge(false, { error: true });
          await closeOffscreenDocument();
          await closeTrackerWindow();
          break;
        }
        default:
          break;
      }
    });

    port.onDisconnect.addListener(() => {
      if (trackerPort === port) {
        trackerPort = null;
      }
    });
    return;
  }

  if (port.name === 'popup-preview') {
    popupPorts.add(port);
    // Lightweight toggle: start preview frames without restarting the tracker
    sendToTracker({ type: 'OFFSCREEN_SET_PREVIEW', enabled: true });

    // Hide virtual cursor on the page cleanly while user interacts with the popup
    if (cachedActiveTabId && !isRestrictedUrl(cachedActiveTabUrl)) {
      notifyPreviousTabDeactivate(cachedActiveTabId, cachedActiveTabUrl);
    }

    if (latestDiagnostics) {
      try {
        port.postMessage({
          type: 'TRACKER_DIAGNOSTICS',
          diagnostics: { ...latestDiagnostics, ...getSwStats() },
        });
      } catch {
        // Ignore
      }
    }

    port.onDisconnect.addListener(() => {
      popupPorts.delete(port);
      if (popupPorts.size === 0) {
        sendToTracker({ type: 'OFFSCREEN_SET_PREVIEW', enabled: false });
      }
    });
  }
});

// --- One-shot Message Router (Popup / Setup / Content Script) ---

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;

  (async () => {
    switch (message.type) {
      case 'GET_STATE': {
        // Strictly fast & read-only — never mutates tabs/windows/badge when popup opens!
        const state = await getRuntimeState();
        const settings = await getSettings();
        sendResponse({
          ...state,
          settings,
          diagnostics: latestDiagnostics
            ? { ...latestDiagnostics, ...getSwStats() }
            : getSwStats(),
        });
        break;
      }
      case 'SET_ENABLED': {
        const res = message.enabled ? await startAirMouse() : await stopAirMouse();
        sendResponse(res);
        break;
      }
      case 'TOGGLE_ENABLED': {
        const res = await toggleAirMouse();
        sendResponse(res);
        break;
      }
      case 'OPEN_SETUP': {
        await openSetupPage();
        sendResponse({ ok: true });
        break;
      }
      case 'CAMERA_PERMISSION_GRANTED': {
        await chrome.storage.local.set({
          cameraGranted: true,
          lastError: null,
          lastErrorCode: null,
        });
        if (message.autoStart) {
          const res = await startAirMouse();
          sendResponse(res);
        } else {
          sendResponse({ ok: true });
        }
        break;
      }
      case 'OPEN_LINK_NEW_TAB': {
        const url = message.url;
        if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
          await chrome.tabs.create({ url, active: false });
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false });
        }
        break;
      }
      case 'CONTENT_READY': {
        const settings = await getSettings();
        sendResponse({ settings });
        break;
      }
      default:
        sendResponse({ ok: false });
    }
  })();

  return true;
});
