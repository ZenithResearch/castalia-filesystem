// Optional local measurements, synthetic inputs only.
import { fixture, yes, epoch, example, generate } from "./exchange.mjs";
import { saveLarge, openLarge } from "../../portable/files/v2.mjs";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHash,
} from "node:crypto";
import { canonicalBindingBytes } from "../../portable/files/shipping-contract.mjs";
import { revision } from "../../portable/model.mjs";
import assert from "node:assert/strict";
const n = Number(process.argv[2]);
assert(Number.isInteger(n) && n > 0 && n <= 133169152);
const f = fixture(),
  ctx = f.ctx(),
  store = f.stores[Number(process.argv[3])](),
  input = example(n);
const now = () => performance.now(),
  key = randomBytes(32),
  iv = randomBytes(12);
const aad = canonicalBindingBytes(ctx.binding);
try {
  const start = now(),
    hash = createHash("sha256");
  for (const b of generate(n)) hash.update(b);
  const expected = hash.digest("hex"),
    plain = now() - start;
  const cipher = createCipheriv("aes-256-gcm", key, iv),
    reader = createDecipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  reader.setAAD(aad);
  let encrypt = 0,
    decrypt = 0;
  const recovered = createHash("sha256");
  for (const b of generate(n)) {
    const t = now(),
      c = cipher.update(b),
      u = now(),
      d = reader.update(c),
      v = now();
    encrypt += u - t;
    decrypt += v - u;
    recovered.update(d);
  }
  cipher.final();
  reader.setAuthTag(cipher.getAuthTag());
  reader.final();
  assert.equal(recovered.digest("hex"), expected);
  const aborted = new AbortController(),
    interrupted = now();
  await assert.rejects(
    saveLarge(
      {
        ...input,
        *source() {
          let count = 0;
          for (const b of generate(n)) {
            yield b;
            if ((count += b.length) >= n / 2) {
              aborted.abort();
              return;
            }
          }
        },
      },
      store,
      { ...ctx, signal: aborted.signal },
      yes,
      epoch,
    ),
  );
  const retry = now(),
    next = f.ctx();
  const receipt = await saveLarge(input, store, next, yes, epoch),
    done = now();
  const view = await openLarge(store, next, receipt, yes, epoch);
  view.close();
  console.log(
    JSON.stringify({
      n,
      plain,
      encrypt,
      decrypt,
      interrupted: retry - interrupted,
      retry: done - retry,
      layout: process.argv[3],
      peakRSS: process.resourceUsage().maxRSS * 1024,
    }),
  );
} finally {
  key.fill(0);
  f.close();
}
