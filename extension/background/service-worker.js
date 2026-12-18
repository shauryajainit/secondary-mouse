/**
 * extension/background/service-worker.js — Manifest V3 background coordinator.
 *
 * Key guarantees:
 * - NO chrome.action.onClicked listener (preserves action.default_popup).
 * - Tracking runs strictly in the hidden chrome.offscreen document (never spawns a
 *   visible popup window that steals focus or blocks Chrome's UI thread).
 * - Persistent chrome.runtime.connect ports on BOTH hops:
 *     1. offscreen -> SW ('air-mouse-tracker')
 *     2. content script -> SW ('air-mouse-content')
 *   Zero per-frame chrome.tabs.sendMessage overhead!
 * - Side Panel fallback control surface openable via toolbar action context menu,
 *   keyboard shortcut (Alt+Shift+S), or button inside the popup.
 * - Dynamic numHands switching: 1 hand by default, 2 only while annotation mode is active.
 */

import { DEFAULT_CONFIG } from '../shared/config.js';
import { clampActiveRegionMargin } from '../shared/cursor.js';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const SETUP_URL = 'setup/setup.html';
const SIDE_PANEL_MENU_ID = 'open-air-mouse-side-panel';
const INJECT_RETRY_COOLDOWN_MS = 1500;

let trackerPort = null;
let creatingOffscreenPromise = null;
let cachedActiveTabId = null;
let cachedActiveTabUrl = null;
let lastActiveTabCheckMs = 0;
let cachedShowDiagnostics = false;
let lastBadgeKey = null;

const lastInjectAttemptByTab = new Map();
const contentPortsByTab = new Map();
const annotationActiveByTab = new Map();
const toolbarPopupPorts = new Set();
const sidepanelPorts = new Set();

// Per-second SW hop counters & latency telemetry
let swRxWindow = 0;
let swSendOkWindow = 0;
let swSendFailWindow = 0;
let swCounterWindowStartMs = Date.now();
let swRxPerSec = 0;
let swSendOkPerSec = 0;
let swSendFailPerSec = 0;
let lastSendError = null;
let latestDiagnostics = null;
let latestContentLatency = null;
let emaSwHopMs = 0;

function isRestrictedUrl(url) {
  if (!url || typeof url !== 'string') return true;
  if (!/^https?:\/\//i.test(url)) return true;
  if (/^https?:\/\/chromewebstore\.google\.com(\/|$)/i.test(url)) return true;
  if (/^https?:\/\/chrome\.google\.com\/webstore(\/|$)/i.test(url)) return true;
  return false;
}

function hasAnyPreviewConsumer() {
  return toolbarPopupPorts.size > 0 || sidepanelPorts.size > 0;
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
      `[Air Mouse SW] rx=${swRxPerSec}/s | portSendOk=${swSendOkPerSec}/s fail=${swSendFailPerSec}/s | swHop=${emaSwHopMs.toFixed(1)}ms | tab=${cachedActiveTabId ?? 'none'} | lastErr=${lastSendError || 'none'}`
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
    swHopMs: Number(emaSwHopMs.toFixed(1)),
    activeTabId: cachedActiveTabId,
    activeTabUrl: cachedActiveTabUrl || '(none)',
    activeTabRestricted: isRestrictedUrl(cachedActiveTabUrl),
    contentPortConnected: Boolean(cachedActiveTabId && contentPortsByTab.has(cachedActiveTabId)),
    lastSendError: lastSendError || null,
    contentLatency: latestContentLatency,
  };
}

async function getSettings() {
  const stored = await chrome.storage.sync.get('settings');
  const merged = { ...DEFAULT_CONFIG, ...(stored.settings || {}) };
  merged.activeRegionMargin = clampActiveRegionMargin(merged.activeRegionMargin);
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
    activeHostMode: 'offscreen',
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
      await chrome.action.setTitle({ title: 'Air Mouse — Error (open popup or side panel)' });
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

function broadcastToUiPorts(msg) {
  for (const port of toolbarPopupPorts) {
    try {
      port.postMessage(msg);
    } catch {
      toolbarPopupPorts.delete(port);
    }
  }
  for (const port of sidepanelPorts) {
    try {
      port.postMessage(msg);
    } catch {
      sidepanelPorts.delete(port);
    }
  }
}

function syncTrackerNumHands() {
  const activeAnn = Boolean(cachedActiveTabId && annotationActiveByTab.get(cachedActiveTabId));
  sendToTracker({ type: 'OFFSCREEN_SET_NUM_HANDS', numHands: activeAnn ? 2 : 1 });
}

// --- Offscreen Document Management (Sole Tracker Host — Never Spawns Popup Windows) ---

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

// --- Active Tab Resolution & Content Port Delivery ---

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

async function refreshActiveTab() {
  lastActiveTabCheckMs = Date.now();

  try {
    const win = await chrome.windows.getLastFocused({
      populate: true,
      windowTypes: ['normal'],
    });
    if (win) {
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

  try {
    const tabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
    const candidate = tabs.find((t) => !isRestrictedUrl(t.url)) || tabs[0] || null;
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

/**
 * Fast-path port delivery to a tab's content script (zero per-frame await/IPC channel setup).
 * If no port is connected yet on a valid http/https tab, lazily injects the content script
 * on a cooldown so the port connects automatically.
 */
function postToContentTab(tabId, tabUrl, message, allowLazyInject = false) {
  if (!tabId || isRestrictedUrl(tabUrl)) return false;

  const port = contentPortsByTab.get(tabId);
  if (port) {
    try {
      port.postMessage(message);
      lastSendError = null;
      return true;
    } catch (err) {
      contentPortsByTab.delete(tabId);
      lastSendError = String(err?.message || err || 'Content port post failed');
    }
  }

  if (allowLazyInject) {
    const now = Date.now();
    const prevAttempt = lastInjectAttemptByTab.get(tabId) || 0;
    if (now - prevAttempt >= INJECT_RETRY_COOLDOWN_MS) {
      lastInjectAttemptByTab.set(tabId, now);
      injectContentScriptIntoTab(tabId, tabUrl).catch(() => {});
    }
  }

  return false;
}

function notifyTabDeactivate(tabId, tabUrl) {
  if (!tabId || isRestrictedUrl(tabUrl)) return;
  const port = contentPortsByTab.get(tabId);
  if (port) {
    try {
      port.postMessage({ type: 'AIR_MOUSE_DEACTIVATE' });
      return;
    } catch {
      contentPortsByTab.delete(tabId);
    }
  }
  chrome.tabs.sendMessage(tabId, { type: 'AIR_MOUSE_DEACTIVATE' }).catch(() => {});
}

async function openSetupPage() {
  const setupUrl = chrome.runtime.getURL(SETUP_URL);
  const existing = await chrome.tabs.query({ url: setupUrl });
  if (existing.length > 0 && existing[0].id) {
    await chrome.tabs.update(existing[0].id, { active: true });
    return;
  }
  await chrome.tabs.create({ url: setupUrl });
}

function setupContextMenus() {
  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create(
        {
          id: SIDE_PANEL_MENU_ID,
          title: 'Open Air Mouse Side Panel',
          contexts: ['action'],
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    });
  } catch {
    // Ignore if contextMenus unavailable
  }
}

// --- Start / Stop / Toggle ---

const TRANSITION_LOCK_TTL_MS = 5000;
let lastToggleTriggerMs = 0;

async function acquireTransitionLock() {
  const now = Date.now();
  const { transitionLockUntilMs = 0 } = await chrome.storage.session.get('transitionLockUntilMs');
  if (transitionLockUntilMs > now) return false;
  await chrome.storage.session.set({ transitionLockUntilMs: now + TRANSITION_LOCK_TTL_MS });
  return true;
}

async function releaseTransitionLock() {
  await chrome.storage.session.set({ transitionLockUntilMs: 0 });
}

function sendToastToActiveTab(message, kind = 'info') {
  if (!cachedActiveTabId || isRestrictedUrl(cachedActiveTabUrl)) return;
  postToContentTab(cachedActiveTabId, cachedActiveTabUrl, {
    type: 'AIR_MOUSE_TOAST',
    message,
    kind,
  });
}

async function startAirMouse(reason = 'user-start') {
  if (!(await acquireTransitionLock())) return { ok: false, reason: 'busy' };

  try {
    const settings = await getSettings();
    const activeTab = await refreshActiveTab();
    const restricted = isRestrictedUrl(activeTab?.url);

    await chrome.storage.local.set({
      enabled: true,
      status: 'starting',
      activeHostMode: 'offscreen',
      activeTabRestricted: restricted,
      lastError: null,
      lastErrorCode: null,
    });
    await setBadge(true, { restricted });

    await ensureOffscreenDocument();

    const activeAnn = Boolean(activeTab?.id && annotationActiveByTab.get(activeTab.id));
    if (trackerPort) {
      sendToTracker({
        type: 'OFFSCREEN_START',
        settings,
        previewEnabled: hasAnyPreviewConsumer(),
        numHands: activeAnn ? 2 : 1,
        reason,
      });
    }

    if (activeTab?.id && !restricted) {
      const sent = postToContentTab(
        activeTab.id,
        activeTab.url,
        { type: 'AIR_MOUSE_SETTINGS', settings },
        true
      );
      if (sent) {
        postToContentTab(activeTab.id, activeTab.url, { type: 'AIR_MOUSE_ACTIVE', enabled: true });
      }
    }

    if (reason === 'shortcut') {
      sendToastToActiveTab('Air Mouse ON');
    }

    return { ok: true, hostMode: 'offscreen' };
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
    return { ok: false, error: message };
  } finally {
    await releaseTransitionLock();
  }
}

async function stopAirMouse(reason = 'user-stop') {
  if (!(await acquireTransitionLock())) return { ok: false, reason: 'busy' };

  try {
    await chrome.storage.local.set({
      enabled: false,
      status: 'idle',
      activeTabRestricted: false,
    });
    await setBadge(false);
    await closeOffscreenDocument();
    trackerPort = null;
    latestDiagnostics = null;
    latestContentLatency = null;
    swRxPerSec = 0;
    swSendOkPerSec = 0;
    swSendFailPerSec = 0;

    for (const [tabId, port] of contentPortsByTab.entries()) {
      try {
        port.postMessage({ type: 'AIR_MOUSE_DEACTIVATE' });
        if (reason === 'shortcut' && tabId === cachedActiveTabId) {
          port.postMessage({ type: 'AIR_MOUSE_TOAST', message: 'Air Mouse OFF', kind: 'info' });
        }
      } catch {
        contentPortsByTab.delete(tabId);
      }
    }
    return { ok: true };
  } finally {
    await releaseTransitionLock();
  }
}

async function toggleAirMouse(reason = 'shortcut') {
  // Deduplicate rapid triggers (e.g. if both chrome.commands and in-page fallback fire)
  const now = Date.now();
  if (now - lastToggleTriggerMs < 350) {
    return { ok: true, deduped: true };
  }
  lastToggleTriggerMs = now;

  const state = await getRuntimeState();
  if (state.enabled) {
    return stopAirMouse(reason);
  }
  return startAirMouse(reason);
}

// --- Extension Lifecycle ---

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  setupContextMenus();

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
  await chrome.storage.session.set({ transitionLockUntilMs: 0 });
  await setBadge(false);

  await injectIntoOpenTabs();

  if (reason === 'install') {
    await openSetupPage();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  setupContextMenus();
  await chrome.storage.local.set({
    enabled: false,
    status: 'idle',
    activeHostMode: 'offscreen',
    activeTabRestricted: false,
    lastError: null,
  });
  await chrome.storage.session.set({ transitionLockUntilMs: 0 });
  await setBadge(false);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === SIDE_PANEL_MENU_ID && tab?.windowId) {
    // Call sidePanel.open synchronously (no await before it) to preserve user gesture!
    chrome.sidePanel.open({ windowId: tab.windowId }).catch((err) => {
      console.warn('[Air Mouse SW] Could not open side panel:', err);
    });
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'toggle-air-mouse') {
    toggleAirMouse('shortcut').catch((err) => {
      console.warn('[Air Mouse SW] Toggle shortcut failed:', err);
    });
    return;
  }
  if (command === 'open-side-panel') {
    // Call sidePanel.open synchronously using the event's `tab` arg (no await before it!)
    if (tab?.windowId) {
      chrome.sidePanel.open({ windowId: tab.windowId }).catch((err) => {
        console.warn('[Air Mouse SW] Side panel shortcut failed:', err);
      });
    } else {
      (async () => {
        try {
          const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
          if (win?.id) await chrome.sidePanel.open({ windowId: win.id });
        } catch (err) {
          console.warn('[Air Mouse SW] Side panel fallback open failed:', err);
        }
      })();
    }
  }
});

// --- Tab & Window Focus Tracking (Strictly Read-Only — Never Steals Focus) ---

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const prevTabId = cachedActiveTabId;
  const prevTabUrl = cachedActiveTabUrl;
  if (prevTabId && prevTabId !== tabId) {
    notifyTabDeactivate(prevTabId, prevTabUrl);
  }

  try {
    const tab = await chrome.tabs.get(tabId);
    cachedActiveTabId = tab.id;
    cachedActiveTabUrl = tab.url || null;
    lastActiveTabCheckMs = Date.now();
    await updateRestrictedIndicator(cachedActiveTabUrl);

    const { enabled } = await getRuntimeState();
    if (enabled) {
      syncTrackerNumHands();
      if (!isRestrictedUrl(cachedActiveTabUrl)) {
        const settings = await getSettings();
        postToContentTab(
          cachedActiveTabId,
          cachedActiveTabUrl,
          { type: 'AIR_MOUSE_SETTINGS', settings },
          true
        );
        postToContentTab(cachedActiveTabId, cachedActiveTabUrl, {
          type: 'AIR_MOUSE_ACTIVE',
          enabled: true,
        });
      }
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
    annotationActiveByTab.delete(tabId);
  }
  if (changeInfo.status === 'complete' && tabId === cachedActiveTabId) {
    cachedActiveTabUrl = tab.url || cachedActiveTabUrl;
    await updateRestrictedIndicator(cachedActiveTabUrl);
    const { enabled } = await getRuntimeState();
    if (enabled && !isRestrictedUrl(cachedActiveTabUrl)) {
      const settings = await getSettings();
      postToContentTab(tabId, cachedActiveTabUrl, { type: 'AIR_MOUSE_SETTINGS', settings }, true);
      postToContentTab(tabId, cachedActiveTabUrl, { type: 'AIR_MOUSE_ACTIVE', enabled: true });
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  lastInjectAttemptByTab.delete(tabId);
  contentPortsByTab.delete(tabId);
  annotationActiveByTab.delete(tabId);
  if (tabId === cachedActiveTabId) {
    cachedActiveTabId = null;
    cachedActiveTabUrl = null;
    syncTrackerNumHands();
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;

  const prevTabId = cachedActiveTabId;
  const prevTabUrl = cachedActiveTabUrl;
  const activeTab = await refreshActiveTab();
  if (prevTabId && prevTabId !== activeTab?.id) {
    notifyTabDeactivate(prevTabId, prevTabUrl);
  }
  const { enabled } = await getRuntimeState();
  if (enabled) {
    syncTrackerNumHands();
    if (activeTab?.id && !isRestrictedUrl(activeTab.url)) {
      const settings = await getSettings();
      postToContentTab(activeTab.id, activeTab.url, { type: 'AIR_MOUSE_SETTINGS', settings }, true);
      postToContentTab(activeTab.id, activeTab.url, { type: 'AIR_MOUSE_ACTIVE', enabled: true });
    }
  }
});

// --- Live Settings Sync Broadcast ---

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== 'sync' || !changes.settings) return;
  const settings = { ...DEFAULT_CONFIG, ...(changes.settings.newValue || {}) };
  settings.activeRegionMargin = clampActiveRegionMargin(settings.activeRegionMargin);
  cachedShowDiagnostics = Boolean(settings.showDiagnostics);

  sendToTracker({ type: 'OFFSCREEN_SETTINGS', settings });

  for (const [tabId, port] of contentPortsByTab.entries()) {
    try {
      port.postMessage({ type: 'AIR_MOUSE_SETTINGS', settings });
    } catch {
      contentPortsByTab.delete(tabId);
    }
  }
});

// --- Persistent Ports: Tracker, Content Scripts, Toolbar Popup, Side Panel ---

chrome.runtime.onConnect.addListener(async (port) => {
  // 1. Offscreen Tracker Port
  if (port.name === 'air-mouse-tracker') {
    trackerPort = port;

    port.onMessage.addListener((message) => {
      if (!message) return;

      // Hot path: compact frame relay (synchronous — zero await!)
      if (message.t === 'F') {
        swRxWindow += 1;
        const swNow = Date.now();
        if (typeof message.ts === 'number') {
          const hop = Math.max(0, swNow - message.ts);
          emaSwHopMs = emaSwHopMs === 0 ? hop : emaSwHopMs * 0.8 + hop * 0.2;
        }

        // Pause relaying to webpage ONLY while the toolbar popup is open
        // (Side Panel stays open alongside the page so users can tune settings live!)
        if (toolbarPopupPorts.size > 0) {
          flushSwCountersIfDue(false);
          return;
        }

        if (
          !cachedActiveTabId ||
          (isRestrictedUrl(cachedActiveTabUrl) && swNow - lastActiveTabCheckMs >= 1000)
        ) {
          refreshActiveTab().catch(() => {});
        }

        if (cachedActiveTabId && !isRestrictedUrl(cachedActiveTabUrl)) {
          message.sw = swNow;
          const ok = postToContentTab(cachedActiveTabId, cachedActiveTabUrl, message, true);
          if (ok) {
            swSendOkWindow += 1;
          } else {
            swSendFailWindow += 1;
          }
        }
        flushSwCountersIfDue(false);
        return;
      }

      // Control / telemetry messages
      (async () => {
        switch (message.type) {
          case 'TRACKER_HELLO': {
            const state = await getRuntimeState();
            const settings = await getSettings();
            const activeAnn = Boolean(cachedActiveTabId && annotationActiveByTab.get(cachedActiveTabId));
            await chrome.storage.local.set({ activeHostMode: 'offscreen' });
            if (state.enabled && !message.running) {
              sendToTracker({
                type: 'OFFSCREEN_START',
                settings,
                previewEnabled: hasAnyPreviewConsumer(),
                numHands: activeAnn ? 2 : 1,
                reason: 'port-hello-start',
              });
            } else if (state.enabled && message.running) {
              sendToTracker({ type: 'OFFSCREEN_SETTINGS', settings });
              sendToTracker({ type: 'OFFSCREEN_SET_PREVIEW', enabled: hasAnyPreviewConsumer() });
              sendToTracker({ type: 'OFFSCREEN_SET_NUM_HANDS', numHands: activeAnn ? 2 : 1 });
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
          case 'OFFSCREEN_PREVIEW_FRAME': {
            broadcastToUiPorts(message);
            break;
          }
          case 'TRACKER_DIAGNOSTICS': {
            latestDiagnostics = {
              ...(message.diagnostics || {}),
              ...getSwStats(),
            };
            broadcastToUiPorts({
              type: 'TRACKER_DIAGNOSTICS',
              diagnostics: latestDiagnostics,
            });
            break;
          }
          case 'OFFSCREEN_STATUS': {
            const activeTab = await refreshActiveTab();
            const restricted = isRestrictedUrl(activeTab?.url);
            const update = {
              status: message.state,
              activeHostMode: 'offscreen',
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
            break;
          }
          default:
            break;
        }
      })();
    });

    port.onDisconnect.addListener(() => {
      if (trackerPort === port) {
        trackerPort = null;
      }
    });
    return;
  }

  // 2. Content Script Port (persistent per tab — eliminates per-frame chrome.tabs.sendMessage)
  if (port.name === 'air-mouse-content') {
    const tabId = port.sender?.tab?.id;
    if (!tabId) return;

    contentPortsByTab.set(tabId, port);

    // Send initial settings & active state over the port
    const [settings, state] = await Promise.all([getSettings(), getRuntimeState()]);
    try {
      port.postMessage({ type: 'AIR_MOUSE_SETTINGS', settings });
      if (state.enabled && tabId === cachedActiveTabId) {
        port.postMessage({ type: 'AIR_MOUSE_ACTIVE', enabled: true });
      }
    } catch {
      contentPortsByTab.delete(tabId);
      return;
    }

    port.onMessage.addListener((msg) => {
      if (!msg) return;
      switch (msg.type) {
        case 'ANNOTATION_MODE': {
          annotationActiveByTab.set(tabId, Boolean(msg.active));
          if (tabId === cachedActiveTabId) {
            syncTrackerNumHands();
          }
          break;
        }
        case 'CONTENT_LATENCY': {
          if (tabId === cachedActiveTabId && msg.latency) {
            latestContentLatency = msg.latency;
          }
          break;
        }
        case 'SET_ENABLED': {
          (msg.enabled ? startAirMouse('in-page-chip') : stopAirMouse('in-page-chip')).catch(() => {});
          break;
        }
        case 'TOGGLE_ENABLED': {
          toggleAirMouse(msg.reason || 'shortcut').catch(() => {});
          break;
        }
        case 'SET_DIAGNOSTICS': {
          (async () => {
            const cur = await getSettings();
            const next = { ...cur, showDiagnostics: Boolean(msg.enabled) };
            await chrome.storage.sync.set({ settings: next });
          })();
          break;
        }
        case 'OPEN_LINK_NEW_TAB': {
          if (typeof msg.url === 'string' && /^https?:\/\//i.test(msg.url)) {
            chrome.tabs.create({ url: msg.url, active: false }).catch(() => {});
          }
          break;
        }
        default:
          break;
      }
    });

    port.onDisconnect.addListener(() => {
      if (contentPortsByTab.get(tabId) === port) {
        contentPortsByTab.delete(tabId);
      }
      if (annotationActiveByTab.get(tabId)) {
        annotationActiveByTab.delete(tabId);
        if (tabId === cachedActiveTabId) {
          syncTrackerNumHands();
        }
      }
    });
    return;
  }

  // 3. Toolbar Popup & Side Panel Preview Ports
  if (port.name === 'popup-preview' || port.name === 'sidepanel-preview') {
    const isToolbarPopup = port.name === 'popup-preview';
    const targetSet = isToolbarPopup ? toolbarPopupPorts : sidepanelPorts;
    targetSet.add(port);

    sendToTracker({ type: 'OFFSCREEN_SET_PREVIEW', enabled: true });

    // Hide virtual cursor on the page cleanly ONLY while toolbar popup is open
    if (isToolbarPopup && cachedActiveTabId && !isRestrictedUrl(cachedActiveTabUrl)) {
      notifyTabDeactivate(cachedActiveTabId, cachedActiveTabUrl);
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
      targetSet.delete(port);
      if (!hasAnyPreviewConsumer()) {
        sendToTracker({ type: 'OFFSCREEN_SET_PREVIEW', enabled: false });
      }
    });
  }
});

// --- One-shot Message Router (Popup / Side Panel / Setup) ---

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;

  (async () => {
    switch (message.type) {
      case 'GET_STATE': {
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
      case 'OPEN_SHORTCUTS': {
        await chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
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
      default:
        sendResponse({ ok: false });
    }
  })();

  return true;
});
