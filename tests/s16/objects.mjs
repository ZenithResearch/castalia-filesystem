// Disposable nonprivate inputs only. One CLI invocation is one fresh-process trial.
// Example: node tests/s16/objects.mjs 4194305 directory
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { host, transfer } from "../../portable/storage.mjs";
import { memory } from "../../portable/memory.mjs";
import { sqlite } from "../../portable/sqlite.mjs";
import { largeStore } from "../../portable/large.mjs";
import { discover, projection } from "../../interoperability/index.mjs";
import * as A from "../s15/a.mjs";
import * as B from "../s15/b.mjs";
import samples from "../fixtures/s15.json" with { type: "json" };

const MiB = 1024 * 1024;
const block = 65536;
const workspace = "scale";
const allow = () => true;
const zero = () => 0;
const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const pin = ({ id, revision }) => ({ workspace, id, revision });
const unavailable = { code: "unavailable" };
const now = () => performance.now();

// Independently reconstruct the S10 stamp from the public contract. This
// catches a changed revision algorithm even when both stores agree on it.
function checkRevision({ nonce, revision, payload, ...meta }) {
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  }
  assert.equal(
    revision,
    sha(encode([workspace, nonce, canonical(meta), sha(payload)])),
  );
}

// Asset i contains little-endian words 0,1,2,... offset by i*2^28.
// Materialize just one block and reuse it after the consumer asks for more.
function* generate(length, i, sample) {
  const buf = Buffer.allocUnsafe(block);
  for (let offset = 0; offset < length; offset += block) {
    const n = Math.min(length - offset, block);
    for (let pos = 0; pos < n; pos += 4)
      buf.writeUInt32LE(i * 0x10000000 + (pos + offset) / 4, pos);
    yield buf.subarray(0, n);
    if (
      sample &&
      ((offset + block) % (16 * MiB) === 0 || offset + n === length)
    )
      sample();
  }
}
function describe(length, i) {
  const hash = createHash("sha256");
  for (const b of generate(length, i)) hash.update(b);
  return { length, sha256: hash.digest("hex"), label: "role-" + i };
}

// A checks the declared digest independently of the store. B checks each
// expected word independently of the generator, including unaligned tails.
function checker(client, i, ref) {
  if (client === A) {
    const hash = createHash("sha256");
    return {
      next: (b) => hash.update(b),
      finish: () => assert.equal(hash.digest("hex"), ref.sha256),
    };
  }
  let offset = 0;
  return {
    next(b) {
      const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
      let j = 0;
      while (j < b.length) {
        const word = (offset >>> 2) + (i << 28);
        if (!(offset & 3) && j + 4 <= b.length) {
          if (view.getUint32(j, true) !== word)
            assert.fail("word mismatch at " + offset);
          offset += 4;
          j += 4;
        } else {
          assert.equal(b[j++], (word >>> ((offset & 3) * 8)) & 255);
          offset++;
        }
      }
    },
    finish: () => assert.equal(offset, ref.length),
  };
}

async function readAssets(h, refs, client) {
  const start = now();
  let firstByteMs = null,
    checkMs = 0;
  for (const [i, ref] of refs.entries()) {
    const verify = checker(client, i, ref);
    const reader = h.openContent(ref);
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.next();
      if (done) {
        assert.deepEqual(value, { verified: true, length: ref.length });
        assert.equal(bytes, ref.length);
        const t = now();
        verify.finish();
        checkMs += now() - t;
        break;
      }
      firstByteMs ??= now() - start;
      assert(
        value instanceof Uint8Array &&
          value.length > 0 &&
          value.length <= block,
      );
      const t = now();
      verify.next(value);
      checkMs += now() - t;
      bytes += value.length;
    }
  }
  return {
    client: client === A ? "sha256" : "words",
    firstByteMs,
    checkMs,
    readMs: now() - start,
  };
}

function disk(path) {
  let bytes = 0;
  for (const name of readdirSync(path)) {
    const child = join(path, name);
    const s = statSync(child);
    if (s.isDirectory()) bytes += disk(child);
    else bytes += s.blocks * 512;
  }
  return bytes;
}

function select(h, root) {
  return discover(
    h,
    { root, audience: "peer", scope: "edit" },
    {
      now: () => 1,
      generation: zero,
      target: (w) => (w === workspace ? h : undefined),
      authorized: (r) =>
        r.workspace === workspace &&
        r.id === root.id &&
        r.revision === root.revision &&
        r.audience === "peer" &&
        r.scope === "edit",
    },
  );
}

async function receive(h, expected, client) {
  const { card, body, proof, index } = expected;
  const view = select(h, pin(index));
  const { rows } = view.page();
  assert.deepEqual(
    rows.map((r) => r.entry),
    [pin(card), pin(body), pin(proof)],
  );
  const [record, asset, evidence] = rows.map((r) => view.resolve(r.token));
  for (const row of [record, asset, evidence, index]) checkRevision(row);
  assert.deepEqual(record, card);
  assert.deepEqual(asset, body);
  assert.deepEqual(evidence, proof);
  assert.equal(client.inspect(record).title, samples.invoice.title);
  assert.deepEqual(h.resolve(record.links[0]), pin(asset));
  assert.throws(() => h.resolve(record.links[1]), unavailable);
  assert.throws(() => h.openContent(asset.contents.at(-1)), unavailable);
  const read = await readAssets(h, asset.contents.slice(0, -1), client);

  const input = client.rename(record, "new caption");
  const t = now();
  const stamp = await h.write(input, { expected: record.revision });
  const updateMs = now() - t;
  assert.notEqual(stamp.revision, record.revision);
  assert.throws(() => view.resolve(rows[0].token), { code: "stale" });
  assert.throws(() => h.resolve(evidence.links[0]), { code: "stale" });
  await assert.rejects(h.write(input, { expected: record.revision }), {
    code: "stale",
  });
  return { stamp, updateMs, read };
}

async function roundTrip(paths, sizes, kind, report) {
  const peer = {
    directory: "sqlite",
    sqlite: "directory",
    memory: "legacy-sqlite",
    "legacy-sqlite": "memory",
  }[kind];
  const persistent = kind === "directory" || kind === "sqlite";
  const [origin, other] =
    kind === "directory" || kind === "memory" ? [A, B] : [B, A];
  const backend = (k, i) =>
    persistent
      ? largeStore(paths[i], k, { nonPrivate: true })
      : k === "memory"
        ? memory
        : sqlite;
  const start = now();
  const refs = sizes.map(describe);
  report.generateAndHashMs = now() - start;
  const absent = describe(13, 3);
  const payload =
    sizes.length === 3
      ? new Uint8Array(128 * 1024).fill(93)
      : Uint8Array.of(7, 255, 9);
  const body = {
    id: "binary",
    schema: { id: "opaque", version: "81" },
    payload,
    links: [],
    contents: [...refs, absent],
  };
  let root = host(backend(kind, 0), allow);
  let h;
  function reopen(k, i, policy = allow) {
    if (!persistent) return;
    const begin = now();
    root = host(backend(k, i), policy);
    h = root.openWorkspace(workspace);
    report.reopenMs.push(now() - begin);
  }
  function closeAndMeasure(i) {
    root.close();
    if (persistent) report.persistentBytes.push(disk(paths[i]));
  }
  try {
    h = root.createWorkspace(workspace);
    if (persistent) report.emptyStoreBytes = disk(paths[0]);
    function sample() {
      if (persistent)
        report.writeSampleMaxBytes = Math.max(
          report.writeSampleMaxBytes,
          disk(paths[0]),
        );
    }
    const t = now();
    const streams = sizes.map((size, i) => [i, generate(size, i, sample)]);
    const saved = await h.write(body, { expected: null, streams });
    report.writeMs = now() - t;
    const asset = h.read("binary", saved.revision);
    const card = {
      id: "caption",
      schema: { id: "example.invoice", version: "1" },
      payload: encode(samples.invoice),
      links: [pin(asset), { workspace, id: "missing" }, pin(asset)],
      contents: [refs[0]],
    };
    const create = async (input) => {
      const stamp = await h.write(input, { expected: null });
      const row = h.read(stamp.id, stamp.revision);
      assert.deepEqual(row, {
        ...input,
        nonce: row.nonce,
        revision: stamp.revision,
      });
      return row;
    };
    const original = await create(card);
    assert.equal(origin.inspect(original).title, "Study");
    const proof = await create({
      id: "opaque-proof",
      links: [pin(original), pin(asset)],
      contents: [],
      payload: Uint8Array.of(255, 1, 0, 7),
    });
    const index = await create(
      projection("projection", {
        audience: "peer",
        scope: "edit",
        expires: 100,
        entries: [pin(original), pin(asset), pin(proof)],
      }),
    );
    assert.deepEqual(asset, {
      ...body,
      nonce: asset.nonce,
      revision: saved.revision,
    });
    if (persistent) {
      closeAndMeasure(0);
      reopen(kind, 0, (_w, op) => op !== "openContent");
      assert.deepEqual(h.read("binary"), asset);
      assert.throws(() => h.openContent(refs[0]), unavailable);
      root.close();
      reopen(kind, 0);
    }
    async function move(to, index) {
      const before = now();
      const target = await transfer(h, backend(to, index), allow, zero);
      report.transferMs.push(now() - before);
      root.close();
      root = target;
      h = root.openWorkspace(workspace);
      const prefix = h.creationPrefix;
      assert(prefix);
      if (persistent) {
        closeAndMeasure(index);
        reopen(to, index);
        assert.equal(h.creationPrefix, prefix);
      }
    }
    await move(peer, 1);
    const { stamp, read, updateMs } = await receive(
      h,
      { card: original, body: asset, proof, index },
      other,
    );
    report.reads.push(read);
    report.updateMs = updateMs;
    await move(kind, 2);
    const received = h.read("caption", stamp.revision);
    checkRevision(received);
    assert.equal(origin.inspect(received).title, "new caption");
    assert.deepEqual(received, {
      ...card,
      payload: encode({ ...samples.invoice, title: "new caption" }),
      revision: stamp.revision,
      nonce: received.nonce,
    });
    assert.deepEqual(h.read("binary"), asset);
    assert.deepEqual(h.read("opaque-proof"), proof);
    assert.deepEqual(h.read("projection"), index);
    assert.throws(() => h.resolve(proof.links[0]), { code: "stale" });
    assert.deepEqual(h.resolve(proof.links[1]), pin(asset));
    report.reads.push(await readAssets(h, asset.contents.slice(0, -1), origin));
    // Cancel a fresh write after its first staged chunk, before EOF.
    const cancel = new AbortController();
    const before = now();
    function* interrupted() {
      yield Buffer.alloc(block);
      cancel.abort();
    }
    const candidate = {
      ...card,
      id: h.creationPrefix + "cancel",
      contents: [describe(block + 1, 2)],
    };
    await assert.rejects(
      h.write(candidate, {
        expected: null,
        streams: [[0, interrupted()]],
        signal: cancel.signal,
      }),
      { code: "interrupted" },
    );
    report.cancelMs = now() - before;
    assert.throws(() => h.read(candidate.id), unavailable);
    assert.deepEqual(h.read("caption"), received);
    if (persistent) report.afterCancelBytes = disk(paths[2]);
  } finally {
    root.close();
  }
}

export async function measure(size, kind) {
  assert(["directory", "sqlite", "memory", "legacy-sqlite"].includes(kind));
  const sizes = size === "combined" ? [512 * MiB, 32 * MiB, 32 * MiB] : [size];
  assert(
    sizes.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 512 * MiB),
  );
  const bytes = sizes.reduce((a, b) => a + b);
  const report = {
    kind,
    sizes,
    bytes,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    initialRSS: process.memoryUsage.rss(),
    reopenMs: [],
    persistentBytes: [],
    writeSampleMaxBytes: 0,
    transferMs: [],
    reads: [],
  };
  const dir = mkdtempSync(join(tmpdir(), "s16-exchange-"));
  try {
    const paths = [0, 1, 2].map((i) =>
      mkdtempSync(join(dir, "leg-" + i + "-")),
    );
    await roundTrip(paths, sizes, kind, report);
  } finally {
    const t = now();
    rmSync(dir, { recursive: true, force: true });
    report.cleanupMs = now() - t;
  }
  report.peakRSS = process.resourceUsage().maxRSS * 1024;
  report.growthRSS = report.peakRSS - report.initialRSS;
  report.overheadBytes = report.persistentBytes.map((n) => n - bytes);
  const rate = (ms) => ((bytes / MiB) * 1000) / ms;
  report.writeMiBps = rate(report.writeMs);
  report.transferMiBps = report.transferMs.map(rate);
  for (const read of report.reads) read.MiBps = rate(read.readMs);
  return report;
}

if (import.meta.main) {
  const [size, kind] = process.argv.slice(2);
  assert(size === "combined" || /^\d+$/.test(size));
  console.log(
    JSON.stringify(
      await measure(size === "combined" ? size : Number(size), kind),
    ),
  );
}
