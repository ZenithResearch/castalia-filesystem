// Explicit nonprivate host store. No encrypted snapshot or messaging dependencies.
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  opendirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate as pause } from "node:timers/promises";
import { check, limits, octets } from "./model.mjs";

const profile = Object.freeze({
  ...limits,
  record: 256 * 1024,
  content: 512 * 1024 * 1024,
  staging: 576 * 1024 * 1024,
});
const size = profile.chunk;
const sha = () => createHash("sha256");
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
function privateFile(info) {
  check(
    info?.isFile() &&
      info.uid === process.geteuid() &&
      info.nlink === 1 &&
      !(info.mode & 0o077),
    "unavailable",
  );
}
function readPart(fd, i, n) {
  const part = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const count = readSync(fd, part, got, n - got, i * size + got);
    check(count, "integrity");
    got += count;
  }
  return part;
}
function writeAll(fd, bytes) {
  let pos = 0;
  while (pos < bytes.length) {
    const n = writeSync(fd, bytes, pos, bytes.length - pos);
    check(n, "unavailable");
    pos += n;
  }
}

export function largeStore(path, kind, { nonPrivate } = {}) {
  check(
    nonPrivate === true &&
      typeof path === "string" &&
      path.length > 0 &&
      ["directory", "sqlite"].includes(kind),
    "unavailable",
  );
  const root = resolve(path);
  function acquire(workspace, prefix, opening) {
    const info = stat(root);
    check(
      info?.isDirectory() &&
        info.uid === process.geteuid() &&
        !(info.mode & 0o077),
      "unavailable",
    );
    const path = join(root, "large.db");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const file = stat(path + suffix);
      if (file) privateFile(file);
    }
    if (!stat(path)) {
      check(!opening, "unavailable");
      const empty = opendirSync(root);
      try {
        check(!empty.readSync(), "conflict");
      } finally {
        empty.closeSync();
      }
      closeSync(openSync(path, "wx", 0o600));
    }
    privateFile(stat(path));
    const db = new DatabaseSync(path);
    try {
      check(
        realpathSync(db.prepare("PRAGMA database_list").get().file) ===
          realpathSync(path),
        "unavailable",
      );
      db.exec(
        "PRAGMA locking_mode=EXCLUSIVE; PRAGMA cache_size=-4096; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; BEGIN EXCLUSIVE; COMMIT",
      );
      return connection(db, root, kind, workspace, prefix, opening);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return Object.assign(
    () => {
      check(false, "unavailable");
    },
    {
      create: (workspace, prefix) => acquire(workspace, prefix, false),
      reopen: (workspace) => acquire(workspace, null, true),
    },
  );
}

function connection(db, root, kind, workspace, prefix, opening) {
  const directory = kind === "directory";
  let version = 0,
    closed = false;
  const staging = new Set();
  const writers = new Map();
  function release(temp) {
    const fd = writers.get(temp);
    if (writers.delete(temp)) closeSync(fd);
  }
  const path = (key) => join(root, key);
  function transaction(body) {
    db.exec("BEGIN IMMEDIATE");
    try {
      body();
      db.exec("COMMIT");
      version++;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  db.exec(`
 CREATE TABLE IF NOT EXISTS identity(workspace TEXT,kind TEXT,prefix TEXT,ready INTEGER);
 CREATE TABLE IF NOT EXISTS objects(id TEXT PRIMARY KEY,rev TEXT,meta TEXT,payload BLOB);
 CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY,n INTEGER,sums BLOB);
 CREATE TABLE IF NOT EXISTS pieces(hash TEXT,i INTEGER,data BLOB,PRIMARY KEY(hash,i)) WITHOUT ROWID;
 `);
  const previous = db.prepare("SELECT * FROM identity").get();
  if (opening) {
    check(
      previous?.ready === 1 &&
        previous.workspace === workspace &&
        previous.kind === kind,
      "unavailable",
    );
    prefix = previous.prefix;
  } else {
    check(!previous?.ready, "conflict");
    transaction(() => {
      db.exec(
        "DELETE FROM pieces;DELETE FROM blobs;DELETE FROM objects;DELETE FROM identity",
      );
      db.prepare("INSERT INTO identity VALUES(?,?,?,?)").run(
        workspace,
        kind,
        prefix,
        prefix ? 0 : 1,
      );
    });
  }
  const hasBlob = db.prepare("SELECT 1 FROM blobs WHERE hash=?");
  // Exclusive ownership of this dedicated root includes abandoned staging files.
  const dir = opendirSync(root);
  try {
    for (let entry; (entry = dir.readSync()); ) {
      const key = entry.name;
      if (
        /^stage-[a-f0-9-]{36}$/.test(key) ||
        (/^blob-[a-f0-9]{64}$/.test(key) && !hasBlob.get(key.slice(5)))
      )
        unlinkSync(path(key));
    }
  } finally {
    dir.closeSync();
  }
  const lookup = db.prepare(
    "SELECT meta,payload FROM objects WHERE id=? AND rev IS NOT NULL AND length(payload)<=? AND length(CAST(meta AS BLOB))<=?",
  );
  const exists = db.prepare("SELECT 1 FROM objects WHERE id=?");
  const scan = db.prepare(
    "SELECT id,rev AS revision FROM objects WHERE id>? AND rev IS NOT NULL ORDER BY id LIMIT 128",
  );
  const putRow = db.prepare("INSERT OR REPLACE INTO objects VALUES(?,?,?,?)");
  const putBlob = db.prepare("INSERT INTO blobs VALUES(?,?,?)");
  const putPart = db.prepare("INSERT INTO pieces VALUES(?,?,?)");
  const part = db.prepare(
    "SELECT data FROM pieces WHERE hash=? AND i=? AND length(data)=?",
  );
  const getBlob = db.prepare(
    "SELECT sums FROM blobs WHERE hash=? AND n=? AND length(sums)=?",
  );
  const erase = db.prepare(
    "UPDATE objects SET rev=NULL,meta=NULL,payload=NULL WHERE id=?",
  );
  function cleanup(temp) {
    if (staging.delete(temp)) unlinkSync(temp);
  }
  async function stage(ref, source, guard) {
    const temp = path("stage-" + randomUUID());
    const fd = openSync(temp, "wx", 0o600);
    staging.add(temp);
    writers.set(temp, fd);
    let done = false;
    try {
      const hash = sha();
      let length = 0;
      for await (const value of source) {
        guard();
        const n = octets(value);
        check(n > 0);
        check(n <= size, "limit");
        check(length + n <= ref.length, "integrity");
        const chunk = new Uint8Array(value);
        check(octets(chunk) === n, "integrity");
        writeAll(fd, chunk);
        hash.update(chunk);
        length += n;
        if (length % (16 * size) < n) await pause();
      }
      guard();
      check(
        length === ref.length && hash.digest("hex") === ref.sha256,
        "integrity",
      );
      fsyncSync(fd);
      done = true;
      return { temp, length };
    } finally {
      try {
        release(temp);
      } finally {
        if (!done) cleanup(temp);
      }
    }
  }
  // No OS descriptor survives a yield to an application.
  function resident(key, length, i) {
    const count = Math.min(size, length - i * size);
    if (!directory) return part.get(key, i, count)?.data;
    const name = path("blob-" + key);
    check(stat(name)?.size === length, "integrity");
    const fd = openSync(
      name,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = fstatSync(fd);
      privateFile(info);
      check(info.size === length, "integrity");
      return readPart(fd, i, count);
    } finally {
      closeSync(fd);
    }
  }
  function publish(key, { temp, length }) {
    const fd = openSync(temp, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      check(fstatSync(fd).size === length, "integrity");
      const n = Math.ceil(length / size),
        sums = Buffer.alloc(n * 32),
        whole = sha();
      const present = hasBlob.get(key);
      if (present && directory && !length) resident(key, 0, 0);
      for (let i = 0; i < n; i++) {
        const data = readPart(fd, i, Math.min(size, length - i * size));
        whole.update(data);
        sha()
          .update(data)
          .digest()
          .copy(sums, i * 32);
        if (present) {
          const existing = resident(key, length, i);
          check(existing && data.equals(existing), "integrity");
        } else if (!directory) putPart.run(key, i, data);
      }
      check(whole.digest("hex") === key, "integrity");
      if (present) {
        const prior = getBlob.get(key, length, sums.length);
        check(prior && sums.equals(prior.sums), "integrity");
        return;
      }
      if (directory) {
        renameSync(temp, path("blob-" + key));
        staging.delete(temp);
      }
      putBlob.run(key, length, sums);
    } finally {
      closeSync(fd);
      // Unlink SQLite and duplicate stages before COMMIT so cleanup
      // cannot reject a write that already replaced the durable revision.
      cleanup(temp);
    }
  }
  function open(ref, guard) {
    const { sha256: key, length } = ref,
      n = Math.ceil(length / size);
    check(hasBlob.get(key), "unavailable");
    const index = getBlob.get(key, length, n * 32);
    check(index, "integrity");
    return (async function* () {
      guard();
      if (directory && !length) resident(key, 0, 0);
      function read(i) {
        guard();
        const data = resident(key, length, i);
        check(
          data &&
            sha()
              .update(data)
              .digest()
              .equals(index.sums.subarray(i * 32, i * 32 + 32)),
          "integrity",
        );
        return data;
      }
      const whole = sha();
      for (let i = 0; i < n; i++) {
        whole.update(read(i));
        if (i % 16 === 15) await pause();
      }
      check(whole.digest("hex") === key, "integrity");
      for (let i = 0; i < n; i++) {
        yield new Uint8Array(read(i));
        if (i % 16 === 15) await pause();
      }
      guard();
      return { verified: true, length };
    })();
  }
  return {
    limits: profile,
    creationPrefix: prefix,
    stage,
    stream: open,
    discard: ({ temp }) => cleanup(temp),
    finish: () => transaction(() => db.exec("UPDATE identity SET ready=1")),
    version: () => version,
    has: (key) => !!exists.get(key),
    orderKey: (key) => key,
    get(key) {
      const row = lookup.get(key, profile.record, profile.record + 256);
      return row && { ...JSON.parse(row.meta), payload: row.payload };
    },
    hasContent: (key) => !!hasBlob.get(key),
    *entries() {
      let after = "";
      for (;;) {
        const batch = scan.all(after);
        if (!batch.length) return;
        for (const row of batch) yield { id: row.id, revision: row.revision };
        after = batch.at(-1).id;
      }
    },
    putContent: (key, value) => transaction(() => publish(key, value)),
    put({ payload, ...meta }, staged, stable) {
      transaction(() => {
        for (const pair of staged) publish(...pair);
        putRow.run(meta.id, meta.revision, JSON.stringify(meta), payload);
        stable();
      });
    },
    remove: (key) => transaction(() => erase.run(key)),
    close() {
      if (closed) return;
      closed = true;
      try {
        for (const file of staging) {
          release(file);
          cleanup(file);
        }
      } finally {
        db.close();
      }
    },
  };
}
