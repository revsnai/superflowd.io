// A Web Worker that runs playground steps written in Go, with yaegi (the Go interpreter, in Go) compiled to
// WebAssembly with Go 1.27.5 (langs/go/stepvm.wasm, built by tools/24-build-stepvm.sh; wasm_exec.js is that
// toolchain's). It is started by js/langs.js when the visitor picks Go, and stopped by it when a step runs too long
// or the module stops (its memory is capped at 512 MiB in the module itself: Go then ends with "out of memory").
// The step's code can import only what the module gives yaegi (some of the standard library and the SDK's
// stand-in): no os, net, syscall or syscall/js. Once the module runs, the worker locks itself down (js/lockdown.js).
import '../langs/go/wasm_exec.js';
import { lockdown, probe, cspProbe } from './lockdown.js';

const cancelled = new Set();
/** Why the Go module stopped: its fatal error's line ("fatal error: out of memory"), not the goroutine dump after it. */
const why = () => tail.find((l) => /fatal error|out of memory|^panic:/.test(l)) || tail.slice(-3).join('\n') || 'the Go module stopped';
const asks = new Map();
let q = 0;
let tail = [];
let go = null;
for (const k of ['log', 'error', 'warn']) {          // the Go runtime's own messages (a fatal error) go to the console
  const real = console[k].bind(console);
  console[k] = (...a) => { tail.push(a.join(' ')); tail = tail.slice(-400); real(...a); };
}

function ask(id, kind, args) {
  return new Promise((resolve, reject) => {
    q += 1;
    asks.set(q, { resolve, reject });
    postMessage({ t: 'ask', id, q, kind, args });
  });
}

async function init() {
  const t0 = performance.now();
  go = new globalThis.Go();
  const { instance } = await WebAssembly.instantiateStreaming(fetch(new URL('../langs/go/stepvm.wasm', import.meta.url)), go.importObject);
  go.run(instance).then(
    () => postMessage({ t: 'exit', error: why() }),
    (e) => postMessage({ t: 'exit', error: `${e}: ${why()}` }));
  for (let i = 0; !globalThis.superflowdGo && i < 100; i++) await new Promise((r) => setTimeout(r, 10));
  if (!globalThis.superflowdGo) throw new Error('the Go module did not start');
  lockdown();
  return { ms: Math.round(performance.now() - t0), version: 'yaegi v0.16.3, go1.27.5' };
}

async function run(m) {
  const host = {
    progress: (line) => postMessage({ t: 'progress', id: m.id, line: String(line) }),
    cancelled: () => cancelled.has(m.id),
    call: (kind, args) => ask(m.id, kind, args),
  };
  let outcome;
  try {
    outcome = JSON.parse(await globalThis.superflowdGo.run(JSON.stringify({ code: m.code, func: m.func, ...m.call }), host));
  } catch (e) {
    outcome = { kind: 'failed', error: `${e.name}: ${e.message}` };
  }
  cancelled.delete(m.id);
  if (go.exited) { postMessage({ t: 'exit', error: why() }); return; }   // out of memory
  postMessage({ t: 'done', id: m.id, outcome });
}

onmessage = (e) => {
  const m = e.data;
  if (m.t === 'init') init().then((r) => postMessage({ t: 'ready', ...r }), (err) => postMessage({ t: 'fatal', error: String(err && err.stack || err) }));
  else if (m.t === 'run') run(m);
  else if (m.t === 'ping') postMessage({ t: 'pong', n: m.n });
  else if (m.t === 'cancel') cancelled.add(m.id);
  else if (m.t === 'answer') {
    const a = asks.get(m.q);
    asks.delete(m.q);
    if (a) (m.ok ? a.resolve(m.text) : a.reject(new Error(m.error)));
  } else if (m.t === 'probe') postMessage({ t: 'probe', result: probe() });
  else if (m.t === 'csp-probe') postMessage({ t: 'probe', result: cspProbe() });
};
