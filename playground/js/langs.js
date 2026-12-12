// Steps written by the visitor, in Python (Pyodide) or Go (yaegi), each run in a dedicated Web Worker of its own
// (js/lang-python.js, js/lang-go.js): never on the page's thread, with no access to its DOM or storage, and no
// network (js/lockdown.js). Nothing is loaded until a step is set to that language: then its worker starts, and its
// interpreter is fetched once (Pyodide 13 MB, the Go runner about 8 MB, both cached by the browser).
//
// The limits of one step call, enforced here, from outside its worker:
// - busy: the worker answers a ping each second; a step that keeps it busy BUSY_MS without answering (an endless loop
//   that never awaits) is stopped by terminating the worker: the step fails, "timed out", and is not retried;
// - wall: a step may run WALL_MS in all, not counting its waits for the run's inbox (the approval step waits for a
//   person for as long as its own timeoutSeconds allows);
// - memory: 512 MiB of WebAssembly memory (capped inside each worker: Pyodide's grows fail, Go's module has a maximum);
//   a Go module out of memory stops, and the step fails.
// A worker runs one step at a time; up to MAX_WORKERS of a language run side by side, and IDLE_KEPT idle ones stay.

import { bus } from './bus.js';
import { Cancelled, PermanentFailure } from './steps.js';

export const BUSY_MS = 5000;
export const WALL_MS = 60000;
export const MAX_WORKERS = 4;
export const IDLE_KEPT = 2;
export const LANGS = { python: 'lang-python.js', go: 'lang-go.js' };

/** A failed step's message as the language's SDK reports it (no "Error: " added by the in-page worker). */
export class StepFailed extends Error {
  constructor(message) { super(message); this.name = 'StepFailed'; this.stepMessage = message; }
}

let seq = 0;

class Box {
  constructor(lang) {
    this.lang = lang;
    this.w = new Worker(new URL(`./${LANGS[lang]}`, import.meta.url), { type: 'module', name: `superflowd-${lang}-step` });
    this.busy = false;
    this.dead = false;
    this.listeners = new Set();
    this.w.onmessage = (e) => { for (const f of [...this.listeners]) f(e.data); };
    this.w.onerror = (e) => { e.preventDefault?.(); this.fail(`the ${lang} worker failed: ${e.message || 'an error'}`); };
    this.ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`the ${lang} interpreter did not load in 90 s`)), 90000);
      const on = (m) => {
        if (m.t === 'ready') { clearTimeout(t); this.listeners.delete(on); this.info = m; resolve(m); }
        if (m.t === 'fatal') { clearTimeout(t); this.listeners.delete(on); reject(new Error(m.error)); }
      };
      this.listeners.add(on);
      this.failReady = (msg) => { clearTimeout(t); reject(new Error(msg)); };
    });
    this.ready.catch(() => this.terminate());
    this.w.postMessage({ t: 'init' });
  }

  fail(msg) { this.failReady?.(msg); for (const f of [...this.listeners]) f({ t: 'exit', error: msg }); this.terminate(); }

  terminate() { if (!this.dead) { this.dead = true; this.w.terminate(); } }

  /** One step call; ctx is the in-page worker's (js/worker.js). Answers the outcome {result} or {kind, error, line}. */
  call(code, step, func, call, ctx) {
    const id = ++seq;
    const w = this.w;
    return new Promise((resolve) => {
      let lastPong = Date.now();
      let n = 0;
      let waiting = 0;            // inbox waits outstanding
      let active = 0;             // ms run, not counting inbox waits
      let last = Date.now();
      const end = (outcome) => { clearInterval(tick); this.listeners.delete(on); resolve(outcome); };
      const stop = (error) => { this.terminate(); end({ kind: 'permanent', error, timedOut: true }); };
      const tick = setInterval(async () => {
        const now = Date.now();
        if (!waiting) active += now - last;
        last = now;
        if (now - lastPong > BUSY_MS) return stop(`timed out: the step kept its ${this.lang} worker busy for ${BUSY_MS / 1000} s without yielding (an endless loop?); its worker was stopped (a playground limit; not retried)`);
        if (active > WALL_MS) return stop(`timed out: the step ran for ${WALL_MS / 1000} s (a playground limit; not retried)`);
        n += 1;
        w.postMessage({ t: 'ping', n });
        try { await ctx.checkCancelled(); } catch { w.postMessage({ t: 'cancel', id }); }
      }, 1000);
      const on = async (m) => {
        if (m.t === 'pong') { lastPong = Date.now(); return; }
        if (m.t === 'exit') { end({ kind: 'failed', error: `the ${this.lang} worker stopped: ${String(m.error).slice(-600)}` }); this.terminate(); return; }
        if (m.id !== id) return;
        if (m.t === 'progress') ctx.progress(String(m.line).slice(0, 2000));
        else if (m.t === 'done') end(m.outcome && typeof m.outcome === 'object' ? m.outcome : { kind: 'failed', error: 'no outcome' });
        else if (m.t === 'ask') {
          let args = {};
          try { args = JSON.parse(m.args); } catch { /* none */ }
          try {
            let text;
            if (m.kind === 'inbox') {
              waiting += 1;
              try { text = JSON.stringify(await ctx.inbox(Math.min(60, Math.max(0, Number(args.timeout) || 0)))); } finally { waiting -= 1; }
            } else if (m.kind === 'usage') {
              text = JSON.stringify(await ctx.usage({ inputTokens: Number(args.inputTokens) || 0, outputTokens: Number(args.outputTokens) || 0,
                cost: Number(args.cost) || 0, calls: args.calls === undefined ? 1 : Number(args.calls) || 0 }));
            } else throw new Error(`no call ${m.kind}`);
            if (!this.dead) w.postMessage({ t: 'answer', q: m.q, ok: true, text });
          } catch (e) { if (!this.dead) w.postMessage({ t: 'answer', q: m.q, ok: false, error: e.message }); }
        }
      };
      this.listeners.add(on);
      w.postMessage({ t: 'run', id, code, step, func, call });
    });
  }
}

/** Go's name of a step function: fetch-rate -> fetchRate. */
export const goFunc = (step) => step.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

export class Langs {
  constructor() {
    this.pools = { python: [], go: [] };
    this.waiting = { python: [], go: [] };
    this.last = new Map();         // step type -> {lang, ok, kind, error, line, output, at}
    this.loads = {};                // lang -> {ms, version} once its first worker is ready
  }

  /** Starts a worker for the language, so the first step does not wait for its interpreter (on picking it). */
  warm(lang) {
    if (!LANGS[lang]) return null;
    const pool = this.pools[lang] = this.pools[lang].filter((b) => !b.dead);
    if (pool.length) return pool[0].ready;
    const b = new Box(lang);
    pool.push(b);
    b.ready.then((m) => { this.loads[lang] ??= { ms: m.ms, version: m.version }; bus.emit('langs'); }, () => bus.emit('langs'));
    return b.ready;
  }

  async acquire(lang) {
    for (;;) {
      const pool = this.pools[lang] = this.pools[lang].filter((b) => !b.dead);
      const idle = pool.find((b) => !b.busy);
      if (idle) { idle.busy = true; return idle; }
      if (pool.length < MAX_WORKERS) {
        const b = new Box(lang);
        b.busy = true;
        pool.push(b);
        b.ready.then((m) => { this.loads[lang] ??= { ms: m.ms, version: m.version }; }, () => {});
        return b;
      }
      await new Promise((r) => this.waiting[lang].push(r));
    }
  }

  release(b) {
    b.busy = false;
    const pool = this.pools[b.lang];
    const idle = pool.filter((x) => !x.busy && !x.dead);
    if (idle.length > IDLE_KEPT) { b.terminate(); this.pools[b.lang] = pool.filter((x) => x !== b); }
    const next = this.waiting[b.lang].shift();
    if (next) next();
  }

  /** Runs one step in the language's worker: the handler js/worker.js calls. Throws as a JavaScript step would. */
  async run(lang, code, type, input, ctx) {
    const step = type.split('.').pop();
    const b = await this.acquire(lang);
    let outcome;
    try {
      try { await b.ready; } catch (e) { outcome = { kind: 'failed', error: `the ${lang} interpreter could not load: ${e.message}` }; }
      if (!outcome) {
        outcome = await b.call(code, step, goFunc(step), {
          input, attempt: ctx.attempt, execution: ctx.execution, activity: ctx.activity, workflow: ctx.workflow || '', item: Number(ctx.item) || 0,
        }, ctx);
      }
    } finally { this.release(b); }
    this.last.set(type, { lang, ok: !outcome.kind, kind: outcome.kind, error: outcome.error, line: outcome.line || 0,
      output: outcome.output || '', at: Date.now(), activity: ctx.activity });
    bus.emit('langs');
    if (!outcome.kind) return outcome.result ?? {};
    if (outcome.kind === 'permanent') throw new PermanentFailure(outcome.error);
    if (outcome.kind === 'cancelled') throw new Cancelled(outcome.error);
    throw new StepFailed(outcome.error);
  }

  /** The lockdown's own report from a worker of the language (the browser test); kind 'csp-probe': the browser's. */
  async probe(lang, kind = 'probe') {
    await this.warm(lang);
    const b = this.pools[lang].find((x) => !x.dead);
    return new Promise((resolve) => {
      const on = (m) => { if (m.t === 'probe') { b.listeners.delete(on); resolve(m.result); } };
      b.listeners.add(on);
      b.w.postMessage({ t: kind });
    });
  }

  workers() { return Object.fromEntries(Object.entries(this.pools).map(([k, v]) => [k, v.filter((b) => !b.dead).length])); }
}
