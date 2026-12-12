// An in-page polling worker: what the SDK's poller does over the poll API, as direct calls of the same SQL functions
// the server's poll API makes (flowd-v2 crates/superflowd-api/src/poll.rs, superflowd-queue store.rs). It is in the
// registry (wf.register_worker); each call it makes as a worker carries a claim signed with WebCrypto HMAC-SHA256
// under wf.claim_signing_key(), set with set_config('wf.worker_claim', ..., true) in the call's transaction, so
// wf.claim_tasks's row-level security (the proved wf.eligible) decides what it may claim. Heartbeats every
// lease/3 carry its progress lines; the outcome goes through wf.finish_task.

import { bus } from './bus.js';
import { Cancelled, PermanentFailure } from './steps.js';
import { report } from './usage.js';

const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

export class Worker {
  /**
   * w: {id, pool, namespaces, memoryMb, slots}; handlers: {type: async (input, ctx) => result}.
   * opts: {leaseSeconds, engine (for usage reports and budgets)}.
   */
  constructor(db, w, handlers, opts = {}) {
    Object.assign(this, { db, w, handlers, leaseSeconds: opts.leaseSeconds || 30, engine: opts.engine });
    this.held = new Map();          // task id -> {task, progress: [], cancel, abandoned}
    this.running = false;
    this.crashNext = false;
    this.log = opts.log || (() => {});
    this.claims = 0;
  }

  get id() { return this.w.id; }

  async register() {
    const w = this.w;
    await this.db.rows(`SELECT wf.register_worker($1, $2, 'linux', 'amd64', 'none', 'process', $3::int, $4::bigint, 0,
        ARRAY['*']::text[], $5::text[], true, 'admin', ARRAY[]::text[])`, [w.id, w.pool, w.slots, w.memoryMb, w.namespaces]);
  }

  async signer() {
    if (!this.key) {
      const k = (await this.db.one('SELECT wf.claim_signing_key() AS k')).k;
      this.key = await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    }
    const nonce = hex(crypto.getRandomValues(new Uint8Array(8)));
    const msg = `v1|${this.id}|${Math.floor(Date.now() / 1000) + 60}|${nonce}`;
    return `${msg}|${hex(await crypto.subtle.sign('HMAC', this.key, enc.encode(msg)))}`;
  }

  /** One statement as this worker (store.rs as_worker): null when the claim is refused (WF401). */
  async asWorker(sql, params) {
    const claim = await this.signer();
    try {
      return await this.db.tx(async (tx) => {
        await tx.rows(`SELECT set_config('wf.worker_claim', $1, true)`, [claim]);
        return tx.rows(sql, params);
      });
    } catch (e) {
      if (e.code === 'WF401') return null;
      throw e;
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loop = this.pollLoop();
  }

  /** The worker process dies: no more polls, heartbeats or outcomes; what it held is lost when its leases expire. */
  crash() {
    this.running = false;
    for (const h of this.held.values()) h.abandoned = true;
    this.held.clear();
    bus.emit('worker', this.id);
  }

  async pollLoop() {
    while (this.running) {
      const free = this.w.slots - this.held.size;
      let got = [];
      const ready = bus.waiter('queue');
      if (free > 0) {
        try {
          got = (await this.asWorker('SELECT * FROM wf.claim_tasks($1::int, $2::bigint, 0, ARRAY[\'cpu\',\'gpu\',\'sandbox\']::text[], $3::int)',
            [free, this.w.memoryMb, this.leaseSeconds])) || [];
        } catch (e) { this.log(`${this.id}: claim failed: ${e.message}`); }
      }
      for (const t of got) {
        this.claims += 1;
        const h = { task: t, progress: [], cancel: false, abandoned: false };
        if (this.crashNext) {               // dies right after its claim: the task is held, and nothing more happens
          this.crashNext = false;
          bus.emit('worker', this.id);
          this.crash();
          return;
        }
        this.held.set(t.task_id, h);
        this.execute(h);
      }
      if (got.length) bus.emit('worker', this.id);
      await ready.wait(got.length ? 0 : 2000);
    }
  }

  async execute(h) {
    const t = h.task;
    const handler = this.handlers[t.step_type];
    const beat = setInterval(() => this.heartbeat(h), Math.max(100, (this.leaseSeconds / 3) * 900));
    const ctx = this.ctx(h);
    let outcome;
    try {
      if (!handler) throw new Error(`no step ${t.step_type} in this worker`);
      outcome = { result: await handler(t.input || {}, ctx) };
    } catch (e) {
      if (e instanceof Cancelled) outcome = { error: { kind: 'cancelled', message: e.message || 'the step was cancelled' } };
      else if (e instanceof PermanentFailure) outcome = { error: { kind: 'permanent', message: e.message } };
      else if (e.stepMessage) outcome = { error: { kind: 'failed', message: e.stepMessage } };      // a Python or Go step's own text
      else outcome = { error: { kind: 'failed', message: `${e.name || 'Error'}: ${e.message}` } };
    } finally {
      clearInterval(beat);
      clearTimeout(h.flush);
    }
    if (h.abandoned) return;
    const lines = h.progress.splice(0);
    const kind = outcome.result ? 'result' : 'error';
    await this.asWorker('SELECT wf.finish_task($1::uuid, $2::bigint, $3, $4::text::jsonb, $5::text[]) AS r',
      [t.task_id, t.fencing, kind, JSON.stringify(outcome), lines]).catch((e) => this.log(`${this.id}: finish: ${e.message}`));
    this.held.delete(t.task_id);
    bus.emit(`task:${t.task_id}`);
    bus.emit('worker', this.id);
    bus.emit('queue');
  }

  async heartbeat(h) {
    if (h.abandoned || !this.running) return;
    const lines = h.progress.splice(0);
    const r = await this.asWorker('SELECT * FROM wf.heartbeat_task($1::uuid, $2::bigint, $3::text[], $4::int)',
      [h.task.task_id, h.task.fencing, lines, this.leaseSeconds]).catch(() => null);
    const row = r && r[0];
    if (!row || !row.held) { h.cancel = true; h.lost = true; return; }
    if (row.cancel) h.cancel = true;
    if (lines.length) bus.emit(`task:${h.task.task_id}`);
  }

  ctx(h) {
    const t = h.task;
    let cursor = 0;
    const used = { inputTokens: 0, outputTokens: 0, cost: 0, calls: 0 };
    return {
      attempt: t.attempt, execution: t.execution_id, activity: t.activity_id, item: t.item,
      // as the SDK's poller: buffered, and sent with a heartbeat moved up to progress_flush (1 s) from now
      progress: (line) => {
        if (h.abandoned) return;
        h.progress.push(String(line));
        if (!h.flush) h.flush = setTimeout(() => { h.flush = null; this.heartbeat(h); }, 1000);
      },
      checkCancelled: async () => { if (h.cancel || h.abandoned) throw new Cancelled(); },
      /** The run's inbox after the cursor (control::inbox, wf.run_inbox), waiting up to `timeout` s. */
      inbox: async (timeout = 0) => {
        const end = Date.now() + timeout * 1000;
        for (;;) {
          const woke = bus.waiter(`messages:${t.execution_id}`);
          const rows = await this.db.rows(`SELECT id, seq, class, name, body, key, sender FROM wf.run_inbox($1, $2::bigint, 100, 'inbox')`,
            [t.execution_id, cursor]);
          if (rows.length) { cursor = Number(rows[rows.length - 1].id); return rows; }
          if (Date.now() >= end || h.cancel || h.abandoned) return [];
          await woke.wait(Math.min(2000, end - Date.now()));
        }
      },
      /** Adds to the task's totals and reports them (RunUsage.report): {usage, over, reason}. */
      usage: async ({ inputTokens = 0, outputTokens = 0, cost = 0, calls = 1 } = {}) => {
        if (h.abandoned) throw new Error('the worker process died');
        used.inputTokens += inputTokens; used.outputTokens += outputTokens; used.cost += cost; used.calls += calls;
        return report(this.db, this.engine, t.execution_id, `task:${t.task_id}`, used);
      },
    };
  }
}
