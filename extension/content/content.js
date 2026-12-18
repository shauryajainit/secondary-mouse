/**
 * extension/content/content.js — Injected at document_idle on http/https webpages
 * (and programmatically into already-open tabs by service-worker.js).
 *
 * Key guarantees:
 * - Persistent chrome.runtime.connect port ('air-mouse-content') — zero per-frame
 *   chrome.tabs.sendMessage overhead, auto-reconnects cleanly if SW restarts.
 * - Full-viewport Shadow DOM host with pointer-events: none and auto-reattach.
 * - Immediate real-mouse priority: ANY genuine (isTrusted) mouse move (>2.5 px),
 *   mouse click, or Escape key immediately hides the virtual cursor and pauses
 *   Air Mouse input for 5 s with a clearly visible "paused" indicator.
 * - Collapsible in-page Shadow DOM control chip operable by BOTH the pointer hand
 *   and real mouse (Pause/Resume, Turn Off, Annotate, Latency HUD).
 * - Per-stage end-to-end latency measurement & live debug overlay:
 *   camera frame -> detection -> gesture -> smoothing -> SW -> content script -> rAF paint.
 */

import { DEFAULT_CONFIG } from '../shared/config.js';
import { GESTURES, idToGesture } from '../shared/gestures.js';
import { VirtualCursor } from '../shared/cursor.js';
import { AnnotationOverlay, TOOLS } from '../shared/annotate.js';
import { isSyntheticEvent } from '../shared/inputDispatcher.js';

if (!window.__airMouseContentLoaded) {
  window.__airMouseContentLoaded = true;

  const config = { ...DEFAULT_CONFIG };

  // Remove any orphaned host from a prior extension reload
  const staleHost = document.getElementById('air-mouse-extension-root');
  if (staleHost) staleHost.remove();

  // --- Isolated Shadow DOM Host ---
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
    .am-chip-wrap {
      position: fixed;
      right: 14px;
      bottom: 14px;
      z-index: 2147483646;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
      pointer-events: none;
      font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    }
    .am-chip-wrap[hidden] { display: none; }
    .am-chip-panel {
      display: flex;
      flex-direction: column;
      gap: 5px;
      min-width: 158px;
      padding: 7px;
      border-radius: 12px;
      background: rgba(15, 23, 42, 0.95);
      border: 1px solid rgba(56, 189, 248, 0.45);
      box-shadow: 0 14px 36px rgba(2, 6, 23, 0.62);
      pointer-events: auto;
    }
    .am-chip-panel[hidden] { display: none; }
    .am-chip-action {
      appearance: none;
      border: 1px solid rgba(148, 163, 184, 0.25);
      background: rgba(30, 41, 59, 0.9);
      color: #f1f5f9;
      padding: 7px 10px;
      border-radius: 8px;
      font: 600 11.5px/1.1 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      text-align: left;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      transition: background-color 100ms ease, border-color 100ms ease;
    }
    .am-chip-action:hover,
    .am-chip-action[data-air-hover="true"] {
      background: rgba(56, 189, 248, 0.24);
      border-color: rgba(56, 189, 248, 0.7);
      color: #ffffff;
    }
    .am-chip-action--danger {
      background: rgba(153, 27, 27, 0.75);
      border-color: rgba(248, 113, 113, 0.55);
      color: #fee2e2;
    }
    .am-chip-action--danger:hover,
    .am-chip-action--danger[data-air-hover="true"] {
      background: rgba(220, 38, 38, 0.92);
      border-color: #fca5a5;
    }
    .am-chip-toggle {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 6px 12px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      border: 1px solid rgba(56, 189, 248, 0.55);
      color: #e0f2fe;
      font: 600 11.5px/1 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      box-shadow: 0 6px 20px rgba(2, 6, 23, 0.5);
      cursor: pointer;
      pointer-events: auto;
      transition: background-color 110ms ease, border-color 110ms ease;
    }
    .am-chip-toggle:hover,
    .am-chip-toggle[data-air-hover="true"] {
      background: rgba(30, 41, 59, 0.96);
      border-color: #38bdf8;
    }
    .am-chip-toggle[data-paused="true"] {
      border-color: rgba(245, 158, 11, 0.75);
      color: #fde68a;
    }
    .am-cam-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #22c55e;
      box-shadow: 0 0 8px #22c55e;
      flex-shrink: 0;
    }
    .am-chip-toggle[data-paused="true"] .am-cam-dot {
      background: #f59e0b;
      box-shadow: 0 0 8px #f59e0b;
    }
    .am-debug-chip {
      position: fixed;
      left: 14px;
      bottom: 14px;
      z-index: 2147483646;
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 7px 11px;
      border-radius: 9px;
      background: rgba(2, 6, 23, 0.92);
      border: 1px solid rgba(56, 189, 248, 0.55);
      color: #bae6fd;
      font: 600 11px/1.3 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      box-shadow: 0 8px 24px rgba(2, 6, 23, 0.55);
      pointer-events: none;
      white-space: pre;
    }
    .am-debug-chip[hidden] { display: none; }
    .am-debug-sub {
      color: #7dd3fc;
      font-weight: 500;
      font-size: 10.5px;
    }
    .am-pause-pill {
      position: fixed;
      top: 14px;
      right: 14px;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 13px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.94);
      border: 1.5px solid rgba(245, 158, 11, 0.78);
      color: #fde68a;
      font: 600 12px/1 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      box-shadow: 0 8px 24px rgba(2, 6, 23, 0.55);
      pointer-events: none;
    }
    .am-pause-pill[hidden] { display: none; }
    .am-pause-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #f59e0b;
      box-shadow: 0 0 8px #f59e0b;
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
    .am-btn:hover,
    .am-btn[data-air-hover="true"] { background: rgba(51, 65, 85, 0.95); }
    .am-btn--exit {
      background: #dc2626;
      border-color: #f87171;
      color: #ffffff;
    }
  `;
  shadowRoot.appendChild(uiStyle);

  // --- Collapsible In-Page Control Chip (Fallback Control Surface — Pointer Hand + Mouse) ---
  const chipWrap = document.createElement('div');
  chipWrap.className = 'am-chip-wrap';
  chipWrap.hidden = true;

  const chipPanel = document.createElement('div');
  chipPanel.className = 'am-chip-panel';
  chipPanel.hidden = true;

  const chipPauseBtn = document.createElement('button');
  chipPauseBtn.type = 'button';
  chipPauseBtn.className = 'am-chip-action';
  chipPauseBtn.dataset.airMenuInteractive = 'true';
  chipPauseBtn.textContent = 'Pause Cursor';

  const chipAnnotateBtn = document.createElement('button');
  chipAnnotateBtn.type = 'button';
  chipAnnotateBtn.className = 'am-chip-action';
  chipAnnotateBtn.dataset.airMenuInteractive = 'true';
  chipAnnotateBtn.textContent = 'Annotate: OFF';

  const chipHudBtn = document.createElement('button');
  chipHudBtn.type = 'button';
  chipHudBtn.className = 'am-chip-action';
  chipHudBtn.dataset.airMenuInteractive = 'true';
  chipHudBtn.textContent = 'Latency HUD: OFF';

  const chipOffBtn = document.createElement('button');
  chipOffBtn.type = 'button';
  chipOffBtn.className = 'am-chip-action am-chip-action--danger';
  chipOffBtn.dataset.airMenuInteractive = 'true';
  chipOffBtn.textContent = 'Turn Air Mouse OFF';

  chipPanel.append(chipPauseBtn, chipAnnotateBtn, chipHudBtn, chipOffBtn);

  const chipToggleBtn = document.createElement('button');
  chipToggleBtn.type = 'button';
  chipToggleBtn.className = 'am-chip-toggle';
  chipToggleBtn.dataset.airMenuInteractive = 'true';
  chipToggleBtn.dataset.paused = 'false';
  const camDot = document.createElement('span');
  camDot.className = 'am-cam-dot';
  const chipLabel = document.createElement('span');
  chipLabel.textContent = 'Air Mouse · ON ▾';
  chipToggleBtn.append(camDot, chipLabel);

  chipWrap.append(chipPanel, chipToggleBtn);
  shadowRoot.appendChild(chipWrap);

  // --- Live Stage-by-Stage Latency Debug Overlay ---
  const debugChip = document.createElement('div');
  debugChip.className = 'am-debug-chip';
  debugChip.hidden = true;
  const debugLine1 = document.createElement('div');
  debugLine1.textContent = 'Air Mouse latency: waiting for tracker...';
  const debugLine2 = document.createElement('div');
  debugLine2.className = 'am-debug-sub';
  debugLine2.textContent = 'cam -- | det -- | gest -- | sm -- | sw -- | cs -- | paint -- ms';
  debugChip.append(debugLine1, debugLine2);
  shadowRoot.appendChild(debugChip);

  // --- Real-Mouse Pause Indicator Pill (always pointer-events: none) ---
  const pausePill = document.createElement('div');
  pausePill.className = 'am-pause-pill';
  pausePill.hidden = true;
  const pauseDot = document.createElement('span');
  pauseDot.className = 'am-pause-dot';
  const pauseLabel = document.createElement('span');
  pauseLabel.textContent = 'Air Mouse paused';
  pausePill.append(pauseDot, pauseLabel);
  shadowRoot.appendChild(pausePill);

  // --- Annotation Mode Viewport Border + Floating Toolbar ---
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
  undoBtn.dataset.airMenuInteractive = 'true';
  undoBtn.textContent = 'Undo';
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'am-btn';
  clearBtn.dataset.airMenuInteractive = 'true';
  clearBtn.textContent = 'Clear All';
  const exitBtn = document.createElement('button');
  exitBtn.type = 'button';
  exitBtn.className = 'am-btn am-btn--exit';
  exitBtn.dataset.airMenuInteractive = 'true';
  exitBtn.textContent = 'Exit';

  annToolbar.append(pulseDot, statusStrong, toolPill, countSpan, undoBtn, clearBtn, exitBtn);
  shadowRoot.append(annBorder, annToolbar);

  // --- Persistent Content-Script Port to Service Worker ---
  let contentPort = null;
  let portReconnectTimer = null;
  let portReconnectDelayMs = 300;
  let extensionActive = false;

  function postToSW(msg) {
    if (!contentPort) return false;
    try {
      contentPort.postMessage(msg);
      return true;
    } catch {
      contentPort = null;
      return false;
    }
  }

  // --- Stage-by-Stage Latency Metrics (EWMA) ---
  const EMA = 0.2;
  const smoothAvg = (prev, val) => (prev === 0 ? val : prev * (1 - EMA) + val * EMA);

  let emaCamMs = 0;
  let emaDetMs = 0;
  let emaGestMs = 0;
  let emaSmMs = 0;
  let emaSwHopMs = 0;
  let emaCsHopMs = 0;
  let emaCsProcMs = 0;
  let emaPaintMs = 0;
  let emaTotalMs = 0;

  let pendingPaintFrame = null;
  let trackerFps = 0;
  let renderFramesWindow = 0;
  let renderFps = 0;
  let renderWindowStartMs = performance.now();

  let rxMsgWindow = 0;
  let rxMsgsPerSec = 0;
  let rxWindowStartMs = performance.now();
  let lastFrameRxMs = 0;
  let lastGestureLabel = 'NO_HAND';

  // --- Shared Core Modules Mounted Inside Shadow DOM ---
  const cursor = new VirtualCursor(config, null, {
    root: shadowRoot,
    onOpenLink: (url) => {
      if (!postToSW({ type: 'OPEN_LINK_NEW_TAB', url })) {
        chrome.runtime.sendMessage({ type: 'OPEN_LINK_NEW_TAB', url }).catch(() => {});
      }
    },
    onPaint: (rafNow) => {
      renderFramesWindow += 1;
      const elapsed = rafNow - renderWindowStartMs;
      if (elapsed >= 500) {
        renderFps = Math.round((renderFramesWindow * 1000) / elapsed);
        renderFramesWindow = 0;
        renderWindowStartMs = rafNow;
      }

      if (pendingPaintFrame) {
        const paintMs = Math.max(0, rafNow - pendingPaintFrame.rxPerfMs);
        emaPaintMs = smoothAvg(emaPaintMs, paintMs);

        const wallTotal =
          pendingPaintFrame.capEpochMs > 0
            ? Math.max(0, Date.now() - pendingPaintFrame.capEpochMs)
            : 0;
        const stageSum =
          emaCamMs + emaDetMs + emaGestMs + emaSmMs + emaSwHopMs + emaCsHopMs + emaCsProcMs + paintMs;
        const totalSample = wallTotal > 0 && wallTotal < 500 ? wallTotal : stageSum;
        emaTotalMs = smoothAvg(emaTotalMs, totalSample);
        pendingPaintFrame = null;
      }
    },
  });

  function syncToolbarUI() {
    const st = annotator.getState();
    annBorder.hidden = !st.active;
    annToolbar.hidden = !st.active;
    toolName.textContent = st.tool === TOOLS.CIRCLE ? 'Circle' : 'Pen';
    colorDot.style.background = config.annotationColor;
    countSpan.textContent = `${st.count} ${st.count === 1 ? 'item' : 'items'}`;
    chipAnnotateBtn.textContent = st.active ? 'Annotate: ON' : 'Annotate: OFF';
    chipHudBtn.textContent = config.showDiagnostics ? 'Latency HUD: ON' : 'Latency HUD: OFF';
  }

  const annotator = new AnnotationOverlay({
    config,
    root: shadowRoot,
    onModeChange: (active) => {
      postToSW({ type: 'ANNOTATION_MODE', active });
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

  // --- Real-Mouse Input Priority & Manual Pause ---
  // Strictly passive listeners: NEVER call preventDefault/stopPropagation on trusted input.
  // ANY genuine (isTrusted) mouse movement (>2.5px) or click IMMEDIATELY hides the virtual
  // cursor and pauses Air Mouse for 5 s with a visible "paused" indicator.
  let pausedUntilMs = 0;
  let manualPaused = false;
  let pauseReason = '';
  let lastReportedPaused = false;
  let lastRealMoveX = null;
  let lastRealMoveY = null;

  function reportPausedState(paused) {
    if (paused === lastReportedPaused) return;
    lastReportedPaused = paused;
    postToSW({ type: 'CONTENT_PAUSED', paused });
  }

  function triggerRealInputPause(reason, nowMs = performance.now()) {
    const durationMs = Math.max(1000, Number(config.realInputPauseMs) || 5000);
    pausedUntilMs = nowMs + durationMs;
    pauseReason = reason;
    cursor.hide();
    updatePauseUI(nowMs);
  }

  function isInputPaused(nowMs = performance.now()) {
    return manualPaused || nowMs < pausedUntilMs;
  }

  function updatePauseUI(nowMs) {
    const paused = isInputPaused(nowMs);
    reportPausedState(paused);
    chipToggleBtn.dataset.paused = paused ? 'true' : 'false';
    chipPauseBtn.textContent = paused ? 'Resume Cursor' : 'Pause Cursor';

    if (!paused) {
      if (!pausePill.hidden) pausePill.hidden = true;
      chipLabel.textContent = chipPanel.hidden ? 'Air Mouse · ON ▾' : 'Air Mouse · ON ▴';
      return;
    }

    if (manualPaused) {
      pauseLabel.textContent = 'Air Mouse paused (manual)';
      chipLabel.textContent = chipPanel.hidden ? 'Air Mouse · PAUSED ▾' : 'Air Mouse · PAUSED ▴';
    } else {
      const secs = Math.max(1, Math.ceil((pausedUntilMs - nowMs) / 1000));
      pauseLabel.textContent = `Air Mouse paused (${secs}s · ${pauseReason})`;
      chipLabel.textContent = chipPanel.hidden
        ? `Air Mouse · PAUSED ${secs}s ▾`
        : `Air Mouse · PAUSED ${secs}s ▴`;
    }
    pausePill.hidden = false;
  }

  // Wire collapsible in-page control chip buttons
  chipToggleBtn.addEventListener('click', () => {
    chipPanel.hidden = !chipPanel.hidden;
    updatePauseUI(performance.now());
  });

  chipPauseBtn.addEventListener('click', () => {
    const now = performance.now();
    if (isInputPaused(now)) {
      manualPaused = false;
      pausedUntilMs = 0;
    } else {
      manualPaused = true;
      cursor.hide();
    }
    chipPanel.hidden = true;
    updatePauseUI(now);
  });

  chipAnnotateBtn.addEventListener('click', () => {
    annotator.toggle('chip');
    chipPanel.hidden = true;
  });

  chipHudBtn.addEventListener('click', () => {
    config.showDiagnostics = !config.showDiagnostics;
    postToSW({ type: 'SET_DIAGNOSTICS', enabled: config.showDiagnostics });
    syncToolbarUI();
    updateDebugChip(performance.now());
    chipPanel.hidden = true;
  });

  chipOffBtn.addEventListener('click', () => {
    chipPanel.hidden = true;
    if (!postToSW({ type: 'SET_ENABLED', enabled: false })) {
      chrome.runtime.sendMessage({ type: 'SET_ENABLED', enabled: false }).catch(() => {});
    }
  });

  function isEditableTarget(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(el.isContentEditable);
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (!e.isTrusted || isSyntheticEvent(e)) return;

      // Fallback in-page toggle keybind (Alt+Shift+A) in case Chrome/OS didn't bind the manifest command
      if (
        e.altKey &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        (e.code === 'KeyA' || e.key.toLowerCase() === 'a') &&
        !e.repeat &&
        !isEditableTarget(e.target)
      ) {
        e.preventDefault();
        if (!postToSW({ type: 'TOGGLE_ENABLED', reason: 'shortcut' })) {
          chrome.runtime.sendMessage({ type: 'TOGGLE_ENABLED', reason: 'shortcut' }).catch(() => {});
        }
        return;
      }

      if (e.key === 'Escape' && (extensionActive || lastFrameRxMs > 0)) {
        triggerRealInputPause('Esc');
      }
    },
    { capture: true }
  );

  window.addEventListener(
    'mousemove',
    (e) => {
      if (!e.isTrusted || isSyntheticEvent(e)) return;
      const now = performance.now();

      // Ignore sub-2.5px micro jitter from OS/browser layout shifts
      if (
        lastRealMoveX !== null &&
        Math.hypot(e.clientX - lastRealMoveX, e.clientY - lastRealMoveY) < 2.5
      ) {
        return;
      }
      lastRealMoveX = e.clientX;
      lastRealMoveY = e.clientY;

      // Immediate 5s pause whenever Air Mouse is active (or extend existing pause)
      if (extensionActive || (lastFrameRxMs > 0 && now - lastFrameRxMs <= 2500)) {
        triggerRealInputPause('mouse', now);
      }
    },
    { passive: true }
  );

  window.addEventListener(
    'mousedown',
    (e) => {
      if (!e.isTrusted || isSyntheticEvent(e)) return;
      const now = performance.now();
      if (extensionActive || (lastFrameRxMs > 0 && now - lastFrameRxMs <= 2500)) {
        // Don't auto-pause if the user intentionally clicked our Resume button
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        if (path.includes(chipPauseBtn)) return;
        triggerRealInputPause('mouse', now);
      }
    },
    { passive: true }
  );

  function updateDebugChip(nowMs) {
    const show = Boolean(config.showDiagnostics);
    debugChip.hidden = !show;
    if (!show) return;

    const connected = lastFrameRxMs > 0 && nowMs - lastFrameRxMs <= 2000;
    if (!connected && !extensionActive) {
      debugLine1.textContent = 'Air Mouse latency: tracker idle';
      debugLine2.textContent = 'cam -- | det -- | gest -- | sm -- | sw -- | cs -- | paint -- ms';
      return;
    }

    const pauseTag = isInputPaused(nowMs) ? ' [PAUSED]' : '';
    debugLine1.textContent =
      `Air Mouse · ${trackerFps || rxMsgsPerSec} fps (paint ${renderFps}) · E2E ${emaTotalMs.toFixed(1)}ms · ${lastGestureLabel}${pauseTag}`;
    debugLine2.textContent =
      `cam ${emaCamMs.toFixed(1)} | det ${emaDetMs.toFixed(1)} | gest ${emaGestMs.toFixed(1)} | sm ${emaSmMs.toFixed(1)} | sw ${emaSwHopMs.toFixed(1)} | cs ${(emaCsHopMs + emaCsProcMs).toFixed(1)} | paint ${emaPaintMs.toFixed(1)} ms`;
  }

  function handleDeactivate() {
    extensionActive = false;
    chipWrap.hidden = true;
    chipPanel.hidden = true;
    pausePill.hidden = true;
    manualPaused = false;
    pausedUntilMs = 0;
    reportPausedState(false);
    lastFrameRxMs = 0;
    rxMsgsPerSec = 0;
    renderFps = 0;
    trackerFps = 0;
    pendingPaintFrame = null;
    annotator.cancelActiveDrawing();
    cursor.hide();
    updateDebugChip(performance.now());
  }

  function handleCompactFrame(msg) {
    ensureHostAttached();
    const rxPerfMs = performance.now();
    const rxEpochMs = Date.now();
    extensionActive = true;
    rxMsgWindow += 1;
    lastFrameRxMs = rxPerfMs;
    chipWrap.hidden = false;

    if (typeof msg.fps === 'number') trackerFps = msg.fps;
    if (Array.isArray(msg.st) && msg.st.length >= 4) {
      emaCamMs = smoothAvg(emaCamMs, msg.st[0]);
      emaDetMs = smoothAvg(emaDetMs, msg.st[1]);
      emaGestMs = smoothAvg(emaGestMs, msg.st[2]);
      emaSmMs = smoothAvg(emaSmMs, msg.st[3]);
    }
    if (typeof msg.ts === 'number' && typeof msg.sw === 'number') {
      emaSwHopMs = smoothAvg(emaSwHopMs, Math.max(0, msg.sw - msg.ts));
      emaCsHopMs = smoothAvg(emaCsHopMs, Math.max(0, rxEpochMs - msg.sw));
    }

    // Yield cleanly while paused by real mouse, Esc, or manual pause
    if (isInputPaused(rxPerfMs)) {
      updatePauseUI(rxPerfMs);
      if (config.showDiagnostics) updateDebugChip(rxPerfMs);
      return;
    }
    updatePauseUI(rxPerfMs);

    const pointerPresent = msg.g >= 0;
    const pointerGesture = pointerPresent ? idToGesture(msg.g) : GESTURES.IDLE;
    const pointerRawGesture = msg.rg >= 0 ? idToGesture(msg.rg) : pointerGesture;
    const gestureChanged = msg.gc === 1;
    const toolPresent = typeof msg.tg === 'number' && msg.tg >= 0;
    const toolGesture = toolPresent ? idToGesture(msg.tg) : GESTURES.IDLE;

    // Track this frame so onPaint measures exact rAF commit latency
    pendingPaintFrame = {
      rxPerfMs,
      capEpochMs: typeof msg.cap === 'number' ? msg.cap : msg.ts || 0,
    };

    if (!pointerPresent) {
      lastGestureLabel = 'NO_HAND';
      cursor.updateNoHand(rxPerfMs);
    } else {
      lastGestureLabel = pointerGesture;
      const hasNorm = Number.isFinite(msg.x) && Number.isFinite(msg.y);
      const hasRawMapped = Number.isFinite(msg.rx) && Number.isFinite(msg.ry);
      cursor.update({
        preSmoothedNorm: hasNorm ? { x: msg.x, y: msg.y } : null,
        preMappedNorm: hasRawMapped ? { x: msg.rx, y: msg.ry } : null,
        gesture: pointerGesture,
        rawGesture: pointerRawGesture,
        gestureChanged,
        timestampMs: rxPerfMs,
      });
    }

    const annState = annotator.update({
      cursorPos: cursor.getExactScreenCoords(),
      pointerGesture,
      pointerRawGesture,
      pointerPresent,
      toolGesture,
      toolPresent,
      timestampMs: rxPerfMs,
    });

    cursor.setAnnotationState({
      active: annState.active,
      tool: annState.tool,
      isDrawing: annState.isDrawing,
      liveRadiusPx: annState.liveRadiusPx,
      color: config.annotationColor,
      charge: annState.charge,
    });

    const procMs = performance.now() - rxPerfMs;
    emaCsProcMs = smoothAvg(emaCsProcMs, procMs);

    if (config.showDiagnostics) {
      updateDebugChip(rxPerfMs);
    }
  }

  function handlePortMessage(message) {
    if (!message) return;

    // Hot path: compact frame packet
    if (message.t === 'F') {
      handleCompactFrame(message);
      return;
    }

    if (message.type === 'AIR_MOUSE_SETTINGS' && message.settings) {
      Object.assign(config, message.settings);
      if (!config.aimAssistEnabled || !config.aimAssistVisualEnabled) {
        cursor.aimAssist.clearVisualHighlight();
      }
      syncToolbarUI();
      updateDebugChip(performance.now());
      return;
    }

    if (message.type === 'AIR_MOUSE_ACTIVE') {
      extensionActive = Boolean(message.enabled);
      chipWrap.hidden = !extensionActive;
      if (!extensionActive) {
        handleDeactivate();
      } else {
        updatePauseUI(performance.now());
      }
      return;
    }

    if (message.type === 'AIR_MOUSE_DEACTIVATE') {
      handleDeactivate();
      return;
    }

    if (message.type === 'AIR_MOUSE_TOAST' && message.message) {
      ensureHostAttached();
      cursor.showToast(message.message, message.kind || 'info');
      return;
    }

    if (message.type === 'AIR_MOUSE_HANDOFF') {
      ensureHostAttached();
      const nowMs = performance.now();
      extensionActive = true;
      lastFrameRxMs = nowMs;
      chipWrap.hidden = false;
      if (!isInputPaused(nowMs)) {
        cursor.setPositionFromHandoff(message.x, message.y, message.gesture, nowMs);
      }
      updatePauseUI(nowMs);
      if (message.toast) {
        cursor.showToast(message.toast, 'info');
      }
    }
  }

  function connectContentPort() {
    if (contentPort) return;
    try {
      const port = chrome.runtime.connect({ name: 'air-mouse-content' });
      contentPort = port;
      portReconnectDelayMs = 300;

      port.onMessage.addListener(handlePortMessage);
      port.onDisconnect.addListener(() => {
        if (contentPort === port) contentPort = null;
        schedulePortReconnect();
      });
    } catch {
      schedulePortReconnect();
    }
  }

  function schedulePortReconnect() {
    if (portReconnectTimer !== null) return;
    portReconnectTimer = setTimeout(() => {
      portReconnectTimer = null;
      portReconnectDelayMs = Math.min(4000, portReconnectDelayMs * 1.8);
      if (chrome.runtime?.id) {
        connectContentPort();
      }
    }, portReconnectDelayMs);
  }

  // Periodic UI & latency telemetry flush (500ms UI, 1s SW latency report)
  let lastSwLatencyPostMs = 0;
  setInterval(() => {
    const now = performance.now();
    const elapsed = now - rxWindowStartMs;
    if (elapsed >= 950) {
      rxMsgsPerSec = Math.round((rxMsgWindow * 1000) / Math.max(250, elapsed));
      rxMsgWindow = 0;
      rxWindowStartMs = now;
    }
    if (now - renderWindowStartMs > 1200) {
      renderFps = 0;
      renderFramesWindow = 0;
      renderWindowStartMs = now;
    }
    if (extensionActive) {
      updatePauseUI(now);
    }
    updateDebugChip(now);

    if (extensionActive && now - lastSwLatencyPostMs >= 1000) {
      lastSwLatencyPostMs = now;
      postToSW({
        type: 'CONTENT_LATENCY',
        latency: {
          contentHopMs: Number(emaCsHopMs.toFixed(1)),
          contentProcMs: Number((emaCsHopMs + emaCsProcMs).toFixed(1)),
          paintMs: Number(emaPaintMs.toFixed(1)),
          totalMs: Number(emaTotalMs.toFixed(1)),
          renderFps,
        },
      });
    }
  }, 500);

  // Fallback one-shot listener for deactivate / settings if port isn't open yet
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return false;
    handlePortMessage(message);
    sendResponse({ ok: true });
    return false;
  });

  // Connect persistent content port immediately at load
  connectContentPort();
}
