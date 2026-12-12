// One step's code in each of the recipes' four languages, cut from the recipes' own worker sources (vendored
// unchanged in recipes/, with their sha256 in vendor/MANIFEST): the step's function and what it uses from its file
// (its input and output types, constants, helpers), in the file's order. The Python and Go cuts get the imports they
// use and run as they are in the browser (js/langs.js); the Java and Rust cuts are shown for reference.
//
//   stepCode(lang, source, step)  -> the text, or null when the file has no such step
//
// Each language's top-level declarations are found by their own lexical rules: Python by indentation, Go and Rust by
// braces at column 0, Java by the members of the class (4 spaces in). Strings and comments are blanked before
// braces are counted.

export const FILES = {
  recipes: { python: 'worker.py', go: 'worker.go', java: 'Recipes.java', rust: 'recipes-worker.rs' },
  hello: { python: 'hello-worker.py', go: 'hello-worker.go', java: 'HelloSteps.java', rust: 'hello-worker.rs' },
};
export const ORIGIN = {
  recipes: { python: 'examples/recipes/python/worker.py', go: 'examples/recipes/go/main.go',
    java: 'examples/recipes/java/src/main/java/com/example/recipes/Recipes.java', rust: 'examples/recipes/rust/src/main.rs' },
  hello: { python: 'examples/hello/python/worker.py', go: 'examples/hello/go/main.go',
    java: 'examples/hello/java/src/main/java/com/example/hello/HelloSteps.java', rust: 'examples/hello/rust/src/main.rs' },
};

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const snake = (s) => s.replace(/-/g, '_');
const idents = (text) => new Set(text.match(/[A-Za-z_]\w*/g) || []);

/** Blanks strings, chars and comments (C-like languages), so braces can be counted. */
function blank(line, state) {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (state.block) { if (c === '*' && line[i + 1] === '/') { state.block = false; i++; } out += ' '; continue; }
    if (state.raw) { if (c === '`') state.raw = false; out += ' '; continue; }
    if (c === '/' && line[i + 1] === '/') break;
    if (c === '/' && line[i + 1] === '*') { state.block = true; i++; out += ' '; continue; }
    if (c === '`') { state.raw = true; out += ' '; continue; }
    if (c === '"' || (c === "'" && /'(\\.|[^\\'])'/.test(line.slice(i, i + 4)))) {
      const q = c; i++;
      while (i < line.length && line[i] !== q) { if (line[i] === '\\') i++; i++; }
      out += ' '; continue;
    }
    out += c;
  }
  return out;
}

function depthOf(line, state) {
  const b = blank(line, state);
  return (b.match(/[{(\[]/g) || []).length - (b.match(/[})\]]/g) || []).length;
}

/** C-like declarations: they start at the given indent (with their comments and attributes above), end at depth 0. */
function cDecls(source, indent, starts) {
  const lines = source.split('\n');
  const out = [];
  const state = {};
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.startsWith(indent) || /^\s/.test(l.slice(indent.length)) || !starts.test(l.slice(indent.length))) { depthOf(l, state); continue; }
    let a = i;                                        // comments, attributes and annotations right above
    while (a > 0 && /^\s*(\/\/|\/\*\*|\*|#\[|@)/.test(lines[a - 1]) && !/^\s*\/\/ -{5,}/.test(lines[a - 1])) a--;
    let d = 0;
    let j = i;
    for (; j < lines.length; j++) {
      d += depthOf(lines[j], state);
      if (d <= 0 && (j > i || !/[{(\[,]\s*$/.test(blank(lines[j], {})))) break;
    }
    out.push({ text: lines.slice(a, j + 1).join('\n'), head: lines.slice(a, i + 1).join('\n'), line: l });
    i = j;
  }
  return out;
}

function pyDecls(source) {
  const lines = source.split('\n');
  const out = [];
  let inDoc = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const tq = (l.match(/"""/g) || []).length;
    if (inDoc) { if (tq % 2) inDoc = false; continue; }
    if (/^"""/.test(l)) { if (tq % 2) inDoc = true; continue; }
    if (!l || /^\s/.test(l) || l.startsWith('#') || /^(import|from|if __name__)\b/.test(l)) continue;
    let a = i;
    while (a > 0 && lines[a - 1].startsWith('#') && !/^# -{5,}/.test(lines[a - 1])) a--;
    let j = i;
    while (/^@/.test(lines[j])) j++;                     // decorators, then the def or class
    let end = j;
    for (let k = j + 1; k < lines.length; k++) {
      if (/^\s+\S/.test(lines[k]) || /^[)\]}]/.test(lines[k])) end = k;
      else if (lines[k].trim() === '') continue;
      else break;
    }
    out.push({ text: lines.slice(a, end + 1).join('\n'), head: lines.slice(i, j + 1).join('\n'), line: lines[j] });
    i = end;
  }
  return out;
}

const NAMES = {
  python: (d) => (d.line.match(/^(?:async\s+def|def|class)\s+(\w+)/) || d.line.match(/^(\w+)\s*[:=]/) || [])[1],
  go: (d) => (d.line.match(/^(?:func|type|var|const)\s+(\w+)/) || [])[1],
  java: (d) => (d.line.match(/\b(?:record|class|interface|enum)\s+(\w+)/) || d.line.match(/^[^(=]*?(\w+)\s*=/) || d.line.match(/(\w+)\s*\(/) || [])[1],
  rust: (d) => (d.line.match(/^(?:pub\s+)?(?:fn|struct|enum|static|const|type|trait)\s+(\w+)/) || [])[1],
};

function declsOf(lang, source) {
  const ds = lang === 'python' ? pyDecls(source)
    : lang === 'go' ? cDecls(source, '', /^(func|type|var|const)\s/)
      : lang === 'java' ? cDecls(source, '    ', /^(public|private|protected|static|final|record)\s/)
        : cDecls(source, '', /^(pub\s+)?(fn|struct|enum|static|const|type|trait|impl)\s/);
  for (const d of ds) {
    d.name = NAMES[lang](d);
    const act = d.text.match(/(?:@app\.activity\(|@Activity\(name = )"([\w-]+)"/);
    if (act) d.activity = act[1];
  }
  return ds;
}

/** The decls the root uses, transitively, in the file's order. */
function closure(ds, root) {
  const keep = new Set([root]);
  const todo = [root];
  while (todo.length) {
    const used = idents(todo.pop().text);
    for (const d of ds) if (d.name && !keep.has(d) && used.has(d.name) && d !== root) { keep.add(d); todo.push(d); }
  }
  return ds.filter((d) => keep.has(d));
}

/** The step registered inline (hello's Go and Rust workers register closures): a decl of its own. */
function inlineStep(lang, source, step) {
  const lines = source.split('\n');
  const at = lang === 'go'
    ? lines.findIndex((l, i) => /sdk\.Register\(app/.test(l) && lines.slice(i, i + 3).join('\n').includes(`Name: "${step}"`))
    : lines.findIndex((l) => l.includes(`app.step("${step}"`));
  if (at < 0) return null;
  let d = 0;
  let j = at;
  const state = {};
  for (; j < lines.length; j++) { d += depthOf(lines[j], state); if (d <= 0) break; }
  const text = lines.slice(at, j + 1).join('\n');
  if (lang === 'rust') return { text: text.replace(/^\s{4}/gm, ''), line: text };
  // Go: its Run closure, as a function of its own: func name(params) (results) { body }
  const m = text.match(/Run:\s*func\(([^)]*)\)\s*\(([^)]*)\)\s*\{\n([\s\S]*)\n\t*\},\n\t*\}\)\s*$/);
  if (!m) return null;
  const body = m[3].split('\n').map((l) => l.replace(/^\t\t/, '')).join('\n');
  const params = m[1].replace(/^_\s/, 'ctx ');
  return { text: `func ${camel(step)}(${params}) (${m[2]}) {\n${body}\n}`, line: `func ${camel(step)}(` };
}

function imports(lang, source) {
  if (lang === 'go') {
    const block = source.match(/^import \(\n([\s\S]*?)\n\)/m);
    return (block ? block[1].split('\n') : []).map((l) => l.trim()).filter(Boolean)
      .map((l) => { const p = l.replace(/"/g, ''); return { path: p, alias: p.split('/').pop() }; });
  }
  return source.split('\n').filter((l) => /^(import |from \S+ import )/.test(l));
}

/** One step's code in one language (python, go, java, rust), or null. */
export function stepCode(lang, source, step) {
  if (!source) return null;
  const ds = declsOf(lang, source);
  const fn = lang === 'python' ? ds.find((d) => d.activity === step)
    : lang === 'go' ? ds.find((d) => d.name === camel(step) && /^func /.test(d.line))
      : lang === 'java' ? ds.find((d) => d.activity === step) || ds.find((d) => d.name === camel(step) && /\(/.test(d.line))
        : ds.find((d) => d.name === snake(step) && /\bfn\s/.test(d.line));
  let root = fn;
  if (!root && (lang === 'go' || lang === 'rust')) root = inlineStep(lang, source, step);
  if (!root) return null;
  const all = fn ? ds : [...ds, root];
  const body = closure(all, root).map((d) => d.text).join('\n\n');
  if (lang === 'go') {
    const used = imports('go', source).filter((im) => new RegExp(`\\b${im.alias}\\.`).test(body));
    return `package main\n\nimport (\n${used.map((im) => `\t"${im.path}"`).join('\n')}\n)\n\n${body}\n`;
  }
  if (lang === 'python') {
    const words = idents(body);
    const heads = [];
    for (const l of imports('python', source)) {
      if (l.startsWith('from __future__')) { heads.push(l); continue; }
      const m = l.match(/^from (\S+) import (.*)$/);
      if (m) {
        const names = m[2].split(',').map((x) => x.trim()).filter((x) => words.has(x));
        if (names.length) heads.push(`from ${m[1]} import ${names.join(', ')}`);
      } else {
        const mod = l.replace(/^import /, '').trim();
        if (words.has(mod)) heads.push(l);
      }
    }
    return `${heads.join('\n')}\n\n${body}\n`;
  }
  return `${body}\n`;
}
