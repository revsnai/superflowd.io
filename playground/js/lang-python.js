// A Web Worker that runs playground steps written in Python, with Pyodide 314.0.8 (CPython in WebAssembly), vendored
// in vendor/pyodide (the core only: no packages). It is started by js/langs.js when the visitor picks Python, and
// stopped by it when a step runs too long. The step's code runs in a fresh module each call, through
// langs/python/platform_sdk.py (the SDK's stand-in) and langs/python/pydantic.py; its calls to the run (inbox, usage)
// are asked of the page. Once Pyodide is loaded the worker locks itself down (js/lockdown.js): no network, no
// storage, no eval; its WebAssembly memory is capped at 512 MiB.
import { lockdown, capMemory, probe, cspProbe } from './lockdown.js';

capMemory(512);
const base = new URL('../', import.meta.url);
let runStep = null;
let printed = '';
const cancelled = new Set();
const asks = new Map();
let q = 0;

function ask(id, kind, args) {
  return new Promise((resolve, reject) => {
    q += 1;
    asks.set(q, { resolve, reject });
    postMessage({ t: 'ask', id, q, kind, args });
  });
}

async function init() {
  const t0 = performance.now();
  const { loadPyodide } = await import('../vendor/pyodide/pyodide.mjs');
  const py = await loadPyodide({
    indexURL: new URL('vendor/pyodide/', base).href,
    stdout: (s) => { if (printed.length < 65536) printed += `${s}\n`; },
    stderr: (s) => { if (printed.length < 65536) printed += `${s}\n`; },
  });
  const [sdk, pyd] = await Promise.all(['platform_sdk.py', 'pydantic.py']
    .map((f) => fetch(new URL(`langs/python/${f}`, base)).then((r) => { if (!r.ok) throw new Error(`${f}: ${r.status}`); return r.text(); })));
  py.FS.mkdirTree('/sdk');
  py.FS.writeFile('/sdk/platform_sdk.py', sdk);
  py.FS.writeFile('/sdk/pydantic.py', pyd);
  py.runPython("import sys; sys.path.insert(0, '/sdk'); import asyncio, json, platform_sdk, pydantic");
  runStep = py.pyimport('platform_sdk').run_step;
  for (const k of ['loadPackage', 'loadPackagesFromImports', 'mountNativeFS', 'mountNodeFS']) {
    if (k in py) Object.defineProperty(py, k, { value: () => { throw new TypeError(`pyodide.${k} is not available to a playground step`); }, writable: false, configurable: false });
  }
  lockdown();
  return { ms: Math.round(performance.now() - t0), version: py.version };
}

async function run(m) {
  printed = '';
  const host = {
    progress: (line) => postMessage({ t: 'progress', id: m.id, line: String(line) }),
    cancelled: () => cancelled.has(m.id),
    call: (kind, args) => ask(m.id, kind, args),
  };
  let outcome;
  try {
    outcome = JSON.parse(await runStep(m.code, m.step, JSON.stringify(m.call), host));
  } catch (e) {
    outcome = { kind: 'failed', error: `${e.name}: ${e.message}` };
  }
  outcome.output = printed;
  cancelled.delete(m.id);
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
