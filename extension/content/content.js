/**
 * extension/content/content.js — Injected at document_idle on http/https webpages
 * (and programmatically into already-open tabs by service-worker.js).
 *
 * Key guarantees:
 * - Removes any stale #air-mouse-extension-root left by an extension reload.
 * - Mounts a full-viewport (100vw x 100vh) Shadow DOM host on document.documentElement
 *   with z-index: 2147483647 and pointer-events: none; auto-reattaches if removed.
 * - Registers chrome.runtime.onMessage immediately at load and replies synchronously.
 * - Uses the tab's own performance.now() clock (never mixes offscreen timestamps!).
 * - In debug mode (`showDiagnostics`), renders an always-visible status chip
 *   ("tracker connected / receiving X msgs/s / gesture: POINT") and logs per-second
 *   metrics (messages/sec, viewport x/y, overlay attachment).
 */

import { DEFAULT_CONFIG } from '../shared/config.js';
import { GESTURES } from '../shared/gestures.js';
import { VirtualCursor } from '../shared/cursor.js';
import { AnnotationOverlay, TOOLS } from '../shared/annotate.js';
import { isSyntheticEvent } from '../shared/inputDispatcher.js';

if (!window.__airMouseContentLoaded) {
  window.__airMouseContentLoaded = true;

  const config = { ...DEFAULT_CONFIG };

  // Remove any orphaned host from a prior extension reload
  const staleHost = document.getElementById('air-mouse-extension-root');
  if (staleHost) staleHost.remove();

  // --- Isolated Shadow DOM Host (non-zero full-viewport size, top z-index, click-through) ---
  const host = document.createElement('div');
  host.id = 'air-mouse-extension-root';
  Object.assign(host.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    width: '100vw',
    height: '100vh',
    zIndex: '2147483647',
    pointerEvents: 'none',
    overflow: 'visible',
    display: 'block',
    visibility: 'visible',
    opacity: '1',
  });

  function ensureHostAttached() {
    if (!host.isConnected) {
      const mountPoint = document.documentElement || document.body;
      if (mountPoint) mountPoint.appendChild(host);
    }
  }
  ensureHostAttached();

  const shadowRoot = host.attachShadow({ mode: 'open' });

  const uiStyle = document.createElement('style');
  uiStyle.textContent = `
    .am-cam-pill {
      position: fixed;
      right: 14px;
      bottom: 14px;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 5px 11px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.88);
      border: 1px solid rgba(56, 189, 248, 0.5);
      color: #e0f2fe;
      font: 600 11px/1 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      box-shadow: 0 6px 20px rgba(2, 6, 23, 0.45);
      pointer-events: none;
    }
    .am-cam-pill[hidden] { display: none; }
    .am-cam-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #22c55e;
      box-shadow: 0 0 8px #22c55e;
    }
    .am-debug-chip {
      position: fixed;
      left: 14px;
      bottom: 14px;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 11px;
      border-radius: 8px;
      background: rgba(2, 6, 23, 0.9);
      border: 1px solid rgba(56, 189, 248, 0.55);
      color: #bae6fd;
      font: 600 11px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      box-shadow: 0 8px 24px rgba(2, 6, 23, 0.55);
      pointer-events: none;
    }
    .am-debug-chip[hidden] { display: none; }
    .am-pause-pill {
      position: fixed;
      top: 14px;
      right: 14px;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 6px 12px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      border: 1px solid rgba(245, 158, 11, 0.65);
      color: #fde68a;
      font: 600 11.5px/1 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      box-shadow: 0 8px 24px rgba(2, 6, 23, 0.55);
      pointer-events: none;
    }
    .am-pause-pill[hidden] { display: none; }
    .am-pause-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #f59e0b;
    }
    .am-border {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 2147483646;
      border: 4px solid #f43f5e;
      box-shadow: inset 0 0 28px rgba(244, 63, 94, 0.25);
    }
    .am-border[hidden] { display: none; }
    .am-toolbar {
      position: fixed;
      top: 14px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2147483646;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 7px 14px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.94);
      border: 1.5px solid rgba(244, 63, 94, 0.72);
      box-shadow: 0 14px 36px rgba(2, 6, 23, 0.6);
      color: #f8fafc;
      font: 600 12px/1 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      pointer-events: auto;
    }
    .am-toolbar[hidden] { display: none; }
    .am-pulse {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #f43f5e;
      box-shadow: 0 0 10px #f43f5e;
    }
    .am-tool-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(30, 41, 59, 0.92);
      border: 1px solid rgba(148, 163, 184, 0.35);
    }
    .am-color-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      border: 1.5px solid #ffffff;
      background: #ef4444;
    }
    .am-btn {
      border: 1px solid rgba(148, 163, 184, 0.35);
      background: rgba(30, 41, 59, 0.85);
      color: #e2e8f0;
      padding: 4px 9px;
      border-radius: 7px;
      font: 600 11px/1 Inter, sans-serif;
      cursor: pointer;
    }
    .am-btn:hover { background: rgba(51, 65, 85, 0.95); }
    .am-btn--exit {
      background: #dc2626;
      border-color: #f87171;
      color: #ffffff;
    }
  `;
  shadowRoot.appendChild(uiStyle);

  // Camera active indicator pill
  const camPill = document.createElement('div');
  camPill.className = 'am-cam-pill';
  camPill.hidden = true;
  const camDot = document.createElement('span');
  camDot.className = 'am-cam-dot';
  const camLabel = document.createElement('span');
  camLabel.textContent = 'Air Mouse Camera Active';
  camPill.append(camDot, camLabel);
  shadowRoot.appendChild(camPill);

  // Debug mode status chip ("tracker connected / receiving X msgs/s / gesture: POINT")
  const debugChip = document.createElement('div');
  debugChip.className = 'am-debug-chip';
  debugChip.hidden = true;
  debugChip.textContent = 'Air Mouse debug: waiting for tracker...';
  shadowRoot.appendChild(debugChip);

  // Real-input pause indicator pill (always pointer-events: none)
  const pausePill = document.createElement('div');
  pausePill.className = 'am-pause-pill';
  pausePill.hidden = true;
  const pauseDot = document.createElement('span');
  pauseDot.className = 'am-pause-dot';
  const pauseLabel = document.createElement('span');
  pauseLabel.textContent = 'Air Mouse paused';
  pausePill.append(pauseDot, pauseLabel);
  shadowRoot.appendChild(pausePill);

  // Annotation mode viewport border + floating toolbar
  const annBorder = document.createElement('div');
  annBorder.className = 'am-border';
  annBorder.hidden = true;

  const annToolbar = document.createElement('div');
  annToolbar.className = 'am-toolbar';
  annToolbar.hidden = true;

  const pulseDot = document.createElement('span');
  pulseDot.className = 'am-pulse';
  const statusStrong = document.createElement('strong');
  statusStrong.textContent = 'Annotating';
  const toolPill = document.createElement('span');
  toolPill.className = 'am-tool-pill';
  const colorDot = document.createElement('span');
  colorDot.className = 'am-color-dot';
  const toolName = document.createElement('span');
  toolName.textContent = 'Pen';
  toolPill.append(colorDot, toolName);

  const countSpan = document.createElement('span');
  countSpan.style.color = '#94a3b8';
  countSpan.textContent = '0 items';

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'am-btn';
  undoBtn.textContent = 'Undo';
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'am-btn';
  clearBtn.textContent = 'Clear All';
  const exitBtn = document.createElement('button');
  exitBtn.type = 'button';
  exitBtn.className = 'am-btn am-btn--exit';
  exitBtn.textContent = 'Exit';

  annToolbar.append(pulseDot, statusStrong, toolPill, countSpan, undoBtn, clearBtn, exitBtn);
  shadowRoot.append(annBorder, annToolbar);

  // --- Shared Core Modules Mounted Inside Shadow DOM ---
  const cursor = new VirtualCursor(config, null, {
    root: shadowRoot,
    onOpenLink: (url) => {
      chrome.runtime.sendMessage({ type: 'OPEN_LINK_NEW_TAB', url }).catch(() => {});
    },
  });

  function syncToolbarUI() {
    const st = annotator.getState();
    annBorder.hidden = !st.active;
    annToolbar.hidden = !st.active;
    toolName.textContent = st.tool === TOOLS.CIRCLE ? 'Circle' : 'Pen';
    colorDot.style.background = config.annotationColor;
    countSpan.textContent = `${st.count} ${st.count === 1 ? 'item' : 'items'}`;
  }

  const annotator = new AnnotationOverlay({
    config,
    root: shadowRoot,
    onModeChange: (active) => {
      cursor.setAnnotationState({
        active,
        tool: annotator.tool,
        isDrawing: false,
        liveRadiusPx: 0,
        color: config.annotationColor,
        charge: { active: false, progress: 0, label: '', color: '#22d3ee' },
      });
      syncToolbarUI();
    },
    onToolChange: (tool) => {
      cursor.setAnnotationState({
        active: annotator.active,
        tool,
        isDrawing: annotator.getState().isDrawing,
        liveRadiusPx: annotator.liveRadiusPx,
        color: config.annotationColor,
      });
      syncToolbarUI();
    },
    onChange: syncToolbarUI,
  });

  undoBtn.addEventListener('click', () => annotator.undo('toolbar'));
  clearBtn.addEventListener('click', () => annotator.clear('toolbar'));
  exitBtn.addEventListener('click', () => annotator.exit('toolbar'));

  // --- Content-Script Hop Debug Counters & Always-Visible Debug Chip ---
  let rxMsgWindow = 0;
  let rxMsgsPerSec = 0;
  let rxWindowStartMs = performance.now();
  let lastFrameRxMs = 0;
  let lastGestureLabel = 'NO_HAND';

  function updateDebugChip(nowMs) {
    const show = Boolean(config.showDiagnostics);
    debugChip.hidden = !show;
    if (!show) return;

    const connected = lastFrameRxMs > 0 && nowMs - lastFrameRxMs <= 1500;
    const { x, y } = cursor.getScreenCoords();
    const attached = host.isConnected && Boolean(cursor.el?.isConnected);
    debugChip.textContent = connected
      ? `tracker connected / receiving ${rxMsgsPerSec} msgs/s / gesture: ${lastGestureLabel} / (${x}, ${y})`
      : `tracker waiting / receiving 0 msgs/s / overlay:${attached ? 'ok' : 'detached'}`;
  }

  // --- Real-Input Pause Detector (Esc key or >300ms real mouse movement pauses Air Mouse) ---
  // Strictly passive, non-capturing listeners: NEVER calls preventDefault or stopPropagation
  // on genuine (isTrusted === true) user input, and ignores our own tagged synthetic events.
  let pausedUntilMs = 0;
  let pauseReason = '';
  let realMoveStartMs = 0;
  let lastRealMoveMs = 0;
  let lastRealMoveX = null;
  let lastRealMoveY = null;

  function triggerRealInputPause(reason, nowMs = performance.now()) {
    const durationMs = Math.max(1000, Number(config.realInputPauseMs) || 5000);
    pausedUntilMs = nowMs + durationMs;
    pauseReason = reason;
    cursor.hide();
    updatePauseUI(nowMs);
  }

  function isRealInputPaused(nowMs = performance.now()) {
    return nowMs < pausedUntilMs;
  }

  function updatePauseUI(nowMs) {
    if (!isRealInputPaused(nowMs)) {
      if (!pausePill.hidden) pausePill.hidden = true;
      return;
    }
    const secs = Math.max(1, Math.ceil((pausedUntilMs - nowMs) / 1000));
    pauseLabel.textContent = `Air Mouse paused (${secs}s · ${pauseReason})`;
    pausePill.hidden = false;
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (!e.isTrusted || isSyntheticEvent(e)) return;
      if (e.key === 'Escape' && lastFrameRxMs > 0) {
        triggerRealInputPause('Esc');
      }
    },
    { passive: true }
  );

  window.addEventListener(
    'mousemove',
    (e) => {
      if (!e.isTrusted || isSyntheticEvent(e)) return;
      const now = performance.now();

      // Ignore tiny 0-1px noise from browser layout shifts
      if (
        lastRealMoveX !== null &&
        Math.hypot(e.clientX - lastRealMoveX, e.clientY - lastRealMoveY) < 2
      ) {
        return;
      }
      lastRealMoveX = e.clientX;
      lastRealMoveY = e.clientY;

      // If already paused, keep extending the pause smoothly while real mouse moves
      if (isRealInputPaused(now)) {
        triggerRealInputPause('mouse', now);
        return;
      }

      // Only track real-mouse override while Air Mouse is actively sending frames
      if (lastFrameRxMs === 0 || now - lastFrameRxMs > 2000) {
        realMoveStartMs = 0;
        lastRealMoveMs = 0;
        return;
      }

      const thresholdMs = Math.max(100, Number(config.realMouseMovePauseMs) || 300);
      if (lastRealMoveMs === 0 || now - lastRealMoveMs > 300) {
        realMoveStartMs = now;
      }
      lastRealMoveMs = now;

      if (now - realMoveStartMs >= thresholdMs) {
        triggerRealInputPause('mouse', now);
      }
    },
    { passive: true }
  );

  setInterval(() => {
    const now = performance.now();
    const elapsed = now - rxWindowStartMs;
    if (elapsed >= 950) {
      rxMsgsPerSec = Math.round((rxMsgWindow * 1000) / Math.max(250, elapsed));
      rxMsgWindow = 0;
      rxWindowStartMs = now;
      if (config.showDiagnostics) {
        const { x, y } = cursor.getScreenCoords();
        const attached = host.isConnected && Boolean(cursor.el?.isConnected);
        console.info(
          `[Air Mouse Content] rx=${rxMsgsPerSec}/s | gesture=${lastGestureLabel} | viewport=(${x}, ${y}) | overlayAttached=${attached} | paused=${isRealInputPaused(now)}`
        );
      }
    }
    updatePauseUI(now);
    updateDebugChip(now);
  }, 500);

  // --- Register Message Listener IMMEDIATELY at load (before any async calls) ---
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return false;

    if (message.type === 'AIR_MOUSE_SETTINGS' && message.settings) {
      Object.assign(config, message.settings);
      if (!config.aimAssistEnabled || !config.aimAssistVisualEnabled) {
        cursor.aimAssist.clearVisualHighlight();
      }
      syncToolbarUI();
      updateDebugChip(performance.now());
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AIR_MOUSE_DEACTIVATE') {
      camPill.hidden = true;
      pausePill.hidden = true;
      pausedUntilMs = 0;
      lastFrameRxMs = 0;
      rxMsgsPerSec = 0;
      cursor.hide();
      updateDebugChip(performance.now());
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'AIR_MOUSE_FRAME' && message.payload) {
      ensureHostAttached();
      const nowMs = performance.now(); // Always use THIS tab's monotonic clock!
      rxMsgWindow += 1;
      lastFrameRxMs = nowMs;
      camPill.hidden = false;

      // Yield cleanly while user is using real mouse or pressed Esc
      if (isRealInputPaused(nowMs)) {
        updatePauseUI(nowMs);
        if (config.showDiagnostics) updateDebugChip(nowMs);
        sendResponse({ ok: true, paused: true });
        return false;
      }
      updatePauseUI(nowMs);

      const { pointer, tool } = message.payload;

      if (!pointer?.present) {
        lastGestureLabel = 'NO_HAND';
        cursor.updateNoHand(nowMs);
      } else {
        lastGestureLabel = pointer.gesture || GESTURES.IDLE;
        const hasNorm =
          Number.isFinite(pointer.normX) && Number.isFinite(pointer.normY);
        cursor.update({
          tip: pointer.tip,
          preSmoothedNorm: hasNorm ? { x: pointer.normX, y: pointer.normY } : null,
          gesture: pointer.gesture,
          rawGesture: pointer.rawGesture,
          gestureChanged: Boolean(pointer.changed),
          timestampMs: nowMs,
        });
      }

      const annState = annotator.update({
        cursorPos: cursor.getExactScreenCoords(),
        pointerGesture: pointer?.present ? pointer.gesture : GESTURES.IDLE,
        pointerRawGesture: pointer?.present ? pointer.rawGesture : GESTURES.IDLE,
        pointerPresent: Boolean(pointer?.present),
        toolGesture: tool?.present ? tool.gesture : GESTURES.IDLE,
        toolPresent: Boolean(tool?.present),
        timestampMs: nowMs,
      });

      cursor.setAnnotationState({
        active: annState.active,
        tool: annState.tool,
        isDrawing: annState.isDrawing,
        liveRadiusPx: annState.liveRadiusPx,
        color: config.annotationColor,
        charge: annState.charge,
      });

      if (config.showDiagnostics) {
        updateDebugChip(nowMs);
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // Request latest settings right after listener is registered
  (async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CONTENT_READY' });
      if (res?.settings) {
        Object.assign(config, res.settings);
        syncToolbarUI();
        updateDebugChip(performance.now());
      }
    } catch {
      // Fail quietly if SW is not ready
    }
  })();
}
