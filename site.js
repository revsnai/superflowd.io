// The site's behaviours: the small-screen menu, the top bar's mark on the section being read, links that open the
// "For engineers" panel they point into, tabs with copy buttons, the timeline of the recorded swarm run, the frame of
// the simulated console (kept as tall as the console in it), and the hero's simulated run, which never ends: the
// visitor can cancel its child runs and crash the server that holds it.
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

  // ---- the console: its frame is as tall as the console in it ---------------------------------------------------
  const frame = $('#console-frame');
  if (frame) {
    const fit = () => {
      try {
        const doc = frame.contentDocument, part = doc && doc.getElementById('console');
        if (!part) return;
        doc.documentElement.style.overflow = 'hidden';
        frame.style.height = Math.ceil(part.getBoundingClientRect().height + 40) + 'px';
      } catch (e) { /* a page opened from a file cannot look inside its frame: the fixed height stays */ }
    };
    const watch = () => {
      fit();
      try { new frame.contentWindow.ResizeObserver(fit).observe(frame.contentDocument.getElementById('console')); } catch (e) { /* as above */ }
    };
    frame.addEventListener('load', watch);
    try { if (frame.contentDocument && frame.contentDocument.readyState === 'complete') watch(); } catch (e) { /* as above */ }
  }

  // ---- the hero: a simulated run that never ends, on two servers -------------------------------------------------
  // nightly-report goes round: each night it fetches, starts a child run for each region (two at a time), joins them,
  // publishes, and sleeps until the next night. A child run that passes its deadline is cancelled, and so is one the
  // visitor clicks; the visitor can also kill the server that holds the run. Nothing here talks to a server.
  const log = $('#demo-log'), kill = $('#demo-kill');
  if (!log || !kill) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {                  // the still log stays, and so no hint
    kill.hidden = true;
    const hint = $('.try-it');
    if (hint) hint.hidden = true;
    return;
  }

  const servers = {
    a: { name: 'superflowd-a', box: $('#srv-a'), state: $('#srv-a-state') },
    b: { name: 'superflowd-b', box: $('#srv-b'), state: $('#srv-b-state') },
  };
  const count = $('#demo-count'), nightEl = $('#demo-night'), again = $('#demo-again'), hint = $('#demo-hint');
  const steps = Object.fromEntries($$('#demo-chain [data-step]').map((li) => [li.dataset.step, li]));
  const kids = $$('#demo-kids .kid').map((chip, item) => ({ chip, item, name: chip.dataset.region, state: '', cancel: null }));
  const AT_ONCE = 2;

  // the page opens in night 13, just after its child runs were joined: that is the still log's last row
  let holder = 'b', epoch = 2, offset = Number(count.textContent.replace(/\D/g, '')), night = Number(nightEl.textContent);
  let down = false, held = Promise.resolve(), holdAgain = null, inflight = null;

  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const between = (a, b) => a + Math.random() * (b - a);
  const stamp = (d) => [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  const trim = () => { while (log.children.length > 16) log.firstElementChild.remove(); };
  const row = (type, detail, tone) => {
    const li = el('li', 'in');
    li.append(el('span', 'o', String(offset)), el('span', 't', stamp(new Date())),
      el('span', tone === 'ok' || tone === 'bad' ? `e ${tone}` : 'e', type), el('span', tone === 'cut' ? 'd cut' : 'd', detail));
    log.append(li);
    offset += 1;
    count.textContent = offset.toLocaleString('en');
    trim();
  };
  const note = (sign, text, cls) => {
    const li = el('li', cls ? `note in ${cls}` : 'note in');
    li.append(el('span', 'o', sign), el('span', 'd', text));
    log.append(li);
    trim();
  };
  // one writer: rows appear in the order they were asked for, a beat apart, and only while a server holds the run
  let last = Promise.resolve();
  const write = (fn) => {
    const shown = last.then(() => held).then(fn);
    last = shown.then(() => pause(between(230, 360)));
    return shown;
  };
  const event = (type, detail, tone) => write(() => row(type, detail, tone));

  const mark = (step, state) => { steps[step].className = state; };
  const WORDS = { wait: 'waiting', run: 'running. Click to cancel this child run', done: 'completed' };
  const set = (k, state, why) => {
    k.state = state;
    k.chip.className = `kid ${state}`;
    k.chip.disabled = state !== 'run';
    const text = `${k.name}: ${state === 'cancelled' ? `cancelled (${why})` : WORDS[state]}`;
    k.chip.title = text;
    k.chip.setAttribute('aria-label', text);
  };

  // a step a worker runs: the worker goes on if the server stops, so its one request stands
  async function workerStep(step, ms, failsOnce) {
    for (let attempt = 1; ; attempt += 1) {
      await event('activity_requested', `${step}  attempt ${attempt}`);
      inflight = { step, kind: 'worker' };
      mark(step, 'now');
      await pause(ms);
      if (attempt > 1 || !failsOnce) break;
      await event('activity_failed', `${step}  attempt 1 failed, will retry`, 'bad');
      await pause(500);
    }
    await event('activity_completed', `${step}  completed`, 'ok');
    inflight = null;
    mark(step, 'done');
  }

  // a step the server itself runs (builtin.sleep): if its server stops, it has no outcome and is run again
  async function sleepStep(step, ms) {
    for (let attempt = 1; ; attempt += 1) {
      await event('activity_requested', `${step}  attempt ${attempt}`);
      inflight = { step, kind: 'server' };
      mark(step, 'now');
      const under = epoch;
      await pause(ms);
      if (!down && epoch === under) break;
    }
    inflight = null;
    await event('activity_completed', `${step}  completed`, 'ok');
    mark(step, 'done');
  }

  // builtin.child with a list: a child run for each region, at most AT_ONCE open; the step ends when all have ended
  async function fanOut(step) {
    await event('activity_requested', `${step}  attempt 1`);
    inflight = { step, kind: 'children' };
    mark(step, 'now');
    await event('activity_progress', `${kids.length} child runs, ${AT_ONCE} at a time`);
    const late = Math.random() < 0.55 ? Math.floor(Math.random() * kids.length) : -1;   // one may pass its deadline
    let next = 0, ended = 0;
    const lane = async () => {
      while (next < kids.length) {
        const k = kids[next++];
        await event('activity_progress', `child ${k.name} started`);
        set(k, 'run');
        const why = await new Promise((end) => {
          const timer = k.item === late ? setTimeout(end, between(2600, 3100), 'deadline passed') : setTimeout(end, between(900, 1700), '');
          k.cancel = () => { clearTimeout(timer); set(k, 'cancelled', 'by you'); end('by you'); };
        });
        k.cancel = null;
        const n = ++ended;
        await event('activity_progress', `child ${k.name} ${why ? 'cancelled' : 'completed'} · ${n} of ${kids.length}`, why ? 'cut' : '');
        set(k, why ? 'cancelled' : 'done', why);
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, lane));
    const done = kids.filter((k) => k.state === 'done').length;
    await event('activity_completed', `${step}  joined: ${done} of ${kids.length} done`, 'ok');
    inflight = null;
    mark(step, 'done');
  }

  async function run() {
    for (let resumed = true; ; resumed = false) {                 // the first pass picks night 13 up after its join
      if (!resumed) {
        await event('batch_started', 'batch 0');
        await workerStep('fetch', between(900, 1300));
        await event('batch_completed', 'batch 0 completed');
        await event('batch_started', 'batch 1');
        await fanOut('regions');
      }
      await event('batch_completed', 'batch 1 completed');
      await event('batch_started', 'batch 2');
      await workerStep('publish', between(900, 1200), !resumed && Math.random() < 0.3);
      await event('batch_completed', 'batch 2 completed');
      await event('batch_started', 'batch 3');
      await sleepStep('wait', between(1500, 1900));
      await event('batch_completed', 'batch 3 completed');
      await write(() => {                                         // the last step is not an end: the run goes round
        note('↻', `Night ${night} done. The report runs every night, in the same record: on to night ${night + 1}.`, 'lap');
        night += 1;
        nightEl.textContent = String(night);
        Object.keys(steps).forEach((step) => mark(step, ''));
        kids.forEach((k) => set(k, 'wait'));
        again.classList.add('go');
        setTimeout(() => again.classList.remove('go'), 1200);
      });
      await pause(500);
    }
  }

  const paint = () => {
    for (const [key, s] of Object.entries(servers)) {
      if (s.box.classList.contains('dead')) continue;
      const holds = key === holder && !down;
      s.box.classList.toggle('holds', holds);
      s.state.textContent = holds ? 'running the report' : down ? 'waiting to take over' : 'standing by';
    }
    kill.textContent = `Crash ${servers[holder].name}`;
    kill.disabled = down || servers[holder === 'a' ? 'b' : 'a'].box.classList.contains('dead');   // it needs a standby
  };

  kill.addEventListener('click', () => {
    if (kill.disabled) return;
    const dead = holder, next = dead === 'a' ? 'b' : 'a';
    down = true;
    held = new Promise((open) => { holdAgain = open; });
    servers[dead].box.classList.remove('holds');
    servers[dead].box.classList.add('dead');
    servers[dead].state.textContent = 'stopped';
    paint();
    setTimeout(() => {                                            // its lease runs out; the other server takes the run
      holder = next;
      epoch += 1;
      down = false;
      const was = inflight;
      const then = !was ? '' : was.kind === 'worker' ? ` ${was.step} was still running on its worker, so it carries on there: not started twice.`
        : was.kind === 'children' ? ` The regions kept running on their own; ${servers[next].name} waits for them again.`
        : ` ${was.step} is safe to repeat, so it starts again.`;
      note('◆', `${servers[dead].name} went down. ${servers[next].name} picked the run up from the record, at entry ${offset}, and carries on.${then}`);
      paint();
      setTimeout(holdAgain, 450);
      setTimeout(() => { servers[dead].box.classList.remove('dead'); paint(); }, 3600);   // it comes back, standing by
    }, 1700);
  });
  kids.forEach((k) => k.chip.addEventListener('click', () => { if (k.cancel) k.cancel(); }));

  // the rows the page came with are given times that lead up to now
  const secs = (t) => { const [h, m, s] = t.split(':'); return (+h * 60 + +m) * 60 + +s; };
  const seeded = $$('.t', log), end = seeded.length ? secs(seeded[seeded.length - 1].textContent) : 0;
  for (const t of seeded) t.textContent = stamp(new Date(Date.now() - 700 - (end - secs(t.textContent)) * 1000));

  kids.forEach((k) => set(k, k.chip.classList.contains('cancelled') ? 'cancelled' : 'done', 'deadline passed'));
  hint.hidden = false;
  paint();
  pause(700).then(run);
})();
