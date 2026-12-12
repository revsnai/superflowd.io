// In-page wake-ups: what a server gets from LISTEN/NOTIFY and its notifiers. A waiter is armed before a look, so a
// wake-up between the look and the wait is not lost; every wait also has a timeout, so a missed wake-up only delays.
// Timers in a background tab are throttled by the browser (to once a second, later once a minute): waits then end late.

const armed = new Map();
const listeners = new Set();

export const bus = {
  /** A waiter for `key`, armed now. */
  waiter(key) {
    let wake;
    let fired = false;
    const p = new Promise((r) => { wake = r; });
    const w = { fire: () => { fired = true; wake(); } };
    if (!armed.has(key)) armed.set(key, new Set());
    armed.get(key).add(w);
    return {
      wait(ms) {
        if (fired) { armed.get(key)?.delete(w); return Promise.resolve(true); }
        let t;
        return Promise.race([p.then(() => true), new Promise((r) => { t = setTimeout(() => r(false), ms); })])
          .finally(() => { clearTimeout(t); armed.get(key)?.delete(w); });
      },
    };
  },
  /** Wakes every waiter armed for `key`, and tells the listeners (the page redraws). */
  emit(key, data) {
    const ws = armed.get(key);
    if (ws) { armed.delete(key); for (const w of ws) w.fire(); }
    for (const l of listeners) { try { l(key, data); } catch { /* a listener's problem is its own */ } }
  },
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
};

/** A sleep that `cancelled()` ends early, looking every 50 ms (the engine's backoff and sleeps). */
export async function sleep(ms, cancelled = () => false) {
  const end = Date.now() + ms;
  while (!cancelled()) {
    const left = end - Date.now();
    if (left <= 0) return;
    await new Promise((r) => setTimeout(r, Math.min(left, 50)));
  }
}
