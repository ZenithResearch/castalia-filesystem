// Test oracle for synthetic Files packets. Edits only the first row.
// Its only shared dependency is the existing public Wallet request contract.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  buildFilesConsent,
  parseFilesKeyBinding,
  parseFilesKeyEnvelope,
} from "../portable/files/files-key-contract.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => Buffer.from(JSON.stringify(value));
const format = "castalia.portable.files.v1";
const max = 16 * 1024 * 1024;
function expect(ok) {
  if (!ok) throw Error("independent conformance peer refused input");
}
function word(count) {
  const n = Buffer.alloc(4);
  n.writeUInt32BE(count);
  return n;
}
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, sorted(value[k])]),
  );
}

function edit(clear, workspace) {
  let offset = 0;
  function take(tag, limit) {
    expect(clear[offset] === tag && offset + 5 <= clear.length);
    const n = clear.readUInt32BE(offset + 1);
    offset += 5;
    expect(n <= limit && offset + n <= clear.length);
    const part = clear.subarray(offset, offset + n);
    offset += n;
    return part;
  }
  const name = take(0, 160);
  expect(name.equals(Buffer.from(workspace)));
  const rows = [],
    ids = new Set(),
    lengths = new Map(),
    blobs = new Map();
  let budget = 4 * max;
  while (clear[offset] === 1) {
    // Stamp overhead is outside the logical metadata + payload budget.
    const raw = take(1, 65536 + 256);
    const input = parse(raw);
    const { revision, nonce, ...metadata } = input;
    const payload = take(2, 65536);
    expect(json(metadata).length + payload.length <= 65536);
    validate(metadata);
    expect(!ids.has(metadata.id));
    ids.add(metadata.id);
    const stamp = (id) =>
      sha(json([workspace, id, sorted(metadata), sha(payload)]));
    expect(
      typeof nonce === "string" &&
        /^[0-9a-f-]{36}$/.test(nonce) &&
        stamp(nonce) === revision,
    );
    const local = new Set();
    for (const ref of metadata.contents) {
      const hash = ref.sha256;
      expect(!lengths.has(hash) || lengths.get(hash) === ref.length);
      lengths.set(hash, ref.length);
      budget -= ref.length;
      expect(budget >= 0);
      local.add(hash);
    }
    while (clear[offset] === 3) {
      const blob = take(3, 4194304),
        hash = sha(blob);
      expect(
        local.has(hash) &&
          !blobs.has(hash) &&
          lengths.get(hash) === blob.length,
      );
      blobs.set(hash, blob);
    }
    rows.push({ raw, metadata, payload, stamp });
  }
  take(4, 0);
  expect(offset === clear.length && rows.length);
  const first = rows[0];
  expect(first.metadata.links.length < 256);
  first.metadata.links.push({ workspace, id: "peer-change" });
  expect(json(first.metadata).length + first.payload.length <= 65536);
  const nonce = randomUUID();
  first.raw = json({ ...first.metadata, nonce, revision: first.stamp(nonce) });
  const frames = [];
  function emit(tag, part) {
    frames.push(Buffer.from([tag]), word(part.length), part);
  }
  emit(0, name);
  for (const row of rows) {
    emit(1, row.raw);
    emit(2, row.payload);
    for (const { sha256 } of row.metadata.contents) {
      if (blobs.has(sha256)) {
        emit(3, blobs.get(sha256));
        blobs.delete(sha256);
      }
    }
  }
  emit(4, Buffer.alloc(0));
  return Buffer.concat(frames);
}

function parse(raw) {
  try {
    const value = JSON.parse(raw.toString());
    expect(value && raw.equals(json(value)));
    return value;
  } catch {
    expect(false);
  }
}

// Separate grammar for the test reader. Never reuse the writer's validator.
function validate(row) {
  const id = (x) =>
    expect(typeof x === "string" && /^[a-zA-Z0-9.:_-]{1,160}$/.test(x));
  const hash = (x) => expect(typeof x === "string" && /^[a-f0-9]{64}$/.test(x));
  function fields(obj, keys) {
    expect(
      obj &&
        typeof obj === "object" &&
        !Array.isArray(obj) &&
        Object.keys(obj).every((k) => keys.includes(k)),
    );
  }
  fields(row, ["id", "schema", "contents", "links"]);
  id(row.id);
  if ("schema" in row) {
    fields(row.schema, ["id", "version"]);
    id(row.schema.id);
    id(row.schema.version);
  }
  expect(Array.isArray(row.links) && row.links.length <= 256);
  expect(Array.isArray(row.contents) && row.contents.length <= 256);
  for (const link of row.links) {
    fields(link, ["id", "workspace", "revision", "label"]);
    id(link.workspace);
    id(link.id);
    if ("label" in link) id(link.label);
    if ("revision" in link) hash(link.revision);
  }
  for (const ref of row.contents) {
    fields(ref, ["sha256", "length", "type", "label"]);
    hash(ref.sha256);
    expect(
      Number.isInteger(ref.length) && ref.length >= 0 && ref.length <= 4194304,
    );
    if ("label" in ref) id(ref.label);
    if ("type" in ref)
      expect(typeof ref.type === "string" && ref.type.length <= 160);
  }
}

export async function exchange(packet, ctx, expectedHash, nextBinding) {
  const { workspace, provider, origin } = ctx;
  const before = parseFilesKeyBinding(ctx.binding),
    after = parseFilesKeyBinding(nextBinding);
  expect(before.revisionId !== after.revisionId);
  expect(json({ ...before, revisionId: after.revisionId }).equals(json(after)));
  const epoch = ctx.generation();
  function guard() {
    expect(!ctx.signal?.aborted && epoch === ctx.generation());
    expect(
      ctx.authorized("open", workspace, before) === true &&
        ctx.authorized("save", workspace, after) === true,
    );
    expect(!ctx.signal?.aborted && epoch === ctx.generation());
    expect(provider.filesKeyProtocol === "castalia.files-key-wrap.v1");
  }
  async function approve(op, body) {
    guard();
    const consent = await buildFilesConsent(op, body, origin);
    async function check() {
      const s = await provider.getSubject();
      expect(
        (s.dreggOwnerPublicKey ??
          s.memberKey ??
          s.subjectId?.replace(/^did:castalia:member:/, "")) ===
          before.ownerMemberKey,
      );
      guard();
      expect(
        Date.now() >= consent.issuedAtMs && Date.now() < consent.expiresAtMs,
      );
    }
    await check();
    const result = await provider[op + "FilesKey"]({ ...body, consent });
    await check();
    return result;
  }
  guard();
  expect(
    packet instanceof Uint8Array &&
      packet.length >= 20 &&
      packet.length <= max + 4116,
  );
  const bytes = Buffer.from(packet);
  expect(sha(bytes) === expectedHash);
  const size = bytes.readUInt32BE(0);
  expect(
    size <= 4096 &&
      bytes.length >= size + 20 &&
      bytes.length <= size + 20 + max,
  );
  const header = bytes.subarray(4, 4 + size);
  const parsed = parse(header);
  const envelope = parseFilesKeyEnvelope(parsed.envelope);
  expect(json(envelope.binding).equals(json(before)));
  expect(json({ format, envelope, nonce: parsed.nonce }).equals(header));
  const iv = Buffer.from(parsed.nonce, "base64url");
  expect(iv.length === 12 && iv.toString("base64url") === parsed.nonce);
  const reply = await approve("unwrap", { binding: before, envelope });
  const key = Buffer.from(reply.key, "base64url");
  const fresh = randomBytes(32);
  let clear, updated, pending;
  try {
    guard();
    expect(key.length === 32 && key.toString("base64url") === reply.key);
    const reader = createDecipheriv("aes-256-gcm", key, iv);
    reader.setAAD(json(before));
    reader.setAuthTag(bytes.subarray(-16));
    pending = reader.update(bytes.subarray(4 + size, -16));
    clear = Buffer.concat([pending, reader.final()]);
    updated = edit(clear, workspace);
    expect(updated.length <= max);
    const wrapped = parseFilesKeyEnvelope(
      await approve("wrap", {
        binding: after,
        key: fresh.toString("base64url"),
      }),
    );
    guard();
    expect(json(wrapped.binding).equals(json(after)));
    const nonce = randomBytes(12);
    const writer = createCipheriv("aes-256-gcm", fresh, nonce);
    writer.setAAD(json(after));
    const prefix = json({
      format,
      envelope: wrapped,
      nonce: nonce.toString("base64url"),
    });
    expect(prefix.length <= 4096);
    const out = Buffer.concat([
      word(prefix.length),
      prefix,
      writer.update(updated),
      writer.final(),
      writer.getAuthTag(),
    ]);
    return { packet: out, hash: sha(out) };
  } finally {
    for (const bytes of [key, fresh, clear, updated, pending]) bytes?.fill(0);
  }
}
