// Host-only immutable Files v2 ciphertext. See docs/E5-STORES.md.
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { octets } from "../model.mjs";

const maxPart = 65536;
const maxParts = 2048 + 2;
const stageName = /^\.e5-[a-f0-9-]{36}(?:-journal)?$/;
const info = (path) => lstatSync(path, { throwIfNoEntry: false });
function unavailable() {
  return new Error("Files packet unavailable");
}
function requireValid(ok) {
  if (!ok) throw unavailable();
}
function hash(value) {
  requireValid(typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
  return value;
}
function privateEntry(stat, folder = false) {
  requireValid(
    stat &&
      (folder ? stat.isDirectory() : stat.isFile()) &&
      stat.uid === process.geteuid() &&
      !(stat.mode & 0o077),
  );
}
function lengthBytes(n) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}

function syncFile(path) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function writeAll(fd, data) {
  for (let i = 0; i < data.length; ) {
    const n = writeSync(fd, data, i, data.length - i);
    requireValid(n > 0);
    i += n;
  }
}

function* fileParts(path) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    privateEntry(stat);
    requireValid(stat.size <= maxParts * (maxPart + 4));
    let position = 0;
    function take(n) {
      requireValid(n > 0 && n <= maxPart && position + n <= stat.size);
      const b = Buffer.alloc(n);
      for (let i = 0; i < n; ) {
        const count = readSync(fd, b, i, n - i, position + i);
        requireValid(count > 0);
        i += count;
      }
      position += n;
      return b;
    }
    while (position < stat.size) yield take(take(4).readUInt32BE());
    requireValid(fstatSync(fd).size === stat.size);
  } finally {
    closeSync(fd);
  }
}

// A slot consists of a single closed database. Never publish a WAL or
// leave a journal for a consumer to apply implicitly during a read.
function isolated(path) {
  for (const suffix of ["-wal", "-shm", "-journal"])
    requireValid(!info(path + suffix));
}
function database(path, readOnly) {
  isolated(path);
  const db = new DatabaseSync(path, { readOnly });
  try {
    requireValid(
      realpathSync(db.prepare("PRAGMA database_list").get().file) ===
        realpathSync(path),
    );
    db.exec(
      "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-1024; PRAGMA mmap_size=0",
    );
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
function* sqlParts(path) {
  const db = database(path, true);
  try {
    let next = 1;
    for (const row of db
      .prepare(
        "SELECT n, CASE WHEN typeof(b)='blob' AND length(b) BETWEEN 1 AND 65536 THEN b END b FROM parts ORDER BY n",
      )
      .iterate()) {
      requireValid(row.n === next++ && row.b);
      yield Buffer.from(row.b.buffer, row.b.byteOffset, row.b.byteLength);
    }
  } finally {
    db.close();
  }
}
async function stage(path, sql, opened, produce) {
  const fd = openSync(path, "wx", 0o600);
  opened();
  if (!sql) {
    try {
      const expected = await produce((b) => {
        writeAll(fd, lengthBytes(b.length));
        writeAll(fd, b);
      });
      fsyncSync(fd);
      return expected;
    } finally {
      closeSync(fd);
    }
  }
  closeSync(fd);
  const db = database(path, false);
  try {
    db.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE parts(n INTEGER PRIMARY KEY,b BLOB NOT NULL) STRICT",
    );
    const put = db.prepare("INSERT INTO parts(b) VALUES(?)");
    const expected = await produce((b) => put.run(b));
    db.exec("COMMIT");
    return expected;
  } finally {
    db.close();
  }
}

export function packetStore(root, kind) {
  const sql = kind === "sqlite";
  try {
    requireValid(
      (sql || kind === "directory") &&
        typeof root === "string" &&
        root.length > 0,
    );
    root = resolve(root);
    privateEntry(info(root), true);
  } catch {
    throw unavailable();
  }
  function destination(slot) {
    privateEntry(info(root), true);
    return join(root, hash(slot));
  }
  function* read(path) {
    const stat = info(path);
    privateEntry(stat);
    requireValid(stat.size <= 160 * 1024 * 1024);
    let count = 0,
      previous,
      last;
    for (const b of sql ? sqlParts(path) : fileParts(path)) {
      requireValid(++count <= maxParts);
      if (count === 1) requireValid(b.length <= 4096);
      // With the current part present, all ciphertext at least two
      // positions behind it must be full. Never release a short manifest.
      if (count >= 4) requireValid(previous === maxPart);
      if (count >= 2 && count <= 17) requireValid(b.length === maxPart);
      previous = last;
      last = b.length;
      yield b;
    }
    requireValid(count >= 18 && last === 16);
  }
  function verify(path, expected) {
    const receipt = createHash("sha256");
    for (const b of read(path)) receipt.update(lengthBytes(b.length)).update(b);
    requireValid(receipt.digest("hex") === expected);
  }
  function* parts(slot) {
    try {
      yield* read(destination(slot));
    } catch {
      throw unavailable();
    }
  }
  async function write(slot, emit, prepare) {
    try {
      const target = destination(slot),
        path = join(root, ".e5-" + randomUUID());
      let owned = false;
      try {
        const expected = await stage(
          path,
          sql,
          () => {
            owned = true;
          },
          async (append) => {
            let count = 0,
              active = true;
            try {
              return hash(
                await emit((value) => {
                  requireValid(active && ++count <= maxParts);
                  const n = octets(value);
                  requireValid(n > 0 && n <= maxPart);
                  const b = Buffer.from(new Uint8Array(value).buffer);
                  requireValid(b.length === n);
                  append(b);
                }),
              );
            } finally {
              active = false;
            }
          },
        );
        verify(path, expected);
        if (sql) isolated(target);
        const existing = info(target);
        if (existing) verify(target, expected);
        // A synchronous receipt and final authorization fence precede publication.
        requireValid(prepare() === undefined);
        if (!existing) {
          try {
            linkSync(path, target);
          } catch (err) {
            if (err.code !== "EEXIST") throw err;
            verify(target, expected);
          }
        }
        syncFile(root);
        return expected;
      } finally {
        if (owned) unlinkSync(path);
      }
    } catch {
      throw unavailable();
    }
  }
  // Explicit offline operation only. A process may still be staging until
  // its host confirms all work against this root has stopped.
  function cleanup() {
    try {
      privateEntry(info(root), true);
      const dir = opendirSync(root);
      try {
        let item;
        while ((item = dir.readSync())) {
          if (stageName.test(item.name)) {
            const path = join(root, item.name);
            privateEntry(info(path));
            unlinkSync(path);
          }
        }
      } finally {
        dir.closeSync();
      }
    } catch {
      throw unavailable();
    }
  }
  return Object.freeze({ write, parts, cleanup });
}
