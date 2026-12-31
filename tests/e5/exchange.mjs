import { randomBytes, createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { double } from "../s16/encrypted.mjs";
import { digest, revision } from "../../portable/model.mjs";
import { packetStore } from "../../portable/files/v2-store.mjs";
import { receipts } from "../../portable/files/stores.mjs";
import { snapshotSlot } from "../../portable/files/snapshot.mjs";
import * as ref from "../../portable/files/v2.mjs";
import * as independent from "./peer.mjs";
import * as A from "../s15/a.mjs";
import * as B from "../s15/b.mjs";
import sample from "../fixtures/s15.json" with { type: "json" };
const peer = ref.coordinator(independent),
  workspace = "test.private",
  now = () => performance.now();
export const yes = () => true,
  epoch = () => 0;
export function* generate(length, seed = 0) {
  for (let pos = 0; pos < length; pos += 65536) {
    const block = Buffer.alloc(
      Math.min(65536, length - pos),
      (seed + pos / 65536) % 251,
    );
    if (block.length >= 4) block.writeUInt32BE(pos + seed);
    yield block;
  }
}
export function example(length, media = false) {
  const sources = new Map();
  function attachment(size, seed) {
    const make = () => generate(size, seed);
    const h = createHash("sha256");
    for (const part of make()) h.update(part);
    const sha256 = h.digest("hex");
    sources.set(sha256, make);
    return { length: size, sha256 };
  }
  const first = attachment(length, 0);
  const refs = [first, { ...first, label: "original" }];
  if (media) refs.push(attachment(33554432, 1), attachment(33554432, 2));
  const stamp = (row) => ({ ...row, ...revision(workspace, row) });
  const card = stamp({
    id: "card",
    schema: { id: "example.invoice", version: "1" },
    payload: new TextEncoder().encode(JSON.stringify(sample.invoice)),
    contents: refs,
    links: [
      { workspace: "other", id: "record" },
      { workspace: "other", id: "record" },
    ],
  });
  const proof = stamp({
    id: "proof",
    schema: { id: "example.invoice", version: "2" },
    payload: Uint8Array.of(255, 0, 1),
    contents: [first, { sha256: digest("absent"), length: 6 }],
    links: [{ workspace, id: card.id, revision: card.revision }],
  });
  const extra = stamp({
    id: "unknown",
    payload: Uint8Array.of(128, 1, 0),
    schema: { id: "unknown", version: "42" },
    links: [],
    contents: [],
  });
  return {
    workspace,
    rows: [card, proof, extra],
    available: [...sources.keys()],
    source: (h) => sources.get(h)(),
  };
}
export function fixture(context = double(), select = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "e5-")),
    authority = mkdtempSync(join(tmpdir(), "ledger-"));
  const path = join(authority, "receipt");
  const stores = ["directory", "sqlite"].map((kind) => {
    const dir = join(root, kind);
    mkdirSync(dir, { mode: 0o700 });
    return () => packetStore(dir, kind);
  });
  let ledger = receipts(path),
    receiptMs = 0;
  return {
    root,
    stores,
    path,
    receiptMs: () => receiptMs,
    reopen() {
      ledger.close();
      ledger = receipts(path);
    },
    close() {
      ledger.close();
      for (const dir of [root, authority])
        rmSync(dir, { recursive: true, force: true });
    },
    ctx() {
      const binding = {
        ...context.binding,
        revisionId: randomBytes(32).toString("hex"),
      };
      select(binding);
      return {
        ...context,
        binding,
        workspace,
        format: ref.negotiate(ref.format, [ref.format]),
        generation: epoch,
        ledger: {
          prepareReceipt(...args) {
            const t = now();
            ledger.prepareReceipt(...args);
            receiptMs += now() - t;
          },
          expected: (slot) => ledger.expected(slot),
        },
      };
    },
  };
}
async function verify(h, rows) {
  for (const row of rows) assert.deepEqual(h.read(row.id, row.revision), row);
  const seen = new Set();
  for (const item of rows[0].contents) {
    if (seen.has(item.sha256)) continue;
    seen.add(item.sha256);
    const stream = h.openContent(item),
      sum = createHash("sha256");
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        assert.deepEqual(step.value, { verified: true, length: item.length });
        break;
      }
      sum.update(step.value);
    }
    assert.equal(sum.digest("hex"), item.sha256);
  }
  assert.throws(() => h.openContent(rows[1].contents[1]));
}
export async function exchange(
  length,
  reverse,
  context = double(),
  select = () => {},
  media = false,
) {
  const baselineRSS = process.memoryUsage().rss;
  const f = fixture(context, select);
  try {
    const [start, end] = reverse ? [...f.stores].reverse() : f.stores;
    const [writer, reader, edit, final] = reverse
      ? [peer, ref, A, B]
      : [ref, peer, B, A];
    const source = example(length, media),
      ctx = f.ctx();
    const bytes = length + (media ? 67108864 : 0);
    const slot = snapshotSlot(ctx.binding);
    const t0 = now();
    const hash = await writer.saveLarge(source, start(), ctx, yes, epoch);
    const t1 = now();
    f.reopen();
    assert.equal(ctx.ledger.expected(slot), hash);
    await writer.copyLarge(start(), end(), ctx, hash);
    const t2 = now();
    const view = await reader.openLarge(end(), ctx, hash, yes, epoch);
    const t3 = now();
    let first, edited, back, next, t4, t5;
    try {
      const h = view.handle;
      const it = h.openContent(source.rows[0].contents[0]);
      assert.equal((await it.next()).done, false);
      first = now();
      await it.return();
      await verify(h, source.rows);
      t4 = now();
      const row = h.read("card");
      const update = edit.rename(row, "Revised");
      await h.write(update, { expected: row.revision });
      edited = h.read("card");
      assert.notEqual(edited.revision, row.revision);
      assert.throws(() => h.resolve(source.rows[1].links[0]), {
        code: "stale",
      });
      assert.deepEqual(edited.links, row.links);
      assert.deepEqual(edited.contents, row.contents);
      assert.deepEqual(JSON.parse(new TextDecoder().decode(edited.payload)), {
        ...sample.invoice,
        title: "Revised",
      });
      next = f.ctx();
      back = await reader.saveLarge(view.capture(), end(), next, yes, epoch);
      t5 = now();
    } finally {
      view.close();
    }
    f.reopen();
    await reader.copyLarge(end(), start(), next, back);
    const t6 = now();
    const returned = await writer.openLarge(start(), next, back, yes, epoch);
    const t7 = now();
    try {
      await verify(returned.handle, [edited, ...source.rows.slice(1)]);
      assert.equal(
        final.inspect(returned.handle.read("card")).title,
        "Revised",
      );
    } finally {
      returned.close();
    }
    const t8 = now();
    const sizes = ["directory", "sqlite"].map(
      (k) => statSync(join(f.root, k, slot)).size,
    );
    return {
      bytes,
      reverse,
      media,
      baselineRSS,
      peakRSS: process.resourceUsage().maxRSS * 1024,
      save: t1 - t0,
      copy: t2 - t1,
      open: t3 - t2,
      firstVerified: first - t2,
      retrieve: t4 - first,
      editReturn: t5 - t4,
      returnCopy: t6 - t5,
      reopen: t7 - t6,
      verifyReturn: t8 - t7,
      receipt: f.receiptMs(),
      ledger: statSync(f.path).size,
      sizes,
    };
  } finally {
    f.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(
    JSON.stringify(
      await exchange(
        Number(process.argv[2]),
        process.argv[3] === "peer",
        undefined,
        undefined,
        process.argv[4] === "media",
      ),
    ),
  );
