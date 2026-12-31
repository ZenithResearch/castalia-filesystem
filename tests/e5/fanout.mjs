import { fixture, yes, epoch, generate } from "./exchange.mjs";
import { saveLarge, openLarge } from "../../portable/files/v2.mjs";
import { revision } from "../../portable/model.mjs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const f = fixture(),
  ctx = f.ctx(),
  store = f.stores[0](),
  workspace = ctx.workspace;
const length = 133169152 / 32;
const sources = new Map();
try {
  const contents = Array.from({ length: 32 }, (_, i) => {
    const h = createHash("sha256");
    for (const b of generate(length, i)) h.update(b);
    const sha256 = h.digest("hex");
    sources.set(sha256, () => generate(length, i));
    return { length, sha256 };
  });
  const rows = Array.from({ length: 1024 }, (_, i) => {
    const row = {
      id: String(i),
      links: [],
      contents: i === 0 ? contents : [],
      payload: new Uint8Array(),
    };
    return { ...row, ...revision(workspace, row) };
  });
  const t = performance.now();
  const hash = await saveLarge(
    {
      workspace,
      rows,
      available: [...sources.keys()],
      source: (h) => sources.get(h)(),
    },
    store,
    ctx,
    yes,
    epoch,
  );
  const view = await openLarge(store, ctx, hash, yes, epoch);
  try {
    const u = performance.now();
    const next = f.ctx();
    const second = await saveLarge(
      view.capture(),
      f.stores[1](),
      next,
      yes,
      epoch,
    );
    const v = performance.now();
    const back = await openLarge(f.stores[1](), next, second, yes, epoch);
    try {
      for (const r of rows) assert.deepEqual(back.handle.read(r.id), r);
    } finally {
      back.close();
    }
    console.log(
      JSON.stringify({
        length,
        records: rows.length,
        objects: contents.length,
        initial: u - t,
        reseal: v - u,
        peakRSS: process.resourceUsage().maxRSS * 1024,
      }),
    );
  } finally {
    view.close();
  }
} finally {
  f.close();
}
