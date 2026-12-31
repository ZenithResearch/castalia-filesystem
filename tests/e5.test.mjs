import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  generate,
  exchange,
  fixture,
  epoch,
  yes,
  example,
} from "./e5/exchange.mjs";
import {
  saveLarge,
  openLarge,
  copyLarge,
  negotiate,
  format,
  legacy,
  openFiles,
  profile,
} from "../portable/files/v2.mjs";
import { snapshotSlot, saveSnapshot } from "../portable/files/snapshot.mjs";
import { directory } from "../portable/files/stores.mjs";
import { host, transfer } from "../portable/storage.mjs";
import { memory } from "../portable/memory.mjs";
import { revision } from "../portable/model.mjs";
const denied = { message: "Files unavailable" };
function setup(t, i = 0) {
  const f = fixture();
  t.after(() => f.close());
  const s = f.stores[i](),
    ctx = f.ctx(),
    input = example(65537);
  return { s, f, ctx, input };
}
test("E5 explicit negotiation and v1 dispatch without migration", async (t) => {
  assert.equal(negotiate(legacy, [format, legacy]), legacy);
  for (const v of [undefined, "other", format])
    assert.throws(() => negotiate(v, [legacy]));
  const { f, ctx } = setup(t);
  const h = host(memory, yes, epoch);
  t.after(() => h.close());
  const src = h.createWorkspace(ctx.workspace);
  const { nonce, revision, ...body } = example(1).rows[2];
  await src.write(body, { expected: null });
  const disk = directory(f.root),
    old = { ...ctx, format: legacy, prepareReceipt: ctx.ledger.prepareReceipt };
  const hash = await saveSnapshot(src, disk, old);
  const v = await openFiles(disk, old, hash, memory, yes, epoch);
  assert.deepEqual(v.handle.read(body.id), src.read(body.id));
  v.close();
  assert.throws(() =>
    openFiles(disk, { ...ctx, format: "future" }, hash, memory, yes, epoch),
  );
  await assert.rejects(openLarge(disk, ctx, hash, yes, epoch), denied);
});
for (const [i, kind] of ["directory", "sqlite"].entries()) {
  test(
    kind + " E5 complete edit and return across implementations",
    async () => {
      await exchange(65537, !!i);
    },
  );
  test(
    kind +
      " E5 distinct service and app grants, redaction and generation fences",
    async (t) => {
      const { s, f, input, ctx } = setup(t, i);
      const expected = await saveLarge(input, s, ctx, yes, epoch);
      const path = join(f.root, kind, snapshotSlot(ctx.binding));
      for (const text of [
        "test.private",
        "example.invoice",
        "signerKey",
        input.available[0],
        input.rows[0].revision,
      ])
        assert(!readFileSync(path).includes(text));
      const ref = input.rows[0].contents[0];
      for (const key of ["service", "app", "epoch"]) {
        let active = true;
        function grant() {
          if (!active) throw Error("PRIVATE_SYNTHETIC");
          return true;
        }
        const view = await openLarge(
          s,
          { ...ctx, authorized: key === "service" ? grant : yes },
          expected,
          key === "app" ? grant : yes,
          key === "epoch" ? grant : epoch,
        );
        active = false;
        assert.throws(() => view.handle.read("card"), denied);
        view.close();
      }
      for (const forbidden of ["list", "proof", "openContent"]) {
        const view = await openLarge(
          s,
          ctx,
          expected,
          (w, op, k) =>
            !(
              (op === "list" && !k && forbidden === "list") ||
              k === forbidden ||
              (op === forbidden && forbidden === "openContent")
            ),
          epoch,
        );
        assert.throws(() => view.capture());
        if (forbidden === "proof") {
          assert.equal(view.handle.list().rows.length, 2);
          assert.throws(() => view.handle.read("proof"));
        }
        if (forbidden === "openContent")
          assert.throws(() => view.handle.openContent(ref));
        view.close();
      }
      let serial = 0;
      const view = await openFiles(s, ctx, expected, null, yes, () => serial);
      const h = view.handle;
      assert.throws(() => h.openContent({ ...ref, length: ref.length + 1 }));
      await assert.rejects(transfer(h, memory, yes));
      const it = h.openContent(ref);
      assert.equal((await it.next()).value.length, 65536);
      serial++;
      await assert.rejects(it.next(), denied);
      serial++;
      assert.throws(() => h.read("card"));
      view.close();
    },
  );
  test(
    kind + " E5 malformed, interrupted and unauthorized saves never publish",
    async (t) => {
      const { s, f, input } = setup(t, i);
      for (const rows of [
        Array(1),
        [
          Object.defineProperty({ ...input.rows[0] }, "revision", {
            enumerable: false,
          }),
        ],
        [
          Object.defineProperty({ ...input.rows[0] }, "id", {
            get() {
              return "card";
            },
          }),
        ],
        input.rows.concat(input.rows[0]),
      ])
        await assert.rejects(
          saveLarge({ ...input, rows }, s, f.ctx(), yes, epoch),
          denied,
        );
      for (const provider of [
        null,
        {},
        { ...f.ctx().provider, filesKeyProtocol: "other" },
      ])
        await assert.rejects(
          saveLarge(input, s, { ...f.ctx(), provider }, yes, epoch),
          denied,
        );
      for (const n of [profile.content + 1, 134217728, 268435456, 536870912]) {
        const row = {
          id: "x",
          payload: Uint8Array.of(1),
          links: [],
          contents: [{ sha256: input.available[0], length: n }],
        };
        await assert.rejects(
          saveLarge(
            { ...input, rows: [{ ...row, ...revision(input.workspace, row) }] },
            s,
            f.ctx(),
            yes,
            epoch,
          ),
          denied,
        );
      }
      for (const source of [
        () => generate(65536),
        () => generate(65537, 2),
        () => generate(65538),
        () => {
          throw Error("PRIVATE_SYNTHETIC");
        },
      ]) {
        await assert.rejects(
          saveLarge({ ...input, source }, s, f.ctx(), yes, epoch),
          denied,
        );
      }
      const ac = new AbortController();
      await assert.rejects(
        saveLarge(
          {
            ...input,
            *source() {
              yield Buffer.alloc(1);
              ac.abort();
              yield Buffer.alloc(1);
            },
          },
          s,
          { ...f.ctx(), signal: ac.signal },
          yes,
          epoch,
        ),
        denied,
      );
      await assert.rejects(
        saveLarge(input, s, f.ctx(), (w, op) => op !== "openContent", epoch),
        denied,
      );
      for (const role of ["service", "app"]) {
        const ctx = f.ctx();
        let tick = false,
          version = 0;
        const change = () => version;
        const ledger = {
          ...ctx.ledger,
          prepareReceipt(...args) {
            ctx.ledger.prepareReceipt(...args);
            tick = true;
          },
        };
        await assert.rejects(
          saveLarge(
            {
              ...input,
              stable() {
                if (tick) version++;
              },
            },
            s,
            { ...ctx, ledger, generation: role === "service" ? change : epoch },
            yes,
            role === "app" ? change : epoch,
          ),
          denied,
        );
        assert(tick);
      }
      assert.deepEqual(readdirSync(join(f.root, kind)), []);
    },
  );
  test(
    kind +
      " E5 failed copy, receipt pinning, stale capture and immutable retries",
    async (t) => {
      const { s, f, input, ctx } = setup(t, i);
      const hash = await saveLarge(input, s, ctx, yes, epoch);
      const other = f.stores[1 - i](),
        slot = snapshotSlot(ctx.binding);
      await assert.rejects(saveLarge(input, s, ctx, yes, epoch), denied);
      await assert.rejects(
        openLarge(
          s,
          { ...ctx, binding: { ...ctx.binding, serviceId: "e".repeat(64) } },
          hash,
          yes,
          epoch,
        ),
        denied,
      );
      await assert.rejects(
        openLarge(s, ctx, "0".repeat(64), yes, epoch),
        denied,
      );
      await assert.rejects(
        copyLarge(s, other, { ...ctx, authorized: () => false }, hash),
      );
      let calls = 0;
      await assert.rejects(
        copyLarge(s, other, { ...ctx, authorized: () => ++calls < 25 }, hash),
      );
      assert.throws(() => [...other.parts(slot)]);
      for (let n = 0; n < 2; n++)
        assert.equal(await copyLarge(s, other, ctx, hash), hash);
      const view = await openLarge(other, ctx, hash, yes, epoch);
      const pending = view.capture();
      const h = view.handle,
        row = h.read("card"),
        { nonce, revision: rev, ...body } = row;
      await h.write(body, { expected: rev });
      await assert.rejects(h.write(body, { expected: rev }), { code: "stale" });
      await assert.rejects(saveLarge(pending, s, f.ctx(), yes, epoch), denied);
      h.delete("card", h.read("card").revision);
      const stream = h.openContent(h.read("proof").contents[0]);
      assert.equal((await stream.next()).value.length, 65536);
      view.close();
      await assert.rejects(stream.next());
      assert.equal(ctx.ledger.expected(slot), hash);
    },
  );
}
for (const [i, kind] of ["directory", "sqlite"].entries()) {
  test(
    kind + " E5 separate copy process, receipt reopen and authenticated replay",
    async (t) => {
      const { spawnSync } = await import("node:child_process");
      const { s, f, input, ctx } = setup(t, i);
      const hash = await saveLarge(input, s, ctx, yes, epoch);
      const other = i ? "directory" : "sqlite";
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
import {packetStore} from "./portable/files/v2-store.mjs"
import {copyLarge,format} from "./portable/files/v2.mjs"
const store=kind=>packetStore(${JSON.stringify(f.root)}+"/"+kind,kind)
await copyLarge(store("${kind}"),store("${other}"),{format,binding:${JSON.stringify(ctx.binding)},workspace:"test.private",authorized:()=>true,generation:()=>0},"${hash}")
process.exit(21)
`,
        ],
        { timeout: 15000 },
      );
      assert.equal(child.status, 21, child.stderr.toString());
      f.reopen();
      const view = await openLarge(
        f.stores[1 - i](),
        ctx,
        ctx.ledger.expected(snapshotSlot(ctx.binding)),
        yes,
        epoch,
      );
      try {
        const h = view.handle,
          ref = input.rows[0].contents[0];
        for (const length of [0, ref.length - 1, ref.length + 1])
          assert.throws(() => h.openContent({ ...ref, length }));
        const readers = Array.from({ length: 9 }, () => h.openContent(ref));
        for (const it of readers.slice(0, 8))
          assert.equal((await it.next()).value.length, 65536);
        await assert.rejects(readers[8].next(), denied);
        for (const it of readers) await it.return();
        const it = h.openContent(ref);
        assert.equal((await it.next()).value.length, 65536);
        assert.equal((await it.next()).value.length, 1);
        assert.deepEqual((await it.next()).value, {
          verified: true,
          length: 65537,
        });
      } finally {
        view.close();
      }
    },
  );
}
for (const [i, kind] of ["directory", "sqlite"].entries()) {
  test(
    kind +
      " E5 withdrawal before and during approval suppresses dispatch or release",
    async (t) => {
      const { s, f, input, ctx } = setup(t, i);
      const pin = await saveLarge(input, s, ctx, yes, epoch);
      for (const operation of ["wrap", "unwrap"])
        for (const role of ["app", "service"])
          for (const when of ["before", "pending"]) {
            let n = 0,
              calls = 0;
            const c = operation === "wrap" ? f.ctx() : ctx,
              p = c.provider,
              method = operation + "FilesKey";
            const provider = {
              ...p,
              async getSubject() {
                if (when === "before") n++;
                return p.getSubject();
              },
              async [method](r) {
                calls++;
                if (when === "pending") n++;
                return p[method](r);
              },
            };
            const session = {
                ...c,
                provider,
                generation: role === "service" ? () => n : epoch,
              },
              g = role === "app" ? () => n : epoch;
            await assert.rejects(
              operation === "wrap"
                ? saveLarge(input, s, session, yes, g)
                : openLarge(s, session, pin, yes, g),
              denied,
            );
            assert.equal(calls, when === "before" ? 0 : 1);
            if (operation === "wrap")
              assert.throws(() => [...s.parts(snapshotSlot(c.binding))]);
          }
      const view = await openLarge(s, ctx, pin, yes, epoch);
      view.close();
    },
  );
}
test("E5 preserves property order in the complete view and rejects invalid source shapes before approval", async (t) => {
  const { s, input, ctx } = setup(t, 0);
  const row = input.rows[0];
  input.rows[0] = {
    revision: row.revision,
    payload: row.payload,
    nonce: row.nonce,
    ...row,
  };
  let calls = 0;
  const c = {
    ...ctx,
    provider: {
      ...ctx.provider,
      wrapFilesKey(r) {
        calls++;
        return ctx.provider.wrapFilesKey(r);
      },
    },
  };
  await assert.rejects(
    saveLarge({ ...input, rows: Array(1) }, s, c, yes, epoch),
  );
  assert.equal(calls, 0);
  const hash = await saveLarge(input, s, c, yes, epoch);
  const view = await openLarge(s, c, hash, yes, epoch);
  try {
    assert.deepEqual(
      Object.keys(view.handle.read("card")),
      Object.keys(input.rows[0]),
    );
  } finally {
    view.close();
  }
});
