/**
 * shared/inputDispatcher.js — Swappable DOM input-dispatch interface.
 *
 * Isolates all pointer/mouse/contextmenu event synthesis behind a single class
 * interface (`SyntheticInputDispatcher`). A future phase can swap in a
 * `DebuggerInputDispatcher` backed by `chrome.debugger` (`Input.dispatchMouseEvent`)
 * for trusted (`isTrusted === true`) browser input without touching cursor.js.
 *
 * Includes:
 * - Privacy protection: never reads or logs `<input>` / password field values.
 * - Graceful detection of untrusted-event limitations (file pickers, fullscreen,
 *   popup-blocked links, clipboard writes) via `onUntrustedBlocked` callback.
 */

const SYNTHETIC_EVENTS = new WeakSet();

/**
 * Tag a synthetic event created by Air Mouse so listeners can distinguish it
 * cleanly from genuine user input (`ev.isTrusted === true`).
 */
export function tagSyntheticEvent(ev) {
  if (ev && typeof ev === 'object') {
    SYNTHETIC_EVENTS.add(ev);
    try {
      Object.defineProperty(ev, '__airMouseSynthetic', { value: true, configurable: true });
    } catch {
      // Ignore if frozen
    }
  }
  return ev;
}

/**
 * Returns true if the event was dispatched by Air Mouse (or any script).
 */
export function isSyntheticEvent(ev) {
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

/**
 * Privacy-safe element description. Never inspects `.value` of inputs or password fields.
 */
export function isPasswordField(el) {
  if (!el || el.tagName?.toLowerCase() !== 'input') return false;
  const type = String(el.type || el.getAttribute?.('type') || '').toLowerCase();
  if (type === 'password') return true;
  const ac = String(el.getAttribute?.('autocomplete') || '').toLowerCase();
  return ac.includes('password');
}

export function describeTargetSafe(el) {
  if (!el) return 'none';
  if (typeof window !== 'undefined' && el === window) return 'window';
  if (isPasswordField(el)) return 'password field';

  const tag = el.tagName ? el.tagName.toLowerCase() : 'node';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    const label =
      el.dataset?.targetName ||
      el.getAttribute?.('aria-label') ||
      (el.id ? `#${el.id}` : '') ||
      tag;
    return label;
  }

  const label =
    el.dataset?.targetName ||
    el.getAttribute?.('aria-label') ||
    (el.id ? `#${el.id}` : '') ||
    el.textContent?.trim().slice(0, 24) ||
    tag;
  return label;
}

/**
 * Resolve element at viewport (x, y), piercing accessible same-origin iframes
 * safely (cross-origin iframes fall back gracefully without throwing).
 */
export function resolveElementAtPoint(x, y, shadowRoot = null) {
  // Check custom UI inside our Shadow DOM first (context menu, control chip, annotation toolbar)
  if (shadowRoot && typeof shadowRoot.elementFromPoint === 'function') {
    const shadowHit = shadowRoot.elementFromPoint(x, y);
    const interactive = shadowHit?.closest?.('[data-air-menu-interactive="true"]') ||
      (shadowHit?.dataset?.airMenuInteractive === 'true' ? shadowHit : null);
    if (interactive) {
      return {
        target: interactive,
        clientX: x,
        clientY: y,
        view: window,
        inShadowMenu: true,
      };
    }
  }

  let doc = document;
  let win = window;
  let cx = x;
  let cy = y;
  let el = doc.elementFromPoint(cx, cy) || doc.body;

  // Traverse into same-origin iframes (max depth 3)
  let depth = 0;
  while (el && el.tagName === 'IFRAME' && depth < 3) {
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
      // Cross-origin iframe — cannot pierce; stop safely at iframe element
      break;
    }
  }

  return {
    target: el || document.body,
    clientX: cx,
    clientY: cy,
    view: win,
    inShadowMenu: false,
  };
}

function looksLikeFullscreenTrigger(el) {
  if (!el || typeof el.closest !== 'function') return false;
  const candidate = el.closest('button, [role="button"]') || el;
  const hint = [
    candidate.getAttribute?.('aria-label'),
    candidate.getAttribute?.('title'),
    candidate.className,
    candidate.id,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hint.includes('fullscreen') || hint.includes('full screen');
}

function needsFocusOnClick(el) {
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (el.isContentEditable) return true;
  return false;
}

export class SyntheticInputDispatcher {
  /**
   * @param {{ onUntrustedBlocked?: (reason: string) => void }} [options]
   */
  constructor({ onUntrustedBlocked } = {}) {
    this.onUntrustedBlocked = onUntrustedBlocked || (() => {});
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
      pointerType: 'mouse',
      isPrimary: true,
      ...overrides,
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
          'pointerout',
          this._makeEventInit(x, y, view, { buttons, relatedTarget: nextTarget })
        )
      );
      this._dispatch(
        prevTarget,
        new MouseEvent(
          'mouseout',
          this._makeEventInit(x, y, view, { buttons, relatedTarget: nextTarget })
        )
      );
      for (const el of prevChain) {
        if (!nextSet.has(el)) {
          if (el.dataset) delete el.dataset.airHover;
          this._dispatch(
            el,
            new PointerEvent(
              'pointerleave',
              this._makeEventInit(x, y, view, {
                bubbles: false,
                cancelable: false,
                buttons,
                relatedTarget: nextTarget,
              })
            )
          );
          this._dispatch(
            el,
            new MouseEvent(
              'mouseleave',
              this._makeEventInit(x, y, view, {
                bubbles: false,
                cancelable: false,
                buttons,
                relatedTarget: nextTarget,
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
          'pointerover',
          this._makeEventInit(x, y, view, { buttons, relatedTarget: prevTarget })
        )
      );
      this._dispatch(
        nextTarget,
        new MouseEvent(
          'mouseover',
          this._makeEventInit(x, y, view, { buttons, relatedTarget: prevTarget })
        )
      );
      for (let i = nextChain.length - 1; i >= 0; i--) {
        const el = nextChain[i];
        if (!prevSet.has(el)) {
          if (el.dataset) el.dataset.airHover = 'true';
          this._dispatch(
            el,
            new PointerEvent(
              'pointerenter',
              this._makeEventInit(x, y, view, {
                bubbles: false,
                cancelable: false,
                buttons,
                relatedTarget: prevTarget,
              })
            )
          );
          this._dispatch(
            el,
            new MouseEvent(
              'mouseenter',
              this._makeEventInit(x, y, view, {
                bubbles: false,
                cancelable: false,
                buttons,
                relatedTarget: prevTarget,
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
    this._dispatch(target, new PointerEvent('pointermove', init));
    this._dispatch(target, new MouseEvent('mousemove', init));
  }

  leftClick(target, x, y, { view = window } = {}) {
    if (!target) return { ok: false };

    // Detect elements whose native actions require a trusted OS user gesture
    const fileInput =
      target.tagName === 'INPUT' && String(target.type).toLowerCase() === 'file'
        ? target
        : target.closest?.('label')?.control?.type === 'file'
          ? target.closest('label').control
          : null;

    const maybeFullscreen = looksLikeFullscreenTrigger(target);
    const fsBefore = typeof document !== 'undefined' ? document.fullscreenElement : null;

    const downInit = this._makeEventInit(x, y, view, { button: 0, buttons: 1 });
    const upInit = this._makeEventInit(x, y, view, { button: 0, buttons: 0 });

    if (target.dataset) target.dataset.airActive = 'true';
    this._dispatch(target, new PointerEvent('pointerdown', downInit));
    this._dispatch(target, new MouseEvent('mousedown', downInit));

    // Only focus editable controls AND only when this document is visible and already has focus
    // (calling element.focus() when unfocused steals focus and closes Chrome's extension popup!).
    const docFocused =
      typeof document === 'undefined' || typeof document.hasFocus !== 'function'
        ? true
        : !document.hidden && document.visibilityState === 'visible' && document.hasFocus();
    if (docFocused && needsFocusOnClick(target) && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        // Ignore non-focusable targets
      }
    }

    this._dispatch(target, new PointerEvent('pointerup', upInit));
    this._dispatch(target, new MouseEvent('mouseup', upInit));
    this._dispatch(target, new MouseEvent('click', upInit));

    setTimeout(() => {
      if (target.dataset) delete target.dataset.airActive;
    }, 140);

    if (fileInput) {
      this.onUntrustedBlocked('This page needs a real click (file picker requires a trusted click)');
      return { ok: false, blocked: 'file-picker' };
    }

    if (maybeFullscreen && typeof document !== 'undefined') {
      setTimeout(() => {
        if (document.fullscreenElement === fsBefore) {
          this.onUntrustedBlocked('This page needs a real click (fullscreen requires a trusted click)');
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
      cancelable: true,
    });

    this._dispatch(target, new PointerEvent('pointerdown', downInit));
    this._dispatch(target, new MouseEvent('mousedown', downInit));
    this._dispatch(target, new PointerEvent('pointerup', upInit));
    this._dispatch(target, new MouseEvent('mouseup', upInit));

    const ctxEvent = new MouseEvent('contextmenu', ctxInit);
    const notCancelled = this._dispatch(target, ctxEvent);
    const defaultPrevented = ctxEvent.defaultPrevented || !notCancelled;

    return { defaultPrevented };
  }

  holdStart(target, x, y, { view = window } = {}) {
    if (!target) return;
    const downInit = this._makeEventInit(x, y, view, { button: 0, buttons: 1 });
    if (target.dataset) target.dataset.airActive = 'true';
    this._dispatch(target, new PointerEvent('pointerdown', downInit));
    this._dispatch(target, new MouseEvent('mousedown', downInit));
  }

  holdEnd(target, x, y, { view = window } = {}) {
    if (!target) return;
    const upInit = this._makeEventInit(x, y, view, { button: 0, buttons: 0 });
    this._dispatch(target, new PointerEvent('pointerup', upInit));
    this._dispatch(target, new MouseEvent('mouseup', upInit));
  }

  scroll(container, stepPx) {
    if (!container || stepPx === 0) return;
    if (container === window) {
      window.scrollBy(0, stepPx);
    } else {
      container.scrollTop += stepPx;
    }
  }
}
