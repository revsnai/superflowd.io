// The whole playground "server" in one object: PGlite with superflowd's migrations, the wasm workflow parser, the
// run loop, and the in-page workers. Used by the page (app.js) and by the run loop's tests (tools/30-test-engine.mjs).

import { Db } from './db.js';
import { migrate } from './migrate.js';
import { Engine } from './engine.js';
import { Worker } from './worker.js';
import { HANDLERS, hello, recipes } from './steps.js';
import * as wf from './wf.js';
import { Langs } from './langs.js';

/** The playground's two step namespaces' workers: as examples/recipes/superflowd.yaml and the packaged hello-1. */
export const WORKERS = [
  { id: 'hello-1', pool: 'default', namespaces: ['com.example.hello'], memoryMb: 2048, slots: 4, handlers: 'hello', starts: true },
  { id: 'recipes-1', pool: 'recipes', namespaces: ['com.example.recipes'], memoryMb: 1024, slots: 4, handlers: 'recipes', starts: true },
  { id: 'recipes-big', pool: 'recipes-big', namespaces: ['com.example.recipes'], memoryMb: 8192, slots: 4, handlers: 'recipes', starts: false },
];

// Each step type's handler: the built-in JavaScript step, or the visitor's own code for it in Python or Go
// (platform.code: type -> {lang, code}), run in that language's Web Worker (js/langs.js).
const handlersOf = (which, p) => Object.fromEntries(Object.entries(which === 'hello' ? hello : recipes).map(([k, f]) => {
  const type = `com.example.${which}.${k}`;
  return [type, (inp, ctx) => {
    const own = p.code.get(type);
    return own && own.lang !== 'javascript' ? p.langs.run(own.lang, own.code, type, inp, ctx) : f(inp, ctx);
  }];
}));

export class Platform {
  /**
   * o: PGlite (the class), dataDir (PGlite's: undefined in memory, 'idb://name' for IndexedDB), migrations (the
   * vendored bundle's list), files ([{file, text}] workflow files), wasm (bytes in Node), leaseSeconds (queue.lease).
   */
  static async open(o) {
    const t0 = performance.now();
    await wf.load(o.wasm);
    const t1 = performance.now();
    const pg = await o.PGlite.create(o.dataDir, o.dataDir && o.dataDir.startsWith('idb://') ? { relaxedDurability: true } : {});
    const t2 = performance.now();
    const db = new Db(pg);
    const applied = await migrate(db, o.migrations, o.log);
    const t3 = performance.now();
    const p = new Platform(db, o);
    p.timings = { wasm_ms: t1 - t0, pglite_ms: t2 - t1, migrate_ms: t3 - t2, applied };
    return p;
  }

  constructor(db, o) {
    this.db = db;
    this.engine = new Engine(db, { node: o.node || 'playground', log: o.log, stepTimeoutMs: o.stepTimeoutMs });
    this.leaseSeconds = o.leaseSeconds || 9;
    this.workers = new Map();
    this.files = o.files;
    this.log = o.log || (() => {});
    this.code = new Map();
  }

  /** The Python and Go steps' workers, made the first time a step needs one. */
  get langs() { return (this._langs ??= new Langs()); }

  /** The workflow files checked and loaded, the node started, the workers registered and polling. */
  async start() {
    const r = this.engine.load(this.files);
    if (!r.ok) throw new Error(r.error);
    // a worker that was polling when the database was kept (a restored snapshot, IndexedDB) is started again with it
    const seen = new Set((await this.db.rows(`SELECT worker_id FROM wf.registry_snapshot() WHERE last_seen > now() - interval '15 seconds'`)).map((x) => x.worker_id));
    await this.engine.init();
    for (const w of WORKERS) {
      const worker = new Worker(this.db, w, handlersOf(w.handlers, this), { leaseSeconds: this.leaseSeconds, engine: this.engine, log: this.log });
      await worker.register();
      this.workers.set(w.id, worker);
      if (w.starts || seen.has(w.id)) worker.start();
    }
    return r;
  }

  /** A crashed or stopped worker started again (a new process, the same identity). */
  restartWorker(id) {
    const old = this.workers.get(id);
    const w = WORKERS.find((x) => x.id === id);
    const fresh = new Worker(this.db, w, handlersOf(w.handlers, this), { leaseSeconds: this.leaseSeconds, engine: this.engine, log: this.log });
    fresh.key = old?.key;
    this.workers.set(id, fresh);
    fresh.start();
    return fresh;
  }

  /** Replaces the workflow files (the editor): checked first; nothing changes when they do not check. */
  reload(files) {
    const r = this.engine.load(files);
    if (r.ok) this.files = files;
    return r;
  }

  async close() {
    this.engine.stop();
    for (const w of this.workers.values()) w.running = false;
    await this.db.close();
  }
}

export { HANDLERS };
