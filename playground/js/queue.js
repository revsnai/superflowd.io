// The task queue's server side (flowd-v2 crates/superflowd-queue/src/queue.rs, store.rs, eligibility.rs; v1's
// TaskQueue, QueueDispatcher, Eligibility): a step's call becomes a task through wf.enqueue_task with the pools that
// may run it, and the attempt waits for its outcome (wf.task_status, wf.task_progress_after), woken by NOTIFY
// wf_task_events. Workers claim through wf.claim_tasks, whose RLS policy is the proved wf.eligible.

import { bus } from './bus.js';

export const QUEUE = 'task-queue';
export const PRIORITY = 50;
const POLLING_S = 15;
const CANCEL_GRACE_MS = 30000;

/** PlacementRecords.needsPlacement / placed / started. */
export const needsPlacement = (attempt) =>
  `needs_placement ${attempt} {"accesses":["${QUEUE}"],"hardware":{},"demand":{},"preferences":{},"duration_s":60,"priority":${PRIORITY}}`;
export const placed = (attempt) => [`placement ${attempt} ${QUEUE} queued for a polling worker`, `attempt_started ${attempt} ${QUEUE}`];

export async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Jackson's compact text of a value (queue json.rs `text`). */
export const jsonText = (v) => JSON.stringify(v);

/** The input's text, its top-level keys sorted (Java's String order is UTF-16 order, as JS's sort). */
export function inputText(input) {
  return '{' + Object.keys(input).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(input[k])}`).join(',') + '}';
}

export const namespaceOf = (t) => { const i = t.lastIndexOf('.'); return i > 0 ? t.slice(0, i) : t; };

const ISOLATION = ['process', 'container', 'sandbox', 'vm'];
const rank = (i) => Math.max(0, ISOLATION.indexOf(i || 'process'));

/** A step's `requires` as the queue keeps it (Requirements), from the loader's block. */
export function requirements(r) {
  return {
    os: r?.os || '', arch: r?.arch || '', accelerator: r?.accelerator || '',
    isolation: (r?.isolation || 'process').toLowerCase(), memoryMb: r?.memoryMb || 0, gpu: r?.gpu || 0, capabilities: [],
  };
}

/** Requirements.toString: `memory_mb=4096`, or `nothing`. */
export function requiresText(r) {
  const p = [];
  if (r.os) p.push(`os=${r.os}`);
  if (r.arch) p.push(`arch=${r.arch}`);
  if (r.accelerator) p.push(`accelerator=${r.accelerator}`);
  if (r.isolation !== 'process') p.push(`isolation>=${r.isolation}`);
  if (r.memoryMb > 0) p.push(`memory_mb=${r.memoryMb}`);
  if (r.gpu > 0) p.push(`gpu=${r.gpu}`);
  if (r.capabilities.length) p.push(`capabilities=${r.capabilities.join(',')}`);
  return p.length ? p.join(' ') : 'nothing';
}

/** wf.task_spec_digest as Eligibility.specDigest computes it. */
export const specDigest = (t) => sha256(['v1', t.tenant, t.namespace, t.stepType, String(t.requires.memoryMb),
  String(t.requires.gpu), t.requires.isolation, t.requires.os, t.requires.arch, t.requires.accelerator,
  t.requires.capabilities.join(' ')].join('\n'));

const allowed = (list, v) => v !== '' && (list.includes(v) || list.includes('*'));

/** Eligibility.qualifies. */
export function qualifies(t, w) {
  const r = t.requires;
  return w.enabled && allowed(w.tenants, t.tenant) && allowed(w.namespaces, t.namespace)
    && (!r.os || r.os === w.os) && (!r.arch || r.arch === w.arch) && (!r.accelerator || r.accelerator === w.accelerator)
    && rank(w.isolation) >= rank(r.isolation) && r.memoryMb <= Number(w.max_memory_mb) && r.gpu <= w.max_gpu
    && r.capabilities.every((c) => (w.capabilities || []).includes(c));
}

/** Eligibility.eligiblePools: pools with an enabled worker, every enabled worker of which qualifies; sorted. */
export function eligiblePools(t, registry) {
  const byPool = new Map();
  for (const w of registry.filter((x) => x.enabled)) {
    if (!byPool.has(w.pool)) byPool.set(w.pool, []);
    byPool.get(w.pool).push(w);
  }
  return [...byPool.entries()].filter(([, m]) => m.length && m.every((w) => qualifies(t, w))).map(([p]) => p).sort();
}

/** TaskOutcome.of. */
function outcomeOf(kind, o) {
  const f = (k) => (o && typeof o === 'object' ? o[k] : undefined);
  const str = (v, d) => (v === undefined ? d : v === null ? 'null' : typeof v === 'string' ? v : JSON.stringify(v));
  switch (kind || '') {
    case '': return { kind: 'pending' };
    case 'cancelled': return { kind: 'unclaimed' };
    case 'result': return { kind: 'result', result: f('result') && typeof f('result') === 'object' ? f('result') : {} };
    case 'lost': return { kind: 'lost', message: f('error') && typeof f('error') === 'object' ? str(f('error').message, 'null') : 'the worker was lost' };
    default: {
      const e = f('error') && typeof f('error') === 'object' ? f('error') : null;
      return { kind: 'failed', errorKind: str(e?.kind, 'failed'), message: str(e?.message, '') };
    }
  }
}

/** TaskQueue.outcome and QueuedCall.handle: a finished task as the step's result, or its failure. */
function ending(idempotent, o, cancelRequested, by) {
  switch (o.kind) {
    case 'result': return { ok: o.result };
    case 'lost':
      return idempotent
        ? { fail: { kind: 'plain', message: `${o.message}; the next attempt goes to another worker than ${by} if one is asking for work` } }
        : { fail: { kind: 'unknown', message: `${o.message}: outcome unknown (the step is not idempotent, so it is not run again; retry the execution once you know)` } };
    case 'unclaimed': return { fail: { kind: 'plain', message: 'the run was cancelled' } };
    case 'failed':
      if (o.errorKind === 'cancelled' && cancelRequested) return { fail: { kind: 'plain', message: 'the run was cancelled' } };
      if (o.errorKind === 'cancelled' && idempotent) return { fail: { kind: 'plain', message: `not finished on ${by}: ${o.message}; it is tried again` } };
      if (o.errorKind === 'cancelled') return { fail: { kind: 'unknown', message: `not finished on ${by}: ${o.message}: outcome unknown (the step is not idempotent, so it is not run again; retry the execution once you know)` } };
      return { fail: { kind: o.errorKind === 'input' || o.errorKind === 'permanent' ? 'final' : 'plain', message: `on ${by}: ${o.message}` } };
    default: return { fail: { kind: 'plain', message: `on ${by}: ` } };
  }
}

export class Queue {
  constructor(db, node, tenant = 'default') { this.db = db; this.node = node; this.tenant = tenant; }

  async registry() {
    const rows = await this.db.rows('SELECT * FROM wf.registry_snapshot()');
    const epoch = rows.length ? Number(rows[0].epoch) : Number((await this.db.one('SELECT wf.current_policy_epoch() AS e')).e);
    return { epoch, workers: rows.filter((r) => r.worker_id !== null) };
  }

  /** Workers seen polling within the last 15 s. */
  async polling() {
    return (await this.db.rows(`SELECT worker_id FROM wf.registry_snapshot() WHERE enabled AND last_seen > now() - make_interval(secs => $1)`, [POLLING_S])).map((r) => r.worker_id);
  }

  /**
   * One call of a queued step (TaskQueue.run): its task enqueued for the pools that may run it, then its outcome.
   * r: {execution, activity, attempt, item, workflow, requestedBy, tenant, stepType, requires, input, idempotent}.
   * l: {progress(line), cancelled(), waitingFor(id)}. Answers {ok: result} or {fail: {kind, message}}.
   */
  async run(r, l) {
    const input = inputText(r.input);
    const digest = await sha256(input);
    const spec = { tenant: r.tenant || this.tenant, namespace: namespaceOf(r.stepType), stepType: r.stepType, requires: r.requires };
    const priors = await this.db.rows('SELECT * FROM wf.prior_tasks($1, $2, $3, $4)', [r.execution, r.activity, r.item, r.attempt]);
    const excludedAsked = [];
    for (const p of priors) {
      for (const w of p.excluded_workers || []) if (!excludedAsked.includes(w)) excludedAsked.push(w);
      if (p.outcome_kind === 'lost' && p.finished_by && !excludedAsked.includes(p.finished_by)) excludedAsked.push(p.finished_by);
    }
    let attemptNo = r.attempt;
    if (r.continues && r.continues.length) {
      // Takeovers: an attempt its run's earlier server (an earlier page) stopped in is carried on, not queued again
      for (const p of priors) {
        if (!r.continues.includes(Number(p.attempt)) || p.outcome_kind === 'cancelled') continue;
        if (p.state !== 'ready' && p.state !== 'leased') {
          l.progress(`the task of attempt ${p.attempt} ended after its server stopped${p.finished_by ? ` (on ${p.finished_by})` : ''}: its outcome is this attempt's`);
        } else if ((await this.db.one('SELECT wf.adopt_task($1::uuid, $2) AS ok', [p.task_id, this.node])).ok) {
          l.progress(`adopted task ${p.task_id} of attempt ${p.attempt} (its server stopped), ${p.state === 'leased' ? `running on ${p.lease_owner}` : 'still queued'}: not queued again`);
        }
        return this.await(p.task_id, r.idempotent, l);
      }
      attemptNo = r.continues.find((a) => !priors.some((p) => Number(p.attempt) === a)) ?? r.attempt;
    } else {
      for (const p of priors) {
        if (p.input_digest !== digest) continue;
        if (p.state === 'done' && p.outcome_kind === 'result') {
          l.progress(`the result of attempt ${p.attempt} (finished by ${p.finished_by} after its server stopped) is taken: not run again`);
          return { ok: outcomeOf('result', p.outcome).result };
        }
        const live = !p.cancel_requested && (p.state === 'ready' || (p.state === 'leased' && p.lease_live));
        if (live && (await this.db.one('SELECT wf.adopt_task($1::uuid, $2) AS ok', [p.task_id, this.node])).ok) {
          l.progress(`adopted task ${p.task_id} of attempt ${p.attempt}${p.state === 'leased' ? `, running on ${p.lease_owner}` : ', still queued'}`);
          return this.await(p.task_id, r.idempotent, l);
        }
      }
    }
    const id = crypto.randomUUID();
    for (let tryNo = 0; ; tryNo++) {
      const snap = await this.registry();
      const pools = eligiblePools(spec, snap.workers);
      let excluded = [];
      if (excludedAsked.length) {
        const polling = await this.polling();
        const someoneElse = snap.workers.some((w) => w.enabled && pools.includes(w.pool) && !excludedAsked.includes(w.worker_id) && polling.includes(w.worker_id));
        if (someoneElse) excluded = excludedAsked;
        else l.progress(`not kept from ${excludedAsked.join(', ')}, though it lost an earlier attempt: no other worker that may run it is asking for work`);
      }
      const q = spec.requires;
      try {
        await this.db.rows(
          `SELECT wf.enqueue_task($1::uuid, $2, $3, $4::int, $5::int, $6, $7, $8, $9, $10, $11, $12, $13::text::jsonb, $14, $15::int,
             $16::bigint, $17::int, $18, $19, $20, $21, $22, $23::bigint, $24::text[], $25::text[], $26::text[])`,
          [id, r.execution, r.activity, attemptNo, r.item, r.workflow, r.requestedBy || 'unknown', this.node, r.idempotent,
            spec.tenant, spec.namespace, spec.stepType, input, digest, PRIORITY, q.memoryMb, q.gpu, q.isolation, q.os, q.arch,
            q.accelerator, await specDigest(spec), snap.epoch, pools, excluded, q.capabilities]);
      } catch (e) {
        if (e.code === 'WF409' && tryNo < 5) continue;
        if (e.code === 'WF409') return { fail: { kind: 'plain', message: `the worker registry keeps changing: could not queue ${r.activity}` } };
        return { fail: { kind: 'plain', message: e.message } };
      }
      if (!pools.length) {
        l.progress(`queued, but no registered worker may run it (unmatched: requires ${requiresText(q)}, tenant ${spec.tenant}, namespace ${spec.namespace}): it waits until one is registered`);
      } else {
        l.progress(`queued for pool${pools.length > 1 ? 's ' : ' '}${pools.join(', ')}${excluded.length ? ` (not on ${excluded.join(', ')})` : ''}`);
      }
      bus.emit('queue');
      return this.await(id, r.idempotent, l);
    }
  }

  /** TaskQueue.awaitTask: progress lines as they come, the outcome when the task ends, a cancel passed on. */
  async await(id, idempotent, l) {
    l.waitingFor(id);
    let last = 0;
    let cancellation = false;
    let askedAt = 0;
    const drain = async () => {
      for (const p of await this.db.rows('SELECT seq, line FROM wf.task_progress_after($1::uuid, $2::bigint)', [id, last])) {
        l.progress(p.line);
        last = Number(p.seq);
      }
    };
    for (;;) {
      const woke = bus.waiter(`task:${id}`);
      await drain();
      const st = await this.db.one('SELECT * FROM wf.task_status($1::uuid)', [id]);
      if (!st) return { fail: { kind: 'plain', message: `task ${id} is gone from the queue` } };
      if (st.state === 'done' || (st.state !== 'ready' && st.state !== 'leased')) {
        await drain();
        const o = outcomeOf(st.outcome_kind, st.outcome);
        if (cancellation && o.kind !== 'result') return { fail: { kind: 'cancelled' } };
        return ending(idempotent, o, st.cancel_requested, st.finished_by || '');
      }
      if (!cancellation) {
        if (l.cancelled()) {
          cancellation = true;
          askedAt = Date.now();
          const said = (await this.db.one('SELECT wf.request_cancel($1::uuid) AS r', [id])).r;
          if (said === 'cancelled') return { fail: { kind: 'cancelled' } };
          l.progress('cancel requested: the worker is told on its next heartbeat');
        }
      } else if (Date.now() - askedAt > CANCEL_GRACE_MS) {
        l.progress(`the worker did not stop within ${CANCEL_GRACE_MS / 1000} s; leaving it`);
        return { fail: { kind: 'cancelled' } };
      }
      await woke.wait(cancellation ? 500 : 2000);
    }
  }

  /** Gives up a task at its limit (v1's interrupt): its worker is told, best effort. */
  cancelTask(id) { return this.db.one('SELECT wf.request_cancel($1::uuid) AS r', [id]).catch(() => null); }

  /** The background expiry of workers' task leases (TaskQueue's lease sweep): lost tasks end, their waiters wake. */
  async expire() {
    const lost = await this.db.rows('SELECT * FROM wf.expire_leases(100)');
    for (const t of lost) bus.emit(`task:${t.task_id}`);
    return lost;
  }
}
