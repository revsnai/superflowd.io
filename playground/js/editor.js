// The playground's code editor: a native <textarea> (what the keyboard, the screen reader, undo and the clipboard use)
// over a highlighted copy of its text (js/highlight.js), with line numbers, the current line, matching brackets,
// indentation on Tab and Enter, and markers for problems (a gutter mark, the line tinted, the message at the line's
// end). The textarea's own text is transparent; it and the copy have the same font, size and padding, so its caret and
// selection sit on the copy. Nothing is evaluated and no markup is built from the text (each token goes in through
// textContent). Positions are set through the CSSOM (el.style), which the page's CSP (style-src 'self') allows.
//
//   const ed = new Editor({ value, lang, readOnly, label, onChange(value), onCursor({line, col}) });
//   host.append(ed.el); ed.value = '...'; ed.gotoLine(12); ed.setMarkers([{ line, message, severity }]);

import { tokens, LANG_NAME } from './highlight.js';

const LH = 20;                 // line height, px (css/playground.css: .cm)
const PAD = 8;                 // top padding, px
const TAB = 4;                 // tab stops, columns
const INDENT = { json: '  ', yaml: '  ', javascript: '  ', python: '    ', java: '    ', rust: '    ', go: '\t', text: '  ' };
const PAIRS = { '(': ')', '[': ']', '{': '}' };
const CLOSE = { ')': '(', ']': '[', '}': '{' };
let seq = 0;
const byInput = new WeakMap();           // textarea -> its Editor: one selectionchange listener for every editor
document.addEventListener('selectionchange', () => byInput.get(document.activeElement)?.cursor());

function el(tag, cls, attrs = {}) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

/** The visual column of offset `col` in a line (tabs expanded). */
const visual = (line, col) => {
  let v = 0;
  for (let i = 0; i < col && i < line.length; i++) v = line[i] === '\t' ? v + TAB - (v % TAB) : v + 1;
  return v;
};

export class Editor {
  constructor({ value = '', lang = 'text', readOnly = false, label = 'Code', onChange = () => {}, onCursor = () => {} } = {}) {
    this.id = `cm-${++seq}`;
    this.lang = lang;
    this.onChange = onChange;
    this.onCursor = onCursor;
    this.markers = [];
    this.escaped = false;
    this.el = el('div', `cm${readOnly ? ' ro' : ''}`);
    this.scroll = el('div', 'cm-scroll');
    const lines = el('div', 'cm-lines');
    this.gutter = el('div', 'cm-gutter', { 'aria-hidden': 'true' });
    this.code = el('div', 'cm-code');
    this.cur = el('div', 'cm-curline', { 'aria-hidden': 'true' });
    this.marks = el('div', 'cm-marks', { 'aria-hidden': 'true' });
    this.pre = el('pre', 'cm-hl', { 'aria-hidden': 'true' });
    this.ta = el('textarea', 'cm-input', {
      spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', wrap: 'off', id: this.id,
      'aria-label': label, 'aria-describedby': `${this.id}-help ${this.id}-problems`, 'aria-multiline': 'true',
    });
    if (readOnly) this.ta.readOnly = true;
    this.help = el('span', 'sr', { id: `${this.id}-help` });
    this.help.textContent = `${LANG_NAME[lang] || lang}${readOnly ? ', read only' : ''}. ` +
      (readOnly ? '' : 'Tab indents; press Escape, then Tab, to leave the editor. ') + 'Ctrl+Enter (Cmd+Enter) runs.';
    this.problems = el('span', 'sr', { id: `${this.id}-problems`, 'aria-live': 'polite' });
    this.code.append(this.cur, this.marks, this.pre, this.ta);
    lines.append(this.gutter, this.code);
    this.scroll.append(lines);
    this.el.append(this.scroll, this.help, this.problems);
    this.lineCount = 0;
    this.ta.value = value;
    this.ta.setSelectionRange(0, 0);
    this.wire();
    this.render();
  }

  get value() { return this.ta.value; }

  set value(v) {
    if (v === this.ta.value) return;
    this.ta.value = v;
    this.render();
  }

  focus() { this.ta.focus({ preventScroll: true }); this.cursor(); }

  wire() {
    const ta = this.ta;
    ta.addEventListener('input', () => { this.render(); this.onChange(ta.value); this.cursor(); this.reveal(); });
    for (const ev of ['keyup', 'mouseup', 'focus', 'select']) ta.addEventListener(ev, () => this.cursor());
    byInput.set(ta, this);
    ta.addEventListener('blur', () => this.el.classList.remove('focused'));
    ta.addEventListener('focus', () => this.el.classList.add('focused'));
    ta.addEventListener('scroll', () => { ta.scrollTop = 0; ta.scrollLeft = 0; });   // the outer box scrolls, not the textarea
    ta.addEventListener('keydown', (e) => this.key(e));
    ta.addEventListener('keyup', (e) => { if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End' || e.key.startsWith('Page')) this.reveal(); });
  }

  key(e) {
    const ta = this.ta;
    if (e.key === 'Escape') { this.escaped = true; return; }
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (this.escaped || ta.readOnly) { this.escaped = false; return; }        // leave the editor
      e.preventDefault();
      const ind = INDENT[this.lang] || '  ';
      const { selectionStart: a, selectionEnd: b, value: v } = ta;
      const from = v.lastIndexOf('\n', a - 1) + 1;
      if (a !== b && v.slice(a, b).includes('\n') || e.shiftKey) {             // (out)dent the selected lines
        const to = b > a && v[b - 1] === '\n' ? b - 1 : b;
        const block = v.slice(from, to).split('\n');
        const next = block.map((l) => (e.shiftKey ? l.replace(new RegExp(`^(${ind === '\t' ? '\\t' : ` {1,${ind.length}}`}|\\t)`), '') : ind + l)).join('\n');
        ta.setSelectionRange(from, to);
        this.insert(next);
        ta.setSelectionRange(from, from + next.length);
      } else this.insert(ind);
      return;
    }
    this.escaped = false;
    if (ta.readOnly) return;
    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && !e.isComposing) {
      e.preventDefault();
      const { selectionStart: a, value: v } = ta;
      const line = v.slice(v.lastIndexOf('\n', a - 1) + 1, a);
      let ind = line.match(/^[ \t]*/)[0];
      const before = line.trimEnd();
      const after = v.slice(a, a + 1);
      if (/[{[(]$/.test(before) || (this.lang === 'python' && before.endsWith(':'))) {
        const more = INDENT[this.lang] || '  ';
        if (CLOSE[after] && PAIRS[before.slice(-1)] === after) { this.insert(`\n${ind}${more}\n${ind}`); ta.setSelectionRange(a + 1 + ind.length + more.length, a + 1 + ind.length + more.length); return; }
        ind += more;
      }
      this.insert(`\n${ind}`);
    }
  }

  /** Inserts text at the selection as typing would (the textarea's own undo keeps it). */
  insert(text) {
    const ta = this.ta;
    if (!document.execCommand?.('insertText', false, text)) {
      ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  }

  render() {
    const v = this.ta.value;
    const toks = tokens(v, this.lang);
    const frag = document.createDocumentFragment();
    this.brackets = [];
    let pos = 0;
    for (const [cls, text] of toks) {
      if (cls === 'punc') for (let k = 0; k < text.length; k++) this.brackets.push(pos + k);
      if (cls) { const s = document.createElement('span'); s.className = `t-${cls}`; s.textContent = text; frag.append(s); } else frag.append(text);
      pos += text.length;
    }
    frag.append('\n ');                              // the last line has a height even when it is empty
    this.pre.replaceChildren(frag);
    this.match = null;
    const n = v.split('\n').length;
    if (n !== this.lineCount) {
      this.lineCount = n;
      const g = document.createDocumentFragment();
      for (let i = 1; i <= n; i++) { const d = document.createElement('div'); d.textContent = String(i); g.append(d); }
      this.gutter.replaceChildren(g);
      this.drawMarkers();
    } else this.drawMarkers();
  }

  /** The caret's line and column (1-based), the current line drawn, brackets matched; onCursor told. */
  cursor() {
    const { selectionStart: a, selectionEnd: b, value: v } = this.ta;
    const head = this.ta.selectionDirection === 'backward' ? a : b;
    const line = v.slice(0, head).split('\n').length;
    const col = head - (v.lastIndexOf('\n', head - 1) + 1) + 1;
    this.cur.style.top = `${PAD + (line - 1) * LH}px`;
    this.cur.hidden = a !== b;
    for (const d of this.gutter.querySelectorAll('.on')) d.classList.remove('on');
    this.gutter.children[line - 1]?.classList.add('on');
    this.drawBrackets(head);
    this.pos = { line, col, selected: Math.abs(b - a) };
    this.onCursor(this.pos);
  }

  drawBrackets(head) {
    for (const m of this.marks.querySelectorAll('.cm-br')) m.remove();
    const v = this.ta.value;
    const set = new Set(this.brackets);
    let at = -1;
    if (set.has(head) && (PAIRS[v[head]] || CLOSE[v[head]])) at = head;
    else if (set.has(head - 1) && (PAIRS[v[head - 1]] || CLOSE[v[head - 1]])) at = head - 1;
    if (at < 0) return;
    const other = this.matchOf(at);
    for (const p of other < 0 ? [at] : [at, other]) this.marks.append(this.box(p, 1, other < 0 ? 'cm-br bad' : 'cm-br'));
  }

  matchOf(at) {
    const v = this.ta.value;
    const open = PAIRS[v[at]];
    const list = this.brackets;
    let i = list.indexOf(at);
    let depth = 0;
    const step = open ? 1 : -1;
    for (; i >= 0 && i < list.length; i += step) {
      const c = v[list[i]];
      if ((open ? PAIRS[c] : CLOSE[c])) depth++;
      else if ((open ? CLOSE[c] : PAIRS[c])) depth--;
      if (depth === 0) return (open ? c === open : PAIRS[c] === v[at]) ? list[i] : -1;
    }
    return -1;
  }

  /** A box over n characters from offset p. */
  box(p, n, cls) {
    const v = this.ta.value;
    const start = v.lastIndexOf('\n', p - 1) + 1;
    const lineText = v.slice(start, v.indexOf('\n', p) < 0 ? v.length : v.indexOf('\n', p));
    const line = v.slice(0, p).split('\n').length;
    const b = el('div', cls);
    const x = visual(lineText, p - start);
    b.style.top = `${PAD + (line - 1) * LH}px`;
    b.style.left = `calc(var(--cm-x) + ${x}ch)`;
    b.style.width = `${visual(lineText, p - start + n) - x}ch`;
    return b;
  }

  /** Problems on lines: [{line, message, severity: 'error' | 'warning'}]; a line of 0 marks nothing. */
  setMarkers(list) {
    this.markers = (list || []).filter((m) => m.line > 0);
    this.drawMarkers();
  }

  drawMarkers() {
    for (const m of this.marks.querySelectorAll('.cm-err, .cm-lens')) m.remove();
    for (const d of this.gutter.querySelectorAll('.err, .warn')) d.classList.remove('err', 'warn');
    const lines = this.ta.value.split('\n');
    for (const m of this.markers) {
      const line = Math.min(m.line, lines.length);
      const cls = m.severity === 'warning' ? 'warn' : 'err';
      this.gutter.children[line - 1]?.classList.add(cls);
      const tint = el('div', `cm-err ${cls}`);
      tint.style.top = `${PAD + (line - 1) * LH}px`;
      const lens = el('div', `cm-lens ${cls}`);
      lens.textContent = m.message.split('\n')[0].slice(0, 160);
      lens.style.top = `${PAD + (line - 1) * LH}px`;
      lens.style.left = `calc(var(--cm-x) + ${visual(lines[line - 1] || '', (lines[line - 1] || '').length) + 3}ch)`;
      this.marks.append(tint, lens);
    }
    this.problems.textContent = this.markers.map((m) => `Line ${m.line}: ${m.message.split('\n')[0]}`).join('. ');
  }

  /** Moves the caret to a line (and column), scrolls it into view, and focuses the editor. */
  gotoLine(line, col = 1) {
    const lines = this.ta.value.split('\n');
    const l = Math.max(1, Math.min(line, lines.length));
    let off = 0;
    for (let i = 0; i < l - 1; i++) off += lines[i].length + 1;
    off += Math.min(Math.max(col - 1, 0), lines[l - 1].length);
    this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(off, off);
    this.cursor();
    this.reveal(true);
  }

  /** Scrolls the outer box so that the caret shows (center: in the middle). */
  reveal(center = false) {
    const { line } = this.pos || { line: 1 };
    const s = this.scroll;
    const top = PAD + (line - 1) * LH;
    if (center) s.scrollTop = Math.max(0, top - s.clientHeight / 2);
    else if (top < s.scrollTop) s.scrollTop = top - PAD;
    else if (top + LH > s.scrollTop + s.clientHeight) s.scrollTop = top + LH + PAD - s.clientHeight;
    const v = this.ta.value;
    const head = this.ta.selectionEnd;
    const start = v.lastIndexOf('\n', head - 1) + 1;
    const ch = this.charWidth();
    const x = visual(v.slice(start, head), head - start) * ch + this.gutter.offsetWidth + 12;
    if (x < s.scrollLeft + this.gutter.offsetWidth + 12) s.scrollLeft = Math.max(0, x - this.gutter.offsetWidth - 40);
    else if (x > s.scrollLeft + s.clientWidth - 24) s.scrollLeft = x - s.clientWidth + 48;
  }

  charWidth() {
    if (!this.cw) {
      const probe = el('span', 'cm-probe');
      probe.textContent = '0000000000';
      this.pre.append(probe);
      this.cw = probe.getBoundingClientRect().width / 10 || 8;
      probe.remove();
    }
    return this.cw;
  }
}
