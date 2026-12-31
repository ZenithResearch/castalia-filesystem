// E5 wire-level trials. Synthetic custody fields exercise parsing only.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fixture from "./fixtures/e5.json" with { type: "json" };
import * as peer from "./e5/peer.mjs";
import * as reference from "../portable/files/large-codec.mjs";
import { negotiate, legacy } from "../portable/files/v2.mjs";
import { inspectPackage } from "../portable/files/seal.mjs";
import {
  encryptShipment,
  decryptShipment,
} from "../portable/files/shipping-contract.mjs";
import { digest, revision } from "../portable/model.mjs";

const format = "castalia.portable.files.v2";
const { workspace } = fixture;
const block = 65536;
const guard = () => {};
const json = (value) => Buffer.from(JSON.stringify(value));
const empty = Buffer.alloc(0);
const codecs = [reference, peer];

function context() {
  const hex = () => randomBytes(32).toString("hex");
  const binding = {
    schema: "castalia.files-key-binding.v1",
    ownerMemberKey: hex(),
    serviceId: hex(),
    storageAccountId: "test",
    namespaceId: hex(),
    workspaceId: hex(),
    submissionId: hex(),
    revisionId: hex(),
  };
  const envelope = {
    schema: "castalia.files-key-envelope.v1",
    binding,
    nonce: randomBytes(12).toString("base64url"),
    ciphertext: randomBytes(48).toString("base64url"),
  };
  const nonce = randomBytes(12);
  const header = json({ format, envelope, nonce: nonce.toString("base64url") });
  return {
    key: randomBytes(32),
    nonce,
    envelope,
    binding,
    header,
    workspace,
    guard,
  };
}

function example(files) {
  const body = {
    ...fixture.row,
    payload: new Uint8Array(Buffer.from(fixture.row.payload, "base64")),
    contents: files.map((b) => ({ sha256: digest(b), length: b.length })),
  };
  const row = { ...body, ...revision(workspace, body, fixture.nonce) };
  return { rows: [row], available: files.map(digest), files };
}

function document({ rows, available }) {
  return {
    format,
    workspace,
    rows: rows.map((row) => ({
      ...row,
      payload: Buffer.from(row.payload).toString("base64"),
    })),
    available,
  };
}

function prefix(body) {
  const b = Buffer.alloc(1048576);
  b.writeUInt32BE(body.length);
  body.copy(b, 4);
  return b;
}

function framed(parts) {
  return Buffer.concat(
    parts.flatMap((b) => {
      const n = Buffer.alloc(4);
      n.writeUInt32BE(b.length);
      return [n, b];
    }),
  );
}

function inspection(codec, ctx, packet, expected = digest(framed(packet))) {
  return codec.inspect({ ...ctx, parts: () => packet, expected });
}

async function write(codec, sample, overrides = {}) {
  const ctx = context(),
    packet = [];
  const expected = await codec.encode({
    ...ctx,
    ...sample,
    *source(hash) {
      const b = sample.files[sample.available.indexOf(hash)];
      for (let i = 0; i < b.length; i += 7001) yield b.subarray(i, i + 7001);
    },
    push: (b) => packet.push(b),
    ...overrides,
  });
  assert.equal(expected, digest(framed(packet)));
  return { ctx, packet, expected };
}

// Use the frozen Web Crypto primitive so invalid private metadata still has
// a valid tag and receipt. Every generated shipment gets fresh key material.
async function seal(meta, tail = empty) {
  const ctx = context();
  const { ciphertext } = await encryptShipment(
    Buffer.concat([meta, tail]),
    ctx.key,
    ctx.binding,
    ctx.nonce,
  );
  const packet = [ctx.header];
  const end = ciphertext.length - 16;
  for (let i = 0; i < end; i += block)
    packet.push(Buffer.from(ciphertext.subarray(i, Math.min(i + block, end))));
  packet.push(Buffer.from(ciphertext.subarray(end)));
  return { ctx, packet };
}

function readItem(stream, hash, expected) {
  const it = stream(hash);
  let offset = 0;
  for (;;) {
    const { done, value } = it.next();
    if (done) {
      assert.deepEqual(value, { verified: true, length: expected.length });
      assert.equal(offset, expected.length);
      return;
    }
    assert.ok(
      value instanceof Uint8Array && value.length > 0 && value.length <= block,
    );
    assert.equal(value.buffer.byteLength, value.length);
    assert.ok(expected.subarray(offset, offset + value.length).equals(value));
    offset += value.length;
    value.fill(0); // must not affect any neighboring object or later replay
  }
}

const many = (n) =>
  example(Array.from({ length: n }, (_, i) => Buffer.from([i])));
const minimum = example([empty]);
const neighbors = example([
  Buffer.of(5),
  Buffer.alloc(block + 5, 7),
  empty,
  Buffer.of(9, 10),
]);
const blank = { rows: [], available: [], files: [] };

test("published E5 fixture pins the S10 state", () => {
  assert.deepEqual(document(minimum).rows[0], {
    ...fixture.row,
    nonce: fixture.nonce,
    revision:
      "30f790a2b98b7c1503ecea12c84bf9072038812e29a4e771cb0f517e70f43656",
  });
});

for (const [name, writer, reader] of [
  ["reference to peer", reference, peer],
  ["peer to reference", peer, reference],
]) {
  test(
    name + " preserves canonical bytes and matches shipping decryption",
    async () => {
      for (const sample of [blank, minimum, neighbors, many(32)]) {
        const { ctx, packet, expected } = await write(writer, sample);
        assert.ok(packet[0].equals(ctx.header));
        assert.equal(packet.at(-1).length, 16);
        assert.ok(packet.slice(1, -2).every((b) => b.length === block));
        const plain = await decryptShipment(
          Buffer.concat(packet.slice(1)),
          ctx.key,
          ctx.binding,
          ctx.nonce.toString("base64url"),
        );
        const wanted = Buffer.concat([
          prefix(json(document(sample))),
          ...sample.files,
        ]);
        assert.ok(wanted.equals(plain));
        const info = inspection(reader, ctx, packet, expected);
        assert.deepEqual(info.sums, packet.map(digest));
        const result = reader.decode({ ...ctx, parts: () => packet, info });
        assert.deepEqual(result.rows, sample.rows);
        assert.deepEqual(result.available, sample.available);
        sample.files.forEach((b, i) =>
          readItem(result.stream, sample.available[i], b),
        );
        assert.throws(() => result.stream(digest(Buffer.of(222))).next());
      }
    },
  );

  test(
    name + " refuses interrupted or invalid source and excessive availability",
    async () => {
      await assert.rejects(write(writer, many(33)));
      for (const chunks of [
        [],
        [empty],
        [Buffer.of(0)],
        [Buffer.alloc(block + 1)],
      ])
        await assert.rejects(
          write(writer, example([Buffer.of(1)]), { source: () => chunks }),
        );
      await assert.rejects(
        write(writer, neighbors, {
          async *source() {
            yield Buffer.of(5);
            throw Error("interrupted");
          },
        }),
        /interrupted/,
      );
    },
  );

  test(
    name + " checks replay, cancellation, early termination and tag",
    async () => {
      const { ctx, packet } = await write(writer, neighbors);
      const info = inspection(reader, ctx, packet);
      const args = { ...ctx, info, parts: () => packet };
      assert.throws(() => reader.decode({ ...args, workspace: "other" }));
      assert.throws(() => reader.decode({ ...args, key: randomBytes(32) }));
      let valid = true;
      const out = reader.decode({
        ...args,
        guard() {
          if (!valid) throw Error("revoked");
        },
      });
      const it = out.stream(neighbors.available[1]);
      assert.equal(it.next().done, false);
      assert.deepEqual(it.return(), { done: true, value: undefined });
      const active = out.stream(neighbors.available[1]);
      assert.equal(active.next().done, false);
      valid = false;
      assert.throws(() => active.next(), /revoked/);
      valid = true;
      packet[17][0] ^= 1;
      assert.throws(() => out.stream(neighbors.available[0]).next());
      assert.throws(() => reader.decode(args));
      packet[17][0] ^= 1;
      packet.at(-1)[0] ^= 1;
      const revised = inspection(reader, ctx, packet);
      assert.throws(() => reader.decode({ ...args, info: revised }));
    },
  );
}

test("explicit negotiation only, unchanged legacy inspector rejects v2", async () => {
  const both = [legacy, format];
  assert.equal(negotiate(legacy, both), legacy);
  assert.equal(negotiate(format, both), format);
  assert.throws(() => negotiate(undefined, both));
  assert.throws(() => negotiate(format, [legacy]));
  assert.throws(() => negotiate("unknown", ["unknown"]));
  const { ctx, packet } = await write(reference, blank);
  assert.throws(() => inspectPackage(framed(packet), ctx.binding));
});

test("inspect rejects noncanonical headers, wrong binding or receipt and bad framing", async () => {
  const { ctx, packet } = await write(peer, blank);
  const header = JSON.parse(ctx.header);
  const tail = packet.slice(1);
  for (const codec of codecs) {
    assert.throws(() => inspection(codec, ctx, packet, digest(empty)));
    const binding = { ...ctx.binding, revisionId: digest(empty) };
    assert.throws(() => inspection(codec, { ...ctx, binding }, packet));
    for (const first of [
      json({ ...header, format: legacy }),
      json({ ...header, format: "unknown" }),
      json({ ...header, nonce: header.nonce + "=" }),
      json({ envelope: header.envelope, format, nonce: header.nonce }),
      Buffer.concat([ctx.header, Buffer.of(32)]),
      Buffer.alloc(4097),
    ])
      assert.throws(() => inspection(codec, ctx, [first, ...tail]));
    for (const broken of [
      [],
      packet.slice(0, -1),
      [...packet, Buffer.of(0)],
      [...packet.slice(0, -2), packet.at(-2).subarray(1), packet.at(-1)],
      [ctx.header, tail[0].subarray(1), ...tail.slice(1), Buffer.alloc(16)],
      [...packet.slice(0, -1), Buffer.alloc(15)],
    ])
      assert.throws(() => inspection(codec, ctx, broken));
  }
});

test("authenticated noncanonical, incomplete or inconsistent plaintext fails before release", async () => {
  async function refuse(label, meta, tail) {
    const { ctx, packet } = await seal(meta, tail);
    for (const codec of codecs) {
      const info = inspection(codec, ctx, packet);
      assert.throws(
        () => codec.decode({ ...ctx, parts: () => packet, info }),
        label,
      );
    }
  }
  const doc = document(minimum),
    [row] = doc.rows;
  const bytes = json(doc);
  const pad = prefix(bytes);
  pad[pad.length - 1] = 1;
  await refuse("padding", pad);
  await refuse("missing manifest", Buffer.alloc(1048576));
  await refuse(
    "BOM",
    prefix(Buffer.concat([Buffer.from([239, 187, 191]), bytes])),
  );
  await refuse(
    "duplicate field",
    prefix(Buffer.from('{"workspace":"example",' + bytes.subarray(1))),
  );
  await refuse("whitespace", prefix(Buffer.concat([bytes, Buffer.of(32)])));
  await refuse("trailing content", prefix(bytes), Buffer.of(0));
  const { nonce, ...unstamped } = row;
  for (const [label, change] of [
    ["legacy", { format: legacy }],
    ["wrong workspace", { workspace: "different" }],
    ["repeated identity", { rows: [row, row] }],
    ["missing nonce", { rows: [unstamped] }],
    ["wrong pin", { rows: [{ ...row, revision: digest(empty) }] }],
    ["unpadded", { rows: [{ ...row, payload: "AP8" }] }],
    ["repeated digest", { available: [...doc.available, ...doc.available] }],
    ["unknown digest", { available: [digest(Buffer.of(0))] }],
  ])
    await refuse(label, prefix(json({ ...doc, ...change })));
  const over = many(33);
  await refuse(
    "availability cap",
    prefix(json(document(over))),
    Buffer.concat(over.files),
  );
  const pair = many(2),
    meta = prefix(json(document(pair)));
  await refuse("content missing", meta, Buffer.of(0));
  await refuse("wrong digest", meta, Buffer.of(0, 2));
  const reversed = document(pair);
  reversed.available.reverse();
  await refuse("availability order", prefix(json(reversed)), Buffer.of(1, 0));
});

test("Web Crypto shipment accepts reordered row, pinned foreign links and unresolved contents", async () => {
  const body = {
    payload: new Uint8Array([255]),
    contents: [
      { sha256: digest(Buffer.of(2)), length: 1 },
      ...fixture.row.contents,
    ],
    id: "opaque",
    links: [{ id: "other", workspace: "foreign", revision: digest(empty) }],
  };
  const row = { ...revision(workspace, body, fixture.nonce), ...body };
  const sample = { rows: [row], available: [digest(empty)] };
  const { ctx, packet } = await seal(prefix(json(document(sample))));
  for (const codec of codecs) {
    const info = inspection(codec, ctx, packet);
    const out = codec.decode({ ...ctx, parts: () => packet, info });
    assert.deepEqual(out.rows, [row]);
    assert.deepEqual(Object.keys(out.rows[0]), Object.keys(row));
    assert.throws(() => out.stream(body.contents[0].sha256).next());
    readItem(out.stream, digest(empty), empty);
  }
});
