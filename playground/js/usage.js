// What runs use, and the budgets they are held to (flowd-v2 crates/superflowd-engine/src/control.rs, v1's RunUsage):
// a task's totals recorded (wf.record_usage), then every run above it with a workflow `budget` checked against its
// tree's totals (wf.run_usage_totals); a run over its budget is cancelled (wf.request_cancel) with "budget exceeded: ...".

import { bus } from './bus.js';

const used = (r) => ({ inputTokens: Number(r?.input_tokens || 0), outputTokens: Number(r?.output_tokens || 0),
  cost: Number(r?.cost_micros || 0) / 1e6, calls: Number(r?.calls || 0) });

export async function totals(db, run) {
  const rows = await db.rows('SELECT * FROM wf.run_usage_totals($1)', [run]);
  return { run: used(rows.find((r) => r.scope === 'run')), tree: used(rows.find((r) => r.scope === 'tree')) };
}

/** RunUsage.over: how `u` is over budget `b` ({tokens, costMicros}), or null. */
export function over(b, u) {
  const tokens = u.inputTokens + u.outputTokens;
  if (b.tokens !== null && b.tokens !== undefined && tokens > b.tokens) return `${tokens} tokens used of ${b.tokens}`;
  const micros = Math.round(u.cost * 1e6);
  if (b.costMicros !== null && b.costMicros !== undefined && micros > b.costMicros) {
    return `cost ${(micros / 1e6).toFixed(4)} of ${(b.costMicros / 1e6).toFixed(4)}`;
  }
  return null;
}

/** RunUsage.enforce: each run at or above `run` that is over its workflow's budget is cancelled. */
export async function enforce(db, engine, run) {
  if (!engine || !engine.workflows.some((w) => w.budget)) return null;
  let why = null;
  for (const a of await db.rows('SELECT * FROM wf.run_ancestors($1)', [run])) {
    const b = engine.workflow(a.workflow_id)?.budget;
    if (!b) continue;
    const o = over(b, (await totals(db, a.execution_id)).tree);
    if (!o) continue;
    const reason = `budget exceeded: ${o}`;
    await db.rows('SELECT wf.request_cancel($1::text, $2::text) AS first', [a.execution_id, reason]);
    bus.emit(`cancel:${a.execution_id}`);
    if (!why) why = `${a.execution_id}: ${reason}`;
  }
  return why;
}

/** RunUsage.report: a task's totals so far recorded, then the budgets above it enforced: {usage, over, reason}. */
export async function report(db, engine, run, task, u) {
  const count = (x) => Math.max(0, Math.trunc(Number(x) || 0));
  await db.rows('SELECT wf.record_usage($1, $2, $3::bigint, $4::bigint, $5::bigint, $6::bigint)',
    [run, task, count(u.inputTokens), count(u.outputTokens), Math.max(0, Math.round(Number(u.cost || 0) * 1e6)), count(u.calls)]);
  const own = (await totals(db, run)).run;
  const why = await enforce(db, engine, run);
  const out = { usage: own, over: why !== null };
  if (why) out.reason = why;
  return out;
}
