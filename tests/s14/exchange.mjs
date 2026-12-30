import assert from "node:assert/strict";
import { buffer } from "node:stream/consumers";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { memory } from "../../portable/memory.mjs";
import { sqlite } from "../../portable/sqlite.mjs";
import { host, transfer } from "../../portable/storage.mjs";
import { digest } from "../../portable/model.mjs";
import { database, directory, receipts } from "../../portable/files/stores.mjs";
import {
  saveSnapshot,
  openSnapshot,
  snapshotSlot,
  copySnapshot,
} from "../../portable/files/snapshot.mjs";
import { declare, catalog } from "../../interoperability/schema.mjs";
import { projection, discover } from "../../interoperability/index.mjs";
import * as A from "./a.mjs";
import * as B from "./b.mjs";
import fixture from "../fixtures/s14.json" with { type: "json" };

const yes = () => true,
  zero = () => 0,
  workspace = "notes",
  create = { expected: null };
const bytes = (x) => new TextEncoder().encode(x);
const blob = bytes("opaque evidence bytes"),
  file = { sha256: digest(blob), length: blob.length };
const missing = { sha256: digest("absent"), length: 6 };
const empty = { links: [], contents: [] };
const docs = fixture.definitions.map(bytes);
const ref = (row) => ({ workspace, id: row.id, revision: row.revision });
const body = { audience: "editor", scope: "example", expires: 2000 };
const { schema } = fixture;
const authorize = (h, root, audience = body.audience) =>
  discover(
    h,
    { ...body, audience, root },
    {
      generation: zero,
      now: () => 1000,
      authorized: (r) =>
        r.audience === audience &&
        r.scope === "example" &&
        r.revision === root.revision,
      target: (w) => (w === workspace ? h : undefined),
    },
  );
async function exchange(reverse, move) {
  const sender = reverse ? B : A,
    receiver = reverse ? A : B;
  const start = reverse ? sqlite : memory,
    end = reverse ? memory : sqlite;
  const root = host(start, yes),
    h = root.createWorkspace(workspace);
  const links = [
    { workspace: "elsewhere", id: "n" },
    { workspace, id: "v2" },
    { workspace: "elsewhere", id: "n" },
  ];
  const extra = JSON.parse(fixture.payload).extra;
  const note = {
    id: "n",
    schema,
    payload: sender.create("before", extra),
    links,
    contents: [file, missing],
  };
  const original = await h.write(note, { ...create, streams: [[0, [blob]]] });
  const evidence = {
    ...empty,
    id: "proof",
    links: [ref(original)],
    payload: Uint8Array.of(0, 255, 17),
  };
  await h.write(evidence, create);
  await h.write(
    { ...note, id: "v2", schema: { ...schema, version: "2" } },
    create,
  );
  await h.write(
    {
      ...note,
      id: "unknown",
      schema: { id: "other", version: "9" },
      payload: Uint8Array.of(255, 0, 127),
    },
    create,
  );
  await h.write(
    {
      ...note,
      id: "critical",
      payload: sender.create("fixed", { critical: false }),
    },
    create,
  );
  for (let i = 0; i < 2; i++)
    await h.write(
      declare("d" + i, {
        schema: { ...schema, version: String(i + 1) },
        sha256: digest(docs[i]),
        dependencies: [],
        extensions: { unfamiliar: ["x", null] },
      }),
      create,
    );
  const initial = h.list().rows.map((row) => h.read(row.id, row.revision));
  const entries = [...initial.map(ref), { ...ref(original), schema }];
  const first = await h.write(
    projection("index", { ...body, entries }),
    create,
  );
  const received = await move(h, end, 0);
  root.close();
  const x = received.handle;
  const view = authorize(x, ref(first));
  const delivered = [],
    receivedEntries = [];
  let cursor;
  do {
    const page = view.page({ size: 2, cursor });
    for (const { token, entry } of page.rows) {
      receivedEntries.push(entry);
      delivered.push(view.resolve(token));
    }
    cursor = page.next;
  } while (cursor);
  assert.deepEqual(delivered, [...initial, initial.find((r) => r.id === "n")]);
  const rows = new Map(delivered.map((r) => [r.id, r]));
  const evaluate = catalog([rows.get("d0"), rows.get("d1")], docs);
  const support = {
    schema,
    sha256: digest(docs[0]),
    validate: true,
    interpret: true,
    display: true,
    edit: true,
    replace: true,
  };
  const row = rows.get("n");
  assert(evaluate(row.schema, support).edit);
  assert.deepEqual(receiver.inspect(row), { title: "before", editable: true });
  assert.equal(
    evaluate(rows.get("unknown").schema, support).status,
    "unsupported",
  );
  assert.equal(receiver.inspect(rows.get("unknown")), null);
  const mixed = rows.get("v2");
  const level = evaluate(mixed.schema, {
    ...support,
    schema: mixed.schema,
    sha256: digest(docs[1]),
    edit: reverse,
  });
  assert(level.display && level.edit === reverse);
  assert.deepEqual(receiver.inspect(mixed), {
    title: "before",
    editable: reverse,
  });
  if (!reverse) assert.throws(() => receiver.rename(mixed, "no"), /restricted/);
  for (const key of ["critical", "unknown"])
    assert.throws(() => receiver.rename(rows.get(key), "no"), /restricted/);
  assert.deepEqual(
    await buffer(x.openContent(row.contents[0])),
    Buffer.from(blob),
  );
  assert.throws(() => x.openContent(row.contents[1]), { code: "unavailable" });
  assert.throws(() => x.resolve(row.links[0]), { code: "unavailable" });
  const changed = receiver.rename(row, "after");
  assert.deepEqual(changed.payload, bytes(fixture.edited));
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    x.write(changed, { expected: row.revision, signal: abort.signal }),
    { code: "interrupted" },
  );
  assert.deepEqual(x.read(row.id), row);
  const edited = await x.write(changed, { expected: row.revision });
  assert.notEqual(edited.revision, row.revision);
  await assert.rejects(x.write(changed, { expected: row.revision }), {
    code: "stale",
  });
  assert.throws(() => x.resolve(rows.get("proof").links[0]), { code: "stale" });
  const update = await x.write(
    projection("index", {
      ...body,
      audience: "origin",
      entries: receivedEntries.map((e) =>
        e.id === row.id ? { ...e, revision: edited.revision } : e,
      ),
    }),
    { expected: first.revision },
  );
  assert.throws(() => view.page(), { code: "unavailable" });
  const back = await move(x, start, 1);
  received.close();
  const y = back.handle;
  const returned = authorize(y, ref(update), "origin");
  const page = returned.page();
  assert.deepEqual(
    page.rows.map((r) => r.entry),
    entries.map((e) =>
      e.id === "n" ? { ...e, revision: edited.revision } : e,
    ),
  );
  for (const { token } of page.rows) {
    const actual = returned.resolve(token),
      prior = rows.get(actual.id);
    if (actual.id === "n") {
      assert.deepEqual(actual, {
        ...prior,
        payload: bytes(fixture.edited),
        revision: edited.revision,
        nonce: actual.nonce,
      });
      assert.equal(sender.inspect(actual).title, "after");
      assert.deepEqual(A.vendor(actual), extra.vendor);
    } else assert.deepEqual(actual, prior);
  }
  assert.deepEqual(y.read("proof").links, [ref(original)]);
  assert.throws(() => y.resolve(ref(original)), { code: "stale" });
  assert.deepEqual(await buffer(y.openContent(file)), Buffer.from(blob));
  assert.throws(() => y.openContent(missing), { code: "unavailable" });
  back.close();
}

export async function offline(reverse) {
  await exchange(reverse, async (h, backend) => {
    const dest = await transfer(h, backend, yes);
    return { handle: dest.openWorkspace(workspace), close: dest.close };
  });
}

// Used only in the external Wallet harness's disposable working directory.
export async function encrypted(context, select) {
  const dir = mkdtempSync("./s14-");
  const ledger = receipts(dir + "/host.db");
  let revision = 8;
  try {
    for (const reverse of [false, true]) {
      await exchange(reverse, async (h, backend, leg) => {
        const binding = {
          ...context.binding,
          revisionId: (revision++).toString(16).repeat(64),
        };
        const ctx = {
          ...context,
          binding,
          workspace,
          generation: zero,
          prepareReceipt: ledger.prepareReceipt,
        };
        select(binding);
        const disk = directory(dir),
          db = database(dir + "/files.db");
        const [from, to] = leg ? [db, disk] : [disk, db];
        const hash = await saveSnapshot(h, from, ctx);
        copySnapshot(from, to, ctx, hash);
        db.close();
        const hashFromHost = ledger.expected(snapshotSlot(binding));
        assert.equal(hashFromHost, hash);
        const store = leg ? directory(dir) : database(dir + "/files.db");
        try {
          return await openSnapshot(
            store,
            ctx,
            hashFromHost,
            backend,
            yes,
            zero,
          );
        } finally {
          store.close();
        }
      });
      console.log(
        "PASS S14 encrypted",
        reverse ? "B to A to B" : "A to B to A",
      );
    }
  } finally {
    ledger.close();
  }
  for (const name of readdirSync(dir)) {
    const ciphertext = readFileSync(dir + "/" + name);
    for (const marker of [
      blob,
      fixture.payload,
      fixture.edited,
      "castalia.s14.index",
      schema.id,
    ])
      assert(!ciphertext.includes(marker));
  }
}
