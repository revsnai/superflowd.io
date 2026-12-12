// Syntax highlighting for the playground's editor (js/editor.js): a small lexer per language (JSON, YAML, Python, Go,
// JavaScript, Java, Rust). Each answers the text as [class, text] tokens that cover it exactly, in order; the editor
// puts each token in a <span> through textContent (no markup is built from the text). The lexers only colour: the
// parser (WebAssembly) and the interpreters decide what is valid.

const words = (s) => new Set(s.split(' '));

const KW = {
  python: words('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case'),
  go: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'),
  javascript: words('async await break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new of return static super switch this throw try typeof var void while with yield'),
  java: words('abstract assert break case catch class continue default do else enum extends final finally for if implements import instanceof interface native new package private protected public record return static super switch synchronized this throw throws try var void volatile while yield'),
  rust: words('as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while'),
};
const LIT = {
  python: words('self cls'),
  go: words('nil true false iota'),
  javascript: words('true false null undefined NaN Infinity'),
  java: words('true false null'),
  rust: words('true false Some None Ok Err'),
};
const TYPES = {
  go: words('bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any'),
  java: words('boolean byte char double float int long short String Object Map List'),
  rust: words('bool char f32 f64 i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize str String Vec Option Result Box'),
  python: words('int str float bool list dict tuple set bytes object'),
  javascript: words(''),
};

/** Lexer rules, tried in order at each position: [class or a function of the match, sticky regex]. */
const C_COMMENTS = [['com', /\/\/[^\n]*/y], ['com', /\/\*[\s\S]*?(?:\*\/|$)/y]];
const NUM = ['num', /(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z\d]*/y];
const PUNC = ['punc', /[{}()[\]]/y];
const OP = ['op', /[=!<>+\-*/%&|^~?:;,.@#]+/y];

function ident(lang) {
  return [(m, text, end) => {
    const w = m[0];
    if (KW[lang].has(w)) return 'kw';
    if (LIT[lang].has(w)) return 'lit';
    if (TYPES[lang].has(w)) return 'type';
    if (/^\s*\(/.test(text.slice(end, end + 8))) return 'fn';
    if (/^[A-Z]/.test(w)) return 'type';
    return 'id';
  }, /[A-Za-z_$][\w$]*/y];
}

const RULES = {
  json: [
    [(m, text, end) => (/^\s*:/.test(text.slice(end, end + 40)) ? 'key' : 'str'), /"(?:[^"\\\n]|\\.)*"?/y],
    ['lit', /\b(?:true|false|null)\b/y],
    ['num', /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y],
    PUNC, ['op', /[:,]/y],
  ],
  yaml: [
    ['com', /#[^\n]*/y],
    ['key', /[\w.-]+(?=:)/y],
    ['str', /"(?:[^"\\\n]|\\.)*"?|'[^'\n]*'?/y],
    ['lit', /\b(?:true|false|null)\b/y],
    NUM, ['op', /[:\-[\]{},]/y],
  ],
  python: [
    ['com', /#[^\n]*/y],
    ['str', /[rRbBuUfF]{0,2}(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$))/y],
    ['str', /[rRbBuUfF]{0,2}(?:"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?)/y],
    ['attr', /@[\w.]+/y],
    NUM, ident('python'), PUNC, OP,
  ],
  go: [
    ...C_COMMENTS,
    ['str', /`[^`]*`?|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?/y],
    NUM, ident('go'), PUNC, OP,
  ],
  javascript: [
    ...C_COMMENTS,
    ['str', /`(?:[^`\\]|\\[\s\S])*`?|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?/y],
    NUM, ident('javascript'), PUNC, OP,
  ],
  java: [
    ...C_COMMENTS,
    ['str', /"""[\s\S]*?(?:"""|$)|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?/y],
    ['attr', /@\w+/y],
    NUM, ident('java'), PUNC, OP,
  ],
  rust: [
    ...C_COMMENTS,
    ['str', /r#*"[\s\S]*?"#*|b?"(?:[^"\\]|\\[\s\S])*"?|b?'(?:[^'\\\n]|\\.)'/y],
    ['lit', /'[a-z_]\w*/y],                    // a lifetime
    ['attr', /#!?\[[^\]\n]*\]?/y],
    ['fn', /[a-z_]\w*!/y],                     // a macro
    NUM, ident('rust'), PUNC, OP,
  ],
  text: [],
};

/** The tokens of text in lang: [[class, text], ...]; plain text has class ''. Strings in JSON show their {{templates}}. */
export function tokens(text, lang) {
  const rules = RULES[lang] || RULES.text;
  const out = [];
  let plain = '';
  let i = 0;
  const flush = () => { if (plain) { out.push(['', plain]); plain = ''; } };
  outer: while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n') { plain += c; i++; continue; }
    for (const [cls, rx] of rules) {
      rx.lastIndex = i;
      const m = rx.exec(text);
      if (m && m[0].length) {
        flush();
        const end = i + m[0].length;
        const k = typeof cls === 'function' ? cls(m, text, end) : cls;
        if (lang === 'json' && k === 'str' && m[0].includes('{{')) templates(m[0], out);
        else out.push([k === 'id' ? '' : k, m[0]]);
        i = end;
        continue outer;
      }
    }
    plain += c;
    i++;
  }
  flush();
  return out;
}

function templates(s, out) {
  let rest = s;
  for (;;) {
    const a = rest.indexOf('{{');
    const b = a < 0 ? -1 : rest.indexOf('}}', a);
    if (a < 0 || b < 0) { out.push(['str', rest]); return; }
    if (a) out.push(['str', rest.slice(0, a)]);
    out.push(['tpl', rest.slice(a, b + 2)]);
    rest = rest.slice(b + 2);
    if (!rest) return;
  }
}

/** The language of a file name. */
export function langOf(name) {
  const ext = name.split('.').pop();
  return { json: 'json', yaml: 'yaml', yml: 'yaml', py: 'python', go: 'go', js: 'javascript', java: 'java', rs: 'rust' }[ext] || 'text';
}

export const LANG_NAME = { json: 'JSON', yaml: 'YAML', python: 'Python', go: 'Go', javascript: 'JavaScript', java: 'Java', rust: 'Rust', text: 'Plain text' };
