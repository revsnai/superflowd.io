// superflowd migrate, as v1's Migrator does it: public.schema_migrations, the advisory lock "migrat", as a superuser
// the roles the bundle needs made when missing (checkQueueRoles), then each pending file in version order in its own
// transaction, recorded by file name. The playground's bundle is one file: superflowd v1's schema reduced to what the
// playground uses (tools/27-reduce-schema.py; its sources' sha256 in playground/migrations/MANIFEST). A database that
// already has every v1 migration it was derived from (one kept in IndexedDB by an earlier playground) has it all.

const LOCK = 0x6d6967726174;

export async function migrate(db, list, log = () => {}) {
  await db.exec('CREATE TABLE IF NOT EXISTS public.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  await db.exec(`SELECT pg_advisory_lock(${LOCK})`);
  try {
    const done = new Set((await db.rows('SELECT version FROM public.schema_migrations')).map((r) => r.version));
    const covered = (m) => Array.isArray(m.replaces) && m.replaces.length > 0 && m.replaces.every((f) => done.has(f));
    const pending = list.filter((m) => !done.has(m.file) && !covered(m)).sort((a, b) => a.version - b.version);
    const su = (await db.one('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rolsuper;
    const roles = [...new Set(pending.flatMap((m) => m.roles || (m.version === 1001 ? ['wf_queue', 'wf_matcher'] : [])))];
    if (su) {
      for (const role of roles) {
        if (!/^[a-z_]+$/.test(role)) throw new Error(`not a role name: ${role}`);
        await db.exec(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
      }
    }
    for (const m of pending) {
      const t0 = performance.now();
      try {
        await db.tx(async (tx) => {
          await tx.exec(m.sql);
          await tx.rows('INSERT INTO public.schema_migrations (version) VALUES ($1)', [m.file]);
        });
      } catch (e) {
        throw new Error(`${m.file} failed, nothing of it applied: ${e.message}`);
      }
      log(`applying ${m.file} (${(performance.now() - t0).toFixed(0)} ms)`);
    }
    return pending.length;
  } finally {
    await db.exec(`SELECT pg_advisory_unlock(${LOCK})`);
  }
}

/** sha256 of a text, hex (WebCrypto). */
export async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The vendored bundle, each file checked against its recorded sha256 before it is applied. */
export async function loadBundle(url) {
  const b = await (await fetch(url)).json();
  for (const m of b.list) {
    if (await sha256(m.sql) !== m.sha256) throw new Error(`${m.file}: its sha256 is not the vendored one`);
  }
  return b;
}
