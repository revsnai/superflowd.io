// The workflow files through superflowd's own parser, compiled to WebAssembly (crates/playground-wasm): check,
// templates, a start's input checks. Each call is JSON text in and out; nothing is evaluated.
import init, * as m from '../wasm/superflowd_playground_wasm.js';

let ready = null;

/** Loads the module once: from its URL in a page, or from bytes (`source`) in Node. */
export function load(source) {
  if (!ready) ready = source ? Promise.resolve(m.initSync({ module: source })) : init({ module_or_path: new URL('../wasm/superflowd_playground_wasm_bg.wasm', import.meta.url) });
  return ready;
}

/** The step namespaces the playground's workers serve, as a server's steps.namespaces lists them. */
export const SETTINGS = {
  namespaces: [
    { name: 'hello', namespace: 'com.example.hello' },
    { name: 'recipes', namespace: 'com.example.recipes' },
  ],
  allowed: {},
};

const call = (f, ...args) => JSON.parse(f(...args));

/** files: [{file, text}] → {ok, lines, workflows} | {ok: false, error}. */
export const check = (files, settings = SETTINGS) => call(m.check, JSON.stringify(files), JSON.stringify(settings));

/** Renders every template of value against scope → {ok, value} | {ok: false, error}. */
export const render = (value, scope) => call(m.render, JSON.stringify(value), JSON.stringify(scope));

/** template::text of a value. */
export const text = (value) => call(m.text, JSON.stringify(value)).text;

/** A start's configuration checked for workflow id → {ok, configuration, dropped} | {ok: false, status, error, key}. */
export const startInputs = (files, id, configuration, settings = SETTINGS) =>
  call(m.start_inputs, JSON.stringify(files), JSON.stringify(settings), id, JSON.stringify(configuration));

export const about = () => call(m.about);
