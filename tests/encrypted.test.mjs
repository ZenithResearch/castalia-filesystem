import { companions } from "./exchange-case.mjs";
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
  const { source, disk, db, ctx, scan, requests } = fixture(t);
  const original = { ...item, contents: [ref] };
  await source.write(original, { expected: null, streams: [[0, [file]]] });
  const saved = source.read(item.id);
  const compare = await companions(source, saved, ref);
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
  assert.throws(
    () =>
      db.publish(slot, result.packet, () => {
        throw Error("interrupted");
      }),
    /interrupted/,
  );
  assert.throws(() => db.read(slot));
  assert.equal(digest(db.read(snapshotSlot(ctx.binding))), hash);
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
  await compare(reopened.handle);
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

test("RQ1/F2 session and application callbacks cannot release a stale handle or publish", async (t) => {
  const { source, disk, ctx } = fixture(t);
  await put(source);
  let epoch = 0;
  const scoped = { ...ctx, generation: () => epoch };
  let committing = false;
  const faulty = {
    ...disk,
    publish(slot, data, guard) {
      disk.publish(slot, data, () => {
        committing = true;
        guard();
      });
    },
  };
  await assert.rejects(
    saveSnapshot(source, faulty, {
      ...scoped,
      authorized() {
        if (committing) epoch++;
        return true;
      },
    }),
    { code: "unavailable" },
  );
  assert.throws(() => disk.read(snapshotSlot(ctx.binding)));
  const fresh = { ...scoped, binding: { ...ctx.binding, revisionId: hex() } };
  const hash = await saveSnapshot(source, disk, fresh);
  for (const backend of [memory, sqlite]) {
    await assert.rejects(
      openSnapshot(
        disk,
        fresh,
        hash,
        backend,
        () => {
          epoch++;
          return true;
        },
        generation,
      ),
      { code: "unavailable" },
    );
    const opened = await openSnapshot(
      disk,
      fresh,
      hash,
      backend,
      (_, op) => {
        if (op === "read") epoch++;
        return true;
      },
      generation,
    );
    assert.throws(() => opened.handle.read(item.id), { code: "unavailable" });
    opened.close();
  }
});

import {
  statSync,
  chmodSync,
  writeFileSync,
  symlinkSync,
  mkdirSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { exchange } from "./files-peer.mjs";

test("RQ1/F4 and F6 require separate persistent private files", async (t) => {
  const { root, source, ctx } = fixture(t);
  const prev = process.umask(0o022);
  try {
    const insecure = join(root, "shared");
    mkdirSync(insecure, 0o755);
    assert.throws(() => directory(insecure));
    for (const factory of [database, receiptStore]) {
      for (const name of [
        "",
        ":memory:",
        "file::memory:?cache=shared",
        "file:temp?mode=memory",
        join(insecure, "db"),
        root,
      ]) {
        assert.throws(() => factory(name), { code: "unavailable" });
      }
      const path = join(root, factory.name);
      writeFileSync(path, "", { mode: 0o644 });
      assert.throws(() => factory(path));
      chmodSync(path, 0o600);
      symlinkSync(path, path + ".link");
      assert.throws(() => factory(path + ".link"));
      writeFileSync(path + "-journal", "", { mode: 0o644 });
      assert.throws(() => factory(path));
      rmSync(path + "-journal");
      const store = factory(path);
      store.close();
    }
    await put(source);
    for (const mode of ["delete", "wal"]) {
      const path = join(root, mode + ".db"),
        index = path + ".receipt";
      if (mode === "wal") {
        database(path).close();
        const sql = new DatabaseSync(path);
        assert.equal(
          sql.prepare("PRAGMA journal_mode=WAL").get().journal_mode,
          mode,
        );
        sql.close();
      }
      let store = database(path),
        journal = receiptStore(index);
      const scope = {
        ...ctx,
        binding: { ...ctx.binding, revisionId: hex() },
        prepareReceipt: journal.prepareReceipt,
      };
      const slot = snapshotSlot(scope.binding);
      const hash = await saveSnapshot(
        source,
        {
          ...store,
          publish(k, data, guard) {
            store.publish(k, data, () => {
              for (const p of [
                path,
                index,
                ...(mode === "wal"
                  ? [path + "-wal", path + "-shm"]
                  : [path + "-journal"]),
              ])
                assert.equal(statSync(p).mode & 0o777, 0o600);
              guard();
            });
          },
        },
        scope,
      );
      store.close();
      journal.close();
      store = database(path);
      journal = receiptStore(index);
      assert.equal(journal.expected(slot), hash);
      const opened = await openSnapshot(
        store,
        scope,
        journal.expected(slot),
        sqlite,
        yes,
        generation,
      );
      assert.deepEqual(opened.handle.read(item.id), source.read(item.id));
      opened.close();
      store.close();
      journal.close();
    }
  } finally {
    process.umask(prev);
  }
});

test("RQ1/F5 and F7 private parser errors, canonical and delayed shared bytes", async (t) => {
  const { source, disk, ctx } = fixture(t);
  await put(source);
  await source.write({ ...item, id: "second" }, { expected: null });
  await saveSnapshot(source, disk, ctx);
  const clear = Buffer.from(
    await unseal(disk.read(snapshotSlot(ctx.binding)), ctx),
  );
  const frames = [];
  for (let p = 0; p < clear.length; ) {
    const end = p + 5 + clear.readUInt32BE(p + 1);
    frames.push(clear.subarray(p, end));
    p = end;
  }
  assert.deepEqual(
    frames.map((f) => f[0]),
    [0, 1, 2, 3, 1, 2, 4],
  );
  async function packet(bytes) {
    const scope = { ...ctx, binding: { ...ctx.binding, revisionId: hex() } };
    const data = await seal(bytes, scope);
    return {
      read: (allow = yes) =>
        openSnapshot(
          { read: () => data },
          scope,
          digest(data),
          memory,
          allow,
          generation,
        ),
      edit: () =>
        exchange(data, scope, digest(data), {
          ...scope.binding,
          revisionId: hex(),
        }),
    };
  }
  for (const [order, valid, present] of [
    [[0, 1, 2, 4, 5, 3, 6], true, true],
    [[0, 1, 2, 4, 5, 6], true, false],
    [[0, 1, 2, 3, 4, 5, 3, 6], false],
    [[0, 3, 1, 2, 4, 5, 6], false],
  ]) {
    const sample = await packet(Buffer.concat(order.map((i) => frames[i])));
    if (!valid) {
      await assert.rejects(sample.read(), { code: "integrity" });
      await assert.rejects(sample.edit());
      continue;
    }
    const opened = await sample.read();
    assert.deepEqual(opened.handle.read("second"), source.read("second"));
    if (present)
      assert.deepEqual(await buffer(opened.handle.openContent(ref)), file);
    else assert.throws(() => opened.handle.openContent(ref));
    opened.close();
    await sample.edit();
  }
  const marker = "PRIVATE_MARKER";
  clear.write(marker, frames[0].length + 5);
  const malformed = await packet(clear);
  const logs = [];
  for (const name of ["error", "warn", "log", "info", "debug"])
    t.mock.method(console, name, (...args) => logs.push(args));
  const safe = (error) => {
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(
      [
        error.message,
        error.stack,
        JSON.stringify(error),
        inspect(error),
        inspect(logs),
      ].join(" "),
      /PRIVATE_MA|private-path/,
    );
    return true;
  };
  await assert.rejects(
    malformed.read(() => false),
    (e) => e.code === "unavailable" && safe(e),
  );
  await assert.rejects(
    malformed.read(),
    (e) => e.code === "integrity" && safe(e),
  );
  await assert.rejects(malformed.edit(), safe);
});

for (const expected of [65411, 65412, 65482, 65483]) {
  test("RQ1/F8 peer metadata bytes " + expected, async (t) => {
    const { source, disk, ctx } = fixture(t);
    const row = { id: "near", links: [], contents: [ref] };
    const size = () => Buffer.byteLength(JSON.stringify(row));
    const link = {
      id: "a".repeat(160),
      workspace: "w".repeat(160),
      label: "l".repeat(160),
    };
    while (size() + JSON.stringify(link).length + 1 <= expected)
      row.links.push(link);
    while (size() + 190 <= expected)
      row.links.push({ id: "i".repeat(160), workspace: "w" });
    const missing = expected - size();
    if (missing > 26) row.links.push({ id: "i", workspace: "w" });
    while (size() < expected) {
      let l = row.links.find(
        (v) =>
          v.label?.length < 160 ||
          v.workspace.length < 160 ||
          v.id.length < 160,
      );
      if (!l) throw Error("construction failed");
      if (l.workspace.length < 160) l.workspace += "w";
      else l.id += "i";
    }
    const r = await source.write(
      { ...row, payload: new Uint8Array() },
      { expected: null, streams: [[0, [file]]] },
    );
    const packetHash = await saveSnapshot(source, disk, ctx);
    const opened = await openSnapshot(
      disk,
      ctx,
      packetHash,
      sqlite,
      yes,
      generation,
    );
    const { payload, ...meta } = opened.handle.read(row.id);
    const after = {
      ...row,
      links: [...row.links, { workspace, id: "peer-change" }],
    };

    t.after(opened.close);
    assert.equal(size(), expected);
    assert.equal(JSON.stringify(meta).length, expected + 125);
    const edit = opened.handle.write(
      { ...after, payload },
      { expected: r.revision },
    );
    const peer = exchange(
      disk.read(snapshotSlot(ctx.binding)),
      ctx,
      packetHash,
      { ...ctx.binding, revisionId: hex() },
    );
    if (expected === 65483) {
      await Promise.all([
        assert.rejects(edit, { code: "limit" }),
        assert.rejects(peer, /peer refused/),
      ]);
    } else {
      await edit;
      const result = await peer;
      assert.equal(digest(result.packet), result.hash);
    }
  });
}

test("RQ1/F2 source Files revocation in filtered lists and a different session's final guard", async (t) => {
  const { source, disk, db, ctx } = fixture(t);
  await put(source);
  const hash = await saveSnapshot(source, disk, ctx);
  let epoch = 0;
  const from = { ...ctx, generation: () => epoch };
  for (const backend of [memory, sqlite]) {
    for (const decision of [true, false]) {
      const access = await openSnapshot(
        disk,
        from,
        hash,
        backend,
        (_, op, key) => {
          if (op === "list" && key) {
            epoch++;
            return decision;
          }
          return true;
        },
        generation,
      );
      assert.throws(() => access.handle.list(), { code: "unavailable" });
      access.close();
    }
    for (const store of [disk, db]) {
      const access = await openSnapshot(
        disk,
        from,
        hash,
        backend,
        yes,
        generation,
      );
      let final = false;
      const target = {
        ...ctx,
        binding: { ...ctx.binding, revisionId: hex() },
        authorized() {
          if (final) epoch++;
          return true;
        },
      };
      const gated = {
        ...store,
        publish(slot, data, guard) {
          store.publish(slot, data, () => {
            final = true;
            guard();
          });
        },
      };
      await assert.rejects(saveSnapshot(access.handle, gated, target), {
        code: "unavailable",
      });
      assert.throws(() => store.read(snapshotSlot(target.binding)));
      access.close();
    }
  }
});

for (const scenario of ["open denied", "open revoked", "save stale"])
  test(
    "Files v1 checks application access before Wallet dispatch: " + scenario,
    async (t) => {
      const { source, disk, db, ctx, requests } = fixture(t);
      const saved = await put(source);
      const hash = await saveSnapshot(source, disk, ctx);
      let epoch = 0,
        dispatches = 0;
      const provider = {
        ...ctx.provider,
        async getSubject() {
          if (scenario === "open revoked") epoch++;
          if (scenario === "save stale" && !epoch++)
            source.delete(item.id, saved.revision);
          return ctx.provider.getSubject();
        },
        wrapFilesKey(r) {
          dispatches++;
          return ctx.provider.wrapFilesKey(r);
        },
        unwrapFilesKey(r) {
          dispatches++;
          return ctx.provider.unwrapFilesKey(r);
        },
      };
      const next = { ...ctx, provider };
      if (scenario === "save stale") {
        next.binding = { ...ctx.binding, revisionId: hex() };
        await assert.rejects(saveSnapshot(source, db, next), { code: "stale" });
      } else {
        await assert.rejects(
          openSnapshot(
            disk,
            next,
            hash,
            memory,
            () => scenario !== "open denied",
            () => epoch,
          ),
          { code: "unavailable" },
        );
      }
      assert.equal(dispatches, 0);
      assert.equal(requests.size, 1);
    },
  );
