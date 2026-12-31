import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { mkdtempSync } from "node:fs";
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
import samples from "../fixtures/s15.json" with { type: "json" };

export const bytes = (text) => new TextEncoder().encode(text);
export const encode = (value) => bytes(JSON.stringify(value));
export const schema = (kind, version = "1") => ({
  id: "example." + kind,
  version,
});
export const item = (id, kind, data) => ({
  id,
  schema: schema(kind),
  payload: encode(data),
  links: [],
  contents: [],
});
export const content = (label, b) => ({
  label,
  sha256: digest(b),
  length: b.length,
});
export const workspace = "cards",
  pin = ({ id, revision }) => ({ workspace, id, revision });
const yes = () => true,
  zero = () => 0;
const roles = ["original", "scanPreview", "display"];
const sample = {
  document: bytes("Synthetic signed invoice 7"),
  assets: roles.map(bytes),
};
const manifest = Object.keys(samples).map((kind) => {
  const doc = bytes("S15 disposable client brief 1 / " + kind);
  const pair = schema(kind);
  return {
    doc,
    schema: pair,
    sha256: digest(doc),
    validate: true,
    display: true,
    interpret: true,
    edit: kind !== "contact",
    replace: kind !== "contact",
  };
});

async function populate(
  h,
  { document, assets, documentId = "7", artId = "7", assetIds = roles },
) {
  function* chunks(blob) {
    for (let offset = 0; offset < blob.length; offset += h.limits.chunk)
      yield blob.subarray(offset, offset + h.limits.chunk);
  }
  const put = (row, blobs = []) => {
    const seen = new Set(),
      streams = [];
    for (const [i, blob] of blobs.entries()) {
      const hash = row.contents[i].sha256;
      if (seen.has(hash)) continue;
      seen.add(hash);
      streams.push([i, chunks(blob)]);
    }
    return h.write(row, { expected: null, streams });
  };
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const source = await put(
    {
      ...item("file", "source", { domainId: documentId }),
      contents: [content("signed", document)],
    },
    [document],
  );
  const other = bytes("another invoice");
  await put(
    {
      ...item("other", "source", { domainId: documentId }),
      contents: [content("signed", other)],
    },
    [other],
  );
  const art = await put(
    {
      ...item("media", "media", { domainId: artId, assetIds }),
      contents: assets.map((b, i) => content(roles[i], b)),
    },
    assets,
  );
  const contact = await put(item("party", "contact", samples.contact));
  const card = await put({
    ...item("caption", "invoice", samples.invoice),
    links: [
      pin(source),
      { workspace, id: "missing", label: "opaque" },
      pin(contact),
    ],
  });
  await put({ ...item("credit", "art", samples.art), links: [pin(art)] });
  await put({
    ...item("history", "history", {
      observed: "directory",
      approval: "selected-key-only",
    }),
    links: [pin(contact)],
  });
  await put({
    ...item("signature", "proof", null),
    payload: encode({
      signature: sign(null, document, privateKey).toString("base64"),
      digest: source.contents[0].sha256,
      publicKey: publicKey.export({ type: "spki", format: "pem" }),
    }),
    links: [pin(source)],
  });
  await put({
    ...item("old", "future", null),
    payload: Uint8Array.of(255, 0, 42),
    links: [pin(card)],
  });
  await put(item("partial", "selection", { title: "Study" }));
  for (const [i, { schema, sha256 }] of manifest.entries())
    await put(declare("spec" + i, { schema, sha256, dependencies: [] }));
}

function index(h, root, audience) {
  return discover(
    h,
    { root, audience, scope: "edit" },
    {
      generation: zero,
      now: () => 1,
      authorized: (r) =>
        r.workspace === workspace &&
        r.id === root.id &&
        r.revision === root.revision &&
        r.audience === audience &&
        r.scope === "edit",
      target: (w) => (w === workspace ? h : undefined),
    },
  );
}
function consume(view, client) {
  const page = view.page();
  const rows = new Map(
    page.rows.map(({ token }) => {
      const row = view.resolve(token);
      return [row.id, row];
    }),
  );
  const check = catalog(
    manifest.map((_, i) => rows.get("spec" + i)),
    manifest.map((m) => m.doc),
  );
  const cards = {};
  for (const [id, i] of [
    ["caption", 0],
    ["credit", 1],
    ["party", 2],
  ]) {
    const row = rows.get(id);
    const support = check(row.schema, manifest[i]);
    assert(support.display);
    const value = client.inspect(row);
    assert.equal(value.editable, support.edit);
    cards[id] = value;
  }
  assert.deepEqual(cards.party, {
    ...samples.contact,
    trusted: false,
    editable: false,
  });
  assert.equal(cards.caption.role, "signerKey");
  assert.equal(cards.credit.role, "creditedMaker");
  assert.equal(cards.caption.ref, cards.credit.ref);
  for (const id of ["partial", "old"]) {
    const row = rows.get(id);
    assert.equal(check(row.schema, manifest[0]).status, "unsupported");
    assert.equal(client.inspect(row), null);
    assert.throws(() => client.rename(row, "no"), /restricted/);
  }
  return { cards, rows, entries: page.rows.map((r) => r.entry) };
}

// Both editors have explicit complete-view approval. Limited recipients are tested separately.
export async function trial(reverse, move = offline, source = sample) {
  const [start, end, origin, peer] = reverse
    ? [sqlite, memory, B, A]
    : [memory, sqlite, A, B];
  const owner = host(start, yes),
    h = owner.createWorkspace(workspace);
  await populate(h, source);
  const originals = h.list().rows.map((r) => h.read(r.id, r.revision));
  const publish = (audience, entries) =>
    projection("index", { audience, scope: "edit", expires: 100, entries });
  const first = await h.write(publish("peer", originals.map(pin)), {
    expected: null,
  });
  const inbox = await move(h, end, 0);
  owner.close();
  const x = inbox.handle,
    view = index(x, pin(first), "peer");
  const { cards, rows, entries } = consume(view, peer);
  assert.equal(cards.caption.title, cards.credit.title);
  assert.throws(() => x.resolve(rows.get("caption").links[1]), {
    code: "unavailable",
  });
  const edits = new Map();
  for (const id of ["caption", "credit"]) {
    const row = rows.get(id),
      title = id + " revised",
      change = peer.rename(row, title);
    const expected = row.revision;
    await assert.rejects(
      x.write(change, { expected, signal: AbortSignal.abort() }),
      { code: "interrupted" },
    );
    assert.deepEqual(x.read(id), row);
    const edited = await x.write(change, { expected });
    await assert.rejects(x.write(change, { expected }), { code: "stale" });
    assert.notEqual(edited.revision, expected);
    edits.set(id, x.read(id, edited.revision));
  }
  assert.throws(() => x.resolve(rows.get("old").links[0]), { code: "stale" });
  const updated = await x.write(
    publish(
      "origin",
      entries.map((e) => (edits.has(e.id) ? pin(edits.get(e.id)) : e)),
    ),
    { expected: first.revision },
  );
  assert.throws(() => view.page(), { code: "unavailable" });
  const back = await move(x, start, 1);
  inbox.close();
  const y = back.handle,
    returned = consume(index(y, pin(updated), "origin"), origin);
  assert.deepEqual(
    returned.entries,
    originals.map((r) => pin(edits.get(r.id) ?? r)),
  );
  for (const before of originals) {
    const id = before.id,
      after = returned.rows.get(id);
    if (!edits.has(id)) assert.deepEqual(after, before);
    else {
      const title = id + " revised";
      assert.equal(returned.cards[id].title, title);
      const expected = edits.get(id);
      assert.deepEqual(after, {
        ...before,
        revision: expected.revision,
        nonce: expected.nonce,
        payload: encode({
          ...samples[id === "caption" ? "invoice" : "art"],
          title,
        }),
      });
    }
  }
  const received = returned.rows;
  assert.throws(() => y.resolve(received.get("old").links[0]), {
    code: "stale",
  });
  assert.deepEqual(received.get("history").links, [pin(received.get("party"))]);
  const proof = received.get("signature"),
    file = received.get("file");
  assert.deepEqual(proof.links, [pin(file)]);
  const other = received.get("other");
  assert.deepEqual(
    file.payload,
    encode({ domainId: source.documentId ?? "7" }),
  );
  assert.deepEqual(other.payload, file.payload);
  assert.notEqual(other.id, file.id);
  assert.deepEqual(
    await buffer(y.openContent(other.contents[0])),
    Buffer.from("another invoice"),
  );
  assert.deepEqual(
    received.get("media").payload,
    encode({
      domainId: source.artId ?? "7",
      assetIds: source.assetIds ?? roles,
    }),
  );
  assert.deepEqual(received.get("credit").links, [pin(received.get("media"))]);
  assert.deepEqual(received.get("caption").links[0], pin(file));
  assert.deepEqual(received.get("old").links, [pin(rows.get("caption"))]);
  assert.deepEqual(received.get("old").payload, Uint8Array.of(255, 0, 42));
  const {
    signature,
    publicKey,
    digest: hash,
  } = JSON.parse(new TextDecoder().decode(proof.payload));
  const doc = await buffer(y.openContent(file.contents[0]));
  assert.deepEqual(doc, Buffer.from(source.document));
  assert.equal(hash, digest(doc));
  assert(verify(null, doc, publicKey, Buffer.from(signature, "base64")));
  assert(
    !verify(
      null,
      Buffer.concat([doc, Buffer.of(0)]),
      publicKey,
      Buffer.from(signature, "base64"),
    ),
  );
  assert.deepEqual(
    received.get("media").contents.map((c) => c.label),
    roles,
  );
  for (const [i, c] of received.get("media").contents.entries())
    assert.deepEqual(
      await buffer(y.openContent(c)),
      Buffer.from(source.assets[i]),
    );
  back.close();
}
async function offline(h, backend) {
  const dest = await transfer(h, backend, yes);
  return { handle: dest.openWorkspace(workspace), close: dest.close };
}
export async function encrypted(context, select) {
  const dir = mkdtempSync("./s15-");
  const ledger = receipts(dir + "/host.db");
  let serial = 32;
  try {
    for (const reverse of [false, true]) {
      await trial(reverse, async (h, backend, leg) => {
        const binding = {
          ...context.binding,
          revisionId: (serial++).toString(16).padStart(64, "0"),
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
        const expected = ledger.expected(snapshotSlot(binding));
        assert.equal(expected, hash);
        const reopened = leg ? directory(dir) : database(dir + "/files.db");
        try {
          return await openSnapshot(
            reopened,
            ctx,
            expected,
            backend,
            yes,
            zero,
          );
        } finally {
          reopened.close();
        }
      });
      console.log(
        "PASS S15 encrypted",
        reverse ? "B to A to B" : "A to B to A",
      );
    }
  } finally {
    ledger.close();
  }
}
