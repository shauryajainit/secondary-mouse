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
import { GESTURES, idToGesture, isTabSwitchGesture } from '../shared/gestures.js';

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
const pausedByTab = new Map();
const toolbarPopupPorts = new Set();
const sidepanelPorts = new Set();

// Tab switching gesture state machine & cursor handoff cache
let cachedTabConfig = {
  tabSwitchEnabled: DEFAULT_CONFIG.tabSwitchEnabled,
  tabSwitchHoldDelayMs: DEFAULT_CONFIG.tabSwitchHoldDelayMs,
  tabSwitchRepeatMs: DEFAULT_CONFIG.tabSwitchRepeatMs,
  tabSwitchCooldownMs: DEFAULT_CONFIG.tabSwitchCooldownMs,
  tabSwitchSwapDirection: DEFAULT_CONFIG.tabSwitchSwapDirection,
  tabSwitchDisabledInAnnotate: DEFAULT_CONFIG.tabSwitchDisabledInAnnotate,
};
let tabGestureActive = null; // 'THUMB_LEFT' | 'THUMB_RIGHT' | null
let tabGestureEnteredAtMs = 0;
let tabGestureLastSwitchAtMs = 0;
let tabGestureRepeating = false;
let tabSwitchInFlight = false;
let lastKnownNormX = 0.5;
let lastKnownNormY = 0.5;
let lastKnownGesture = GESTURES.IDLE;
let pendingTabHandoff = null; // { tabId, x, y, gesture, toast, createdAt }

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

function syncCachedTabConfig(settings) {
  cachedTabConfig = {
    tabSwitchEnabled: settings.tabSwitchEnabled !== false,
    tabSwitchHoldDelayMs: Math.max(200, Number(settings.tabSwitchHoldDelayMs) || 1000),
    tabSwitchRepeatMs: Math.max(200, Number(settings.tabSwitchRepeatMs) || 800),
    tabSwitchCooldownMs: Math.max(100, Number(settings.tabSwitchCooldownMs) || 600),
    tabSwitchSwapDirection: Boolean(settings.tabSwitchSwapDirection),
    tabSwitchDisabledInAnnotate: settings.tabSwitchDisabledInAnnotate !== false,
  };
}

async function getSettings() {
  const stored = await chrome.storage.sync.get('settings');
  const merged = { ...DEFAULT_CONFIG, ...(stored.settings || {}) };
  merged.activeRegionMargin = clampActiveRegionMargin(merged.activeRegionMargin);
  cachedShowDiagnostics = Boolean(merged.showDiagnostics);
  syncCachedTabConfig(merged);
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

function resetTabGestureState() {
  tabGestureActive = null;
  tabGestureEnteredAtMs = 0;
  tabGestureRepeating = false;
}

function formatTabToast(direction, title) {
  const arrow = direction === 'next' ? '→' : '←';
  const label = direction === 'next' ? 'Next tab' : 'Prev tab';
  const clean = String(title || '').trim();
  if (!clean) return `${arrow} ${label}`;
  const shortTitle = clean.length > 38 ? `${clean.slice(0, 37)}…` : clean;
  return `${arrow} ${label}: ${shortTitle}`;
}

function deliverHandoffToPort(tabId, port, handoff) {
  if (!port || !handoff) return false;
  try {
    port.postMessage({
      type: 'AIR_MOUSE_HANDOFF',
      x: handoff.x,
      y: handoff.y,
      gesture: handoff.gesture,
      toast: handoff.toast || null,
    });
    if (pendingTabHandoff && pendingTabHandoff.tabId === tabId) {
      pendingTabHandoff = null;
    }
    return true;
  } catch {
    contentPortsByTab.delete(tabId);
    return false;
  }
}

/**
 * Switch active tab within the current window (wrapping at ends) via chrome.tabs.update ONLY.
 * Never calls chrome.windows.update or steals focus.
 */
async function performTabSwitch(direction) {
  if (tabSwitchInFlight) return;
  tabSwitchInFlight = true;
  try {
    let tabs = await chrome.tabs.query({ currentWindow: true });
    if (!tabs || tabs.length === 0) {
      const win = await chrome.windows.getLastFocused({ populate: true, windowTypes: ['normal'] });
      tabs = win?.tabs || [];
    }
    if (tabs.length <= 1) return;

    tabs.sort((a, b) => a.index - b.index);
    let curIdx = tabs.findIndex((t) => t.active);
    if (curIdx < 0) curIdx = tabs.findIndex((t) => t.id === cachedActiveTabId);
    if (curIdx < 0) curIdx = 0;

    const nextIdx =
      direction === 'next'
        ? (curIdx + 1) % tabs.length
        : (curIdx - 1 + tabs.length) % tabs.length;

    const currentTab = tabs[curIdx];
    const targetTab = tabs[nextIdx];
    if (!targetTab?.id || targetTab.id === currentTab?.id) return;

    // Cancel any active HOLD / drawing stroke / cursor on outgoing tab before switching
    if (currentTab?.id) {
      notifyTabDeactivate(currentTab.id, currentTab.url);
    }

    await chrome.tabs.update(targetTab.id, { active: true });

    // Re-resolve active tab immediately and hand off cursor position
    cachedActiveTabId = targetTab.id;
    cachedActiveTabUrl = targetTab.url || null;
    lastActiveTabCheckMs = Date.now();
    await updateRestrictedIndicator(cachedActiveTabUrl);
    syncTrackerNumHands();

    if (!isRestrictedUrl(cachedActiveTabUrl)) {
      const handoff = {
        tabId: targetTab.id,
        x: lastKnownNormX,
        y: lastKnownNormY,
        gesture: lastKnownGesture,
        toast: formatTabToast(direction, targetTab.title),
        createdAt: Date.now(),
      };
      pendingTabHandoff = handoff;

      const settings = await getSettings();
      const existingPort = contentPortsByTab.get(targetTab.id);
      if (existingPort) {
        postToContentTab(targetTab.id, cachedActiveTabUrl, { type: 'AIR_MOUSE_SETTINGS', settings });
        postToContentTab(targetTab.id, cachedActiveTabUrl, { type: 'AIR_MOUSE_ACTIVE', enabled: true });
        deliverHandoffToPort(targetTab.id, existingPort, handoff);
      } else {
        // Inject content script so the new tab receives the cursor & toast immediately on connect
        await injectContentScriptIntoTab(targetTab.id, cachedActiveTabUrl);
      }
    }
  } catch (err) {
    console.warn('[Air Mouse SW] Tab switch failed:', err);
  } finally {
    tabSwitchInFlight = false;
  }
}

function handleTabSwitchGestureFrame(gesture, nowMs) {
  if (!isTabSwitchGesture(gesture)) {
    resetTabGestureState();
    return;
  }

  // Respect settings, popup open state, real-mouse pause, and annotation-mode lock
  if (!cachedTabConfig.tabSwitchEnabled) return;
  if (toolbarPopupPorts.size > 0) return;
  if (cachedActiveTabId && pausedByTab.get(cachedActiveTabId)) return;
  if (
    cachedTabConfig.tabSwitchDisabledInAnnotate &&
    cachedActiveTabId &&
    annotationActiveByTab.get(cachedActiveTabId)
  ) {
    return;
  }

  const baseDir = gesture === GESTURES.THUMB_RIGHT ? 'next' : 'prev';
  const effectiveDir = cachedTabConfig.tabSwitchSwapDirection
    ? baseDir === 'next'
      ? 'prev'
      : 'next'
    : baseDir;

  const { tabSwitchHoldDelayMs, tabSwitchRepeatMs, tabSwitchCooldownMs } = cachedTabConfig;

  let shouldSwitch = false;
  if (tabGestureActive !== gesture) {
    tabGestureActive = gesture;
    tabGestureEnteredAtMs = nowMs;
    tabGestureRepeating = false;
    if (nowMs - tabGestureLastSwitchAtMs >= tabSwitchCooldownMs) {
      shouldSwitch = true;
    }
  } else if (!tabGestureRepeating) {
    if (
      nowMs - tabGestureEnteredAtMs >= tabSwitchHoldDelayMs &&
      nowMs - tabGestureLastSwitchAtMs >= tabSwitchCooldownMs
    ) {
      tabGestureRepeating = true;
      shouldSwitch = true;
    }
  } else if (nowMs - tabGestureLastSwitchAtMs >= Math.max(tabSwitchCooldownMs, tabSwitchRepeatMs)) {
    shouldSwitch = true;
  }

  if (shouldSwitch) {
    tabGestureLastSwitchAtMs = nowMs;
    performTabSwitch(effectiveDir);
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
    resetTabGestureState();
    pendingTabHandoff = null;
    pausedByTab.clear();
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
        const port = contentPortsByTab.get(cachedActiveTabId);
        if (port) {
          postToContentTab(cachedActiveTabId, cachedActiveTabUrl, {
            type: 'AIR_MOUSE_SETTINGS',
            settings,
          });
          postToContentTab(cachedActiveTabId, cachedActiveTabUrl, {
            type: 'AIR_MOUSE_ACTIVE',
            enabled: true,
          });
          if (pendingTabHandoff && pendingTabHandoff.tabId === cachedActiveTabId) {
            deliverHandoffToPort(cachedActiveTabId, port, pendingTabHandoff);
          } else {
            deliverHandoffToPort(cachedActiveTabId, port, {
              x: lastKnownNormX,
              y: lastKnownNormY,
              gesture: lastKnownGesture,
              toast: null,
            });
          }
        } else {
          if (!pendingTabHandoff || pendingTabHandoff.tabId !== cachedActiveTabId) {
            pendingTabHandoff = {
              tabId: cachedActiveTabId,
              x: lastKnownNormX,
              y: lastKnownNormY,
              gesture: lastKnownGesture,
              toast: null,
              createdAt: Date.now(),
            };
          }
          postToContentTab(
            cachedActiveTabId,
            cachedActiveTabUrl,
            { type: 'AIR_MOUSE_SETTINGS', settings },
            true
          );
        }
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
  pausedByTab.delete(tabId);
  if (pendingTabHandoff?.tabId === tabId) pendingTabHandoff = null;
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
  syncCachedTabConfig(settings);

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

        // Track last relative cursor position & gesture for seamless tab handoff & tab switching
        if (Number.isFinite(message.x) && Number.isFinite(message.y)) {
          lastKnownNormX = message.x;
          lastKnownNormY = message.y;
        }
        const frameGesture = message.g >= 0 ? idToGesture(message.g) : null;
        lastKnownGesture = frameGesture || GESTURES.IDLE;

        // Evaluate tab-switching gestures in SW (works even on chrome:// pages!)
        if (frameGesture) {
          handleTabSwitchGestureFrame(frameGesture, swNow);
        } else {
          resetTabGestureState();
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
        if (
          pendingTabHandoff &&
          pendingTabHandoff.tabId === tabId &&
          Date.now() - pendingTabHandoff.createdAt < 4000
        ) {
          deliverHandoffToPort(tabId, port, pendingTabHandoff);
        } else {
          deliverHandoffToPort(tabId, port, {
            x: lastKnownNormX,
            y: lastKnownNormY,
            gesture: lastKnownGesture,
            toast: null,
          });
        }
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
        case 'CONTENT_PAUSED': {
          pausedByTab.set(tabId, Boolean(msg.paused));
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
      pausedByTab.delete(tabId);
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
