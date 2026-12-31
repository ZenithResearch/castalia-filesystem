import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { double, exchange, maximum, probes } from "./s16/encrypted.mjs";
import { receipts } from "../portable/files/stores.mjs";
import { snapshotSlot } from "../portable/files/snapshot.mjs";
import { digest } from "../portable/model.mjs";
const { input, original, receive, save } = probes;

function setup(t, sql) {
  const root = mkdtempSync(join(tmpdir(), "s16-case-")),
    ledger = receipts(join(root, "receipts.db"));
  t.after(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    ...double(),
    root,
    ledger,
    sql,
    generation: () => 1,
    app: () => true,
  };
}
for (const sql of [true, false]) {
  test(
    "S16 encrypted one-row exchange " +
      (sql ? "SQLite first" : "directory first"),
    () => exchange(4 * 1024 ** 2 + 1, sql),
  );
  test("S16 interrupted encrypted trial " + sql, async (t) => {
    const ctx = setup(t, sql);
    const row = original(65537);
    let generation = 1;
    ctx.generation = () => generation;
    function* revoked() {
      yield Buffer.alloc(65536);
      generation++;
      yield Buffer.of(1);
    }
    await assert.rejects(save(ctx, row, revoked()));
    await assert.rejects(receive(ctx, row, async () => assert.fail()));
    assert.throws(() => ctx.ledger.expected(snapshotSlot(ctx.binding)));
  });
  test("S16 denial, stale generation, immutable files " + sql, async (t) => {
    const ctx = setup(t, sql),
      n = 65537,
      row = original(n);
    await assert.rejects(
      save({ ...ctx, authorized: () => false }, row, input(n)),
    );
    await save(ctx, row, input(n));
    await assert.rejects(save(ctx, row, input(n)));
    let leaked = false;
    const deny = () => {
      leaked = true;
    };
    await assert.rejects(receive({ ...ctx, app: () => false }, row, deny));
    await assert.rejects(receive(ctx, original(n - 1), deny));
    let generation = 1;
    await assert.rejects(
      receive(
        { ...ctx, generation: () => generation },
        row,
        async (_, chunks) => {
          chunks.next();
          generation++;
          chunks.next();
          leaked = true;
        },
      ),
    );
    assert(!leaked);
    await receive(ctx, row, async (_, chunks) =>
      assert.equal([...chunks].length, 2),
    );
    for (const name of readdirSync(ctx.root))
      assert(!readFileSync(join(ctx.root, name)).includes("private-study"));
  });
}
test("S16 encrypted ceiling and authentication before release", async (t) => {
  assert.throws(() => original(maximum + 1));
  const ctx = setup(t, false),
    row = original(99);
  await save(ctx, row, input(99));
  const path = join(ctx.root, snapshotSlot(ctx.binding));
  const packet = readFileSync(path);
  packet[packet.length - 1] ^= 1;
  writeFileSync(path, packet);
  let released = false;
  const fail = () => {
    released = true;
  };
  await assert.rejects(receive(ctx, row, fail));
  // Matching packet receipt alone is insufficient without a valid tag.
  await assert.rejects(
    receive({ ...ctx, ledger: { expected: () => digest(packet) } }, row, fail),
  );
  assert(!released);
});
