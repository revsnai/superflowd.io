// The playground's workbench: resizable panes (drag handles that are also keyboard separators), tab lists with a
// roving tabindex (the arrow keys move between tabs), and the layout kept in this tab's sessionStorage. Sizes are CSS
// custom properties on the workbench, set through the CSSOM (the page's CSP has no 'unsafe-inline').

const KEY = 'superflowd-playground/layout';

export const store = {
  get() { try { return JSON.parse(sessionStorage.getItem(KEY) || '{}') || {}; } catch { return {}; } },
  set(patch) {
    const next = { ...store.get(), ...patch };
    try { sessionStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage refused: not kept */ }
    return next;
  },
};

/** Size limits of each pane (px): [min, default, max]. */
export const SIZES = { explorer: [150, 230, 480], bottom: [90, 240, 720], run: [240, 340, 640] };

/** The workbench's sizes from the layout kept, or the defaults. */
export function applySizes(root) {
  const kept = store.get().sizes || {};
  for (const [k, [min, def, max]] of Object.entries(SIZES)) {
    const v = Number(kept[k]);
    root.style.setProperty(`--${k}`, `${Number.isFinite(v) && v ? Math.min(max, Math.max(min, v)) : def}px`);
  }
}

function setSize(root, name, px) {
  const [min, , max] = SIZES[name];
  const v = Math.round(Math.min(max, Math.max(min, px)));
  root.style.setProperty(`--${name}`, `${v}px`);
  const sizes = { ...(store.get().sizes || {}), [name]: v };
  store.set({ sizes });
  return v;
}

const sizeOf = (root, name) => parseFloat(getComputedStyle(root).getPropertyValue(`--${name}`)) || SIZES[name][1];

/**
 * A drag handle (role=separator) for the pane `name`: sign is +1 when dragging right or down grows it, -1 when it
 * shrinks it (the pane is on the far side). Arrow keys move it by 16 px (Shift: 64); Home and End: the limits.
 */
export function splitter(root, handle, name, axis, sign) {
  const [min, , max] = SIZES[name];
  handle.setAttribute('role', 'separator');
  handle.setAttribute('tabindex', '0');
  handle.setAttribute('aria-orientation', axis === 'x' ? 'vertical' : 'horizontal');
  handle.setAttribute('aria-valuemin', String(min));
  handle.setAttribute('aria-valuemax', String(max));
  const say = () => handle.setAttribute('aria-valuenow', String(Math.round(sizeOf(root, name))));
  say();
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const start = axis === 'x' ? e.clientX : e.clientY;
    const from = sizeOf(root, name);
    root.classList.add('dragging', axis === 'x' ? 'drag-x' : 'drag-y');
    const move = (m) => { setSize(root, name, from + sign * ((axis === 'x' ? m.clientX : m.clientY) - start)); say(); };
    const up = () => {
      root.classList.remove('dragging', 'drag-x', 'drag-y');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  handle.addEventListener('keydown', (e) => {
    const grow = axis === 'x' ? { ArrowRight: sign, ArrowLeft: -sign } : { ArrowDown: sign, ArrowUp: -sign };
    let v = null;
    if (grow[e.key]) v = sizeOf(root, name) + grow[e.key] * (e.shiftKey ? 64 : 16);
    if (e.key === 'Home') v = min;
    if (e.key === 'End') v = max;
    if (v === null) return;
    e.preventDefault();
    setSize(root, name, v);
    say();
  });
  handle.addEventListener('dblclick', () => { setSize(root, name, SIZES[name][1]); say(); });
}

/**
 * A tab list: role=tab buttons inside `list`, each with aria-controls naming its panel (or none: onShow decides).
 * Click or Enter shows one; the arrow keys, Home and End move between them (the focused one is shown, too).
 */
export function tablist(list, onShow = () => {}) {
  const tabs = () => [...list.querySelectorAll('[role=tab]')].filter((t) => !t.hidden);
  const show = (t, focus = false) => {
    for (const x of tabs()) {
      const on = x === t;
      x.setAttribute('aria-selected', String(on));
      x.tabIndex = on ? 0 : -1;
      const p = x.getAttribute('aria-controls');
      if (p && document.getElementById(p)) document.getElementById(p).hidden = !on;
    }
    if (focus) t.focus();
    onShow(t);
  };
  list.addEventListener('click', (e) => { const t = e.target.closest('[role=tab]'); if (t && list.contains(t)) show(t); });
  list.addEventListener('keydown', (e) => {
    const t = e.target.closest('[role=tab]');
    if (!t) return;
    const all = tabs();
    const i = all.indexOf(t);
    const horizontal = list.getAttribute('aria-orientation') !== 'vertical';
    const next = { [horizontal ? 'ArrowRight' : 'ArrowDown']: all[(i + 1) % all.length], [horizontal ? 'ArrowLeft' : 'ArrowUp']: all[(i + all.length - 1) % all.length],
      Home: all[0], End: all[all.length - 1] }[e.key];
    if (next) { e.preventDefault(); show(next, true); }
  });
  return { show, tabs };
}
