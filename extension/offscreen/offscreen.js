/**
 * extension/offscreen/offscreen.js — Persistent hand-tracking host.
 *
 * Runs identically in EITHER:
 *   1. Hidden chrome.offscreen document (default), OR
 *   2. Dedicated 320x240 unfocused extension popup window (?mode=window) fallback
 *      if Chrome throttles hidden offscreen video decoding.
 *
 * Key guarantees:
 * - Unthrottled loop: video.requestVideoFrameCallback + Dedicated Web Worker timer
 *   (fallback: setInterval ~30 fps) with strictly increasing detectForVideo timestamps.
 * - Persistent chrome.runtime.connect port ('air-mouse-tracker') + 20 s heartbeat
 *   with automatic reconnect so the MV3 service worker stays alive while tracking.
 * - Single-init guarantee: camera & HandLandmarker are created ONCE per host page
 *   (guarded against duplicate starts), logging every (re)init and its reason.
 * - 2-second watchdog: restarts camera + landmarker if no detection arrives for 2 s,
 *   and escalates TRACKER_THROTTLED if the hidden offscreen doc remains stalled.
 */

import { HandTracker } from '../shared/handTracker.js';
import {
  GESTURES,
  GestureStabilizer,
  LANDMARK,
  classifyGesture,
} from '../shared/gestures.js';
import { OneEuroFilter, mapCameraPointToNorm } from '../shared/cursor.js';
import { DEFAULT_CONFIG } from '../shared/config.js';

const HOST_MODE = new URLSearchParams(window.location.search).get('mode') === 'window'
  ? 'window'
  : 'offscreen';

const HEARTBEAT_INTERVAL_MS = 20_000;
const WATCHDOG_TIMEOUT_MS = 2_000;
const WATCHDOG_CHECK_MS = 500;
const DIAGNOSTICS_INTERVAL_MS = 1_000;

const videoEl = document.getElementById('webcam-video');
const overlayCanvas = document.getElementById('overlay-canvas');
const previewCanvas = document.getElementById('preview-canvas');
const previewCtx = previewCanvas.getContext('2d');
const hudTextEl = document.getElementById('hud-text');

const config = { ...DEFAULT_CONFIG };
const pointerStabilizer = new GestureStabilizer(config);
const toolStabilizer = new GestureStabilizer(config);
const filterX = new OneEuroFilter();
const filterY = new OneEuroFilter();

let trackerPort = null;
let portReconnects = 0;
let reconnectTimer = null;
let reconnectDelayMs = 250;

let wantRunning = false;
let previewEnabled = false;
let lastPreviewSentMs = 0;
let lastNormX = 0.5;
let lastNormY = 0.5;
let lastPointerGesture = 'NO_HAND';
let hadPointerHand = false;
let offscreenDetectionsWindow = 0;
let offscreenDetectionsPerSec = 0;
let offscreenDetWindowStartMs = performance.now();

// Watchdog & heartbeat state (driven by unthrottled maintenance Worker)
let maintWorker = null;
let lastHeartbeatSentMs = 0;
let lastDiagSentMs = 0;
let watchdogRestarting = false;
let consecutiveStalls = 0;
let throttledEscalated = false;

function postToSW(msg) {
  if (!trackerPort) return false;
  try {
    trackerPort.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

function connectPort() {
  if (trackerPort) return;
  try {
    const port = chrome.runtime.connect({ name: 'air-mouse-tracker' });
    trackerPort = port;
    reconnectDelayMs = 250;
    lastHeartbeatSentMs = performance.now();

    port.postMessage({
      type: 'TRACKER_HELLO',
      hostMode: HOST_MODE,
      running: tracker.running,
      initCount: tracker.initCount,
    });

    port.onMessage.addListener(async (message) => {
      await handleCommand(message);
    });

    port.onDisconnect.addListener(() => {
      trackerPort = null;
      if (wantRunning || HOST_MODE === 'window') {
        portReconnects += 1;
        console.info(
          `[Air Mouse Tracker] Port disconnected (#${portReconnects}); reconnecting in ${reconnectDelayMs}ms`
        );
        scheduleReconnect();
      }
    });
  } catch (err) {
    console.warn('[Air Mouse Tracker] Port connect failed:', err);
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelayMs = Math.min(2000, reconnectDelayMs * 2);
    connectPort();
  }, reconnectDelayMs);
}

const tracker = new HandTracker({
  videoElement: videoEl,
  canvasElement: HOST_MODE === 'window' ? overlayCanvas : null,
  config,
  visionBundleUrl: chrome.runtime.getURL('vendor/mediapipe/vision_bundle.mjs'),
  wasmBaseUrl: chrome.runtime.getURL('vendor/mediapipe/wasm'),
  modelUrl: chrome.runtime.getURL('vendor/mediapipe/hand_landmarker.task'),
  loopMode: 'video',
  timerWorkerUrl: chrome.runtime.getURL('offscreen/timer-worker.js'),
  targetFps: 30,
  onInitLog: (entry) => {
    postToSW({ type: 'TRACKER_INIT_LOG', hostMode: HOST_MODE, ...entry });
  },
  onStatus: ({ state, message }) => {
    if (hudTextEl) {
      hudTextEl.textContent =
        state === 'running' ? `Air Mouse (${HOST_MODE}) — Active` : `Air Mouse — ${message}`;
    }
    postToSW({ type: 'OFFSCREEN_STATUS', hostMode: HOST_MODE, state, message });
  },
  onError: (err) => {
    wantRunning = false;
    if (hudTextEl) hudTextEl.textContent = err.message || 'Camera error';
    postToSW({
      type: 'OFFSCREEN_ERROR',
      hostMode: HOST_MODE,
      code: err.code || 'UNKNOWN_ERROR',
      message: err.message || 'Camera tracker error',
    });
  },
  onResults: ({ pointerHand, toolHand, fps, timestampMs }) => {
    consecutiveStalls = 0;
    throttledEscalated = false;

    offscreenDetectionsWindow += 1;
    const detElapsed = timestampMs - offscreenDetWindowStartMs;
    if (detElapsed >= 1000) {
      offscreenDetectionsPerSec = Math.round((offscreenDetectionsWindow * 1000) / detElapsed);
      offscreenDetectionsWindow = 0;
      offscreenDetWindowStartMs = timestampMs;
    }

    // 1. Pointer hand classification + stabilization + aim-assist-independent smoothing
    let pointerPayload = { present: false };
    if (pointerHand?.landmarks) {
      const tip = pointerHand.landmarks[LANDMARK.INDEX_TIP];
      const { gesture: rawGesture, fingers, extendedCount } = classifyGesture(
        pointerHand.landmarks,
        config
      );
      const stable = pointerStabilizer.update(rawGesture);
      lastPointerGesture = stable.gesture;

      const mapped = mapCameraPointToNorm(tip.x, tip.y, config.activeRegionMargin);
      if (!hadPointerHand || (stable.changed && stable.gesture === GESTURES.POINT)) {
        filterX.reset(mapped.x, timestampMs);
        filterY.reset(mapped.y, timestampMs);
      }
      hadPointerHand = true;

      if (stable.gesture === GESTURES.POINT && rawGesture === GESTURES.POINT) {
        const fx = filterX.filter(
          mapped.x,
          timestampMs,
          config.smoothMinCutoff,
          config.smoothBeta,
          config.smoothDCutoff
        );
        const fy = filterY.filter(
          mapped.y,
          timestampMs,
          config.smoothMinCutoff,
          config.smoothBeta,
          config.smoothDCutoff
        );
        if (Number.isFinite(fx)) lastNormX = Math.min(1, Math.max(0, fx));
        if (Number.isFinite(fy)) lastNormY = Math.min(1, Math.max(0, fy));
      }

      pointerPayload = {
        present: true,
        handedness: pointerHand.handedness,
        gesture: stable.gesture,
        rawGesture,
        changed: stable.changed,
        pendingFrames: stable.pendingFrames,
        requiredFrames: stable.requiredFrames,
        tip: { x: tip.x, y: tip.y },
        normX: lastNormX,
        normY: lastNormY,
        fingers,
        extendedCount,
      };
    } else {
      pointerStabilizer.reset();
      hadPointerHand = false;
      lastPointerGesture = 'NO_HAND';
    }

    // 2. Tool hand classification + independent debouncing
    let toolPayload = { present: false };
    if (toolHand?.landmarks) {
      const { gesture: rawTool, fingers: toolFingers, extendedCount: toolCount } = classifyGesture(
        toolHand.landmarks,
        config
      );
      const stableTool = toolStabilizer.update(rawTool);
      toolPayload = {
        present: true,
        handedness: toolHand.handedness,
        gesture: stableTool.gesture,
        rawGesture: rawTool,
        changed: stableTool.changed,
        fingers: toolFingers,
        extendedCount: toolCount,
      };
    } else {
      toolStabilizer.reset();
    }

    // 3. Send compact per-frame packet over the persistent port
    postToSW({
      type: 'AIR_MOUSE_FRAME',
      payload: {
        ts: timestampMs,
        fps,
        pointer: pointerPayload,
        tool: toolPayload,
      },
    });

    if (hudTextEl) {
      const pGest = pointerPayload.present ? pointerPayload.gesture : 'NO HAND';
      hudTextEl.textContent = `${pGest} · ${fps} fps`;
    }

    // 4. Stream mirrored preview snapshot ONLY while toolbar popup is open (~15 fps)
    if (previewEnabled && timestampMs - lastPreviewSentMs >= 66) {
      lastPreviewSentMs = timestampMs;
      sendPreviewSnapshot(pointerHand, toolHand, fps, pointerPayload, toolPayload);
    }
  },
});

function sendPreviewSnapshot(pointerHand, toolHand, fps, pointerPayload, toolPayload) {
  if (!previewCtx || videoEl.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const w = previewCanvas.width;
  const h = previewCanvas.height;

  previewCtx.save();
  previewCtx.clearRect(0, 0, w, h);
  previewCtx.translate(w, 0);
  previewCtx.scale(-1, 1);
  previewCtx.drawImage(videoEl, 0, 0, w, h);

  if (config.showDebugOverlay !== false) {
    const margin = Math.min(0.42, Math.max(0, config.activeRegionMargin ?? 0.15));
    previewCtx.strokeStyle = 'rgba(56, 189, 248, 0.8)';
    previewCtx.lineWidth = 1.5;
    previewCtx.setLineDash([5, 4]);
    previewCtx.strokeRect(margin * w, margin * h, (1 - 2 * margin) * w, (1 - 2 * margin) * h);
    previewCtx.setLineDash([]);

    if (toolHand?.landmarks) {
      tracker.drawHandSkeletonOnContext(previewCtx, w, h, toolHand.landmarks, 'tool');
    }
    if (pointerHand?.landmarks) {
      tracker.drawHandSkeletonOnContext(previewCtx, w, h, pointerHand.landmarks, 'pointer');
    }
  }
  previewCtx.restore();

  const dataUrl = previewCanvas.toDataURL('image/jpeg', 0.55);
  postToSW({
    type: 'OFFSCREEN_PREVIEW_FRAME',
    dataUrl,
    fps,
    pointer: pointerPayload,
    tool: toolPayload,
  });
}

// --- Unthrottled Maintenance Worker (20s heartbeat, 2s watchdog, 1s diagnostics) ---

function startMaintenanceWorker() {
  if (maintWorker) return;
  try {
    maintWorker = new Worker(chrome.runtime.getURL('offscreen/timer-worker.js'));
    maintWorker.onmessage = () => {
      onMaintenanceTick();
    };
    maintWorker.postMessage({
      type: 'start',
      intervalMs: WATCHDOG_CHECK_MS,
      eventName: 'maint',
    });
  } catch {
    setInterval(onMaintenanceTick, WATCHDOG_CHECK_MS);
  }
}

async function onMaintenanceTick() {
  const now = performance.now();

  // 1. 20-second heartbeat to keep MV3 service worker awake while tracking is ON
  if (wantRunning && now - lastHeartbeatSentMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatSentMs = now;
    if (!postToSW({ type: 'HEARTBEAT', hostMode: HOST_MODE, ts: Date.now() })) {
      connectPort();
    }
  }

  // 2. Diagnostics broadcast (every 1s when debug flag or popup preview is active)
  if (now - offscreenDetWindowStartMs > 1500) {
    offscreenDetectionsPerSec = 0;
  }
  const diag = {
    hostMode: HOST_MODE,
    portConnected: Boolean(trackerPort),
    portReconnects,
    consecutiveStalls,
    detectionsPerSec: offscreenDetectionsPerSec,
    currentGesture: lastPointerGesture,
    normX: Number(lastNormX.toFixed(3)),
    normY: Number(lastNormY.toFixed(3)),
    ...tracker.getDiagnostics(),
  };

  if ((config.showDiagnostics || previewEnabled) && now - lastDiagSentMs >= DIAGNOSTICS_INTERVAL_MS) {
    lastDiagSentMs = now;
    postToSW({ type: 'TRACKER_DIAGNOSTICS', diagnostics: diag });
    if (config.showDiagnostics) {
      console.info(
        `[Air Mouse Offscreen] det=${diag.detectionsPerSec}/s | gesture=${diag.currentGesture} | norm=(${diag.normX}, ${diag.normY}) | loop=${diag.loopFps}fps | ready=${diag.videoReadyState} | track=${diag.trackState}`
      );
    }
  }

  // 3. 2-second watchdog: if camera is running and no detection result arrived for >= 2s
  if (
    wantRunning &&
    tracker.running &&
    !tracker.starting &&
    !watchdogRestarting &&
    diag.lastResultAgeMs >= WATCHDOG_TIMEOUT_MS
  ) {
    consecutiveStalls += 1;
    console.warn(
      `[Air Mouse Watchdog] Stalled ${diag.lastResultAgeMs}ms (stall #${consecutiveStalls}, host=${HOST_MODE}, readyState=${diag.videoReadyState}, track=${diag.trackState})`
    );

    // If we are in a hidden offscreen doc and stalled even after restarting once,
    // escalate to the service worker so it can switch to the 320x240 popup window host.
    if (HOST_MODE === 'offscreen' && consecutiveStalls >= 2 && !throttledEscalated) {
      throttledEscalated = true;
      postToSW({
        type: 'TRACKER_THROTTLED',
        reason: `offscreen-stalled-${diag.lastResultAgeMs}ms`,
        diagnostics: diag,
      });
      return;
    }

    watchdogRestarting = true;
    try {
      await tracker.restart(`watchdog-no-result-${diag.lastResultAgeMs}ms`);
    } catch (err) {
      console.error('[Air Mouse Watchdog] Restart failed:', err);
    } finally {
      watchdogRestarting = false;
    }
  }
}

async function handleCommand(message) {
  if (!message) return;
  switch (message.type) {
    case 'OFFSCREEN_START': {
      if (message.settings) Object.assign(config, message.settings);
      if (typeof message.previewEnabled === 'boolean') {
        previewEnabled = message.previewEnabled;
      }
      wantRunning = true;
      consecutiveStalls = 0;
      throttledEscalated = false;
      startMaintenanceWorker();
      // Guard: only start if not already running or starting!
      if (!tracker.running && !tracker.starting) {
        await tracker.start(message.reason || 'start-command');
      }
      break;
    }
    case 'OFFSCREEN_STOP': {
      wantRunning = false;
      previewEnabled = false;
      tracker.stop();
      pointerStabilizer.reset();
      toolStabilizer.reset();
      hadPointerHand = false;
      break;
    }
    case 'OFFSCREEN_SETTINGS': {
      if (message.settings) Object.assign(config, message.settings);
      break;
    }
    case 'OFFSCREEN_SET_PREVIEW': {
      previewEnabled = Boolean(message.enabled);
      break;
    }
    case 'HEARTBEAT_ACK':
      break;
    default:
      break;
  }
}

// Also support one-shot messages as a bootstrap fallback before port connects
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;
  (async () => {
    await handleCommand(message);
    sendResponse({ ok: true });
  })();
  return true;
});

window.addEventListener('pagehide', () => {
  wantRunning = false;
  if (maintWorker) {
    try {
      maintWorker.postMessage({ type: 'stop' });
      maintWorker.terminate();
    } catch {
      // Ignore
    }
    maintWorker = null;
  }
  tracker.destroy();
});

// Connect persistent port immediately on load
connectPort();
startMaintenanceWorker();
