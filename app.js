/**
 * app.js — Demo test page orchestration.
 *
 * Wires the decoupled Air Mouse core modules (HandTracker, classifyGesture /
 * GestureStabilizer, VirtualCursor) to the interactive test targets, live status
 * telemetry, event log, and real-time tuning sliders.
 */

import { HandTracker } from './handTracker.js';
import {
  DEFAULT_GESTURE_CONFIG,
  GESTURES,
  GestureStabilizer,
  LANDMARK,
  classifyGesture,
} from './gestures.js';
import { DEFAULT_CURSOR_CONFIG, VirtualCursor } from './cursor.js';

/**
 * Single unified configuration object shared across all modules.
 * Adjusting any slider mutates this object live so changes take effect immediately.
 */
const DEFAULT_CONFIG = Object.freeze({
  ...DEFAULT_GESTURE_CONFIG,
  ...DEFAULT_CURSOR_CONFIG,
  showDebugOverlay: true,
});

const config = { ...DEFAULT_CONFIG };

// --- DOM References ---
const cameraBtn = document.getElementById('camera-btn');
const debugToggle = document.getElementById('debug-overlay-toggle');
const statusPill = document.getElementById('tracker-status-pill');
const statusText = document.getElementById('tracker-status-text');

const errorBanner = document.getElementById('error-banner');
const errorTitle = document.getElementById('error-banner-title');
const errorMessage = document.getElementById('error-banner-message');
const errorDismiss = document.getElementById('error-banner-dismiss');

const webcamVideo = document.getElementById('webcam-video');
const landmarkCanvas = document.getElementById('landmark-canvas');
const cameraDock = document.getElementById('camera-dock');
const cameraDockCollapse = document.getElementById('camera-dock-collapse');

const fpsValue = document.getElementById('fps-value');
const cursorPosValue = document.getElementById('cursor-pos-value');
const gestureBadge = document.getElementById('gesture-badge');
const rawGestureText = document.getElementById('raw-gesture-text');
const fingersCountEl = document.getElementById('fingers-count');
const fingerPills = {
  thumb: document.querySelector('[data-finger="thumb"]'),
  index: document.querySelector('[data-finger="index"]'),
  middle: document.querySelector('[data-finger="middle"]'),
  ring: document.querySelector('[data-finger="ring"]'),
  pinky: document.querySelector('[data-finger="pinky"]'),
};

const eventLogEl = document.getElementById('event-log');
const logClearBtn = document.getElementById('log-clear-btn');

// --- Event Log Helpers ---
const MAX_LOG_ITEMS = 30;

function formatTime() {
  const now = new Date();
  return now.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function appendLog(type, message) {
  const emptyItem = eventLogEl.querySelector('.event-log__empty');
  if (emptyItem) emptyItem.remove();

  const li = document.createElement('li');
  li.className = 'event-log__item';

  const time = document.createElement('span');
  time.className = 'event-log__time';
  time.textContent = formatTime();

  const tag = document.createElement('span');
  tag.className = 'event-log__tag';
  tag.dataset.type = type;
  tag.textContent = type;

  const text = document.createElement('span');
  text.className = 'event-log__text';
  text.textContent = message;

  li.append(time, tag, text);
  eventLogEl.prepend(li);

  while (eventLogEl.children.length > MAX_LOG_ITEMS) {
    eventLogEl.lastElementChild.remove();
  }
}

logClearBtn.addEventListener('click', () => {
  eventLogEl.innerHTML = '<li class="event-log__empty">Event log cleared.</li>';
});

// --- Error Banner ---
function showError(title, message) {
  errorTitle.textContent = title;
  errorMessage.textContent = message;
  errorBanner.hidden = false;
  appendLog('error', message);
}

function clearError() {
  errorBanner.hidden = true;
}

errorDismiss.addEventListener('click', clearError);

// --- Core Air Mouse Pipeline ---
const stabilizer = new GestureStabilizer(config);

const cursor = new VirtualCursor(config, (ev) => {
  const coords = `(${ev.x}, ${ev.y})`;
  const detail = ev.target ? `${ev.target} ${coords}` : coords;
  appendLog(ev.type, ev.detail ? `${detail} — ${ev.detail}` : detail);
});

function updateFingersUI(fingers, extendedCount) {
  fingersCountEl.textContent = String(extendedCount);
  for (const [name, el] of Object.entries(fingerPills)) {
    if (el) {
      el.dataset.extended = fingers[name] ? 'true' : 'false';
    }
  }
}

function setGestureUI(gesture, rawInfo = '--') {
  gestureBadge.dataset.gesture = gesture;
  gestureBadge.textContent = gesture === 'NO_HAND' ? 'NO HAND' : gesture;
  rawGestureText.textContent = rawInfo;
}

const tracker = new HandTracker({
  videoElement: webcamVideo,
  canvasElement: landmarkCanvas,
  config,
  onStatus: ({ state, message }) => {
    statusPill.dataset.state = state;
    statusText.textContent = message;
    cameraDock.dataset.active = state === 'running' ? 'true' : 'false';

    if (state === 'loading') {
      cameraBtn.disabled = true;
      cameraBtn.textContent = 'Starting...';
    } else if (state === 'running') {
      cameraBtn.disabled = false;
      cameraBtn.textContent = 'Stop Camera';
      cameraBtn.classList.remove('btn--primary');
      cameraBtn.classList.add('btn--danger');
      clearError();
    } else {
      cameraBtn.disabled = false;
      cameraBtn.textContent = 'Start Camera';
      cameraBtn.classList.add('btn--primary');
      cameraBtn.classList.remove('btn--danger');
      fpsValue.textContent = '0';
      cursorPosValue.textContent = '--,--';
      setGestureUI('NO_HAND', '--');
      updateFingersUI(
        { thumb: false, index: false, middle: false, ring: false, pinky: false },
        0
      );
      stabilizer.reset();
      cursor.hide();
    }
  },
  onError: (err) => {
    const titles = {
      CAMERA_DENIED: 'Camera Permission Denied',
      CAMERA_NOT_FOUND: 'No Webcam Found',
      CAMERA_IN_USE: 'Camera Busy',
      CAMERA_UNSUPPORTED: 'Webcam Unsupported',
      MODEL_LOAD_FAILED: 'Model Load Failed',
      WASM_LOAD_FAILED: 'Runtime Load Failed',
    };
    showError(titles[err.code] || 'Air Mouse Error', err.message);
  },
  onResults: ({ landmarks, fps, timestampMs }) => {
    fpsValue.textContent = String(fps);

    if (!landmarks) {
      stabilizer.reset();
      cursor.updateNoHand(timestampMs);
      setGestureUI('NO_HAND', 'No hand in frame');
      updateFingersUI(
        { thumb: false, index: false, middle: false, ring: false, pinky: false },
        0
      );
      return;
    }

    const { gesture: rawGesture, fingers, extendedCount } = classifyGesture(landmarks, config);
    const stable = stabilizer.update(rawGesture);

    cursor.update({
      tip: landmarks[LANDMARK.INDEX_TIP],
      gesture: stable.gesture,
      rawGesture,
      gestureChanged: stable.changed,
      timestampMs,
    });

    const { x, y } = cursor.getScreenCoords();
    cursorPosValue.textContent = `${x}, ${y}`;

    const stabilityLabel =
      rawGesture === stable.gesture
        ? `${rawGesture} (locked)`
        : `${rawGesture} (${stable.pendingFrames}/${stable.requiredFrames})`;
    setGestureUI(stable.gesture, stabilityLabel);
    updateFingersUI(fingers, extendedCount);
  },
});

cameraBtn.addEventListener('click', () => {
  if (tracker.running) {
    tracker.stop();
  } else {
    clearError();
    tracker.start();
  }
});

debugToggle.addEventListener('change', () => {
  config.showDebugOverlay = debugToggle.checked;
});

cameraDockCollapse.addEventListener('click', () => {
  const collapsed = cameraDock.classList.toggle('is-collapsed');
  cameraDockCollapse.setAttribute('aria-expanded', String(!collapsed));
  cameraDockCollapse.textContent = collapsed ? '+' : '−';
});

// --- Live Tuning Settings Sliders ---
const sliderBindings = [
  {
    key: 'activeRegionMargin',
    format: (v) => `${Math.round((1 - 2 * v) * 100)}% (${Math.round(v * 100)}% margin)`,
  },
  {
    key: 'smoothMinCutoff',
    format: (v) => `${v.toFixed(1)} Hz`,
  },
  {
    key: 'smoothBeta',
    format: (v) => v.toFixed(1),
  },
  {
    key: 'fingerExtensionMargin',
    format: (v) => `${Math.round(v * 100)}%`,
  },
  {
    key: 'gestureConfirmFrames',
    format: (v) => `${Math.round(v)} ${Math.round(v) === 1 ? 'frame' : 'frames'}`,
  },
  {
    key: 'clickCooldownMs',
    format: (v) => `${Math.round(v)} ms`,
  },
];

function syncSlidersFromConfig() {
  for (const { key, format } of sliderBindings) {
    const input = document.getElementById(`slider-${key}`);
    const output = document.getElementById(`val-${key}`);
    if (!input || !output) continue;
    input.value = String(config[key]);
    output.textContent = format(Number(config[key]));
  }
}

for (const { key, format } of sliderBindings) {
  const input = document.getElementById(`slider-${key}`);
  const output = document.getElementById(`val-${key}`);
  if (!input || !output) continue;

  input.addEventListener('input', () => {
    const value = Number(input.value);
    config[key] = value;
    output.textContent = format(value);
  });
}

document.getElementById('settings-reset-btn').addEventListener('click', () => {
  Object.assign(config, DEFAULT_CONFIG);
  debugToggle.checked = config.showDebugOverlay;
  syncSlidersFromConfig();
});

syncSlidersFromConfig();

// =========================================================================
// DUMMY TEST PAGE INTERACTIONS (Completely separate from Air Mouse core)
// =========================================================================

// 1. Multi-size Buttons
const lastBtnReadout = document.getElementById('last-btn-readout');
document.querySelectorAll('[data-test-button]').forEach((btn) => {
  let count = 0;
  const countEl = btn.querySelector('[data-count]');
  btn.addEventListener('click', () => {
    count += 1;
    if (countEl) countEl.textContent = String(count);
    lastBtnReadout.textContent = `Last clicked: ${btn.dataset.testButton} (#${count})`;
    btn.classList.remove('is-hit');
    void btn.offsetWidth;
    btn.classList.add('is-hit');
    setTimeout(() => btn.classList.remove('is-hit'), 450);
  });
});

// 2. Toggle Switch
const testToggle = document.getElementById('test-toggle');
const testToggleState = document.getElementById('test-toggle-state');
testToggle.addEventListener('change', () => {
  const on = testToggle.checked;
  testToggleState.textContent = on ? 'ON' : 'OFF';
  testToggleState.dataset.on = String(on);
});

// 3. Checkbox
const testCheckbox = document.getElementById('test-checkbox');
const testCheckboxState = document.getElementById('test-checkbox-state');
testCheckbox.addEventListener('change', () => {
  const checked = testCheckbox.checked;
  testCheckboxState.textContent = checked ? 'Checked' : 'Unchecked';
  testCheckboxState.dataset.on = String(checked);
});

// 4. Counter Button
let counter = 0;
const counterValue = document.getElementById('counter-value');
document.getElementById('counter-inc-btn').addEventListener('click', () => {
  counter += 1;
  counterValue.textContent = String(counter);
});
document.getElementById('counter-reset-btn').addEventListener('click', () => {
  counter = 0;
  counterValue.textContent = '0';
});

// 5. Hover-Effect Card (responds to synthetic mouseover/mouseout/pointermove too)
const hoverCard = document.getElementById('hover-card');
const hoverStatusBadge = document.getElementById('hover-status-badge');
const hoverCountEl = document.getElementById('hover-count');
const hoverCoordsEl = document.getElementById('hover-coords');
let hoverEntries = 0;
let isHoveringCard = false;

hoverCard.addEventListener('mouseover', () => {
  if (isHoveringCard) return;
  isHoveringCard = true;
  hoverEntries += 1;
  hoverCard.classList.add('is-hovering');
  hoverStatusBadge.textContent = 'Hovering!';
  hoverCountEl.textContent = String(hoverEntries);
});

hoverCard.addEventListener('mouseout', (e) => {
  if (e.relatedTarget && hoverCard.contains(e.relatedTarget)) return;
  isHoveringCard = false;
  hoverCard.classList.remove('is-hovering');
  hoverStatusBadge.textContent = 'Waiting for pointer';
  hoverCoordsEl.textContent = '-- , --';
});

hoverCard.addEventListener('pointermove', (e) => {
  const rect = hoverCard.getBoundingClientRect();
  const lx = Math.round(e.clientX - rect.left);
  const ly = Math.round(e.clientY - rect.top);
  hoverCard.style.setProperty('--spot-x', `${lx}px`);
  hoverCard.style.setProperty('--spot-y', `${ly}px`);
  hoverCoordsEl.textContent = `${lx}, ${ly}`;
});

// 6. Draggable Box (works with real mouse/touch AND Air Mouse HOLD events)
const dragArena = document.getElementById('drag-arena');
const draggableBox = document.getElementById('draggable-box');
const dropZone = document.getElementById('drop-zone');
const dropZoneStatus = document.getElementById('drop-zone-status');
const dragStatusPill = document.getElementById('drag-status-pill');
const dragBoxCoords = document.getElementById('drag-box-coords');
const dragResetBtn = document.getElementById('drag-reset-btn');

let dragging = false;
let grabOffsetX = 0;
let grabOffsetY = 0;

function checkDropZoneOverlap() {
  const boxRect = draggableBox.getBoundingClientRect();
  const zoneRect = dropZone.getBoundingClientRect();
  const cx = boxRect.left + boxRect.width / 2;
  const cy = boxRect.top + boxRect.height / 2;
  const inside =
    cx >= zoneRect.left && cx <= zoneRect.right && cy >= zoneRect.top && cy <= zoneRect.bottom;
  dropZone.classList.toggle('is-inside', inside);
  dropZoneStatus.textContent = inside ? 'Box inside target!' : 'Drag box here';
  return inside;
}

function setBoxPosition(left, top) {
  const maxLeft = Math.max(0, dragArena.clientWidth - draggableBox.offsetWidth);
  const maxTop = Math.max(0, dragArena.clientHeight - draggableBox.offsetHeight);
  const clampedX = Math.round(Math.min(maxLeft, Math.max(0, left)));
  const clampedY = Math.round(Math.min(maxTop, Math.max(0, top)));
  draggableBox.style.left = `${clampedX}px`;
  draggableBox.style.top = `${clampedY}px`;
  dragBoxCoords.textContent = `x: ${clampedX}, y: ${clampedY}`;
  checkDropZoneOverlap();
}

draggableBox.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  dragging = true;
  const boxRect = draggableBox.getBoundingClientRect();
  grabOffsetX = e.clientX - boxRect.left;
  grabOffsetY = e.clientY - boxRect.top;
  draggableBox.classList.add('is-dragging');
  dragStatusPill.textContent = 'Dragging...';
});

window.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const arenaRect = dragArena.getBoundingClientRect();
  setBoxPosition(e.clientX - arenaRect.left - grabOffsetX, e.clientY - arenaRect.top - grabOffsetY);
});

window.addEventListener('pointerup', () => {
  if (!dragging) return;
  dragging = false;
  draggableBox.classList.remove('is-dragging');
  const inZone = checkDropZoneOverlap();
  dragStatusPill.textContent = inZone ? 'Dropped in target!' : 'Released';
});

dragResetBtn.addEventListener('click', () => {
  dragging = false;
  draggableBox.classList.remove('is-dragging');
  setBoxPosition(24, 24);
  dragStatusPill.textContent = 'Ready';
});

// Expose a tiny debug handle for testing/inspection without polluting production logic
window.__airMouse = { config, cursor, stabilizer, tracker };

