/**
 * extension/offscreen/timer-worker.js — Dedicated Web Worker ticker.
 *
 * Chrome throttles requestAnimationFrame and page-level setInterval in hidden
 * offscreen documents, but Dedicated Worker timers stay unthrottled.
 */

let tickTimer = null;

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'start') {
    if (tickTimer !== null) clearInterval(tickTimer);
    const intervalMs = Math.max(16, Number(msg.intervalMs) || 33);
    tickTimer = setInterval(() => {
      self.postMessage({ type: msg.eventName || 'tick', ts: Date.now() });
    }, intervalMs);
  } else if (msg.type === 'stop') {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }
};

