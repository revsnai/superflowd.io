// What a playground step's Web Worker takes away from itself once its interpreter is loaded, before it runs any of
// the visitor's code (js/lang-python.js, js/lang-go.js). A dedicated worker has no DOM and no access to the page;
// this removes what it would still have:
// - the network: fetch, XMLHttpRequest, WebSocket(Stream), EventSource, WebTransport, importScripts, and new workers
//   (Worker, SharedWorker) or channels (BroadcastChannel) that would come with their own;
// - the origin's storage: indexedDB, caches, navigator.storage (the origin private file system);
// - JavaScript from text: eval, the Function constructors (also as any function's .constructor), and setTimeout or
//   setInterval with a string.
// Each is replaced, on the global object and on every prototype that defines it, by a function that throws, and made
// non-configurable, so the step's code (Python reaches JavaScript through Pyodide's `js` module) cannot put it back.
// capMemory() caps a WebAssembly memory that JavaScript grows (Pyodide's: emscripten grows it with Memory.grow).

const RealFunction = Function;        // kept here only for cspProbe()

const refuse = (what) => function refused() {
  throw new TypeError(`${what} is not available to a playground step (no network, no storage, no eval)`);
};

function kill(obj, name, what = name) {
  for (let o = obj; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, name);
    if (!d) continue;
    Object.defineProperty(o, name, d.get || d.set
      ? { get: refuse(what), set: undefined, enumerable: d.enumerable, configurable: false }
      : { value: refuse(what), writable: false, enumerable: d.enumerable, configurable: false });
  }
}

/** A constructor that throws when called or constructed, and keeps `instanceof` working. */
const blocked = (C, what) => new Proxy(C, { apply: refuse(what), construct: refuse(what) });

export const BLOCKED = ['fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'EventSource', 'WebTransport',
  'importScripts', 'Worker', 'SharedWorker', 'BroadcastChannel', 'indexedDB', 'caches', 'eval'];

export function lockdown() {
  for (const name of BLOCKED) kill(globalThis, name);
  if (globalThis.navigator) kill(globalThis.navigator, 'storage', 'navigator.storage');
  if (globalThis.StorageManager) kill(globalThis.StorageManager.prototype, 'getDirectory', 'navigator.storage.getDirectory');
  const ctors = [Function, (async function () {}).constructor, (function* () {}).constructor, (async function* () {}).constructor];
  for (const C of ctors) {
    Object.defineProperty(C.prototype, 'constructor', { value: blocked(C, 'the Function constructor'), writable: false, configurable: false });
  }
  Object.defineProperty(globalThis, 'Function', { value: blocked(Function, 'the Function constructor'), writable: false, configurable: false });
  for (const name of ['setTimeout', 'setInterval']) {
    const real = globalThis[name];
    Object.defineProperty(globalThis, name, {
      value: function timer(fn, ...rest) {
        if (typeof fn !== 'function') throw new TypeError(`${name} with a string is not available to a playground step`);
        return real.call(globalThis, fn, ...rest);
      },
      writable: false, configurable: false,
    });
  }
}

/** Caps every WebAssembly memory that JavaScript grows at `mib` MiB: a grow past it fails (emscripten: out of memory). */
export function capMemory(mib) {
  const grow = WebAssembly.Memory.prototype.grow;
  const pages = mib * 16;
  Object.defineProperty(WebAssembly.Memory.prototype, 'grow', {
    value: function capped(delta) {
      if (this.buffer.byteLength / 65536 + Number(delta) > pages) throw new RangeError(`a playground step's memory is capped at ${mib} MiB`);
      return grow.call(this, delta);
    },
    writable: false, configurable: false,
  });
}

/** What the worker's own checks find (the browser test asks for it): each blocked name refuses. */
export function probe() {
  const out = {};
  const tries = {
    fetch: () => fetch('/'), XMLHttpRequest: () => new XMLHttpRequest(), WebSocket: () => new WebSocket('ws://127.0.0.1:9'),
    EventSource: () => new EventSource('/'), importScripts: () => importScripts('/x.js'), Worker: () => new Worker('/x.js'),
    indexedDB: () => indexedDB.open('x'), caches: () => caches.open('x'), eval: () => eval('1'),
    Function: () => Function('return 1')(), 'fn.constructor': () => (() => 0).constructor('return 1')(),
    'setTimeout(string)': () => setTimeout('1', 0), 'navigator.storage': () => navigator.storage.getDirectory(),
  };
  for (const [k, f] of Object.entries(tries)) {
    try { const r = f(); out[k] = r && typeof r.then === 'function' ? 'ALLOWED (a promise)' : 'ALLOWED'; } catch (e) { out[k] = `refused: ${e.name}`; }
  }
  return out;
}

/** Whether the browser itself lets this worker compile JavaScript from text (its own Content-Security-Policy, if it has
 *  one): the browser test asks once, at its end. Compiles a fixed string, with the Function kept before lockdown(). */
export function cspProbe() {
  try { return RealFunction('return 1')() === 1 ? 'allowed (the worker has no CSP of its own)' : '?'; } catch (e) { return `refused by the worker's own CSP (${e.name})`; }
}
