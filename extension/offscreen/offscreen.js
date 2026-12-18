/**
 * extension/offscreen/offscreen.js — Low-latency offscreen hand-tracking host.
 *
 * Key optimizations:
 * - Runs strictly in the hidden chrome.offscreen document (never spawns a visible
 *   popup window that steals focus or blocks Chrome's UI thread).
 * - Starts with numHands = 1 (switches dynamically to 2 only when annotation mode is active).
 * - Downscales 640x480@30 camera frames to 320x240 before MediaPipe inference and
 *   uses non-queuing frame skipping + cooperative UI yield so toolbar popups open instantly.
 * - Re-tuned One Euro filter + velocity-based prediction to cancel pipeline lag.
 * - Sends ONE tiny flat packet per frame over persistent port ('air-mouse-tracker'),
 *   skipping unchanged frames and omitting landmarks & preview images unless popup/sidepanel is open.
 * - Measures exact per-stage latency (cam, detect, gesture, smooth) for the debug overlay.
 */

import { HandTracker } from '../shared/handTracker.js';
import {
  GESTURES,
  GestureStabilizer,
  LANDMARK,
  classifyGesture,
  gestureToId,
  isTabSwitchGesture,
} from '../shared/gestures.js';
import {
  OneEuroFilter,
  applyVelocityPrediction,
  clampActiveRegionMargin,
  mapCameraPointToNorm,
} from '../shared/cursor.js';
import { DEFAULT_CONFIG } from '../shared/config.js';

const HEARTBEAT_INTERVAL_MS = 20_000;
const WATCHDOG_TIMEOUT_MS = 2_500;
const WATCHDOG_CHECK_MS = 500;
const DIAGNOSTICS_INTERVAL_MS = 1_000;
const PREVIEW_INTERVAL_MS = 100; // ~10 fps only while popup/sidepanel is open
const KEEPALIVE_FRAME_MS = 500;

const videoEl = document.getElementById('webcam-video');
const previewCanvas = document.getElementById('preview-canvas');
const previewCtx = previewCanvas.getContext('2d', { alpha: false });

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
let lastMappedX = 0.5;
let lastMappedY = 0.5;
let lastPointerGesture = 'NO_HAND';
let hadPointerHand = false;

// Change-detection state (skip sending when nothing changed!)
let lastSentKey = null;
let lastSentEpochMs = 0;

// Per-stage latency EWMA (ms)
let emaCamMs = 0;
let emaDetectMs = 0;
let emaGestureMs = 0;
let emaSmoothMs = 0;
const EMA_ALPHA = 0.2;

let offscreenDetectionsWindow = 0;
let offscreenDetectionsPerSec = 0;
let offscreenDetWindowStartMs = performance.now();

// Watchdog & heartbeat state (driven by unthrottled maintenance Worker)
let maintWorker = null;
let lastHeartbeatSentMs = 0;
let lastDiagSentMs = 0;
let watchdogRestarting = false;

function ema(prev, sample) {
  return prev === 0 ? sample : prev * (1 - EMA_ALPHA) + sample * EMA_ALPHA;
}

function quant4(v) {
  return Math.round(v * 10000) / 10000;
}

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
      hostMode: 'offscreen',
      running: tracker.running,
      initCount: tracker.initCount,
    });

    port.onMessage.addListener(async (message) => {
      await handleCommand(message);
    });

    port.onDisconnect.addListener(() => {
      trackerPort = null;
      if (wantRunning) {
        portReconnects += 1;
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
  canvasElement: null, // Never draw overlay onto a DOM canvas in offscreen
  config,
  visionBundleUrl: chrome.runtime.getURL('vendor/mediapipe/vision_bundle.mjs'),
  wasmBaseUrl: chrome.runtime.getURL('vendor/mediapipe/wasm'),
  modelUrl: chrome.runtime.getURL('vendor/mediapipe/hand_landmarker.task'),
  loopMode: 'video',
  timerWorkerUrl: chrome.runtime.getURL('offscreen/timer-worker.js'),
  targetFps: 30,
  initialNumHands: 1,
  detectWidth: 320,
  detectHeight: 240,
  minYieldMs: 4,
  onInitLog: (entry) => {
    postToSW({ type: 'TRACKER_INIT_LOG', hostMode: 'offscreen', ...entry });
  },
  onStatus: ({ state, message }) => {
    postToSW({ type: 'OFFSCREEN_STATUS', hostMode: 'offscreen', state, message });
  },
  onError: (err) => {
    wantRunning = false;
    postToSW({
      type: 'OFFSCREEN_ERROR',
      hostMode: 'offscreen',
      code: err.code || 'UNKNOWN_ERROR',
      message: err.message || 'Camera tracker error',
    });
  },
  onResults: ({ pointerHand, toolHand, fps, timestampMs, timings }) => {
    offscreenDetectionsWindow += 1;
    const detElapsed = timestampMs - offscreenDetWindowStartMs;
    if (detElapsed >= 1000) {
      offscreenDetectionsPerSec = Math.round((offscreenDetectionsWindow * 1000) / detElapsed);
      offscreenDetectionsWindow = 0;
      offscreenDetWindowStartMs = timestampMs;
    }

    // --- Stage 3: Gesture classification ---
    const gStart = performance.now();
    let pointerPresent = false;
    let pointerGesture = GESTURES.IDLE;
    let pointerRawGesture = GESTURES.IDLE;
    let pointerChanged = false;
    let tip = null;

    if (pointerHand?.landmarks) {
      pointerPresent = true;
      tip = pointerHand.landmarks[LANDMARK.INDEX_TIP];
      const classified = classifyGesture(pointerHand.landmarks, config);
      pointerRawGesture = classified.gesture;
      const stable = pointerStabilizer.update(pointerRawGesture);
      pointerGesture = stable.gesture;
      pointerChanged = stable.changed;
      lastPointerGesture = pointerGesture;
    } else {
      pointerStabilizer.reset();
      hadPointerHand = false;
      lastPointerGesture = 'NO_HAND';
    }

    let toolPresent = false;
    let toolGesture = GESTURES.IDLE;
    if (toolHand?.landmarks) {
      toolPresent = true;
      const classifiedTool = classifyGesture(toolHand.landmarks, config);
      const stableTool = toolStabilizer.update(classifiedTool.gesture);
      toolGesture = stableTool.gesture;
    } else {
      toolStabilizer.reset();
    }
    const gEnd = performance.now();
    const gestureMs = gEnd - gStart;

    // --- Stage 4: Smoothing (One Euro) + Velocity-Based Prediction ---
    const sStart = gEnd;
    if (pointerPresent && tip) {
      const mapped = mapCameraPointToNorm(tip.x, tip.y, config.activeRegionMargin);
      lastMappedX = mapped.x;
      lastMappedY = mapped.y;

      if (!hadPointerHand || (pointerChanged && pointerGesture === GESTURES.POINT)) {
        filterX.reset(mapped.x, timestampMs);
        filterY.reset(mapped.y, timestampMs);
      }
      hadPointerHand = true;

      if (pointerGesture === GESTURES.POINT && pointerRawGesture === GESTURES.POINT) {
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
        const px = applyVelocityPrediction(fx, filterX.getVelocity(), config.predictionMs);
        const py = applyVelocityPrediction(fy, filterY.getVelocity(), config.predictionMs);
        if (Number.isFinite(px)) lastNormX = px;
        if (Number.isFinite(py)) lastNormY = py;
      }
    }
    const smoothMs = performance.now() - sStart;

    const camMs = timings?.camMs ?? 0;
    const detectMs = timings?.detectMs ?? 0;
    emaCamMs = ema(emaCamMs, camMs);
    emaDetectMs = ema(emaDetectMs, detectMs);
    emaGestureMs = ema(emaGestureMs, gestureMs);
    emaSmoothMs = ema(emaSmoothMs, smoothMs);

    // --- Stage 5: Compact change-filtered wire packet over persistent port ---
    const qx = quant4(lastNormX);
    const qy = quant4(lastNormY);
    const gId = pointerPresent ? gestureToId(pointerGesture) : -1;
    const rgId = pointerPresent ? gestureToId(pointerRawGesture) : -1;
    const tgId = toolPresent ? gestureToId(toolGesture) : -1;
    const isHold = pointerPresent && pointerGesture === GESTURES.HOLD;
    const qrx = isHold ? quant4(lastMappedX) : 0;
    const qry = isHold ? quant4(lastMappedY) : 0;

    // Skip sending when nothing meaningful changed (with periodic keepalive while active;
    // faster 100ms heartbeat while holding THUMB_LEFT/THUMB_RIGHT so hold-to-repeat stays crisp)
    const nowEpoch = Date.now();
    const keepaliveMs =
      pointerPresent && isTabSwitchGesture(pointerGesture) ? 100 : KEEPALIVE_FRAME_MS;
    const stateKey = isHold
      ? `${gId}|${rgId}|${pointerChanged ? 1 : 0}|${qx}|${qy}|${qrx}|${qry}|${tgId}`
      : `${gId}|${rgId}|${pointerChanged ? 1 : 0}|${qx}|${qy}|${tgId}`;

    const shouldSend =
      stateKey !== lastSentKey ||
      pointerChanged ||
      (pointerPresent && nowEpoch - lastSentEpochMs >= keepaliveMs) ||
      (config.showDiagnostics && nowEpoch - lastSentEpochMs >= 250);

    if (shouldSend) {
      lastSentKey = stateKey;
      lastSentEpochMs = nowEpoch;

      // Tiny flat packet: no landmarks, no finger objects, no preview images
      const msg = {
        t: 'F',
        x: qx,
        y: qy,
        g: gId,
        rg: rgId,
        gc: pointerChanged ? 1 : 0,
        ts: nowEpoch,
      };
      if (isHold) {
        msg.rx = qrx;
        msg.ry = qry;
      }
      if (toolPresent) {
        msg.tg = tgId;
      }
      if (config.showDiagnostics || previewEnabled) {
        msg.cap = timings?.captureEpochMs ?? nowEpoch;
        msg.fps = fps;
        msg.st = [
          Math.round(camMs * 10) / 10,
          Math.round(detectMs * 10) / 10,
          Math.round(gestureMs * 10) / 10,
          Math.round(smoothMs * 10) / 10,
        ];
      }

      postToSW(msg);
    }

    // Stream mirrored preview snapshot ONLY while toolbar popup or side panel is open (~10 fps)
    if (previewEnabled && timestampMs - lastPreviewSentMs >= PREVIEW_INTERVAL_MS) {
      lastPreviewSentMs = timestampMs;
      sendPreviewSnapshot(
        pointerHand,
        toolHand,
        fps,
        pointerPresent ? pointerGesture : 'NO HAND',
        toolPresent ? toolGesture : '--'
      );
    }
  },
});

function sendPreviewSnapshot(pointerHand, toolHand, fps, pointerGesture, toolGesture) {
  if (!previewCtx || videoEl.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const w = previewCanvas.width;
  const h = previewCanvas.height;

  previewCtx.save();
  previewCtx.translate(w, 0);
  previewCtx.scale(-1, 1);
  previewCtx.drawImage(videoEl, 0, 0, w, h);

  if (config.showDebugOverlay !== false) {
    const margin = clampActiveRegionMargin(config.activeRegionMargin);
    // Outer 100% sensing perimeter
    previewCtx.strokeStyle = 'rgba(34, 197, 94, 0.5)';
    previewCtx.lineWidth = 1.5;
    previewCtx.strokeRect(1, 1, w - 2, h - 2);
    // Inner active cursor region (max 75%)
    previewCtx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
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

  const dataUrl = previewCanvas.toDataURL('image/jpeg', 0.45);
  postToSW({
    type: 'OFFSCREEN_PREVIEW_FRAME',
    dataUrl,
    fps,
    pointerGesture,
    toolGesture,
  });
}

// --- Unthrottled Maintenance Worker (20s heartbeat, 2.5s watchdog, 1s diagnostics) ---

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

  if (wantRunning && now - lastHeartbeatSentMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatSentMs = now;
    if (!postToSW({ type: 'HEARTBEAT', hostMode: 'offscreen', ts: Date.now() })) {
      connectPort();
    }
  }

  if (now - offscreenDetWindowStartMs > 1500) {
    offscreenDetectionsPerSec = 0;
  }

  const diag = {
    hostMode: 'offscreen',
    portConnected: Boolean(trackerPort),
    portReconnects,
    detectionsPerSec: offscreenDetectionsPerSec,
    currentGesture: lastPointerGesture,
    normX: Number(lastNormX.toFixed(3)),
    normY: Number(lastNormY.toFixed(3)),
    stages: {
      camMs: Number(emaCamMs.toFixed(1)),
      detectMs: Number(emaDetectMs.toFixed(1)),
      gestureMs: Number(emaGestureMs.toFixed(2)),
      smoothMs: Number(emaSmoothMs.toFixed(2)),
    },
    ...tracker.getDiagnostics(),
  };

  if ((config.showDiagnostics || previewEnabled) && now - lastDiagSentMs >= DIAGNOSTICS_INTERVAL_MS) {
    lastDiagSentMs = now;
    postToSW({ type: 'TRACKER_DIAGNOSTICS', diagnostics: diag });
  }

  // Watchdog: cleanly restart stream inside offscreen if camera truly stalls (never opens popup window)
  if (
    wantRunning &&
    tracker.running &&
    !tracker.starting &&
    !watchdogRestarting &&
    diag.lastResultAgeMs >= WATCHDOG_TIMEOUT_MS
  ) {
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
      if (typeof message.numHands === 'number') {
        tracker.numHands = message.numHands === 2 ? 2 : 1;
      }
      wantRunning = true;
      lastSentKey = null;
      startMaintenanceWorker();
      if (!tracker.running && !tracker.starting) {
        await tracker.start(message.reason || 'start-command');
      } else if (typeof message.numHands === 'number') {
        await tracker.setNumHands(message.numHands);
      }
      break;
    }
    case 'OFFSCREEN_STOP': {
      wantRunning = false;
      previewEnabled = false;
      lastSentKey = null;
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
    case 'OFFSCREEN_SET_NUM_HANDS': {
      await tracker.setNumHands(message.numHands === 2 ? 2 : 1);
      break;
    }
    case 'HEARTBEAT_ACK':
      break;
    default:
      break;
  }
}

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

connectPort();
startMaintenanceWorker();
