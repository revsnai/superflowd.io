// The playground page, laid out as an online code editor: a top bar (the recipe, Run, Stop, Reset, the steps'
// language, the docs), an explorer of the recipe's files (its workflow files, the settings, each worker step in five
// languages), tabs of open files in an editor (js/editor.js), a bottom panel (the run's events, output, problems,
// queue), a run panel (the steps' graph, actions, inputs, child runs) and a status bar. Everything shown about a run
// is read from the database (wf.read_events, wf.tasks, wf.run_children, wf.registry_snapshot). No markup is built
// from data: every text goes in through textContent.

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
import { STATELESS } from './embed.js';
import { Editor } from './editor.js';
import { langOf, LANG_NAME } from './highlight.js';
import { applySizes, splitter, store, tablist } from './layout.js';

const $ = (id) => document.getElementById(id);
const t0 = performance.now();
// ?embed: framed in another page: the stateless recipes only, in memory, nothing kept
const EMBED = new URLSearchParams(location.search).has('embed');
const isStateless = (r) => STATELESS.includes(r.workflow);
const SHOWN = EMBED ? RECIPES.filter(isStateless) : RECIPES;
if (EMBED) document.documentElement.classList.add('embed');
const ui = {
  recipe: SHOWN[0], run: null, files: {}, original: {}, sources: {}, steps: {}, csp: [], runs: [],
  tabs: [], active: null, editors: new Map(), problems: [], runProblems: [], log: [], warmed: new Set(), expanded: {},
};
document.addEventListener('securitypolicyviolation', (e) => { ui.csp.push(`${e.violatedDirective} ${e.blockedURI}`); drawStatus(); });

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
const ICONS = {
  lock: 'M5 7V5a3 3 0 0 1 6 0v2h.5A1.5 1.5 0 0 1 13 8.5v5a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 13.5v-5A1.5 1.5 0 0 1 4.5 7zm1.5 0h3V5a1.5 1.5 0 0 0-3 0z',
  play: 'M4 2.5v11l9-5.5z',
};
const icon = (name, cls = 'ico') => { const s = svg('svg', { viewBox: '0 0 16 16', class: cls, 'aria-hidden': 'true', focusable: 'false' }); s.append(svg('path', { d: ICONS[name] })); return s; };

const pref = { get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage refused */ } } };
const persistence = () => (EMBED ? 'memory' : pref.get('superflowd-playground/persist', 'session'));

// ------------------------------------------------------------------------------------------------ boot

async function boot() {
  layoutBoot();
  const mode = persistence();
  const [bundle, texts, sources] = await Promise.all([
    loadBundle(new URL('../migrations/migrations.json', import.meta.url)),
    Promise.all(FILES.map(async (f) => [f, await (await fetch(new URL(`../recipes/${f}`, import.meta.url))).text()])),
    Promise.all(Object.entries(SOURCES).flatMap(([which, byLang]) => Object.entries(byLang).map(async ([lang, f]) =>
      [which, lang, await (await fetch(new URL(`../recipes/${f}`, import.meta.url))).text()]))),
  ]);
  for (const [which, lang, text] of sources) (ui.sources[which] ??= {})[lang] = text;
  for (const [f, t] of texts) { ui.files[f] = t; ui.original[f] = t; }
  say(`Applying superflowd v1's schema (${bundle.v1_commit.slice(0, 7)}), reduced to what the playground uses…`);
  const p = await Platform.open({
    PGlite, migrations: bundle.list, files: files(), log: (m) => console.log(m),
    dataDir: mode === 'idb' ? `idb://${snapshot.IDB_NAME}` : undefined,
  });
  ui.platform = p;
  loadSteps();
  loadFiles();
  let restored = null;
  const kept = mode === 'session' ? snapshot.stored() : null;
  if (kept) {
    try {
      restored = await snapshot.restore(p.db, kept);
      ui.restored = await p.db.one(`SELECT count(*)::int AS events, md5(string_agg(stream_id || ':' || "offset" || ':' || payload::text, ',' ORDER BY stream_id, "offset")) AS md5 FROM wf.events`);
    } catch (e) { say(`The tab's snapshot could not be restored (${e.message}): starting empty.`); }
  }
  await p.start();
  const resumed = await p.engine.resumeAll();
  ui.cold = { ...p.timings, total_ms: performance.now() - t0 };
  ui.version = (await p.db.one('SHOW server_version')).server_version;
  say(`Ready in ${(ui.cold.total_ms / 1000).toFixed(2)} s: PostgreSQL ${ui.version} (PGlite 0.6.0), ` +
    `superflowd's schema (reduced to what the playground uses), superflowd's workflow parser (WebAssembly).` +
    (restored ? ` Restored this tab's snapshot of ${restored.at}; ${resumed} open run(s) resumed.` : '') +
    (mode === 'idb' && resumed ? ` ${resumed} open run(s) resumed from IndexedDB.` : ''));
  document.body.classList.add('ready');
  bus.on((key) => { if (key.startsWith('events') || key === 'runs' || key.startsWith('task') || key === 'worker' || key === 'queue') redraw(); });
  bus.on((key) => { if (key === 'langs') { drawProblems(); drawOutput(); } });
  setInterval(redraw, 1000);
  ui.runs = await listRuns();
  if (ui.runs.length) ui.run = ui.runs[0].id;
  const keptRecipe = store.get().recipe;
  pick(SHOWN.some((r) => r.id === keptRecipe) ? keptRecipe : ui.recipe.id);
  wireStatic();
  if (mode === 'idb') {          // relaxedDurability: written out at each run's end and when the tab is hidden
    bus.on((key) => { if (key.startsWith('ended:')) p.db.sync().catch(() => {}); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') p.db.sync().catch(() => {}); });
  }
  if (!EMBED) {
    addEventListener('pagehide', () => { if (persistence() === 'session') saveSoon(0); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveSoon(0); });
    bus.on((key) => { if (key.startsWith('ended:')) saveSoon(500); });
  }
  window.__playground.resolve();
}

function say(s) { $('boot').textContent = s; $('boot').title = s; const m = $('loader-msg'); if (m) m.textContent = s; log(s); }

const files = () => FILES.map((f) => ({ file: f, text: ui.files[f] }));

// ------------------------------------------------------------------------------------------------ the recipe

function pick(id) {
  const changed = ui.recipe?.id !== id || !ui.picked;
  ui.picked = true;
  ui.recipe = RECIPES.find((r) => r.id === id);
  if (changed) for (const [path, e] of ui.editors) if (path !== 'about') { e.el.remove(); ui.editors.delete(path); }
  if (!EMBED) store.set({ recipe: id });
  $('recipe-select').value = id;
  $('recipe-summary').textContent = ui.recipe.summary;
  const page = ui.recipe.page === 'quickstart' ? 'index' : `examples/${ui.recipe.page}`;
  $('docs-link').href = `../docs/${page}.html`;
  $('docs-link').title = ui.recipe.page === 'quickstart' ? 'The user guide (docs/index)' : `The recipe's page: docs/examples/${ui.recipe.page}.md`;
  recheck();
  renderInputs();
  renderVariants();
  renderActions();
  const kept = (store.get().tabs || {})[id];
  const known = new Set(treeFiles().map((f) => f.path));
  ui.tabs = (kept?.open || []).filter((p) => known.has(p));
  if (!ui.tabs.length) ui.tabs = [`workflows/${ui.recipe.file}`];
  for (const [path, e] of ui.editors) if (!ui.tabs.includes(path)) { e.el.remove(); ui.editors.delete(path); }
  renderTree();
  openFile(ui.tabs.includes(kept?.active) ? kept.active : ui.tabs[0], { focus: false });
  drawLangDefault();
  redraw();
}

function current() { return ui.platform.engine.workflow(ui.recipe.workflow); }

function renderInputs() {
  const w = current();
  const box = $('inputs');
  if (!w) { box.replaceChildren(h('p', { class: 'fine', text: 'The workflow does not check: fix it (Problems) to start it.' })); return; }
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
  const v = ui.recipe.variants || [];
  $('variants-box').hidden = !v.length;
  $('variants').replaceChildren(...v.map((x, i) => h('button', { type: 'button', class: 'ghost variant', onclick: () => startVariant(i) },
    icon('play', 'ico ico-sm'), x.label)));
}

function renderActions() {
  const a = ui.recipe.actions || [];
  const b = (text, fn, cls = '', title = null, live = false) => h('button', { type: 'button', class: cls, text, title, onclick: fn, 'data-live': live });
  const kids = [];
  if (a.includes('approve')) {
    kids.push(b('Approve', () => approve(), 'primary', 'Send the signal approve (as superflowctl signal does)', true));
    kids.push(b('Reject', () => cancel(ui.run, 'rejected'), 'danger', 'The recipe has no reject signal: rejecting cancels the run', true));
  }
  if (!a.includes('approve')) kids.push(b('Cancel the run', () => cancel(), 'danger', null, true));
  if (a.includes('retry')) kids.push(b('Retry in place', () => retry()));
  if (a.includes('crash')) kids.push(b('Crash the worker recipes-1', () => crash('recipes-1')));
  if (a.includes('big')) kids.push(b('Start the worker recipes-big (8 GB)', () => startWorker('recipes-big')));
  $('actions').replaceChildren(...kids);
}

// ------------------------------------------------------------------------------------------------ the steps' code
// Each worker step of the recipe, in five languages: Python and Go (editable, run in the browser by Pyodide or yaegi,
// each in a Web Worker of its own: js/langs.js), the built-in JavaScript (js/steps.js), and the recipes' Java and Rust
// (read only: they run on a real superflowd worker). The default code is the recipes' own (js/sources.js cuts it from
// the vendored worker sources). ui.steps: type -> {lang (it runs in), view (last shown), edits: {python, go}}, kept
// in this tab's sessionStorage (in memory only when embedded).

const LANG_LABEL = { python: 'Python', go: 'Go', javascript: 'JavaScript', java: 'Java', rust: 'Rust' };
const RUNS_HERE = ['python', 'go', 'javascript'];
const EDITABLE = ['python', 'go'];
const STEP_LANGS = ['python', 'go', 'javascript', 'java', 'rust'];
const STEPS_KEY = 'superflowd-playground/steps';
const FILES_KEY = 'superflowd-playground/files';
const whichOf = (type) => (type.startsWith('com.example.hello.') ? 'hello' : 'recipes');
const stepOf = (type) => type.split('.').pop();
const snake = (s) => s.replace(/-/g, '_');
const pascal = (s) => s.replace(/(^|-)([a-z])/g, (_, __, c) => c.toUpperCase());
const stepFile = (type, lang) => {
  const s = stepOf(type);
  return { python: `${snake(s)}.py`, go: `${snake(s)}.go`, javascript: `${s}.js`, java: `${pascal(s)}.java`, rust: `${snake(s)}.rs` }[lang];
};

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

/** The workflow files' edits, kept in this tab: applied once the parser has checked them (recheck). */
function loadFiles() {
  if (EMBED) return;
  let kept = {};
  try { kept = JSON.parse(sessionStorage.getItem(FILES_KEY) || '{}') || {}; } catch { kept = {}; }
  for (const [f, t] of Object.entries(kept)) if (FILES.includes(f) && typeof t === 'string') ui.files[f] = t.slice(0, 200000);
}

let filesTimer = null;
function saveFiles() {
  if (EMBED) return;
  clearTimeout(filesTimer);
  filesTimer = setTimeout(() => {
    const edits = Object.fromEntries(FILES.filter((f) => ui.files[f] !== ui.original[f]).map((f) => [f, ui.files[f]]));
    try { sessionStorage.setItem(FILES_KEY, JSON.stringify(edits)); } catch { /* storage refused: kept in memory */ }
  }, 300);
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

/** Runs a step in a language (Python, Go or JavaScript); code replaces its edit (null: the recipe's). Answers the load. */
function setStep(type, lang, code) {
  const st = stepState(type);
  const was = st.lang;
  if (RUNS_HERE.includes(lang)) st.lang = lang;
  st.view = lang;
  if (code !== undefined && code !== null && EDITABLE.includes(lang)) st.edits[lang] = code;
  if (code === null) delete st.edits[lang];
  apply(type);
  saveSteps();
  if (ui.recipe && ui.platform) { syncEditors(); if (was !== st.lang) { renderTree(); drawCrumbs(); } drawLangDefault(); }
  return EDITABLE.includes(lang) ? warm(lang) : null;
}

function warm(lang) {
  const p = ui.platform.langs.warm(lang);
  if (!ui.warmed.has(lang)) {
    ui.warmed.add(lang);
    log(`Loading ${lang === 'python' ? 'Python (Pyodide 314.0.8, about 13 MB, once)' : 'Go (yaegi)'} in its own Web Worker…`);
    p.then((m) => log(`${LANG_LABEL[lang]} is ready: ${m.version}, loaded in ${(m.ms / 1000).toFixed(1)} s.`, 'ok'),
      (e) => log(`${LANG_LABEL[lang]} could not load: ${e.message}`, 'bad'));
  }
  return p;
}

/** The current recipe's worker steps (its child workflow's too): [{id, type}]. */
function stepTypes() {
  const w = current();
  if (!w) return [];
  const steps = w.steps.filter((s) => s.queued);
  if (w.steps.find((s) => s.type === 'builtin.child')) steps.push(...ui.platform.engine.workflow('recipe-photo').steps.filter((s) => s.queued));
  const seen = new Set();
  return steps.filter((s) => !seen.has(s.type) && seen.add(s.type)).map((s) => ({ id: s.id, type: s.type }));
}

/** "Run with my code": the step's code as it is now, then a run of the recipe with the form's inputs. */
async function runWithCode(type) {
  apply(type);
  return startRun(inputsOf());
}

function note(type, lang) {
  const st = stepState(type);
  const where = ORIGIN[whichOf(type)][lang];
  const runs = st.lang === lang ? 'Runs (this file).' : `Runs in ${LANG_LABEL[st.lang]} now; edit this file or press Run here to run it.`;
  if (lang === 'python') return `${runs} CPython 3.14 in Pyodide 314.0.8 (loaded once a step runs in Python), in a Web Worker with no network, storage or page access; platform_sdk and pydantic are small stand-ins. Limits: ${BUSY_MS / 1000} s busy, ${WALL_MS / 1000} s in all, 512 MiB. From ${where}.`;
  if (lang === 'go') return `${runs} yaegi, the Go interpreter (Go 1.27.5, WebAssembly), in a Web Worker with no network, storage or page access. It can import fmt, strings, strconv, math, time, sort, errors, bytes, context, sync, unicode and example.com/platform/sdk/sdk (a stand-in). Limits: ${BUSY_MS / 1000} s busy, ${WALL_MS / 1000} s in all, 512 MiB. From ${where}.`;
  if (lang === 'javascript') return `${st.lang === 'javascript' ? 'Runs (this file).' : `Runs in ${LANG_LABEL[st.lang]} now; press Run here to run the built-in step.`} The built-in step (js/steps.js), on the page's own thread: read only. Edit its Python or Go file to change the step.`;
  return `Reference, read only: runs on a real superflowd worker, not in the browser. From ${where}. In the browser this step runs in ${LANG_LABEL[st.lang]}.`;
}

// ------------------------------------------------------------------------------------------------ files and the explorer

/** The recipe as files: [{path, name, folder, lang, kind, readOnly, type?, stepLang?}]. */
function treeFiles() {
  const out = [{ path: 'about', name: 'ABOUT.md', folder: '', lang: 'text', kind: 'about', readOnly: true }];
  const wfs = [ui.recipe.file, ...(ui.recipe.variants || []).map((v) => v.file).filter(Boolean)];
  if (current()?.steps.some((s) => s.type === 'builtin.child')) wfs.push('recipe-photo.json');
  for (const f of [...new Set(wfs)]) out.push({ path: `workflows/${f}`, name: f, folder: 'workflows', lang: 'json', kind: 'workflow', file: f, readOnly: false });
  out.push({ path: 'superflowd.yaml', name: 'superflowd.yaml', folder: '', lang: 'yaml', kind: 'settings', readOnly: true });
  for (const s of stepTypes()) {
    for (const lang of STEP_LANGS) {
      if (stepDefault(s.type, lang) === null) continue;
      out.push({ path: `steps/${stepFile(s.type, lang)}`, name: stepFile(s.type, lang), folder: 'steps', lang, kind: 'step', type: s.type,
        stepId: s.id, stepLang: lang, readOnly: !EDITABLE.includes(lang) });
    }
  }
  return out;
}

const fileOf = (path) => treeFiles().find((f) => f.path === path) || null;

function textOf(f) {
  if (f.kind === 'workflow') return ui.files[f.file];
  if (f.kind === 'step') return codeOf(f.type, f.stepLang) || '';
  if (f.kind === 'settings') return settingsText();
  return '';
}

function dirty(f) {
  if (f.kind === 'workflow') return ui.files[f.file] !== ui.original[f.file];
  if (f.kind === 'step') { const e = stepState(f.type).edits[f.stepLang]; return e !== undefined && e !== stepDefault(f.type, f.stepLang); }
  return false;
}

function settingsText() {
  const lines = ['# The settings the in-page server runs with (read only): superflowd.yaml\'s steps, and the',
    '# in-page workers in the registry (wf.register_worker), as examples/recipes/superflowd.yaml has them.', 'steps:', '  namespaces:'];
  for (const n of wf.SETTINGS.namespaces) lines.push(`    - name: ${n.name}`, `      namespace: ${n.namespace}`);
  lines.push('workers:');
  for (const w of WORKERS) lines.push(`  - id: ${w.id}`, `    pool: ${w.pool}`, `    namespaces: [${w.namespaces.join(', ')}]`, `    memoryMb: ${w.memoryMb}`,
    `    slots: ${w.slots}`, `    startsWithThePage: ${w.starts}`);
  lines.push('database:', `  engine: PGlite 0.6.0 (PostgreSQL ${ui.version || '19'} in WebAssembly)`, `  kept: ${{ session: 'sessionStorage (this tab)', idb: 'IndexedDB (this browser)', memory: 'in memory' }[persistence()]}`,
    'queue:', '  leaseSeconds: 9', 'limits:', `  stepBusySeconds: ${BUSY_MS / 1000}   # a Python or Go step that does not yield`, `  stepWallSeconds: ${WALL_MS / 1000}`, '  stepMemoryMiB: 512');
  return `${lines.join('\n')}\n`;
}

const BADGE = { json: '{}', yaml: '⚙', python: 'py', go: 'go', javascript: 'js', java: 'jv', rust: 'rs', text: 'i' };

function renderTree() {
  const tree = $('tree');
  const all = treeFiles();
  const focused = document.activeElement?.closest?.('#tree [role=treeitem]')?.dataset.key;
  const item = (f, level) => {
    const st = f.kind === 'step' ? stepState(f.type) : null;
    const runs = st && st.lang === f.stepLang;
    const d = dirty(f);
    const label = `${f.name}${f.readOnly ? ', read only' : ''}${d ? ', modified' : ''}${runs ? ', runs in the browser' : ''}`;
    return h('li', { role: 'treeitem', 'aria-level': String(level), 'aria-selected': String(ui.active === f.path), 'data-key': f.path, 'data-path': f.path,
      tabindex: '-1', 'aria-label': label, class: `ti file${ui.active === f.path ? ' sel' : ''}` },
    h('div', { class: 'row' }, h('span', { class: `fi fi-${f.lang}`, 'aria-hidden': 'true', text: BADGE[f.lang] }),
      h('span', { class: 'nm', text: f.name }),
      runs ? h('span', { class: 'runs', title: 'This step runs in this language', 'aria-hidden': 'true' }, icon('play', 'ico ico-sm')) : null,
      f.readOnly && f.kind !== 'about' ? h('span', { class: 'lock', title: 'Read only', 'aria-hidden': 'true' }, icon('lock', 'ico ico-sm')) : null,
      d ? h('span', { class: 'mdot', title: 'Modified', 'aria-hidden': 'true' }) : null));
  };
  const folder = (key, name, level, kids, note) => {
    const open = ui.expanded[key] !== false;
    return h('li', { role: 'treeitem', 'aria-level': String(level), 'aria-expanded': String(open), 'data-key': key, tabindex: '-1', class: 'ti folder', 'aria-label': name },
      h('div', { class: 'row' }, h('span', { class: 'tw', 'aria-hidden': 'true' }), h('span', { class: 'nm', text: name }), note ? h('span', { class: 'fnote', text: note }) : null),
      h('ul', { role: 'group', hidden: !open }, kids));
  };
  const root = [];
  root.push(item(all[0], 1));
  root.push(folder('workflows', 'workflows', 1, all.filter((f) => f.folder === 'workflows').map((f) => item(f, 2))));
  root.push(item(all.find((f) => f.kind === 'settings'), 1));
  const steps = all.filter((f) => f.folder === 'steps');
  root.push(folder('steps', 'steps', 1, steps.length ? steps.map((f) => item(f, 2))
    : [h('li', { role: 'none', class: 'ti none', text: 'No worker steps: every step is a built-in the server runs.' })]));
  tree.replaceChildren(...root);
  const items = visibleItems();
  const keep = items.find((x) => x.dataset.key === (focused || ui.active)) || items[0];
  if (keep) keep.tabIndex = 0;
  if (focused && keep) keep.focus({ preventScroll: true });
}

const visibleItems = () => [...$('tree').querySelectorAll('[role=treeitem]')].filter((x) => !x.closest('ul[hidden]'));

function treeKeys(e) {
  const li = e.target.closest('[role=treeitem]');
  if (!li) return;
  const items = visibleItems();
  const i = items.indexOf(li);
  const move = (to) => { if (!to) return; for (const x of items) x.tabIndex = -1; to.tabIndex = 0; to.focus(); };
  const isFolder = li.hasAttribute('aria-expanded');
  const open = li.getAttribute('aria-expanded') === 'true';
  switch (e.key) {
    case 'ArrowDown': move(items[i + 1]); break;
    case 'ArrowUp': move(items[i - 1]); break;
    case 'Home': move(items[0]); break;
    case 'End': move(items[items.length - 1]); break;
    case 'ArrowRight': if (isFolder && !open) toggle(li.dataset.key, true); else if (isFolder) move(items[i + 1]); break;
    case 'ArrowLeft':
      if (isFolder && open) toggle(li.dataset.key, false);
      else move(li.parentElement.closest('[role=treeitem]'));
      break;
    case 'Enter': case ' ':
      if (isFolder) toggle(li.dataset.key, !open); else openFile(li.dataset.path);
      break;
    default: return;
  }
  e.preventDefault();
}

function toggle(key, open) {
  ui.expanded[key] = open;
  store.set({ expanded: ui.expanded });
  renderTree();
  const li = $('tree').querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (li) { for (const x of visibleItems()) x.tabIndex = -1; li.tabIndex = 0; li.focus(); }
}

// ------------------------------------------------------------------------------------------------ tabs and editors

function openFile(path, { focus = true, line = 0 } = {}) {
  const f = fileOf(path);
  if (!f) return null;
  if (!ui.tabs.includes(path)) ui.tabs.push(path);
  ui.active = path;
  if (f.kind === 'step') stepState(f.type).view = f.stepLang;
  let e = ui.editors.get(path);
  if (!e) {
    if (f.kind === 'about') e = aboutView();
    else {
      e = new Editor({
        value: textOf(f), lang: f.lang, readOnly: f.readOnly, label: `${f.name}${f.readOnly ? ' (read only)' : ''}: ${LANG_NAME[f.lang]} editor`,
        onChange: (v) => edited(path, v), onCursor: (pos) => { if (ui.active === path) drawPos(pos); },
      });
    }
    e.el.dataset.path = path;
    e.el.id = `ed-${path.replace(/[^\w-]/g, '_')}`;
    e.el.setAttribute('role', 'tabpanel');
    ui.editors.set(path, e);
    $('editor-host').append(e.el);
  }
  for (const [p, x] of ui.editors) x.el.hidden = p !== path;
  renderTabs();
  renderTree();
  drawCrumbs();
  drawMarkers();
  $('sb-lang').textContent = f.kind === 'about' ? 'About' : LANG_NAME[f.lang];
  if (e.pos) drawPos(e.pos); else drawPos({ line: 1, col: 1 });
  keepTabs();
  if (isPhone() && focus) showPane('editor');
  if (line && e.gotoLine) e.gotoLine(line);
  else if (focus && e.focus) e.focus();
  return e;
}

function closeTab(path) {
  const i = ui.tabs.indexOf(path);
  if (i < 0) return;
  ui.tabs.splice(i, 1);
  const e = ui.editors.get(path);
  if (e) { e.el.remove(); ui.editors.delete(path); }
  if (!ui.tabs.length) ui.tabs = [`workflows/${ui.recipe.file}`];
  if (ui.active === path || !ui.tabs.includes(ui.active)) openFile(ui.tabs[Math.min(i, ui.tabs.length - 1)]);
  else { renderTabs(); keepTabs(); }
}

function keepTabs() {
  if (EMBED) return;
  const tabs = { ...(store.get().tabs || {}), [ui.recipe.id]: { open: ui.tabs, active: ui.active } };
  store.set({ tabs });
}

function renderTabs() {
  const list = $('etabs');
  const hadFocus = list.contains(document.activeElement);
  list.replaceChildren(...ui.tabs.filter((path) => fileOf(path)).map((path) => {
    const f = fileOf(path);
    if (!f) return null;
    const on = path === ui.active;
    const d = dirty(f);
    const tab = h('button', { type: 'button', role: 'tab', class: 'etab-btn', 'aria-selected': String(on), tabindex: on ? '0' : '-1', 'data-path': path,
      'aria-controls': ui.editors.get(path)?.el.id || null, title: `${f.folder ? `${f.folder}/` : ''}${f.name}${f.readOnly ? ' (read only)' : ''}` },
    h('span', { class: `fi fi-${f.lang}`, 'aria-hidden': 'true', text: BADGE[f.lang] }), h('span', { class: 'nm', text: f.name }),
    f.readOnly && f.kind !== 'about' ? h('span', { class: 'lock', 'aria-hidden': 'true' }, icon('lock', 'ico ico-sm')) : null,
    d ? h('span', { class: 'sr', text: ' (modified)' }) : null);
    const close = h('button', { type: 'button', class: `etab-x${d ? ' dirty' : ''}`, tabindex: '-1', 'aria-label': `Close ${f.name}`, title: 'Close (Delete)', onclick: (e) => { e.stopPropagation(); closeTab(path); } },
      h('span', { class: 'x', 'aria-hidden': 'true', text: '×' }), h('span', { class: 'mdot', 'aria-hidden': 'true' }));
    return h('div', { class: `etab${on ? ' on' : ''}`, role: 'presentation' }, tab, close);
  }));
  if (hadFocus) list.querySelector('[aria-selected=true]')?.focus();
  list.querySelector('.etab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function drawCrumbs() {
  const f = fileOf(ui.active);
  const box = $('crumbs');
  if (!f) { box.replaceChildren(); return; }
  const parts = [ui.recipe.workflow, ...(f.folder ? [f.folder] : []), f.name];
  const crumbs = h('span', { class: 'path' }, ...parts.flatMap((p, i) => [i ? h('span', { class: 'sep', 'aria-hidden': 'true', text: '›' }) : null, h('span', { text: p })]));
  const kids = [crumbs];
  if (f.kind === 'step') {
    const st = stepState(f.type);
    const runs = st.lang === f.stepLang;
    kids.push(h('span', { class: `chip ${runs ? 'on' : ''}` }, runs ? icon('play', 'ico ico-sm') : null,
      runs ? `${f.stepId} runs in ${LANG_LABEL[f.stepLang]}` : RUNS_HERE.includes(f.stepLang) ? `${f.stepId} runs in ${LANG_LABEL[st.lang]}` : 'reference'));
    if (!runs && RUNS_HERE.includes(f.stepLang)) kids.push(h('button', { type: 'button', class: 'chip-btn', text: `Use ${LANG_LABEL[f.stepLang]}`, onclick: () => { setStep(f.type, f.stepLang); } }));
    if (dirty(f)) kids.push(h('button', { type: 'button', class: 'chip-btn', text: 'Revert this file', onclick: () => { setStep(f.type, f.stepLang, null); renderTabs(); renderTree(); drawCrumbs(); } }));
    kids.push(h('p', { class: 'crumb-note', text: note(f.type, f.stepLang) }));
  } else if (f.kind === 'workflow') {
    kids.push(h('span', { class: `chip ${ui.check?.ok ? 'ok' : 'bad'}`, text: ui.check?.ok ? 'checks: superflowd check ok' : 'does not check: see Problems' }));
    if (dirty(f)) kids.push(h('button', { type: 'button', class: 'chip-btn', text: 'Revert this file', onclick: () => revertFile(f.file) }));
  } else if (f.kind === 'settings') kids.push(h('span', { class: 'chip', text: 'read only: what the in-page server runs with' }));
  box.replaceChildren(...kids);
}

function drawPos(pos) {
  $('sb-pos').textContent = `Ln ${pos.line}, Col ${pos.col}${pos.selected ? ` (${pos.selected} selected)` : ''}`;
}

/** Puts editors' text back from the state (after Reset, setStep, a revert): an editor being typed in keeps its text. */
function syncEditors() {
  for (const [path, e] of ui.editors) {
    const f = fileOf(path);
    if (!f || f.kind === 'about') continue;
    const t = textOf(f);
    if (e.value !== t) e.value = t;
  }
  renderTabs();
}

let checkTimer = null;
function edited(path, v) {
  const f = fileOf(path);
  if (!f) return;
  if (f.kind === 'workflow') {
    ui.files[f.file] = v;
    saveFiles();
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => { recheck(); renderInputs(); renderTree(); renderTabs(); drawCrumbs(); }, 200);
  } else if (f.kind === 'step') {
    const st = stepState(f.type);
    st.edits[f.stepLang] = v;
    if (st.lang !== f.stepLang) { setStep(f.type, f.stepLang); log(`${f.stepId} now runs in ${LANG_LABEL[f.stepLang]} (${f.name}).`); } else apply(f.type);
    clearTimeout(ui.saveStepsTimer);
    ui.saveStepsTimer = setTimeout(saveSteps, 300);
  }
  const wasDirty = $('etabs').querySelector(`[data-path="${CSS.escape(path)}"]`)?.parentElement.querySelector('.etab-x.dirty');
  if (!!wasDirty !== dirty(f)) { renderTabs(); renderTree(); drawCrumbs(); }
}

function revertFile(file) {
  ui.files[file] = ui.original[file];
  saveFiles();
  syncEditors();
  recheck();
  renderInputs();
  renderTree();
  drawCrumbs();
}

/** Reset: the recipe's workflow files and its steps' code as the recipe has them, every step in JavaScript. */
function resetRecipe() {
  for (const f of treeFiles()) if (f.kind === 'workflow') ui.files[f.file] = ui.original[f.file];
  saveFiles();
  recheck();
  for (const s of stepTypes()) { const st = stepState(s.type); st.edits = {}; st.lang = 'javascript'; apply(s.type); }
  saveSteps();
  syncEditors();
  renderInputs();
  renderTree();
  drawCrumbs();
  drawLangDefault();
  log(`Reset: ${ui.recipe.title}'s files and steps are the recipe's again.`);
}

function drawLangDefault() {
  const langs = new Set(stepTypes().map((s) => stepState(s.type).lang));
  const sel = $('lang-default');
  sel.disabled = !langs.size;
  sel.value = langs.size === 1 ? [...langs][0] : langs.size ? 'mixed' : 'javascript';
}

// ------------------------------------------------------------------------------------------------ problems

/** A line for superflowd check's error in the file's text: its own line when it says one, else where it points. */
function locate(text, error) {
  const lines = text.split('\n');
  const m = error.match(/line:? (\d+)(?:,? column:? (\d+))?/i);
  if (m) return { line: Number(m[1]), col: Number(m[2] || 1) };
  const find = (needle) => { const i = lines.findIndex((l) => l.includes(needle)); return i < 0 ? null : { line: i + 1, col: lines[i].indexOf(needle) + 1 }; };
  const q = error.match(/'([^']+)'/);
  if (q) { const at = find(`"${q[1]}"`); if (at) return at; }
  const dq = error.match(/Unrecognized (?:property|field) "([^"]+)"/i) || error.match(/unknown field `([^`]+)`/i);
  if (dq) { const at = find(`"${dq[1]}"`); if (at) return at; }
  const step = error.match(/workflow [\w-]+: ([\w-]+):/);
  if (step) { const at = find(`"id": "${step[1]}"`); if (at) return at; }
  return { line: 0, col: 1 };
}

function drawProblems() {
  const list = [];
  const c = ui.check;
  if (c && !c.ok) {
    const fm = c.error.match(/check: ([\w.-]+\.json):/);
    const file = fm && FILES.includes(fm[1]) ? fm[1] : ui.recipe.file;
    const at = locate(ui.files[file] || '', c.error);
    list.push({ path: `workflows/${file}`, name: file, ...at, severity: 'error', source: 'superflowd check', message: c.error.replace(/^superflowd check: [\w.-]+\.json: /, '') });
  }
  const langs = ui.platform?._langs;
  for (const s of stepTypes()) {
    const last = langs?.last.get(s.type);
    if (last && !last.ok && EDITABLE.includes(last.lang)) {
      const line = last.line && !String(last.error).includes(`line ${last.line}`) ? ` (line ${last.line})` : '';
      list.push({ path: `steps/${stepFile(s.type, last.lang)}`, type: s.type, name: stepFile(s.type, last.lang), line: last.line || 0, col: 1, severity: 'error',
        source: `${LANG_LABEL[last.lang]}, ${last.activity}`, message: `${last.kind}${line}: ${last.error}` });
    }
  }
  for (const p of ui.runProblems) if (!list.some((x) => (p.type ? x.type === p.type : x.path === p.path) && x.severity === 'error')) list.push(p);
  ui.problems = list;
  const errors = list.filter((p) => p.severity === 'error').length;
  $('problem-count').textContent = String(list.length);
  $('problem-count').className = `count${errors ? ' bad' : list.length ? ' warn' : ''}`;
  $('problems').replaceChildren(...(list.length ? list.map((p, i) => h('li', {},
    h('button', { type: 'button', class: `problem ${p.severity}`, 'data-problem': String(i), onclick: () => jump(p) },
      h('span', { class: 'sev', 'aria-hidden': 'true', text: p.severity === 'error' ? '✕' : '!' }),
      h('span', { class: 'sr', text: `${p.severity}: ` }),
      h('span', { class: 'msg', text: p.message }),
      h('span', { class: 'where', text: `${p.source} · ${p.name}${p.line ? `:${p.line}` : ''}` }))))
    : [h('li', { class: 'empty', text: 'No problems: the workflows check, and no step written here has failed.' })]));
  drawMarkers();
}

function jump(p) {
  if (!fileOf(p.path)) return;
  openFile(p.path, { line: p.line || 0 });
}

function drawMarkers() {
  for (const [path, e] of ui.editors) if (e.setMarkers) e.setMarkers(ui.problems.filter((p) => p.path === path && p.line));
}

// ------------------------------------------------------------------------------------------------ the check

function recheck() {
  const r = wf.check(files());
  ui.check = r;
  const out = $('check');
  out.className = `check ${r.ok ? 'ok' : 'bad'}`;
  out.textContent = r.ok ? r.lines.join('\n') : r.error;
  if (r.ok) ui.platform.reload(files());
  $('start').disabled = !r.ok;
  $('run').disabled = !r.ok;
  drawProblems();
  return r;
}

// ------------------------------------------------------------------------------------------------ output

function log(text, cls = '') {
  const at = new Date();
  ui.log.push({ at, text, cls });
  if (ui.log.length > 400) ui.log.shift();
  const ol = $('log');
  if (!ol) return;
  const box = ol.closest('.ppanel');
  const atEnd = box && box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  ol.append(h('li', { class: cls }, h('time', { text: clock(at) }), h('span', { text })));
  while (ol.children.length > 400) ol.firstChild.remove();
  if (atEnd && box) box.scrollTop = box.scrollHeight;
}

function drawOutput(recs = ui.lastRecs) {
  const box = $('step-output');
  const parts = [];
  if (recs?.length) {
    const lines = recs.filter((r) => r.type === 'activity_progress' || r.type === 'activity_completed' || r.type === 'activity_failed')
      .map((r) => `${clock(r.at)}  ${what(r.payload)}`);
    if (lines.length) parts.push(h('h3', { class: 'out-h', text: `run ${ui.run.slice(0, 8)}: the steps' progress lines and outcomes` }), h('pre', { class: 'out-pre', text: lines.join('\n') }));
  }
  const langs = ui.platform?._langs;
  for (const s of ui.recipe ? stepTypes() : []) {
    const last = langs?.last.get(s.type);
    if (!last) continue;
    const head = `${s.id} (${LANG_LABEL[last.lang]}), last call: ${last.ok ? 'completed' : `${last.kind}: ${last.error}`}`;
    parts.push(h('h3', { class: `out-h ${last.ok ? 'ok' : 'bad'}`, text: head }), h('pre', { class: 'out-pre', text: last.output ? `printed:\n${last.output.slice(0, 4000)}` : '(it printed nothing)' }));
  }
  box.replaceChildren(...parts);
}

// ------------------------------------------------------------------------------------------------ actions

async function runNow() {
  if ($('run').disabled) return null;
  const f = fileOf(ui.active);
  if (f?.kind === 'step' && RUNS_HERE.includes(f.stepLang) && stepState(f.type).lang !== f.stepLang) {
    setStep(f.type, f.stepLang);
    log(`${f.stepId} runs in ${LANG_LABEL[f.stepLang]} (${f.name}).`);
  }
  if (isPhone()) showPane('run');
  return startRun(inputsOf());
}

async function startRun(inputs, variant = null) {
  const id = variant?.workflow || ui.recipe.workflow;
  const key = $('start-key').value.trim();
  const r = await ui.platform.engine.start(id, inputs, key ? { startKey: key } : {});
  const out = $('start-out');
  if (r.error) {
    out.className = 'out bad';
    out.textContent = `refused (${r.status}): ${r.error}`;
    log(`${id}: refused (${r.status}): ${r.error}`, 'bad');
    return r;
  }
  out.className = 'out ok';
  out.textContent = r.existing ? `that start key names run ${r.id}: not started again` : `started ${id} ${r.id}`;
  log(r.existing ? `${id}: the start key names run ${r.id}: not started again` : `started ${id} ${r.id} ${JSON.stringify(inputs)}`);
  ui.run = r.id;
  setRunButtons(false);
  ui.runs = await listRuns();
  redraw();
  return r;
}
function startVariant(i) { const v = ui.recipe.variants[i]; return startRun(v.inputs, v); }
async function approve(run = ui.run) { log(`signal approve sent to ${run?.slice(0, 8)}`); return ui.platform.engine.signal(run, 'approve', { by: 'ada' }, `approve-${Date.now()}`); }
async function cancel(run = ui.run, why = null) {
  if (!run) return null;
  log(`${why === 'rejected' ? 'rejected: ' : ''}cancel requested for ${run.slice(0, 8)}`);
  return ui.platform.engine.cancel(run, 'superflowctl');
}
async function retry(run = ui.run) {
  const r = await ui.platform.engine.retryRun(run, 'superflowctl');
  $('start-out').textContent = r.error ? `retry refused: ${r.error}` : `retrying ${run}`;
  log(r.error ? `retry refused: ${r.error}` : `retrying ${run} in place`);
  return r;
}
/** The worker "process" dies: what it holds now is lost; with nothing held, it dies right after its next claim. */
function crash(id) {
  const w = ui.platform.workers.get(id);
  if (w.held.size) w.crash(); else w.crashNext = true;
  const m = w.running && w.crashNext
    ? `${id} will crash right after its next claim; it is started again 2 s later`
    : `${id} crashed while it held a task; it is started again 2 s later. The task is lost when its lease (9 s) expires.`;
  $('start-out').textContent = m;
  log(m, 'warn');
  const back = setInterval(() => { if (!w.running) { clearInterval(back); setTimeout(() => { ui.platform.restartWorker(id); redraw(); }, 2000); } }, 100);
  redraw();
}
function startWorker(id) { if (!ui.platform.workers.get(id).running) { ui.platform.restartWorker(id); log(`started the worker ${id}`); } redraw(); }

// ------------------------------------------------------------------------------------------------ the page's wiring

const isPhone = () => matchMedia('(max-width: 760px)').matches;
let paneTabs = null;
function showPane(name) {
  const t = $(`m-${name}`);
  if (t && paneTabs) paneTabs.show(t);
}

/** Before the database: the layout (sizes, panes, the banner) so the page looks right while it loads. */
function layoutBoot() {
  const root = $('main');
  const kept = store.get();
  applySizes(root);
  ui.expanded = kept.expanded || {};
  splitter(root, $('split-explorer'), 'explorer', 'x', 1);
  splitter(root, $('split-run'), 'run', 'x', -1);
  splitter(root, $('split-bottom'), 'bottom', 'y', -1);
  setCollapsed(!!kept.runCollapsed);
  $('run-collapse').addEventListener('click', () => setCollapsed(!root.classList.contains('run-collapsed')));
  if (kept.bannerHidden && !EMBED) $('banner').hidden = true;
  $('banner-close').addEventListener('click', () => { $('banner').hidden = true; store.set({ bannerHidden: true }); });
  $('banner-more').addEventListener('click', () => openAbout());
  $('about-btn').addEventListener('click', () => openAbout());
  $('sb-db').addEventListener('click', () => openAbout(true));
  paneTabs = tablist($('mtabs'), (t) => { document.body.dataset.mpane = t.dataset.pane; store.set({ pane: t.dataset.pane }); });
  if (kept.pane && $(`m-${kept.pane}`)) paneTabs.show($(`m-${kept.pane}`));
  const panels = tablist($('ptabs'), (t) => { store.set({ panel: t.id }); redraw(); if (t.id === 'tab-output') drawOutput(); });
  if (kept.panel && $(kept.panel)) panels.show($(kept.panel));
  if (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) $('run-kbd').textContent = '⌘↵';
  const sel = $('recipe-select');
  const group = (label, list) => (list.length ? h('optgroup', { label }, list.map((r) => h('option', { value: r.id, text: r.title }))) : null);
  sel.replaceChildren(...[group('Hello and the stateless recipes', SHOWN.filter(isStateless)),
    group('Keeps state between runs', SHOWN.filter((r) => !isStateless(r)))].filter(Boolean));
  $('sb-db').textContent = `PGlite 0.6.0 · ${{ session: 'in this tab', idb: 'IndexedDB', memory: 'in memory' }[persistence()]}`;
}

function setCollapsed(on) {
  $('main').classList.toggle('run-collapsed', on);
  $('run-collapse').setAttribute('aria-expanded', String(!on));
  $('run-collapse').title = on ? 'Show the run panel' : 'Hide the run panel';
  store.set({ runCollapsed: on });
}

function wireStatic() {
  $('recipe-select').addEventListener('change', (e) => pick(e.target.value));
  $('run').addEventListener('click', () => runNow());
  $('stop').addEventListener('click', () => cancel());
  $('reset-file').addEventListener('click', () => resetRecipe());
  $('lang-default').addEventListener('change', (e) => {
    const lang = e.target.value;
    for (const s of stepTypes()) setStep(s.type, lang);
    log(`Every worker step of ${ui.recipe.title} runs in ${LANG_LABEL[lang]}.`);
  });
  $('start-form').addEventListener('submit', (e) => { e.preventDefault(); startRun(inputsOf()); });
  $('run-select').addEventListener('change', (e) => { ui.run = e.target.value; redraw(); });
  const tree = $('tree');
  tree.addEventListener('click', (e) => {
    const li = e.target.closest('[role=treeitem]');
    if (!li) return;
    for (const x of visibleItems()) x.tabIndex = -1;
    li.tabIndex = 0;
    if (li.hasAttribute('aria-expanded')) toggle(li.dataset.key, li.getAttribute('aria-expanded') !== 'true');
    else openFile(li.dataset.path);
  });
  tree.addEventListener('keydown', treeKeys);
  tablist($('etabs'), (t) => { if (t.dataset.path !== ui.active) openFile(t.dataset.path, { focus: false }); });
  $('etabs').addEventListener('keydown', (e) => { const t = e.target.closest('[role=tab]'); if (t && e.key === 'Delete') { e.preventDefault(); closeTab(t.dataset.path); $('etabs').querySelector('[aria-selected=true]')?.focus(); } });
  $('etabs').addEventListener('auxclick', (e) => { const t = e.target.closest('.etab'); if (t && e.button === 1) closeTab(t.querySelector('[role=tab]').dataset.path); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runNow(); }
  }, true);
}

// ------------------------------------------------------------------------------------------------ About

function aboutView() {
  const el = $('about-tpl').content.firstElementChild.cloneNode(true);
  const view = { el, pos: null };
  el.tabIndex = 0;
  const radios = [...el.querySelectorAll('input[name=persist]')];
  for (const r of radios) {
    r.checked = r.value === persistence();
    r.disabled = EMBED;
    r.addEventListener('change', () => { pref.set('superflowd-playground/persist', r.value); noteFor(r.value); location.reload(); });
  }
  if (EMBED) el.querySelector('.persist').hidden = true;
  el.querySelector('[data-act=save]').addEventListener('click', () => saveSoon(0, true));
  el.querySelector('[data-act=reset-db]').addEventListener('click', reset);
  view.focus = () => el.focus({ preventScroll: true });
  setTimeout(() => { noteFor(persistence()); drawStats(); }, 0);
  return view;
}

function openAbout(persist = false) {
  openFile('about');
  if (persist) ui.editors.get('about')?.el.querySelector('.persist')?.scrollIntoView({ block: 'start' });
}

function noteFor(mode) {
  const el = document.querySelector('[data-persist-note]');
  if (!el) return;
  el.textContent = mode === 'session'
    ? "The snapshot lives in this tab's sessionStorage: a reload keeps it; another tab, or this tab once closed, starts empty."
    : "PGlite keeps its data directory in this browser's IndexedDB: it outlives the tab, on this device only. Writes are flushed after they answer (relaxedDurability), so a crash can lose the last ones.";
}

let saveTimer = null;
function saveSoon(ms, sayIt = false) {
  if (persistence() !== 'session') { if (sayIt) { $('start-out').textContent = 'IndexedDB keeps every change already.'; log('IndexedDB keeps every change already.'); } return; }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const r = await snapshot.save(ui.platform.db);
      ui.snapshot = r;
      if (sayIt) log(`saved: ${r.chars.toLocaleString()} characters (${(r.share * 100).toFixed(1)}% of sessionStorage)`, 'ok');
      if (r.share > 0.8) log(`the snapshot uses ${(r.share * 100).toFixed(0)}% of this tab's sessionStorage: Reset soon`, 'warn');
    } catch (e) { log(`the snapshot could not be saved: ${e.message}`, 'bad'); }
  }, ms);
}

async function reset() {
  snapshot.clear();
  try { sessionStorage.removeItem(FILES_KEY); sessionStorage.removeItem(STEPS_KEY); } catch { /* storage refused */ }
  await ui.platform.close().catch(() => {});
  if (persistence() === 'idb') await snapshot.deleteIndexedDb();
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
  if (!ui.platform || !ui.recipe) return;
  if (drawing) { again = true; return; }
  drawing = true;
  try {
    ui.runs = await listRuns();
    const sel = $('run-select');
    sel.replaceChildren(...ui.runs.map((r) => h('option', { value: r.id, selected: r.id === ui.run ? true : null, text: `${r.workflow} ${r.id.slice(0, 8)} (${r.status})` })));
    sel.disabled = !ui.runs.length;
    if (!ui.run) { drawRunStatus(null); drawStats(); drawStatus(); return; }
    const recs = await ui.platform.engine.records(ui.run);
    const st = await ui.platform.engine.state(ui.run);
    const status = st.terminal ? st.status : 'RUNNING';
    drawRunStatus(st, status);
    drawDag(st);
    drawEvents(recs);
    ui.lastRecs = recs;
    drawRunProblems(st, recs);
    if (!$('panel-output').hidden) drawOutput(recs);
    if (!$('panel-queue').hidden) { await drawQueue(); await drawWorkers(); }
    await drawChildren();
    drawStats();
    drawStatus();
  } finally {
    drawing = false;
    if (again) { again = false; setTimeout(redraw, 50); }
  }
}

function drawRunStatus(st, status) {
  const pill = $('run-status');
  if (!st) {
    pill.textContent = 'no run yet';
    pill.className = 'pill';
    $('sb-run-text').textContent = 'no run';
    $('sb-run').className = 'sb-item sb-run';
    setRunButtons(true);
    $('events-empty').hidden = false;
    return;
  }
  pill.textContent = `${st.workflowId || ''} ${status}`;
  pill.className = `pill ${status.toLowerCase()}`;
  $('sb-run-text').textContent = `${st.workflowId || ''} ${ui.run.slice(0, 8)} ${status}`;
  $('sb-run').className = `sb-item sb-run ${status.toLowerCase()}`;
  setRunButtons(!!st.terminal);
  $('events-empty').hidden = true;
}

/** Stop, and the run panel's Approve, Reject and Cancel, act on a run that has not ended. */
function setRunButtons(ended) {
  $('stop').disabled = ended;
  for (const b of $('actions').querySelectorAll('[data-live]')) b.disabled = ended;
}

function drawStatus() {
  $('sb-csp').textContent = `CSP ${ui.csp.length}`;
  $('sb-csp').className = `sb-item${ui.csp.length ? ' bad' : ''}`;
}

const clock = (d) => { const x = new Date(d); return `${x.toTimeString().slice(0, 8)}.${String(x.getMilliseconds()).padStart(3, '0')}`; };

function drawEvents(recs) {
  const tb = $('events').tBodies[0];
  const box = $('panel-events');
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  const was = tb.rows.length;
  const same = was && tb.dataset.run === ui.run;
  if (same && was <= recs.length) {
    for (const r of recs.slice(was)) tb.append(eventRow(r));
  } else tb.replaceChildren(...recs.map(eventRow));
  tb.dataset.run = ui.run;
  if (atEnd || !same) box.scrollTop = box.scrollHeight;
}

const eventRow = (r) => h('tr', { class: r.type },
  h('td', { class: 'n', text: String(r.offset) }), h('td', { class: 't', text: clock(r.at) }), h('td', { class: 'ty', text: r.type }), h('td', { class: 'w', text: what(r.payload) }));

/** The selected run's failed steps, as problems (warnings while a retry is due): each points at the step's file. */
function drawRunProblems(st, recs) {
  const w = ui.platform.engine.workflow(st.workflowId);
  const list = [];
  const seen = new Set();
  for (const r of [...recs].reverse()) {
    if (r.type !== 'activity_failed' || seen.has(r.payload.activityId)) continue;
    seen.add(r.payload.activityId);
    const step = w?.steps.find((s) => s.id === r.payload.activityId);
    const rec = st.record(r.payload.activityId);
    if (rec?.status === 'COMPLETED') continue;
    const type = step?.queued ? step.type : null;
    const lang = type ? stepState(type).lang : null;
    const own = `${st.workflowId}.json`;
    const path = type ? `steps/${stepFile(type, lang)}` : `workflows/${FILES.includes(own) ? own : ui.recipe.file}`;
    list.push({ path, type, name: path.split('/').pop(), line: 0, col: 1, severity: r.payload.willRetry ? 'warning' : 'error',
      source: `run ${ui.run.slice(0, 8)}, ${r.payload.activityId}, attempt ${r.payload.attempt}`, message: String(r.payload.error || 'failed') });
  }
  const key = JSON.stringify(list);
  if (key !== ui.runProblemsKey) { ui.runProblemsKey = key; ui.runProblems = list; drawProblems(); }
}

/** The steps, level by level from the top: a step starts once the steps above it that it depends on complete. */
function drawDag(st) {
  const w = ui.platform.engine.workflow(st.workflowId);
  const box = $('dag');
  if (!w) { box.replaceChildren(); return; }
  const boxW = 132, boxH = 44, gapX = 14, rowH = 70;
  const widest = Math.max(...w.levels.map((l) => l.length));
  const width = 8 + widest * (boxW + gapX) - gapX + 8;
  const height = 8 + w.levels.length * rowH - (rowH - boxH) + 8;
  const pos = new Map();
  w.levels.forEach((lv, y) => {
    const off = (width - (lv.length * (boxW + gapX) - gapX)) / 2;
    lv.forEach((id, x) => pos.set(id, { x: off + x * (boxW + gapX), y: 8 + y * rowH }));
  });
  const s = svg('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': `The steps of ${w.id} and their states` });
  for (const step of w.steps) {
    const b = pos.get(step.id);
    for (const d of step.deps) {
      const a = pos.get(d);
      const x1 = a.x + boxW / 2, y1 = a.y + boxH, x2 = b.x + boxW / 2, y2 = b.y;
      s.append(svg('path', { d: `M${x1} ${y1} C${x1} ${y1 + 16}, ${x2} ${y2 - 16}, ${x2} ${y2}`, class: 'edge' }));
    }
  }
  const lines = [];
  for (const step of w.steps) {
    const p = pos.get(step.id);
    const r = st.record(step.id);
    const state = !r ? 'waiting' : r.status === 'REQUESTED' ? 'running' : r.status === 'FAILED_RETRYING' ? 'retrying' : r.status.toLowerCase();
    const g = svg('g', { class: `node ${state}` });
    const title = svg('title');
    title.textContent = `${step.id} (${step.type}): ${state}${r?.attempt ? `, attempt ${r.attempt}` : ''}${r?.lastError ? `: ${r.lastError}` : ''}`;
    lines.push(title.textContent);
    g.append(title, svg('rect', { x: p.x, y: p.y, width: boxW, height: boxH, rx: 7 }));
    g.append(svg('circle', { cx: p.x + 13, cy: p.y + 15, r: 4, class: 'sd' }));
    const t1 = svg('text', { x: p.x + 23, y: p.y + 19, class: 'id' }); t1.textContent = step.id.length > 14 ? `${step.id.slice(0, 13)}…` : step.id;
    const t2 = svg('text', { x: p.x + 10, y: p.y + 35, class: 'st' }); t2.textContent = `${state}${r?.attempt > 1 ? ` · attempt ${r.attempt}` : ''}`;
    g.append(t1, t2);
    s.append(g);
  }
  s.setAttribute('aria-label', `The steps of ${w.id}: ${lines.join('; ')}`);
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
  $('children').hidden = !rows.length;
  $('children-empty').hidden = !!rows.length;
  $('children').tBodies[0].replaceChildren(...rows.map((c) => h('tr', {},
    h('td', {}, h('button', { type: 'button', class: 'link mono', text: c.child_id.slice(0, 8), title: `${c.workflow_id}, round ${c.round}: show its events`, onclick: () => { ui.run = c.child_id; redraw(); } })),
    h('td', { text: c.item }), h('td', { class: `st ${String(c.status).toLowerCase()}`, text: c.status }))));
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
  const dl = document.querySelector('[data-stats]');
  if (!dl) return;
  const s = [];
  if (ui.cold) s.push(['cold start', `${(ui.cold.total_ms / 1000).toFixed(2)} s (wasm ${ui.cold.wasm_ms.toFixed(0)} ms, PGlite ${ui.cold.pglite_ms.toFixed(0)} ms, schema ${ui.cold.migrate_ms.toFixed(0)} ms)`]);
  s.push(['statements', `${ui.platform.db.statements.toLocaleString()} (${(ui.platform.db.busyMs / 1000).toFixed(1)} s in the database)`]);
  if (ui.snapshot) s.push(['tab snapshot', `${ui.snapshot.chars.toLocaleString()} characters`]);
  if (performance.memory) s.push(['JS heap', `${(performance.memory.usedJSHeapSize / 1048576).toFixed(0)} MB`]);
  s.push(['CSP violations', String(ui.csp.length)]);
  dl.replaceChildren(...s.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
}

// ------------------------------------------------------------------------------------------------ for the tests

let resolveReady;
window.__playground = {
  ready: new Promise((r) => { resolveReady = r; }),
  resolve: () => resolveReady(),
  ui,
  pick, startRun, startVariant, approve, cancel, retry, crash, startWorker, what, saveSoon, reset,
  setStep, stepDefault, stepTypes, runWithCode, runNow, openFile, closeTab, treeFiles,
  editor: (path = ui.active) => ui.editors.get(path),
  langs: () => ui.platform.langs,
  state: (run = ui.run) => ui.platform.engine.state(run),
  records: (run = ui.run) => ui.platform.engine.records(run),
  save: () => snapshot.save(ui.platform.db),
  flush: () => ui.platform.db.sync(),
};

boot().catch((e) => {
  $('boot').textContent = `The playground could not start: ${e.message}`;
  $('boot').className = 'sb-item sb-boot bad';
  const msg = $('loader-msg'), title = document.querySelector('.loader-title'), reload = $('loader-reload');
  if (msg) msg.textContent = `The playground could not start: ${e.message}`;
  if (title) title.textContent = 'The playground could not start';
  document.body.classList.add('boot-failed');
  if (reload) { reload.hidden = false; reload.addEventListener('click', () => location.reload()); }
  log(`The playground could not start: ${e.message}`, 'bad');
  console.error(e);
  window.__playground.error = String(e && e.stack || e);
  resolveReady();
});
