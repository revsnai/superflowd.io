// The playground for another page to embed (the website's landing page): the same platform as the playground page
// (PGlite with superflowd's migrations, the wasm parser, the run loop, the in-page workers), in memory only, nothing
// kept. Loaded with import() when the visitor asks for it, so the page that embeds it stays light until then.
//
//   const pg = await (await import('./playground/js/embed.js')).boot({ status: (text) => ... });
//   const { id } = await pg.engine.start('hello', { name: 'Ada' });
//   pg.on((key) => ...)   // wake-ups: 'events:<run>', 'ended:<run>', ...

import { PGlite } from '../vendor/pglite/index.js';
import { Platform } from './platform.js';
import { loadBundle } from './migrate.js';
import { FILES } from './recipes.js';
import { bus } from './bus.js';
import { what } from './what.js';

export { what };

/** The workflows that keep nothing between runs (the payment recipe's stand-in provider keeps its payments). */
export const STATELESS = ['hello', 'recipe-echo', 'recipe-greet', 'recipe-parallel', 'recipe-order', 'recipe-photos', 'recipe-placement', 'recipe-limits', 'recipe-approval'];

export async function boot({ status = () => {} } = {}) {
  const t0 = performance.now();
  status('Loading PostgreSQL (PGlite 0.6.0) and superflowd’s migrations…');
  const base = new URL('../', import.meta.url);
  const [bundle, files] = await Promise.all([
    loadBundle(new URL('migrations/migrations.json', base)),
    Promise.all(FILES.map(async (f) => ({ file: f, text: await (await fetch(new URL(`recipes/${f}`, base))).text() }))),
  ]);
  const p = await Platform.open({ PGlite, migrations: bundle.list, files });
  await p.start();
  const version = (await p.db.one('SHOW server_version')).server_version;
  p.cold = { ...p.timings, total_ms: performance.now() - t0, version, migrations: bundle.list.length };
  p.on = (fn) => bus.on(fn);
  status(`Ready in ${(p.cold.total_ms / 1000).toFixed(1)} s: PostgreSQL ${version} in your browser, ${bundle.list.length} migrations.`);
  return p;
}
