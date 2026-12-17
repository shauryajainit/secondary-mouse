/**
 * cursor.js — Virtual cursor controller, One Euro Filter smoothing, Aim Assist
 * integration, active-region mapping, click/hold freeze semantics, continuous
 * thumb-gesture scrolling, and synthetic DOM event dispatching.
 *
 * Self-contained module designed to drop straight into a Chrome extension content
 * script: it injects its own cursor overlay element & scoped CSS, receives pointer
 * coordinates + gesture states, and dispatches standard DOM pointer/mouse events
 * on whichever page it runs on.
 */

import { GESTURES, isScrollGesture } from './gestures.js';
import { AimAssist, DEFAULT_AIM_ASSIST_CONFIG } from './aimAssist.js';

export const DEFAULT_CURSOR_CONFIG = Object.freeze({
  // Margin cropped from each edge of the camera frame (0.15 => central 70% active region)
  activeRegionMargin: 0.15,
  // One Euro Filter parameters (operating on normalized [0..1] viewport coordinates)
  smoothMinCutoff: 1.2, // Lower = steadier when still
  smoothBeta: 8.0, // Higher = less lag during fast movements
  smoothDCutoff: 1.0, // Derivative low-pass cutoff
  // Minimum milliseconds between consecutive CLICK triggers
  clickCooldownMs: 400,
  // Milliseconds without a detected hand before dimming/hiding the virtual cursor
  noHandHideDelayMs: 350,
  // Continuous THUMB_UP / THUMB_DOWN scroll parameters
  scrollBaseSpeed: 180, // px/sec when scroll begins
  scrollMaxSpeed: 1100, // px/sec at full ramp
  scrollRampDurationMs: 1500, // ms to smoothly ramp from base speed to max speed
});

/**
 * 1€ (One Euro) Filter — speed-adaptive low-pass filter (Casiez et al., CHI 2012).
 * Smooth and jitter-free when the hand is still; responsive with low latency when fast.
 */
export class OneEuroFilter {
  constructor() {
    this.prevTime = null;
    this.prevRaw = null;
    this.prevFiltered = null;
    this.prevDeriv = 0;
  }

  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * Math.max(cutoff, 0.001));
    return 1 / (1 + tau / dt);
  }

  reset(initialValue = null, timestampMs = null) {
    this.prevRaw = initialValue;
    this.prevFiltered = initialValue;
    this.prevDeriv = 0;
    this.prevTime = timestampMs;
  }

  filter(value, timestampMs, minCutoff = 1.2, beta = 8.0, dCutoff = 1.0) {
    if (this.prevTime === null || this.prevFiltered === null) {
      this.reset(value, timestampMs);
      return value;
    }

    const dt = Math.min(0.5, Math.max(1 / 240, (timestampMs - this.prevTime) / 1000));
    this.prevTime = timestampMs;

    const rawDeriv = (value - this.prevRaw) / dt;
    this.prevRaw = value;

    const aDeriv = OneEuroFilter.alpha(dCutoff, dt);
    const filteredDeriv = aDeriv * rawDeriv + (1 - aDeriv) * this.prevDeriv;
    this.prevDeriv = filteredDeriv;

    const adaptiveCutoff = Math.max(0.05, minCutoff + beta * Math.abs(filteredDeriv));
    const aVal = OneEuroFilter.alpha(adaptiveCutoff, dt);
    const filtered = aVal * value + (1 - aVal) * this.prevFiltered;
    this.prevFiltered = filtered;

    return filtered;
  }
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

const CURSOR_STYLE_ID = 'air-mouse-cursor-styles';

function ensureCursorStyles() {
  if (document.getElementById(CURSOR_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = CURSOR_STYLE_ID;
  style.textContent = `
    .air-mouse-cursor {
      position: fixed;
      top: 0;
      left: 0;
      width: 24px;
      height: 24px;
      margin-left: -12px;
      margin-top: -12px;
      pointer-events: none;
      z-index: 2147483647;
      transform: translate3d(-100px, -100px, 0);
      opacity: 0;
      transition: opacity 180ms ease;
      will-change: transform, opacity;
    }
    .air-mouse-cursor[data-visible="true"] {
      opacity: 1;
    }
    .air-mouse-cursor[data-dimmed="true"] {
      opacity: 0.25;
    }
    .air-mouse-cursor__dot {
      position: absolute;
      inset: 5px;
      border-radius: 50%;
      background: #38bdf8;
      border: 2px solid #ffffff;
      box-shadow: 0 0 0 2px rgba(15, 23, 42, 0.45), 0 0 14px rgba(56, 189, 248, 0.75);
      transition: transform 110ms ease, background-color 110ms ease, box-shadow 110ms ease;
    }
    .air-mouse-cursor__ring {
      position: absolute;
      inset: 0;
      border-radius: 50%;
      border: 2px solid rgba(56, 189, 248, 0.65);
      transform: scale(0.9);
      transition: transform 120ms ease, border-color 120ms ease, background-color 120ms ease;
    }
    .air-mouse-cursor__assist-ring {
      position: absolute;
      inset: -7px;
      border-radius: 50%;
      border: 1.5px dashed rgba(34, 211, 238, 0.85);
      box-shadow: 0 0 12px rgba(34, 211, 238, 0.4);
      opacity: 0;
      transform: scale(0.75);
      transition: opacity 120ms ease, transform 140ms ease;
    }
    .air-mouse-cursor[data-assist="true"] .air-mouse-cursor__assist-ring {
      opacity: 1;
      transform: scale(1);
    }
    .air-mouse-cursor__scroll-badge {
      position: absolute;
      left: 22px;
      top: -6px;
      width: 24px;
      height: 24px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      border: 1.5px solid #a78bfa;
      color: #c4b5fd;
      font-size: 12px;
      font-weight: 800;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 4px 14px rgba(139, 92, 246, 0.45);
      opacity: 0;
      transform: scale(0.7);
      transition: opacity 120ms ease, transform 120ms ease;
    }
    .air-mouse-cursor[data-state="THUMB_UP"] .air-mouse-cursor__scroll-badge,
    .air-mouse-cursor[data-state="THUMB_DOWN"] .air-mouse-cursor__scroll-badge {
      opacity: 1;
      transform: scale(1);
    }
    .air-mouse-cursor[data-state="THUMB_UP"] .air-mouse-cursor__scroll-badge {
      border-color: #34d399;
      color: #6ee7b7;
      animation: air-mouse-bob-up 650ms ease-in-out infinite alternate;
    }
    .air-mouse-cursor[data-state="THUMB_DOWN"] .air-mouse-cursor__scroll-badge {
      border-color: #a78bfa;
      color: #ddd6fe;
      animation: air-mouse-bob-down 650ms ease-in-out infinite alternate;
    }
    @keyframes air-mouse-bob-up {
      from { transform: translateY(2px) scale(1); }
      to { transform: translateY(-3px) scale(1.06); }
    }
    @keyframes air-mouse-bob-down {
      from { transform: translateY(-2px) scale(1); }
      to { transform: translateY(3px) scale(1.06); }
    }
    .air-mouse-cursor__ripple {
      position: absolute;
      inset: -4px;
      border-radius: 50%;
      border: 2.5px solid #22d3ee;
      opacity: 0;
      pointer-events: none;
    }
    .air-mouse-cursor__ripple.is-rippling {
      animation: air-mouse-ripple 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    @keyframes air-mouse-ripple {
      0% {
        transform: scale(0.55);
        opacity: 0.95;
      }
      100% {
        transform: scale(2.4);
        opacity: 0;
      }
    }

    /* State: POINT — crisp dot */
    .air-mouse-cursor[data-state="POINT"] .air-mouse-cursor__dot {
      background: #38bdf8;
      transform: scale(1);
    }

    /* State: CLICK — bright cyan flash + ripple */
    .air-mouse-cursor[data-state="CLICK"] .air-mouse-cursor__dot {
      background: #22d3ee;
      transform: scale(0.78);
      box-shadow: 0 0 0 3px rgba(34, 211, 238, 0.45), 0 0 18px rgba(34, 211, 238, 0.95);
    }
    .air-mouse-cursor[data-state="CLICK"] .air-mouse-cursor__ring {
      border-color: #22d3ee;
      transform: scale(1.15);
    }

    /* State: HOLD — filled / pressed amber-orange grab state */
    .air-mouse-cursor[data-state="HOLD"] .air-mouse-cursor__dot {
      background: #f59e0b;
      transform: scale(1.25);
      box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.35), 0 0 18px rgba(245, 158, 11, 0.85);
    }
    .air-mouse-cursor[data-state="HOLD"] .air-mouse-cursor__ring {
      border-color: #f59e0b;
      background: rgba(245, 158, 11, 0.28);
      transform: scale(1.28);
    }

    /* State: THUMB_UP / THUMB_DOWN — frozen scroll state */
    .air-mouse-cursor[data-state="THUMB_UP"] .air-mouse-cursor__dot {
      background: #34d399;
      transform: scale(0.92);
      box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.3), 0 0 14px rgba(52, 211, 153, 0.8);
    }
    .air-mouse-cursor[data-state="THUMB_UP"] .air-mouse-cursor__ring {
      border-color: rgba(52, 211, 153, 0.75);
      transform: scale(1.08);
    }
    .air-mouse-cursor[data-state="THUMB_DOWN"] .air-mouse-cursor__dot {
      background: #a78bfa;
      transform: scale(0.92);
      box-shadow: 0 0 0 3px rgba(167, 139, 250, 0.3), 0 0 14px rgba(167, 139, 250, 0.8);
    }
    .air-mouse-cursor[data-state="THUMB_DOWN"] .air-mouse-cursor__ring {
      border-color: rgba(167, 139, 250, 0.75);
      transform: scale(1.08);
    }

    /* State: IDLE / OPEN_PALM / FIST / OK_SIGN — muted parked indicator */
    .air-mouse-cursor[data-state="IDLE"] .air-mouse-cursor__dot,
    .air-mouse-cursor[data-state="OPEN_PALM"] .air-mouse-cursor__dot,
    .air-mouse-cursor[data-state="FIST"] .air-mouse-cursor__dot,
    .air-mouse-cursor[data-state="OK_SIGN"] .air-mouse-cursor__dot {
      background: #94a3b8;
      transform: scale(0.75);
      box-shadow: 0 0 0 2px rgba(15, 23, 42, 0.4);
    }
    .air-mouse-cursor[data-state="IDLE"] .air-mouse-cursor__ring,
    .air-mouse-cursor[data-state="OPEN_PALM"] .air-mouse-cursor__ring,
    .air-mouse-cursor[data-state="FIST"] .air-mouse-cursor__ring,
    .air-mouse-cursor[data-state="OK_SIGN"] .air-mouse-cursor__ring {
      border-color: rgba(148, 163, 184, 0.55);
      transform: scale(0.95);
    }

    /* Annotation Mode Tool Cursor Shapes */
    .air-mouse-cursor[data-annotate="true"][data-tool="pen"] .air-mouse-cursor__dot {
      background: var(--air-pen-color, #ef4444);
      transform: scale(0.9);
      box-shadow: 0 0 0 2px rgba(15, 23, 42, 0.6), 0 0 12px var(--air-pen-color, #ef4444);
    }
    .air-mouse-cursor[data-annotate="true"][data-tool="pen"] .air-mouse-cursor__ring {
      border-color: var(--air-pen-color, #ef4444);
      border-width: 1.5px;
      transform: scale(0.85);
    }
    .air-mouse-cursor[data-annotate="true"][data-tool="pen"][data-drawing="true"] .air-mouse-cursor__dot {
      transform: scale(1.18);
    }
    .air-mouse-cursor[data-annotate="true"][data-tool="pen"][data-drawing="true"] .air-mouse-cursor__ring {
      transform: scale(1.15);
      background: rgba(255, 255, 255, 0.12);
    }

    .air-mouse-cursor[data-annotate="true"][data-tool="circle"] .air-mouse-cursor__dot {
      inset: 9px;
      border-width: 0;
      background: var(--air-pen-color, #ef4444);
      transform: scale(1);
      box-shadow: 0 0 6px var(--air-pen-color, #ef4444);
    }
    .air-mouse-cursor[data-annotate="true"][data-tool="circle"] .air-mouse-cursor__ring {
      inset: -3px;
      border-width: 2.5px;
      border-color: var(--air-pen-color, #ef4444);
      background: transparent;
      transform: scale(1.12);
      box-shadow: 0 0 10px rgba(15, 23, 42, 0.45);
    }

    /* Live Circle Radius Label */
    .air-mouse-cursor__radius-label {
      position: absolute;
      left: 20px;
      top: 18px;
      padding: 2px 7px;
      border-radius: 6px;
      background: rgba(15, 23, 42, 0.92);
      border: 1px solid var(--air-pen-color, #ef4444);
      color: #f8fafc;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      font-weight: 700;
      white-space: nowrap;
      opacity: 0;
      pointer-events: none;
      transition: opacity 90ms ease;
    }
    .air-mouse-cursor__radius-label[data-visible="true"] {
      opacity: 1;
    }

    /* Circular Charge Progress Ring */
    .air-mouse-cursor__charge {
      position: absolute;
      left: -12px;
      top: -12px;
      width: 48px;
      height: 48px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 100ms ease;
    }
    .air-mouse-cursor__charge[data-active="true"] {
      opacity: 1;
    }
    .air-mouse-cursor__charge svg {
      width: 48px;
      height: 48px;
      transform: rotate(-90deg);
    }
    .air-mouse-cursor__charge-bg {
      fill: none;
      stroke: rgba(15, 23, 42, 0.55);
      stroke-width: 4;
    }
    .air-mouse-cursor__charge-fg {
      fill: none;
      stroke: #22d3ee;
      stroke-width: 4;
      stroke-linecap: round;
    }
    .air-mouse-cursor__charge-label {
      position: absolute;
      left: 50%;
      top: 48px;
      transform: translateX(-50%);
      padding: 2px 7px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      border: 1px solid rgba(148, 163, 184, 0.45);
      color: #f8fafc;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.03em;
      white-space: nowrap;
    }
  `;
  document.head.appendChild(style);
}

/**
 * Walk ancestors of an element (from element up to document.documentElement).
 */
function getAncestorChain(el) {
  const chain = [];
  let cur = el;
  while (cur && cur.nodeType === Node.ELEMENT_NODE) {
    chain.push(cur);
    cur = cur.parentElement;
  }
  return chain;
}

/**
 * Find the nearest scrollable ancestor starting from `startEl` that can scroll
 * in `direction` ('up' | 'down'). Falls back to `window` when none is found.
 */
function findScrollableContainer(startEl, direction) {
  let el = startEl;
  while (el && el.nodeType === Node.ELEMENT_NODE) {
    if (el === document.body || el === document.documentElement) {
      break;
    }
    const style = window.getComputedStyle(el);
    const overflowY = style.overflowY;
    const isScrollableStyle =
      overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';

    if (isScrollableStyle && el.scrollHeight > el.clientHeight + 1) {
      const canScrollUp = el.scrollTop > 0;
      const canScrollDown = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      if ((direction === 'up' && canScrollUp) || (direction === 'down' && canScrollDown)) {
        return el;
      }
    }
    el = el.parentElement;
  }
  return window;
}

export class VirtualCursor {
  /**
   * @param {object} config Shared live-tunable config object
   * @param {(event: { type: string, x: number, y: number, target?: string, detail?: string }) => void} [onEvent]
   */
  constructor(config = {}, onEvent = null) {
    this.config = config;
    this.onEvent = onEvent;

    this.filterX = new OneEuroFilter();
    this.filterY = new OneEuroFilter();
    this.aimAssist = new AimAssist(config);

    // Displayed (assisted) normalized [0..1] viewport coordinates
    this.normX = 0.5;
    this.normY = 0.5;
    // Raw hand-driven (smoothed, unassisted) normalized coordinates — always source of truth
    this.rawNormX = 0.5;
    this.rawNormY = 0.5;
    this.prevRawPx = null;
    this.prevRawPy = null;
    this.prevRawTimeMs = null;

    // Last stable POINT position (normalized, assisted) — used to freeze CLICK / HOLD / SCROLL
    this.lastPointNorm = { x: 0.5, y: 0.5 };
    // Locked aim-assist target during last POINT frame (for accurate click/hold dispatch)
    this.lastLockedTarget = null;
    this.assistActive = false;

    // Drag offset captured at HOLD entry so cursor resumes smoothly with zero jump
    this.holdOffset = { dx: 0, dy: 0 };

    // Interaction state
    this.state = GESTURES.IDLE;
    this.isHolding = false;
    this.isAnnotatingHold = false;
    this.lastClickTime = -Infinity;
    this.lastMoveLogTime = -Infinity;
    this.lastHandSeenTime = 0;
    this.handPresent = false;
    this.hoveredElement = null;
    this.pressedElement = null;

    // Annotation mode visual & behavior flags (driven by annotate.js)
    this.annotationActive = false;
    this.annotationTool = 'pen';
    this.annotationDrawing = false;
    this.liveRadiusPx = 0;
    this.annotationColor = '#ef4444';
    this.chargeState = { active: false, progress: 0, label: '', color: '#22d3ee' };

    // Continuous scroll state (rAF + delta-time)
    this.scrollDirection = null; // 'up' | 'down' | null
    this.scrollRafId = null;
    this.scrollStartTime = 0;
    this.scrollLastTick = 0;
    this.scrollRemainder = 0;
    this.scrollTotalPx = 0;
    this.scrollLastLogTime = -Infinity;
    this.scrollTargetLabel = 'window';

    this.el = null;
    this.rippleEl = null;
    this.scrollBadgeEl = null;
    this.radiusLabelEl = null;
    this.chargeEl = null;
    this.chargeFgEl = null;
    this.chargeLabelEl = null;
    this._mount();
  }

  _mount() {
    ensureCursorStyles();
    const el = document.createElement('div');
    el.className = 'air-mouse-cursor';
    el.setAttribute('aria-hidden', 'true');
    el.dataset.state = GESTURES.IDLE;
    el.dataset.visible = 'false';
    el.dataset.dimmed = 'false';
    el.dataset.assist = 'false';
    el.dataset.annotate = 'false';
    el.dataset.tool = 'pen';
    el.dataset.drawing = 'false';

    const assistRing = document.createElement('div');
    assistRing.className = 'air-mouse-cursor__assist-ring';
    const ring = document.createElement('div');
    ring.className = 'air-mouse-cursor__ring';
    const dot = document.createElement('div');
    dot.className = 'air-mouse-cursor__dot';
    const ripple = document.createElement('div');
    ripple.className = 'air-mouse-cursor__ripple';
    const scrollBadge = document.createElement('div');
    scrollBadge.className = 'air-mouse-cursor__scroll-badge';
    scrollBadge.textContent = '';

    const radiusLabel = document.createElement('div');
    radiusLabel.className = 'air-mouse-cursor__radius-label';
    radiusLabel.dataset.visible = 'false';

    // Circular charge progress ring
    const charge = document.createElement('div');
    charge.className = 'air-mouse-cursor__charge';
    charge.dataset.active = 'false';

    const svgNS = 'http://www.w3.org/2000/svg';
    const createSvg = (tag) =>
      typeof document.createElementNS === 'function'
        ? document.createElementNS(svgNS, tag)
        : document.createElement(tag);

    const svg = createSvg('svg');
    svg.setAttribute('viewBox', '0 0 48 48');
    const bgCircle = createSvg('circle');
    bgCircle.setAttribute('class', 'air-mouse-cursor__charge-bg');
    bgCircle.setAttribute('cx', '24');
    bgCircle.setAttribute('cy', '24');
    bgCircle.setAttribute('r', '20');
    const fgCircle = createSvg('circle');
    fgCircle.setAttribute('class', 'air-mouse-cursor__charge-fg');
    fgCircle.setAttribute('cx', '24');
    fgCircle.setAttribute('cy', '24');
    fgCircle.setAttribute('r', '20');
    const circumference = 2 * Math.PI * 20;
    fgCircle.setAttribute('stroke-dasharray', circumference.toFixed(2));
    fgCircle.setAttribute('stroke-dashoffset', circumference.toFixed(2));
    svg.appendChild(bgCircle);
    svg.appendChild(fgCircle);

    const chargeLabel = document.createElement('div');
    chargeLabel.className = 'air-mouse-cursor__charge-label';
    charge.append(svg, chargeLabel);

    el.append(charge, assistRing, ring, dot, ripple, scrollBadge, radiusLabel);
    document.body.appendChild(el);
    this.el = el;
    this.rippleEl = ripple;
    this.scrollBadgeEl = scrollBadge;
    this.radiusLabelEl = radiusLabel;
    this.chargeEl = charge;
    this.chargeFgEl = fgCircle;
    this.chargeLabelEl = chargeLabel;
    this._chargeCircumference = circumference;
  }

  /**
   * Sync annotation mode state & charge ring visuals from annotate.js.
   * When annotation mode is active, aim assist is disabled and page click/hold
   * dispatches are suspended; aim assist automatically resumes on exit.
   */
  setAnnotationState({
    active = false,
    tool = 'pen',
    isDrawing = false,
    liveRadiusPx = 0,
    color = null,
    charge = null,
  } = {}) {
    if (active && !this.annotationActive) {
      this._endHoldIfActive();
      this.assistActive = false;
      this.lastLockedTarget = null;
      this.aimAssist.setSuspended(true);
    } else if (!active && this.annotationActive) {
      this.isAnnotatingHold = false;
      this.aimAssist.setSuspended(false);
    }

    this.annotationActive = Boolean(active);
    this.aimAssist.setSuspended(this.annotationActive);
    this.annotationTool = tool;
    this.annotationDrawing = Boolean(isDrawing);
    this.liveRadiusPx = liveRadiusPx || 0;
    if (color) this.annotationColor = color;
    if (charge) this.chargeState = charge;

    this._renderAnnotationVisuals();
  }

  _renderAnnotationVisuals() {
    if (!this.el) return;
    this.el.dataset.annotate = this.annotationActive ? 'true' : 'false';
    this.el.dataset.tool = this.annotationTool;
    this.el.dataset.drawing = this.annotationDrawing ? 'true' : 'false';
    if (this.el.style?.setProperty) {
      this.el.style.setProperty('--air-pen-color', this.annotationColor);
    }

    if (this.radiusLabelEl) {
      const showRadius =
        this.annotationActive && this.annotationTool === 'circle' && this.annotationDrawing;
      this.radiusLabelEl.dataset.visible = showRadius ? 'true' : 'false';
      if (showRadius) {
        this.radiusLabelEl.textContent = `r: ${Math.round(this.liveRadiusPx)} px`;
      }
    }

    if (this.chargeEl && this.chargeFgEl && this.chargeLabelEl) {
      const ch = this.chargeState;
      const showCharge = Boolean(ch && ch.active && ch.progress > 0);
      this.chargeEl.dataset.active = showCharge ? 'true' : 'false';
      if (showCharge) {
        const offset = this._chargeCircumference * (1 - clamp(ch.progress, 0, 1));
        this.chargeFgEl.setAttribute('stroke-dashoffset', offset.toFixed(2));
        this.chargeFgEl.style.stroke = ch.color || '#22d3ee';
        this.chargeLabelEl.textContent = ch.label || '';
      }
    }
  }

  destroy() {
    this._stopScroll();
    this._endHoldIfActive();
    this._clearHover();
    this.aimAssist.destroy();
    if (this.el) {
      this.el.remove();
      this.el = null;
    }
  }

  /**
   * Map a raw camera-space landmark (0..1) into mirrored, active-region-stretched
   * normalized viewport coordinates (0..1).
   */
  mapCameraToViewportNorm(rawX, rawY) {
    const margin = clamp(
      this.config.activeRegionMargin ?? DEFAULT_CURSOR_CONFIG.activeRegionMargin,
      0,
      0.42
    );
    // Mirror X so moving the hand right moves the cursor right
    const mirroredX = 1 - rawX;
    const span = Math.max(0.1, 1 - 2 * margin);
    const nx = clamp((mirroredX - margin) / span, 0, 1);
    const ny = clamp((rawY - margin) / span, 0, 1);
    return { x: nx, y: ny };
  }

  getScreenCoords() {
    const x = clamp(
      Math.round(this.normX * window.innerWidth),
      0,
      Math.max(0, window.innerWidth - 1)
    );
    const y = clamp(
      Math.round(this.normY * window.innerHeight),
      0,
      Math.max(0, window.innerHeight - 1)
    );
    return { x, y };
  }

  /**
   * Sub-pixel floating-point viewport coordinates for jitter-free vector drawing.
   */
  getExactScreenCoords() {
    const x = clamp(this.normX * window.innerWidth, 0, Math.max(0, window.innerWidth - 1));
    const y = clamp(this.normY * window.innerHeight, 0, Math.max(0, window.innerHeight - 1));
    return { x, y };
  }

  getAssistInfo() {
    return {
      active: this.assistActive,
      lockedTarget: this.lastLockedTarget,
      lockedLabel: this.lastLockedTarget ? this._describeTarget(this.lastLockedTarget) : null,
    };
  }

  /**
   * Called each frame when a hand IS detected.
   *
   * @param {{
   *   tip: { x: number, y: number },
   *   gesture: 'IDLE' | 'POINT' | 'CLICK' | 'HOLD' | 'THUMB_UP' | 'THUMB_DOWN',
   *   rawGesture: 'IDLE' | 'POINT' | 'CLICK' | 'HOLD' | 'THUMB_UP' | 'THUMB_DOWN',
   *   gestureChanged: boolean,
   *   timestampMs: number,
   * }} frame
   */
  update({ tip, gesture, rawGesture, gestureChanged, timestampMs }) {
    const reentered = !this.handPresent;
    this.handPresent = true;
    this.lastHandSeenTime = timestampMs;

    const minCutoff = this.config.smoothMinCutoff ?? DEFAULT_CURSOR_CONFIG.smoothMinCutoff;
    const beta = this.config.smoothBeta ?? DEFAULT_CURSOR_CONFIG.smoothBeta;
    const dCutoff = this.config.smoothDCutoff ?? DEFAULT_CURSOR_CONFIG.smoothDCutoff;

    const mapped = this.mapCameraToViewportNorm(tip.x, tip.y);

    if (reentered) {
      this.filterX.reset(this.rawNormX, timestampMs);
      this.filterY.reset(this.rawNormY, timestampMs);
      this.prevRawPx = null;
      this.prevRawPy = null;
      this.prevRawTimeMs = null;
      this.aimAssist.reset(this.normX * window.innerWidth, this.normY * window.innerHeight);
    }

    // Cleanly cancel any active HOLD before switching to any non-HOLD state (including scroll!)
    if (gestureChanged && this.isHolding && gesture !== GESTURES.HOLD) {
      this._endHoldIfActive();
    }
    if (gesture !== GESTURES.HOLD) {
      this.isAnnotatingHold = false;
    }

    // Stop continuous scroll immediately when leaving THUMB_UP / THUMB_DOWN
    if (this.scrollDirection && !isScrollGesture(gesture)) {
      this._stopScroll();
    }

    this.state = gesture;

    if (gesture === GESTURES.POINT) {
      // Freeze during transition frames when the user is changing fingers toward
      // CLICK, HOLD, or THUMB_UP/DOWN so the cursor stays locked on the target.
      if (rawGesture === GESTURES.POINT) {
        if (gestureChanged) {
          this.filterX.reset(mapped.x, timestampMs);
          this.filterY.reset(mapped.y, timestampMs);
          this.prevRawPx = mapped.x * window.innerWidth;
          this.prevRawPy = mapped.y * window.innerHeight;
          this.prevRawTimeMs = timestampMs;
          this.aimAssist.reset(this.prevRawPx, this.prevRawPy);
        }

        // 1. One Euro smoothing -> raw hand-driven source of truth
        this.rawNormX = clamp(
          this.filterX.filter(mapped.x, timestampMs, minCutoff, beta, dCutoff),
          0,
          1
        );
        this.rawNormY = clamp(
          this.filterY.filter(mapped.y, timestampMs, minCutoff, beta, dCutoff),
          0,
          1
        );

        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);
        const rawPx = this.rawNormX * vw;
        const rawPy = this.rawNormY * vh;
        const prevX = this.prevRawPx ?? rawPx;
        const prevY = this.prevRawPy ?? rawPy;
        const dtSec =
          this.prevRawTimeMs !== null ? (timestampMs - this.prevRawTimeMs) / 1000 : 1 / 60;

        this.prevRawPx = rawPx;
        this.prevRawPy = rawPy;
        this.prevRawTimeMs = timestampMs;

        // 2. Aim Assist layer — automatically OFF while in annotation mode so lines aren't distorted
        if (this.annotationActive) {
          this.aimAssist.clearVisualHighlight();
          this.normX = this.rawNormX;
          this.normY = this.rawNormY;
          this.lastLockedTarget = null;
          this.assistActive = false;
        } else {
          const assist = this.aimAssist.apply({
            rawX: rawPx,
            rawY: rawPy,
            prevRawX: prevX,
            prevRawY: prevY,
            dtSec,
            timestampMs,
          });

          this.normX = clamp(assist.x / vw, 0, 1);
          this.normY = clamp(assist.y / vh, 0, 1);
          this.lastLockedTarget = assist.lockedTarget;
          this.assistActive =
            assist.active &&
            (this.config.aimAssistVisualEnabled ??
              DEFAULT_AIM_ASSIST_CONFIG.aimAssistVisualEnabled);
        }

        this.lastPointNorm = { x: this.normX, y: this.normY };
        this._renderCursor(true, false);
        if (!this.annotationActive) {
          this._dispatchMove(timestampMs);
        }
      } else {
        // Transitioning out of POINT: keep cursor frozen at last POINT position
        this.normX = this.lastPointNorm.x;
        this.normY = this.lastPointNorm.y;
        this._renderCursor(true, false);
      }
      return;
    }

    if (gesture === GESTURES.CLICK) {
      // Freeze at the last stable POINT position
      this.normX = this.lastPointNorm.x;
      this.normY = this.lastPointNorm.y;
      this._renderCursor(true, false);

      // Suspend page clicks while in annotation mode
      if (this.annotationActive) return;

      if (gestureChanged) {
        const cooldown = this.config.clickCooldownMs ?? DEFAULT_CURSOR_CONFIG.clickCooldownMs;
        if (timestampMs - this.lastClickTime >= cooldown) {
          this.lastClickTime = timestampMs;
          this._triggerClick();
        }
      }
      return;
    }

    if (gesture === GESTURES.HOLD) {
      if (this.annotationActive) {
        // Annotation mode HOLD: move smoothly for drawing without dispatching page pointer events.
        // Freeze on transition frames (rawGesture !== HOLD) so folding fingers to stop drawing
        // never adds a stray hook/tail to the end of a stroke or distorts a circle's final radius.
        if (gestureChanged || !this.isAnnotatingHold) {
          this.isAnnotatingHold = true;
          this.normX = this.lastPointNorm.x;
          this.normY = this.lastPointNorm.y;
          this.holdOffset = {
            dx: this.normX - mapped.x,
            dy: this.normY - mapped.y,
          };
          this.filterX.reset(this.normX, timestampMs);
          this.filterY.reset(this.normY, timestampMs);
          this.assistActive = false;
          this.lastLockedTarget = null;
          this.aimAssist.setSuspended(true);
          this._renderCursor(true, false);
        } else if (rawGesture === GESTURES.HOLD) {
          const drawSmooth = clamp(this.config.drawSmoothing ?? 0.45, 0, 0.85);
          const drawMinCutoff = Math.max(0.15, minCutoff * (1 - 0.55 * drawSmooth));
          const drawBeta = Math.max(0.2, beta * (1 - 0.65 * drawSmooth));

          const targetX = clamp(mapped.x + this.holdOffset.dx, 0, 1);
          const targetY = clamp(mapped.y + this.holdOffset.dy, 0, 1);
          this.normX = clamp(
            this.filterX.filter(targetX, timestampMs, drawMinCutoff, drawBeta, dCutoff),
            0,
            1
          );
          this.normY = clamp(
            this.filterY.filter(targetY, timestampMs, drawMinCutoff, drawBeta, dCutoff),
            0,
            1
          );
          this.rawNormX = this.normX;
          this.rawNormY = this.normY;
          this.lastPointNorm = { x: this.normX, y: this.normY };
          this._renderCursor(true, false);
        } else {
          // Releasing HOLD (rawGesture switched to POINT/IDLE/etc.): freeze in place
          this.normX = this.lastPointNorm.x;
          this.normY = this.lastPointNorm.y;
          this._renderCursor(true, false);
        }
        return;
      }

      if (gestureChanged || !this.isHolding) {
        // Freeze at last assisted POINT position so raising 3 fingers doesn't shift grab point
        this.normX = this.lastPointNorm.x;
        this.normY = this.lastPointNorm.y;
        this.holdOffset = {
          dx: this.normX - mapped.x,
          dy: this.normY - mapped.y,
        };
        this.filterX.reset(this.normX, timestampMs);
        this.filterY.reset(this.normY, timestampMs);
        this.assistActive = false;
        this.aimAssist.clearVisualHighlight();
        this._renderCursor(true, false);
        this._startHold();
      } else {
        // During HOLD: follow hand directly (no aim-assist pull while dragging)
        const targetX = clamp(mapped.x + this.holdOffset.dx, 0, 1);
        const targetY = clamp(mapped.y + this.holdOffset.dy, 0, 1);
        this.normX = clamp(
          this.filterX.filter(targetX, timestampMs, minCutoff, beta, dCutoff),
          0,
          1
        );
        this.normY = clamp(
          this.filterY.filter(targetY, timestampMs, minCutoff, beta, dCutoff),
          0,
          1
        );
        this.rawNormX = this.normX;
        this.rawNormY = this.normY;
        this.lastPointNorm = { x: this.normX, y: this.normY };
        this.lastLockedTarget = null;
        this._renderCursor(true, false);
        this._dispatchMove(timestampMs);
      }
      return;
    }

    if (isScrollGesture(gesture)) {
      // Freeze cursor at last POINT position so hand-shape change doesn't jump off container
      this.normX = this.lastPointNorm.x;
      this.normY = this.lastPointNorm.y;
      this.assistActive = false;
      this.aimAssist.clearVisualHighlight();

      const direction = gesture === GESTURES.THUMB_UP ? 'up' : 'down';
      if (this.scrollDirection !== direction) {
        this._stopScroll();
        this._startScroll(direction, timestampMs);
      }
      this._renderCursor(true, false);
      return;
    }

    // IDLE: keep cursor parked where it is, no actions
    this.assistActive = false;
    this.aimAssist.clearVisualHighlight();
    this._renderCursor(true, false);
  }

  /**
   * Called each frame when NO hand is detected.
   */
  updateNoHand(timestampMs) {
    const hideDelay = this.config.noHandHideDelayMs ?? DEFAULT_CURSOR_CONFIG.noHandHideDelayMs;
    const elapsed = this.lastHandSeenTime > 0 ? timestampMs - this.lastHandSeenTime : Infinity;

    if (elapsed >= hideDelay) {
      if (this.scrollDirection) this._stopScroll();
      if (this.isHolding) this._endHoldIfActive();
      this.handPresent = false;
      this.state = GESTURES.IDLE;
      this.assistActive = false;
      this.lastLockedTarget = null;
      this.aimAssist.reset();
      this._clearHover();
      this._renderCursor(false, true);
    } else if (this.handPresent) {
      this._renderCursor(true, true);
    }
  }

  hide() {
    this._stopScroll();
    this._endHoldIfActive();
    this._clearHover();
    this.handPresent = false;
    this.state = GESTURES.IDLE;
    this.assistActive = false;
    this.lastLockedTarget = null;
    this.aimAssist.reset();
    this._renderCursor(false, false);
  }

  _renderCursor(visible, dimmed) {
    if (!this.el) return;
    const { x, y } = this.getScreenCoords();
    this.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    this.el.dataset.state = this.state;
    this.el.dataset.visible = visible ? 'true' : 'false';
    this.el.dataset.dimmed = dimmed ? 'true' : 'false';
    this.el.dataset.assist = this.assistActive ? 'true' : 'false';
    this._renderAnnotationVisuals();
    if (this.scrollBadgeEl) {
      this.scrollBadgeEl.textContent =
        this.state === GESTURES.THUMB_UP
          ? '▲'
          : this.state === GESTURES.THUMB_DOWN
            ? '▼'
            : '';
    }
  }

  _playRipple() {
    if (!this.rippleEl) return;
    this.rippleEl.classList.remove('is-rippling');
    void this.rippleEl.offsetWidth;
    this.rippleEl.classList.add('is-rippling');
  }

  _getTargetAt(x, y) {
    return document.elementFromPoint(x, y) || document.body;
  }

  /**
   * Resolve the target + event coordinates for CLICK or HOLD start.
   * When aim assist has a valid locked target, dispatch directly to it so
   * tiny targets never miss even if the cursor stopped right at their edge.
   */
  _resolveActionTarget() {
    const { x, y } = this.getScreenCoords();
    const locked = this.lastLockedTarget;

    if (locked && locked.isConnected && typeof locked.getBoundingClientRect === 'function') {
      const rect = locked.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const clampedX = Math.round(clamp(x, rect.left + 1, rect.right - 1));
        const clampedY = Math.round(clamp(y, rect.top + 1, rect.bottom - 1));
        return { target: locked, x: clampedX, y: clampedY, assisted: true };
      }
    }

    return { target: this._getTargetAt(x, y), x, y, assisted: false };
  }

  _describeTarget(el) {
    if (!el) return 'none';
    if (el === window) return 'window';
    const label =
      el.dataset?.targetName ||
      el.getAttribute?.('aria-label') ||
      (el.id ? `#${el.id}` : '') ||
      el.textContent?.trim().slice(0, 24) ||
      el.tagName.toLowerCase();
    return label;
  }

  _makeEventInit(x, y, overrides = {}) {
    return {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      buttons: this.isHolding ? 1 : 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      ...overrides,
    };
  }

  _updateHover(target, x, y) {
    if (target === this.hoveredElement) return;

    const prev = this.hoveredElement;
    const prevChain = getAncestorChain(prev);
    const nextChain = getAncestorChain(target);
    const nextSet = new Set(nextChain);
    const prevSet = new Set(prevChain);

    if (prev) {
      prev.dispatchEvent(
        new PointerEvent('pointerout', this._makeEventInit(x, y, { relatedTarget: target }))
      );
      prev.dispatchEvent(
        new MouseEvent('mouseout', this._makeEventInit(x, y, { relatedTarget: target }))
      );
      for (const el of prevChain) {
        if (!nextSet.has(el)) {
          delete el.dataset.airHover;
          el.dispatchEvent(
            new PointerEvent(
              'pointerleave',
              this._makeEventInit(x, y, { bubbles: false, cancelable: false, relatedTarget: target })
            )
          );
          el.dispatchEvent(
            new MouseEvent(
              'mouseleave',
              this._makeEventInit(x, y, { bubbles: false, cancelable: false, relatedTarget: target })
            )
          );
        }
      }
    }

    this.hoveredElement = target;

    if (target) {
      target.dispatchEvent(
        new PointerEvent('pointerover', this._makeEventInit(x, y, { relatedTarget: prev }))
      );
      target.dispatchEvent(
        new MouseEvent('mouseover', this._makeEventInit(x, y, { relatedTarget: prev }))
      );
      for (let i = nextChain.length - 1; i >= 0; i--) {
        const el = nextChain[i];
        if (!prevSet.has(el)) {
          el.dataset.airHover = 'true';
          el.dispatchEvent(
            new PointerEvent(
              'pointerenter',
              this._makeEventInit(x, y, { bubbles: false, cancelable: false, relatedTarget: prev })
            )
          );
          el.dispatchEvent(
            new MouseEvent(
              'mouseenter',
              this._makeEventInit(x, y, { bubbles: false, cancelable: false, relatedTarget: prev })
            )
          );
        }
      }
    }
  }

  _clearHover() {
    if (!this.hoveredElement) return;
    const { x, y } = this.getScreenCoords();
    this._updateHover(null, x, y);
  }

  _dispatchMove(timestampMs) {
    const { x, y } = this.getScreenCoords();
    const target = this._getTargetAt(x, y);

    this._updateHover(target, x, y);

    const moveInit = this._makeEventInit(x, y);
    target.dispatchEvent(new PointerEvent('pointermove', moveInit));
    target.dispatchEvent(new MouseEvent('mousemove', moveInit));

    if (this.onEvent && timestampMs - this.lastMoveLogTime >= 650) {
      this.lastMoveLogTime = timestampMs;
      this.onEvent({
        type: 'move',
        x,
        y,
        target: this._describeTarget(target),
        detail: this.isHolding ? 'dragging' : this.assistActive ? 'assisted' : 'pointing',
      });
    }
  }

  _triggerClick() {
    const { target, x, y, assisted } = this._resolveActionTarget();

    this._updateHover(target, x, y);
    this._playRipple();

    const downInit = this._makeEventInit(x, y, { buttons: 1 });
    const upInit = this._makeEventInit(x, y, { buttons: 0 });

    if (target.dataset) target.dataset.airActive = 'true';
    target.dispatchEvent(new PointerEvent('pointerdown', downInit));
    target.dispatchEvent(new MouseEvent('mousedown', downInit));

    if (typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        // Ignore focus errors on non-focusable nodes
      }
    }

    target.dispatchEvent(new PointerEvent('pointerup', upInit));
    target.dispatchEvent(new MouseEvent('mouseup', upInit));
    target.dispatchEvent(new MouseEvent('click', upInit));

    setTimeout(() => {
      if (target.dataset) delete target.dataset.airActive;
    }, 140);

    if (this.onEvent) {
      this.onEvent({
        type: 'click',
        x,
        y,
        target: this._describeTarget(target),
        detail: assisted ? 'aim-assisted' : undefined,
      });
    }
  }

  _startHold() {
    const { target, x, y, assisted } = this._resolveActionTarget();

    this.isHolding = true;
    this.pressedElement = target;
    this._updateHover(target, x, y);

    const downInit = this._makeEventInit(x, y, { buttons: 1 });
    if (target.dataset) target.dataset.airActive = 'true';
    target.dispatchEvent(new PointerEvent('pointerdown', downInit));
    target.dispatchEvent(new MouseEvent('mousedown', downInit));

    if (this.onEvent) {
      this.onEvent({
        type: 'hold start',
        x,
        y,
        target: this._describeTarget(target),
        detail: assisted ? 'aim-assisted' : undefined,
      });
    }
  }

  _endHoldIfActive() {
    if (!this.isHolding) return;
    const { x, y } = this.getScreenCoords();
    const target = this._getTargetAt(x, y);

    this.isHolding = false;
    if (this.pressedElement?.dataset) {
      delete this.pressedElement.dataset.airActive;
    }
    this.pressedElement = null;

    const upInit = this._makeEventInit(x, y, { buttons: 0 });
    target.dispatchEvent(new PointerEvent('pointerup', upInit));
    target.dispatchEvent(new MouseEvent('mouseup', upInit));

    if (this.onEvent) {
      this.onEvent({
        type: 'hold end',
        x,
        y,
        target: this._describeTarget(target),
      });
    }
  }

  // --- Continuous THUMB_UP / THUMB_DOWN Scrolling (rAF + delta time) ---

  _startScroll(direction, timestampMs) {
    this.scrollDirection = direction;
    this.scrollStartTime = timestampMs;
    this.scrollLastTick = timestampMs;
    this.scrollRemainder = 0;
    this.scrollTotalPx = 0;
    this.scrollLastLogTime = timestampMs;

    const { x, y } = this.getScreenCoords();
    const under = this._getTargetAt(x, y);
    const container = findScrollableContainer(under, direction);
    this.scrollTargetLabel = this._describeTarget(container);

    if (this.onEvent) {
      this.onEvent({
        type: 'scroll',
        x,
        y,
        target: this.scrollTargetLabel,
        detail: `start ${direction}`,
      });
    }

    if (typeof requestAnimationFrame === 'function') {
      this.scrollRafId = requestAnimationFrame(this._scrollTick);
    }
  }

  _scrollTick = (now) => {
    if (!this.scrollDirection) return;

    const dtSec = Math.min(0.1, Math.max(0, (now - this.scrollLastTick) / 1000));
    this.scrollLastTick = now;

    const baseSpeed = Math.max(
      10,
      this.config.scrollBaseSpeed ?? DEFAULT_CURSOR_CONFIG.scrollBaseSpeed
    );
    const maxSpeed = Math.max(
      baseSpeed,
      this.config.scrollMaxSpeed ?? DEFAULT_CURSOR_CONFIG.scrollMaxSpeed
    );
    const rampMs = Math.max(
      100,
      this.config.scrollRampDurationMs ?? DEFAULT_CURSOR_CONFIG.scrollRampDurationMs
    );

    const heldMs = Math.max(0, now - this.scrollStartTime);
    const p = clamp(heldMs / rampMs, 0, 1);
    // Gentle smoothstep ease-in from baseSpeed to maxSpeed
    const ease = p * p * (3 - 2 * p);
    const speedPxPerSec = baseSpeed + (maxSpeed - baseSpeed) * ease;

    const sign = this.scrollDirection === 'up' ? -1 : 1;
    const rawDelta = sign * speedPxPerSec * dtSec + this.scrollRemainder;
    const step = Math.trunc(rawDelta);
    this.scrollRemainder = rawDelta - step;

    if (step !== 0) {
      const { x, y } = this.getScreenCoords();
      const under = this._getTargetAt(x, y);
      const container = findScrollableContainer(under, this.scrollDirection);
      this.scrollTargetLabel = this._describeTarget(container);

      if (container === window) {
        window.scrollBy(0, step);
      } else {
        container.scrollTop += step;
      }
      this.scrollTotalPx += Math.abs(step);

      if (this.onEvent && now - this.scrollLastLogTime >= 750) {
        this.scrollLastLogTime = now;
        this.onEvent({
          type: 'scroll',
          x,
          y,
          target: this.scrollTargetLabel,
          detail: `${this.scrollDirection} (${Math.round(speedPxPerSec)} px/s)`,
        });
      }
    }

    this.scrollRafId = requestAnimationFrame(this._scrollTick);
  };

  _stopScroll() {
    if (!this.scrollDirection) return;
    const dir = this.scrollDirection;
    const totalPx = Math.round(this.scrollTotalPx);
    const targetLabel = this.scrollTargetLabel;

    this.scrollDirection = null;
    if (this.scrollRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
    this.scrollRemainder = 0;

    if (this.onEvent) {
      const { x, y } = this.getScreenCoords();
      this.onEvent({
        type: 'scroll',
        x,
        y,
        target: targetLabel,
        detail: `stop ${dir} (${totalPx} px)`,
      });
    }
  }
}
