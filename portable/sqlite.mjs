import { DatabaseSync } from "node:sqlite";

// Disposable independent backend. No persistent database format commitment.
export function sqlite() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA temp_store = MEMORY;
    CREATE TABLE objects(id TEXT PRIMARY KEY, rev TEXT, metadata TEXT, payload BLOB);
    CREATE TABLE content(hash TEXT PRIMARY KEY, bytes BLOB);
  `);
  const find = db.prepare(
    "SELECT metadata,payload FROM objects WHERE id=? AND rev IS NOT NULL",
  );
  const exists = db.prepare("SELECT 1 FROM objects WHERE id=?");
  const present = db.prepare("SELECT 1 FROM content WHERE hash=?");
  const read = db.prepare("SELECT bytes FROM content WHERE hash=?");
  const store = db.prepare("INSERT OR IGNORE INTO content VALUES(?,?)");
  const write = db.prepare("INSERT OR REPLACE INTO objects VALUES(?,?,?,?)");
  const erase = db.prepare(
    "UPDATE objects SET rev=NULL,metadata=NULL,payload=NULL WHERE id=?",
  );
  const changes = db.prepare("SELECT total_changes() AS n");
  return {
    version: () => changes.get().n,
    // The ASCII ID grammar sorts identically under SQLite BINARY and JS.
    orderKey: (key) => key,
    has: (key) => Boolean(exists.get(key)),
    get(key) {
      const row = find.get(key);
      return row && { ...JSON.parse(row.metadata), payload: row.payload };
    },
    hasContent: (hash) => Boolean(present.get(hash)),
    bytes: (hash) => read.get(hash)?.bytes,
    *entries() {
      let after = "";
      // Keyset iteration avoids a live statement between page requests.
      const page = db.prepare(
        "SELECT id,rev AS revision FROM objects WHERE id>? AND rev IS NOT NULL ORDER BY id LIMIT 128",
      );
      for (;;) {
        const rows = page.all(after);
        if (!rows.length) return;
        for (const row of rows) yield { id: row.id, revision: row.revision };
        after = rows.at(-1).id;
      }
    },
    // Used only on the unpublished transfer destination.
    putContent(hash, bytes) {
      store.run(hash, bytes);
    },
    put(item, staged) {
      const { payload, ...meta } = item;
      db.exec("BEGIN");
      try {
        for (const pair of staged) store.run(...pair);
        write.run(meta.id, meta.revision, JSON.stringify(meta), payload);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    remove(key) {
      erase.run(key);
    },
    close() {
      db.close();
    },
  };
}
