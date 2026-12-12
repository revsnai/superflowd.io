// The one way into the database: PGlite has one session, so every statement and transaction goes through a single
// queue (single flight). A raw BEGIN shared by two callers would put the second caller's statement inside the first's
// transaction (the spike's "interleaved callers" hazard); here each call waits for the one before it, and a
// transaction is PGlite's own transaction(), whose callback must use only the `tx` it is given.

export class Db {
  constructor(pg) {
    this.pg = pg;
    this.tail = Promise.resolve();
    this.statements = 0;
    this.busyMs = 0;
  }

  /** Runs fn when every call before it has finished. */
  run(fn) {
    const go = async () => {
      const t0 = performance.now();
      try { return await fn(); } finally { this.busyMs += performance.now() - t0; this.statements += 1; }
    };
    const p = this.tail.then(go, go);
    this.tail = p.then(() => {}, () => {});
    return p;
  }

  /** The rows of one statement. */
  rows(sql, params = []) {
    return this.run(() => this.pg.query(sql, params)).then((r) => r.rows, (e) => { throw norm(e, sql); });
  }

  /** The first row, or null. */
  async one(sql, params = []) {
    const r = await this.rows(sql, params);
    return r.length ? r[0] : null;
  }

  /** A script of several statements (the migrations). */
  exec(sql) { return this.run(() => this.pg.exec(sql)).catch((e) => { throw norm(e, sql); }); }

  /** fn(tx) in one transaction: committed when it returns, rolled back when it throws. */
  tx(fn) {
    return this.run(() => this.pg.transaction(async (t) => fn({
      rows: (sql, params = []) => t.query(sql, params).then((r) => r.rows, (e) => { throw norm(e, sql); }),
      exec: (sql) => t.exec(sql),
    }))).catch((e) => { throw norm(e); });
  }

  /** NOTIFY on `channel` calls cb(payload), after the sender's commit. */
  listen(channel, cb) { return this.run(() => this.pg.listen(channel, cb)); }

  /** Writes PGlite's file system out now (IndexedDB with relaxedDurability flushes after it answers). */
  sync() { return this.run(() => (this.pg.syncToFs ? this.pg.syncToFs() : null)); }

  close() { return this.run(() => this.pg.close()); }
}

/** A database error with its SQLSTATE as `code`. */
function norm(e, sql) {
  if (e && e.sqlstate) return e;
  const out = new Error(e && e.message ? e.message : String(e));
  out.code = (e && (e.code || e.sqlState)) || 'JS';
  out.sqlstate = out.code;
  out.detail = e && e.detail;
  if (sql) out.sql = sql.slice(0, 200);
  return out;
}
