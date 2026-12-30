import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { directory, database, receipts } from "../portable/files/stores.mjs";
import { digest } from "../portable/model.mjs";

const slot = "a".repeat(64),
  bytes = Uint8Array.of(1, 2, 3);
function stores(kind, path) {
  return [
    kind === "db" ? database(join(path, "packet.db")) : directory(path),
    receipts(join(path, "receipt.db")),
  ];
}
if (process.argv[2] === "interrupt") {
  const [packet, index] = stores(process.argv[3], process.argv[4]);
  index.prepareReceipt(slot, digest(bytes));
  packet.publish(slot, bytes, () => {
    if (process.argv[5] === "before") process.exit(19);
  });
  process.exit(21);
}
for (const kind of ["db", "dir"])
  for (const phase of ["before", "after"]) {
    test("RQ1/F4/F6 " + kind + " exit " + phase + " commit", (t) => {
      const path = mkdtempSync(join(tmpdir(), "interrupt-"));
      t.after(() => rmSync(path, { recursive: true, force: true }));
      const child = spawnSync(process.execPath, [
        import.meta.filename,
        "interrupt",
        kind,
        path,
        phase,
      ]);
      assert.equal(
        child.status,
        phase === "before" ? 19 : 21,
        child.stderr.toString(),
      );
      for (const name of readdirSync(path))
        assert.equal(statSync(join(path, name)).mode & 0o077, 0);
      const [packet, index] = stores(kind, path);
      t.after(() => {
        packet.close();
        index.close();
      });
      assert.equal(index.expected(slot), digest(bytes));
      assert.throws(
        () => index.prepareReceipt(slot, "b".repeat(64)),
        /conflict/,
      );
      if (phase === "before") assert.throws(() => packet.read(slot));
      else assert.deepEqual(packet.read(slot), bytes);
      packet.publish(slot, bytes, () => {});
      assert.deepEqual(packet.read(slot), bytes);
    });
  }
