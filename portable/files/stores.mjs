import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  openSync,
  closeSync,
  writeFileSync,
  fsyncSync,
  linkSync,
  unlinkSync,
  fstatSync,
  lstatSync,
  realpathSync,
  readSync,
  constants,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { check, digest } from "../model.mjs";
import { packageLimit } from "./seal.mjs";

function key(slot) {
  check(typeof slot === "string" && /^[a-f0-9]{64}$/.test(slot));
  return slot;
}

function publishOnce(read, insert) {
  return (slot, data, guard) => {
    key(slot);
    check(data instanceof Uint8Array && data.length <= packageLimit, "limit");
    try {
      insert(slot, data, guard);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      guard();
      check(digest(read(slot)) === digest(data), "conflict");
    }
  };
}

// The host owns and isolates the path for the full lifetime of the store.
// These checks catch misconfiguration, not concurrent pathname replacement.
function privatePath(stat, folder = false) {
  check(
    typeof process.geteuid === "function" &&
      stat.uid === process.geteuid() &&
      (stat.mode & 0o077) === 0 &&
      (folder ? stat.isDirectory() : stat.isFile()),
    "unavailable",
  );
}

// A trusted private, pre-existing directory on a local POSIX filesystem.
export function directory(root) {
  root = resolve(root);
  privatePath(lstatSync(root), true);
  function read(slot) {
    const fd = openSync(
      join(root, key(slot)),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      privatePath(stat);
      const { size } = stat;
      check(size <= packageLimit, "limit");
      const out = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        const n = readSync(fd, out, offset, size - offset, null);
        check(n > 0, "integrity");
        offset += n;
      }
      check(fstatSync(fd).size === size, "integrity");
      return out;
    } finally {
      closeSync(fd);
    }
  }
  function insert(slot, data, guard) {
    const temp = join(root, ".pending-" + randomUUID());
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      guard();
      linkSync(temp, join(root, slot));
      const dir = openSync(root, "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } finally {
      unlinkSync(temp);
    }
  }
  return { read, publish: publishOnce(read, insert), close() {} };
}

function checkSidecars(path) {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (stat) privatePath(stat);
  }
}

export function database(path) {
  check(
    typeof path === "string" &&
      path.length > 0 &&
      path !== ":memory:" &&
      !/^file:/i.test(path) &&
      !path.includes("\0"),
    "unavailable",
  );
  path = resolve(path);
  privatePath(lstatSync(dirname(path)), true);
  checkSidecars(path);
  if (!lstatSync(path, { throwIfNoEntry: false }))
    closeSync(openSync(path, "wx", 0o600));
  const stat = lstatSync(path);
  privatePath(stat);
  check(stat.nlink === 1, "unavailable");
  const db = new DatabaseSync(path);
  try {
    const main = db
      .prepare("PRAGMA database_list")
      .all()
      .find((row) => row.name === "main");
    check(
      main?.file && realpathSync(main.file) === realpathSync(path),
      "unavailable",
    );
    db.exec(`PRAGMA temp_store=MEMORY;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS snapshots(slot TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT;`);
    const get = db.prepare(
      "SELECT data FROM snapshots WHERE slot=? AND length(data)<=?",
    );
    function read(slot) {
      const row = get.get(key(slot), packageLimit);
      check(row, "unavailable");
      return row.data;
    }
    const write = db.prepare("INSERT OR IGNORE INTO snapshots VALUES(?,?)");
    function insert(slot, data, guard) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!write.run(slot, data).changes)
          throw Object.assign(new Error("exists"), { code: "EEXIST" });
        checkSidecars(path);
        guard();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    return {
      read,
      publish: publishOnce(read, insert),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Host-owned private database outside the movable ciphertext backend. These
// receipts record candidate hashes, never a latest pointer or a service grant.
export function receipts(path) {
  const store = database(path);
  return {
    prepareReceipt(slot, hash) {
      store.publish(slot, Buffer.from(key(hash), "hex"), () => {});
    },
    expected(slot) {
      return key(Buffer.from(store.read(slot)).toString("hex"));
    },
    close: store.close,
  };
}
