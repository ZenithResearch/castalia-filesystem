import test from "node:test";
import assert from "node:assert/strict";
import { buffer } from "node:stream/consumers";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memory } from "../portable/memory.mjs";
import { sqlite } from "../portable/sqlite.mjs";
import { host } from "../portable/storage.mjs";
import { digest } from "../portable/model.mjs";
import {
  snapshotSlot,
  saveSnapshot,
  openSnapshot,
  copySnapshot,
} from "../portable/files/snapshot.mjs";
import {
  directory,
  database,
  receipts as receiptStore,
} from "../portable/files/stores.mjs";
import { seal, unseal, limit } from "../portable/files/seal.mjs";
import {
  FILES_KEY_PROTOCOL,
  validateFilesRequest,
  filesBase64url,
} from "../portable/files/files-key-contract.mjs";

const yes = () => true,
  generation = () => 0,
  workspace = "private:collection";
const file = Buffer.from("unpublished-binary-f5e6\0");
const ref = {
  sha256: digest(file),
  length: file.length,
  label: "secret-name.png",
};
const item = {
  id: "hidden-index",
  schema: { id: "new-schema", version: "97" },
  payload: Buffer.from("private-path/subdir/raw-evidence\0\xff", "latin1"),
  links: [
    { workspace, id: "target" },
    { workspace, id: "target" },
    { workspace: "remote", id: "unresolved" },
  ],
  contents: [ref, { sha256: digest("missing"), length: 7 }],
};
const rand = (n) => filesBase64url(crypto.getRandomValues(new Uint8Array(n)));
const hex = () => digest(rand(32));

// Disposable protocol double only. No Wallet cryptography is implemented here.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "portable-private-"));
  const path = join(root, "archive.db");
  const disk = directory(root);
  const db = database(path);
  const sourceHost = host(memory, yes);
  t.after(() => {
    sourceHost.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const source = sourceHost.createWorkspace(workspace);
  const keys = new Map(),
    requests = new Set();
  const origin = "https://synthetic.invalid";
  const binding = {
    schema: "castalia.files-key-binding.v1",
    ownerMemberKey: hex(),
    serviceId: hex(),
    storageAccountId: "disposable",
    namespaceId: hex(),
    workspaceId: hex(),
    submissionId: hex(),
    revisionId: hex(),
  };
  async function consent(op, request) {
    const { consent } = await validateFilesRequest(op, request, {
      origin,
      nowMs: Date.now(),
    });
    assert(!requests.has(consent.requestId));
    requests.add(consent.requestId);
  }
  const provider = {
    filesKeyProtocol: FILES_KEY_PROTOCOL,
    getSubject: async () => ({ memberKey: binding.ownerMemberKey }),
    requestFilesServiceAuthentication() {
      throw Error("unexpected login");
    },
    async wrapFilesKey(r) {
      await consent("wrap", r);
      const envelope = {
        schema: "castalia.files-key-envelope.v1",
        binding: r.binding,
        nonce: rand(12),
        ciphertext: rand(48),
      };
      keys.set(JSON.stringify(envelope), r.key);
      return envelope;
    },
    async unwrapFilesKey(r) {
      await consent("unwrap", r);
      return { key: keys.get(JSON.stringify(r.envelope)) };
    },
  };
  const receipts = new Map();
  const ctx = {
    workspace,
    provider,
    binding,
    origin,
    authorized: yes,
    generation,
    prepareReceipt: (slot, hash) => receipts.set(slot, hash),
  };
  function scan() {
    for (const name of readdirSync(root)) {
      const bytes = readFileSync(join(root, name));
      for (const marker of [
        workspace,
        item.id,
        item.schema.id,
        item.payload,
        ref.label,
        ref.sha256,
        file,
        "unresolved",
        ...keys.values(),
      ])
        assert.equal(bytes.includes(marker), false);
    }
  }
  return { ctx, source, disk, db, path, requests, scan, receipts, root };
}
function put(source) {
  return source.write(item, { expected: null, streams: [[0, [file]]] });
}

test("persistent folder → SQLite → folder, independent scopes and a new revision", async (t) => {
  const { source, disk, db, ctx, requests, scan, path, root } = fixture(t);
  const first = await put(source);
  const expected = source.read(item.id);
  const hash = await saveSnapshot(source, disk, ctx);
  scan();
  copySnapshot(directory(root), db, ctx, hash);
  copySnapshot(disk, db, ctx, hash);
  scan();
  assert.equal(requests.size, 1);
  const other = database(path);
  t.after(() => other.close());
  const opened = await openSnapshot(other, ctx, hash, sqlite, yes, generation);
  t.after(opened.close);
  const h = opened.handle;
  assert.deepEqual(h.read(item.id, first.revision), expected);
  assert.deepEqual(await buffer(h.openContent(ref)), file);
  assert.throws(() => h.openContent(item.contents[1]));
  assert.throws(() => h.resolve(item.links[2]));
  const modified = await h.write(
    { ...item, links: [...item.links, { workspace, id: "again" }] },
    { expected: first.revision },
  );
  assert.notEqual(modified.revision, first.revision);
  const next = { ...ctx, binding: { ...ctx.binding, revisionId: hex() } };
  const second = await saveSnapshot(h, other, next);
  copySnapshot(other, disk, next, second);
  const back = await openSnapshot(disk, next, second, memory, yes, generation);
  t.after(back.close);
  assert.deepEqual(
    back.handle.read(item.id, modified.revision),
    h.read(item.id),
  );
  const restricted = await openSnapshot(
    db,
    ctx,
    hash,
    memory,
    (_, op) => op !== "read",
    generation,
  );
  t.after(restricted.close);
  assert.throws(() => restricted.handle.read(item.id));
  scan();
});

test("binding substitution, truncation, mutation and invalid inner records", async (t) => {
  const { source, disk, db, ctx, requests, receipts } = fixture(t);
  await put(source);
  const hash = await saveSnapshot(source, disk, ctx);
  const packet = disk.read([...receipts.keys()][0]);
  const fake = { read: () => packet };
  for (const name of Object.keys(ctx.binding)) {
    const wrong = { ...ctx, binding: { ...ctx.binding, [name]: hex() } };
    assert.throws(() => copySnapshot(fake, db, wrong, hash));
    await assert.rejects(
      openSnapshot(fake, wrong, hash, memory, yes, generation),
    );
  }
  assert.equal(requests.size, 1);
  assert.throws(() => copySnapshot(disk, db, ctx, hex()));
  const damaged = packet.slice();
  damaged[damaged.length - 1] ^= 1;
  for (const data of [packet.slice(0, 7), packet.slice(0, -1), damaged])
    await assert.rejects(unseal(data, ctx));
  const clear = await unseal(packet, ctx);
  clear[clear.length - 1] ^= 1;
  const bad = await seal(clear, ctx);
  await assert.rejects(
    openSnapshot(
      { read: () => bad },
      ctx,
      digest(bad),
      memory,
      yes,
      generation,
    ),
  );
  await assert.rejects(
    openSnapshot(
      disk,
      { ...ctx, workspace: "other" },
      hash,
      memory,
      yes,
      generation,
    ),
  );
  await assert.rejects(
    openSnapshot(disk, ctx, hash, () => memory(), yes, generation),
  );
  await assert.rejects(seal(new Uint8Array(limit + 1), ctx));
});

test("no fallback on consent failures, cancelled prompt, changed context or stale view", async (t) => {
  const { source, disk, ctx, root } = fixture(t);
  await put(source);
  const original = ctx.provider;
  for (const provider of [
    null,
    {},
    { ...original, getSubject: () => ({ memberKey: hex() }) },
    {
      ...original,
      getSubject: () => {
        throw Error("locked");
      },
    },
    { ...original, wrapFilesKey: () => Promise.reject(Error("denied")) },
  ])
    await assert.rejects(saveSnapshot(source, disk, { ...ctx, provider }));
  const abort = new AbortController();
  await assert.rejects(
    saveSnapshot(source, disk, {
      ...ctx,
      signal: abort.signal,
      provider: {
        ...original,
        wrapFilesKey() {
          abort.abort();
          return new Promise(() => {});
        },
      },
    }),
  );
  let epoch = 0;
  await assert.rejects(
    saveSnapshot(source, disk, {
      ...ctx,
      generation: () => epoch,
      prepareReceipt() {
        epoch++;
      },
    }),
  );
  await assert.rejects(
    saveSnapshot(source, disk, {
      ...ctx,
      prepareReceipt() {
        source.delete(item.id, source.read(item.id).revision);
      },
    }),
  );
  assert.deepEqual(
    readdirSync(root).filter((s) => !s.startsWith("archive.db")),
    [],
  );
  await saveSnapshot(source, disk, ctx);
});

test("publication interruptions, immutable conflict and exact retry", async (t) => {
  const { source, disk, db, ctx, scan, root, receipts } = fixture(t);
  await put(source);
  for (const store of [disk, db]) {
    const interrupted = {
      publish(slot, data) {
        store.publish(slot, data, () => {
          scan();
          if (store === disk)
            assert(readdirSync(root).some((s) => s.startsWith(".pending-")));
          else assert(readdirSync(root).some((s) => s.endsWith("-journal")));
          throw Error("interrupted");
        });
      },
    };
    await assert.rejects(saveSnapshot(source, interrupted, ctx), /interrupted/);
    assert.throws(() => store.read([...receipts.keys()][0]));
    scan();
  }
  await assert.rejects(
    saveSnapshot(
      source,
      {
        publish(...args) {
          disk.publish(...args);
          throw Error("lost acknowledgement");
        },
      },
      ctx,
    ),
  );
  const hash = [...receipts.values()][0];
  const reopened = await openSnapshot(disk, ctx, hash, memory, yes, generation);
  reopened.close();
  copySnapshot(disk, db, ctx, hash);
  await assert.rejects(saveSnapshot(source, disk, ctx), /conflict/);
  copySnapshot(disk, db, ctx, hash);
  scan();
});

test("refuse partial enumeration, inconsistent references and revoked handle", async (t) => {
  const { source, disk, ctx } = fixture(t);
  const partial = host(
    memory,
    (_, op, key) => op !== "list" || key !== item.id,
  );
  t.after(partial.close);
  const hidden = partial.createWorkspace(workspace);
  await put(hidden);
  await assert.rejects(saveSnapshot(hidden, disk, ctx));
  await put(source);
  const hash = await saveSnapshot(source, disk, ctx);
  let epoch = 0;
  const opened = await openSnapshot(disk, ctx, hash, sqlite, yes, () => epoch);
  t.after(opened.close);
  epoch++;
  assert.throws(() => opened.handle.read(item.id));
  await source.write(
    { ...item, id: "mismatch", contents: [{ ...ref, length: 1 }] },
    { expected: null },
  );
  await assert.rejects(saveSnapshot(source, disk, ctx), /integrity/);
});

test("durable first receipt survives lost acknowledgement and conflicting retry", async (t) => {
  const { source, disk, ctx, root } = fixture(t);
  await put(source);
  const path = join(root, "host-only.db");
  let journal = receiptStore(path);
  const trusted = {
    ...ctx,
    prepareReceipt: (...args) => journal.prepareReceipt(...args),
  };
  const slot = snapshotSlot(ctx.binding);
  await assert.rejects(
    saveSnapshot(
      source,
      {
        publish(...args) {
          disk.publish(...args);
          throw Error("lost");
        },
      },
      trusted,
    ),
    /lost/,
  );
  journal.close();
  journal = receiptStore(path);
  t.after(journal.close);
  const hash = journal.expected(slot);
  await assert.rejects(saveSnapshot(source, disk, trusted), /conflict/);
  assert.equal(journal.expected(slot), hash);
  const reopened = await openSnapshot(
    disk,
    trusted,
    hash,
    memory,
    yes,
    generation,
  );
  t.after(reopened.close);
  assert.deepEqual(reopened.handle.read(item.id), source.read(item.id));
});

test("bound repeated content verification before approval", async (t) => {
  const { source, disk, ctx, requests } = fixture(t);
  const large = { length: 4194304, sha256: hex() };
  await source.write(
    { ...item, contents: Array(17).fill(large) },
    { expected: null },
  );
  await assert.rejects(saveSnapshot(source, disk, ctx), /limit/);
  assert.equal(requests.size, 0);
});

test("reject authenticated prefixes and unavailable scope without releasing a handle", async (t) => {
  const { source, disk, ctx, receipts } = fixture(t);
  await put(source);
  const hash = await saveSnapshot(source, disk, ctx);
  const packet = disk.read([...receipts.keys()][0]);
  const clear = await unseal(packet, ctx);
  const truncated = await seal(clear.slice(0, -5), ctx);
  await assert.rejects(
    openSnapshot(
      { read: () => truncated },
      ctx,
      digest(truncated),
      memory,
      yes,
      generation,
    ),
  );
  await assert.rejects(
    openSnapshot(disk, ctx, hash, sqlite, () => false, generation),
  );
  let epoch = 0;
  const opened = await openSnapshot(
    disk,
    { ...ctx, generation: () => epoch },
    hash,
    memory,
    yes,
    generation,
  );
  t.after(opened.close);
  epoch++;
  assert.throws(() => opened.handle.list());
});

test("private profile imports only local modules and Node built-ins", () => {
  const dir = new URL("../portable/files/", import.meta.url);
  for (const name of readdirSync(dir)) {
    const source = readFileSync(new URL(name, dir), "utf8");
    for (const [, path] of source.matchAll(/from ["']([^"']+)["']/g))
      assert.match(path, /^(node:|\.\.?\/[a-z-]+\.mjs$)/);
    assert.doesNotMatch(source, /hypha|gallery|fable|astra|fetch\(/i);
  }
});

test("independent peer reads and edits an encrypted revision without the reference codec", async (t) => {
  const { exchange } = await import("./files-peer.mjs");
  const { source, disk, db, ctx, scan, requests } = fixture(t);
  const original = { ...item, contents: [ref] };
  await source.write(original, { expected: null, streams: [[0, [file]]] });
  const saved = source.read(item.id);
  const hash = await saveSnapshot(source, disk, ctx);
  source.close();
  copySnapshot(disk, db, ctx, hash);
  const packet = db.read(snapshotSlot(ctx.binding));
  const nextBinding = { ...ctx.binding, revisionId: hex() };
  await assert.rejects(exchange(packet, ctx, hex(), nextBinding));
  assert.equal(requests.size, 1);
  const result = await exchange(packet, ctx, hash, nextBinding);
  assert.equal(requests.size, 3);
  assert.equal(digest(result.packet), result.hash);
  const next = { ...ctx, binding: nextBinding };
  const slot = snapshotSlot(nextBinding);
  ctx.prepareReceipt(slot, result.hash);
  db.publish(slot, result.packet, () =>
    assert(ctx.authorized("save", workspace, nextBinding)),
  );
  scan();
  copySnapshot(db, disk, next, result.hash);
  const reopened = await openSnapshot(
    disk,
    next,
    result.hash,
    sqlite,
    yes,
    generation,
  );
  t.after(reopened.close);
  const row = reopened.handle.read(item.id);
  assert.notEqual(row.revision, saved.revision);
  assert.notEqual(row.nonce, saved.nonce);
  assert.deepEqual(row, {
    ...saved,
    revision: row.revision,
    nonce: row.nonce,
    links: [...saved.links, { workspace, id: "peer-change" }],
  });
  assert.deepEqual(await buffer(reopened.handle.openContent(ref)), file);
  assert.equal(requests.size, 4);
  scan();
});
