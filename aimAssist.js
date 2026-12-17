/**
 * aimAssist.js — Three-layer magnetic aim assist for shaky hand-tracked cursors.
 *
 * Called from cursor.js right after One Euro smoothing:
 *   1. Target Detection: periodically (~200 ms) + on DOM mutations scans visible,
 *      enabled interactive elements on screen and caches their bounding boxes.
 *   2. Slowdown ("Friction"): dampens cursor delta inside / near a target so it
 *      feels sticky and easy to stop on.
 *   3. Magnetic Snap + Hysteresis: gently pulls a slow-moving cursor toward the
 *      nearest (and direction-aligned) target center, holding lock up to 1.5x
 *      radius before releasing to avoid neighbour jitter. Fast deliberate motion
 *      always overrides the pull, and the raw hand position stays source of truth.
 *
 * Self-contained with its own scoped highlight CSS so it drops directly into a
 * Chrome extension content script alongside cursor.js.
 */

export const DEFAULT_AIM_ASSIST_CONFIG = Object.freeze({
  // Master switch
  aimAssistEnabled: true,
  // Individually toggleable layers
  aimAssistSlowdownEnabled: true,
  aimAssistSnapEnabled: true,
  aimAssistVisualEnabled: true,
  // Snap capture radius in CSS pixels
  aimAssistRadius: 60,
  // Magnetic pull strength (0 = off, 1 = strong snap toward center)
  aimAssistSnapStrength: 0.55,
  // Movement delta multiplier inside target friction zone (0.3–0.5 = sticky)
  aimAssistSlowdownFactor: 0.4,
  // Margin (px) around target box where friction begins
  aimAssistSlowdownMargin: 12,
  // Hysteresis multiplier: once locked, raw cursor must move > radius * hysteresis to release
  aimAssistHysteresis: 1.5,
  // Raw cursor speed (px/sec) above which snap/friction yield to deliberate movement
  aimAssistFastSpeedThreshold: 650,
  // Target scan refresh interval (ms)
  aimAssistScanIntervalMs: 200,
});

const ASSIST_STYLE_ID = 'air-mouse-aim-assist-styles';

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'select',
  'textarea',
  '[role="button"]',
  '[onclick]',
  'label',
].join(',');

function ensureAssistStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(ASSIST_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = ASSIST_STYLE_ID;
  style.textContent = `
    [data-air-assist-target="true"] {
      outline: 2px solid rgba(56, 189, 248, 0.92) !important;
      outline-offset: 3px !important;
      box-shadow: 0 0 0 5px rgba(56, 189, 248, 0.22), 0 0 18px rgba(34, 211, 238, 0.4) !important;
      transition: outline-color 110ms ease, box-shadow 110ms ease !important;
    }
  `;
  document.head.appendChild(style);
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Shortest Euclidean distance from point (px, py) to an axis-aligned DOMRect.
 * Returns 0 if the point lies inside the rectangle.
 */
function distToRect(px, py, rect) {
  const dx = px < rect.left ? rect.left - px : px > rect.right ? px - rect.right : 0;
  const dy = py < rect.top ? rect.top - py : py > rect.bottom ? py - rect.bottom : 0;
  return Math.hypot(dx, dy);
}

export class AimAssist {
  /**
   * @param {object} config Shared live-tunable config object
   */
  constructor(config = {}) {
    this.config = config;

    /** @type {Array<{ el: Element, rect: DOMRect, cx: number, cy: number }>} */
    this.targets = [];
    this.lastScanTime = -Infinity;
    this.dirty = true;

    // Assisted cursor state derived from raw hand coordinates
    this.assistedX = null;
    this.assistedY = null;
    this.lockedEl = null;
    this.highlightedEl = null;
    this.suspended = false;

    this._mutationObserver = null;
    this._scanTimer = null;
    this._onViewportChange = () => {
      this.dirty = true;
    };

    ensureAssistStyles();
    this._startWatchers();
  }

  _startWatchers() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const intervalMs =
      this.config.aimAssistScanIntervalMs ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistScanIntervalMs;

    this._scanTimer = window.setInterval(() => {
      if (!this.suspended) this.dirty = true;
    }, intervalMs);

    window.addEventListener('scroll', this._onViewportChange, { passive: true, capture: true });
    window.addEventListener('resize', this._onViewportChange, { passive: true });

    if (typeof MutationObserver !== 'undefined' && document.body) {
      this._mutationObserver = new MutationObserver((mutations) => {
        // Ignore our own highlight attribute mutations so we don't rescan in a loop
        for (const m of mutations) {
          if (
            m.type === 'attributes' &&
            (m.attributeName === 'data-air-assist-target' ||
              m.attributeName === 'data-air-hover' ||
              m.attributeName === 'data-air-active')
          ) {
            continue;
          }
          if (
            m.target instanceof Element &&
            m.target.classList?.contains('air-mouse-cursor')
          ) {
            continue;
          }
          this.dirty = true;
          break;
        }
      });

      this._mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'disabled', 'aria-disabled'],
      });
    }
  }

  destroy() {
    this.clearVisualHighlight();
    if (this._scanTimer !== null) {
      clearInterval(this._scanTimer);
      this._scanTimer = null;
    }
    if (this._mutationObserver) {
      this._mutationObserver.disconnect();
      this._mutationObserver = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('scroll', this._onViewportChange, { capture: true });
      window.removeEventListener('resize', this._onViewportChange);
    }
  }

  /**
   * Hard-suspend aim assist (e.g. during Annotation Mode) without mutating the
   * user's config.aimAssistEnabled preference. Guarantees zero snap, zero friction,
   * zero highlight, and skips DOM target scans until resumed.
   */
  setSuspended(suspended) {
    const next = Boolean(suspended);
    if (next === this.suspended) return;
    this.suspended = next;
    if (next) {
      this.reset();
    } else {
      this.dirty = true;
    }
  }

  /**
   * Scan the DOM for visible, enabled, on-screen interactive targets.
   */
  refreshTargets(now = performance.now()) {
    if (this.suspended) {
      this.targets = [];
      return this.targets;
    }
    this.lastScanTime = now;
    this.dirty = false;

    if (typeof document === 'undefined' || typeof window === 'undefined') {
      this.targets = [];
      return this.targets;
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const seen = new Set();
    const candidates = [];

    const considerElement = (el, requirePointerCheck = false) => {
      if (!el || seen.has(el)) return;
      if (el.closest?.('.air-mouse-cursor')) return;
      if (el.disabled === true) return;
      if (el.getAttribute?.('aria-disabled') === 'true') return;
      if (el.getAttribute?.('aria-hidden') === 'true') return;

      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return;
      // Skip off-screen elements
      if (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0 || rect.top >= vh) return;
      // Skip oversized layout wrappers that shouldn't act as point targets
      if (rect.width > vw * 0.65 && rect.height > vh * 0.45) return;

      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.pointerEvents === 'none' ||
        parseFloat(style.opacity) === 0
      ) {
        return;
      }

      if (requirePointerCheck && style.cursor !== 'pointer') return;

      seen.add(el);
      candidates.push({
        el,
        rect,
        cx: rect.left + rect.width / 2,
        cy: rect.top + rect.height / 2,
      });
    };

    // 1. Standard interactive elements
    document.querySelectorAll(INTERACTIVE_SELECTOR).forEach((el) => considerElement(el, false));

    // 2. Custom elements styled with cursor: pointer (skip text/wrapper children of already-matched targets)
    const allEls = document.body ? document.body.querySelectorAll('div, span, li, article, section, a') : [];
    for (const el of allEls) {
      if (seen.has(el)) continue;
      if (el.parentElement && seen.has(el.parentElement)) continue;
      if (el.closest?.('button, a[href], label, [role="button"]')) continue;
      considerElement(el, true);
    }

    this.targets = candidates;
    return this.targets;
  }

  /**
   * Reset assisted state (e.g., when hand disappears, dragging starts, or scrolling starts).
   */
  reset(rawX = null, rawY = null) {
    this.assistedX = rawX;
    this.assistedY = rawY;
    this.lockedEl = null;
    this.clearVisualHighlight();
  }

  clearVisualHighlight() {
    if (this.highlightedEl && this.highlightedEl.dataset) {
      delete this.highlightedEl.dataset.airAssistTarget;
    }
    this.highlightedEl = null;
  }

  _setVisualHighlight(el) {
    const enabled =
      (this.config.aimAssistEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistEnabled) &&
      (this.config.aimAssistVisualEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistVisualEnabled);

    const next = enabled ? el : null;
    if (next === this.highlightedEl) return;

    this.clearVisualHighlight();
    if (next && next.dataset) {
      next.dataset.airAssistTarget = 'true';
      this.highlightedEl = next;
    }
  }

  /**
   * Compute assisted cursor coordinates from the raw smoothed hand position.
   *
   * Raw coordinates are always kept as the source of truth; the assisted cursor
   * smoothly converges back to raw whenever leaving a target or moving fast.
   *
   * @param {{
   *   rawX: number,
   *   rawY: number,
   *   prevRawX: number,
   *   prevRawY: number,
   *   dtSec: number,
   *   timestampMs: number,
   * }} input
   * @returns {{
   *   x: number,
   *   y: number,
   *   lockedTarget: Element | null,
   *   highlightedTarget: Element | null,
   *   isSlowed: boolean,
   *   isSnapped: boolean,
   *   active: boolean,
   *   rawSpeed: number,
   * }}
   */
  apply({ rawX, rawY, prevRawX, prevRawY, dtSec, timestampMs }) {
    const masterEnabled =
      this.config.aimAssistEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistEnabled;
    const slowdownEnabled =
      this.config.aimAssistSlowdownEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistSlowdownEnabled;
    const snapEnabled =
      this.config.aimAssistSnapEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistSnapEnabled;

    const safeDt = Math.min(0.25, Math.max(1 / 240, dtSec || 1 / 60));
    const rawDx = rawX - prevRawX;
    const rawDy = rawY - prevRawY;
    const rawDist = Math.hypot(rawDx, rawDy);
    const rawSpeed = rawDist / safeDt;

    if (this.suspended || !masterEnabled || (!slowdownEnabled && !snapEnabled)) {
      this.reset(rawX, rawY);
      return {
        x: rawX,
        y: rawY,
        lockedTarget: null,
        highlightedTarget: null,
        isSlowed: false,
        isSnapped: false,
        active: false,
        rawSpeed,
      };
    }

    const scanInterval =
      this.config.aimAssistScanIntervalMs ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistScanIntervalMs;
    if (this.dirty || timestampMs - this.lastScanTime >= scanInterval) {
      this.refreshTargets(timestampMs);
    }

    if (this.assistedX === null || this.assistedY === null) {
      this.assistedX = rawX;
      this.assistedY = rawY;
    }

    const radius = Math.max(
      10,
      this.config.aimAssistRadius ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistRadius
    );
    const snapStrength = clamp(
      this.config.aimAssistSnapStrength ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistSnapStrength,
      0,
      1
    );
    const slowdownFactor = clamp(
      this.config.aimAssistSlowdownFactor ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistSlowdownFactor,
      0.1,
      1
    );
    const slowdownMargin = Math.max(
      0,
      this.config.aimAssistSlowdownMargin ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistSlowdownMargin
    );
    const hysteresis = Math.max(
      1,
      this.config.aimAssistHysteresis ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistHysteresis
    );
    const fastThreshold = Math.max(
      100,
      this.config.aimAssistFastSpeedThreshold ??
        DEFAULT_AIM_ASSIST_CONFIG.aimAssistFastSpeedThreshold
    );

    const isFast = rawSpeed >= fastThreshold;
    // Fade pull smoothly to 0 between 55% and 100% of fastThreshold
    const speedAllowance = clamp(
      1 - (rawSpeed - fastThreshold * 0.55) / (fastThreshold * 0.45),
      0,
      1
    );

    const movingDirX = rawDist > 0.5 ? rawDx / rawDist : 0;
    const movingDirY = rawDist > 0.5 ? rawDy / rawDist : 0;

    // --- Layer 1: Check friction / slowdown zone ---
    let frictionTarget = null;
    let bestFrictionDist = Infinity;
    for (const t of this.targets) {
      const edgeDist = distToRect(rawX, rawY, t.rect);
      if (edgeDist <= slowdownMargin && edgeDist < bestFrictionDist) {
        bestFrictionDist = edgeDist;
        frictionTarget = t;
      }
    }

    // --- Layer 2: Magnetic Snap Target Selection with Hysteresis ---
    let lockedRecord = null;
    if (snapEnabled && !isFast && snapStrength > 0) {
      const releaseRadius = radius * hysteresis;

      // Check if existing lock is still valid within hysteresis radius
      if (this.lockedEl) {
        const existing = this.targets.find((t) => t.el === this.lockedEl) || null;
        if (existing) {
          const edgeDist = distToRect(rawX, rawY, existing.rect);
          if (edgeDist <= releaseRadius) {
            // Allow switching immediately if raw cursor physically entered a different target
            const directHitOther = this.targets.find(
              (t) => t.el !== existing.el && distToRect(rawX, rawY, t.rect) === 0
            );
            lockedRecord = directHitOther && edgeDist > 0 ? directHitOther : existing;
          }
        }
      }

      // If not locked yet, pick best candidate within capture radius
      if (!lockedRecord) {
        let bestScore = Infinity;
        for (const t of this.targets) {
          const edgeDist = distToRect(rawX, rawY, t.rect);
          if (edgeDist > radius) continue;

          const centerDist = Math.hypot(t.cx - rawX, t.cy - rawY);
          let score = edgeDist * 0.75 + centerDist * 0.25;

          // Prefer targets the cursor is actively moving toward
          if (rawDist > 0.5 && centerDist > 1) {
            const toX = (t.cx - rawX) / centerDist;
            const toY = (t.cy - rawY) / centerDist;
            const alignment = movingDirX * toX + movingDirY * toY; // [-1..1]
            // Up to 30% score reduction when moving directly toward target
            score *= 1 - 0.3 * Math.max(0, alignment);
          }

          if (score < bestScore) {
            bestScore = score;
            lockedRecord = t;
          }
        }
      }
    }

    this.lockedEl = lockedRecord ? lockedRecord.el : null;

    // --- Derive assisted coordinates from raw truth ---
    const isSlowed = Boolean(slowdownEnabled && frictionTarget && !isFast);
    const isSnapped = Boolean(snapEnabled && lockedRecord && !isFast && snapStrength > 0);

    let nextX;
    let nextY;

    if (isFast) {
      // Fast deliberate movement immediately overrides pull & catches up to raw
      nextX = rawX;
      nextY = rawY;
    } else {
      // Start from friction-adjusted position (anchored softly to raw so it never gets stuck)
      if (isSlowed) {
        // Slow the movement delta while inside/near the target
        const slowedX = this.assistedX + rawDx * slowdownFactor;
        const slowedY = this.assistedY + rawDy * slowdownFactor;
        // Keep maximum drift from raw bounded within target size + margin so hand stays truth
        const maxDrift = Math.max(24, Math.min(radius, 48));
        const driftX = slowedX - rawX;
        const driftY = slowedY - rawY;
        const drift = Math.hypot(driftX, driftY);
        if (drift > maxDrift) {
          const scale = maxDrift / drift;
          nextX = rawX + driftX * scale;
          nextY = rawY + driftY * scale;
        } else {
          nextX = slowedX;
          nextY = slowedY;
        }
      } else {
        // Outside friction zone: smoothly converge back to exact raw hand coordinates
        nextX = lerp(this.assistedX, rawX, 0.42);
        nextY = lerp(this.assistedY, rawY, 0.42);
      }

      // Apply magnetic pull toward locked target center (scaled by distance & speed)
      if (isSnapped && lockedRecord) {
        const edgeDist = distToRect(rawX, rawY, lockedRecord.rect);
        const maxRange = Math.max(1, radius * hysteresis);
        const proximity = clamp(1 - edgeDist / maxRange, 0, 1);
        // Gentle ease curve: light pull at outer edge, confident centering near target
        const pull = snapStrength * (0.25 + 0.75 * proximity * proximity) * speedAllowance;
        const desiredX = lerp(nextX, lockedRecord.cx, pull);
        const desiredY = lerp(nextY, lockedRecord.cy, pull);
        nextX = lerp(nextX, desiredX, 0.48);
        nextY = lerp(nextY, desiredY, 0.48);
      }
    }

    this.assistedX = nextX;
    this.assistedY = nextY;

    const highlightedTarget = lockedRecord?.el || (isSlowed ? frictionTarget?.el : null) || null;
    this._setVisualHighlight(highlightedTarget);

    return {
      x: nextX,
      y: nextY,
      lockedTarget: this.lockedEl,
      highlightedTarget,
      isSlowed,
      isSnapped,
      active: Boolean(isSlowed || isSnapped),
      rawSpeed,
    };
  }
}

