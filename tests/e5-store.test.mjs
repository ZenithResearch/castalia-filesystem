import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { packetStore } from "../portable/files/v2-store.mjs";
import { receipts } from "../portable/files/stores.mjs";

const slot = "a".repeat(64),
  older = "c".repeat(64);
const part = Buffer.alloc(65536, 3);
const blocks = [
  Buffer.of(1),
  ...Array(16).fill(part),
  Buffer.of(4, 4),
  Buffer.alloc(16, 5),
];
const other = [Buffer.of(2), ...blocks.slice(1)];
const failed = { message: "Files packet unavailable" };

function sum(parts) {
  const h = createHash("sha256");
  for (const b of parts) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    h.update(len).update(b);
  }
  return h.digest("hex");
}
const expected = sum(blocks);
function emit(parts) {
  return (push) => {
    for (const b of parts) push(b);
    return sum(parts);
  };
}
function setup(t, kind) {
  const home = mkdtempSync(join(tmpdir(), "e5-store-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "packets");
  mkdirSync(root, { mode: 0o700 });
  const index = join(home, "ledger");
  const store = packetStore(root, kind);
  return { home, root, store, index };
}

if (process.argv[2] === "e5-interrupt") {
  const [, , , root, kind, index, phase] = process.argv;
  const store = packetStore(root, kind),
    ledger = receipts(index);
  if (phase === "linked") {
    const link = fs.linkSync;
    fs.linkSync = (source, dest) => {
      link(source, dest);
      if (dest === join(root, slot)) process.exit(20);
    };
    syncBuiltinESMExports();
  }
  await store.write(
    slot,
    (push) => {
      const sum = emit(blocks)(push);
      if (phase === "stage") process.exit(17);
      return sum;
    },
    () => {
      ledger.prepareReceipt(slot, expected);
      if (phase === "prepare") process.exit(18);
    },
  );
  process.exit(19);
}
for (const kind of ["directory", "sqlite"]) {
  for (const [phase, code] of [
    ["stage", 17],
    ["prepare", 18],
    ["published", 19],
    ["linked", 20],
  ]) {
    test(
      "E5 " + kind + " process exit at " + phase + ", cleanup and retry",
      async (t) => {
        const { root, store, index } = setup(t, kind);
        const ledger = receipts(index);
        await store.write(older, emit(other), () =>
          ledger.prepareReceipt(older, sum(other)),
        );
        ledger.close();
        const child = spawnSync(
          process.execPath,
          [import.meta.filename, "e5-interrupt", root, kind, index, phase],
          { timeout: 10000 },
        );
        assert.equal(child.status, code, child.stderr.toString());
        for (const name of readdirSync(root))
          assert.equal(statSync(join(root, name)).mode & 0o077, 0);
        const reopened = packetStore(root, kind),
          saved = receipts(index);
        t.after(() => saved.close());
        assert.equal(sum(reopened.parts(older)), saved.expected(older));
        if (phase === "stage") assert.throws(() => saved.expected(slot));
        else assert.equal(saved.expected(slot), expected);
        const committed = phase === "published" || phase === "linked";
        if (committed) assert.equal(sum(reopened.parts(slot)), expected);
        else assert.throws(() => sum(reopened.parts(slot)), failed);
        reopened.cleanup();
        assert.equal(readdirSync(root).length, committed ? 2 : 1);
        await reopened.write(slot, emit(blocks), () =>
          saved.prepareReceipt(slot, expected),
        );
        assert.equal(sum(reopened.parts(slot)), expected);
        assert.equal(sum(reopened.parts(older)), sum(other));
      },
    );
  }
  test(
    "E5 " + kind + " staging, verification, refusal and retry",
    async (t) => {
      const { root, store } = setup(t, kind);
      let prepared = 0;
      const prep = () => {
        prepared++;
      };
      for (const bad of [
        emit([]),
        emit(blocks.slice(0, -1)),
        emit([...blocks.slice(0, 16), Buffer.of(1), blocks.at(-1)]),
        emit([Buffer.alloc(4097), ...blocks.slice(1)]),
        emit([blocks[0], Buffer.alloc(1), ...blocks.slice(2)]),
        emit([...blocks, blocks.at(-1)]),
        emit([Buffer.alloc(65537)]),
        (push) => {
          emit(blocks)(push);
          return sum(other);
        },
        (push) => {
          emit(blocks)(push);
          throw Error("sensitive detail");
        },
      ]) {
        await assert.rejects(store.write(slot, bad, prep), failed);
        assert.equal(prepared, 0);
        assert.deepEqual(readdirSync(root), []);
      }
      await assert.rejects(
        store.write(slot, emit(blocks), () => {
          throw Error("withdrawn");
        }),
        failed,
      );
      assert.deepEqual(readdirSync(root), []);
      await store.write(slot, emit(blocks), prep);
      assert.equal(prepared, 1);
      const id = statSync(join(root, slot)).ino;
      await store.write(slot, emit(blocks), prep);
      assert.equal(statSync(join(root, slot)).ino, id);
      await assert.rejects(store.write(slot, emit(other), prep), failed);
      assert.equal(prepared, 2);
      assert.equal(sum(store.parts(slot)), expected);
      const iter = store.parts(slot);
      iter.next();
      iter.return();
      truncateSync(join(root, slot), 11);
      assert.throws(() => sum(store.parts(slot)), failed);
      await assert.rejects(store.write(slot, emit(blocks), prep), failed);
      assert.equal(prepared, 2);
    },
  );
  test(
    "E5 " +
      kind +
      " competing packets preserve a single receipt and publication",
    async (t) => {
      const { root, index } = setup(t, kind);
      const ledger = receipts(index);
      t.after(() => ledger.close());
      let finish;
      const wait = new Promise((resolve) => {
        finish = resolve;
      });
      const first = packetStore(root, kind).write(
        slot,
        async (push) => {
          const h = emit(blocks)(push);
          await wait;
          return h;
        },
        () => ledger.prepareReceipt(slot, expected),
      );
      const second = packetStore(root, kind);
      assert.throws(() => sum(second.parts(slot)), failed);
      await second.write(slot, emit(other), () =>
        ledger.prepareReceipt(slot, sum(other)),
      );
      finish();
      await assert.rejects(first, failed);
      assert.deepEqual(readdirSync(root), [slot]);
      assert.equal(ledger.expected(slot), sum(other));
      assert.equal(sum(second.parts(slot)), sum(other));
    },
  );
  test(
    "E5 " + kind + " private host paths and opaque diagnostics",
    async (t) => {
      const { root, store } = setup(t, kind);
      chmodSync(root, 0o755);
      assert.throws(() => packetStore(root, kind), failed);
      await assert.rejects(
        store.write(slot, emit(blocks), () => {}),
        failed,
      );
      chmodSync(root, 0o700);
      assert.throws(() => sum(store.parts("../private")), failed);
      await assert.rejects(
        store.write("../private", emit(blocks), () => {}),
        failed,
      );
      await store.write(older, emit(other), () => {});
      const path = join(root, slot);
      symlinkSync(join(root, older), path);
      assert.throws(() => sum(store.parts(slot)), failed);
      await assert.rejects(
        store.write(slot, emit(other), () => {}),
        failed,
      );
      unlinkSync(path);
      if (kind === "sqlite") {
        writeFileSync(path + "-wal", "", { mode: 0o600 });
        await assert.rejects(
          store.write(slot, emit(other), () => {}),
          failed,
        );
        unlinkSync(path + "-wal");
      }
      chmodSync(join(root, older), 0o644);
      assert.throws(() => sum(store.parts(older)), failed);
    },
  );
}
test("E5 SQLITE_FULL during staging leaves committed packet available and no receipt", async (t) => {
  const { store, root } = setup(t, "sqlite");
  await store.write(older, emit(other), () => {});
  let errorCode,
    prepared = false;
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql.includes("CREATE TABLE parts")) {
      this.prepare("PRAGMA max_page_count=4").get();
    }
    return exec.call(this, sql);
  };
  try {
    await assert.rejects(
      store.write(
        slot,
        (push) => {
          try {
            return emit(blocks)(push);
          } catch (err) {
            errorCode = err.errcode;
            throw err;
          }
        },
        () => {
          prepared = true;
        },
      ),
      failed,
    );
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  assert.equal(errorCode, 13);
  assert(!prepared);
  assert.deepEqual(readdirSync(root), [older]);
  assert.equal(sum(store.parts(older)), sum(other));
  await store.write(slot, emit(blocks), () => {});
  assert.equal(sum(store.parts(slot)), expected);
});

test("E5 directory staged bytes are reread and short writes do not advance the receipt", async (t) => {
  const { store, root } = setup(t, "directory");
  const original = fs.writeSync;
  await store.write(older, emit(other), () => {});
  for (const mode of ["alter", "full", "short"]) {
    let changed = false,
      prepared = false;
    fs.writeSync = function (fd, bytes, offset, count) {
      if (!changed && count === 65536) {
        changed = true;
        if (mode === "full")
          throw Object.assign(Error("disk full"), { code: "ENOSPC" });
        if (mode === "short") return original(fd, bytes, offset, 8);
        bytes = Buffer.from(bytes);
        bytes[0] ^= 1;
      }
      return original(fd, bytes, offset, count);
    };
    syncBuiltinESMExports();
    try {
      const attempt = store.write(slot, emit(blocks), () => {
        prepared = true;
      });
      if (mode === "short") await attempt;
      else await assert.rejects(attempt, failed);
    } finally {
      fs.writeSync = original;
      syncBuiltinESMExports();
    }
    assert(changed);
    assert.equal(prepared, mode === "short");
    assert.equal(sum(store.parts(older)), sum(other));
    if (mode === "short") assert.equal(sum(store.parts(slot)), expected);
    else assert.deepEqual(readdirSync(root), [older]);
  }
});
test("E5 SQLite reads back the staged database before preparing a receipt", async (t) => {
  const { store, root } = setup(t, "sqlite");
  const exec = DatabaseSync.prototype.exec;
  let changed = false,
    prepared = false;
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (sql === "COMMIT") {
      this.prepare("UPDATE parts SET b=zeroblob(length(b)) WHERE n=3").run();
      changed = true;
    }
    return result;
  };
  try {
    await assert.rejects(
      store.write(slot, emit(blocks), () => {
        prepared = true;
      }),
      failed,
    );
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  assert(changed);
  assert(!prepared);
  assert.deepEqual(readdirSync(root), []);
});
