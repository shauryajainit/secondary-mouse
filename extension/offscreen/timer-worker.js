/**
 * extension/offscreen/timer-worker.js — Dedicated Web Worker ticker.
 *
 * Chrome throttles requestAnimationFrame and page-level setInterval in hidden
 * offscreen documents, whereas Dedicated Worker timers stay unthrottled.
 *
 * Supports:
 * - One-shot 'schedule' (setTimeout) for frame pacing: guarantees the next tick is
 *   only scheduled AFTER the current detection completes, so frames NEVER queue up
 *   and the shared extension renderer thread always has breathing room for popups.
 * - Periodic 'start' (setInterval) for low-rate maintenance (heartbeat / watchdog).
 */

let intervalTimer = null;
let oneshotTimer = null;

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'schedule') {
    if (oneshotTimer !== null) clearTimeout(oneshotTimer);
    const delayMs = Math.max(4, Number(msg.delayMs) || 33);
    const eventName = msg.eventName || 'tick';
    oneshotTimer = setTimeout(() => {
      oneshotTimer = null;
      self.postMessage({ type: eventName, ts: Date.now() });
    }, delayMs);
  } else if (msg.type === 'start') {
    if (intervalTimer !== null) clearInterval(intervalTimer);
    const intervalMs = Math.max(16, Number(msg.intervalMs) || 33);
    const eventName = msg.eventName || 'tick';
    intervalTimer = setInterval(() => {
      self.postMessage({ type: eventName, ts: Date.now() });
    }, intervalMs);
  } else if (msg.type === 'stop') {
    if (intervalTimer !== null) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (oneshotTimer !== null) {
      clearTimeout(oneshotTimer);
      oneshotTimer = null;
    }
  }
};
