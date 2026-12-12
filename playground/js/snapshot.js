// Keeping the playground's database across a reload of this tab.
//
// - sessionStorage (the default): a logical snapshot, the rows of every wf table as JSON plus the sequences, gzipped
//   (CompressionStream) and base64'd, as the spike measured it (about 2.4 KB a 10-event run; 5.24 M characters fit).
//   It is restored into a freshly migrated database with session_replication_role = replica, then the open runs are
//   resumed. sessionStorage belongs to this tab only: another tab, or this one after it is closed, starts empty.
// - IndexedDB (an option): PGlite's own idb:// file system with relaxedDurability; it outlives the tab, in this
//   browser only.

const KEY = 'superflowd-playground/snapshot';
export const SESSION_CAPACITY = 5241856;

const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const pipe = async (u8, stream) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(stream)).arrayBuffer());

async function tables(db) {
  return (await db.rows(`SELECT c.oid::regclass::text AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'wf' AND c.relkind IN ('r','p') AND NOT c.relispartition ORDER BY 1`)).map((r) => r.t);
}

/** The logical snapshot: {tables: {name: json text}, sequences: {name: last_value}}. */
export async function dump(db) {
  const snap = { version: 1, at: new Date().toISOString(), tables: {}, sequences: {} };
  for (const t of await tables(db)) {
    const r = await db.one(`SELECT coalesce(json_agg(x), '[]'::json)::text AS j, count(*)::int AS n FROM ${t} x`);
    if (r.n) snap.tables[t] = r.j;
  }
  for (const s of await db.rows(`SELECT schemaname || '.' || sequencename AS s, last_value FROM pg_sequences WHERE schemaname = 'wf' AND last_value IS NOT NULL`)) {
    snap.sequences[s.s] = Number(s.last_value);
  }
  return snap;
}

/** Saves the snapshot in sessionStorage; answers its size in characters, or throws (QuotaExceededError). */
export async function pack(db) {
  const raw = new TextEncoder().encode(JSON.stringify(await dump(db)));
  return { raw, text: b64(await pipe(raw, new CompressionStream('gzip'))) };
}

export async function save(db) {
  const { raw, text } = await pack(db);
  sessionStorage.setItem(KEY, text);
  return { chars: text.length, raw: raw.length, share: text.length / SESSION_CAPACITY };
}

export function stored() {
  try { return sessionStorage.getItem(KEY); } catch { return null; }
}

export function clear() {
  try { sessionStorage.removeItem(KEY); } catch { /* storage refused */ }
}

/** Loads a snapshot's rows into a freshly migrated database (every wf table emptied first). */
export async function restore(db, text) {
  const snap = JSON.parse(new TextDecoder().decode(await pipe(unb64(text), new DecompressionStream('gzip'))));
  const names = await tables(db);
  await db.tx(async (tx) => {
    await tx.rows(`SET LOCAL session_replication_role = replica`);
    for (const t of names) await tx.rows(`DELETE FROM ${t}`);
    const events = snap.tables['wf.events'];
    if (events) {
      for (const d of new Set(JSON.parse(events).map((e) => String(e.created_on).slice(0, 7)))) {
        await tx.rows('SELECT wf.ensure_events_partition($1::text::date)', [`${d}-01`]);
      }
    }
    for (const [t, j] of Object.entries(snap.tables)) {
      if (!names.includes(t)) continue;
      // every stored column but the generated ones; identity columns keep their values (OVERRIDING SYSTEM VALUE)
      const cols = (await tx.rows(`SELECT quote_ident(attname) AS c FROM pg_attribute WHERE attrelid = $1::regclass
          AND attnum > 0 AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`, [t])).map((r) => r.c).join(', ');
      await tx.rows(`INSERT INTO ${t} (${cols}) OVERRIDING SYSTEM VALUE SELECT ${cols} FROM json_populate_recordset(NULL::${t}, $1::json)`, [j]);
    }
    for (const [s, v] of Object.entries(snap.sequences)) await tx.rows('SELECT setval($1::regclass, $2::bigint)', [s, v]);
  });
  return snap;
}

/** The IndexedDB database PGlite keeps an idb:// data directory in. */
export const IDB_NAME = 'superflowd-playground';
export function deleteIndexedDb() {
  return new Promise((r) => {
    try {
      const q = indexedDB.deleteDatabase(`/pglite/${IDB_NAME}`);
      q.onsuccess = q.onerror = q.onblocked = () => r();
    } catch { r(); }
  });
}
