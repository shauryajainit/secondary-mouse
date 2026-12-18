/**
 * app.js — Demo test page orchestration.
 *
 * Wires the decoupled Air Mouse core modules (HandTracker, classifyGesture /
 * GestureStabilizer, VirtualCursor) to the interactive test targets, live status
 * telemetry, event log, and real-time tuning sliders.
 */

import { HandTracker } from '../shared/handTracker.js';
import {
  GESTURES,
  GestureStabilizer,
  LANDMARK,
  classifyGesture,
} from '../shared/gestures.js';
import { VirtualCursor } from '../shared/cursor.js';
import { AnnotationOverlay, TOOLS } from '../shared/annotate.js';
import { DEFAULT_CONFIG } from '../shared/config.js';

const config = { ...DEFAULT_CONFIG };

// --- DOM References ---
const cameraBtn = document.getElementById('camera-btn');
const annotateToggleBtn = document.getElementById('annotate-toggle-btn');
const debugToggle = document.getElementById('debug-overlay-toggle');
const statusPill = document.getElementById('tracker-status-pill');
const statusText = document.getElementById('tracker-status-text');

const annotationViewportBorder = document.getElementById('annotation-viewport-border');
const annotationToolbar = document.getElementById('annotation-toolbar');
const toolbarColorDot = document.getElementById('toolbar-color-dot');
const toolbarToolName = document.getElementById('toolbar-tool-name');
const toolbarCount = document.getElementById('toolbar-count');
const toolbarUndoBtn = document.getElementById('toolbar-undo-btn');
const toolbarClearBtn = document.getElementById('toolbar-clear-btn');
const toolbarExitBtn = document.getElementById('toolbar-exit-btn');
const padCountPill = document.getElementById('pad-count-pill');
const padUndoBtn = document.getElementById('pad-undo-btn');
const padClearBtn = document.getElementById('pad-clear-btn');
const annotateModeBadge = document.getElementById('annotate-mode-badge');

const pointerHandednessEl = document.getElementById('pointer-handedness');
const toolHandednessEl = document.getElementById('tool-handedness');
const toolGestureBadge = document.getElementById('tool-gesture-badge');
const toolRawGestureText = document.getElementById('tool-raw-gesture-text');
const toolFingerPills = {
  thumb: document.querySelector('[data-tool-finger="thumb"]'),
  index: document.querySelector('[data-tool-finger="index"]'),
  middle: document.querySelector('[data-tool-finger="middle"]'),
  ring: document.querySelector('[data-tool-finger="ring"]'),
  pinky: document.querySelector('[data-tool-finger="pinky"]'),
};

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
const assistLockReadout = document.getElementById('assist-lock-readout');
const microHitsReadout = document.getElementById('micro-hits-readout');
const aimAssistLayersGroup = document.getElementById('aim-assist-layers');
const aimAssistPausedBadge = document.getElementById('aim-assist-paused-badge');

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

// --- Core Air Mouse Pipeline (Per-Hand Debouncers + Cursor + Annotation Overlay) ---
const pointerStabilizer = new GestureStabilizer(config);
const toolStabilizer = new GestureStabilizer(config);

const cursor = new VirtualCursor(
  config,
  (ev) => {
    const coords = `(${ev.x}, ${ev.y})`;
    const detail = ev.target ? `${ev.target} ${coords}` : coords;
    appendLog(ev.type, ev.detail ? `${detail} — ${ev.detail}` : detail);
  },
  {
    onTabSwitch: ({ direction, gesture, repeat }) => {
      const arrow = direction === 'next' ? '→' : '←';
      const label = direction === 'next' ? 'Next tab' : 'Prev tab';
      const suffix = repeat ? ' (hold repeat)' : '';
      appendLog('tab switch', `${arrow} ${label} via ${gesture}${suffix}`);
      cursor.showToast(`${arrow} ${label} (${gesture}${suffix})`, 'info');
    },
  }
);

function updateAnnotationUI() {
  const st = annotator.getState();
  const toolLabel = st.tool === TOOLS.CIRCLE ? 'Circle' : 'Pen';

  if (annotationViewportBorder) annotationViewportBorder.hidden = !st.active;
  if (annotationToolbar) annotationToolbar.hidden = !st.active;
  if (annotateToggleBtn) {
    annotateToggleBtn.classList.toggle('is-active', st.active);
    annotateToggleBtn.textContent = st.active ? 'Exit Annotate' : 'Annotate';
  }
  if (toolbarToolName) toolbarToolName.textContent = toolLabel;
  if (toolbarColorDot) toolbarColorDot.style.background = config.annotationColor;
  if (toolbarCount) {
    toolbarCount.textContent = `${st.count} ${st.count === 1 ? 'item' : 'items'}`;
  }
  if (padCountPill) {
    padCountPill.textContent = `${st.count} ${st.count === 1 ? 'annotation' : 'annotations'}`;
  }
  if (annotateModeBadge) {
    annotateModeBadge.dataset.active = String(st.active);
    annotateModeBadge.textContent = st.active ? `ON — ${toolLabel.toUpperCase()}` : 'OFF';
  }
  if (aimAssistPausedBadge) {
    aimAssistPausedBadge.hidden = !st.active;
  }
  if (aimAssistLayersGroup) {
    aimAssistLayersGroup.classList.toggle('is-disabled', !config.aimAssistEnabled || st.active);
  }
}

const annotator = new AnnotationOverlay({
  config,
  onModeChange: (active) => {
    tracker?.setNumHands?.(active ? 2 : 1);
    cursor.setAnnotationState({
      active,
      tool: annotator.tool,
      isDrawing: false,
      liveRadiusPx: 0,
      color: config.annotationColor,
      charge: { active: false, progress: 0, label: '', color: '#22d3ee' },
    });
    updateAnnotationUI();
  },
  onToolChange: (tool) => {
    cursor.setAnnotationState({
      active: annotator.active,
      tool,
      isDrawing: annotator.getState().isDrawing,
      liveRadiusPx: annotator.liveRadiusPx,
      color: config.annotationColor,
    });
    updateAnnotationUI();
  },
  onChange: () => {
    updateAnnotationUI();
  },
  onEvent: (ev) => {
    appendLog(ev.type, ev.detail);
  },
});

updateAnnotationUI();

annotateToggleBtn?.addEventListener('click', () => annotator.toggle('button'));
toolbarExitBtn?.addEventListener('click', () => annotator.exit('toolbar'));
toolbarUndoBtn?.addEventListener('click', () => annotator.undo('toolbar'));
toolbarClearBtn?.addEventListener('click', () => annotator.clear('toolbar'));
padUndoBtn?.addEventListener('click', () => annotator.undo('button'));
padClearBtn?.addEventListener('click', () => annotator.clear('button'));

const EMPTY_FINGERS = { thumb: false, index: false, middle: false, ring: false, pinky: false };

function updateFingersUI(fingers, extendedCount) {
  fingersCountEl.textContent = String(extendedCount);
  for (const [name, el] of Object.entries(fingerPills)) {
    if (el) {
      el.dataset.extended = fingers[name] ? 'true' : 'false';
    }
  }
}

function updateToolFingersUI(fingers) {
  for (const [name, el] of Object.entries(toolFingerPills)) {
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

function setToolGestureUI(gesture, rawInfo = '--', sideLabel = 'Not detected') {
  if (toolGestureBadge) {
    toolGestureBadge.dataset.gesture = gesture;
    toolGestureBadge.textContent = gesture === 'NO_HAND' ? 'NO HAND' : gesture;
  }
  if (toolRawGestureText) toolRawGestureText.textContent = rawInfo;
  if (toolHandednessEl) toolHandednessEl.textContent = sideLabel;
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
      if (pointerHandednessEl) pointerHandednessEl.textContent = '--';
      setGestureUI('NO_HAND', '--');
      updateFingersUI(EMPTY_FINGERS, 0);
      setToolGestureUI('NO_HAND', '--', 'Not detected');
      updateToolFingersUI(EMPTY_FINGERS);
      pointerStabilizer.reset();
      toolStabilizer.reset();
      cursor.hide();
      if (assistLockReadout) assistLockReadout.textContent = 'Lock: none';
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
  onResults: ({ pointerHand, toolHand, fps, timestampMs }) => {
    fpsValue.textContent = String(fps);

    // 1. Pointer Hand (drives cursor)
    let pointerGesture = GESTURES.IDLE;
    let pointerRawGesture = GESTURES.IDLE;
    const pointerPresent = Boolean(pointerHand?.landmarks);

    if (!pointerPresent) {
      pointerStabilizer.reset();
      cursor.updateNoHand(timestampMs);
      if (pointerHandednessEl) pointerHandednessEl.textContent = 'Not detected';
      setGestureUI('NO_HAND', 'No hand in frame');
      if (assistLockReadout) assistLockReadout.textContent = 'Lock: none';
      updateFingersUI(EMPTY_FINGERS, 0);
    } else {
      const { gesture: rawGesture, fingers, extendedCount } = classifyGesture(
        pointerHand.landmarks,
        config
      );
      const stable = pointerStabilizer.update(rawGesture);
      pointerGesture = stable.gesture;
      pointerRawGesture = rawGesture;

      cursor.update({
        tip: pointerHand.landmarks[LANDMARK.INDEX_TIP],
        gesture: stable.gesture,
        rawGesture,
        gestureChanged: stable.changed,
        timestampMs,
      });

      const { x, y } = cursor.getScreenCoords();
      cursorPosValue.textContent = `${x}, ${y}`;

      if (pointerHandednessEl) {
        pointerHandednessEl.textContent = `${pointerHand.handedness} hand`;
      }

      if (assistLockReadout) {
        if (annotator.active) {
          assistLockReadout.textContent = 'Lock: off (annotating)';
        } else {
          const info = cursor.getAssistInfo();
          assistLockReadout.textContent = info.lockedLabel
            ? `Lock: ${info.lockedLabel}`
            : 'Lock: none';
        }
      }

      const stabilityLabel =
        rawGesture === stable.gesture
          ? `${rawGesture} (locked)`
          : `${rawGesture} (${stable.pendingFrames}/${stable.requiredFrames})`;
      setGestureUI(stable.gesture, stabilityLabel);
      updateFingersUI(fingers, extendedCount);
    }

    // 2. Tool Hand (annotation commands only — never moves cursor)
    let toolGesture = GESTURES.IDLE;
    const toolPresent = Boolean(toolHand?.landmarks);

    if (!toolPresent) {
      toolStabilizer.reset();
      setToolGestureUI('NO_HAND', '--', 'Not detected');
      updateToolFingersUI(EMPTY_FINGERS);
    } else {
      const { gesture: rawTool, fingers: toolFingers } = classifyGesture(
        toolHand.landmarks,
        config
      );
      const stableTool = toolStabilizer.update(rawTool);
      toolGesture = stableTool.gesture;

      const toolStability =
        rawTool === stableTool.gesture
          ? `${rawTool} (locked)`
          : `${rawTool} (${stableTool.pendingFrames}/${stableTool.requiredFrames})`;
      setToolGestureUI(stableTool.gesture, toolStability, `${toolHand.handedness} hand`);
      updateToolFingersUI(toolFingers);
    }

    // 3. Annotation Mode Engine (charge timers, tools, vector strokes & circles)
    const annState = annotator.update({
      cursorPos: cursor.getExactScreenCoords(),
      pointerGesture,
      pointerRawGesture,
      pointerPresent,
      toolGesture,
      toolPresent,
      timestampMs,
    });

    cursor.setAnnotationState({
      active: annState.active,
      tool: annState.tool,
      isDrawing: annState.isDrawing,
      liveRadiusPx: annState.liveRadiusPx,
      color: config.annotationColor,
      charge: annState.charge,
    });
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
    key: 'predictionMs',
    format: (v) => `${Math.round(v)} ms`,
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
  {
    key: 'aimAssistRadius',
    format: (v) => `${Math.round(v)} px`,
  },
  {
    key: 'aimAssistSnapStrength',
    format: (v) => `${Math.round(v * 100)}%`,
  },
  {
    key: 'aimAssistSlowdownFactor',
    format: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'scrollBaseSpeed',
    format: (v) => `${Math.round(v)} px/s`,
  },
  {
    key: 'scrollMaxSpeed',
    format: (v) => `${Math.round(v)} px/s`,
  },
  {
    key: 'tabSwitchRepeatMs',
    format: (v) => `${Math.round(v)} ms`,
  },
  {
    key: 'tabSwitchCooldownMs',
    format: (v) => `${Math.round(v)} ms`,
  },
  {
    key: 'annotationWidth',
    format: (v) => `${Math.round(v)} px`,
  },
  {
    key: 'drawSmoothing',
    format: (v) => `${Math.round(v * 100)}%`,
  },
  {
    key: 'okPinchThreshold',
    format: (v) => v.toFixed(2),
  },
  {
    key: 'annotateEnterHoldMs',
    format: (v) => `${Math.round(v)} ms`,
  },
  {
    key: 'annotateExitHoldMs',
    format: (v) => `${Math.round(v)} ms`,
  },
  {
    key: 'annotateUndoHoldMs',
    format: (v) => `${Math.round(v)} ms`,
  },
];

const toggleKeys = [
  'aimAssistEnabled',
  'aimAssistSlowdownEnabled',
  'aimAssistSnapEnabled',
  'aimAssistVisualEnabled',
  'tabSwitchEnabled',
  'tabSwitchSwapDirection',
  'tabSwitchDisabledInAnnotate',
];

function syncTogglesFromConfig() {
  for (const key of toggleKeys) {
    const input = document.getElementById(`toggle-${key}`);
    if (input) input.checked = Boolean(config[key]);
  }
  if (aimAssistLayersGroup) {
    aimAssistLayersGroup.classList.toggle(
      'is-disabled',
      !config.aimAssistEnabled || annotator.active
    );
  }
  document.querySelectorAll('[data-pointer-hand]').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.pointerHand === config.pointerHand);
  });
  document.querySelectorAll('[data-pen-color]').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.penColor === config.annotationColor);
  });
  if (toolbarColorDot) toolbarColorDot.style.background = config.annotationColor;
}

document.querySelectorAll('[data-pointer-hand]').forEach((btn) => {
  btn.addEventListener('click', () => {
    config.pointerHand = btn.dataset.pointerHand === 'left' ? 'left' : 'right';
    syncTogglesFromConfig();
    appendLog('annotate', `pointer hand -> ${config.pointerHand}`);
  });
});

document.querySelectorAll('[data-pen-color]').forEach((btn) => {
  btn.addEventListener('click', () => {
    config.annotationColor = btn.dataset.penColor;
    syncTogglesFromConfig();
    cursor.setAnnotationState({
      active: annotator.active,
      tool: annotator.tool,
      isDrawing: annotator.getState().isDrawing,
      liveRadiusPx: annotator.liveRadiusPx,
      color: config.annotationColor,
    });
  });
});

for (const key of toggleKeys) {
  const input = document.getElementById(`toggle-${key}`);
  if (!input) continue;
  input.addEventListener('change', () => {
    config[key] = input.checked;
    if (key === 'aimAssistEnabled' && aimAssistLayersGroup) {
      aimAssistLayersGroup.classList.toggle(
        'is-disabled',
        !config.aimAssistEnabled || annotator.active
      );
    }
    if (!config.aimAssistEnabled || !config.aimAssistVisualEnabled) {
      cursor.aimAssist.clearVisualHighlight();
    }
  });
}

function syncSlidersFromConfig() {
  for (const { key, format } of sliderBindings) {
    const input = document.getElementById(`slider-${key}`);
    const output = document.getElementById(`val-${key}`);
    if (!input || !output) continue;
    input.value = String(config[key]);
    output.textContent = format(Number(config[key]));
  }
  syncTogglesFromConfig();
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

// 7. Aim Assist Micro-Targets Strip (row of close-packed tiny buttons)
let microHits = 0;
document.querySelectorAll('[data-micro-target]').forEach((btn) => {
  btn.addEventListener('click', () => {
    microHits += 1;
    if (microHitsReadout) {
      microHitsReadout.textContent = `Hits: ${microHits} (last #${btn.dataset.microTarget})`;
    }
    btn.classList.add('is-hit');
    setTimeout(() => btn.classList.remove('is-hit'), 500);
  });
});

// 8. Inner Scrollable Panel & Window Scroll Readouts
const innerScrollPanel = document.getElementById('inner-scroll-panel');
const innerScrollReadout = document.getElementById('inner-scroll-readout');
const windowScrollReadout = document.getElementById('window-scroll-readout');

if (innerScrollPanel) {
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= 24; i++) {
    const row = document.createElement('div');
    row.className = 'inner-scroll-item';
    row.innerHTML = `<span class="inner-scroll-item__num">Row #${String(i).padStart(2, '0')}</span><span class="inner-scroll-item__note">Thumb Up / Down scrolls this box</span>`;
    frag.appendChild(row);
  }
  innerScrollPanel.appendChild(frag);

  const updateInnerPct = () => {
    const maxScroll = Math.max(1, innerScrollPanel.scrollHeight - innerScrollPanel.clientHeight);
    const pct = Math.round((innerScrollPanel.scrollTop / maxScroll) * 100);
    if (innerScrollReadout) innerScrollReadout.textContent = `Scroll: ${pct}%`;
  };
  innerScrollPanel.addEventListener('scroll', updateInnerPct, { passive: true });
}

if (windowScrollReadout) {
  const updateWindowPct = () => {
    const maxScroll = Math.max(
      1,
      document.documentElement.scrollHeight - window.innerHeight
    );
    const pct = Math.round((window.scrollY / maxScroll) * 100);
    windowScrollReadout.textContent = `Page: ${pct}%`;
  };
  window.addEventListener('scroll', updateWindowPct, { passive: true });
  updateWindowPct();
}

// 9. Right-Click Zone (tests page-handled contextmenu vs Air Mouse fallback menu)
const customCtxZone = document.getElementById('custom-ctx-zone');
const demoPageCtxMenu = document.getElementById('demo-page-ctx-menu');
const rightClickReadout = document.getElementById('right-click-readout');

if (customCtxZone && demoPageCtxMenu) {
  customCtxZone.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const rect = customCtxZone.getBoundingClientRect();
    const x = Math.max(8, Math.min(rect.width - 160, e.clientX - rect.left));
    const y = Math.max(8, Math.min(rect.height - 110, e.clientY - rect.top));
    demoPageCtxMenu.style.left = `${x}px`;
    demoPageCtxMenu.style.top = `${y}px`;
    demoPageCtxMenu.hidden = false;
    if (rightClickReadout) rightClickReadout.textContent = 'App menu opened!';
  });

  demoPageCtxMenu.querySelectorAll('[data-demo-ctx]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const action = btn.dataset.demoCtx;
      demoPageCtxMenu.hidden = true;
      if (rightClickReadout) rightClickReadout.textContent = `App menu: ${action}`;
      appendLog('right click', `App menu selected: ${action}`);
    });
  });

  document.addEventListener('click', (e) => {
    if (!demoPageCtxMenu.hidden && !demoPageCtxMenu.contains(e.target)) {
      demoPageCtxMenu.hidden = true;
    }
  });
}

// Expose a tiny debug handle for testing/inspection without polluting production logic
window.__airMouse = { config, cursor, pointerStabilizer, toolStabilizer, annotator, tracker };

