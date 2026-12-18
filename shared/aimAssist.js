/**
 * shared/aimAssist.js — Three-layer magnetic aim assist for shaky hand-tracked cursors.
 *
 * Reused identically in the standalone demo and the Chrome extension content script.
 * Ignores hidden/disabled elements, the Air Mouse Shadow DOM host, and never reads
 * any input/password field values.
 */

export const DEFAULT_AIM_ASSIST_CONFIG = Object.freeze({
  aimAssistEnabled: true,
  aimAssistSlowdownEnabled: true,
  aimAssistSnapEnabled: true,
  aimAssistVisualEnabled: true,
  aimAssistRadius: 60,
  aimAssistSnapStrength: 0.55,
  aimAssistSlowdownFactor: 0.4,
  aimAssistSlowdownMargin: 12,
  aimAssistHysteresis: 1.5,
  aimAssistFastSpeedThreshold: 650,
  aimAssistScanIntervalMs: 1200,
});

const ASSIST_STYLE_ID = 'air-mouse-aim-assist-styles';
const MAX_CACHED_TARGETS = 250;
const MUTATION_DEBOUNCE_MS = 250;
const VIEWPORT_DEBOUNCE_MS = 150;

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[onclick]',
  'summary',
  'label[for]',
].join(',');

function ensureAssistStyles() {
  if (typeof document === 'undefined' || !document.head) return;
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

function distToRect(px, py, rect) {
  const dx = px < rect.left ? rect.left - px : px > rect.right ? px - rect.right : 0;
  const dy = py < rect.top ? rect.top - py : py > rect.bottom ? py - rect.bottom : 0;
  return Math.hypot(dx, dy);
}

export class AimAssist {
  constructor(config = {}) {
    this.config = config;
    this.targets = [];
    this.lastScanTime = -Infinity;
    this.dirty = true;

    this.assistedX = null;
    this.assistedY = null;
    this.lockedEl = null;
    this.highlightedEl = null;
    this.suspended = false;

    this._mutationObserver = null;
    this._scanTimer = null;
    this._debounceTimer = null;
    this._idleHandle = null;
    this._onViewportChange = () => {
      if (!this.suspended) this._scheduleRefresh(VIEWPORT_DEBOUNCE_MS);
    };

    ensureAssistStyles();
    this._startWatchers();
  }

  _scheduleRefresh(delayMs = MUTATION_DEBOUNCE_MS) {
    if (this.suspended || typeof window === 'undefined') return;
    this.dirty = true;
    if (this._debounceTimer !== null) return;
    this._debounceTimer = window.setTimeout(() => {
      this._debounceTimer = null;
      if (this.suspended || !this.dirty) return;
      if (typeof window.requestIdleCallback === 'function') {
        if (this._idleHandle !== null) return;
        this._idleHandle = window.requestIdleCallback(
          () => {
            this._idleHandle = null;
            if (!this.suspended) this.refreshTargets();
          },
          { timeout: 250 }
        );
      } else {
        this.refreshTargets();
      }
    }, delayMs);
  }

  _startWatchers() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const intervalMs = Math.max(
      400,
      this.config.aimAssistScanIntervalMs ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistScanIntervalMs
    );

    // Periodic background refresh (never blocks cursor frames)
    this._scanTimer = window.setInterval(() => {
      if (!this.suspended) this._scheduleRefresh(0);
    }, intervalMs);

    window.addEventListener('scroll', this._onViewportChange, { passive: true, capture: true });
    window.addEventListener('resize', this._onViewportChange, { passive: true });

    if (typeof MutationObserver !== 'undefined' && document.body) {
      this._mutationObserver = new MutationObserver((mutations) => {
        if (this.suspended) return;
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
            (m.target.classList?.contains('air-mouse-cursor') ||
              m.target.id === 'air-mouse-extension-root')
          ) {
            continue;
          }
          this._scheduleRefresh(MUTATION_DEBOUNCE_MS);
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

    // Initial async cache population
    this._scheduleRefresh(50);
  }

  destroy() {
    this.clearVisualHighlight();
    if (this._scanTimer !== null) {
      clearInterval(this._scanTimer);
      this._scanTimer = null;
    }
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (this._idleHandle !== null && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(this._idleHandle);
      this._idleHandle = null;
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

  setSuspended(suspended) {
    const next = Boolean(suspended);
    if (next === this.suspended) return;
    this.suspended = next;
    if (next) {
      this.reset();
    } else {
      this._scheduleRefresh(50);
    }
  }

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
    const candidates = [];

    // Query ONLY semantic interactive elements (never scan all divs/spans)
    const nodes = document.querySelectorAll(INTERACTIVE_SELECTOR);
    for (let i = 0; i < nodes.length && candidates.length < MAX_CACHED_TARGETS; i++) {
      const el = nodes[i];
      if (!el || el.id === 'air-mouse-extension-root') continue;
      if (el.disabled === true) continue;
      if (el.getAttribute?.('aria-disabled') === 'true') continue;
      if (el.getAttribute?.('aria-hidden') === 'true') continue;

      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;
      if (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0 || rect.top >= vh) continue;
      if (rect.width > vw * 0.65 && rect.height > vh * 0.45) continue;

      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.pointerEvents === 'none' ||
        style.opacity === '0'
      ) {
        continue;
      }

      candidates.push({
        el,
        rect,
        cx: rect.left + rect.width / 2,
        cy: rect.top + rect.height / 2,
      });
    }

    this.targets = candidates;
    return this.targets;
  }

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
      !this.suspended &&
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

    // Never scan DOM synchronously on cursor frames! Targets are refreshed on a
    // background timer & debounced MutationObserver; if still dirty, schedule async.
    if (this.dirty) {
      this._scheduleRefresh(80);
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
    const speedAllowance = clamp(
      1 - (rawSpeed - fastThreshold * 0.55) / (fastThreshold * 0.45),
      0,
      1
    );

    const movingDirX = rawDist > 0.5 ? rawDx / rawDist : 0;
    const movingDirY = rawDist > 0.5 ? rawDy / rawDist : 0;

    let frictionTarget = null;
    let bestFrictionDist = Infinity;
    for (const t of this.targets) {
      const edgeDist = distToRect(rawX, rawY, t.rect);
      if (edgeDist <= slowdownMargin && edgeDist < bestFrictionDist) {
        bestFrictionDist = edgeDist;
        frictionTarget = t;
      }
    }

    let lockedRecord = null;
    if (snapEnabled && !isFast && snapStrength > 0) {
      const releaseRadius = radius * hysteresis;

      if (this.lockedEl) {
        const existing = this.targets.find((t) => t.el === this.lockedEl) || null;
        if (existing) {
          const edgeDist = distToRect(rawX, rawY, existing.rect);
          if (edgeDist <= releaseRadius) {
            const directHitOther = this.targets.find(
              (t) => t.el !== existing.el && distToRect(rawX, rawY, t.rect) === 0
            );
            lockedRecord = directHitOther && edgeDist > 0 ? directHitOther : existing;
          }
        }
      }

      if (!lockedRecord) {
        let bestScore = Infinity;
        for (const t of this.targets) {
          const edgeDist = distToRect(rawX, rawY, t.rect);
          if (edgeDist > radius) continue;

          const centerDist = Math.hypot(t.cx - rawX, t.cy - rawY);
          let score = edgeDist * 0.75 + centerDist * 0.25;

          if (rawDist > 0.5 && centerDist > 1) {
            const toX = (t.cx - rawX) / centerDist;
            const toY = (t.cy - rawY) / centerDist;
            const alignment = movingDirX * toX + movingDirY * toY;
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

    const isSlowed = Boolean(slowdownEnabled && frictionTarget && !isFast);
    const isSnapped = Boolean(snapEnabled && lockedRecord && !isFast && snapStrength > 0);

    let nextX;
    let nextY;

    if (isFast) {
      nextX = rawX;
      nextY = rawY;
    } else {
      if (isSlowed) {
        const slowedX = this.assistedX + rawDx * slowdownFactor;
        const slowedY = this.assistedY + rawDy * slowdownFactor;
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
        nextX = lerp(this.assistedX, rawX, 0.42);
        nextY = lerp(this.assistedY, rawY, 0.42);
      }

      if (isSnapped && lockedRecord) {
        const edgeDist = distToRect(rawX, rawY, lockedRecord.rect);
        const maxRange = Math.max(1, radius * hysteresis);
        const proximity = clamp(1 - edgeDist / maxRange, 0, 1);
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

