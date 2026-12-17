/**
 * extension/popup/popup.js — Extension toolbar popup UI.
 *
 * - Toggles Air Mouse ON/OFF via the service worker.
 * - Shows a clear permission CTA when camera access hasn't been granted yet.
 * - Connects a port ('popup-preview') so the offscreen tracker streams live
 *   mirrored camera + landmark preview frames ONLY while the popup is open.
 * - Reads and writes settings in chrome.storage.sync (live-synced to tracker & tabs).
 */

import { DEFAULT_CONFIG } from '../shared/config.js';

const powerToggle = document.getElementById('power-toggle');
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

const diagPanel = document.getElementById('diag-panel');
const diagHostEl = document.getElementById('diag-host');
const diagFpsEl = document.getElementById('diag-fps');
const diagReadyEl = document.getElementById('diag-ready');
const diagTrackEl = document.getElementById('diag-track');
const diagAgeEl = document.getElementById('diag-age');
const diagRelayEl = document.getElementById('diag-relay');
const diagSwEl = document.getElementById('diag-sw');
const diagNormEl = document.getElementById('diag-norm');
const diagTabEl = document.getElementById('diag-tab');
const diagInitEl = document.getElementById('diag-init');
const diagReasonEl = document.getElementById('diag-reason');
const diagErrEl = document.getElementById('diag-err');

let settings = { ...DEFAULT_CONFIG };
let saveTimer = null;

const sliderBindings = [
  { key: 'activeRegionMargin', fmt: (v) => `${Math.round((1 - 2 * v) * 100)}%` },
  { key: 'smoothMinCutoff', fmt: (v) => `${v.toFixed(1)} Hz` },
  { key: 'smoothBeta', fmt: (v) => v.toFixed(1) },
  { key: 'aimAssistRadius', fmt: (v) => `${Math.round(v)} px` },
  { key: 'aimAssistSnapStrength', fmt: (v) => `${Math.round(v * 100)}%` },
  { key: 'aimAssistSlowdownFactor', fmt: (v) => `${v.toFixed(2)}×` },
  { key: 'scrollBaseSpeed', fmt: (v) => `${Math.round(v)} px/s` },
  { key: 'scrollMaxSpeed', fmt: (v) => `${Math.round(v)} px/s` },
  { key: 'annotationWidth', fmt: (v) => `${Math.round(v)} px` },
  { key: 'drawSmoothing', fmt: (v) => `${Math.round(v * 100)}%` },
  { key: 'realInputPauseMs', fmt: (v) => `${Math.round(v / 1000)} s` },
];

const toggleKeys = [
  'aimAssistEnabled',
  'aimAssistSlowdownEnabled',
  'aimAssistSnapEnabled',
  'aimAssistVisualEnabled',
  'showDiagnostics',
];

function scheduleSaveSettings() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await chrome.storage.sync.set({ settings });
  }, 60);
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
  document.querySelectorAll('[data-pointer-hand]').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.pointerHand === settings.pointerHand);
  });
  document.querySelectorAll('[data-pen-color]').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.penColor === settings.annotationColor);
  });
  document.querySelectorAll('[data-host-mode]').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.hostMode === settings.trackerHostMode);
  });
  if (diagPanel) {
    diagPanel.hidden = !settings.showDiagnostics;
  }
}

function renderDiagnostics(diag) {
  if (!diagPanel || !diag) return;
  diagHostEl.textContent = `${diag.hostMode || '--'} (${diag.loopDriver || '--'})`;
  diagFpsEl.textContent = `${diag.loopFps ?? 0} / ${diag.detectFps ?? 0}`;
  diagReadyEl.textContent = String(diag.videoReadyState ?? '--');
  diagTrackEl.textContent = diag.trackState || '--';
  diagAgeEl.textContent =
    typeof diag.lastResultAgeMs === 'number' && diag.lastResultAgeMs >= 0
      ? `${diag.lastResultAgeMs} ms`
      : '--';
  diagRelayEl.textContent = `${diag.relayedPerSec ?? 0}/s`;
  if (diagSwEl) diagSwEl.textContent = `${diag.swRxPerSec ?? 0} / ${diag.swSendFailPerSec ?? 0}`;
  if (diagNormEl) {
    diagNormEl.textContent =
      typeof diag.normX === 'number' && typeof diag.normY === 'number'
        ? `${diag.normX}, ${diag.normY}`
        : '--';
  }
  if (diagTabEl) {
    diagTabEl.textContent = diag.activeTabId
      ? `#${diag.activeTabId} ${diag.activeTabRestricted ? '(restricted)' : ''}`
      : 'none';
    diagTabEl.title = diag.activeTabUrl || '';
  }
  diagInitEl.textContent = `${diag.initCount ?? 0} (${diag.delegate || '--'})`;
  diagReasonEl.textContent = diag.lastInitReason || '--';
  if (diagErrEl) diagErrEl.textContent = diag.lastSendError || 'none';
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
    fpsTextEl.textContent = '0';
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
    if (key === 'showDiagnostics' && diagPanel) {
      diagPanel.hidden = !settings.showDiagnostics;
    }
    scheduleSaveSettings();
  });
}

document.querySelectorAll('[data-host-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    settings.trackerHostMode = btn.dataset.hostMode === 'window' ? 'window' : 'auto';
    renderSettingsUI();
    scheduleSaveSettings();
  });
});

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
  window.close();
}

openSetupBtn.addEventListener('click', openSetup);
setupLinkBtn.addEventListener('click', openSetup);

powerToggle.addEventListener('change', async () => {
  const wantEnabled = powerToggle.checked;
  powerToggle.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'SET_ENABLED', enabled: wantEnabled });
    const latest = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    renderRuntimeUI(latest);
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
  renderSettingsUI();
  renderRuntimeUI({
    enabled: Boolean(localData.enabled),
    cameraGranted: Boolean(localData.cameraGranted),
    status: localData.status || 'idle',
    lastError: localData.lastError || null,
    lastErrorCode: localData.lastErrorCode || null,
    activeHostMode: localData.activeHostMode || 'offscreen',
    activeTabRestricted: Boolean(localData.activeTabRestricted),
  });
}

// React to state updates directly from chrome.storage (no heavy SW round-trip!)
chrome.storage.onChanged.addListener(async (_changes, areaName) => {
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
  }
});

// 1. Paint popup immediately from local chrome.storage (<2ms, never blocks popup open)
loadLocalStateFast();

// 2. After first paint, open lightweight preview port (never restarts the tracker)
requestAnimationFrame(() => {
  setTimeout(() => {
    try {
      const previewPort = chrome.runtime.connect({ name: 'popup-preview' });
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
        fpsTextEl.textContent = String(msg.fps ?? 0);
        pointerGestureEl.textContent = msg.pointer?.present ? msg.pointer.gesture : 'NO HAND';
        toolGestureEl.textContent = msg.tool?.present ? msg.tool.gesture : '--';
      });
    } catch {
      // Ignore if SW is momentarily unavailable
    }
  }, 20);
});

