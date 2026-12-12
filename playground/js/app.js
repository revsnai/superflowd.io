// The playground page: pick a recipe, see and edit its workflow (checked as you type by superflowd's parser), set its
// inputs, start it, and watch its events, steps, tasks, child runs and workers. Everything shown is read from the
// database (wf.read_events, wf.tasks, wf.run_children, wf.registry_snapshot). No markup is built from data: every
// text goes in through textContent.

import { PGlite } from '../vendor/pglite/index.js';
import { Platform, WORKERS } from './platform.js';
import { loadBundle } from './migrate.js';
import { RECIPES, FILES } from './recipes.js';
import { stepCode, FILES as SOURCES, ORIGIN } from './sources.js';
import { bus } from './bus.js';
import * as wf from './wf.js';
import * as snapshot from './snapshot.js';
import { hello, recipes } from './steps.js';
import { BUSY_MS, WALL_MS } from './langs.js';
import { what } from './what.js';

const $ = (id) => document.getElementById(id);
const t0 = performance.now();
// ?embed: framed in another page (the website): the stateless recipes only, in memory, nothing kept
const EMBED = new URLSearchParams(location.search).has('embed');
const SHOWN = EMBED ? RECIPES.filter((r) => r.id !== 'failures') : RECIPES;
if (EMBED) document.documentElement.classList.add('embed');
const ui = { recipe: SHOWN[0], run: null, files: {}, original: {}, sources: {}, steps: {}, csp: [], runs: [] };
document.addEventListener('securitypolicyviolation', (e) => ui.csp.push(`${e.violatedDirective} ${e.blockedURI}`));

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') el.textContent = v;
    else if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const svg = (tag, attrs = {}) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

const pref = { get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage refused */ } } };

// ------------------------------------------------------------------------------------------------ boot

async function boot() {
  const persistence = EMBED ? 'memory' : pref.get('superflowd-playground/persist', 'session');
  if (!EMBED) { document.querySelector(`input[name=persist][value=${persistence}]`).checked = true; noteFor(persistence); }
  const [bundle, texts, sources] = await Promise.all([
    loadBundle(new URL('../migrations/migrations.json', import.meta.url)),
    Promise.all(FILES.map(async (f) => [f, await (await fetch(new URL(`../recipes/${f}`, import.meta.url))).text()])),
    Promise.all(Object.entries(SOURCES).flatMap(([which, byLang]) => Object.entries(byLang).map(async ([lang, f]) =>
      [which, lang, await (await fetch(new URL(`../recipes/${f}`, import.meta.url))).text()]))),
  ]);
  for (const [which, lang, text] of sources) (ui.sources[which] ??= {})[lang] = text;
  for (const [f, t] of texts) { ui.files[f] = t; ui.original[f] = t; }
  const say = (s) => { $('boot').textContent = s; };
  say(`Migrating: ${bundle.list.length} migrations of superflowd v1 (${bundle.v1_commit.slice(0, 7)})…`);
  const p = await Platform.open({
    PGlite, migrations: bundle.list, files: files(), log: (m) => console.log(m),
    dataDir: persistence === 'idb' ? `idb://${snapshot.IDB_NAME}` : undefined,
  });
  ui.platform = p;
  loadSteps();
  let restored = null;
  const kept = persistence === 'session' ? snapshot.stored() : null;
  if (kept) {
    try {
      restored = await snapshot.restore(p.db, kept);
      ui.restored = await p.db.one(`SELECT count(*)::int AS events, md5(string_agg(stream_id || ':' || "offset" || ':' || payload::text, ',' ORDER BY stream_id, "offset")) AS md5 FROM wf.events`);
    } catch (e) { say(`The tab's snapshot could not be restored (${e.message}): starting empty.`); }
  }
  await p.start();
  const resumed = await p.engine.resumeAll();
  ui.cold = { ...p.timings, total_ms: performance.now() - t0 };
  say(`Ready in ${(ui.cold.total_ms / 1000).toFixed(2)} s: PostgreSQL ${(await p.db.one('SHOW server_version')).server_version} (PGlite 0.6.0), ` +
    `${bundle.list.length} migrations, superflowd's workflow parser (WebAssembly).` +
    (restored ? ` Restored this tab's snapshot of ${restored.at}; ${resumed} open run(s) resumed.` : '') +
    (persistence === 'idb' && resumed ? ` ${resumed} open run(s) resumed from IndexedDB.` : ''));
  $('start').disabled = false;
  bus.on((key) => { if (key.startsWith('events') || key === 'runs' || key.startsWith('task') || key === 'worker' || key === 'queue') redraw(); });
  bus.on((key) => { if (key === 'langs') drawStepOutcomes(); });
  setInterval(redraw, 1000);
  ui.runs = await listRuns();
  if (ui.runs.length) ui.run = ui.runs[0].id;
  pick(ui.recipe.id);
  wireStatic();
  if (persistence === 'idb') {          // relaxedDurability: written out at each run's end and when the tab is hidden
    bus.on((key) => { if (key.startsWith('ended:')) p.db.sync().catch(() => {}); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') p.db.sync().catch(() => {}); });
  }
  if (!EMBED) {
    addEventListener('pagehide', () => { if (pref.get('superflowd-playground/persist', 'session') === 'session') saveSoon(0); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveSoon(0); });
    bus.on((key) => { if (key.startsWith('ended:')) saveSoon(500); });
  }
  window.__playground.resolve();
}

const files = () => FILES.map((f) => ({ file: f, text: ui.files[f] }));

// ------------------------------------------------------------------------------------------------ the recipe

function pick(id) {
  ui.recipe = RECIPES.find((r) => r.id === id);
  const list = $('recipe-list');
  list.replaceChildren(...SHOWN.map((r) => h('li', {}, h('button', {
    type: 'button', 'aria-pressed': String(r.id === id), class: r.id === id ? 'on' : null, onclick: () => pick(r.id), text: r.title,
  }))));
  $('recipe-title').textContent = ui.recipe.title;
  $('recipe-summary').textContent = ui.recipe.summary;
  $('recipe-page').textContent = ui.recipe.page === 'quickstart' ? 'docs/quickstart (hello)' : `docs/examples/${ui.recipe.page}.md`;
  $('file-name').textContent = ui.recipe.file;
  $('editor').value = ui.files[ui.recipe.file];
  recheck();
  renderInputs();
  renderVariants();
  renderActions();
  renderCode();
  redraw();
}

function current() { return ui.platform.engine.workflow(ui.recipe.workflow); }

function renderInputs() {
  const w = current();
  const box = $('inputs');
  if (!w) { box.replaceChildren(h('p', { class: 'fine', text: 'The workflow does not check: fix it to start it.' })); return; }
  const keys = [...new Set([...w.inputs.map((i) => i.key), ...Object.keys(w.defaults)])];
  if (!keys.length) { box.replaceChildren(h('p', { class: 'fine', text: 'This workflow takes no inputs.' })); return; }
  box.replaceChildren(...keys.map((k) => {
    const rule = w.inputs.find((i) => i.key === k);
    const hint = [rule?.type || 'string', rule?.values?.length ? `one of ${rule.values.join(', ')}` : null,
      rule?.pattern ? `form ${rule.pattern}` : null, w.defaults[k] !== undefined ? `default ${w.defaults[k]}` : null].filter(Boolean).join('; ');
    return h('label', { class: 'field' }, h('span', {}, k, ' ', h('small', { text: `(${hint})` })),
      h('input', { name: k, 'data-input': k, value: ui.recipe.inputs[k] ?? '', placeholder: w.defaults[k] ?? '', autocomplete: 'off', spellcheck: 'false' }));
  }));
}

function inputsOf(form = true, extra = null) {
  if (extra) return { ...extra };
  const out = {};
  if (form) for (const el of document.querySelectorAll('[data-input]')) if (el.value !== '') out[el.dataset.input] = el.value;
  return out;
}

function renderVariants() {
  $('variants').replaceChildren(...(ui.recipe.variants || []).map((v, i) => h('button', {
    type: 'button', class: 'ghost', text: v.label, onclick: () => startVariant(i),
  })));
}

function renderActions() {
  const a = ui.recipe.actions || [];
  const b = (text, fn, cls = '') => h('button', { type: 'button', class: cls, text, onclick: fn });
  const kids = [];
  if (a.includes('approve')) kids.push(b('Approve (send the signal approve)', () => approve()));
  kids.push(b('Cancel the run', () => cancel(), 'danger'));
  if (a.includes('retry')) kids.push(b('Retry in place', () => retry()));
  if (a.includes('crash')) kids.push(b('Crash the worker recipes-1', () => crash('recipes-1')));
  if (a.includes('big')) kids.push(b('Start the worker recipes-big (8 GB)', () => startWorker('recipes-big')));
  $('actions').replaceChildren(...kids);
}

// ------------------------------------------------------------------------------------------------ the steps' code
// Each worker step of the recipe, in the language the visitor picks: Python or Go (editable, run in the browser by
// Pyodide or yaegi, each in a Web Worker of its own: js/langs.js), the built-in JavaScript (js/steps.js), or the
// recipes' Java or Rust (read only: they run on a real superflowd worker). The default code is the recipes' own
// (js/sources.js cuts it from the vendored worker sources). ui.steps: type -> {lang (it runs in), view (shown),
// edits: {python, go}}, kept in this tab's sessionStorage (in memory only when embedded).

const LANG_LABEL = { python: 'Python', go: 'Go', javascript: 'JavaScript', java: 'Java', rust: 'Rust' };
const LANG_HINT = { javascript: ' (built in)', java: ' (read only)', rust: ' (read only)' };
const RUNS_HERE = ['python', 'go', 'javascript'];
const EDITABLE = ['python', 'go'];
const STEPS_KEY = 'superflowd-playground/steps';
const whichOf = (type) => (type.startsWith('com.example.hello.') ? 'hello' : 'recipes');
const stepOf = (type) => type.split('.').pop();

function loadSteps() {
  ui.steps = {};
  if (EMBED) return;
  let kept = {};
  try { kept = JSON.parse(sessionStorage.getItem(STEPS_KEY) || '{}') || {}; } catch { kept = {}; }
  for (const [type, st] of Object.entries(kept)) {
    if (!/^com\.example\.(hello|recipes)\.[\w-]+$/.test(type) || !st || typeof st !== 'object') continue;
    const edits = {};
    for (const l of EDITABLE) if (typeof st.edits?.[l] === 'string') edits[l] = st.edits[l].slice(0, 100000);
    ui.steps[type] = { lang: RUNS_HERE.includes(st.lang) ? st.lang : 'javascript', view: LANG_LABEL[st.view] ? st.view : 'javascript', edits };
    apply(type);
  }
}

function saveSteps() {
  if (EMBED) return;
  try { sessionStorage.setItem(STEPS_KEY, JSON.stringify(ui.steps)); } catch { /* storage refused: kept in memory */ }
}

const dedent = (text) => {
  const ind = Math.min(...text.split('\n').filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  return text.split('\n').map((l) => l.slice(ind)).join('\n');
};

/** The recipe's code of a step type in a language (null when its file has none). */
function stepDefault(type, lang) {
  if (lang === 'javascript') {
    const fn = (whichOf(type) === 'hello' ? hello : recipes)[stepOf(type)];
    return fn ? fn.toString() : null;
  }
  const c = stepCode(lang, ui.sources[whichOf(type)]?.[lang], stepOf(type));
  return c && (lang === 'java' ? dedent(c) : c);
}

const stepState = (type) => (ui.steps[type] ??= { lang: 'javascript', view: 'javascript', edits: {} });
const codeOf = (type, lang) => stepState(type).edits[lang] ?? stepDefault(type, lang);

/** The step's language, for the platform's workers: its code runs there from the step's next call on. */
function apply(type) {
  const st = stepState(type);
  if (EDITABLE.includes(st.lang)) ui.platform.code.set(type, { lang: st.lang, code: codeOf(type, st.lang) });
  else ui.platform.code.delete(type);
}

/** Shows (and, for Python, Go or JavaScript, runs) a step in a language; code replaces its edit. Answers the load. */
function setStep(type, lang, code) {
  const st = stepState(type);
  if (RUNS_HERE.includes(lang)) st.lang = lang;
  st.view = lang;
  if (code !== undefined && EDITABLE.includes(lang)) st.edits[lang] = code;
  if (code === null) delete st.edits[lang];
  apply(type);
  saveSteps();
  return EDITABLE.includes(lang) ? ui.platform.langs.warm(lang) : null;
}

/** The current recipe's worker steps (its child workflow's too): [{id, type}]. */
function stepTypes() {
  const w = current();
  if (!w) return [];
  const steps = w.steps.filter((s) => s.queued);
  if (w.steps.find((s) => s.type === 'builtin.child')) steps.push(...ui.platform.engine.workflow('recipe-photo').steps.filter((s) => s.queued));
  return steps.map((s) => ({ id: s.id, type: s.type }));
}

/** "Run with my code": the step's code as it is now, then a run of the recipe with the form's inputs. */
async function runWithCode(type) {
  apply(type);
  const r = await startRun(inputsOf());
  const card = document.querySelector(`.step[data-type="${type}"] .stepout`);
  if (card && r && !r.error) { card.className = 'out stepout'; card.textContent = `run ${r.id.slice(0, 8)} started: ${stepOf(type)} runs in ${LANG_LABEL[stepState(type).lang]}…`; }
  return r;
}

function note(type, lang) {
  const st = stepState(type);
  const where = ORIGIN[whichOf(type)][lang];
  if (lang === 'python') return `Runs in your browser: CPython 3.14 in Pyodide 314.0.8 (loaded when you pick Python: about 13 MB, once), in a Web Worker of its own with no network, storage or page access. platform_sdk and pydantic are small stand-ins with the API the recipe uses. Limits: ${BUSY_MS / 1000} s busy without yielding, ${WALL_MS / 1000} s in all, 512 MiB. From ${where}.`;
  if (lang === 'go') return `Runs in your browser: yaegi, the Go interpreter, built with Go 1.27.5 for WebAssembly (loaded when you pick Go, once), in a Web Worker of its own with no network, storage or page access. It can import fmt, strings, strconv, math, time, sort, errors, bytes, context, sync and unicode, and example.com/platform/sdk/sdk (a stand-in). Limits: ${BUSY_MS / 1000} s busy, ${WALL_MS / 1000} s in all, 512 MiB. From ${where}.`;
  if (lang === 'javascript') return 'The built-in step (js/steps.js), on the page\'s own thread: shown, not editable. Pick Python or Go to change the step.';
  return `Reference — runs on a real superflowd worker, not in the browser. From ${where}. In the browser this step runs in ${LANG_LABEL[st.lang]}.`;
}

function stepCard(s, n) {
  const type = s.type;
  const st = stepState(type);
  const name = `lang-${n}`;
  const radios = Object.keys(LANG_LABEL).map((lang) => h('label', { class: 'lang' },
    h('input', { type: 'radio', name, value: lang, checked: st.view === lang ? true : null, onchange: () => choose(lang) }),
    `${LANG_LABEL[lang]}${LANG_HINT[lang] || ''}`));
  const gutter = h('div', { class: 'gutter', 'aria-hidden': 'true' });
  const ta = h('textarea', { class: 'stepcode', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', wrap: 'off', id: `code-${n}` });
  const label = h('label', { class: 'sr', for: `code-${n}` });
  const ed = h('div', { class: 'ed' }, gutter, ta);
  const ro = h('pre', { class: 'ro', tabindex: '0' }, h('code'));
  const info = h('p', { class: 'fine note', id: `note-${n}` });
  const out = h('output', { class: 'out stepout', 'aria-live': 'polite', for: `code-${n}` });
  const runB = h('button', { type: 'button', class: 'primary', text: 'Run with my code', onclick: () => runWithCode(type) });
  const resetB = h('button', { type: 'button', text: 'Reset to recipe code', onclick: () => { setStep(type, st.view, null); fill(); } });
  ta.setAttribute('aria-describedby', `note-${n}`);
  const card = h('article', { class: 'code step', 'data-type': type, 'data-step': s.id },
    h('h3', { text: `${s.id}: ${type}` }),
    h('fieldset', { class: 'langs' }, h('legend', { text: 'Language' }), ...radios),
    info, label, ed, ro, h('div', { class: 'buttons' }, runB, resetB), out);
  const lines = () => {
    const count = ta.value.split('\n').length;
    const bad = Number(card.dataset.errLine || 0);
    gutter.replaceChildren(...Array.from({ length: count }, (_, i) => h('span', { class: i + 1 === bad ? 'err' : null, text: String(i + 1) })));
    ta.rows = Math.min(30, Math.max(8, count + 1));
    gutter.scrollTop = ta.scrollTop;
  };
  card.redrawLines = lines;
  function fill() {
    const v = st.view;
    const editable = EDITABLE.includes(v);
    ed.hidden = !editable;
    label.hidden = !editable;
    ro.hidden = editable;
    resetB.hidden = !editable;
    info.textContent = note(type, v);
    label.textContent = `${LANG_LABEL[v]} code of the step ${s.id}`;
    ro.setAttribute('aria-label', `${LANG_LABEL[v]} code of the step ${s.id}`);
    if (editable) { ta.value = codeOf(type, v); lines(); } else ro.firstChild.textContent = stepDefault(type, v) || '(this step is not in that file)';
  }
  function choose(lang) {
    const p = setStep(type, lang);
    fill();
    if (p) {
      out.className = 'out stepout';
      out.textContent = `loading ${lang === 'python' ? 'Python (Pyodide 314.0.8)' : 'Go (yaegi)'} in its Web Worker…`;
      p.then((m) => { if (stepState(type).view === lang) out.textContent = `${LANG_LABEL[lang]} is ready (${m.version}, ${(m.ms / 1000).toFixed(1)} s): Run with my code`; },
        (e) => { out.className = 'out stepout bad'; out.textContent = `${LANG_LABEL[lang]} could not load: ${e.message}`; });
    }
  }
  ta.addEventListener('input', () => { st.edits[st.view] = ta.value; apply(type); lines(); clearTimeout(card.saveTimer); card.saveTimer = setTimeout(saveSteps, 300); });
  ta.addEventListener('scroll', () => { gutter.scrollTop = ta.scrollTop; });
  fill();
  return card;
}

/** Each card's last call in Python or Go: the result, or the failure with its line, and what the code printed. */
function drawStepOutcomes() {
  const langs = ui.platform?._langs;
  if (!langs) return;
  for (const card of document.querySelectorAll('#code .step')) {
    const last = langs.last.get(card.dataset.type);
    if (!last) continue;
    const out = card.querySelector('.stepout');
    const line = last.line && !String(last.error).includes(`line ${last.line}`) ? ` (line ${last.line})` : '';
    out.className = `out stepout ${last.ok ? 'ok' : 'bad'}`;
    out.textContent = last.ok
      ? `last call (${LANG_LABEL[last.lang]}, ${last.activity}): completed${last.output ? `\nprinted:\n${last.output.slice(0, 2000)}` : ''}`
      : `last call (${LANG_LABEL[last.lang]}, ${last.activity}): ${last.kind}${line}: ${last.error}${last.output ? `\nprinted:\n${last.output.slice(0, 2000)}` : ''}`;
    card.dataset.errLine = last.ok ? '' : String(last.line || '');
    card.redrawLines?.();
  }
}

function renderCode() {
  const box = $('code');
  if (!current()) { box.replaceChildren(); return; }
  const steps = stepTypes();
  if (!steps.length) { box.replaceChildren(h('p', { class: 'fine', text: 'Every step of this workflow is a built-in the server runs (builtin.echo, builtin.sleep, builtin.child).' })); return; }
  box.replaceChildren(...steps.map((s, i) => stepCard(s, i)));
  drawStepOutcomes();
}

// ------------------------------------------------------------------------------------------------ the editor

let checkTimer = null;
function recheck() {
  const out = $('check');
  const r = wf.check(files());
  out.className = `check ${r.ok ? 'ok' : 'bad'}`;
  out.textContent = r.ok ? r.lines.join('\n') : r.error;
  if (r.ok) ui.platform.reload(files());
  $('start').disabled = !r.ok;
  return r;
}

// ------------------------------------------------------------------------------------------------ actions

async function startRun(inputs, variant = null) {
  const id = variant?.workflow || ui.recipe.workflow;
  const key = $('start-key').value.trim();
  const r = await ui.platform.engine.start(id, inputs, key ? { startKey: key } : {});
  const out = $('start-out');
  if (r.error) {
    out.className = 'out bad';
    out.textContent = `refused (${r.status}): ${r.error}`;
    return r;
  }
  out.className = 'out ok';
  out.textContent = r.existing ? `that start key names run ${r.id}: not started again` : `started ${id} ${r.id}`;
  ui.run = r.id;
  ui.runs = await listRuns();
  redraw();
  return r;
}
function startVariant(i) { const v = ui.recipe.variants[i]; return startRun(v.inputs, v); }
async function approve(run = ui.run) { return ui.platform.engine.signal(run, 'approve', { by: 'ada' }, `approve-${Date.now()}`); }
async function cancel(run = ui.run) { return run && ui.platform.engine.cancel(run, 'superflowctl'); }
async function retry(run = ui.run) {
  const r = await ui.platform.engine.retryRun(run, 'superflowctl');
  $('start-out').textContent = r.error ? `retry refused: ${r.error}` : `retrying ${run}`;
  return r;
}
/** The worker "process" dies: what it holds now is lost; with nothing held, it dies right after its next claim. */
function crash(id) {
  const w = ui.platform.workers.get(id);
  if (w.held.size) w.crash(); else w.crashNext = true;
  $('start-out').textContent = w.running && w.crashNext
    ? `${id} will crash right after its next claim; it is started again 2 s later`
    : `${id} crashed while it held a task; it is started again 2 s later. The task is lost when its lease (9 s) expires.`;
  const back = setInterval(() => { if (!w.running) { clearInterval(back); setTimeout(() => { ui.platform.restartWorker(id); redraw(); }, 2000); } }, 100);
  redraw();
}
function startWorker(id) { if (!ui.platform.workers.get(id).running) ui.platform.restartWorker(id); redraw(); }

function wireStatic() {
  $('start-form').addEventListener('submit', (e) => { e.preventDefault(); startRun(inputsOf()); });
  $('editor').addEventListener('input', () => {
    ui.files[ui.recipe.file] = $('editor').value;
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => { recheck(); renderInputs(); renderCode(); }, 200);
  });
  $('revert').addEventListener('click', () => { ui.files[ui.recipe.file] = ui.original[ui.recipe.file]; $('editor').value = ui.files[ui.recipe.file]; recheck(); renderInputs(); });
  $('run-select').addEventListener('change', (e) => { ui.run = e.target.value; redraw(); });
  const tabs = [...document.querySelectorAll('[role=tab]')];
  const show = (t) => {
    for (const x of tabs) {
      const on = x === t;
      x.setAttribute('aria-selected', String(on));
      x.tabIndex = on ? 0 : -1;
      $(x.getAttribute('aria-controls')).hidden = !on;
    }
    t.focus();
    redraw();
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => show(t));
    t.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') show(tabs[(i + 1) % tabs.length]);
      if (e.key === 'ArrowLeft') show(tabs[(i + tabs.length - 1) % tabs.length]);
    });
  });
  for (const r of document.querySelectorAll('input[name=persist]')) {
    r.addEventListener('change', () => { pref.set('superflowd-playground/persist', r.value); noteFor(r.value); location.reload(); });
  }
  $('save').addEventListener('click', () => saveSoon(0, true));
  $('reset').addEventListener('click', reset);
}

function noteFor(mode) {
  $('persist-note').textContent = mode === 'session'
    ? "The snapshot lives in this tab's sessionStorage: a reload keeps it; another tab, or this tab once closed, starts empty."
    : "PGlite keeps its data directory in this browser's IndexedDB: it outlives the tab, on this device only. Writes are flushed after they answer (relaxedDurability), so a crash can lose the last ones.";
}

let saveTimer = null;
function saveSoon(ms, say = false) {
  if (pref.get('superflowd-playground/persist', 'session') !== 'session') { if (say) $('start-out').textContent = 'IndexedDB keeps every change already.'; return; }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const r = await snapshot.save(ui.platform.db);
      ui.snapshot = r;
      if (say) $('start-out').textContent = `saved: ${r.chars.toLocaleString()} characters (${(r.share * 100).toFixed(1)}% of sessionStorage)`;
      if (r.share > 0.8) $('start-out').textContent = `the snapshot uses ${(r.share * 100).toFixed(0)}% of this tab's sessionStorage: Reset soon`;
    } catch (e) { $('start-out').textContent = `the snapshot could not be saved: ${e.message}`; }
  }, ms);
}

async function reset() {
  snapshot.clear();
  await ui.platform.close().catch(() => {});
  if (pref.get('superflowd-playground/persist', 'session') === 'idb') await snapshot.deleteIndexedDb();
  location.reload();
}

// ------------------------------------------------------------------------------------------------ the view

async function listRuns() {
  return (await ui.platform.db.rows(`SELECT stream_id AS id, workflow_id AS workflow, status, created_at FROM wf.streams
    WHERE family = 'execution' ORDER BY created_at DESC LIMIT 50`)).map((r) => ({ ...r }));
}

let drawing = false;
let again = false;
async function redraw() {
  if (!ui.platform) return;
  if (drawing) { again = true; return; }
  drawing = true;
  try {
    ui.runs = await listRuns();
    const sel = $('run-select');
    sel.replaceChildren(...ui.runs.map((r) => h('option', { value: r.id, selected: r.id === ui.run ? true : null, text: `${r.workflow} ${r.id.slice(0, 8)} (${r.status})` })));
    if (!ui.run) { $('run-status').textContent = 'no run yet'; drawStats(); return; }
    const recs = await ui.platform.engine.records(ui.run);
    const st = await ui.platform.engine.state(ui.run);
    const status = st.terminal ? st.status : 'RUNNING';
    $('run-status').textContent = `${st.workflowId || ''} ${status}`;
    $('run-status').className = `pill ${status.toLowerCase()}`;
    drawDag(st);
    drawEvents(recs);
    if (!$('panel-queue').hidden) await drawQueue();
    if (!$('panel-children').hidden) await drawChildren();
    if (!$('panel-workers').hidden) await drawWorkers();
    drawStats();
  } finally {
    drawing = false;
    if (again) { again = false; setTimeout(redraw, 50); }
  }
}

const clock = (d) => { const x = new Date(d); return `${x.toTimeString().slice(0, 8)}.${String(x.getMilliseconds()).padStart(3, '0')}`; };

function drawEvents(recs) {
  const tb = $('events').tBodies[0];
  tb.replaceChildren(...recs.map((r) => h('tr', { class: r.type },
    h('td', { class: 'n', text: String(r.offset) }), h('td', { text: clock(r.at) }), h('td', { text: r.type }), h('td', { text: what(r.payload) }))));
}

function drawDag(st) {
  const w = ui.platform.engine.workflow(st.workflowId);
  const box = $('dag');
  if (!w) { box.replaceChildren(); return; }
  const colW = 190, rowH = 64, boxW = 160, boxH = 46;
  const pos = new Map();
  w.levels.forEach((lv, x) => lv.forEach((id, y) => pos.set(id, { x: 12 + x * colW, y: 10 + y * rowH })));
  const width = 24 + w.levels.length * colW - (colW - boxW);
  const height = 20 + Math.max(...w.levels.map((l) => l.length)) * rowH - (rowH - boxH);
  const s = svg('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': `The steps of ${w.id} and their states` });
  for (const step of w.steps) {
    const b = pos.get(step.id);
    for (const d of step.deps) {
      const a = pos.get(d);
      s.append(svg('path', { d: `M${a.x + boxW} ${a.y + boxH / 2} C${a.x + boxW + 20} ${a.y + boxH / 2}, ${b.x - 20} ${b.y + boxH / 2}, ${b.x} ${b.y + boxH / 2}`, class: 'edge' }));
    }
  }
  for (const step of w.steps) {
    const p = pos.get(step.id);
    const r = st.record(step.id);
    const state = !r ? 'waiting' : r.status === 'REQUESTED' ? 'running' : r.status === 'FAILED_RETRYING' ? 'retrying' : r.status.toLowerCase();
    const g = svg('g', { class: `node ${state}` });
    const title = svg('title');
    title.textContent = `${step.id} (${step.type}): ${state}${r?.attempt ? `, attempt ${r.attempt}` : ''}${r?.lastError ? `: ${r.lastError}` : ''}`;
    g.append(title, svg('rect', { x: p.x, y: p.y, width: boxW, height: boxH, rx: 9 }));
    const t1 = svg('text', { x: p.x + 10, y: p.y + 19, class: 'id' }); t1.textContent = step.id;
    const t2 = svg('text', { x: p.x + 10, y: p.y + 36, class: 'st' }); t2.textContent = `${state}${r?.attempt > 1 ? ` · attempt ${r.attempt}` : ''}`;
    g.append(t1, t2);
    s.append(g);
  }
  box.replaceChildren(s);
}

async function family(run) {
  const kids = await ui.platform.db.rows('SELECT child_id FROM wf.lineage WHERE root_id = $1 OR parent_id = $1', [run]);
  return [run, ...kids.map((k) => k.child_id)];
}

async function drawQueue() {
  const rows = await ui.platform.db.rows(`SELECT task_id, execution_id, activity_id, attempt, item, state, eligible_pools, excluded_workers,
    lease_owner, finished_by, outcome_kind FROM wf.tasks WHERE execution_id = ANY($1::text[]) ORDER BY created_at`, [await family(ui.run)]);
  $('queue').tBodies[0].replaceChildren(...rows.map((t) => h('tr', {},
    h('td', { class: 'mono', text: t.task_id.slice(0, 8) }), h('td', { text: `${t.activity_id}${t.execution_id !== ui.run ? ` (child ${t.execution_id.slice(0, 8)})` : ''}${t.item ? ` #${t.item}` : ''}` }),
    h('td', { text: String(t.attempt) }), h('td', { text: t.state }), h('td', { text: (t.eligible_pools || []).join(', ') + (t.excluded_workers?.length ? ` (not on ${t.excluded_workers.join(', ')})` : '') }),
    h('td', { text: t.lease_owner || t.finished_by || '' }), h('td', { text: t.outcome_kind || '' }))));
}

async function drawChildren() {
  const rows = await ui.platform.db.rows('SELECT * FROM wf.run_children($1)', [ui.run]);
  $('children').tBodies[0].replaceChildren(...rows.map((c) => h('tr', {},
    h('td', {}, h('button', { type: 'button', class: 'link mono', text: c.child_id.slice(0, 8), onclick: () => { ui.run = c.child_id; redraw(); } })),
    h('td', { text: c.workflow_id }), h('td', { text: c.item }), h('td', { text: String(c.round) }), h('td', { text: c.status }))));
}

async function drawWorkers() {
  const reg = await ui.platform.db.rows('SELECT worker_id, pool, namespaces, max_memory_mb, last_seen FROM wf.registry_snapshot()');
  $('workers').tBodies[0].replaceChildren(...WORKERS.map((w) => {
    const live = ui.platform.workers.get(w.id);
    const r = reg.find((x) => x.worker_id === w.id);
    const state = live.running ? (live.crashNext ? 'polling (will crash after its next claim)' : `polling, ${live.held.size} held`) : 'stopped';
    return h('tr', {}, h('td', { class: 'mono', text: w.id }), h('td', { text: w.pool }), h('td', { text: (r?.namespaces || w.namespaces).join(', ') }),
      h('td', { text: `${Number(r?.max_memory_mb || w.memoryMb)} MB` }), h('td', { text: state }), h('td', { text: String(live.claims) }),
      h('td', {}, live.running
        ? h('button', { type: 'button', class: 'danger small', text: 'Crash', onclick: () => crash(w.id) })
        : h('button', { type: 'button', class: 'small', text: 'Start', onclick: () => { ui.platform.restartWorker(w.id); redraw(); } })));
  }));
}

function drawStats() {
  const s = [];
  if (ui.cold) s.push(['cold start', `${(ui.cold.total_ms / 1000).toFixed(2)} s (wasm ${ui.cold.wasm_ms.toFixed(0)} ms, PGlite ${ui.cold.pglite_ms.toFixed(0)} ms, migrations ${ui.cold.migrate_ms.toFixed(0)} ms)`]);
  s.push(['statements', `${ui.platform.db.statements.toLocaleString()} (${(ui.platform.db.busyMs / 1000).toFixed(1)} s in the database)`]);
  if (ui.snapshot) s.push(['tab snapshot', `${ui.snapshot.chars.toLocaleString()} characters`]);
  if (performance.memory) s.push(['JS heap', `${(performance.memory.usedJSHeapSize / 1048576).toFixed(0)} MB`]);
  s.push(['CSP violations', String(ui.csp.length)]);
  $('stats').replaceChildren(...s.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
}

// ------------------------------------------------------------------------------------------------ for the tests

let resolveReady;
window.__playground = {
  ready: new Promise((r) => { resolveReady = r; }),
  resolve: () => resolveReady(),
  ui,
  pick, startRun, startVariant, approve, cancel, retry, crash, startWorker, what, saveSoon, reset,
  setStep, stepDefault, stepTypes, runWithCode,
  langs: () => ui.platform.langs,
  state: (run = ui.run) => ui.platform.engine.state(run),
  records: (run = ui.run) => ui.platform.engine.records(run),
  save: () => snapshot.save(ui.platform.db),
  flush: () => ui.platform.db.sync(),
};

boot().catch((e) => {
  $('boot').textContent = `The playground could not start: ${e.message}`;
  $('boot').className = 'status bad';
  console.error(e);
  window.__playground.error = String(e && e.stack || e);
  resolveReady();
});
