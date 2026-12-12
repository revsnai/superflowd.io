// The site's behaviours: the small-screen menu, the top bar's mark on the section being read, links that open the
// "For engineers" panel they point into, tabs with copy buttons, the timeline of the recorded swarm run, the hero's
// live panel (the real playground, loaded when the visitor starts it), and the playground framed in "Try it live".
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  // ---- the small-screen menu: it closes once a link is chosen, on Escape, and on a click elsewhere ---------------
  const menu = $('.menu');
  if (menu) {
    $$('a', menu).forEach((a) => a.addEventListener('click', () => { menu.open = false; }));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && menu.open) { menu.open = false; $('summary', menu).focus(); }
    });
    document.addEventListener('click', (e) => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
  }

  // ---- a link to something inside a closed "For engineers" panel opens the panel first ---------------------------
  const reveal = () => {
    const id = decodeURIComponent(location.hash.slice(1));
    const target = id && document.getElementById(id);
    if (!target) return;
    let opened = false;
    for (let d = target.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) {
      if (!d.open && !d.classList.contains('menu')) { d.open = true; opened = true; }
    }
    if (opened) target.scrollIntoView();
  };
  window.addEventListener('hashchange', reveal);
  reveal();

  // ---- the top bar marks the section being read -------------------------------------------------------------------
  const marked = $$('.links a[href^="#"], .menu nav a[href^="#"]');
  const sections = [...new Set(marked.map((a) => a.getAttribute('href').slice(1)))]
    .map((id) => document.getElementById(id)).filter(Boolean);
  if (sections.length) {
    let queued = false;
    const mark = () => {
      queued = false;
      let now = null;                     // the section that began last above a third of the way down the window
      for (const s of sections) {
        const top = s.getBoundingClientRect().top;
        if (top < innerHeight / 3 && (!now || top > now.getBoundingClientRect().top)) now = s;
      }
      if (now && now.getBoundingClientRect().bottom < 80) now = null;     // past the last one marked
      marked.forEach((a) => a.classList.toggle('on', !!now && a.getAttribute('href') === `#${now.id}`));
    };
    addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(mark); } }, { passive: true });
    mark();
  }

  // ---- tabs: click, arrow keys, Home and End --------------------------------------------------------------------
  $$('[role=tablist]').forEach((list) => {
    const tabs = $$('[role=tab]', list);
    const show = (tab, focus) => {
      tabs.forEach((t) => {
        const on = t === tab;
        t.setAttribute('aria-selected', String(on));
        t.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(t.getAttribute('aria-controls'));
        if (panel) panel.hidden = !on;
      });
      if (focus) tab.focus();
    };
    tabs.forEach((t, i) => {
      t.addEventListener('click', () => show(t));
      t.addEventListener('keydown', (e) => {
        const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (to === undefined) return;
        e.preventDefault();
        show(tabs[(to + tabs.length) % tabs.length], true);
      });
    });
  });

  // ---- copy: the commands of the tab that shows (a "$ " prompt and the output under it are left out) -----------
  $$('.copy').forEach((btn) => btn.addEventListener('click', async () => {
    const pre = $('pre:not([hidden])', btn.closest('.codewin'));
    if (!pre) return;
    const lines = pre.innerText.split('\n');
    const prompts = lines.filter((l) => l.startsWith('$ '));
    const text = (prompts.length ? prompts.map((l) => l.slice(2)) : lines).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied';
    } catch (e) {
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      btn.textContent = 'Selected';
    }
    setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
  }));

  // ---- the swarm's timeline: one recorded run (seconds from its start) ------------------------------------------
  // agent, analyze from, analyze to, brief from, brief to
  const AGENTS = [
    ['Order status mix', 0.29, 9.17, 9.22, 15.22], ['Revenue by category', 0.29, 12.94, 12.98, 18.94],
    ['Monthly revenue trend', 0.31, 13.44, 13.47, 19.29], ['Top states', 0.31, 12.79, 12.83, 18.99],
    ['Fulfilment comparison', 15.29, 26.04, 26.07, 31.09], ['B2B against B2C', 19.31, 34.58, 34.61, 42.33],
    ['Sizes sold', 19.31, 28.21, 28.23, 34.46], ['International customers', 19.8, 31.08, 31.11, 38.09],
    ['Stock by category', 31.31, 39.5, 39.53, 46.24], ['Marketplace pricing', 34.82, 43.79, 43.81, 48.09],
  ];
  const gantt = $('#gantt');
  if (gantt) {
    const end = 50, pct = (s) => (100 * s / end).toFixed(2) + '%';
    for (const [name, a0, a1, b0, b1] of AGENTS) {
      const row = el('div', 'g-row');
      row.append(el('span', '', name));
      const track = el('div', 'g-track');
      const a = el('i', 'a'), b = el('i', 'b');
      a.style.left = pct(a0); a.style.width = pct(a1 - a0);
      b.style.left = pct(b0); b.style.width = pct(b1 - b0);
      a.title = `${name}: analyze, ${(a1 - a0).toFixed(1)} s`;
      b.title = `${name}: brief, ${(b1 - b0).toFixed(1)} s`;
      track.append(a, b);
      row.append(track);
      gantt.append(row);
    }
    const axis = el('div', 'g-axis');
    const marks = el('div');
    marks.append(el('span', '', '0 s'), el('span', '', '25 s'), el('span', '', '50 s'));
    axis.append(el('span'), marks);
    gantt.append(axis);
  }

  // ---- the live panel: the real playground, loaded only when the visitor starts it --------------------------------
  // playground/js/embed.js brings PGlite (PostgreSQL in WebAssembly), superflowd's migrations, its workflow parser
  // (WebAssembly), the in-page run loop and workers. The panel shows the run's steps and its events as recorded.
  const start = $('#pg-start');
  if (start) {
    const pick = $('#pg-workflow'), input = $('#pg-input'), nameField = $('#pg-name-field');
    const log = $('#pg-log'), chain = $('#pg-chain'), kidsBox = $('#pg-kids'), count = $('#pg-count');
    const dot = $('#pg-dot'), title = $('#pg-name'), runId = $('#pg-id');
    const INPUTS = { hello: () => ({ name: input.value }), 'recipe-order': () => ({ order: 'A-1001', item: 'mug', quantity: '3', express: 'true' }) };
    let pg = null, booting = null, run = null, drawing = false, again = false;
    const stamp = (d) => [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
    const note = (text) => { const li = el('li', 'note in'); li.append(el('span', 'o', '◆'), el('span', 'd', text)); log.replaceChildren(li); };
    const steps = (w) => w.levels.flat().map((id) => w.steps.find((x) => x.id === id));
    const showSteps = (w, st) => chain.replaceChildren(...steps(w).map((s) => {
      const r = st && st.record(s.id);
      const cls = !r ? '' : r.status === 'COMPLETED' ? 'done' : r.status === 'FAILED' ? 'bad' : 'now';
      const li = el('li', cls, s.id);
      li.title = `${s.id}: ${s.type}${r ? `, ${r.status.toLowerCase()}` : ''}`;
      return li;
    }));
    pick.addEventListener('change', () => {
      nameField.hidden = pick.value !== 'hello';
      title.textContent = pick.value;
      if (pg) showSteps(pg.engine.workflow(pick.value), null);
    });
    const draw = async () => {
      if (!run || !pg) return;
      if (drawing) { again = true; return; }
      drawing = true;
      try {
        const recs = await pg.engine.records(run.id), st = await pg.engine.state(run.id);
        showSteps(pg.engine.workflow(run.workflow), st);
        log.replaceChildren(...recs.slice(-11).map((r) => {
          const li = el('li');
          const tone = /completed$/.test(r.type) ? 'e ok' : /failed$|cancelled$/.test(r.type) ? 'e bad' : 'e';
          li.append(el('span', 'o', String(r.offset)), el('span', 't', stamp(new Date(r.at))), el('span', tone, r.type), el('span', 'd', pg.what(r.payload)));
          return li;
        }));
        count.textContent = recs.length.toLocaleString('en');
        const kids = await pg.db.rows('SELECT child_id, item, status FROM wf.run_children($1)', [run.id]);
        kidsBox.hidden = !kids.length;
        kidsBox.replaceChildren(...kids.map((k) => {
          const c = el('span', `kid ${k.status === 'completed' ? 'done' : k.status === 'running' ? 'run' : k.status === 'failed' || k.status === 'cancelled' ? 'cancelled' : ''}`, `child ${k.item}`);
          c.title = `${k.child_id}: ${k.status}`;
          return c;
        }));
        dot.className = `dot ${st.terminal ? (st.status === 'COMPLETED' ? 'ok' : 'bad') : 'run'}`;
        if (st.terminal) { start.disabled = false; start.textContent = 'Run again'; }
      } finally {
        drawing = false;
        if (again) { again = false; setTimeout(draw, 60); }
      }
    };
    start.addEventListener('click', async () => {
      start.disabled = true;
      try {
        if (!pg) {
          booting = booting || import('./playground/js/embed.js').then(async (m) => {
            const p = await m.boot({ status: note });
            p.what = m.what;
            p.on((key) => { if (run && (key === `events:${run.id}` || key.startsWith('ended:') || key === 'runs')) draw(); });
            return p;
          });
          pg = await booting;
        }
        const id = pick.value;
        const r = await pg.engine.start(id, (INPUTS[id] || (() => ({})))());
        if (r.error) { note(`refused: ${r.error}`); start.disabled = false; return; }
        run = { id: r.id, workflow: id };
        runId.textContent = r.id.slice(0, 8);
        title.textContent = id;
        draw();
      } catch (e) {
        note(`The playground could not start here: ${e.message}`);
        start.disabled = false;
      }
    });
    window.__livePanel = { state: () => run && pg && pg.engine.state(run.id), cold: () => pg && pg.cold };
  }

  // ---- "Try it live": the playground page, framed only once the visitor opens it --------------------------------
  const open = $('#playground-open');
  if (open) {
    open.addEventListener('click', () => {
      const box = $('#playground-box');
      const frame = el('iframe');
      frame.id = 'playground-frame';
      frame.title = 'The superflowd playground';
      frame.src = 'playground/?embed';
      box.replaceChildren(frame);
      const fit = () => {
        try { frame.style.height = Math.max(900, Math.ceil(frame.contentDocument.documentElement.scrollHeight)) + 'px'; } catch (e) { /* fixed height */ }
      };
      frame.addEventListener('load', () => {
        fit();
        try { new frame.contentWindow.ResizeObserver(fit).observe(frame.contentDocument.body); } catch (e) { /* fixed height */ }
      });
    });
  }
})();
