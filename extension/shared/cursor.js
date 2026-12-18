/**
 * shared/cursor.js — Virtual cursor controller, One Euro Filter smoothing, Aim Assist
 * integration, active-region mapping, click / right-click / hold freeze semantics,
 * Shadow DOM custom context menu, untrusted-action toast, continuous scrolling,
 * and annotation cursor visuals.
 *
 * Mounts inside a ShadowRoot (Chrome extension content script) OR document.body
 * (standalone demo page). All DOM input synthesis is delegated through
 * `inputDispatcher` so a future chrome.debugger dispatcher can be swapped in cleanly.
 */

import { GESTURES, isScrollGesture, isTabSwitchGesture } from './gestures.js';
import { AimAssist, DEFAULT_AIM_ASSIST_CONFIG } from './aimAssist.js';
import {
  SyntheticInputDispatcher,
  describeTargetSafe,
  isPasswordField,
  resolveElementAtPoint,
} from './inputDispatcher.js';

export const MIN_ACTIVE_REGION_MARGIN = 0.125; // Max active region = 75% (1 - 2 * 0.125)
export const MAX_ACTIVE_REGION_MARGIN = 0.35; // Min active region = 30% (1 - 2 * 0.35)

export function clampActiveRegionMargin(margin) {
  const val = Number.isFinite(margin) ? margin : MIN_ACTIVE_REGION_MARGIN;
  return Math.min(MAX_ACTIVE_REGION_MARGIN, Math.max(MIN_ACTIVE_REGION_MARGIN, val));
}

export const DEFAULT_CURSOR_CONFIG = Object.freeze({
  activeRegionMargin: MIN_ACTIVE_REGION_MARGIN, // 75% max active region (reducible by user); sensing always runs on 100% frame
  // Re-tuned One Euro filter: lower minCutoff for rock-solid stillness, higher beta for zero-lag fast motion
  smoothMinCutoff: 0.7,
  smoothBeta: 25.0,
  smoothDCutoff: 1.0,
  // Velocity-based lead prediction (ms) to compensate for camera + detection + IPC + paint delay
  predictionMs: 28,
  clickCooldownMs: 400,
  rightClickCooldownMs: 500,
  noHandHideDelayMs: 350,
  edgeNoHandHideDelayMs: 750, // Extra grace at screen edges/corners so brief bottom-edge blinks don't hide cursor
  scrollBaseSpeed: 180,
  scrollMaxSpeed: 1100,
  scrollRampDurationMs: 1500,
});

/**
 * 1€ (One Euro) Filter — speed-adaptive low-pass filter (Casiez et al., CHI 2012).
 * Exposes smoothed velocity (`getVelocity()`) for velocity-based latency compensation.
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

  getVelocity() {
    return Number.isFinite(this.prevDeriv) ? this.prevDeriv : 0;
  }

  filter(value, timestampMs, minCutoff = 0.7, beta = 25.0, dCutoff = 1.0) {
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

/**
 * Velocity-based lead prediction to compensate for end-to-end pipeline delay.
 * Uses a smooth low-speed deadzone so stillness stays completely jitter-free,
 * and clamps max lead distance to prevent overshoot on noisy spikes.
 */
export function applyVelocityPrediction(
  filteredValue,
  velocityNormPerSec,
  predictionMs = 28,
  maxLeadNorm = 0.055
) {
  if (!Number.isFinite(filteredValue)) return 0.5;
  const leadSec = clamp(Number(predictionMs) || 0, 0, 120) / 1000;
  if (leadSec <= 0 || !Number.isFinite(velocityNormPerSec)) {
    return clamp(filteredValue, 0, 1);
  }

  const speed = Math.abs(velocityNormPerSec);
  // Smooth ramp: 0 below 0.06 norm/s (hand still), 1 above 0.22 norm/s (intentional move)
  const gain = clamp((speed - 0.06) / 0.16, 0, 1);
  const delta = clamp(velocityNormPerSec * leadSec * gain, -maxLeadNorm, maxLeadNorm);
  return clamp(filteredValue + delta, 0, 1);
}

/**
 * Pure helper to map a raw camera landmark (sensed across 100% of the camera frame)
 * into mirrored, active-region-stretched normalized viewport coordinates (0..1).
 *
 * Active region is capped at 75% (margin >= 0.125, reducible by user) so corners and
 * the bottom edge of the screen are reached comfortably inside the camera FOV, while
 * points anywhere in the full 100% frame remain sensed and clamp cleanly to [0, 1].
 */
export function mapCameraPointToNorm(rawX, rawY, activeRegionMargin = MIN_ACTIVE_REGION_MARGIN) {
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
    return { x: 0.5, y: 0.5 };
  }
  const margin = clampActiveRegionMargin(activeRegionMargin);
  const mirroredX = 1 - clamp(rawX, -0.15, 1.15);
  const sensedY = clamp(rawY, -0.15, 1.15);
  const span = Math.max(0.1, 1 - 2 * margin);
  return {
    x: clamp((mirroredX - margin) / span, 0, 1),
    y: clamp((sensedY - margin) / span, 0, 1),
  };
}

function clamp(v, min, max) {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function safeNorm(v, fallback = 0.5) {
  return Number.isFinite(v) ? clamp(v, 0, 1) : fallback;
}

const CURSOR_STYLE_ID = 'air-mouse-cursor-styles';

function buildCursorCss() {
  return `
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
      transition: opacity 160ms ease;
      will-change: transform;
      contain: layout style;
      font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    }
    .air-mouse-cursor[data-visible="true"] { opacity: 1; }
    .air-mouse-cursor[data-dimmed="true"] { opacity: 0.25; }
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
    .air-mouse-cursor[data-state="THUMB_DOWN"] .air-mouse-cursor__scroll-badge,
    .air-mouse-cursor[data-state="THUMB_LEFT"] .air-mouse-cursor__scroll-badge,
    .air-mouse-cursor[data-state="THUMB_RIGHT"] .air-mouse-cursor__scroll-badge {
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
    .air-mouse-cursor[data-state="THUMB_LEFT"] .air-mouse-cursor__scroll-badge,
    .air-mouse-cursor[data-state="THUMB_RIGHT"] .air-mouse-cursor__scroll-badge {
      border-color: #2dd4bf;
      color: #99f6e4;
      box-shadow: 0 4px 14px rgba(45, 212, 191, 0.45);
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
    .air-mouse-cursor__ripple.is-right-rippling {
      border-color: #e879f9;
      animation: air-mouse-ripple 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    @keyframes air-mouse-ripple {
      0% { transform: scale(0.55); opacity: 0.95; }
      100% { transform: scale(2.4); opacity: 0; }
    }

    .air-mouse-cursor[data-state="POINT"] .air-mouse-cursor__dot {
      background: #38bdf8;
      transform: scale(1);
    }
    .air-mouse-cursor[data-state="CLICK"] .air-mouse-cursor__dot {
      background: #22d3ee;
      transform: scale(0.78);
      box-shadow: 0 0 0 3px rgba(34, 211, 238, 0.45), 0 0 18px rgba(34, 211, 238, 0.95);
    }
    .air-mouse-cursor[data-state="CLICK"] .air-mouse-cursor__ring {
      border-color: #22d3ee;
      transform: scale(1.15);
    }
    .air-mouse-cursor[data-state="RIGHT_CLICK"] .air-mouse-cursor__dot {
      background: #e879f9;
      transform: scale(0.8);
      box-shadow: 0 0 0 3px rgba(232, 121, 249, 0.45), 0 0 18px rgba(232, 121, 249, 0.95);
    }
    .air-mouse-cursor[data-state="RIGHT_CLICK"] .air-mouse-cursor__ring {
      border-color: #e879f9;
      transform: scale(1.18);
    }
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
    .air-mouse-cursor[data-state="THUMB_LEFT"] .air-mouse-cursor__dot,
    .air-mouse-cursor[data-state="THUMB_RIGHT"] .air-mouse-cursor__dot {
      background: #2dd4bf;
      transform: scale(0.92);
      box-shadow: 0 0 0 3px rgba(45, 212, 191, 0.3), 0 0 14px rgba(45, 212, 191, 0.8);
    }
    .air-mouse-cursor[data-state="THUMB_LEFT"] .air-mouse-cursor__ring,
    .air-mouse-cursor[data-state="THUMB_RIGHT"] .air-mouse-cursor__ring {
      border-color: rgba(45, 212, 191, 0.75);
      transform: scale(1.08);
    }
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
    .air-mouse-cursor__radius-label[data-visible="true"] { opacity: 1; }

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
    .air-mouse-cursor__charge[data-active="true"] { opacity: 1; }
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

    /* Custom Right-Click Context Menu (Shadow DOM isolated) */
    .air-mouse-ctx-menu {
      position: fixed;
      z-index: 2147483646;
      min-width: 196px;
      padding: 6px;
      border-radius: 12px;
      background: rgba(15, 23, 42, 0.96);
      border: 1px solid rgba(148, 163, 184, 0.35);
      box-shadow: 0 18px 42px rgba(2, 6, 23, 0.65);
      backdrop-filter: blur(12px);
      display: flex;
      flex-direction: column;
      gap: 3px;
      pointer-events: auto;
      font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      color: #f1f5f9;
    }
    .air-mouse-ctx-menu[hidden] { display: none; }
    .air-mouse-ctx-item {
      appearance: none;
      border: 0;
      background: transparent;
      color: #f1f5f9;
      text-align: left;
      padding: 9px 12px;
      border-radius: 8px;
      font: 600 13px/1.2 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      transition: background-color 110ms ease, color 110ms ease;
    }
    .air-mouse-ctx-item:hover,
    .air-mouse-ctx-item[data-air-hover="true"] {
      background: rgba(56, 189, 248, 0.22);
      color: #ffffff;
    }
    .air-mouse-ctx-item[data-air-active="true"] {
      background: rgba(56, 189, 248, 0.42);
    }
    .air-mouse-ctx-item--cancel {
      color: #94a3b8;
      border-top: 1px solid rgba(148, 163, 184, 0.16);
      margin-top: 3px;
      padding-top: 10px;
      border-radius: 6px;
    }

    /* Non-intrusive Toast Notification (untrusted-event feedback & action confirmations) */
    .air-mouse-toast {
      position: fixed;
      left: 50%;
      bottom: 28px;
      transform: translateX(-50%) translateY(10px);
      z-index: 2147483647;
      padding: 10px 16px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.94);
      border: 1px solid rgba(56, 189, 248, 0.55);
      color: #f8fafc;
      font: 600 13px/1.2 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      box-shadow: 0 12px 30px rgba(2, 6, 23, 0.55);
      pointer-events: none;
      opacity: 0;
      transition: opacity 180ms ease, transform 180ms ease;
    }
    .air-mouse-toast[data-visible="true"] {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
    .air-mouse-toast[data-kind="warn"] {
      border-color: rgba(245, 158, 11, 0.7);
      color: #fde68a;
    }
  `;
}

function ensureCursorStyles(root) {
  if (typeof document === 'undefined') return;
  const host = root || document.head;
  if (!host) return;
  const existing =
    typeof host.querySelector === 'function'
      ? host.querySelector(`#${CURSOR_STYLE_ID}`)
      : document.getElementById(CURSOR_STYLE_ID);
  if (existing) return;

  const style = document.createElement('style');
  style.id = CURSOR_STYLE_ID;
  style.textContent = buildCursorCss();
  host.appendChild(style);
}

function findScrollableContainer(startEl, direction) {
  let el = startEl;
  while (el && el.nodeType === Node.ELEMENT_NODE) {
    if (el === document.body || el === document.documentElement) break;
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
   * @param {Function} [onEvent] Optional callback for telemetry/logging
   * @param {{
   *   root?: ShadowRoot | Element | null,
   *   dispatcher?: SyntheticInputDispatcher,
   *   onOpenLink?: (url: string) => void,
   * }} [options]
   */
  constructor(config = {}, onEvent = null, options = {}) {
    this.config = config;
    this.onEvent = onEvent;
    this.root = options.root || null;
    this.onOpenLink = options.onOpenLink || null;
    this.onPaint = typeof options.onPaint === 'function' ? options.onPaint : null;
    this.onTabSwitch = typeof options.onTabSwitch === 'function' ? options.onTabSwitch : null;

    this.dispatcher =
      options.dispatcher ||
      new SyntheticInputDispatcher({
        onUntrustedBlocked: (msg) => this.showToast(msg, 'warn'),
      });

    this.filterX = new OneEuroFilter();
    this.filterY = new OneEuroFilter();
    this.aimAssist = new AimAssist(config);

    this.normX = 0.5;
    this.normY = 0.5;
    this.rawNormX = 0.5;
    this.rawNormY = 0.5;
    this.prevRawPx = null;
    this.prevRawPy = null;
    this.prevRawTimeMs = null;

    this.lastPointNorm = { x: 0.5, y: 0.5 };
    this.lastLockedTarget = null;
    this.assistActive = false;

    this.holdOffset = { dx: 0, dy: 0 };

    this.state = GESTURES.IDLE;
    this.isHolding = false;
    this.isAnnotatingHold = false;
    this.lastClickTime = -Infinity;
    this.lastRightClickTime = -Infinity;
    this.lastMoveLogTime = -Infinity;
    this.lastHandSeenTime = 0;
    this.handPresent = false;
    this.hoveredElement = null;
    this.pressedElement = null;

    this.annotationActive = false;
    this.annotationTool = 'pen';
    this.annotationDrawing = false;
    this.liveRadiusPx = 0;
    this.annotationColor = '#ef4444';
    this.chargeState = { active: false, progress: 0, label: '', color: '#22d3ee' };

    this.scrollDirection = null;
    this.scrollRafId = null;
    this.scrollStartTime = 0;
    this.scrollLastTick = 0;
    this.scrollRemainder = 0;
    this.scrollTotalPx = 0;
    this.scrollLastLogTime = -Infinity;
    this.scrollTargetLabel = 'window';

    // Tab switch gesture state (used when onTabSwitch callback is provided, e.g. demo page)
    this._tabGestureDir = null;
    this._tabGestureEnteredAt = 0;
    this._tabGestureLastFireAt = -Infinity;
    this._tabGestureRepeating = false;

    this.ctxMenuOpen = false;
    this.ctxMenuEl = null;
    this.toastEl = null;
    this._toastTimer = null;

    // rAF-scheduled cursor paint & dirty-check cache (zero layout thrash)
    this._renderRafId = null;
    this._renderDirty = false;
    this._desiredVisible = false;
    this._desiredDimmed = false;
    this._lastRenderedX = null;
    this._lastRenderedY = null;
    this._lastRenderedState = null;
    this._lastRenderedVisible = null;
    this._lastRenderedDimmed = null;
    this._lastRenderedAssist = null;
    this._lastRenderedScrollBadge = null;
    this._lastRenderedAnnotate = null;
    this._lastRenderedTool = null;
    this._lastRenderedDrawing = null;
    this._lastRenderedColor = null;
    this._lastRenderedRadiusText = null;
    this._lastRenderedRadiusVis = null;
    this._lastRenderedChargeAct = null;

    // Throttled elementFromPoint / hover dispatch (~30 Hz & >2px movement)
    this._lastHoverDispatchMs = -Infinity;
    this._lastHoverX = null;
    this._lastHoverY = null;

    this.el = null;
    this.rippleEl = null;
    this.scrollBadgeEl = null;
    this.radiusLabelEl = null;
    this.chargeEl = null;
    this.chargeFgEl = null;
    this.chargeLabelEl = null;
    this._mount();

    this._onKeyDown = (e) => {
      if (e.key === 'Escape' && this.ctxMenuOpen) {
        this.closeContextMenu();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onKeyDown, { passive: true });
    }
  }

  _mount() {
    ensureCursorStyles(this.root);
    const container = this.root || document.body;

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

    // Custom context menu (rendered inside Shadow DOM or body)
    const ctxMenu = document.createElement('div');
    ctxMenu.className = 'air-mouse-ctx-menu';
    ctxMenu.setAttribute('role', 'menu');
    ctxMenu.hidden = true;

    // Toast notification
    const toast = document.createElement('div');
    toast.className = 'air-mouse-toast';
    toast.setAttribute('role', 'status');
    toast.dataset.visible = 'false';

    container.appendChild(ctxMenu);
    container.appendChild(toast);
    container.appendChild(el);

    this.el = el;
    this.rippleEl = ripple;
    this.scrollBadgeEl = scrollBadge;
    this.radiusLabelEl = radiusLabel;
    this.chargeEl = charge;
    this.chargeFgEl = fgCircle;
    this.chargeLabelEl = chargeLabel;
    this.ctxMenuEl = ctxMenu;
    this.toastEl = toast;
    this._chargeCircumference = circumference;
  }

  showToast(message, kind = 'info') {
    if (!this.toastEl) return;
    this.toastEl.textContent = message;
    this.toastEl.dataset.kind = kind;
    this.toastEl.dataset.visible = 'true';
    if (this._toastTimer) clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      if (this.toastEl) this.toastEl.dataset.visible = 'false';
    }, 2800);
  }

  setAnnotationState({
    active = false,
    tool = 'pen',
    isDrawing = false,
    liveRadiusPx = 0,
    color = null,
    charge = null,
  } = {}) {
    if (active && !this.annotationActive) {
      this.closeContextMenu();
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
    const annStr = this.annotationActive ? 'true' : 'false';
    if (this._lastRenderedAnnotate !== annStr) {
      this._lastRenderedAnnotate = annStr;
      this.el.dataset.annotate = annStr;
    }
    if (this._lastRenderedTool !== this.annotationTool) {
      this._lastRenderedTool = this.annotationTool;
      this.el.dataset.tool = this.annotationTool;
    }
    const drawStr = this.annotationDrawing ? 'true' : 'false';
    if (this._lastRenderedDrawing !== drawStr) {
      this._lastRenderedDrawing = drawStr;
      this.el.dataset.drawing = drawStr;
    }
    if (this._lastRenderedColor !== this.annotationColor && this.el.style?.setProperty) {
      this._lastRenderedColor = this.annotationColor;
      this.el.style.setProperty('--air-pen-color', this.annotationColor);
    }

    if (this.radiusLabelEl) {
      const showRadius =
        this.annotationActive && this.annotationTool === 'circle' && this.annotationDrawing;
      const visStr = showRadius ? 'true' : 'false';
      if (this._lastRenderedRadiusVis !== visStr) {
        this._lastRenderedRadiusVis = visStr;
        this.radiusLabelEl.dataset.visible = visStr;
      }
      if (showRadius) {
        const text = `r: ${Math.round(this.liveRadiusPx)} px`;
        if (this._lastRenderedRadiusText !== text) {
          this._lastRenderedRadiusText = text;
          this.radiusLabelEl.textContent = text;
        }
      }
    }

    if (this.chargeEl && this.chargeFgEl && this.chargeLabelEl) {
      const ch = this.chargeState;
      const showCharge = Boolean(ch && ch.active && ch.progress > 0);
      const actStr = showCharge ? 'true' : 'false';
      if (this._lastRenderedChargeAct !== actStr) {
        this._lastRenderedChargeAct = actStr;
        this.chargeEl.dataset.active = actStr;
      }
      if (showCharge) {
        const offset = this._chargeCircumference * (1 - clamp(ch.progress, 0, 1));
        this.chargeFgEl.setAttribute('stroke-dashoffset', offset.toFixed(2));
        this.chargeFgEl.style.stroke = ch.color || '#22d3ee';
        this.chargeLabelEl.textContent = ch.label || '';
      }
    }
  }

  destroy() {
    if (this._renderRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._renderRafId);
      this._renderRafId = null;
    }
    this.closeContextMenu();
    this._stopScroll();
    this._endHoldIfActive();
    this._clearHover();
    this.aimAssist.destroy();
    if (this._toastTimer) clearTimeout(this._toastTimer);
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onKeyDown);
    }
    this.el?.remove();
    this.ctxMenuEl?.remove();
    this.toastEl?.remove();
    this.el = null;
  }

  mapCameraToViewportNorm(rawX, rawY) {
    return mapCameraPointToNorm(
      rawX,
      rawY,
      this.config.activeRegionMargin ?? DEFAULT_CURSOR_CONFIG.activeRegionMargin
    );
  }

  getScreenCoords() {
    const vw = Math.max(1, window.innerWidth || 1);
    const vh = Math.max(1, window.innerHeight || 1);
    const nx = safeNorm(this.normX, 0.5);
    const ny = safeNorm(this.normY, 0.5);
    const x = clamp(Math.round(nx * vw), 0, Math.max(0, vw - 1));
    const y = clamp(Math.round(ny * vh), 0, Math.max(0, vh - 1));
    return { x, y };
  }

  getExactScreenCoords() {
    const vw = Math.max(1, window.innerWidth || 1);
    const vh = Math.max(1, window.innerHeight || 1);
    const nx = safeNorm(this.normX, 0.5);
    const ny = safeNorm(this.normY, 0.5);
    const x = clamp(nx * vw, 0, Math.max(0, vw - 1));
    const y = clamp(ny * vh, 0, Math.max(0, vh - 1));
    return { x, y };
  }

  getAssistInfo() {
    return {
      active: this.assistActive,
      lockedTarget: this.lastLockedTarget,
      lockedLabel: this.lastLockedTarget ? describeTargetSafe(this.lastLockedTarget) : null,
    };
  }

  /**
   * Called each frame when a pointer hand IS detected.
   * Accepts either raw camera `tip` (demo mode) or pre-smoothed `preSmoothedNorm`
   * (Chrome extension offscreen mode, avoiding double-filtering!).
   */
  update({
    tip = null,
    preSmoothedNorm = null,
    preMappedNorm = null,
    gesture,
    rawGesture,
    gestureChanged,
    timestampMs,
  }) {
    const reentered = !this.handPresent;
    this.handPresent = true;
    this.lastHandSeenTime = timestampMs;

    const minCutoff = this.config.smoothMinCutoff ?? DEFAULT_CURSOR_CONFIG.smoothMinCutoff;
    const beta = this.config.smoothBeta ?? DEFAULT_CURSOR_CONFIG.smoothBeta;
    const dCutoff = this.config.smoothDCutoff ?? DEFAULT_CURSOR_CONFIG.smoothDCutoff;
    const predictionMs = this.config.predictionMs ?? DEFAULT_CURSOR_CONFIG.predictionMs;

    const validTip =
      tip && Number.isFinite(tip.x) && Number.isFinite(tip.y) ? tip : null;
    const validPreSmoothed =
      preSmoothedNorm &&
      Number.isFinite(preSmoothedNorm.x) &&
      Number.isFinite(preSmoothedNorm.y)
        ? { x: clamp(preSmoothedNorm.x, 0, 1), y: clamp(preSmoothedNorm.y, 0, 1) }
        : null;
    const validPreMapped =
      preMappedNorm &&
      Number.isFinite(preMappedNorm.x) &&
      Number.isFinite(preMappedNorm.y)
        ? { x: clamp(preMappedNorm.x, 0, 1), y: clamp(preMappedNorm.y, 0, 1) }
        : null;

    const mapped = validPreMapped
      ? validPreMapped
      : validTip
        ? this.mapCameraToViewportNorm(validTip.x, validTip.y)
        : validPreSmoothed || { x: safeNorm(this.rawNormX, 0.5), y: safeNorm(this.rawNormY, 0.5) };

    if (reentered) {
      this.filterX.reset(this.rawNormX, timestampMs);
      this.filterY.reset(this.rawNormY, timestampMs);
      this.prevRawPx = null;
      this.prevRawPy = null;
      this.prevRawTimeMs = null;
      this.aimAssist.reset(this.normX * window.innerWidth, this.normY * window.innerHeight);
    }

    if (gestureChanged && this.isHolding && gesture !== GESTURES.HOLD) {
      this._endHoldIfActive();
    }
    if (gesture !== GESTURES.HOLD) {
      this.isAnnotatingHold = false;
    }

    if (this.scrollDirection && !isScrollGesture(gesture)) {
      this._stopScroll();
    }

    if (!isTabSwitchGesture(gesture)) {
      this._tabGestureDir = null;
      this._tabGestureEnteredAt = 0;
      this._tabGestureRepeating = false;
    }

    this.state = gesture;

    if (gesture === GESTURES.POINT) {
      if (rawGesture === GESTURES.POINT) {
        if (gestureChanged) {
          const resetSrc = validPreSmoothed || mapped;
          this.filterX.reset(resetSrc.x, timestampMs);
          this.filterY.reset(resetSrc.y, timestampMs);
          this.prevRawPx = resetSrc.x * window.innerWidth;
          this.prevRawPy = resetSrc.y * window.innerHeight;
          this.prevRawTimeMs = timestampMs;
          this.aimAssist.reset(this.prevRawPx, this.prevRawPy);
        }

        if (validPreSmoothed) {
          this.rawNormX = clamp(validPreSmoothed.x, 0, 1);
          this.rawNormY = clamp(validPreSmoothed.y, 0, 1);
        } else {
          const fx = this.filterX.filter(mapped.x, timestampMs, minCutoff, beta, dCutoff);
          const fy = this.filterY.filter(mapped.y, timestampMs, minCutoff, beta, dCutoff);
          this.rawNormX = applyVelocityPrediction(fx, this.filterX.getVelocity(), predictionMs);
          this.rawNormY = applyVelocityPrediction(fy, this.filterY.getVelocity(), predictionMs);
        }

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

        // Disable Aim Assist while annotating or while custom context menu is open
        if (this.annotationActive || this.ctxMenuOpen) {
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
        this.normX = this.lastPointNorm.x;
        this.normY = this.lastPointNorm.y;
        this._renderCursor(true, false);
      }
      return;
    }

    if (gesture === GESTURES.CLICK) {
      this.normX = this.lastPointNorm.x;
      this.normY = this.lastPointNorm.y;
      this._renderCursor(true, false);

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

    if (gesture === GESTURES.RIGHT_CLICK) {
      // Freeze at last stable POINT position (raising pinky shifts index tip)
      this.normX = this.lastPointNorm.x;
      this.normY = this.lastPointNorm.y;
      this._renderCursor(true, false);

      if (this.annotationActive) return;

      if (gestureChanged) {
        const cooldown =
          this.config.rightClickCooldownMs ?? DEFAULT_CURSOR_CONFIG.rightClickCooldownMs;
        if (timestampMs - this.lastRightClickTime >= cooldown) {
          this.lastRightClickTime = timestampMs;
          this._triggerRightClick();
        }
      }
      return;
    }

    if (gesture === GESTURES.HOLD) {
      if (this.annotationActive) {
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
          this.normX = this.lastPointNorm.x;
          this.normY = this.lastPointNorm.y;
          this._renderCursor(true, false);
        }
        return;
      }

      if (gestureChanged || !this.isHolding) {
        this.closeContextMenu();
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
      this.closeContextMenu();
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

    if (isTabSwitchGesture(gesture)) {
      this.closeContextMenu();
      // Freeze cursor at last POINT position while switching tabs
      this.normX = this.lastPointNorm.x;
      this.normY = this.lastPointNorm.y;
      this.assistActive = false;
      this.aimAssist.clearVisualHighlight();
      this._renderCursor(true, false);

      // Local callback handling (standalone demo); in Chrome extension the service worker
      // drives tab switching directly so it also works on chrome:// tabs.
      if (this.onTabSwitch) {
        const enabled = this.config.tabSwitchEnabled !== false;
        const disabledInAnn = this.config.tabSwitchDisabledInAnnotate !== false;
        if (enabled && !(this.annotationActive && disabledInAnn)) {
          const baseDir = gesture === GESTURES.THUMB_RIGHT ? 'next' : 'prev';
          const effectiveDir = this.config.tabSwitchSwapDirection
            ? baseDir === 'next'
              ? 'prev'
              : 'next'
            : baseDir;
          const holdDelayMs = Math.max(200, Number(this.config.tabSwitchHoldDelayMs) || 1000);
          const repeatMs = Math.max(200, Number(this.config.tabSwitchRepeatMs) || 800);
          const cooldownMs = Math.max(100, Number(this.config.tabSwitchCooldownMs) || 600);

          let shouldFire = false;
          let isRepeat = false;

          if (this._tabGestureDir !== gesture) {
            this._tabGestureDir = gesture;
            this._tabGestureEnteredAt = timestampMs;
            this._tabGestureRepeating = false;
            if (timestampMs - this._tabGestureLastFireAt >= cooldownMs) {
              shouldFire = true;
            }
          } else if (!this._tabGestureRepeating) {
            if (
              timestampMs - this._tabGestureEnteredAt >= holdDelayMs &&
              timestampMs - this._tabGestureLastFireAt >= cooldownMs
            ) {
              this._tabGestureRepeating = true;
              shouldFire = true;
              isRepeat = true;
            }
          } else if (timestampMs - this._tabGestureLastFireAt >= Math.max(cooldownMs, repeatMs)) {
            shouldFire = true;
            isRepeat = true;
          }

          if (shouldFire) {
            this._tabGestureLastFireAt = timestampMs;
            this.onTabSwitch({ direction: effectiveDir, gesture, repeat: isRepeat });
          }
        }
      }
      return;
    }

    // IDLE / OPEN_PALM / FIST / OK_SIGN
    this.assistActive = false;
    this.aimAssist.clearVisualHighlight();
    this._renderCursor(true, false);
  }

  /**
   * Immediately position and display the virtual cursor on a newly activated tab
   * at the exact same relative position without requiring a POINT gesture first.
   */
  setPositionFromHandoff(normX, normY, gesture = GESTURES.IDLE, timestampMs = performance.now()) {
    const nx = safeNorm(normX, 0.5);
    const ny = safeNorm(normY, 0.5);
    this.normX = nx;
    this.normY = ny;
    this.rawNormX = nx;
    this.rawNormY = ny;
    this.lastPointNorm = { x: nx, y: ny };
    this.handPresent = true;
    this.lastHandSeenTime = timestampMs;
    this.state = gesture || GESTURES.IDLE;
    this.assistActive = false;
    this.lastLockedTarget = null;
    this.filterX.reset(nx, timestampMs);
    this.filterY.reset(ny, timestampMs);
    const vw = Math.max(1, window.innerWidth || 1);
    const vh = Math.max(1, window.innerHeight || 1);
    this.prevRawPx = nx * vw;
    this.prevRawPy = ny * vh;
    this.prevRawTimeMs = timestampMs;
    this.aimAssist.reset(this.prevRawPx, this.prevRawPy);
    this._renderCursor(true, false);
  }

  updateNoHand(timestampMs) {
    const baseHideDelay = this.config.noHandHideDelayMs ?? DEFAULT_CURSOR_CONFIG.noHandHideDelayMs;
    const edgeHideDelay =
      this.config.edgeNoHandHideDelayMs ?? DEFAULT_CURSOR_CONFIG.edgeNoHandHideDelayMs;
    const isNearEdge =
      this.normX <= 0.04 || this.normX >= 0.96 || this.normY <= 0.04 || this.normY >= 0.96;
    const hideDelay = isNearEdge ? Math.max(baseHideDelay, edgeHideDelay) : baseHideDelay;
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
    this.closeContextMenu();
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
    this._desiredVisible = Boolean(visible);
    this._desiredDimmed = Boolean(dimmed);
    this._renderDirty = true;

    if (typeof requestAnimationFrame === 'function') {
      if (this._renderRafId === null) {
        this._renderRafId = requestAnimationFrame(this._flushRender);
      }
    } else {
      this._flushRender(performance.now());
    }
  }

  _flushRender = (rafNow) => {
    this._renderRafId = null;
    if (!this.el || !this._renderDirty) return;
    this._renderDirty = false;

    const { x, y } = this.getScreenCoords();
    if (x !== this._lastRenderedX || y !== this._lastRenderedY) {
      this._lastRenderedX = x;
      this._lastRenderedY = y;
      this.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }

    if (this._lastRenderedState !== this.state) {
      this._lastRenderedState = this.state;
      this.el.dataset.state = this.state;
    }

    const visStr = this._desiredVisible ? 'true' : 'false';
    if (this._lastRenderedVisible !== visStr) {
      this._lastRenderedVisible = visStr;
      this.el.dataset.visible = visStr;
    }

    const dimStr = this._desiredDimmed ? 'true' : 'false';
    if (this._lastRenderedDimmed !== dimStr) {
      this._lastRenderedDimmed = dimStr;
      this.el.dataset.dimmed = dimStr;
    }

    const assistStr = this.assistActive ? 'true' : 'false';
    if (this._lastRenderedAssist !== assistStr) {
      this._lastRenderedAssist = assistStr;
      this.el.dataset.assist = assistStr;
    }

    this._renderAnnotationVisuals();

    if (this.scrollBadgeEl) {
      const swapDir = Boolean(this.config.tabSwitchSwapDirection);
      const badge =
        this.state === GESTURES.THUMB_UP
          ? '▲'
          : this.state === GESTURES.THUMB_DOWN
            ? '▼'
            : this.state === GESTURES.THUMB_RIGHT
              ? swapDir
                ? '←'
                : '→'
              : this.state === GESTURES.THUMB_LEFT
                ? swapDir
                  ? '→'
                  : '←'
                : '';
      if (this._lastRenderedScrollBadge !== badge) {
        this._lastRenderedScrollBadge = badge;
        this.scrollBadgeEl.textContent = badge;
      }
    }

    if (this.onPaint) {
      this.onPaint(rafNow);
    }
  };

  _playRipple(isRight = false) {
    if (!this.rippleEl) return;
    if (typeof this.rippleEl.animate === 'function') {
      this.rippleEl.style.borderColor = isRight ? '#e879f9' : '#22d3ee';
      this.rippleEl.animate(
        [
          { transform: 'scale(0.55)', opacity: 0.95 },
          { transform: 'scale(2.4)', opacity: 0 },
        ],
        { duration: 420, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'forwards' }
      );
      return;
    }
    this.rippleEl.classList.remove('is-rippling', 'is-right-rippling');
    requestAnimationFrame(() => {
      if (this.rippleEl) {
        this.rippleEl.classList.add(isRight ? 'is-right-rippling' : 'is-rippling');
      }
    });
  }

  _resolvePoint(x, y) {
    // Always pass Shadow DOM root when available so the pointer hand can operate
    // both the custom context menu and the in-page collapsible control chip.
    return resolveElementAtPoint(x, y, this.root || null);
  }

  _resolveActionTarget() {
    const { x, y } = this.getScreenCoords();

    // Always check interactive Shadow DOM controls first (context menu, control chip, toolbar)
    if (this.root) {
      const shadowHit = resolveElementAtPoint(x, y, this.root);
      if (shadowHit.inShadowMenu) {
        return {
          target: shadowHit.target,
          x: shadowHit.clientX,
          y: shadowHit.clientY,
          view: shadowHit.view,
          assisted: false,
          inShadowMenu: true,
        };
      }
    }

    if (this.ctxMenuOpen) {
      const hit = resolveElementAtPoint(x, y, this.root);
      return {
        target: hit.target,
        x: hit.clientX,
        y: hit.clientY,
        view: hit.view,
        assisted: false,
        inShadowMenu: hit.inShadowMenu,
      };
    }

    const locked = this.lastLockedTarget;
    if (locked && locked.isConnected && typeof locked.getBoundingClientRect === 'function') {
      const rect = locked.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const clampedX = Math.round(clamp(x, rect.left + 1, rect.right - 1));
        const clampedY = Math.round(clamp(y, rect.top + 1, rect.bottom - 1));
        return {
          target: locked,
          x: clampedX,
          y: clampedY,
          view: window,
          assisted: true,
          inShadowMenu: false,
        };
      }
    }

    const hit = resolveElementAtPoint(x, y, null);
    return {
      target: hit.target,
      x: hit.clientX,
      y: hit.clientY,
      view: hit.view,
      assisted: false,
      inShadowMenu: false,
    };
  }

  _clearHover() {
    this._lastHoverX = null;
    this._lastHoverY = null;
    if (!this.hoveredElement) return;
    const { x, y } = this.getScreenCoords();
    this.dispatcher.updateHover(this.hoveredElement, null, x, y, { isHolding: this.isHolding });
    this.hoveredElement = null;
  }

  _dispatchMove(timestampMs) {
    const { x, y } = this.getScreenCoords();

    // Throttle elementFromPoint + hover/move dispatch to ~30 Hz AND > 2px movement
    const movedEnough =
      this._lastHoverX === null ||
      Math.hypot(x - this._lastHoverX, y - this._lastHoverY) > 2;
    const intervalElapsed = timestampMs - this._lastHoverDispatchMs >= 33;

    if (!movedEnough || !intervalElapsed) {
      return;
    }

    this._lastHoverDispatchMs = timestampMs;
    this._lastHoverX = x;
    this._lastHoverY = y;

    const hit = this._resolvePoint(x, y);

    if (hit.target !== this.hoveredElement) {
      this.dispatcher.updateHover(this.hoveredElement, hit.target, hit.clientX, hit.clientY, {
        view: hit.view,
        isHolding: this.isHolding,
      });
      this.hoveredElement = hit.target;
    }

    this.dispatcher.move(hit.target, hit.clientX, hit.clientY, {
      view: hit.view,
      isHolding: this.isHolding,
    });

    if (this.onEvent && timestampMs - this.lastMoveLogTime >= 650) {
      this.lastMoveLogTime = timestampMs;
      this.onEvent({
        type: 'move',
        x,
        y,
        target: describeTargetSafe(hit.target),
        detail: this.isHolding ? 'dragging' : this.assistActive ? 'assisted' : 'pointing',
      });
    }
  }

  _triggerClick() {
    const { target, x, y, view, assisted, inShadowMenu } = this._resolveActionTarget();

    // Clicking outside an open custom context menu dismisses it
    if (this.ctxMenuOpen && !inShadowMenu) {
      this.closeContextMenu();
    }

    if (target !== this.hoveredElement) {
      this.dispatcher.updateHover(this.hoveredElement, target, x, y, { view });
      this.hoveredElement = target;
    }

    this._playRipple(false);
    this.dispatcher.leftClick(target, x, y, { view });

    if (this.onEvent) {
      this.onEvent({
        type: 'click',
        x,
        y,
        target: describeTargetSafe(target),
        detail: assisted ? 'aim-assisted' : undefined,
      });
    }
  }

  _triggerRightClick() {
    this.closeContextMenu();
    const { target, x, y, view, assisted } = this._resolveActionTarget();

    if (target !== this.hoveredElement) {
      this.dispatcher.updateHover(this.hoveredElement, target, x, y, { view });
      this.hoveredElement = target;
    }

    this._playRipple(true);
    const { defaultPrevented } = this.dispatcher.rightClick(target, x, y, { view });

    // If the page did NOT handle contextmenu itself, open Air Mouse's custom Shadow DOM menu
    if (!defaultPrevented) {
      const screenPos = this.getScreenCoords();
      this._openContextMenu(screenPos.x, screenPos.y, target);
    }

    if (this.onEvent) {
      this.onEvent({
        type: 'right click',
        x,
        y,
        target: describeTargetSafe(target),
        detail: defaultPrevented
          ? 'page handled'
          : assisted
            ? 'custom menu (aim-assisted)'
            : 'custom menu',
      });
    }
  }

  // --- Custom Context Menu (Shadow DOM isolated, controlled by Air Mouse POINT + CLICK) ---

  _openContextMenu(x, y, target) {
    if (!this.ctxMenuEl) return;

    const linkEl = typeof target?.closest === 'function' ? target.closest('a[href]') : null;
    const linkHref = linkEl?.href || null;

    // Privacy: never copy text when focused/right-clicked on a password field
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const inPassword = isPasswordField(target) || isPasswordField(activeEl);
    const selectedText = !inPassword && typeof window.getSelection === 'function'
      ? window.getSelection()?.toString() || ''
      : '';

    const items = [
      {
        label: 'Back',
        action: () => {
          this.closeContextMenu();
          window.history.back();
        },
      },
      {
        label: 'Forward',
        action: () => {
          this.closeContextMenu();
          window.history.forward();
        },
      },
      {
        label: 'Reload',
        action: () => {
          this.closeContextMenu();
          window.location.reload();
        },
      },
    ];

    if (selectedText.trim().length > 0) {
      items.push({
        label: 'Copy selected text',
        action: async () => {
          this.closeContextMenu();
          await this._copyTextSafely(selectedText);
        },
      });
    }

    if (linkHref && /^https?:\/\//i.test(linkHref)) {
      items.push({
        label: 'Open link in new tab',
        action: () => {
          this.closeContextMenu();
          if (this.onOpenLink) {
            this.onOpenLink(linkHref);
            this.showToast('Opened link in new tab');
          } else {
            const opened = window.open(linkHref, '_blank', 'noopener,noreferrer');
            if (!opened) {
              this.showToast('This page needs a real click (pop-up blocked)', 'warn');
            }
          }
        },
      });
    }

    items.push({
      label: 'Cancel',
      cancel: true,
      action: () => this.closeContextMenu(),
    });

    this.ctxMenuEl.innerHTML = '';
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = item.cancel
        ? 'air-mouse-ctx-item air-mouse-ctx-item--cancel'
        : 'air-mouse-ctx-item';
      btn.textContent = item.label;
      btn.dataset.airMenuInteractive = 'true';
      btn.dataset.targetName = `Menu: ${item.label}`;
      btn.addEventListener('click', (e) => {
        if (!e.isTrusted) e.stopPropagation();
        item.action();
      });
      this.ctxMenuEl.appendChild(btn);
    }

    this.ctxMenuEl.hidden = false;
    this.ctxMenuOpen = true;

    // Clamp menu position inside viewport
    const menuW = this.ctxMenuEl.offsetWidth || 205;
    const menuH = this.ctxMenuEl.offsetHeight || items.length * 38 + 16;
    const clampedX = Math.max(8, Math.min(window.innerWidth - menuW - 8, x));
    const clampedY = Math.max(8, Math.min(window.innerHeight - menuH - 8, y));
    this.ctxMenuEl.style.left = `${clampedX}px`;
    this.ctxMenuEl.style.top = `${clampedY}px`;
  }

  closeContextMenu() {
    if (!this.ctxMenuOpen || !this.ctxMenuEl) return;
    this.ctxMenuOpen = false;
    this.ctxMenuEl.hidden = true;
    this.ctxMenuEl.innerHTML = '';
  }

  async _copyTextSafely(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        this.showToast('Copied to clipboard');
        return;
      }
    } catch {
      // Fall through to execCommand fallback
    }

    try {
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
      if (ok) {
        this.showToast('Copied to clipboard');
        return;
      }
    } catch {
      // Fall through to warning toast
    }

    this.showToast('This page needs a real click (clipboard access blocked)', 'warn');
  }

  _startHold() {
    const { target, x, y, view, assisted } = this._resolveActionTarget();

    this.isHolding = true;
    this.pressedElement = target;
    if (target !== this.hoveredElement) {
      this.dispatcher.updateHover(this.hoveredElement, target, x, y, { view, isHolding: true });
      this.hoveredElement = target;
    }

    this.dispatcher.holdStart(target, x, y, { view });

    if (this.onEvent) {
      this.onEvent({
        type: 'hold start',
        x,
        y,
        target: describeTargetSafe(target),
        detail: assisted ? 'aim-assisted' : undefined,
      });
    }
  }

  _endHoldIfActive() {
    if (!this.isHolding) return;
    const { x, y } = this.getScreenCoords();
    const hit = this._resolvePoint(x, y);

    this.isHolding = false;
    if (this.pressedElement?.dataset) {
      delete this.pressedElement.dataset.airActive;
    }
    this.pressedElement = null;

    this.dispatcher.holdEnd(hit.target, hit.clientX, hit.clientY, { view: hit.view });

    if (this.onEvent) {
      this.onEvent({
        type: 'hold end',
        x,
        y,
        target: describeTargetSafe(hit.target),
      });
    }
  }

  _startScroll(direction, timestampMs) {
    this.scrollDirection = direction;
    this.scrollStartTime = timestampMs;
    this.scrollLastTick = timestampMs;
    this.scrollRemainder = 0;
    this.scrollTotalPx = 0;
    this.scrollLastLogTime = timestampMs;

    const { x, y } = this.getScreenCoords();
    const hit = this._resolvePoint(x, y);
    const container = findScrollableContainer(hit.target, direction);
    this.scrollTargetLabel = describeTargetSafe(container);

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
    const ease = p * p * (3 - 2 * p);
    const speedPxPerSec = baseSpeed + (maxSpeed - baseSpeed) * ease;

    const sign = this.scrollDirection === 'up' ? -1 : 1;
    const rawDelta = sign * speedPxPerSec * dtSec + this.scrollRemainder;
    const step = Math.trunc(rawDelta);
    this.scrollRemainder = rawDelta - step;

    if (step !== 0) {
      const { x, y } = this.getScreenCoords();
      const hit = this._resolvePoint(x, y);
      const container = findScrollableContainer(hit.target, this.scrollDirection);
      this.scrollTargetLabel = describeTargetSafe(container);

      this.dispatcher.scroll(container, step);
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

