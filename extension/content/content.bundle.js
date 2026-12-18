(() => {
  // extension/shared/gestures.js
  var GESTURES = Object.freeze({
    IDLE: "IDLE",
    POINT: "POINT",
    CLICK: "CLICK",
    RIGHT_CLICK: "RIGHT_CLICK",
    HOLD: "HOLD",
    THUMB_UP: "THUMB_UP",
    THUMB_DOWN: "THUMB_DOWN",
    OK_SIGN: "OK_SIGN",
    OPEN_PALM: "OPEN_PALM",
    FIST: "FIST",
    THUMB_LEFT: "THUMB_LEFT",
    THUMB_RIGHT: "THUMB_RIGHT"
  });
  var GESTURE_LIST = Object.freeze([
    GESTURES.IDLE,
    GESTURES.POINT,
    GESTURES.CLICK,
    GESTURES.RIGHT_CLICK,
    GESTURES.HOLD,
    GESTURES.THUMB_UP,
    GESTURES.THUMB_DOWN,
    GESTURES.OK_SIGN,
    GESTURES.OPEN_PALM,
    GESTURES.FIST,
    GESTURES.THUMB_LEFT,
    GESTURES.THUMB_RIGHT
  ]);
  var GESTURE_TO_ID = Object.freeze(
    Object.fromEntries(GESTURE_LIST.map((name, idx) => [name, idx]))
  );
  function idToGesture(id) {
    return GESTURE_LIST[id] ?? GESTURES.IDLE;
  }
  var LANDMARK = Object.freeze({
    WRIST: 0,
    THUMB_CMC: 1,
    THUMB_MCP: 2,
    THUMB_IP: 3,
    THUMB_TIP: 4,
    INDEX_MCP: 5,
    INDEX_PIP: 6,
    INDEX_DIP: 7,
    INDEX_TIP: 8,
    MIDDLE_MCP: 9,
    MIDDLE_PIP: 10,
    MIDDLE_DIP: 11,
    MIDDLE_TIP: 12,
    RING_MCP: 13,
    RING_PIP: 14,
    RING_DIP: 15,
    RING_TIP: 16,
    PINKY_MCP: 17,
    PINKY_PIP: 18,
    PINKY_DIP: 19,
    PINKY_TIP: 20
  });
  var DEFAULT_GESTURE_CONFIG = Object.freeze({
    // Required relative margin: dist(wrist, tip) > dist(wrist, pip) * (1 + margin)
    fingerExtensionMargin: 0.08,
    // Consecutive frames of the same raw gesture before switching committed state
    gestureConfirmFrames: 4,
    // Stricter debounce (frames) before entering THUMB_LEFT / THUMB_RIGHT tab switching
    tabSwitchConfirmFrames: 5,
    // Faster exit debounce (frames) when leaving THUMB_UP / THUMB_DOWN scroll
    scrollExitFrames: 2,
    // Minimum vertical offset (as fraction of palm size) for THUMB_UP / THUMB_DOWN
    thumbVerticalMargin: 0.25,
    // Minimum thumb MCP->TIP vector length (fraction of palm size) so half-curled thumbs don't trigger
    thumbMinVectorRatio: 0.42,
    // Max angle from horizontal (degrees) for THUMB_LEFT / THUMB_RIGHT (~30 deg)
    thumbSidewaysMaxAngleDeg: 30,
    // Max angle from vertical (degrees) for THUMB_UP / THUMB_DOWN (~40 deg; 30-50 deg is IDLE dead zone)
    thumbVerticalMaxAngleDeg: 40,
    // Minimum distance from thumb tip to index MCP (as fraction of palm size) to reject tucked fist
    thumbTuckMinRatio: 0.45,
    // Max distance between thumb tip and index tip (normalized by wrist-to-middle-MCP) for OK_SIGN
    okPinchThreshold: 0.38
  });
  function isScrollGesture(gesture) {
    return gesture === GESTURES.THUMB_UP || gesture === GESTURES.THUMB_DOWN;
  }
  function isTabSwitchGesture(gesture) {
    return gesture === GESTURES.THUMB_LEFT || gesture === GESTURES.THUMB_RIGHT;
  }

  // extension/shared/aimAssist.js
  var DEFAULT_AIM_ASSIST_CONFIG = Object.freeze({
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
    aimAssistScanIntervalMs: 1200
  });
  var ASSIST_STYLE_ID = "air-mouse-aim-assist-styles";
  var MAX_CACHED_TARGETS = 250;
  var MUTATION_DEBOUNCE_MS = 250;
  var VIEWPORT_DEBOUNCE_MS = 150;
  var INTERACTIVE_SELECTOR = [
    "button",
    "a[href]",
    'input:not([type="hidden"])',
    "select",
    "textarea",
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    "[onclick]",
    "summary",
    "label[for]"
  ].join(",");
  function ensureAssistStyles() {
    if (typeof document === "undefined" || !document.head) return;
    if (document.getElementById(ASSIST_STYLE_ID)) return;
    const style = document.createElement("style");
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
  var AimAssist = class {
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
      if (this.suspended || typeof window === "undefined") return;
      this.dirty = true;
      if (this._debounceTimer !== null) return;
      this._debounceTimer = window.setTimeout(() => {
        this._debounceTimer = null;
        if (this.suspended || !this.dirty) return;
        if (typeof window.requestIdleCallback === "function") {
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
      if (typeof window === "undefined" || typeof document === "undefined") return;
      const intervalMs = Math.max(
        400,
        this.config.aimAssistScanIntervalMs ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistScanIntervalMs
      );
      this._scanTimer = window.setInterval(() => {
        if (!this.suspended) this._scheduleRefresh(0);
      }, intervalMs);
      window.addEventListener("scroll", this._onViewportChange, { passive: true, capture: true });
      window.addEventListener("resize", this._onViewportChange, { passive: true });
      if (typeof MutationObserver !== "undefined" && document.body) {
        this._mutationObserver = new MutationObserver((mutations) => {
          if (this.suspended) return;
          for (const m of mutations) {
            if (m.type === "attributes" && (m.attributeName === "data-air-assist-target" || m.attributeName === "data-air-hover" || m.attributeName === "data-air-active")) {
              continue;
            }
            if (m.target instanceof Element && (m.target.classList?.contains("air-mouse-cursor") || m.target.id === "air-mouse-extension-root")) {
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
          attributeFilter: ["class", "style", "hidden", "disabled", "aria-disabled"]
        });
      }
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
      if (this._idleHandle !== null && typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(this._idleHandle);
        this._idleHandle = null;
      }
      if (this._mutationObserver) {
        this._mutationObserver.disconnect();
        this._mutationObserver = null;
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("scroll", this._onViewportChange, { capture: true });
        window.removeEventListener("resize", this._onViewportChange);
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
      if (typeof document === "undefined" || typeof window === "undefined") {
        this.targets = [];
        return this.targets;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const candidates = [];
      const nodes = document.querySelectorAll(INTERACTIVE_SELECTOR);
      for (let i = 0; i < nodes.length && candidates.length < MAX_CACHED_TARGETS; i++) {
        const el = nodes[i];
        if (!el || el.id === "air-mouse-extension-root") continue;
        if (el.disabled === true) continue;
        if (el.getAttribute?.("aria-disabled") === "true") continue;
        if (el.getAttribute?.("aria-hidden") === "true") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) continue;
        if (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0 || rect.top >= vh) continue;
        if (rect.width > vw * 0.65 && rect.height > vh * 0.45) continue;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none" || style.opacity === "0") {
          continue;
        }
        candidates.push({
          el,
          rect,
          cx: rect.left + rect.width / 2,
          cy: rect.top + rect.height / 2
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
      const enabled = !this.suspended && (this.config.aimAssistEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistEnabled) && (this.config.aimAssistVisualEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistVisualEnabled);
      const next = enabled ? el : null;
      if (next === this.highlightedEl) return;
      this.clearVisualHighlight();
      if (next && next.dataset) {
        next.dataset.airAssistTarget = "true";
        this.highlightedEl = next;
      }
    }
    apply({ rawX, rawY, prevRawX, prevRawY, dtSec, timestampMs }) {
      const masterEnabled = this.config.aimAssistEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistEnabled;
      const slowdownEnabled = this.config.aimAssistSlowdownEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistSlowdownEnabled;
      const snapEnabled = this.config.aimAssistSnapEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistSnapEnabled;
      const safeDt = Math.min(0.25, Math.max(1 / 240, dtSec || 1 / 60));
      const rawDx = rawX - prevRawX;
      const rawDy = rawY - prevRawY;
      const rawDist = Math.hypot(rawDx, rawDy);
      const rawSpeed = rawDist / safeDt;
      if (this.suspended || !masterEnabled || !slowdownEnabled && !snapEnabled) {
        this.reset(rawX, rawY);
        return {
          x: rawX,
          y: rawY,
          lockedTarget: null,
          highlightedTarget: null,
          isSlowed: false,
          isSnapped: false,
          active: false,
          rawSpeed
        };
      }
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
        this.config.aimAssistFastSpeedThreshold ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistFastSpeedThreshold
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
        rawSpeed
      };
    }
  };

  // extension/shared/inputDispatcher.js
  var SYNTHETIC_EVENTS = /* @__PURE__ */ new WeakSet();
  function tagSyntheticEvent(ev) {
    if (ev && typeof ev === "object") {
      SYNTHETIC_EVENTS.add(ev);
      try {
        Object.defineProperty(ev, "__airMouseSynthetic", { value: true, configurable: true });
      } catch {
      }
    }
    return ev;
  }
  function isSyntheticEvent(ev) {
    if (!ev) return false;
    if (ev.__airMouseSynthetic === true || SYNTHETIC_EVENTS.has(ev)) return true;
    return ev.isTrusted === false;
  }
  function getAncestorChain(el) {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === Node.ELEMENT_NODE) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    return chain;
  }
  function isPasswordField(el) {
    if (!el || el.tagName?.toLowerCase() !== "input") return false;
    const type = String(el.type || el.getAttribute?.("type") || "").toLowerCase();
    if (type === "password") return true;
    const ac = String(el.getAttribute?.("autocomplete") || "").toLowerCase();
    return ac.includes("password");
  }
  function describeTargetSafe(el) {
    if (!el) return "none";
    if (typeof window !== "undefined" && el === window) return "window";
    if (isPasswordField(el)) return "password field";
    const tag = el.tagName ? el.tagName.toLowerCase() : "node";
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const label2 = el.dataset?.targetName || el.getAttribute?.("aria-label") || (el.id ? `#${el.id}` : "") || tag;
      return label2;
    }
    const label = el.dataset?.targetName || el.getAttribute?.("aria-label") || (el.id ? `#${el.id}` : "") || el.textContent?.trim().slice(0, 24) || tag;
    return label;
  }
  function resolveElementAtPoint(x, y, shadowRoot = null) {
    if (shadowRoot && typeof shadowRoot.elementFromPoint === "function") {
      const shadowHit = shadowRoot.elementFromPoint(x, y);
      const interactive = shadowHit?.closest?.('[data-air-menu-interactive="true"]') || (shadowHit?.dataset?.airMenuInteractive === "true" ? shadowHit : null);
      if (interactive) {
        return {
          target: interactive,
          clientX: x,
          clientY: y,
          view: window,
          inShadowMenu: true
        };
      }
    }
    let doc = document;
    let win = window;
    let cx = x;
    let cy = y;
    let el = doc.elementFromPoint(cx, cy) || doc.body;
    let depth = 0;
    while (el && el.tagName === "IFRAME" && depth < 3) {
      try {
        const childDoc = el.contentDocument;
        const childWin = el.contentWindow;
        if (!childDoc || !childWin) break;
        const rect = el.getBoundingClientRect();
        const innerX = cx - rect.left;
        const innerY = cy - rect.top;
        const innerEl = childDoc.elementFromPoint(innerX, innerY);
        if (!innerEl) break;
        doc = childDoc;
        win = childWin;
        cx = innerX;
        cy = innerY;
        el = innerEl;
        depth += 1;
      } catch {
        break;
      }
    }
    return {
      target: el || document.body,
      clientX: cx,
      clientY: cy,
      view: win,
      inShadowMenu: false
    };
  }
  function looksLikeFullscreenTrigger(el) {
    if (!el || typeof el.closest !== "function") return false;
    const candidate = el.closest('button, [role="button"]') || el;
    const hint = [
      candidate.getAttribute?.("aria-label"),
      candidate.getAttribute?.("title"),
      candidate.className,
      candidate.id
    ].filter(Boolean).join(" ").toLowerCase();
    return hint.includes("fullscreen") || hint.includes("full screen");
  }
  function needsFocusOnClick(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    if (el.isContentEditable) return true;
    return false;
  }
  var SyntheticInputDispatcher = class {
    /**
     * @param {{ onUntrustedBlocked?: (reason: string) => void }} [options]
     */
    constructor({ onUntrustedBlocked } = {}) {
      this.onUntrustedBlocked = onUntrustedBlocked || (() => {
      });
    }
    _dispatch(target, ev) {
      return target.dispatchEvent(tagSyntheticEvent(ev));
    }
    _makeEventInit(x, y, view, overrides = {}) {
      return {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: view || window,
        clientX: x,
        clientY: y,
        screenX: x,
        screenY: y,
        button: 0,
        buttons: 0,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        ...overrides
      };
    }
    updateHover(prevTarget, nextTarget, x, y, { view = window, isHolding = false } = {}) {
      if (nextTarget === prevTarget) return;
      const prevChain = getAncestorChain(prevTarget);
      const nextChain = getAncestorChain(nextTarget);
      const nextSet = new Set(nextChain);
      const prevSet = new Set(prevChain);
      const buttons = isHolding ? 1 : 0;
      if (prevTarget) {
        this._dispatch(
          prevTarget,
          new PointerEvent(
            "pointerout",
            this._makeEventInit(x, y, view, { buttons, relatedTarget: nextTarget })
          )
        );
        this._dispatch(
          prevTarget,
          new MouseEvent(
            "mouseout",
            this._makeEventInit(x, y, view, { buttons, relatedTarget: nextTarget })
          )
        );
        for (const el of prevChain) {
          if (!nextSet.has(el)) {
            if (el.dataset) delete el.dataset.airHover;
            this._dispatch(
              el,
              new PointerEvent(
                "pointerleave",
                this._makeEventInit(x, y, view, {
                  bubbles: false,
                  cancelable: false,
                  buttons,
                  relatedTarget: nextTarget
                })
              )
            );
            this._dispatch(
              el,
              new MouseEvent(
                "mouseleave",
                this._makeEventInit(x, y, view, {
                  bubbles: false,
                  cancelable: false,
                  buttons,
                  relatedTarget: nextTarget
                })
              )
            );
          }
        }
      }
      if (nextTarget) {
        this._dispatch(
          nextTarget,
          new PointerEvent(
            "pointerover",
            this._makeEventInit(x, y, view, { buttons, relatedTarget: prevTarget })
          )
        );
        this._dispatch(
          nextTarget,
          new MouseEvent(
            "mouseover",
            this._makeEventInit(x, y, view, { buttons, relatedTarget: prevTarget })
          )
        );
        for (let i = nextChain.length - 1; i >= 0; i--) {
          const el = nextChain[i];
          if (!prevSet.has(el)) {
            if (el.dataset) el.dataset.airHover = "true";
            this._dispatch(
              el,
              new PointerEvent(
                "pointerenter",
                this._makeEventInit(x, y, view, {
                  bubbles: false,
                  cancelable: false,
                  buttons,
                  relatedTarget: prevTarget
                })
              )
            );
            this._dispatch(
              el,
              new MouseEvent(
                "mouseenter",
                this._makeEventInit(x, y, view, {
                  bubbles: false,
                  cancelable: false,
                  buttons,
                  relatedTarget: prevTarget
                })
              )
            );
          }
        }
      }
    }
    move(target, x, y, { view = window, isHolding = false } = {}) {
      if (!target) return;
      const init = this._makeEventInit(x, y, view, { buttons: isHolding ? 1 : 0 });
      this._dispatch(target, new PointerEvent("pointermove", init));
      this._dispatch(target, new MouseEvent("mousemove", init));
    }
    leftClick(target, x, y, { view = window } = {}) {
      if (!target) return { ok: false };
      const fileInput = target.tagName === "INPUT" && String(target.type).toLowerCase() === "file" ? target : target.closest?.("label")?.control?.type === "file" ? target.closest("label").control : null;
      const maybeFullscreen = looksLikeFullscreenTrigger(target);
      const fsBefore = typeof document !== "undefined" ? document.fullscreenElement : null;
      const downInit = this._makeEventInit(x, y, view, { button: 0, buttons: 1 });
      const upInit = this._makeEventInit(x, y, view, { button: 0, buttons: 0 });
      if (target.dataset) target.dataset.airActive = "true";
      this._dispatch(target, new PointerEvent("pointerdown", downInit));
      this._dispatch(target, new MouseEvent("mousedown", downInit));
      const docFocused = typeof document === "undefined" || typeof document.hasFocus !== "function" ? true : !document.hidden && document.visibilityState === "visible" && document.hasFocus();
      if (docFocused && needsFocusOnClick(target) && typeof target.focus === "function") {
        try {
          target.focus({ preventScroll: true });
        } catch {
        }
      }
      this._dispatch(target, new PointerEvent("pointerup", upInit));
      this._dispatch(target, new MouseEvent("mouseup", upInit));
      this._dispatch(target, new MouseEvent("click", upInit));
      setTimeout(() => {
        if (target.dataset) delete target.dataset.airActive;
      }, 140);
      if (fileInput) {
        this.onUntrustedBlocked("This page needs a real click (file picker requires a trusted click)");
        return { ok: false, blocked: "file-picker" };
      }
      if (maybeFullscreen && typeof document !== "undefined") {
        setTimeout(() => {
          if (document.fullscreenElement === fsBefore) {
            this.onUntrustedBlocked("This page needs a real click (fullscreen requires a trusted click)");
          }
        }, 120);
      }
      return { ok: true };
    }
    /**
     * Dispatch synthetic right-click sequence:
     *   pointerdown / mousedown (button 2, buttons 2)
     *   pointerup / mouseup (button 2, buttons 0)
     *   contextmenu (cancelable, bubbles, button 2)
     *
     * Returns whether the page called `preventDefault()` on `contextmenu`.
     */
    rightClick(target, x, y, { view = window } = {}) {
      if (!target) return { defaultPrevented: false };
      const downInit = this._makeEventInit(x, y, view, { button: 2, buttons: 2 });
      const upInit = this._makeEventInit(x, y, view, { button: 2, buttons: 0 });
      const ctxInit = this._makeEventInit(x, y, view, {
        button: 2,
        buttons: 0,
        bubbles: true,
        cancelable: true
      });
      this._dispatch(target, new PointerEvent("pointerdown", downInit));
      this._dispatch(target, new MouseEvent("mousedown", downInit));
      this._dispatch(target, new PointerEvent("pointerup", upInit));
      this._dispatch(target, new MouseEvent("mouseup", upInit));
      const ctxEvent = new MouseEvent("contextmenu", ctxInit);
      const notCancelled = this._dispatch(target, ctxEvent);
      const defaultPrevented = ctxEvent.defaultPrevented || !notCancelled;
      return { defaultPrevented };
    }
    holdStart(target, x, y, { view = window } = {}) {
      if (!target) return;
      const downInit = this._makeEventInit(x, y, view, { button: 0, buttons: 1 });
      if (target.dataset) target.dataset.airActive = "true";
      this._dispatch(target, new PointerEvent("pointerdown", downInit));
      this._dispatch(target, new MouseEvent("mousedown", downInit));
    }
    holdEnd(target, x, y, { view = window } = {}) {
      if (!target) return;
      const upInit = this._makeEventInit(x, y, view, { button: 0, buttons: 0 });
      this._dispatch(target, new PointerEvent("pointerup", upInit));
      this._dispatch(target, new MouseEvent("mouseup", upInit));
    }
    scroll(container, stepPx) {
      if (!container || stepPx === 0) return;
      if (container === window) {
        window.scrollBy(0, stepPx);
      } else {
        container.scrollTop += stepPx;
      }
    }
  };

  // extension/shared/cursor.js
  var MIN_ACTIVE_REGION_MARGIN = 0.125;
  var MAX_ACTIVE_REGION_MARGIN = 0.35;
  function clampActiveRegionMargin(margin) {
    const val = Number.isFinite(margin) ? margin : MIN_ACTIVE_REGION_MARGIN;
    return Math.min(MAX_ACTIVE_REGION_MARGIN, Math.max(MIN_ACTIVE_REGION_MARGIN, val));
  }
  var DEFAULT_CURSOR_CONFIG = Object.freeze({
    activeRegionMargin: MIN_ACTIVE_REGION_MARGIN,
    // 75% max active region (reducible by user); sensing always runs on 100% frame
    // Re-tuned One Euro filter: lower minCutoff for rock-solid stillness, higher beta for zero-lag fast motion
    smoothMinCutoff: 0.7,
    smoothBeta: 25,
    smoothDCutoff: 1,
    // Velocity-based lead prediction (ms) to compensate for camera + detection + IPC + paint delay
    predictionMs: 28,
    clickCooldownMs: 400,
    rightClickCooldownMs: 500,
    noHandHideDelayMs: 350,
    edgeNoHandHideDelayMs: 750,
    // Extra grace at screen edges/corners so brief bottom-edge blinks don't hide cursor
    scrollBaseSpeed: 180,
    scrollMaxSpeed: 1100,
    scrollRampDurationMs: 1500
  });
  var OneEuroFilter = class _OneEuroFilter {
    constructor() {
      this.prevTime = null;
      this.prevRaw = null;
      this.prevFiltered = null;
      this.prevDeriv = 0;
    }
    static alpha(cutoff, dt) {
      const tau = 1 / (2 * Math.PI * Math.max(cutoff, 1e-3));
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
    filter(value, timestampMs, minCutoff = 0.7, beta = 25, dCutoff = 1) {
      if (this.prevTime === null || this.prevFiltered === null) {
        this.reset(value, timestampMs);
        return value;
      }
      const dt = Math.min(0.5, Math.max(1 / 240, (timestampMs - this.prevTime) / 1e3));
      this.prevTime = timestampMs;
      const rawDeriv = (value - this.prevRaw) / dt;
      this.prevRaw = value;
      const aDeriv = _OneEuroFilter.alpha(dCutoff, dt);
      const filteredDeriv = aDeriv * rawDeriv + (1 - aDeriv) * this.prevDeriv;
      this.prevDeriv = filteredDeriv;
      const adaptiveCutoff = Math.max(0.05, minCutoff + beta * Math.abs(filteredDeriv));
      const aVal = _OneEuroFilter.alpha(adaptiveCutoff, dt);
      const filtered = aVal * value + (1 - aVal) * this.prevFiltered;
      this.prevFiltered = filtered;
      return filtered;
    }
  };
  function applyVelocityPrediction(filteredValue, velocityNormPerSec, predictionMs = 28, maxLeadNorm = 0.055) {
    if (!Number.isFinite(filteredValue)) return 0.5;
    const leadSec = clamp2(Number(predictionMs) || 0, 0, 120) / 1e3;
    if (leadSec <= 0 || !Number.isFinite(velocityNormPerSec)) {
      return clamp2(filteredValue, 0, 1);
    }
    const speed = Math.abs(velocityNormPerSec);
    const gain = clamp2((speed - 0.06) / 0.16, 0, 1);
    const delta = clamp2(velocityNormPerSec * leadSec * gain, -maxLeadNorm, maxLeadNorm);
    return clamp2(filteredValue + delta, 0, 1);
  }
  function mapCameraPointToNorm(rawX, rawY, activeRegionMargin = MIN_ACTIVE_REGION_MARGIN) {
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      return { x: 0.5, y: 0.5 };
    }
    const margin = clampActiveRegionMargin(activeRegionMargin);
    const mirroredX = 1 - clamp2(rawX, -0.15, 1.15);
    const sensedY = clamp2(rawY, -0.15, 1.15);
    const span = Math.max(0.1, 1 - 2 * margin);
    return {
      x: clamp2((mirroredX - margin) / span, 0, 1),
      y: clamp2((sensedY - margin) / span, 0, 1)
    };
  }
  function clamp2(v, min, max) {
    if (!Number.isFinite(v)) return min;
    return Math.min(max, Math.max(min, v));
  }
  function safeNorm(v, fallback = 0.5) {
    return Number.isFinite(v) ? clamp2(v, 0, 1) : fallback;
  }
  var CURSOR_STYLE_ID = "air-mouse-cursor-styles";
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
    if (typeof document === "undefined") return;
    const host = root || document.head;
    if (!host) return;
    const existing = typeof host.querySelector === "function" ? host.querySelector(`#${CURSOR_STYLE_ID}`) : document.getElementById(CURSOR_STYLE_ID);
    if (existing) return;
    const style = document.createElement("style");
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
      const isScrollableStyle = overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
      if (isScrollableStyle && el.scrollHeight > el.clientHeight + 1) {
        const canScrollUp = el.scrollTop > 0;
        const canScrollDown = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
        if (direction === "up" && canScrollUp || direction === "down" && canScrollDown) {
          return el;
        }
      }
      el = el.parentElement;
    }
    return window;
  }
  var VirtualCursor = class {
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
      this.onPaint = typeof options.onPaint === "function" ? options.onPaint : null;
      this.onTabSwitch = typeof options.onTabSwitch === "function" ? options.onTabSwitch : null;
      this.dispatcher = options.dispatcher || new SyntheticInputDispatcher({
        onUntrustedBlocked: (msg) => this.showToast(msg, "warn")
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
      this.annotationTool = "pen";
      this.annotationDrawing = false;
      this.liveRadiusPx = 0;
      this.annotationColor = "#ef4444";
      this.chargeState = { active: false, progress: 0, label: "", color: "#22d3ee" };
      this.scrollDirection = null;
      this.scrollRafId = null;
      this.scrollStartTime = 0;
      this.scrollLastTick = 0;
      this.scrollRemainder = 0;
      this.scrollTotalPx = 0;
      this.scrollLastLogTime = -Infinity;
      this.scrollTargetLabel = "window";
      this._tabGestureDir = null;
      this._tabGestureEnteredAt = 0;
      this._tabGestureLastFireAt = -Infinity;
      this._tabGestureRepeating = false;
      this.ctxMenuOpen = false;
      this.ctxMenuEl = null;
      this.toastEl = null;
      this._toastTimer = null;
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
        if (e.key === "Escape" && this.ctxMenuOpen) {
          this.closeContextMenu();
        }
      };
      if (typeof window !== "undefined") {
        window.addEventListener("keydown", this._onKeyDown, { passive: true });
      }
    }
    _mount() {
      ensureCursorStyles(this.root);
      const container = this.root || document.body;
      const el = document.createElement("div");
      el.className = "air-mouse-cursor";
      el.setAttribute("aria-hidden", "true");
      el.dataset.state = GESTURES.IDLE;
      el.dataset.visible = "false";
      el.dataset.dimmed = "false";
      el.dataset.assist = "false";
      el.dataset.annotate = "false";
      el.dataset.tool = "pen";
      el.dataset.drawing = "false";
      const assistRing = document.createElement("div");
      assistRing.className = "air-mouse-cursor__assist-ring";
      const ring = document.createElement("div");
      ring.className = "air-mouse-cursor__ring";
      const dot = document.createElement("div");
      dot.className = "air-mouse-cursor__dot";
      const ripple = document.createElement("div");
      ripple.className = "air-mouse-cursor__ripple";
      const scrollBadge = document.createElement("div");
      scrollBadge.className = "air-mouse-cursor__scroll-badge";
      scrollBadge.textContent = "";
      const radiusLabel = document.createElement("div");
      radiusLabel.className = "air-mouse-cursor__radius-label";
      radiusLabel.dataset.visible = "false";
      const charge = document.createElement("div");
      charge.className = "air-mouse-cursor__charge";
      charge.dataset.active = "false";
      const svgNS = "http://www.w3.org/2000/svg";
      const createSvg = (tag) => typeof document.createElementNS === "function" ? document.createElementNS(svgNS, tag) : document.createElement(tag);
      const svg = createSvg("svg");
      svg.setAttribute("viewBox", "0 0 48 48");
      const bgCircle = createSvg("circle");
      bgCircle.setAttribute("class", "air-mouse-cursor__charge-bg");
      bgCircle.setAttribute("cx", "24");
      bgCircle.setAttribute("cy", "24");
      bgCircle.setAttribute("r", "20");
      const fgCircle = createSvg("circle");
      fgCircle.setAttribute("class", "air-mouse-cursor__charge-fg");
      fgCircle.setAttribute("cx", "24");
      fgCircle.setAttribute("cy", "24");
      fgCircle.setAttribute("r", "20");
      const circumference = 2 * Math.PI * 20;
      fgCircle.setAttribute("stroke-dasharray", circumference.toFixed(2));
      fgCircle.setAttribute("stroke-dashoffset", circumference.toFixed(2));
      svg.appendChild(bgCircle);
      svg.appendChild(fgCircle);
      const chargeLabel = document.createElement("div");
      chargeLabel.className = "air-mouse-cursor__charge-label";
      charge.append(svg, chargeLabel);
      el.append(charge, assistRing, ring, dot, ripple, scrollBadge, radiusLabel);
      const ctxMenu = document.createElement("div");
      ctxMenu.className = "air-mouse-ctx-menu";
      ctxMenu.setAttribute("role", "menu");
      ctxMenu.hidden = true;
      const toast = document.createElement("div");
      toast.className = "air-mouse-toast";
      toast.setAttribute("role", "status");
      toast.dataset.visible = "false";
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
    showToast(message, kind = "info") {
      if (!this.toastEl) return;
      this.toastEl.textContent = message;
      this.toastEl.dataset.kind = kind;
      this.toastEl.dataset.visible = "true";
      if (this._toastTimer) clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => {
        if (this.toastEl) this.toastEl.dataset.visible = "false";
      }, 2800);
    }
    setAnnotationState({
      active = false,
      tool = "pen",
      isDrawing = false,
      liveRadiusPx = 0,
      color = null,
      charge = null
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
      const annStr = this.annotationActive ? "true" : "false";
      if (this._lastRenderedAnnotate !== annStr) {
        this._lastRenderedAnnotate = annStr;
        this.el.dataset.annotate = annStr;
      }
      if (this._lastRenderedTool !== this.annotationTool) {
        this._lastRenderedTool = this.annotationTool;
        this.el.dataset.tool = this.annotationTool;
      }
      const drawStr = this.annotationDrawing ? "true" : "false";
      if (this._lastRenderedDrawing !== drawStr) {
        this._lastRenderedDrawing = drawStr;
        this.el.dataset.drawing = drawStr;
      }
      if (this._lastRenderedColor !== this.annotationColor && this.el.style?.setProperty) {
        this._lastRenderedColor = this.annotationColor;
        this.el.style.setProperty("--air-pen-color", this.annotationColor);
      }
      if (this.radiusLabelEl) {
        const showRadius = this.annotationActive && this.annotationTool === "circle" && this.annotationDrawing;
        const visStr = showRadius ? "true" : "false";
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
        const actStr = showCharge ? "true" : "false";
        if (this._lastRenderedChargeAct !== actStr) {
          this._lastRenderedChargeAct = actStr;
          this.chargeEl.dataset.active = actStr;
        }
        if (showCharge) {
          const offset = this._chargeCircumference * (1 - clamp2(ch.progress, 0, 1));
          this.chargeFgEl.setAttribute("stroke-dashoffset", offset.toFixed(2));
          this.chargeFgEl.style.stroke = ch.color || "#22d3ee";
          this.chargeLabelEl.textContent = ch.label || "";
        }
      }
    }
    destroy() {
      if (this._renderRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this._renderRafId);
        this._renderRafId = null;
      }
      this.closeContextMenu();
      this._stopScroll();
      this._endHoldIfActive();
      this._clearHover();
      this.aimAssist.destroy();
      if (this._toastTimer) clearTimeout(this._toastTimer);
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", this._onKeyDown);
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
      const x = clamp2(Math.round(nx * vw), 0, Math.max(0, vw - 1));
      const y = clamp2(Math.round(ny * vh), 0, Math.max(0, vh - 1));
      return { x, y };
    }
    getExactScreenCoords() {
      const vw = Math.max(1, window.innerWidth || 1);
      const vh = Math.max(1, window.innerHeight || 1);
      const nx = safeNorm(this.normX, 0.5);
      const ny = safeNorm(this.normY, 0.5);
      const x = clamp2(nx * vw, 0, Math.max(0, vw - 1));
      const y = clamp2(ny * vh, 0, Math.max(0, vh - 1));
      return { x, y };
    }
    getAssistInfo() {
      return {
        active: this.assistActive,
        lockedTarget: this.lastLockedTarget,
        lockedLabel: this.lastLockedTarget ? describeTargetSafe(this.lastLockedTarget) : null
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
      timestampMs
    }) {
      const reentered = !this.handPresent;
      this.handPresent = true;
      this.lastHandSeenTime = timestampMs;
      const minCutoff = this.config.smoothMinCutoff ?? DEFAULT_CURSOR_CONFIG.smoothMinCutoff;
      const beta = this.config.smoothBeta ?? DEFAULT_CURSOR_CONFIG.smoothBeta;
      const dCutoff = this.config.smoothDCutoff ?? DEFAULT_CURSOR_CONFIG.smoothDCutoff;
      const predictionMs = this.config.predictionMs ?? DEFAULT_CURSOR_CONFIG.predictionMs;
      const validTip = tip && Number.isFinite(tip.x) && Number.isFinite(tip.y) ? tip : null;
      const validPreSmoothed = preSmoothedNorm && Number.isFinite(preSmoothedNorm.x) && Number.isFinite(preSmoothedNorm.y) ? { x: clamp2(preSmoothedNorm.x, 0, 1), y: clamp2(preSmoothedNorm.y, 0, 1) } : null;
      const validPreMapped = preMappedNorm && Number.isFinite(preMappedNorm.x) && Number.isFinite(preMappedNorm.y) ? { x: clamp2(preMappedNorm.x, 0, 1), y: clamp2(preMappedNorm.y, 0, 1) } : null;
      const mapped = validPreMapped ? validPreMapped : validTip ? this.mapCameraToViewportNorm(validTip.x, validTip.y) : validPreSmoothed || { x: safeNorm(this.rawNormX, 0.5), y: safeNorm(this.rawNormY, 0.5) };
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
            this.rawNormX = clamp2(validPreSmoothed.x, 0, 1);
            this.rawNormY = clamp2(validPreSmoothed.y, 0, 1);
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
          const dtSec = this.prevRawTimeMs !== null ? (timestampMs - this.prevRawTimeMs) / 1e3 : 1 / 60;
          this.prevRawPx = rawPx;
          this.prevRawPy = rawPy;
          this.prevRawTimeMs = timestampMs;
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
              timestampMs
            });
            this.normX = clamp2(assist.x / vw, 0, 1);
            this.normY = clamp2(assist.y / vh, 0, 1);
            this.lastLockedTarget = assist.lockedTarget;
            this.assistActive = assist.active && (this.config.aimAssistVisualEnabled ?? DEFAULT_AIM_ASSIST_CONFIG.aimAssistVisualEnabled);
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
        this.normX = this.lastPointNorm.x;
        this.normY = this.lastPointNorm.y;
        this._renderCursor(true, false);
        if (this.annotationActive) return;
        if (gestureChanged) {
          const cooldown = this.config.rightClickCooldownMs ?? DEFAULT_CURSOR_CONFIG.rightClickCooldownMs;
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
              dy: this.normY - mapped.y
            };
            this.filterX.reset(this.normX, timestampMs);
            this.filterY.reset(this.normY, timestampMs);
            this.assistActive = false;
            this.lastLockedTarget = null;
            this.aimAssist.setSuspended(true);
            this._renderCursor(true, false);
          } else if (rawGesture === GESTURES.HOLD) {
            const drawSmooth = clamp2(this.config.drawSmoothing ?? 0.45, 0, 0.85);
            const drawMinCutoff = Math.max(0.15, minCutoff * (1 - 0.55 * drawSmooth));
            const drawBeta = Math.max(0.2, beta * (1 - 0.65 * drawSmooth));
            const targetX = clamp2(mapped.x + this.holdOffset.dx, 0, 1);
            const targetY = clamp2(mapped.y + this.holdOffset.dy, 0, 1);
            this.normX = clamp2(
              this.filterX.filter(targetX, timestampMs, drawMinCutoff, drawBeta, dCutoff),
              0,
              1
            );
            this.normY = clamp2(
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
            dy: this.normY - mapped.y
          };
          this.filterX.reset(this.normX, timestampMs);
          this.filterY.reset(this.normY, timestampMs);
          this.assistActive = false;
          this.aimAssist.clearVisualHighlight();
          this._renderCursor(true, false);
          this._startHold();
        } else {
          const targetX = clamp2(mapped.x + this.holdOffset.dx, 0, 1);
          const targetY = clamp2(mapped.y + this.holdOffset.dy, 0, 1);
          this.normX = clamp2(
            this.filterX.filter(targetX, timestampMs, minCutoff, beta, dCutoff),
            0,
            1
          );
          this.normY = clamp2(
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
        const direction = gesture === GESTURES.THUMB_UP ? "up" : "down";
        if (this.scrollDirection !== direction) {
          this._stopScroll();
          this._startScroll(direction, timestampMs);
        }
        this._renderCursor(true, false);
        return;
      }
      if (isTabSwitchGesture(gesture)) {
        this.closeContextMenu();
        this.normX = this.lastPointNorm.x;
        this.normY = this.lastPointNorm.y;
        this.assistActive = false;
        this.aimAssist.clearVisualHighlight();
        this._renderCursor(true, false);
        if (this.onTabSwitch) {
          const enabled = this.config.tabSwitchEnabled !== false;
          const disabledInAnn = this.config.tabSwitchDisabledInAnnotate !== false;
          if (enabled && !(this.annotationActive && disabledInAnn)) {
            const baseDir = gesture === GESTURES.THUMB_RIGHT ? "next" : "prev";
            const effectiveDir = this.config.tabSwitchSwapDirection ? baseDir === "next" ? "prev" : "next" : baseDir;
            const holdDelayMs = Math.max(200, Number(this.config.tabSwitchHoldDelayMs) || 1e3);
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
              if (timestampMs - this._tabGestureEnteredAt >= holdDelayMs && timestampMs - this._tabGestureLastFireAt >= cooldownMs) {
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
      const edgeHideDelay = this.config.edgeNoHandHideDelayMs ?? DEFAULT_CURSOR_CONFIG.edgeNoHandHideDelayMs;
      const isNearEdge = this.normX <= 0.04 || this.normX >= 0.96 || this.normY <= 0.04 || this.normY >= 0.96;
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
      if (typeof requestAnimationFrame === "function") {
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
      const visStr = this._desiredVisible ? "true" : "false";
      if (this._lastRenderedVisible !== visStr) {
        this._lastRenderedVisible = visStr;
        this.el.dataset.visible = visStr;
      }
      const dimStr = this._desiredDimmed ? "true" : "false";
      if (this._lastRenderedDimmed !== dimStr) {
        this._lastRenderedDimmed = dimStr;
        this.el.dataset.dimmed = dimStr;
      }
      const assistStr = this.assistActive ? "true" : "false";
      if (this._lastRenderedAssist !== assistStr) {
        this._lastRenderedAssist = assistStr;
        this.el.dataset.assist = assistStr;
      }
      this._renderAnnotationVisuals();
      if (this.scrollBadgeEl) {
        const swapDir = Boolean(this.config.tabSwitchSwapDirection);
        const badge = this.state === GESTURES.THUMB_UP ? "\u25B2" : this.state === GESTURES.THUMB_DOWN ? "\u25BC" : this.state === GESTURES.THUMB_RIGHT ? swapDir ? "\u2190" : "\u2192" : this.state === GESTURES.THUMB_LEFT ? swapDir ? "\u2192" : "\u2190" : "";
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
      if (typeof this.rippleEl.animate === "function") {
        this.rippleEl.style.borderColor = isRight ? "#e879f9" : "#22d3ee";
        this.rippleEl.animate(
          [
            { transform: "scale(0.55)", opacity: 0.95 },
            { transform: "scale(2.4)", opacity: 0 }
          ],
          { duration: 420, easing: "cubic-bezier(0.16, 1, 0.3, 1)", fill: "forwards" }
        );
        return;
      }
      this.rippleEl.classList.remove("is-rippling", "is-right-rippling");
      requestAnimationFrame(() => {
        if (this.rippleEl) {
          this.rippleEl.classList.add(isRight ? "is-right-rippling" : "is-rippling");
        }
      });
    }
    _resolvePoint(x, y) {
      return resolveElementAtPoint(x, y, this.root || null);
    }
    _resolveActionTarget() {
      const { x, y } = this.getScreenCoords();
      if (this.root) {
        const shadowHit = resolveElementAtPoint(x, y, this.root);
        if (shadowHit.inShadowMenu) {
          return {
            target: shadowHit.target,
            x: shadowHit.clientX,
            y: shadowHit.clientY,
            view: shadowHit.view,
            assisted: false,
            inShadowMenu: true
          };
        }
      }
      if (this.ctxMenuOpen) {
        const hit2 = resolveElementAtPoint(x, y, this.root);
        return {
          target: hit2.target,
          x: hit2.clientX,
          y: hit2.clientY,
          view: hit2.view,
          assisted: false,
          inShadowMenu: hit2.inShadowMenu
        };
      }
      const locked = this.lastLockedTarget;
      if (locked && locked.isConnected && typeof locked.getBoundingClientRect === "function") {
        const rect = locked.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const clampedX = Math.round(clamp2(x, rect.left + 1, rect.right - 1));
          const clampedY = Math.round(clamp2(y, rect.top + 1, rect.bottom - 1));
          return {
            target: locked,
            x: clampedX,
            y: clampedY,
            view: window,
            assisted: true,
            inShadowMenu: false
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
        inShadowMenu: false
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
      const movedEnough = this._lastHoverX === null || Math.hypot(x - this._lastHoverX, y - this._lastHoverY) > 2;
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
          isHolding: this.isHolding
        });
        this.hoveredElement = hit.target;
      }
      this.dispatcher.move(hit.target, hit.clientX, hit.clientY, {
        view: hit.view,
        isHolding: this.isHolding
      });
      if (this.onEvent && timestampMs - this.lastMoveLogTime >= 650) {
        this.lastMoveLogTime = timestampMs;
        this.onEvent({
          type: "move",
          x,
          y,
          target: describeTargetSafe(hit.target),
          detail: this.isHolding ? "dragging" : this.assistActive ? "assisted" : "pointing"
        });
      }
    }
    _triggerClick() {
      const { target, x, y, view, assisted, inShadowMenu } = this._resolveActionTarget();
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
          type: "click",
          x,
          y,
          target: describeTargetSafe(target),
          detail: assisted ? "aim-assisted" : void 0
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
      if (!defaultPrevented) {
        const screenPos = this.getScreenCoords();
        this._openContextMenu(screenPos.x, screenPos.y, target);
      }
      if (this.onEvent) {
        this.onEvent({
          type: "right click",
          x,
          y,
          target: describeTargetSafe(target),
          detail: defaultPrevented ? "page handled" : assisted ? "custom menu (aim-assisted)" : "custom menu"
        });
      }
    }
    // --- Custom Context Menu (Shadow DOM isolated, controlled by Air Mouse POINT + CLICK) ---
    _openContextMenu(x, y, target) {
      if (!this.ctxMenuEl) return;
      const linkEl = typeof target?.closest === "function" ? target.closest("a[href]") : null;
      const linkHref = linkEl?.href || null;
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      const inPassword = isPasswordField(target) || isPasswordField(activeEl);
      const selectedText = !inPassword && typeof window.getSelection === "function" ? window.getSelection()?.toString() || "" : "";
      const items = [
        {
          label: "Back",
          action: () => {
            this.closeContextMenu();
            window.history.back();
          }
        },
        {
          label: "Forward",
          action: () => {
            this.closeContextMenu();
            window.history.forward();
          }
        },
        {
          label: "Reload",
          action: () => {
            this.closeContextMenu();
            window.location.reload();
          }
        }
      ];
      if (selectedText.trim().length > 0) {
        items.push({
          label: "Copy selected text",
          action: async () => {
            this.closeContextMenu();
            await this._copyTextSafely(selectedText);
          }
        });
      }
      if (linkHref && /^https?:\/\//i.test(linkHref)) {
        items.push({
          label: "Open link in new tab",
          action: () => {
            this.closeContextMenu();
            if (this.onOpenLink) {
              this.onOpenLink(linkHref);
              this.showToast("Opened link in new tab");
            } else {
              const opened = window.open(linkHref, "_blank", "noopener,noreferrer");
              if (!opened) {
                this.showToast("This page needs a real click (pop-up blocked)", "warn");
              }
            }
          }
        });
      }
      items.push({
        label: "Cancel",
        cancel: true,
        action: () => this.closeContextMenu()
      });
      this.ctxMenuEl.innerHTML = "";
      for (const item of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = item.cancel ? "air-mouse-ctx-item air-mouse-ctx-item--cancel" : "air-mouse-ctx-item";
        btn.textContent = item.label;
        btn.dataset.airMenuInteractive = "true";
        btn.dataset.targetName = `Menu: ${item.label}`;
        btn.addEventListener("click", (e) => {
          if (!e.isTrusted) e.stopPropagation();
          item.action();
        });
        this.ctxMenuEl.appendChild(btn);
      }
      this.ctxMenuEl.hidden = false;
      this.ctxMenuOpen = true;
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
      this.ctxMenuEl.innerHTML = "";
    }
    async _copyTextSafely(text) {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(text);
          this.showToast("Copied to clipboard");
          return;
        }
      } catch {
      }
      try {
        const ok = typeof document.execCommand === "function" && document.execCommand("copy");
        if (ok) {
          this.showToast("Copied to clipboard");
          return;
        }
      } catch {
      }
      this.showToast("This page needs a real click (clipboard access blocked)", "warn");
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
          type: "hold start",
          x,
          y,
          target: describeTargetSafe(target),
          detail: assisted ? "aim-assisted" : void 0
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
          type: "hold end",
          x,
          y,
          target: describeTargetSafe(hit.target)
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
          type: "scroll",
          x,
          y,
          target: this.scrollTargetLabel,
          detail: `start ${direction}`
        });
      }
      if (typeof requestAnimationFrame === "function") {
        this.scrollRafId = requestAnimationFrame(this._scrollTick);
      }
    }
    _scrollTick = (now) => {
      if (!this.scrollDirection) return;
      const dtSec = Math.min(0.1, Math.max(0, (now - this.scrollLastTick) / 1e3));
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
      const p = clamp2(heldMs / rampMs, 0, 1);
      const ease = p * p * (3 - 2 * p);
      const speedPxPerSec = baseSpeed + (maxSpeed - baseSpeed) * ease;
      const sign = this.scrollDirection === "up" ? -1 : 1;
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
            type: "scroll",
            x,
            y,
            target: this.scrollTargetLabel,
            detail: `${this.scrollDirection} (${Math.round(speedPxPerSec)} px/s)`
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
      if (this.scrollRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.scrollRafId);
        this.scrollRafId = null;
      }
      this.scrollRemainder = 0;
      if (this.onEvent) {
        const { x, y } = this.getScreenCoords();
        this.onEvent({
          type: "scroll",
          x,
          y,
          target: targetLabel,
          detail: `stop ${dir} (${totalPx} px)`
        });
      }
    }
  };

  // extension/shared/annotate.js
  var TOOLS = Object.freeze({
    PEN: "pen",
    CIRCLE: "circle"
  });
  var ANNOTATION_COLOR_PRESETS = Object.freeze([
    { name: "Crimson", value: "#ef4444" },
    { name: "Sky", value: "#38bdf8" },
    { name: "Amber", value: "#f59e0b" },
    { name: "Emerald", value: "#22c55e" },
    { name: "Violet", value: "#a855f7" },
    { name: "Ink", value: "#0f172a" }
  ]);
  var DEFAULT_ANNOTATION_CONFIG = Object.freeze({
    pointerHand: "right",
    annotationColor: "#ef4444",
    annotationWidth: 4,
    annotateEnterHoldMs: 800,
    annotateExitHoldMs: 1200,
    annotateUndoHoldMs: 800,
    drawSmoothing: 0.45,
    strokeMinPointDistPx: 3.5,
    strokeMaxJumpPx: 180
  });
  function clamp3(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }
  var AnnotationOverlay = class {
    /**
     * @param {{
     *   config?: object,
     *   canvas?: HTMLCanvasElement | null,
     *   root?: ShadowRoot | Element | null,
     *   onModeChange?: (active: boolean) => void,
     *   onToolChange?: (tool: 'pen' | 'circle') => void,
     *   onChange?: (summary: { count: number, canUndo: boolean }) => void,
     *   onEvent?: (ev: { type: string, detail: string }) => void,
     * }} [options]
     */
    constructor({
      config = {},
      canvas = null,
      root = null,
      onModeChange,
      onToolChange,
      onChange,
      onEvent
    } = {}) {
      this.config = config;
      this.root = root;
      this.onModeChange = onModeChange || (() => {
      });
      this.onToolChange = onToolChange || (() => {
      });
      this.onChange = onChange || (() => {
      });
      this.onEvent = onEvent || (() => {
      });
      this.active = false;
      this.tool = TOOLS.PEN;
      this.items = [];
      this.activeDrawing = null;
      this.liveRadiusPx = 0;
      this._smoothPenX = null;
      this._smoothPenY = null;
      this._enterStartMs = null;
      this._enterLatch = false;
      this._exitStartMs = null;
      this._exitLatch = false;
      this._undoStartMs = null;
      this._undoLatch = false;
      this._ownsCanvas = !canvas;
      this.canvas = canvas || this._createCanvas();
      this.ctx = this.canvas ? this.canvas.getContext("2d") : null;
      this._onResize = () => {
        this._resizeCanvas();
        this.render();
      };
      this._onScroll = () => {
        if (this.items.length > 0 || this.activeDrawing) {
          this.render();
        }
      };
      if (typeof window !== "undefined") {
        this._resizeCanvas();
        window.addEventListener("resize", this._onResize, { passive: true });
        window.addEventListener("scroll", this._onScroll, { passive: true });
      }
    }
    _createCanvas() {
      if (typeof document === "undefined") return null;
      const c = document.createElement("canvas");
      c.className = "air-mouse-annotation-canvas";
      c.setAttribute("aria-hidden", "true");
      Object.assign(c.style, {
        position: "fixed",
        inset: "0",
        width: "100vw",
        height: "100vh",
        pointerEvents: "none",
        zIndex: "2147483645"
      });
      const host = this.root || document.body;
      host.appendChild(c);
      return c;
    }
    _resizeCanvas() {
      if (!this.canvas || !this.ctx || typeof window === "undefined") return;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const w = Math.max(1, window.innerWidth);
      const h = Math.max(1, window.innerHeight);
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    destroy() {
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", this._onResize);
        window.removeEventListener("scroll", this._onScroll);
      }
      if (this._ownsCanvas && this.canvas) {
        this.canvas.remove();
      }
      this.canvas = null;
      this.ctx = null;
    }
    enter(source = "gesture") {
      if (this.active) return;
      this.active = true;
      this.tool = TOOLS.PEN;
      this._enterStartMs = null;
      this._exitStartMs = null;
      this._undoStartMs = null;
      this.onModeChange(true);
      this.onToolChange(this.tool);
      this.onEvent({ type: "annotate", detail: `entered (${source})` });
    }
    exit(source = "gesture") {
      if (!this.active) return;
      this._finishActiveDrawing();
      this.active = false;
      this.tool = TOOLS.PEN;
      this.liveRadiusPx = 0;
      this._exitStartMs = null;
      this._undoStartMs = null;
      this.onModeChange(false);
      this.onToolChange(this.tool);
      this.onEvent({ type: "annotate", detail: `exited (${source})` });
    }
    toggle(source = "button") {
      if (this.active) {
        this.exit(source);
      } else {
        this.enter(source);
      }
    }
    cancelActiveDrawing() {
      if (!this.activeDrawing) return false;
      this.activeDrawing = null;
      this.liveRadiusPx = 0;
      this._smoothPenX = null;
      this._smoothPenY = null;
      this.render();
      return true;
    }
    undo(source = "gesture") {
      if (this.activeDrawing) {
        this.activeDrawing = null;
        this.liveRadiusPx = 0;
        this._smoothPenX = null;
        this._smoothPenY = null;
        this.render();
        return false;
      }
      if (this.items.length === 0) return false;
      const removed = this.items.pop();
      this.render();
      this._emitChange();
      this.onEvent({
        type: "annotate",
        detail: `undo ${removed.type} (${source}, ${this.items.length} left)`
      });
      return true;
    }
    clear(source = "button") {
      this.activeDrawing = null;
      this.liveRadiusPx = 0;
      this._smoothPenX = null;
      this._smoothPenY = null;
      if (this.items.length === 0) {
        this.render();
        return;
      }
      const count = this.items.length;
      this.items = [];
      this.render();
      this._emitChange();
      this.onEvent({ type: "annotate", detail: `cleared ${count} items (${source})` });
    }
    getState() {
      return {
        active: this.active,
        tool: this.tool,
        isDrawing: Boolean(this.activeDrawing),
        liveRadiusPx: this.liveRadiusPx,
        count: this.items.length
      };
    }
    _emitChange() {
      this.onChange({ count: this.items.length, canUndo: this.items.length > 0 });
    }
    _setTool(nextTool) {
      if (this.tool === nextTool) return;
      this.tool = nextTool;
      this.onToolChange(nextTool);
      this.onEvent({ type: "annotate", detail: `tool -> ${nextTool}` });
    }
    update({
      cursorPos,
      pointerGesture,
      pointerRawGesture = null,
      pointerPresent,
      toolGesture,
      toolPresent,
      timestampMs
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
      let charge = { active: false, progress: 0, label: "", color: "#22d3ee" };
      const eitherOkSign = pointerPresent && pointerGesture === GESTURES.OK_SIGN || toolPresent && toolGesture === GESTURES.OK_SIGN;
      if (this._enterLatch && !eitherOkSign) this._enterLatch = false;
      if (this._exitLatch && (!toolPresent || toolGesture !== GESTURES.OPEN_PALM)) {
        this._exitLatch = false;
      }
      if (this._undoLatch && (!toolPresent || toolGesture !== GESTURES.FIST)) {
        this._undoLatch = false;
      }
      if (!this.active) {
        if (eitherOkSign && !this._enterLatch) {
          if (this._enterStartMs === null) this._enterStartMs = timestampMs;
          const progress = clamp3((timestampMs - this._enterStartMs) / enterHoldMs, 0, 1);
          charge = { active: true, progress, label: "Annotate", color: "#22d3ee" };
          if (progress >= 1) {
            this._enterLatch = true;
            this.enter("OK_SIGN");
            charge = { active: false, progress: 0, label: "", color: "#22d3ee" };
          }
        } else {
          this._enterStartMs = null;
        }
        return {
          active: this.active,
          tool: this.tool,
          isDrawing: false,
          liveRadiusPx: 0,
          charge
        };
      }
      if (toolPresent && toolGesture === GESTURES.OPEN_PALM && !this._exitLatch) {
        this._undoStartMs = null;
        if (this._exitStartMs === null) this._exitStartMs = timestampMs;
        const progress = clamp3((timestampMs - this._exitStartMs) / exitHoldMs, 0, 1);
        charge = { active: true, progress, label: "Exit", color: "#f87171" };
        if (progress >= 1) {
          this._exitLatch = true;
          this.exit("OPEN_PALM");
          return {
            active: false,
            tool: this.tool,
            isDrawing: false,
            liveRadiusPx: 0,
            charge: { active: false, progress: 0, label: "", color: "#f87171" }
          };
        }
      } else {
        this._exitStartMs = null;
        if (toolPresent && toolGesture === GESTURES.FIST && !this._undoLatch && !this.activeDrawing) {
          if (this._undoStartMs === null) this._undoStartMs = timestampMs;
          const progress = clamp3((timestampMs - this._undoStartMs) / undoHoldMs, 0, 1);
          charge = { active: true, progress, label: "Undo", color: "#f59e0b" };
          if (progress >= 1) {
            this._undoLatch = true;
            this._undoStartMs = null;
            this.undo("FIST");
            charge = { active: false, progress: 0, label: "", color: "#f59e0b" };
          }
        } else {
          this._undoStartMs = null;
        }
      }
      if (!this.activeDrawing) {
        const wantCircle = toolPresent && toolGesture === GESTURES.OK_SIGN && !this._enterLatch;
        this._setTool(wantCircle ? TOOLS.CIRCLE : TOOLS.PEN);
      }
      const docX = cursorPos.x + (typeof window !== "undefined" ? window.scrollX || 0 : 0);
      const docY = cursorPos.y + (typeof window !== "undefined" ? window.scrollY || 0 : 0);
      if (pointerPresent && pointerGesture === GESTURES.HOLD) {
        if (!this.activeDrawing) {
          this._beginDrawing(docX, docY);
        } else if (!pointerRawGesture || pointerRawGesture === GESTURES.HOLD) {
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
        charge
      };
    }
    _beginDrawing(docX, docY) {
      const color = this.config.annotationColor || DEFAULT_ANNOTATION_CONFIG.annotationColor;
      const width = Math.max(
        1,
        Number(this.config.annotationWidth) || DEFAULT_ANNOTATION_CONFIG.annotationWidth
      );
      if (this.tool === TOOLS.CIRCLE) {
        this.activeDrawing = {
          type: "circle",
          color,
          width,
          cx: docX,
          cy: docY,
          edgeX: docX,
          edgeY: docY,
          radius: 0
        };
        this.liveRadiusPx = 0;
      } else {
        this.activeDrawing = {
          type: "stroke",
          color,
          width,
          points: [{ x: docX, y: docY }]
        };
        this.liveRadiusPx = 0;
      }
      this._smoothPenX = docX;
      this._smoothPenY = docY;
      this.render();
    }
    _extendDrawing(docX, docY) {
      if (!this.activeDrawing) return;
      const smoothing = clamp3(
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
      const rawStep = Math.hypot(docX - this._smoothPenX, docY - this._smoothPenY);
      if (rawStep > maxJump) return;
      this._smoothPenX += (docX - this._smoothPenX) * alpha;
      this._smoothPenY += (docY - this._smoothPenY) * alpha;
      const sx = this._smoothPenX;
      const sy = this._smoothPenY;
      if (this.activeDrawing.type === "circle") {
        const r = Math.hypot(sx - this.activeDrawing.cx, sy - this.activeDrawing.cy);
        this.activeDrawing.radius = r;
        this.activeDrawing.edgeX = sx;
        this.activeDrawing.edgeY = sy;
        this.liveRadiusPx = Math.round(r);
        this.render();
        return;
      }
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
      if (finished.type === "circle") {
        if (finished.radius >= 3) {
          this.items.push(finished);
          this._emitChange();
          this.onEvent({
            type: "annotate",
            detail: `circle committed (r=${Math.round(finished.radius)}px)`
          });
        }
      } else if (finished.type === "stroke") {
        if (finished.points.length >= 1) {
          this.items.push(finished);
          this._emitChange();
          this.onEvent({
            type: "annotate",
            detail: `stroke committed (${finished.points.length} pts)`
          });
        }
      }
      this.render();
    }
    render() {
      if (!this.ctx || !this.canvas) return;
      const ctx = this.ctx;
      const vw = typeof window !== "undefined" ? window.innerWidth : this.canvas.width;
      const vh = typeof window !== "undefined" ? window.innerHeight : this.canvas.height;
      const scrollX = typeof window !== "undefined" ? window.scrollX || 0 : 0;
      const scrollY = typeof window !== "undefined" ? window.scrollY || 0 : 0;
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
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (item.type === "stroke") {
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
      } else if (item.type === "circle") {
        if (item.radius > 0.5) {
          ctx.beginPath();
          ctx.arc(item.cx, item.cy, item.radius, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (isPreview) {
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
  };

  // extension/shared/config.js
  var DEFAULT_CONFIG = Object.freeze({
    ...DEFAULT_GESTURE_CONFIG,
    ...DEFAULT_CURSOR_CONFIG,
    ...DEFAULT_AIM_ASSIST_CONFIG,
    ...DEFAULT_ANNOTATION_CONFIG,
    showDebugOverlay: true,
    showDiagnostics: false,
    trackerHostMode: "offscreen",
    // Always run tracker in offscreen document (never visible popup window)
    realInputPauseMs: 5e3,
    // Pause virtual cursor for 5s on genuine mouse move or Esc
    // Tab switching gestures (THUMB_LEFT / THUMB_RIGHT)
    tabSwitchEnabled: true,
    tabSwitchHoldDelayMs: 1e3,
    // Hold ~1s before auto-repeat starts
    tabSwitchRepeatMs: 800,
    // Repeat every ~0.8s while held
    tabSwitchCooldownMs: 600,
    // Minimum cooldown between tab switches
    tabSwitchSwapDirection: false,
    // Swap THUMB_LEFT / THUMB_RIGHT directions
    tabSwitchDisabledInAnnotate: true
    // Prevent accidental tab switch while annotating
  });

  // extension/content/content.js
  if (!window.__airMouseContentLoaded) {
    let ensureHostAttached = function() {
      if (!host.isConnected) {
        const mountPoint = document.documentElement || document.body;
        if (mountPoint) mountPoint.appendChild(host);
      }
    }, postToSW = function(msg) {
      if (!contentPort) return false;
      try {
        contentPort.postMessage(msg);
        return true;
      } catch {
        contentPort = null;
        return false;
      }
    }, syncToolbarUI = function() {
      const st = annotator.getState();
      annBorder.hidden = !st.active;
      annToolbar.hidden = !st.active;
      toolName.textContent = st.tool === TOOLS.CIRCLE ? "Circle" : "Pen";
      colorDot.style.background = config.annotationColor;
      countSpan.textContent = `${st.count} ${st.count === 1 ? "item" : "items"}`;
      chipAnnotateBtn.textContent = st.active ? "Annotate: ON" : "Annotate: OFF";
      chipHudBtn.textContent = config.showDiagnostics ? "Latency HUD: ON" : "Latency HUD: OFF";
    }, reportPausedState = function(paused) {
      if (paused === lastReportedPaused) return;
      lastReportedPaused = paused;
      postToSW({ type: "CONTENT_PAUSED", paused });
    }, triggerRealInputPause = function(reason, nowMs = performance.now()) {
      const durationMs = Math.max(1e3, Number(config.realInputPauseMs) || 5e3);
      pausedUntilMs = nowMs + durationMs;
      pauseReason = reason;
      cursor.hide();
      updatePauseUI(nowMs);
    }, isInputPaused = function(nowMs = performance.now()) {
      return manualPaused || nowMs < pausedUntilMs;
    }, updatePauseUI = function(nowMs) {
      const paused = isInputPaused(nowMs);
      reportPausedState(paused);
      chipToggleBtn.dataset.paused = paused ? "true" : "false";
      chipPauseBtn.textContent = paused ? "Resume Cursor" : "Pause Cursor";
      if (!paused) {
        if (!pausePill.hidden) pausePill.hidden = true;
        chipLabel.textContent = chipPanel.hidden ? "Air Mouse \xB7 ON \u25BE" : "Air Mouse \xB7 ON \u25B4";
        return;
      }
      if (manualPaused) {
        pauseLabel.textContent = "Air Mouse paused (manual)";
        chipLabel.textContent = chipPanel.hidden ? "Air Mouse \xB7 PAUSED \u25BE" : "Air Mouse \xB7 PAUSED \u25B4";
      } else {
        const secs = Math.max(1, Math.ceil((pausedUntilMs - nowMs) / 1e3));
        pauseLabel.textContent = `Air Mouse paused (${secs}s \xB7 ${pauseReason})`;
        chipLabel.textContent = chipPanel.hidden ? `Air Mouse \xB7 PAUSED ${secs}s \u25BE` : `Air Mouse \xB7 PAUSED ${secs}s \u25B4`;
      }
      pausePill.hidden = false;
    }, isEditableTarget = function(el) {
      if (!el || !el.tagName) return false;
      const tag = el.tagName.toLowerCase();
      return tag === "input" || tag === "textarea" || tag === "select" || Boolean(el.isContentEditable);
    }, updateDebugChip = function(nowMs) {
      const show = Boolean(config.showDiagnostics);
      debugChip.hidden = !show;
      if (!show) return;
      const connected = lastFrameRxMs > 0 && nowMs - lastFrameRxMs <= 2e3;
      if (!connected && !extensionActive) {
        debugLine1.textContent = "Air Mouse latency: tracker idle";
        debugLine2.textContent = "cam -- | det -- | gest -- | sm -- | sw -- | cs -- | paint -- ms";
        return;
      }
      const pauseTag = isInputPaused(nowMs) ? " [PAUSED]" : "";
      debugLine1.textContent = `Air Mouse \xB7 ${trackerFps || rxMsgsPerSec} fps (paint ${renderFps}) \xB7 E2E ${emaTotalMs.toFixed(1)}ms \xB7 ${lastGestureLabel}${pauseTag}`;
      debugLine2.textContent = `cam ${emaCamMs.toFixed(1)} | det ${emaDetMs.toFixed(1)} | gest ${emaGestMs.toFixed(1)} | sm ${emaSmMs.toFixed(1)} | sw ${emaSwHopMs.toFixed(1)} | cs ${(emaCsHopMs + emaCsProcMs).toFixed(1)} | paint ${emaPaintMs.toFixed(1)} ms`;
    }, handleDeactivate = function() {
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
    }, handleCompactFrame = function(msg) {
      ensureHostAttached();
      const rxPerfMs = performance.now();
      const rxEpochMs = Date.now();
      extensionActive = true;
      rxMsgWindow += 1;
      lastFrameRxMs = rxPerfMs;
      chipWrap.hidden = false;
      if (typeof msg.fps === "number") trackerFps = msg.fps;
      if (Array.isArray(msg.st) && msg.st.length >= 4) {
        emaCamMs = smoothAvg(emaCamMs, msg.st[0]);
        emaDetMs = smoothAvg(emaDetMs, msg.st[1]);
        emaGestMs = smoothAvg(emaGestMs, msg.st[2]);
        emaSmMs = smoothAvg(emaSmMs, msg.st[3]);
      }
      if (typeof msg.ts === "number" && typeof msg.sw === "number") {
        emaSwHopMs = smoothAvg(emaSwHopMs, Math.max(0, msg.sw - msg.ts));
        emaCsHopMs = smoothAvg(emaCsHopMs, Math.max(0, rxEpochMs - msg.sw));
      }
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
      const toolPresent = typeof msg.tg === "number" && msg.tg >= 0;
      const toolGesture = toolPresent ? idToGesture(msg.tg) : GESTURES.IDLE;
      pendingPaintFrame = {
        rxPerfMs,
        capEpochMs: typeof msg.cap === "number" ? msg.cap : msg.ts || 0
      };
      if (!pointerPresent) {
        lastGestureLabel = "NO_HAND";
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
          timestampMs: rxPerfMs
        });
      }
      const annState = annotator.update({
        cursorPos: cursor.getExactScreenCoords(),
        pointerGesture,
        pointerRawGesture,
        pointerPresent,
        toolGesture,
        toolPresent,
        timestampMs: rxPerfMs
      });
      cursor.setAnnotationState({
        active: annState.active,
        tool: annState.tool,
        isDrawing: annState.isDrawing,
        liveRadiusPx: annState.liveRadiusPx,
        color: config.annotationColor,
        charge: annState.charge
      });
      const procMs = performance.now() - rxPerfMs;
      emaCsProcMs = smoothAvg(emaCsProcMs, procMs);
      if (config.showDiagnostics) {
        updateDebugChip(rxPerfMs);
      }
    }, handlePortMessage = function(message) {
      if (!message) return;
      if (message.t === "F") {
        handleCompactFrame(message);
        return;
      }
      if (message.type === "AIR_MOUSE_SETTINGS" && message.settings) {
        Object.assign(config, message.settings);
        if (!config.aimAssistEnabled || !config.aimAssistVisualEnabled) {
          cursor.aimAssist.clearVisualHighlight();
        }
        syncToolbarUI();
        updateDebugChip(performance.now());
        return;
      }
      if (message.type === "AIR_MOUSE_ACTIVE") {
        extensionActive = Boolean(message.enabled);
        chipWrap.hidden = !extensionActive;
        if (!extensionActive) {
          handleDeactivate();
        } else {
          updatePauseUI(performance.now());
        }
        return;
      }
      if (message.type === "AIR_MOUSE_DEACTIVATE") {
        handleDeactivate();
        return;
      }
      if (message.type === "AIR_MOUSE_TOAST" && message.message) {
        ensureHostAttached();
        cursor.showToast(message.message, message.kind || "info");
        return;
      }
      if (message.type === "AIR_MOUSE_HANDOFF") {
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
          cursor.showToast(message.toast, "info");
        }
      }
    }, connectContentPort = function() {
      if (contentPort) return;
      try {
        const port = chrome.runtime.connect({ name: "air-mouse-content" });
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
    }, schedulePortReconnect = function() {
      if (portReconnectTimer !== null) return;
      portReconnectTimer = setTimeout(() => {
        portReconnectTimer = null;
        portReconnectDelayMs = Math.min(4e3, portReconnectDelayMs * 1.8);
        if (chrome.runtime?.id) {
          connectContentPort();
        }
      }, portReconnectDelayMs);
    };
    window.__airMouseContentLoaded = true;
    const config = { ...DEFAULT_CONFIG };
    const staleHost = document.getElementById("air-mouse-extension-root");
    if (staleHost) staleHost.remove();
    const host = document.createElement("div");
    host.id = "air-mouse-extension-root";
    Object.assign(host.style, {
      position: "fixed",
      top: "0",
      left: "0",
      width: "100vw",
      height: "100vh",
      zIndex: "2147483647",
      pointerEvents: "none",
      overflow: "visible",
      display: "block",
      visibility: "visible",
      opacity: "1"
    });
    ensureHostAttached();
    const shadowRoot = host.attachShadow({ mode: "open" });
    const uiStyle = document.createElement("style");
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
    const chipWrap = document.createElement("div");
    chipWrap.className = "am-chip-wrap";
    chipWrap.hidden = true;
    const chipPanel = document.createElement("div");
    chipPanel.className = "am-chip-panel";
    chipPanel.hidden = true;
    const chipPauseBtn = document.createElement("button");
    chipPauseBtn.type = "button";
    chipPauseBtn.className = "am-chip-action";
    chipPauseBtn.dataset.airMenuInteractive = "true";
    chipPauseBtn.textContent = "Pause Cursor";
    const chipAnnotateBtn = document.createElement("button");
    chipAnnotateBtn.type = "button";
    chipAnnotateBtn.className = "am-chip-action";
    chipAnnotateBtn.dataset.airMenuInteractive = "true";
    chipAnnotateBtn.textContent = "Annotate: OFF";
    const chipHudBtn = document.createElement("button");
    chipHudBtn.type = "button";
    chipHudBtn.className = "am-chip-action";
    chipHudBtn.dataset.airMenuInteractive = "true";
    chipHudBtn.textContent = "Latency HUD: OFF";
    const chipOffBtn = document.createElement("button");
    chipOffBtn.type = "button";
    chipOffBtn.className = "am-chip-action am-chip-action--danger";
    chipOffBtn.dataset.airMenuInteractive = "true";
    chipOffBtn.textContent = "Turn Air Mouse OFF";
    chipPanel.append(chipPauseBtn, chipAnnotateBtn, chipHudBtn, chipOffBtn);
    const chipToggleBtn = document.createElement("button");
    chipToggleBtn.type = "button";
    chipToggleBtn.className = "am-chip-toggle";
    chipToggleBtn.dataset.airMenuInteractive = "true";
    chipToggleBtn.dataset.paused = "false";
    const camDot = document.createElement("span");
    camDot.className = "am-cam-dot";
    const chipLabel = document.createElement("span");
    chipLabel.textContent = "Air Mouse \xB7 ON \u25BE";
    chipToggleBtn.append(camDot, chipLabel);
    chipWrap.append(chipPanel, chipToggleBtn);
    shadowRoot.appendChild(chipWrap);
    const debugChip = document.createElement("div");
    debugChip.className = "am-debug-chip";
    debugChip.hidden = true;
    const debugLine1 = document.createElement("div");
    debugLine1.textContent = "Air Mouse latency: waiting for tracker...";
    const debugLine2 = document.createElement("div");
    debugLine2.className = "am-debug-sub";
    debugLine2.textContent = "cam -- | det -- | gest -- | sm -- | sw -- | cs -- | paint -- ms";
    debugChip.append(debugLine1, debugLine2);
    shadowRoot.appendChild(debugChip);
    const pausePill = document.createElement("div");
    pausePill.className = "am-pause-pill";
    pausePill.hidden = true;
    const pauseDot = document.createElement("span");
    pauseDot.className = "am-pause-dot";
    const pauseLabel = document.createElement("span");
    pauseLabel.textContent = "Air Mouse paused";
    pausePill.append(pauseDot, pauseLabel);
    shadowRoot.appendChild(pausePill);
    const annBorder = document.createElement("div");
    annBorder.className = "am-border";
    annBorder.hidden = true;
    const annToolbar = document.createElement("div");
    annToolbar.className = "am-toolbar";
    annToolbar.hidden = true;
    const pulseDot = document.createElement("span");
    pulseDot.className = "am-pulse";
    const statusStrong = document.createElement("strong");
    statusStrong.textContent = "Annotating";
    const toolPill = document.createElement("span");
    toolPill.className = "am-tool-pill";
    const colorDot = document.createElement("span");
    colorDot.className = "am-color-dot";
    const toolName = document.createElement("span");
    toolName.textContent = "Pen";
    toolPill.append(colorDot, toolName);
    const countSpan = document.createElement("span");
    countSpan.style.color = "#94a3b8";
    countSpan.textContent = "0 items";
    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "am-btn";
    undoBtn.dataset.airMenuInteractive = "true";
    undoBtn.textContent = "Undo";
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "am-btn";
    clearBtn.dataset.airMenuInteractive = "true";
    clearBtn.textContent = "Clear All";
    const exitBtn = document.createElement("button");
    exitBtn.type = "button";
    exitBtn.className = "am-btn am-btn--exit";
    exitBtn.dataset.airMenuInteractive = "true";
    exitBtn.textContent = "Exit";
    annToolbar.append(pulseDot, statusStrong, toolPill, countSpan, undoBtn, clearBtn, exitBtn);
    shadowRoot.append(annBorder, annToolbar);
    let contentPort = null;
    let portReconnectTimer = null;
    let portReconnectDelayMs = 300;
    let extensionActive = false;
    const EMA = 0.2;
    const smoothAvg = (prev, val) => prev === 0 ? val : prev * (1 - EMA) + val * EMA;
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
    let lastGestureLabel = "NO_HAND";
    const cursor = new VirtualCursor(config, null, {
      root: shadowRoot,
      onOpenLink: (url) => {
        if (!postToSW({ type: "OPEN_LINK_NEW_TAB", url })) {
          chrome.runtime.sendMessage({ type: "OPEN_LINK_NEW_TAB", url }).catch(() => {
          });
        }
      },
      onPaint: (rafNow) => {
        renderFramesWindow += 1;
        const elapsed = rafNow - renderWindowStartMs;
        if (elapsed >= 500) {
          renderFps = Math.round(renderFramesWindow * 1e3 / elapsed);
          renderFramesWindow = 0;
          renderWindowStartMs = rafNow;
        }
        if (pendingPaintFrame) {
          const paintMs = Math.max(0, rafNow - pendingPaintFrame.rxPerfMs);
          emaPaintMs = smoothAvg(emaPaintMs, paintMs);
          const wallTotal = pendingPaintFrame.capEpochMs > 0 ? Math.max(0, Date.now() - pendingPaintFrame.capEpochMs) : 0;
          const stageSum = emaCamMs + emaDetMs + emaGestMs + emaSmMs + emaSwHopMs + emaCsHopMs + emaCsProcMs + paintMs;
          const totalSample = wallTotal > 0 && wallTotal < 500 ? wallTotal : stageSum;
          emaTotalMs = smoothAvg(emaTotalMs, totalSample);
          pendingPaintFrame = null;
        }
      }
    });
    const annotator = new AnnotationOverlay({
      config,
      root: shadowRoot,
      onModeChange: (active) => {
        postToSW({ type: "ANNOTATION_MODE", active });
        cursor.setAnnotationState({
          active,
          tool: annotator.tool,
          isDrawing: false,
          liveRadiusPx: 0,
          color: config.annotationColor,
          charge: { active: false, progress: 0, label: "", color: "#22d3ee" }
        });
        syncToolbarUI();
      },
      onToolChange: (tool) => {
        cursor.setAnnotationState({
          active: annotator.active,
          tool,
          isDrawing: annotator.getState().isDrawing,
          liveRadiusPx: annotator.liveRadiusPx,
          color: config.annotationColor
        });
        syncToolbarUI();
      },
      onChange: syncToolbarUI
    });
    undoBtn.addEventListener("click", () => annotator.undo("toolbar"));
    clearBtn.addEventListener("click", () => annotator.clear("toolbar"));
    exitBtn.addEventListener("click", () => annotator.exit("toolbar"));
    let pausedUntilMs = 0;
    let manualPaused = false;
    let pauseReason = "";
    let lastReportedPaused = false;
    let lastRealMoveX = null;
    let lastRealMoveY = null;
    chipToggleBtn.addEventListener("click", () => {
      chipPanel.hidden = !chipPanel.hidden;
      updatePauseUI(performance.now());
    });
    chipPauseBtn.addEventListener("click", () => {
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
    chipAnnotateBtn.addEventListener("click", () => {
      annotator.toggle("chip");
      chipPanel.hidden = true;
    });
    chipHudBtn.addEventListener("click", () => {
      config.showDiagnostics = !config.showDiagnostics;
      postToSW({ type: "SET_DIAGNOSTICS", enabled: config.showDiagnostics });
      syncToolbarUI();
      updateDebugChip(performance.now());
      chipPanel.hidden = true;
    });
    chipOffBtn.addEventListener("click", () => {
      chipPanel.hidden = true;
      if (!postToSW({ type: "SET_ENABLED", enabled: false })) {
        chrome.runtime.sendMessage({ type: "SET_ENABLED", enabled: false }).catch(() => {
        });
      }
    });
    window.addEventListener(
      "keydown",
      (e) => {
        if (!e.isTrusted || isSyntheticEvent(e)) return;
        if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && (e.code === "KeyA" || e.key.toLowerCase() === "a") && !e.repeat && !isEditableTarget(e.target)) {
          e.preventDefault();
          if (!postToSW({ type: "TOGGLE_ENABLED", reason: "shortcut" })) {
            chrome.runtime.sendMessage({ type: "TOGGLE_ENABLED", reason: "shortcut" }).catch(() => {
            });
          }
          return;
        }
        if (e.key === "Escape" && (extensionActive || lastFrameRxMs > 0)) {
          triggerRealInputPause("Esc");
        }
      },
      { capture: true }
    );
    window.addEventListener(
      "mousemove",
      (e) => {
        if (!e.isTrusted || isSyntheticEvent(e)) return;
        const now = performance.now();
        if (lastRealMoveX !== null && Math.hypot(e.clientX - lastRealMoveX, e.clientY - lastRealMoveY) < 2.5) {
          return;
        }
        lastRealMoveX = e.clientX;
        lastRealMoveY = e.clientY;
        if (extensionActive || lastFrameRxMs > 0 && now - lastFrameRxMs <= 2500) {
          triggerRealInputPause("mouse", now);
        }
      },
      { passive: true }
    );
    window.addEventListener(
      "mousedown",
      (e) => {
        if (!e.isTrusted || isSyntheticEvent(e)) return;
        const now = performance.now();
        if (extensionActive || lastFrameRxMs > 0 && now - lastFrameRxMs <= 2500) {
          const path = typeof e.composedPath === "function" ? e.composedPath() : [];
          if (path.includes(chipPauseBtn)) return;
          triggerRealInputPause("mouse", now);
        }
      },
      { passive: true }
    );
    let lastSwLatencyPostMs = 0;
    setInterval(() => {
      const now = performance.now();
      const elapsed = now - rxWindowStartMs;
      if (elapsed >= 950) {
        rxMsgsPerSec = Math.round(rxMsgWindow * 1e3 / Math.max(250, elapsed));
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
      if (extensionActive && now - lastSwLatencyPostMs >= 1e3) {
        lastSwLatencyPostMs = now;
        postToSW({
          type: "CONTENT_LATENCY",
          latency: {
            contentHopMs: Number(emaCsHopMs.toFixed(1)),
            contentProcMs: Number((emaCsHopMs + emaCsProcMs).toFixed(1)),
            paintMs: Number(emaPaintMs.toFixed(1)),
            totalMs: Number(emaTotalMs.toFixed(1)),
            renderFps
          }
        });
      }
    }, 500);
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message) return false;
      handlePortMessage(message);
      sendResponse({ ok: true });
      return false;
    });
    connectContentPort();
  }
})();
