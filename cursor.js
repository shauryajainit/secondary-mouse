/**
 * cursor.js — Virtual cursor controller, One Euro Filter smoothing, active-region
 * mapping, click/hold freeze semantics, and synthetic DOM event dispatching.
 *
 * Self-contained module designed to drop straight into a Chrome extension content
 * script: it injects its own cursor overlay element & scoped CSS, receives pointer
 * coordinates + gesture states, and dispatches standard DOM pointer/mouse events
 * on whichever page it runs on.
 */

import { GESTURES } from './gestures.js';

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

    /* State: IDLE — muted parked hollow indicator */
    .air-mouse-cursor[data-state="IDLE"] .air-mouse-cursor__dot {
      background: #94a3b8;
      transform: scale(0.75);
      box-shadow: 0 0 0 2px rgba(15, 23, 42, 0.4);
    }
    .air-mouse-cursor[data-state="IDLE"] .air-mouse-cursor__ring {
      border-color: rgba(148, 163, 184, 0.55);
      transform: scale(0.95);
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

    // Normalized [0..1] viewport coordinates
    this.normX = 0.5;
    this.normY = 0.5;
    // Last stable POINT position (normalized) — used to freeze CLICK / HOLD start
    this.lastPointNorm = { x: 0.5, y: 0.5 };

    // Drag offset captured at HOLD entry so cursor resumes smoothly with zero jump
    this.holdOffset = { dx: 0, dy: 0 };

    // Interaction state
    this.state = GESTURES.IDLE;
    this.isHolding = false;
    this.lastClickTime = -Infinity;
    this.lastMoveLogTime = -Infinity;
    this.lastHandSeenTime = 0;
    this.handPresent = false;
    this.hoveredElement = null;
    this.pressedElement = null;

    this.el = null;
    this.rippleEl = null;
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

    const ring = document.createElement('div');
    ring.className = 'air-mouse-cursor__ring';
    const dot = document.createElement('div');
    dot.className = 'air-mouse-cursor__dot';
    const ripple = document.createElement('div');
    ripple.className = 'air-mouse-cursor__ripple';

    el.append(ring, dot, ripple);
    document.body.appendChild(el);
    this.el = el;
    this.rippleEl = ripple;
  }

  destroy() {
    this._endHoldIfActive();
    this._clearHover();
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
    const x = clamp(Math.round(this.normX * window.innerWidth), 0, Math.max(0, window.innerWidth - 1));
    const y = clamp(Math.round(this.normY * window.innerHeight), 0, Math.max(0, window.innerHeight - 1));
    return { x, y };
  }

  /**
   * Called each frame when a hand IS detected.
   *
   * @param {{
   *   tip: { x: number, y: number },
   *   gesture: 'IDLE' | 'POINT' | 'CLICK' | 'HOLD',
   *   rawGesture: 'IDLE' | 'POINT' | 'CLICK' | 'HOLD',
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
      // Avoid dragging cursor across the screen from a stale filter state
      this.filterX.reset(this.normX, timestampMs);
      this.filterY.reset(this.normY, timestampMs);
    }

    // Handle exit from HOLD before switching to any non-HOLD state
    if (gestureChanged && this.isHolding && gesture !== GESTURES.HOLD) {
      this._endHoldIfActive();
    }

    this.state = gesture;

    if (gesture === GESTURES.POINT) {
      // Freeze during transition frames when the user is lifting extra fingers
      // toward CLICK or HOLD so the cursor stays locked on the target!
      if (rawGesture === GESTURES.POINT) {
        if (gestureChanged) {
          this.filterX.reset(mapped.x, timestampMs);
          this.filterY.reset(mapped.y, timestampMs);
        }
        this.normX = clamp(
          this.filterX.filter(mapped.x, timestampMs, minCutoff, beta, dCutoff),
          0,
          1
        );
        this.normY = clamp(
          this.filterY.filter(mapped.y, timestampMs, minCutoff, beta, dCutoff),
          0,
          1
        );
        this.lastPointNorm = { x: this.normX, y: this.normY };
        this._renderCursor(true, false);
        this._dispatchMove(timestampMs);
      } else {
        // Transitioning out of POINT (raw is CLICK/HOLD/IDLE): freeze at last POINT pos
        this.normX = this.lastPointNorm.x;
        this.normY = this.lastPointNorm.y;
        this._renderCursor(true, false);
      }
      return;
    }

    if (gesture === GESTURES.CLICK) {
      // Freeze at the last stable POINT position and click ONCE on transition entry
      this.normX = this.lastPointNorm.x;
      this.normY = this.lastPointNorm.y;
      this._renderCursor(true, false);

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
      if (gestureChanged || !this.isHolding) {
        // Start HOLD frozen at the last POINT position so raising 3 fingers doesn't
        // shift the grab point off the draggable element.
        this.normX = this.lastPointNorm.x;
        this.normY = this.lastPointNorm.y;
        // Record offset between frozen cursor & current hand position so dragging
        // follows hand motion smoothly from the grab point with zero jump.
        this.holdOffset = {
          dx: this.normX - mapped.x,
          dy: this.normY - mapped.y,
        };
        this.filterX.reset(this.normX, timestampMs);
        this.filterY.reset(this.normY, timestampMs);
        this._renderCursor(true, false);
        this._startHold();
      } else {
        // During HOLD: follow hand smoothly so dragging works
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
        // Keep lastPointNorm synced to where the user finished dragging
        this.lastPointNorm = { x: this.normX, y: this.normY };
        this._renderCursor(true, false);
        this._dispatchMove(timestampMs);
      }
      return;
    }

    // IDLE: keep cursor parked where it is, no actions
    this._renderCursor(true, false);
  }

  /**
   * Called each frame when NO hand is detected.
   */
  updateNoHand(timestampMs) {
    const hideDelay = this.config.noHandHideDelayMs ?? DEFAULT_CURSOR_CONFIG.noHandHideDelayMs;
    const elapsed = this.lastHandSeenTime > 0 ? timestampMs - this.lastHandSeenTime : Infinity;

    if (this.isHolding && elapsed >= hideDelay) {
      this._endHoldIfActive();
    }

    if (elapsed >= hideDelay) {
      this.handPresent = false;
      this.state = GESTURES.IDLE;
      this._clearHover();
      this._renderCursor(false, true);
    } else if (this.handPresent) {
      // Brief dropout: dim the cursor rather than abruptly vanishing
      this._renderCursor(true, true);
    }
  }

  hide() {
    this._endHoldIfActive();
    this._clearHover();
    this.handPresent = false;
    this.state = GESTURES.IDLE;
    this._renderCursor(false, false);
  }

  _renderCursor(visible, dimmed) {
    if (!this.el) return;
    const { x, y } = this.getScreenCoords();
    this.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    this.el.dataset.state = this.state;
    this.el.dataset.visible = visible ? 'true' : 'false';
    this.el.dataset.dimmed = dimmed ? 'true' : 'false';
  }

  _playRipple() {
    if (!this.rippleEl) return;
    this.rippleEl.classList.remove('is-rippling');
    // Force reflow so rapid clicks re-trigger the CSS keyframe animation
    void this.rippleEl.offsetWidth;
    this.rippleEl.classList.add('is-rippling');
  }

  _getTargetAt(x, y) {
    return document.elementFromPoint(x, y) || document.body;
  }

  _describeTarget(el) {
    if (!el) return 'none';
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
      // Dispatch enter events from outermost new ancestor inward (matching DOM spec)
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

    // Throttle move log entries so the event log stays readable
    if (this.onEvent && timestampMs - this.lastMoveLogTime >= 650) {
      this.lastMoveLogTime = timestampMs;
      this.onEvent({
        type: 'move',
        x,
        y,
        target: this._describeTarget(target),
        detail: this.isHolding ? 'dragging' : 'pointing',
      });
    }
  }

  _triggerClick() {
    const { x, y } = this.getScreenCoords();
    const target = this._getTargetAt(x, y);

    this._updateHover(target, x, y);
    this._playRipple();

    const downInit = this._makeEventInit(x, y, { buttons: 1 });
    const upInit = this._makeEventInit(x, y, { buttons: 0 });

    target.dataset.airActive = 'true';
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
      });
    }
  }

  _startHold() {
    const { x, y } = this.getScreenCoords();
    const target = this._getTargetAt(x, y);

    this.isHolding = true;
    this.pressedElement = target;
    this._updateHover(target, x, y);

    const downInit = this._makeEventInit(x, y, { buttons: 1 });
    target.dataset.airActive = 'true';
    target.dispatchEvent(new PointerEvent('pointerdown', downInit));
    target.dispatchEvent(new MouseEvent('mousedown', downInit));

    if (this.onEvent) {
      this.onEvent({
        type: 'hold start',
        x,
        y,
        target: this._describeTarget(target),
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
}
