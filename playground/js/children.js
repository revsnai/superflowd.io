// `builtin.child` (flowd-v2 crates/superflowd-engine/src/children.rs, v1's ChildRuns): a step, run in the "server",
// that starts child runs and waits for them to end. Each child's id is a UUID v5 of parent/step/item/round in the
// fixed namespace v1 uses; wf.register_child writes its lineage (and the limits) before it is started through the
// engine's own start path; each wait writes its cap (the step's attempt limit) to wf.run_deadlines; wf.child_exit is
// the parent's one true view of how a child ended. A fan-out (`children`) runs at most `maxParallel` at a time, with
// `onChildFailure` one_for_one (restarted: a failed child retried in place, a cancelled one anew as its next round, at
// most `intensity` times in `periodSeconds`, wf.child_restart), one_for_all (its siblings cancelled), or continue.

import { bus } from './bus.js';
import { failure, listString } from './fold.js';
import * as wf from './wf.js';

const TICK = 500;
const OUTCOME_UNKNOWN = 'outcome unknown';
const NS = new Uint8Array([0x4a, 0x4a, 0x2f, 0xaa, 0x8a, 0xfa, 0x5e, 0xc4, 0xb3, 0xde, 0xbe, 0x1f, 0x16, 0x49, 0xa6, 0x7d]);
const ISO = ['process', 'container', 'sandbox', 'vm'];

/** ChildIds.of: v5 of `<parent>/<step>/<item>/<round>` (RFC 9562 name-based, SHA-1). */
export async function childId(parent, step, item, round) {
  const name = new TextEncoder().encode(`${parent}/${step}/${item}/${round}`);
  const data = new Uint8Array(NS.length + name.length);
  data.set(NS); data.set(name, NS.length);
  const b = new Uint8Array(await crypto.subtle.digest('SHA-1', data)).slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const final = (m) => ({ fail: failure('final', m) });
const text = (v) => (v === undefined || v === null ? null : wf.text(v));
/** ChildRuns.configuration: strings as they are, anything else as its JSON. */
const configuration = (input) => Object.fromEntries(Object.entries(input || {}).filter(([, v]) => v !== null)
  .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
const javaInt = (d) => (Number.isNaN(d) ? 0 : Math.trunc(Math.max(-2147483648, Math.min(2147483647, d))));
const number = (cfg, k, d) => (cfg[k] === undefined || cfg[k] === null || cfg[k] === '' ? d : Number(cfg[k]));

export async function childStep(eng, c, cfg) {
  const step = c.step.id;
  const db = eng.db;
  const workflow = text(cfg.workflow);
  if (!workflow) return { fail: failure('plain', `${step}: config 'workflow' is required`) };
  const child = eng.workflow(workflow);
  if (!child) return final(`${step}: no workflow ${workflow} on this server (known: ${listString(eng.workflows.map((w) => w.id))})`);
  let spec = null;
  if (cfg.spec !== undefined && cfg.spec !== null) {
    if (typeof cfg.spec !== 'object' || Array.isArray(cfg.spec)) return final(`${step}: spec is a JSON object`);
    spec = JSON.stringify(cfg.spec);
  }
  let floor = (await db.one('SELECT wf.run_isolation_floor($1) AS f', [c.run])).f || 'process';
  for (const s of c.w.steps) {
    const iso = (s.requires?.isolation || 'process').toLowerCase();
    if (ISO.indexOf(iso) > ISO.indexOf(floor)) floor = iso;
  }
  const generation = Number((await db.one('SELECT wf.run_generation($1) AS g', [c.run])).g || 0);
  const sh = { child, spec, floor, generation, tenant: c.state.tenantId };
  const check = (input) => wf.startInputs(eng.files, child.id, configuration(input));
  if (cfg.children === undefined || cfg.children === null) {
    const r = check(cfg.input);
    if (!r.ok) return final(`${step}: the child's input is refused: ${r.error}`);
    return one(eng, c, sh, { item: text(cfg.item) ?? '0', element: c.element, configuration: r.configuration });
  }
  if (!Array.isArray(cfg.children)) return final(`${step}: children is a list: one child run for each element`);
  if (cfg.children.length > 100) return final(`${step}: ${cfg.children.length} children, and a run may have at most 100`);
  const base = cfg.input && typeof cfg.input === 'object' ? cfg.input : {};
  const as = text(cfg.as);
  const items = [];
  for (const [i, el] of cfg.children.entries()) {
    const input = { ...base };
    if (el && typeof el === 'object' && !Array.isArray(el)) Object.assign(input, el);
    else if (as && as.trim()) input[as] = el;
    else return final(`${step}: children[${i}] is not an object: say which input it is with "as"`);
    const r = check(input);
    if (!r.ok) return final(`${step}: children[${i}]: the child's input is refused: ${r.error}`);
    items.push({ item: String(i), element: c.element, configuration: r.configuration });
  }
  return many(eng, c, sh, items, cfg);
}

const key = (it) => (it.element === null || it.element === undefined ? it.item : `${it.element}/${it.item}`);

async function cancelAll(eng, ids, why) {
  for (const id of ids) await eng.db.one('SELECT wf.request_cancel($1::text, $2::text) AS first', [id, why]).then(() => bus.emit(`cancel:${id}`), () => {});
}

/** The child of `item` at `round`: registered within the limits, then started. null when it is going. */
async function open(eng, c, sh, it, round) {
  const id = await childId(c.run, c.step.id, key(it), round);
  let reg;
  try {
    reg = await eng.db.one(`SELECT * FROM wf.register_child($1, $2, $3, $4, $5::int, $6, $7, $8::text::jsonb, $9::text::jsonb, $10::int, $11, 100, 50)`,
      [id, c.run, c.step.id, key(it), round, sh.child.id, sh.tenant, sh.spec, sh.child.protocol, sh.generation, sh.floor]);
  } catch (e) {
    if (e.code === 'WF429' || e.code === 'WF422') return { error: final(`${c.step.id}: ERROR: ${e.message}`) };
    return { error: { fail: failure('plain', e.message) } };
  }
  if (reg.waiting) return { notYet: `child ${id} waits to start: its tenant has its most open child runs (50)`, ms: 1000 };
  const n = Number((await eng.db.one('SELECT next_offset FROM wf.streams WHERE stream_id = $1', [id]))?.next_offset || 0);
  if (n > 0) return null;
  const r = await eng.start(sh.child.id, it.configuration, { executionId: id, userId: c.requestedBy, tenantId: sh.tenant, traceId: crypto.randomUUID() });
  if (r.error) return { error: { fail: failure('plain', r.error) } };
  c.progress(`started child ${id} (${sh.child.id})`);
  return null;
}

const state = async (db, id) => {
  const r = await db.one('SELECT * FROM wf.child_state($1)', [id]);
  return { status: r?.status || 'unknown', generation: Number(r?.run_generation || 0) };
};

/** ensure: the step's child for `it`, found, started, retried in place, or started anew as its next round. */
async function ensure(eng, c, sh, it) {
  let round = Math.max(0, Number((await eng.db.one('SELECT wf.child_round($1, $2, $3) AS r', [c.run, c.step.id, key(it)])).r || 0));
  for (;;) {
    const o = await open(eng, c, sh, it, round);
    if (o) return o;
    const id = await childId(c.run, c.step.id, key(it), round);
    const s = await state(eng.db, id);
    const ended = s.status === 'failed' || s.status === 'cancelled';
    const pg = Number((await eng.db.one('SELECT parent_generation AS g FROM wf.lineage WHERE child_id = $1', [id]))?.g || 0);
    if (!ended || pg >= sh.generation) return { going: { id, it, round, generation: s.generation } };
    if (s.status === 'cancelled') { round += 1; c.progress(`child ${id} was cancelled: starting round ${round}`); continue; }
    await retryChild(eng, c, id, sh.generation);
    return { going: { id, it, round, generation: (await state(eng.db, id)).generation } };
  }
}

async function retryChild(eng, c, id, generation) {
  await eng.retryRun(id, `parent ${c.run} retried`);
  await eng.db.rows('SELECT wf.child_retried($1, $2::int)', [id, generation]);
  c.progress(`retried child ${id} in place`);
}

/** Each wait's cap: the step's attempt limit is the child's deadline. */
const cap = (eng, c, id) => eng.db.rows(`INSERT INTO wf.run_deadlines (execution_id, deadline_at, source, created_at)
  VALUES ($1::text, 'epoch'::timestamptz + $2::bigint * interval '1 microsecond', $3::text, now())
  ON CONFLICT (execution_id) DO UPDATE SET deadline_at = excluded.deadline_at, source = excluded.source, created_at = now() RETURNING 1`,
  [id, Math.trunc(c.limitAt), `parent ${c.run}/${c.step.id}`]);

const exitOf = async (db, id, generation) => {
  const r = await db.one('SELECT status, run_generation, output, error, seq FROM wf.child_exit($1, $2::int)', [id, generation]);
  return r ? { status: r.status, runGeneration: Number(r.run_generation), output: r.output ?? null, error: r.error ?? null } : null;
};

async function ensured(eng, c, sh, it) {
  for (;;) {
    if (c.token.cancelled) return { fail: failure('cancelled') };
    const t = await ensure(eng, c, sh, it);
    if (t.error) return t.error;
    if (t.going) return t;
    c.progress(t.notYet);
    await new Promise((r) => setTimeout(r, t.ms));
  }
}

async function one(eng, c, sh, it) {
  const t = await ensured(eng, c, sh, it);
  if (t.fail) return t;
  const s = t.going;
  c.progress(`waiting for child ${s.id} (${sh.child.id}, round ${s.round}, run generation ${s.generation})`);
  await cap(eng, c, s.id);
  let exit;
  for (;;) {
    if (c.token.cancelled) {
      await cancelAll(eng, [s.id], `parent ${c.run} cancelled`);
      c.progress('cancelled 1 child run(s) with their parent');
      return { fail: failure('cancelled') };
    }
    const woke = bus.waiter(`ended:${s.id}`);
    exit = await exitOf(eng.db, s.id, s.generation);
    if (exit) break;
    await woke.wait(TICK);
  }
  if (exit.status !== 'completed') {
    return final(`child run ${s.id} (${sh.child.id}) ${exit.status}${exit.error ? `: ${exit.error}` : ''}`);
  }
  return { ok: { execution: s.id, status: exit.status, output: exit.output } };
}

async function many(eng, c, sh, items, cfg) {
  const step = c.step.id;
  const asked = text(cfg.onChildFailure) || 'one_for_one';
  if (!['one_for_one', 'one_for_all', 'continue'].includes(asked)) {
    return final(`${step}: onChildFailure is one_for_one, one_for_all or continue, not ${asked}`);
  }
  const n = items.length;
  const maxParallel = Math.max(1, javaInt(Math.max(1, Math.min(n, number(cfg, 'maxParallel', n)))));
  const intensity = javaInt(Math.max(0, number(cfg, 'intensity', 3)));
  const period = javaInt(Math.max(1, number(cfg, 'periodSeconds', 300)));
  c.progress(`${n} children of ${sh.child.id}, at most ${maxParallel} at a time (${asked})`);
  const results = new Map();
  const pending = [...items];
  const restarts = [];
  const running = [];
  const unknown = [];
  const failedToo = [];
  let notStarted = 0;
  let pendingAt = 0;
  while (pending.length || restarts.length || running.length) {
    if (c.token.cancelled) {
      const ids = running.map((s) => s.id);
      if (ids.length) {
        await cancelAll(eng, ids, `parent ${c.run} cancelled`);
        c.progress(`cancelled ${ids.length} child run(s) with their parent`);
      }
      return { fail: failure('cancelled') };
    }
    let started = null;
    const due = restarts.findIndex((r) => Date.now() >= r.at);
    if (due >= 0) {
      const r = restarts[due];
      let t;
      if (r.ended === 'cancelled') {
        const round = r.child.round + 1;
        const o = await open(eng, c, sh, r.child.it, round);
        if (o && o.error) return o.error;
        const id = await childId(c.run, step, key(r.child.it), round);
        if (!o) { c.progress(`${r.what}: started anew as round ${round} (${id})`); t = { going: { id, it: r.child.it, round, generation: (await state(eng.db, id)).generation } }; }
        else t = o;
      } else {
        await retryChild(eng, c, r.child.id, sh.generation);
        c.progress(`${r.what}: retried in place`);
        t = { going: { ...r.child, generation: (await state(eng.db, r.child.id)).generation } };
      }
      if (t.going) { restarts.splice(due, 1); started = t.going; } else { r.at = Date.now() + t.ms; c.progress(t.notYet); }
    } else if (pending.length && running.length + restarts.length < maxParallel && Date.now() >= pendingAt) {
      const t = await ensure(eng, c, sh, pending[0]);
      if (t.error) {
        if (t.error.fail.kind === 'final') await cancelAll(eng, running.map((s) => s.id), 'a child of its step could not be started');
        return t.error;
      }
      if (t.going) { pending.shift(); started = t.going; } else { c.progress(t.notYet); pendingAt = Date.now() + t.ms; }
    }
    if (started) { await cap(eng, c, started.id); running.push(started); }
    else if (running.length) await Promise.race(running.map((s) => bus.waiter(`ended:${s.id}`).wait(TICK)));
    for (const s of [...running]) {
      const exit = await exitOf(eng.db, s.id, s.generation);
      if (!exit) continue;
      running.splice(running.indexOf(s), 1);
      if (exit.status === 'completed' || asked === 'continue') {
        results.set(s.it.item, { item: s.it.item, execution: s.id, status: exit.status, output: exit.output, error: exit.error });
        c.progress(`child ${s.id} (item ${key(s.it)}) ${exit.status}: ${results.size} of ${n} ended`);
        continue;
      }
      const what = `child run ${s.id} (${sh.child.id}, item ${key(s.it)}) ${exit.status}${exit.error ? `: ${exit.error}` : ''}`;
      const others = running.map((x) => x.id);
      if (asked === 'one_for_all') {
        await cancelAll(eng, others, `its sibling ${s.id} ${exit.status} (one_for_all)`);
        return final(`${what}; its siblings were cancelled (one_for_all)`);
      }
      if (exit.status === 'failed' && exit.error && exit.error.includes(OUTCOME_UNKNOWN)) {
        if (!unknown.length) {
          failedToo.push(...restarts.map((r) => r.what));
          notStarted = pending.length;
          pending.length = 0;
          restarts.length = 0;
          c.progress(`${what}: not restarted, because its outcome is unknown; no more children are started, and the step waits for the ${running.length} still running`);
        }
        unknown.push(what);
        continue;
      }
      if (unknown.length) { failedToo.push(what); continue; }
      const within = (await eng.db.one('SELECT wf.child_restart($1, $2, $3, $4::int, $5::int, $6::int) AS ok',
        [c.run, step, s.id, exit.runGeneration, intensity, period])).ok;
      if (!within) {
        await cancelAll(eng, others, 'the step is past its restarts');
        return final(`${what}; the step is past its ${intensity} restarts in ${period} s`);
      }
      restarts.push({ child: s, ended: exit.status, what, at: Date.now() });
    }
  }
  if (unknown.length) {
    let m = `${unknown.join('; ')} - not restarted (${asked}): ${unknown.length === 1 ? 'its outcome is unknown' : 'their outcomes are unknown'}, so check what it did before this run is retried (a retry runs it again)`;
    if (failedToo.length) m += `; failed too: ${failedToo.join('; ')}`;
    if (notStarted === 1) m += '; 1 child was not started';
    else if (notStarted > 1) m += `; ${notStarted} children were not started`;
    return final(m);
  }
  const list = items.map((it) => results.get(it.item) ?? null);
  const completed = list.filter((r) => r && r.status === 'completed').length;
  return { ok: { children: list, count: n, completed, failed: n - completed } };
}
