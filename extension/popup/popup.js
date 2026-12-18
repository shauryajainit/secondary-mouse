/**
 * extension/popup/popup.js — Shared controller for Toolbar Popup and Side Panel.
 *
 * - Renders immediately from chrome.storage.local + chrome.storage.sync (<2 ms)
 *   without ever awaiting the tracker or service worker.
 * - Connects a lightweight preview port ('popup-preview' or 'sidepanel-preview')
 *   AFTER first paint so live preview & stage-by-stage latency diagnostics fill in.
 * - Provides a one-click button to open the persistent Side Panel fallback surface.
 */

import { DEFAULT_CONFIG } from '../shared/config.js';
import { clampActiveRegionMargin } from '../shared/cursor.js';

const IS_SIDEPANEL = document.body?.dataset?.surface === 'sidepanel';

const powerToggle = document.getElementById('power-toggle');
const openSidepanelBtn = document.getElementById('open-sidepanel-btn');
const shortcutHintBtn = document.getElementById('shortcut-hint-btn');
const camBar = document.getElementById('camera-active-bar');
const restrictedBanner = document.getElementById('restricted-banner');
const permBanner = document.getElementById('permission-banner');
const permMsg = document.getElementById('permission-banner-msg');
const openSetupBtn = document.getElementById('open-setup-btn');
const setupLinkBtn = document.getElementById('setup-link-btn');
const resetBtn = document.getElementById('reset-btn');

const previewImg = document.getElementById('preview-img');
const previewPlaceholder = document.getElementById('preview-placeholder');
const previewStatusText = document.getElementById('preview-status-text');
const pointerGestureEl = document.getElementById('pointer-gesture');
const toolGestureEl = document.getElementById('tool-gesture');
const fpsTextEl = document.getElementById('fps-text');
const aimLayersEl = document.getElementById('aim-layers');
const tabSwitchOptionsEl = document.getElementById('tab-switch-options');

const diagPanel = document.getElementById('diag-panel');
const diagHostEl = document.getElementById('diag-host');
const diagFpsEl = document.getElementById('diag-fps');
const diagStageDetEl = document.getElementById('diag-stage-det');
const diagStageGestEl = document.getElementById('diag-stage-gest');
const diagStageSwEl = document.getElementById('diag-stage-sw');
const diagStageTotalEl = document.getElementById('diag-stage-total');
const diagHandsEl = document.getElementById('diag-hands');
const diagRelayEl = document.getElementById('diag-relay');
const diagTabEl = document.getElementById('diag-tab');
const diagAgeEl = document.getElementById('diag-age');
const diagErrEl = document.getElementById('diag-err');

let settings = { ...DEFAULT_CONFIG };
let saveTimer = null;
let lastFps = 0;
let lastTotalMs = null;

const sliderBindings = [
  { key: 'activeRegionMargin', fmt: (v) => `${Math.round((1 - 2 * v) * 100)}%` },
  { key: 'smoothMinCutoff', fmt: (v) => `${v.toFixed(1)} Hz` },
  { key: 'smoothBeta', fmt: (v) => v.toFixed(1) },
  { key: 'predictionMs', fmt: (v) => `${Math.round(v)} ms` },
  { key: 'aimAssistRadius', fmt: (v) => `${Math.round(v)} px` },
  { key: 'aimAssistSnapStrength', fmt: (v) => `${Math.round(v * 100)}%` },
  { key: 'aimAssistSlowdownFactor', fmt: (v) => `${v.toFixed(2)}×` },
  { key: 'scrollBaseSpeed', fmt: (v) => `${Math.round(v)} px/s` },
  { key: 'scrollMaxSpeed', fmt: (v) => `${Math.round(v)} px/s` },
  { key: 'tabSwitchRepeatMs', fmt: (v) => `${Math.round(v)} ms` },
  { key: 'tabSwitchCooldownMs', fmt: (v) => `${Math.round(v)} ms` },
  { key: 'annotationWidth', fmt: (v) => `${Math.round(v)} px` },
  { key: 'drawSmoothing', fmt: (v) => `${Math.round(v * 100)}%` },
  { key: 'realInputPauseMs', fmt: (v) => `${Math.round(v / 1000)} s` },
];

const toggleKeys = [
  'aimAssistEnabled',
  'aimAssistSlowdownEnabled',
  'aimAssistSnapEnabled',
  'aimAssistVisualEnabled',
  'tabSwitchEnabled',
  'tabSwitchSwapDirection',
  'tabSwitchDisabledInAnnotate',
  'showDiagnostics',
];

function scheduleSaveSettings() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await chrome.storage.sync.set({ settings });
  }, 50);
}

function updateFpsSummary() {
  if (!fpsTextEl) return;
  const totalStr = typeof lastTotalMs === 'number' ? `${lastTotalMs.toFixed(1)} ms` : '-- ms';
  fpsTextEl.textContent = `${lastFps} fps · ${totalStr}`;
}

function renderSettingsUI() {
  for (const { key, fmt } of sliderBindings) {
    const input = document.getElementById(`slider-${key}`);
    const out = document.getElementById(`val-${key}`);
    if (input) input.value = String(settings[key]);
    if (out) out.textContent = fmt(Number(settings[key]));
  }
  for (const key of toggleKeys) {
    const input = document.getElementById(`toggle-${key}`);
    if (input) input.checked = Boolean(settings[key]);
  }
  if (aimLayersEl) {
    aimLayersEl.classList.toggle('is-disabled', !settings.aimAssistEnabled);
  }
  if (tabSwitchOptionsEl) {
    tabSwitchOptionsEl.classList.toggle('is-disabled', !settings.tabSwitchEnabled);
  }
  document.querySelectorAll('[data-pointer-hand]').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.pointerHand === settings.pointerHand);
  });
  document.querySelectorAll('[data-pen-color]').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.penColor === settings.annotationColor);
  });
  if (diagPanel) {
    diagPanel.hidden = !settings.showDiagnostics;
  }
}

function fmtMs(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(1) : '--';
}

function renderDiagnostics(diag) {
  if (!diagPanel || !diag) return;
  const cl = diag.contentLatency || {};
  const stages = diag.stages || {};

  if (typeof diag.detectFps === 'number') lastFps = diag.detectFps;
  if (typeof cl.totalMs === 'number') lastTotalMs = cl.totalMs;
  updateFpsSummary();

  if (diagHostEl) {
    diagHostEl.textContent = `${diag.hostMode || 'offscreen'} / ${diag.delegate || '--'}`;
  }
  if (diagFpsEl) {
    diagFpsEl.textContent = `${diag.detectFps ?? 0} / ${cl.renderFps ?? 0}`;
  }
  if (diagStageDetEl) {
    diagStageDetEl.textContent = `${fmtMs(stages.camMs)} / ${fmtMs(stages.detectMs)}`;
  }
  if (diagStageGestEl) {
    diagStageGestEl.textContent = `${fmtMs(stages.gestureMs)} / ${fmtMs(stages.smoothMs)}`;
  }
  if (diagStageSwEl) {
    diagStageSwEl.textContent = `${fmtMs(diag.swHopMs)} / ${fmtMs(cl.contentProcMs)}`;
  }
  if (diagStageTotalEl) {
    diagStageTotalEl.textContent = `${fmtMs(cl.paintMs)} / ${fmtMs(cl.totalMs)}`;
  }
  if (diagHandsEl) {
    diagHandsEl.textContent = `${diag.numHands ?? 1}H · ${diag.detectWidth ?? 320}×${diag.detectHeight ?? 240}`;
  }
  if (diagRelayEl) {
    const portTag = diag.contentPortConnected ? 'port' : 'no-port';
    diagRelayEl.textContent = `${diag.relayedPerSec ?? 0}/s (${portTag})`;
  }
  if (diagTabEl) {
    diagTabEl.textContent = diag.activeTabId
      ? `#${diag.activeTabId}${diag.activeTabRestricted ? ' (restricted)' : ''}`
      : 'none';
    diagTabEl.title = diag.activeTabUrl || '';
  }
  if (diagAgeEl) {
    diagAgeEl.textContent =
      typeof diag.lastResultAgeMs === 'number' && diag.lastResultAgeMs >= 0
        ? `${diag.lastResultAgeMs} ms`
        : '--';
  }
  if (diagErrEl) {
    diagErrEl.textContent = diag.lastSendError || 'none';
  }
}

function renderRuntimeUI(state) {
  const running = Boolean(state.enabled);
  powerToggle.checked = running;
  camBar.hidden = !running;
  if (restrictedBanner) {
    restrictedBanner.hidden = !(running && state.activeTabRestricted);
  }

  const needsPerm = !state.cameraGranted || state.lastErrorCode === 'CAMERA_DENIED';
  permBanner.hidden = !needsPerm;
  if (needsPerm && state.lastError) {
    permMsg.textContent = state.lastError;
  } else if (needsPerm) {
    permMsg.textContent =
      'Grant webcam access once in Camera Setup so Air Mouse can track across tabs.';
  }

  if (!running) {
    previewImg.hidden = true;
    previewPlaceholder.hidden = false;
    previewStatusText.textContent = state.lastError || 'Air Mouse is OFF';
    pointerGestureEl.textContent = 'NO HAND';
    toolGestureEl.textContent = '--';
    lastFps = 0;
    lastTotalMs = null;
    updateFpsSummary();
  } else if (previewImg.hidden) {
    previewStatusText.textContent =
      state.status === 'running' ? 'Loading preview...' : 'Starting camera & MediaPipe...';
  }
}

// Wire sliders & toggles
for (const { key, fmt } of sliderBindings) {
  const input = document.getElementById(`slider-${key}`);
  const out = document.getElementById(`val-${key}`);
  if (!input) continue;
  input.addEventListener('input', () => {
    const val = Number(input.value);
    settings[key] = val;
    if (out) out.textContent = fmt(val);
    scheduleSaveSettings();
  });
}

for (const key of toggleKeys) {
  const input = document.getElementById(`toggle-${key}`);
  if (!input) continue;
  input.addEventListener('change', () => {
    settings[key] = input.checked;
    if (key === 'aimAssistEnabled' && aimLayersEl) {
      aimLayersEl.classList.toggle('is-disabled', !settings.aimAssistEnabled);
    }
    if (key === 'tabSwitchEnabled' && tabSwitchOptionsEl) {
      tabSwitchOptionsEl.classList.toggle('is-disabled', !settings.tabSwitchEnabled);
    }
    if (key === 'showDiagnostics' && diagPanel) {
      diagPanel.hidden = !settings.showDiagnostics;
    }
    scheduleSaveSettings();
  });
}

document.querySelectorAll('[data-pointer-hand]').forEach((btn) => {
  btn.addEventListener('click', () => {
    settings.pointerHand = btn.dataset.pointerHand === 'left' ? 'left' : 'right';
    renderSettingsUI();
    scheduleSaveSettings();
  });
});

document.querySelectorAll('[data-pen-color]').forEach((btn) => {
  btn.addEventListener('click', () => {
    settings.annotationColor = btn.dataset.penColor;
    renderSettingsUI();
    scheduleSaveSettings();
  });
});

resetBtn.addEventListener('click', async () => {
  settings = { ...DEFAULT_CONFIG };
  renderSettingsUI();
  await chrome.storage.sync.set({ settings });
});

async function openSetup() {
  await chrome.runtime.sendMessage({ type: 'OPEN_SETUP' });
  if (!IS_SIDEPANEL) window.close();
}

openSetupBtn.addEventListener('click', openSetup);
setupLinkBtn.addEventListener('click', openSetup);

let cachedWindowId = null;
(async () => {
  try {
    const win = await chrome.windows.getCurrent();
    if (win?.id) cachedWindowId = win.id;
  } catch {
    // Ignore
  }
})();

if (openSidepanelBtn) {
  openSidepanelBtn.addEventListener('click', () => {
    if (!chrome.sidePanel?.open) return;
    // Call chrome.sidePanel.open synchronously (no await before it) to preserve user gesture!
    if (cachedWindowId) {
      const openPromise = chrome.sidePanel.open({ windowId: cachedWindowId });
      (async () => {
        try {
          await openPromise;
          if (!IS_SIDEPANEL) window.close();
        } catch (err) {
          console.warn('[Air Mouse Popup] Failed to open side panel:', err);
        }
      })();
    } else {
      (async () => {
        try {
          const win = await chrome.windows.getCurrent();
          if (win?.id) await chrome.sidePanel.open({ windowId: win.id });
          if (!IS_SIDEPANEL) window.close();
        } catch (err) {
          console.warn('[Air Mouse Popup] Failed to open side panel:', err);
        }
      })();
    }
  });
}

if (shortcutHintBtn) {
  shortcutHintBtn.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'OPEN_SHORTCUTS' });
    if (!IS_SIDEPANEL) window.close();
  });

  if (chrome.commands?.getAll) {
    (async () => {
      try {
        const cmds = await chrome.commands.getAll();
        const toggleCmd = cmds.find((c) => c.name === 'toggle-air-mouse');
        const panelCmd = cmds.find((c) => c.name === 'open-side-panel');
        const tKey = toggleCmd?.shortcut || 'Alt+Shift+A (page)';
        const pKey = panelCmd?.shortcut || 'unbound (click to set)';
        shortcutHintBtn.textContent = IS_SIDEPANEL
          ? `Toggle: ${tKey} · Edit shortcuts`
          : `Toggle: ${tKey} · Panel: ${pKey}`;
      } catch {
        // Ignore
      }
    })();
  }
}

window.addEventListener('keydown', (e) => {
  if (
    e.isTrusted &&
    e.altKey &&
    e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    (e.code === 'KeyA' || e.key.toLowerCase() === 'a') &&
    !e.repeat
  ) {
    e.preventDefault();
    chrome.runtime.sendMessage({ type: 'TOGGLE_ENABLED', reason: 'shortcut' }).catch(() => {});
  }
});

powerToggle.addEventListener('change', async () => {
  const wantEnabled = powerToggle.checked;
  powerToggle.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'SET_ENABLED', enabled: wantEnabled });
  } catch {
    // Storage listener will reflect real state
  } finally {
    powerToggle.disabled = false;
  }
});

async function loadLocalStateFast() {
  const [localData, syncData] = await Promise.all([
    chrome.storage.local.get([
      'enabled',
      'cameraGranted',
      'status',
      'lastError',
      'lastErrorCode',
      'activeHostMode',
      'activeTabRestricted',
    ]),
    chrome.storage.sync.get('settings'),
  ]);
  settings = { ...DEFAULT_CONFIG, ...(syncData.settings || {}) };
  settings.activeRegionMargin = clampActiveRegionMargin(settings.activeRegionMargin);
  renderSettingsUI();
  renderRuntimeUI({
    enabled: Boolean(localData.enabled),
    cameraGranted: Boolean(localData.cameraGranted),
    status: localData.status || 'idle',
    lastError: localData.lastError || null,
    lastErrorCode: localData.lastErrorCode || null,
    activeHostMode: 'offscreen',
    activeTabRestricted: Boolean(localData.activeTabRestricted),
  });
}

// React immediately to state & settings updates from chrome.storage
chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName === 'local') {
    const localData = await chrome.storage.local.get([
      'enabled',
      'cameraGranted',
      'status',
      'lastError',
      'lastErrorCode',
      'activeHostMode',
      'activeTabRestricted',
    ]);
    renderRuntimeUI(localData);
  } else if (areaName === 'sync' && changes.settings?.newValue) {
    settings = { ...DEFAULT_CONFIG, ...changes.settings.newValue };
    settings.activeRegionMargin = clampActiveRegionMargin(settings.activeRegionMargin);
    renderSettingsUI();
  }
});

// 1. Paint immediately from chrome.storage (<2ms, never awaits tracker or SW)
loadLocalStateFast();

// 2. After first paint, connect lightweight preview port to stream live status & preview
requestAnimationFrame(() => {
  setTimeout(() => {
    try {
      const portName = IS_SIDEPANEL ? 'sidepanel-preview' : 'popup-preview';
      const previewPort = chrome.runtime.connect({ name: portName });
      previewPort.onMessage.addListener((msg) => {
        if (msg?.type === 'TRACKER_DIAGNOSTICS' && msg.diagnostics) {
          renderDiagnostics(msg.diagnostics);
          return;
        }
        if (msg?.type !== 'OFFSCREEN_PREVIEW_FRAME') return;
        if (msg.dataUrl) {
          previewImg.src = msg.dataUrl;
          previewImg.hidden = false;
          previewPlaceholder.hidden = true;
        }
        if (typeof msg.fps === 'number') {
          lastFps = msg.fps;
          updateFpsSummary();
        }
        pointerGestureEl.textContent = msg.pointerGesture || 'NO HAND';
        toolGestureEl.textContent = msg.toolGesture || '--';
      });
    } catch {
      // Ignore if SW is momentarily unavailable
    }
  }, 16);
});
