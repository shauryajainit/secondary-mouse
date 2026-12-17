/**
 * annotate.js — Standalone Annotation Mode engine and full-viewport vector canvas overlay.
 *
 * Designed to become a Chrome extension content-script overlay: it only requires
 * cursor coordinates, per-hand gesture state, a shared config object, and a canvas
 * (creating its own full-viewport fixed canvas if none is supplied).
 *
 * Stores all drawings as vector objects (freehand strokes + circles) in document
 * coordinates so window resizes, DPR changes, scrolling, and undo never lose data.
 */

import { GESTURES } from './gestures.js';

export const TOOLS = Object.freeze({
  PEN: 'pen',
  CIRCLE: 'circle',
});

export const ANNOTATION_COLOR_PRESETS = Object.freeze([
  { name: 'Crimson', value: '#ef4444' },
  { name: 'Sky', value: '#38bdf8' },
  { name: 'Amber', value: '#f59e0b' },
  { name: 'Emerald', value: '#22c55e' },
  { name: 'Violet', value: '#a855f7' },
  { name: 'Ink', value: '#0f172a' },
]);

export const DEFAULT_ANNOTATION_CONFIG = Object.freeze({
  pointerHand: 'right', // 'right' | 'left'
  annotationColor: '#ef4444',
  annotationWidth: 4,
  annotateEnterHoldMs: 800, // Hold OK_SIGN on either hand to enter
  annotateExitHoldMs: 1200, // Hold OPEN_PALM on tool hand to exit
  annotateUndoHoldMs: 800, // Hold FIST on tool hand to undo
  drawSmoothing: 0.45, // Extra stroke smoothing (0 = raw, 0.85 = very silky)
  strokeMinPointDistPx: 3.5, // Ignore consecutive freehand points closer than ~3.5px
  strokeMaxJumpPx: 180, // Ignore single-frame tracking/hand-swap spike jumps
});

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

export class AnnotationOverlay {
  /**
   * @param {{
   *   config?: object,
   *   canvas?: HTMLCanvasElement | null,
   *   onModeChange?: (active: boolean) => void,
   *   onToolChange?: (tool: 'pen' | 'circle') => void,
   *   onChange?: (summary: { count: number, canUndo: boolean }) => void,
   *   onEvent?: (ev: { type: string, detail: string }) => void,
   * }} [options]
   */
  constructor({ config = {}, canvas = null, onModeChange, onToolChange, onChange, onEvent } = {}) {
    this.config = config;
    this.onModeChange = onModeChange || (() => {});
    this.onToolChange = onToolChange || (() => {});
    this.onChange = onChange || (() => {});
    this.onEvent = onEvent || (() => {});

    this.active = false;
    this.tool = TOOLS.PEN;

    /** @type {Array<{ type: 'stroke', color: string, width: number, points: Array<{x:number,y:number}> } | { type: 'circle', color: string, width: number, cx: number, cy: number, radius: number }>} */
    this.items = [];
    this.activeDrawing = null; // Currently dragged stroke or circle preview
    this.liveRadiusPx = 0;
    this._smoothPenX = null;
    this._smoothPenY = null;

    // Charge timers + release latches (prevent double-triggering without release)
    this._enterStartMs = null;
    this._enterLatch = false;
    this._exitStartMs = null;
    this._exitLatch = false;
    this._undoStartMs = null;
    this._undoLatch = false;

    this._ownsCanvas = !canvas;
    this.canvas = canvas || this._createCanvas();
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;

    this._onResize = () => {
      this._resizeCanvas();
      this.render();
    };
    this._onScroll = () => {
      if (this.items.length > 0 || this.activeDrawing) {
        this.render();
      }
    };

    if (typeof window !== 'undefined') {
      this._resizeCanvas();
      window.addEventListener('resize', this._onResize, { passive: true });
      window.addEventListener('scroll', this._onScroll, { passive: true });
    }
  }

  _createCanvas() {
    if (typeof document === 'undefined') return null;
    const c = document.createElement('canvas');
    c.className = 'air-mouse-annotation-canvas';
    c.setAttribute('aria-hidden', 'true');
    Object.assign(c.style, {
      position: 'fixed',
      inset: '0',
      width: '100vw',
      height: '100vh',
      pointerEvents: 'none',
      zIndex: '2147483645',
    });
    document.body.appendChild(c);
    return c;
  }

  _resizeCanvas() {
    if (!this.canvas || !this.ctx || typeof window === 'undefined') return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  destroy() {
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this._onResize);
      window.removeEventListener('scroll', this._onScroll);
    }
    if (this._ownsCanvas && this.canvas) {
      this.canvas.remove();
    }
    this.canvas = null;
    this.ctx = null;
  }

  // --- Mode & Vector Operations ---

  enter(source = 'gesture') {
    if (this.active) return;
    this.active = true;
    this.tool = TOOLS.PEN;
    this._enterStartMs = null;
    this._exitStartMs = null;
    this._undoStartMs = null;
    this.onModeChange(true);
    this.onToolChange(this.tool);
    this.onEvent({ type: 'annotate', detail: `entered (${source})` });
  }

  exit(source = 'gesture') {
    if (!this.active) return;
    this._finishActiveDrawing();
    this.active = false;
    this.tool = TOOLS.PEN;
    this.liveRadiusPx = 0;
    this._exitStartMs = null;
    this._undoStartMs = null;
    this.onModeChange(false);
    this.onToolChange(this.tool);
    this.onEvent({ type: 'annotate', detail: `exited (${source})` });
  }

  toggle(source = 'button') {
    if (this.active) {
      this.exit(source);
    } else {
      this.enter(source);
    }
  }

  undo(source = 'gesture') {
    if (this.activeDrawing) {
      this.activeDrawing = null;
      this.liveRadiusPx = 0;
      this.render();
      return false;
    }
    if (this.items.length === 0) return false;
    const removed = this.items.pop();
    this.render();
    this._emitChange();
    this.onEvent({
      type: 'annotate',
      detail: `undo ${removed.type} (${source}, ${this.items.length} left)`,
    });
    return true;
  }

  clear(source = 'button') {
    this.activeDrawing = null;
    this.liveRadiusPx = 0;
    if (this.items.length === 0) {
      this.render();
      return;
    }
    const count = this.items.length;
    this.items = [];
    this.render();
    this._emitChange();
    this.onEvent({ type: 'annotate', detail: `cleared ${count} items (${source})` });
  }

  getState() {
    return {
      active: this.active,
      tool: this.tool,
      isDrawing: Boolean(this.activeDrawing),
      liveRadiusPx: this.liveRadiusPx,
      count: this.items.length,
    };
  }

  _emitChange() {
    this.onChange({ count: this.items.length, canUndo: this.items.length > 0 });
  }

  _setTool(nextTool) {
    if (this.tool === nextTool) return;
    this.tool = nextTool;
    this.onToolChange(nextTool);
    this.onEvent({ type: 'annotate', detail: `tool -> ${nextTool}` });
  }

  /**
   * Main per-frame update.
   *
   * @param {{
   *   cursorPos: { x: number, y: number },
   *   pointerGesture: string,
   *   pointerPresent: boolean,
   *   toolGesture: string,
   *   toolPresent: boolean,
   *   timestampMs: number,
   * }} frame
   * @returns {{
   *   active: boolean,
   *   tool: 'pen' | 'circle',
   *   isDrawing: boolean,
   *   liveRadiusPx: number,
   *   charge: { active: boolean, progress: number, label: string, color: string },
   * }}
   */
  update({
    cursorPos,
    pointerGesture,
    pointerRawGesture = null,
    pointerPresent,
    toolGesture,
    toolPresent,
    timestampMs,
  }) {
    const enterHoldMs = Math.max(
      150,
      this.config.annotateEnterHoldMs ?? DEFAULT_ANNOTATION_CONFIG.annotateEnterHoldMs
    );
    const exitHoldMs = Math.max(
      200,
      this.config.annotateExitHoldMs ?? DEFAULT_ANNOTATION_CONFIG.annotateExitHoldMs
    );
    const undoHoldMs = Math.max(
      150,
      this.config.annotateUndoHoldMs ?? DEFAULT_ANNOTATION_CONFIG.annotateUndoHoldMs
    );

    let charge = { active: false, progress: 0, label: '', color: '#22d3ee' };

    const eitherOkSign =
      (pointerPresent && pointerGesture === GESTURES.OK_SIGN) ||
      (toolPresent && toolGesture === GESTURES.OK_SIGN);

    // Release enter latch once neither hand holds OK_SIGN
    if (this._enterLatch && !eitherOkSign) {
      this._enterLatch = false;
    }

    // Release exit latch once tool hand drops OPEN_PALM
    if (this._exitLatch && (!toolPresent || toolGesture !== GESTURES.OPEN_PALM)) {
      this._exitLatch = false;
    }

    // Release undo latch once tool hand drops FIST
    if (this._undoLatch && (!toolPresent || toolGesture !== GESTURES.FIST)) {
      this._undoLatch = false;
    }

    // --- 1. Inactive: watch for OK_SIGN held on EITHER hand to ENTER ---
    if (!this.active) {
      if (eitherOkSign && !this._enterLatch) {
        if (this._enterStartMs === null) this._enterStartMs = timestampMs;
        const progress = clamp((timestampMs - this._enterStartMs) / enterHoldMs, 0, 1);
        charge = { active: true, progress, label: 'Annotate', color: '#22d3ee' };
        if (progress >= 1) {
          this._enterLatch = true;
          this.enter('OK_SIGN');
          charge = { active: false, progress: 0, label: '', color: '#22d3ee' };
        }
      } else {
        this._enterStartMs = null;
      }

      return {
        active: this.active,
        tool: this.tool,
        isDrawing: false,
        liveRadiusPx: 0,
        charge,
      };
    }

    // --- 2. Active: tool-hand EXIT (OPEN_PALM ~1.2s) & UNDO (FIST ~0.8s) ---
    if (toolPresent && toolGesture === GESTURES.OPEN_PALM && !this._exitLatch) {
      this._undoStartMs = null;
      if (this._exitStartMs === null) this._exitStartMs = timestampMs;
      const progress = clamp((timestampMs - this._exitStartMs) / exitHoldMs, 0, 1);
      charge = { active: true, progress, label: 'Exit', color: '#f87171' };
      if (progress >= 1) {
        this._exitLatch = true;
        this.exit('OPEN_PALM');
        return {
          active: false,
          tool: this.tool,
          isDrawing: false,
          liveRadiusPx: 0,
          charge: { active: false, progress: 0, label: '', color: '#f87171' },
        };
      }
    } else {
      this._exitStartMs = null;

      if (
        toolPresent &&
        toolGesture === GESTURES.FIST &&
        !this._undoLatch &&
        !this.activeDrawing
      ) {
        if (this._undoStartMs === null) this._undoStartMs = timestampMs;
        const progress = clamp((timestampMs - this._undoStartMs) / undoHoldMs, 0, 1);
        charge = { active: true, progress, label: 'Undo', color: '#f59e0b' };
        if (progress >= 1) {
          this._undoLatch = true;
          this._undoStartMs = null;
          this.undo('FIST');
          charge = { active: false, progress: 0, label: '', color: '#f59e0b' };
        }
      } else {
        this._undoStartMs = null;
      }
    }

    // --- 3. Tool selection (never switch mid-stroke or mid-circle drag!) ---
    if (!this.activeDrawing) {
      const wantCircle =
        toolPresent && toolGesture === GESTURES.OK_SIGN && !this._enterLatch;
      this._setTool(wantCircle ? TOOLS.CIRCLE : TOOLS.PEN);
    }

    // --- 4. Drawing with pointer hand HOLD ---
    const docX = cursorPos.x + (typeof window !== 'undefined' ? window.scrollX || 0 : 0);
    const docY = cursorPos.y + (typeof window !== 'undefined' ? window.scrollY || 0 : 0);

    if (pointerPresent && pointerGesture === GESTURES.HOLD) {
      if (!this.activeDrawing) {
        this._beginDrawing(docX, docY);
      } else if (!pointerRawGesture || pointerRawGesture === GESTURES.HOLD) {
        // Only extend while raw gesture is still HOLD (prevents end-of-stroke release hooks)
        this._extendDrawing(docX, docY);
      }
    } else if (this.activeDrawing) {
      this._finishActiveDrawing();
    }

    return {
      active: this.active,
      tool: this.tool,
      isDrawing: Boolean(this.activeDrawing),
      liveRadiusPx: this.liveRadiusPx,
      charge,
    };
  }

  _beginDrawing(docX, docY) {
    const color = this.config.annotationColor || DEFAULT_ANNOTATION_CONFIG.annotationColor;
    const width = Math.max(1, Number(this.config.annotationWidth) || DEFAULT_ANNOTATION_CONFIG.annotationWidth);

    if (this.tool === TOOLS.CIRCLE) {
      this.activeDrawing = {
        type: 'circle',
        color,
        width,
        cx: docX,
        cy: docY,
        edgeX: docX,
        edgeY: docY,
        radius: 0,
      };
      this.liveRadiusPx = 0;
    } else {
      this.activeDrawing = {
        type: 'stroke',
        color,
        width,
        points: [{ x: docX, y: docY }],
      };
      this.liveRadiusPx = 0;
    }
    this._smoothPenX = docX;
    this._smoothPenY = docY;

    this.render();
  }

  _extendDrawing(docX, docY) {
    if (!this.activeDrawing) return;

    const smoothing = clamp(
      this.config.drawSmoothing ?? DEFAULT_ANNOTATION_CONFIG.drawSmoothing,
      0,
      0.85
    );
    const alpha = 1 - smoothing;
    const maxJump = Math.max(
      40,
      this.config.strokeMaxJumpPx ?? DEFAULT_ANNOTATION_CONFIG.strokeMaxJumpPx
    );

    if (this._smoothPenX === null || this._smoothPenY === null) {
      this._smoothPenX = docX;
      this._smoothPenY = docY;
    }

    // Reject single-frame tracking glitches / accidental hand-swap spikes
    const rawStep = Math.hypot(docX - this._smoothPenX, docY - this._smoothPenY);
    if (rawStep > maxJump) return;

    // Exponential moving average for silky, tremor-free ink & circle radius
    this._smoothPenX += (docX - this._smoothPenX) * alpha;
    this._smoothPenY += (docY - this._smoothPenY) * alpha;
    const sx = this._smoothPenX;
    const sy = this._smoothPenY;

    if (this.activeDrawing.type === 'circle') {
      const r = Math.hypot(sx - this.activeDrawing.cx, sy - this.activeDrawing.cy);
      this.activeDrawing.radius = r;
      this.activeDrawing.edgeX = sx;
      this.activeDrawing.edgeY = sy;
      this.liveRadiusPx = Math.round(r);
      this.render();
      return;
    }

    // Freehand stroke: ignore points closer than ~3.5 px to prevent tremor knots
    const minDist = Math.max(
      1,
      this.config.strokeMinPointDistPx ?? DEFAULT_ANNOTATION_CONFIG.strokeMinPointDistPx
    );
    const pts = this.activeDrawing.points;
    const last = pts[pts.length - 1];
    if (Math.hypot(sx - last.x, sy - last.y) >= minDist) {
      pts.push({ x: sx, y: sy });
      this.render();
    }
  }

  _finishActiveDrawing() {
    if (!this.activeDrawing) return;
    const finished = this.activeDrawing;
    this.activeDrawing = null;
    this.liveRadiusPx = 0;
    this._smoothPenX = null;
    this._smoothPenY = null;

    if (finished.type === 'circle') {
      if (finished.radius >= 3) {
        this.items.push(finished);
        this._emitChange();
        this.onEvent({
          type: 'annotate',
          detail: `circle committed (r=${Math.round(finished.radius)}px)`,
        });
      }
    } else if (finished.type === 'stroke') {
      if (finished.points.length >= 1) {
        this.items.push(finished);
        this._emitChange();
        this.onEvent({
          type: 'annotate',
          detail: `stroke committed (${finished.points.length} pts)`,
        });
      }
    }

    this.render();
  }

  // --- Vector Rendering ---

  render() {
    if (!this.ctx || !this.canvas) return;
    const ctx = this.ctx;
    const vw = typeof window !== 'undefined' ? window.innerWidth : this.canvas.width;
    const vh = typeof window !== 'undefined' ? window.innerHeight : this.canvas.height;
    const scrollX = typeof window !== 'undefined' ? window.scrollX || 0 : 0;
    const scrollY = typeof window !== 'undefined' ? window.scrollY || 0 : 0;

    ctx.clearRect(0, 0, vw, vh);
    if (this.items.length === 0 && !this.activeDrawing) return;

    ctx.save();
    ctx.translate(-scrollX, -scrollY);

    for (const item of this.items) {
      this._drawItem(ctx, item, false);
    }
    if (this.activeDrawing) {
      this._drawItem(ctx, this.activeDrawing, true);
    }

    ctx.restore();
  }

  _drawItem(ctx, item, isPreview) {
    ctx.save();
    ctx.strokeStyle = item.color;
    ctx.fillStyle = item.color;
    ctx.lineWidth = item.width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (item.type === 'stroke') {
      const pts = item.points;
      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(pts[0].x, pts[0].y, Math.max(1.5, item.width / 2), 0, Math.PI * 2);
        ctx.fill();
      } else if (pts.length === 2) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[1].x, pts[1].y);
        ctx.stroke();
      } else {
        // Quadratic midpoint smoothing across consecutive points
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length - 1; i++) {
          const midX = (pts[i].x + pts[i + 1].x) / 2;
          const midY = (pts[i].y + pts[i + 1].y) / 2;
          ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
      }
    } else if (item.type === 'circle') {
      if (item.radius > 0.5) {
        ctx.beginPath();
        ctx.arc(item.cx, item.cy, item.radius, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (isPreview) {
        // Subtle center dot & dashed radius guide while dragging outward
        ctx.beginPath();
        ctx.arc(item.cx, item.cy, Math.max(3, item.width * 0.75), 0, Math.PI * 2);
        ctx.fill();

        if (item.radius > 6) {
          ctx.setLineDash([5, 5]);
          ctx.lineWidth = 1.5;
          ctx.globalAlpha = 0.65;
          ctx.beginPath();
          ctx.moveTo(item.cx, item.cy);
          ctx.lineTo(item.edgeX ?? item.cx + item.radius, item.edgeY ?? item.cy);
          ctx.stroke();
        }
      }
    }

    ctx.restore();
  }
}
