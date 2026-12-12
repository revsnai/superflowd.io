// A run's events and their fold, as flowd-v2's engine has them (crates/superflowd-engine/src/event.rs, fold.rs,
// frontier.rs, retry.rs), which are v1's (ExecutionEvent, ExecutionState.fold, DagFrontier, RetryPolicy).
// Payloads are written field for field in Jackson's order: `type` first, then the record's components.

export const CANCELLED = 'cancelled';
export const UNKNOWN =
  'worker lost while the activity was executing; outcome unknown and the activity cannot be queried or safely re-run';

/** The payloads, in v1's key order (event.rs `to_value`). */
export const E = {
  started: (o) => ({
    type: 'execution_started', executionId: o.executionId, workflowId: o.workflowId, workflowName: o.workflowName,
    userId: o.userId ?? null, tenantId: o.tenantId ?? null, traceId: o.traceId ?? null,
    configuration: o.configuration || {}, model: o.model ?? null, workflowVersion: o.workflowVersion ?? null,
  }),
  batchStarted: (batch) => ({ type: 'batch_started', batch }),
  requested: (batch, activityId, activityName, attempt) =>
    ({ type: 'activity_requested', batch, activityId, activityName, attempt }),
  progress: (activityId, payload) => ({ type: 'activity_progress', activityId, payload }),
  completed: (activityId, result) => ({
    type: 'activity_completed', activityId,
    outputs: { store: {}, configuration: {}, metadata: {}, activityResults: {}, empty: true }, result,
  }),
  failed: (activityId, attempt, error, willRetry) => ({ type: 'activity_failed', activityId, attempt, error, willRetry }),
  batchCompleted: (batch) => ({ type: 'batch_completed', batch }),
  cancelRequested: (requestedBy) => ({ type: 'cancel_requested', requestedBy }),
  executionCompleted: () => ({ type: 'execution_completed' }),
  executionFailed: (reason) => ({ type: 'execution_failed', reason }),
  executionCancelled: (reason) => ({ type: 'execution_cancelled', reason }),
  retried: (requestedBy, tenantId) => ({ type: 'execution_retried', requestedBy, tenantId: tenantId ?? null }),
};

/** The batch entry wf.append_events takes: {type, payload}. */
export const entry = (p) => ({ type: p.type, payload: p });

const TERMINAL = new Set(['execution_completed', 'execution_failed', 'execution_cancelled']);
export const isTerminal = (type) => TERMINAL.has(type);

/** ExecutionState.fold over [{offset, epoch, at_us, payload}] (fold.rs). */
export function fold(records) {
  const s = {
    executionId: null, workflowId: null, userId: null, tenantId: null, configuration: {},
    activities: new Map(), lastStartedBatch: -1, lastCompletedBatch: -1, cancelRequestedBy: null,
    retries: 0, beganUs: null, status: 'RUNNING', reason: null, startedUs: null, endedUs: null, lastOffset: -1,
  };
  const act = (id) => {
    if (!s.activities.has(id)) {
      s.activities.set(id, { batch: 0, attempt: 0, attemptsBeforeRetry: 0, status: 'REQUESTED', lastError: null, result: null });
    }
    return s.activities.get(id);
  };
  for (const r of records) {
    const e = r.payload;
    switch (e.type) {
      case 'execution_started':
        Object.assign(s, { executionId: e.executionId, workflowId: e.workflowId, userId: e.userId ?? null,
          tenantId: e.tenantId ?? null, startedUs: r.at_us, beganUs: r.at_us });
        Object.assign(s.configuration, e.configuration || {});
        break;
      case 'batch_started': s.lastStartedBatch = Math.max(s.lastStartedBatch, e.batch); break;
      case 'activity_requested': {
        const a = act(e.activityId);
        Object.assign(a, { batch: e.batch, attempt: e.attempt, status: 'REQUESTED' });
        break;
      }
      case 'activity_completed': {
        const a = act(e.activityId);
        a.status = 'COMPLETED';
        a.result = e.result === null || e.result === undefined ? null : e.result;
        break;
      }
      case 'activity_failed': {
        const a = act(e.activityId);
        a.attempt = Math.max(a.attempt, e.attempt);
        a.status = e.willRetry ? 'FAILED_RETRYING' : 'FAILED';
        a.lastError = e.error ?? '';
        break;
      }
      case 'batch_completed': s.lastCompletedBatch = Math.max(s.lastCompletedBatch, e.batch); break;
      case 'cancel_requested': s.cancelRequestedBy = e.requestedBy ?? 'unknown'; break;
      case 'execution_completed': s.status = 'COMPLETED'; s.endedUs = r.at_us; break;
      case 'execution_failed': s.status = 'FAILED'; s.reason = e.reason ?? ''; s.endedUs = r.at_us; break;
      case 'execution_cancelled': s.status = 'CANCELLED'; s.reason = e.reason ?? ''; s.endedUs = r.at_us; break;
      case 'execution_retried':
        Object.assign(s, { status: 'RUNNING', reason: null, endedUs: null, cancelRequestedBy: null });
        s.retries += 1;
        s.beganUs = r.at_us;
        for (const a of s.activities.values()) {
          if (a.status === 'FAILED' || a.status === 'FAILED_RETRYING') {
            a.status = 'FAILED_RETRYING';
            a.attemptsBeforeRetry = a.attempt;
          }
        }
        break;
      default:
        if (e.type !== 'activity_progress' && e.type !== 'activity_model_call') continue;
    }
    s.lastOffset = r.offset;
  }
  s.terminal = s.status !== 'RUNNING';
  s.record = (id) => s.activities.get(id);
  s.result = (id) => { const a = s.activities.get(id); return a && a.status === 'COMPLETED' ? a.result : undefined; };
  s.budgetAttempt = (id, attempt) => { const a = s.activities.get(id); return a ? attempt - a.attemptsBeforeRetry : attempt; };
  return s;
}

/** DagFrontier (frontier.rs): a step is ready when every step it depends on has completed. */
export class Frontier {
  constructor(levels, depsOf) {
    this.levels = levels;
    this.steps = [];
    levels.forEach((level, l) => level.forEach((id) => this.steps.push({ id, level: l, deps: depsOf(id) })));
  }
  level(id) { const s = this.steps.find((x) => x.id === id); return s ? s.level : 0; }
  ready(state, running) {
    const done = (id) => state.record(id)?.status === 'COMPLETED';
    return this.steps.filter(({ id, deps }) => {
      if (running.has(id)) return false;
      const st = state.record(id)?.status;
      if (st === 'COMPLETED' || st === 'FAILED') return false;
      return deps.every(done);
    }).map((s) => s.id);
  }
  failed(state) {
    const cancel = state.cancelRequestedBy !== null;
    const f = this.steps.find(({ id }) => {
      const r = state.record(id);
      return r && r.status === 'FAILED' && !(cancel && r.lastError === CANCELLED);
    });
    return f ? f.id : null;
  }
  allCompleted(state) { return this.steps.every(({ id }) => state.record(id)?.status === 'COMPLETED'); }
  newlyCompletedLevels(state) {
    const out = [];
    for (let l = Math.max(state.lastCompletedBatch + 1, 0); l < this.levels.length; l++) {
      if (!this.levels[l].every((id) => state.record(id)?.status === 'COMPLETED')) break;
      out.push(l);
    }
    return out;
  }
}

/** The failures no policy retries (StepRetry.FINAL). */
export const FINAL = new Set(['deadline', 'unknown', 'final']);

/** A failure: {kind: plain|timeout|deadline|unknown|final|cancelled, message}. */
export const failure = (kind, message) => ({ kind, message: kind === 'cancelled' ? CANCELLED : message });

/** RetryPolicy (retry.rs): `attempts` in all, the wait before retry n is min(first * factor^(n-1), max), no jitter. */
export class Policy {
  constructor(r) { this.max = Math.max(0, r.attempts); this.first = r.firstMs; this.factor = r.factor; this.maxMs = r.maxMs; }
  shouldRetry(f, budgetAttempt) { return budgetAttempt < this.max && !FINAL.has(f.kind); }
  delayFor(n) {
    if (this.first === 0 || n <= 0) return 0;
    const raw = this.first * Math.pow(this.factor, n - 1);
    return Math.max(0, Math.min(Number.isNaN(raw) ? 0 : Math.floor(raw), this.maxMs));
  }
}

/** The server's steps.retry default (Tuning.DEFAULT.retry): 3 attempts, 500 ms, x2, at most 10 s. */
export const DEFAULT_RETRY = { attempts: 3, firstMs: 500, factor: 2.0, maxMs: 10000 };

/** Instant.toString() of microseconds since the epoch (event.rs `instant`). */
export function instant(us) {
  const ms = Math.floor(us / 1000);
  const frac = ((us % 1000000) + 1000000) % 1000000;
  const base = new Date(ms).toISOString().slice(0, 19);
  if (frac === 0) return base + 'Z';
  if (frac % 1000 === 0) return `${base}.${String(frac / 1000).padStart(3, '0')}Z`;
  return `${base}.${String(frac).padStart(6, '0')}Z`;
}

/** Java's List.toString(): [a, b]. */
export const listString = (xs) => `[${xs.join(', ')}]`;
