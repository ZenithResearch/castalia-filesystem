// Test oracle for one synthetic object and one locally available blob.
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
  const raw = take(1, 65536);
  const input = JSON.parse(raw.toString());
  expect(raw.equals(json(input)));
  const { revision, nonce, ...metadata } = input;
  const payload = take(2, 65536),
    blob = take(3, 4194304);
  take(4, 0);
  expect(
    offset === clear.length && json(metadata).length + payload.length <= 65536,
  );
  expect(Array.isArray(metadata.links) && metadata.links.length < 256);
  expect(Array.isArray(metadata.contents) && metadata.contents.length <= 256);
  const digest = sha(blob);
  const refs = metadata.contents.filter((ref) => ref.sha256 === digest);
  expect(refs.length > 0 && refs.every((ref) => ref.length === blob.length));
  expect(
    metadata.contents.reduce((total, ref) => total + ref.length, 0) <= 4 * max,
  );
  const stamp = (id) =>
    sha(json([workspace, id, sorted(metadata), sha(payload)]));
  expect(typeof nonce === "string" && stamp(nonce) === revision);
  metadata.links.push({ workspace, id: "peer-change" });
  expect(json(metadata).length + payload.length <= 65536);
  const next = randomUUID();
  const row = json({ ...metadata, nonce: next, revision: stamp(next) });
  const frames = [name, row, payload, blob, Buffer.alloc(0)];
  return Buffer.concat(
    frames.flatMap((part, i) => [Buffer.from([i]), word(part.length), part]),
  );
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
  const parsed = JSON.parse(header.toString());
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
