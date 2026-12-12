// The playground engine: a small run loop that drives superflowd's real SQL functions the way the server's engine does
// (flowd-v2 crates/superflowd-engine/src/run.rs, the port of v1's DurableDAGExecutor). No code replay: each pass reads
// and folds the run's whole log (wf.read_events), then acts on what it finds: an end recorded → stop; a cancel asked
// for → record it; levels newly complete → batch_completed; everything done → execution_completed; a final failure
// or a recorded cancel → wait for the attempts in flight, then execution_failed / execution_cancelled; else each ready
// step (its own dependencies complete) starts an attempt: write-ahead activity_requested, the step, its outcome, the
// backoff before a retry. Every event is appended with wf.append_events under the run's lease epoch (wf.acquire_lease).
//
// One tab is one node that owns all 256 shards. Every statement goes through the single-flight Db adapter.

import { bus, sleep } from './bus.js';
import { E, entry, fold, Frontier, Policy, DEFAULT_RETRY, CANCELLED, UNKNOWN, failure, instant, listString } from './fold.js';
import { Queue, needsPlacement, placed, requirements, sha256 } from './queue.js';
import * as wf from './wf.js';
import { childStep } from './children.js';

const APPEND = `SELECT first_offset, last_offset FROM wf.append_events($1::text, $2::bigint, $3::text::jsonb, $4::boolean,
  $5::bigint * interval '1 millisecond', $6::text, $7::text::wf.stream_family, $8::text, $9::text)`;

export class Fenced extends Error { constructor(m) { super(m); this.name = 'Fenced'; } }

export class Engine {
  /**
   * opts: node (its id in leases and results), leaseMs (runs.lease, 10 s), stepTimeoutMs (steps.timeout, 60 s),
   * runTimeoutMs (runs.timeout, 24 h), maxRunTimeoutMs (runs.maxTimeout, 168 h), retry (steps.retry).
   */
  constructor(db, opts = {}) {
    this.db = db;
    this.node = opts.node || 'playground';
    this.leaseMs = opts.leaseMs || 10000;
    this.stepTimeoutMs = opts.stepTimeoutMs || 60000;
    this.runTimeoutMs = opts.runTimeoutMs || 24 * 3600e3;
    this.maxRunTimeoutMs = opts.maxRunTimeoutMs || 168 * 3600e3;
    this.retry = opts.retry || DEFAULT_RETRY;
    this.queue = new Queue(db, this.node);
    this.workflows = [];
    this.files = [];
    this.driving = new Map();        // run -> {lease, promise}
    this.log = opts.log || (() => {});
  }

  /** The node's start: every shard is this node's, the wake-ups are listened to, the background work runs. */
  async init() {
    await this.db.rows(`SELECT wf.balance_shards($1::text, $2::bigint * interval '1 millisecond')`, [this.node, 15000]);
    await this.db.listen('wf_task_events', (id) => bus.emit(`task:${id}`));
    await this.db.listen('wf_tasks_ready', () => bus.emit('queue'));
    await this.db.listen('wf_run_messages', (ch) => bus.emit(`messages:${ch}`));
    this.timer = setInterval(() => this.tick().catch((e) => this.log(`background: ${e.message}`)), 1000);
  }

  stop() { clearInterval(this.timer); }

  /** The background: lost worker leases, run leases renewed, the deadline backstop. */
  async tick() {
    this.ticks = (this.ticks || 0) + 1;
    await this.queue.expire();
    await this.db.rows(`SELECT wf.balance_shards($1::text, $2::bigint * interval '1 millisecond')`, [this.node, 15000]);
    for (const [run, d] of this.driving) {
      if (Date.now() - d.lease.renewed > this.leaseMs / 6) {
        const r = await this.db.one(`SELECT epoch FROM wf.renew_lease($1, $2, $3::bigint, $4::bigint * interval '1 millisecond')`,
          [run, this.node, d.lease.epoch, this.leaseMs]);
        if (r) d.lease.renewed = Date.now();
      }
      if (this.ticks % 15 === 0) await this.sweep(run, d);
    }
  }

  /** The deadline backstop (DeadlineSweeper): a run a minute past its deadline is asked to cancel, "deadline passed". */
  async sweep(run, d) {
    const st = await this.state(run);
    const at = await this.deadlineOf(run, st);
    if (at !== null && at + 60e6 <= Date.now() * 1000) {
      const hit = await this.db.one(`UPDATE wf.streams SET cancel_requested_by = 'deadline passed', cancel_requested_at = now(), updated_at = now()
        WHERE stream_id = $1::text AND status = 'open' AND cancel_requested_by IS NULL RETURNING 1 AS x`, [run]);
      if (hit) bus.emit(`cancel:${run}`);
    }
  }

  /** The workflow files, checked by superflowd's parser (the wasm module); a file that does not check is refused. */
  load(files) {
    const r = wf.check(files);
    if (!r.ok) return r;
    this.files = files;
    this.workflows = r.workflows.map((w) => {
      const steps = new Map(w.steps.map((s) => [s.id, s]));
      return { ...w, stepById: steps, frontier: new Frontier(w.levels, (id) => steps.get(id)?.deps || []) };
    });
    return r;
  }

  workflow(id) { return this.workflows.find((w) => w.id === id) || null; }

  /** A run's records and their fold. */
  async records(run) {
    const rows = await this.db.rows(`SELECT "offset", epoch, type, recorded_at, payload FROM wf.read_events($1::text, -1::bigint, 100000)`, [run]);
    return rows.map((r) => ({ offset: Number(r.offset), epoch: Number(r.epoch), type: r.type, at: r.recorded_at,
      at_us: new Date(r.recorded_at).getTime() * 1000, payload: r.payload }));
  }

  async state(run) { const recs = await this.records(run); const s = fold(recs); s.records = recs; return s; }

  // ------------------------------------------------------------------------------------------------ starting

  /**
   * Starts a run of workflow `id` (ExecutionService.start): its inputs checked as a server's start checks them, an
   * optional start key (C12: wf.claim_start_key, one run per key), its lease, execution_started appended durably; the
   * loop then runs on its own. Answers {id} or {error, status}.
   */
  async start(id, configuration = {}, o = {}) {
    const w = this.workflow(id);
    if (!w) return { status: 404, error: `unknown workflow: ${id}` };
    const checked = wf.startInputs(this.files, id, configuration);
    if (!checked.ok) return { status: checked.status || 400, error: checked.error, key: checked.key };
    const run = o.executionId || crypto.randomUUID();
    if (o.startKey) {
      const fp = await sha256(JSON.stringify([id, checked.configuration]));
      const k = await this.db.one(`SELECT * FROM wf.claim_start_key($1, $2, $3, $4, $5, $6::bigint * interval '1 millisecond')`,
        [o.tenantId || 'default', id, o.startKey, fp, run, 168 * 3600e3]);
      if (!k.created && k.run_fingerprint !== fp) return { status: 409, error: `the start key ${o.startKey} names another start's run (${k.run_id})` };
      if (!k.created) return { id: k.run_id, existing: true };
    }
    const lease = await this.acquire(run);
    if (!lease) return { status: 409, error: `execution ${run} is already running elsewhere` };
    const started = E.started({
      executionId: run, workflowId: w.id, workflowName: w.name, userId: o.userId || 'system', tenantId: o.tenantId ?? null,
      traceId: o.traceId || randomHex(32), configuration: checked.configuration, model: 'none', workflowVersion: w.digest,
    });
    await this.append(run, lease, [started], true, { tenant: o.tenantId || 'default', family: 'execution', workflow: w.id, version: w.digest });
    this.drive(run, w, lease);
    bus.emit('runs');
    return { id: run, dropped: checked.dropped };
  }

  async acquire(run) {
    const l = await this.db.one(`SELECT epoch FROM wf.acquire_lease($1::text, $2::text, $3::bigint * interval '1 millisecond')`,
      [run, this.node, this.leaseMs]);
    return l ? { run, epoch: Number(l.epoch), renewed: Date.now() } : null;
  }

  /** Appends events under the run's lease; a lost lease (a tab asleep past it) is taken again once, as a takeover. */
  async append(run, lease, payloads, sync = true, meta = {}) {
    const args = (ep) => [run, ep, JSON.stringify(payloads.map(entry)), sync, this.leaseMs, meta.tenant ?? null,
      meta.family ?? null, meta.workflow ?? null, meta.version ?? null];
    try {
      await this.db.rows(APPEND, args(lease.epoch));
    } catch (e) {
      if (e.code !== 'WF409') throw e;
      const again = await this.acquire(run);
      if (!again) throw new Fenced(e.message);
      lease.epoch = again.epoch;
      this.log(`${run}: its lease had expired (a throttled tab?); taken again at epoch ${again.epoch}`);
      await this.db.rows(APPEND, args(lease.epoch));
    }
    lease.renewed = Date.now();
    bus.emit(`events:${run}`);
    bus.emit('events', run);
  }

  /** Resumes a run this tab does not drive (after a restore, or a retry in place). */
  async resume(run) {
    if (this.driving.has(run)) return;
    const st = await this.state(run);
    if (!st.executionId || st.terminal) return;
    const w = this.workflow(st.workflowId);
    if (!w) return;
    // a lease an earlier page held is free once it expires (runs.lease): until then it is asked for again
    let lease = null;
    for (const end = Date.now() + this.leaseMs + 2000; !lease && Date.now() < end;) {
      lease = await this.acquire(run);
      if (!lease) await new Promise((r) => setTimeout(r, 500));
    }
    if (!lease || this.driving.has(run)) return;
    this.drive(run, w, lease);
  }

  /** Every open run of this database resumed here (after a restore or a reload). */
  async resumeAll() {
    const open = await this.db.rows(`SELECT stream_id FROM wf.streams WHERE status = 'open' AND family = 'execution'`);
    await Promise.all(open.map((r) => this.resume(r.stream_id)));
    return open.length;
  }

  drive(run, w, lease) {
    const d = { lease };
    this.driving.set(run, d);
    d.promise = this.loop(run, w, lease).then(async (st) => {
      await this.db.rows('SELECT wf.release_lease($1::text, $2::text, $3::bigint)', [run, this.node, lease.epoch]);
      await this.db.rows('SELECT wf.clear_cancel($1::text)', [run]);
      await this.view(run, st);
    }, (e) => this.log(`${run}: stopped: ${e.message}`)).finally(() => {
      this.driving.delete(run);
      bus.emit(`ended:${run}`);
      bus.emit('runs');
    });
  }

  /** The run's view (wf.put_execution_projection), written through at its end as the server does. */
  async view(run, s) {
    const statuses = Object.fromEntries([...s.activities].map(([k, a]) => [k, a.status]));
    const results = Object.fromEntries([...s.activities].filter(([, a]) => a.status === 'COMPLETED' && a.result).map(([k, a]) => [k, a.result]));
    const ts = (us) => (us === null ? null : us);
    await this.db.rows(`SELECT wf.put_execution_projection($1::text, $2::text, $3::text, $4::text,
        coalesce(('epoch'::timestamptz + $5::bigint * interval '1 microsecond'), now()), ('epoch'::timestamptz + $6::bigint * interval '1 microsecond'),
        $7::int, $8::text::jsonb, $9::text::jsonb, $10::text, $11::bigint, $12::text::jsonb) AS stored`,
      [run, s.tenantId || 'default', s.workflowId, s.status, ts(s.startedUs), ts(s.endedUs), s.lastCompletedBatch,
        JSON.stringify(statuses), JSON.stringify(results), s.reason, s.lastOffset,
        JSON.stringify({ executionId: run, workflowId: s.workflowId, status: s.status, errorMessage: s.reason,
          startedAt: s.startedUs && instant(s.startedUs), endedAt: s.endedUs && instant(s.endedUs), activityStatuses: statuses, results })]);
  }

  // ------------------------------------------------------------------------------------------------ the loop

  async loop(run, w, lease) {
    const tasks = new Map();         // step id -> promise of its attempt
    const running = new Set();
    let stop = null;
    const token = { cancelled: false, tasks: new Set(), cancel() {
      if (this.cancelled) return;
      this.cancelled = true;
      for (const t of this.tasks) bus.emit(`task:${t}`);
      bus.emit(`token:${run}`);
    } };
    const spawn = (id, p) => {
      running.add(id);
      tasks.set(id, p.then(() => {}, (e) => { if (!stop) stop = e; }).finally(() => { tasks.delete(id); running.delete(id); }));
    };
    const append = (p, sync = true) => this.append(run, lease, Array.isArray(p) ? p : [p], sync);
    const cancelPending = async () => (await this.db.one('SELECT cancel_requested_by AS by FROM wf.streams WHERE stream_id = $1', [run]))?.by ?? null;
    const awaitEnd = async (state) => {
      const beat = this.leaseMs / 3;
      for (;;) {
        const woke = bus.waiter(`cancel:${run}`);
        const ended = await Promise.race([...tasks.values()].map((p) => p.then(() => true)).concat(
          woke.wait(beat).then(() => false)));
        if (ended) return;
        if (state.cancelRequestedBy === null && !token.cancelled) {
          const by = await cancelPending();
          if (by) { await append(E.cancelRequested(by)); token.cancel(); return; }
        }
      }
    };
    for (;;) {
      if (stop) {
        if (!tasks.size) throw stop;
        token.cancel();
        await Promise.race(tasks.values());
        continue;
      }
      const state = await this.state(run);
      if (state.terminal) return state;
      if (state.cancelRequestedBy === null) {
        const by = await cancelPending();
        if (by) { await append(E.cancelRequested(by)); continue; }
      } else {
        token.cancel();
      }
      const done = w.frontier.newlyCompletedLevels(state);
      if (done.length) { for (const l of done) await append(E.batchCompleted(l)); continue; }
      if (w.frontier.allCompleted(state)) { await append(E.executionCompleted()); continue; }
      const failed = w.frontier.failed(state);
      if (failed !== null || state.cancelRequestedBy !== null) {
        if (tasks.size) { await awaitEnd(state); continue; }
        if (failed !== null) {
          const name = w.stepById.get(failed)?.name || failed;
          await append(E.executionFailed(`activity '${name}' failed: ${state.record(failed)?.lastError ?? ''}`));
        } else {
          await append(E.executionCancelled(`cancelled by ${state.cancelRequestedBy}`));
        }
        continue;
      }
      let started = state.lastStartedBatch;
      let settled = false;
      for (const id of w.frontier.ready(state, running)) {
        const step = w.stepById.get(id);
        const r = state.record(id);
        let attempt = 1;
        let carry = false;
        if (r && r.status === 'REQUESTED') {
          if (!step.idempotent && step.queued) carry = true;
          if (!step.idempotent && !step.queued) {
            // the one case the log cannot settle: requested, and its server died (here: the tab was closed)
            await append(E.failed(id, r.attempt, UNKNOWN, false));
            settled = true;
            continue;
          }
          attempt = r.attempt + 1;
        } else if (r) {
          attempt = r.attempt + 1;
        }
        const level = w.frontier.level(id);
        if (level > started) { await append(E.batchStarted(level)); started = level; }
        spawn(id, this.attempt(run, w, state, step, level, attempt, token, append, carry));
      }
      if (settled) continue;
      if (!tasks.size) {
        await append(E.executionFailed(`worker error: java.lang.IllegalStateException: nothing runs and nothing can start in ${run}`));
        continue;
      }
      await awaitEnd(state);
    }
  }

  /** One attempt (DurableDAGExecutor.attempt): the write-ahead request, the step within its limits, its outcome. */
  async attempt(run, w, state, step, batch, attempt, token, append, carry = false) {
    const id = step.id;
    if (step.queued) await append(E.progress(id, needsPlacement(attempt)));
    await append(E.requested(batch, id, step.name, attempt));
    if (step.queued) for (const p of placed(attempt)) await append(E.progress(id, p));
    const progress = (line) => append(E.progress(id, line), false).catch(() => {});
    let out;
    try {
      out = token.cancelled ? { fail: failure('cancelled') } : await this.execute(run, w, state, step, attempt, token, progress, carry);
    } catch (e) {
      out = { fail: failure('plain', e.message) };
    }
    const policy = new Policy(step.retry || this.retry);
    const budget = state.budgetAttempt(id, attempt);
    let wait = 0;
    if (out.ok) {
      await append(E.completed(id, out.ok));
    } else if (out.fail.kind === 'cancelled') {
      await append(E.failed(id, attempt, CANCELLED, false));
    } else {
      const retry = policy.shouldRetry(out.fail, budget) && !token.cancelled;
      await append(E.failed(id, attempt, out.fail.message, retry));
      if (retry) wait = policy.delayFor(budget);
    }
    await sleep(wait, () => token.cancelled);
  }

  /** The run's deadline in microseconds (RunDeadlines): began + timeoutMinutes or runs.timeout, capped, or earlier. */
  async deadlineOf(run, state) {
    const w = this.workflow(state.workflowId);
    if (state.beganUs === null) return null;
    const timeout = Math.min(w?.runTimeoutMs ?? this.runTimeoutMs, this.maxRunTimeoutMs);
    let at = state.beganUs + timeout * 1000;
    const set = await this.db.one(`SELECT (extract(epoch FROM deadline_at) * 1000000)::bigint AS at,
        (extract(epoch FROM created_at) * 1000000)::bigint AS set_at FROM wf.run_deadlines WHERE execution_id = $1`, [run]);
    if (set && Number(set.set_at) >= state.beganUs - 1000) at = Math.min(at, Number(set.at));
    return at;
  }

  /** StepLimits.of: the attempt's own limit, or the run's deadline when that is earlier. */
  async limit(run, state, step) {
    const now = Date.now() * 1000;
    const ownMs = Math.min(step.timeoutMs ?? this.stepTimeoutMs, this.maxRunTimeoutMs);
    const own = now + ownMs * 1000;
    const dl = await this.deadlineOf(run, state);
    if (dl !== null && dl <= now) return { fail: failure('deadline', `deadline passed: the run's deadline was ${instant(dl)}, so no attempt starts`) };
    if (dl !== null && dl < own) return { at: dl, why: `the run's deadline (${instant(dl)})` };
    return { at: own, why: `its limit of ${Math.floor(ownMs / 1000)} s` };
  }

  /** The step itself: a builtin in the "server", or each call a task for the in-page workers. */
  async execute(run, w, state, step, attempt, token, progress, carry = false) {
    const limit = await this.limit(run, state, step);
    if (limit.fail) return limit;
    const results = {};
    for (const d of step.deps) {
      const v = state.result(d);
      if (v === undefined) return { fail: failure('plain', `${step.id}: no result from '${d}' it depends on`) };
      results[d] = v;
    }
    const scope = {
      input: { ...w.defaults, ...state.configuration },
      steps: results,
      execution: { id: state.executionId || run, workflow: w.id },
    };
    const requestedBy = state.userId && state.userId.trim() ? state.userId : 'unknown';
    const timedOut = () => {
      const what = `timed out: it ran past ${limit.why}`;
      return step.idempotent ? failure('timeout', what)
        : failure('unknown', `${what}; outcome unknown (the step is not idempotent, so it is not run again; it may still be running: retry the execution once you know)`);
    };
    let waitingFor = null;
    // what an attempt given up at its limit still does is dropped, as the server drops its future
    let gone = false;
    const prog = (line) => (gone ? undefined : progress(line));
    const local = { get cancelled() { return token.cancelled || gone; }, tasks: token.tasks };
    const work = async () => {
      const one = async (cfg, item, element) => {
        if (step.queued) {
          let requires = requirements(step.requires);
          const floor = (await this.db.one('SELECT wf.run_isolation_floor($1) AS f', [state.executionId || run])).f;
          if (['process', 'container', 'sandbox', 'vm'].indexOf(floor) > ['process', 'container', 'sandbox', 'vm'].indexOf(requires.isolation)) {
            requires = { ...requires, isolation: floor };
          }
          return this.queue.run({
            execution: state.executionId || run, activity: step.id, attempt, item, workflow: w.id, requestedBy,
            tenant: state.tenantId || '', stepType: step.type, requires, input: cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {},
            idempotent: step.idempotent, continues: carry ? openAttempts(state.records, step.id, attempt) : [],
          }, {
            progress: prog, cancelled: () => local.cancelled,
            waitingFor: (t) => { waitingFor = t; token.tasks.add(t); },
          });
        }
        return builtin(this, { run: state.executionId || run, w, state, step, config: cfg, progress: prog, token: local, element, requestedBy, limitAt: limit.at });
      };
      let out;
      if (!step.forEach) {
        const cfg = wf.render(step.config, scope);
        if (!cfg.ok) return { fail: failure('plain', cfg.error) };
        out = await one(cfg.value, 0, null);
        if (out.fail) return out;
        out = out.ok;
      } else {
        const items = wf.render(step.forEach, scope);
        if (!items.ok) return { fail: failure('plain', items.error) };
        if (!Array.isArray(items.value)) return { fail: failure('plain', `${step.id}: forEach must yield a list, got ${kind(items.value)}`) };
        const list = [];
        for (const [i, item] of items.value.entries()) {
          if (token.cancelled) return { fail: failure('cancelled') };
          prog(`${step.id}: ${i + 1}/${items.value.length}`);
          const cfg = wf.render(step.config, { ...scope, item, index: i + 1 });
          if (!cfg.ok) return { fail: failure('plain', cfg.error) };
          const r = await one(cfg.value, i, i);
          if (r.fail) return r;
          list.push(r.ok);
        }
        out = { items: list, count: list.length };
      }
      out.node = this.node;
      return { ok: out };
    };
    let timer;
    const left = Math.max(0, limit.at / 1000 - Date.now());
    const timeout = new Promise((r) => { timer = setTimeout(() => r('timeout'), left); });
    const r = await Promise.race([work(), timeout]);
    clearTimeout(timer);
    if (r === 'timeout') {
      gone = true;
      if (waitingFor) await this.queue.cancelTask(waitingFor);
      return { fail: timedOut() };
    }
    return r;
  }

  // ------------------------------------------------------------------------------------------------ the API

  /** POST /executions/{id}/cancel: the first request wins, only while the run is open. */
  async cancel(run, by = 'superflowctl') {
    const r = await this.db.one('SELECT wf.request_cancel($1::text, $2::text) AS first', [run, by]);
    bus.emit(`cancel:${run}`);
    return r?.first;
  }

  /** POST /executions/{id}/retry: a failed run reopened with execution_retried (wf.reopen_stream), then resumed. */
  async retryRun(run, by = 'superflowctl') {
    const st = await this.state(run);
    if (st.status === 'COMPLETED' || st.status === 'CANCELLED') {
      return { error: `only a failed execution can be retried; this one is ${st.status.toLowerCase()}` };
    }
    if (st.status === 'FAILED') {
      try {
        await this.db.rows('SELECT wf.reopen_stream($1::text, $2::text, $3::text::jsonb)',
          [run, this.node, JSON.stringify(entry(E.retried(by, st.tenantId)))]);
      } catch (e) { return { error: e.message }; }
      await this.db.rows('SELECT wf.release_lease($1::text, $2::text, (SELECT lease_epoch FROM wf.streams WHERE stream_id = $1))', [run, this.node]);
    }
    await this.resume(run);
    bus.emit(`events:${run}`);
    return { ok: true };
  }

  /** POST /executions/{id}/messages (RunMessages.fromApi): a signal or query down the run's channel. */
  async signal(run, name, body, key = null, cls = 'signal') {
    const r = await this.db.one(`SELECT * FROM wf.send_message($1, 'down', $2, $3, $4::text::jsonb, $5, NULL, NULL, 'api:playground', 20, 10000)`,
      [run, cls, name, JSON.stringify(body ?? {}), key]);
    bus.emit(`messages:${run}`);
    return r;
  }
}

/** Takeovers.open: the attempts of `activity` before `attempt` asked for and not ended, since the latest retry. */
function openAttempts(records, activity, attempt) {
  const open = new Set();
  for (const r of records || []) {
    const e = r.payload;
    if (e.type === 'execution_retried') open.clear();
    else if (e.type === 'activity_requested' && e.activityId === activity && e.attempt < attempt) open.add(e.attempt);
    else if (e.type === 'activity_failed' && e.activityId === activity) open.delete(e.attempt);
    else if (e.type === 'activity_completed' && e.activityId === activity) open.clear();
  }
  return [...open].sort((a, b) => a - b);
}

function randomHex(n) { return [...crypto.getRandomValues(new Uint8Array(n / 2))].map((b) => b.toString(16).padStart(2, '0')).join(''); }

/** template.rs `kind`: what a value is, for an error. */
export function kind(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return `a list of ${v.length}`;
  if (typeof v === 'object') return 'an object';
  if (typeof v === 'string') return 'a string';
  if (typeof v === 'number') return 'a number';
  return 'a boolean';
}

/** `builtin.echo`, `builtin.sleep`, `builtin.child` (steps.rs, children.rs). */
async function builtin(eng, c) {
  const cfg = c.config && typeof c.config === 'object' && !Array.isArray(c.config) ? c.config : {};
  switch (c.step.type) {
    case 'builtin.echo':
      c.progress(`echo ${listString(Object.keys(cfg))}`);
      return { ok: { ...cfg } };
    case 'builtin.sleep': {
      // ActivityHandler.Call.number: absent, null or blank → 1; a number; else its text parsed as a double
      const v = cfg.seconds;
      let raw = 1;
      if (typeof v === 'number') raw = v;
      else if (v !== undefined && v !== null && !(typeof v === 'string' && !v.trim())) {
        raw = typeof v === 'string' && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v) ? Number(v) : NaN;
        if (Number.isNaN(raw)) return { fail: failure('plain', `${c.step.id}: config 'seconds' is a number, not ${kind(v)}`) };
      }
      const seconds = Number.isNaN(raw) ? raw : Math.min(Math.max(raw, 0), 86400);
      const now = () => performance.now();         // a monotonic clock, as the server's Instant
      const end = now() + (Number.isNaN(seconds) ? 0 : seconds * 1000);
      let next = now() + 1000;
      while (now() < end) {
        if (c.token.cancelled) return { fail: failure('cancelled') };
        await new Promise((r) => setTimeout(r, Math.max(1, Math.min(end - now(), 200))));
        if (now() >= next) { c.progress(`sleeping, ${Math.floor(Math.max(0, end - now()) / 1000)} s left`); next += 1000; }
      }
      return { ok: { slept: Number.isNaN(seconds) ? 'NaN' : seconds } };
    }
    case 'builtin.child':
      return childStep(eng, c, cfg);
    default:
      return { fail: failure('plain', `no handler for ${c.step.type}`) };
  }
}
