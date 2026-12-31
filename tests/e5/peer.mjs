// SPDX-License-Identifier: AGPL-3.0-or-later
// Independent E5 trial peer. The host owns grants, key lifetime and publication.
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { types } from "node:util";
import {
  check,
  digest,
  id,
  octets,
  record,
  revision,
} from "../../portable/model.mjs";
import {
  filesBase64url,
  filesDecodeKey,
  parseFilesKeyEnvelope,
} from "../../portable/files/files-key-contract.mjs";
import {
  assertSameBinding,
  canonicalBindingBytes,
} from "../../portable/files/shipping-contract.mjs";

const format = "castalia.portable.files.v2";
const block = 65536;
const prefix = 16 * block;
const limits = { record: 262144, content: 133169152 };
const sha = () => createHash("sha256");
const json = (value) => Buffer.from(JSON.stringify(value));

function parse(bytes) {
  try {
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  } catch {
    check(false, "integrity");
  }
}

function data(value, prototype) {
  check(
    value &&
      !types.isProxy(value) &&
      Object.getPrototypeOf(value) === prototype,
  );
  for (const k of Reflect.ownKeys(value)) {
    if (prototype === Array.prototype && k === "length") continue;
    const d = Object.getOwnPropertyDescriptor(value, k);
    check(typeof k === "string" && d.enumerable && "value" in d);
  }
}

function list(value, max) {
  check(Array.isArray(value) && !types.isProxy(value));
  check(value.length <= max, "limit");
  data(value, Array.prototype);
  check(
    Object.keys(value).every((k, i) => k === String(i)) &&
      Object.keys(value).length === value.length,
  );
  return value.slice();
}

function manifest(workspace, input, present, reading) {
  id(workspace);
  const seen = new Set(),
    lengths = new Map();
  let count = 0,
    declared = 0,
    size = 0;
  const wire = [],
    rows = [];
  const available = list(present, 32);
  for (const item of list(input, 1024)) {
    data(item, Object.prototype);
    check(Object.hasOwn(item, "nonce") && Object.hasOwn(item, "revision"));
    const { nonce, revision: stamp, ...fields } = item;
    check(typeof nonce === "string");
    if (reading) {
      check(typeof fields.payload === "string");
      fields.payload = Buffer.from(fields.payload, "base64");
    }
    const clean = record(fields, limits);
    check(!seen.has(clean.id));
    seen.add(clean.id);
    check(revision(workspace, clean, nonce).revision === stamp, "integrity");
    for (const { sha256, length } of clean.contents) {
      check(++count <= 4096 && (declared += length) <= 1073741824, "limit");
      check(
        !lengths.has(sha256) || lengths.get(sha256) === length,
        "integrity",
      );
      lengths.set(sha256, length);
    }
    // Overlay detached fields without moving the supplied payload or stamp keys.
    const row = { ...item, ...clean };
    rows.push(row);
    const encoded = {
      ...row,
      payload: Buffer.from(row.payload).toString("base64"),
    };
    size += json(encoded).length;
    check(size <= prefix, "limit");
    wire.push(encoded);
  }
  const spans = new Map();
  let offset = 0;
  for (const [hash, length] of lengths) {
    if (available[spans.size] !== hash) continue;
    spans.set(hash, { offset, length });
    offset += length;
    check(offset <= limits.content, "limit");
  }
  check(spans.size === available.length);
  const body = json({ format, workspace, rows: wire, available });
  check(body.length <= prefix - 4, "limit");
  const bytes = Buffer.alloc(prefix);
  bytes.writeUInt32BE(body.length);
  body.copy(bytes, 4);
  return { bytes, rows, available, spans };
}

function account(receipt, part) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(part.length);
  receipt.update(length).update(part);
}

export async function encode({
  workspace,
  rows,
  available,
  source,
  key,
  envelope,
  nonce,
  push,
  guard,
}) {
  guard();
  check(octets(key) === 32 && octets(nonce) === 12);
  envelope = parseFilesKeyEnvelope(envelope);
  const header = json({ format, envelope, nonce: filesBase64url(nonce) });
  check(header.length <= 4096, "limit");
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(canonicalBindingBytes(envelope.binding));
  const receipt = sha();
  function emit(part) {
    guard();
    account(receipt, part);
    push(part);
  }
  const plan = manifest(workspace, rows, available, false);
  emit(header);
  for (let i = 0; i < prefix; i += block)
    emit(cipher.update(plan.bytes.subarray(i, i + block)));
  const buffer = Buffer.alloc(block);
  let used = 0;
  for (const [hash, span] of plan.spans) {
    guard();
    const actual = sha();
    let left = span.length;
    for await (const piece of source(hash)) {
      guard();
      const n = octets(piece);
      check(n > 0 && n <= block && n <= left);
      left -= n;
      const copy = new Uint8Array(piece);
      actual.update(copy);
      for (let start = 0; start < n; ) {
        const take = Math.min(block - used, n - start);
        buffer.set(copy.subarray(start, start + take), used);
        used += take;
        start += take;
        if (used === block) {
          emit(cipher.update(buffer));
          used = 0;
        }
      }
      guard();
    }
    guard();
    check(left === 0 && actual.digest("hex") === hash, "integrity");
  }
  if (used) emit(cipher.update(buffer.subarray(0, used)));
  check(cipher.final().length === 0);
  emit(cipher.getAuthTag());
  guard();
  return receipt.digest("hex");
}

export function inspect({ parts, expected, binding, guard }) {
  guard();
  const receipt = sha(),
    sums = [];
  let envelope,
    nonce,
    previous,
    ciphertextBytes = 0;
  for (const part of parts()) {
    guard();
    const i = sums.length;
    check(
      Buffer.isBuffer(part) &&
        part.length > 0 &&
        part.length <= block &&
        i <= 2049,
    );
    if (i === 0) {
      check(part.length <= 4096);
      const header = parse(part);
      check(header);
      envelope = parseFilesKeyEnvelope(header.envelope);
      nonce = filesDecodeKey(header.nonce, 12);
      assertSameBinding(binding, envelope.binding);
      check(part.equals(json({ format, envelope, nonce: header.nonce })));
    } else if (i > 1) {
      // The previous part is now known to be ciphertext. All ciphertext
      // before it must consist of complete blocks.
      check(ciphertextBytes === (i - 2) * block);
      ciphertextBytes += previous;
    }
    previous = part.length;
    sums.push(digest(part));
    account(receipt, part);
  }
  check(ciphertextBytes >= prefix && previous === 16);
  check(receipt.digest("hex") === expected, "integrity");
  guard();
  return Object.freeze({ envelope, nonce, sums: Object.freeze(sums) });
}

export function decode({ parts, info, key, workspace, guard }) {
  guard();
  check(octets(key) === 32);
  const { sums, envelope } = info;
  const nonce = new Uint8Array(info.nonce);
  const keyHash = digest(key);
  function* plaintext() {
    guard();
    check(digest(key) === keyHash, "integrity");
    const cipher = createDecipheriv("aes-256-gcm", key, nonce, {
      authTagLength: 16,
    });
    cipher.setAAD(canonicalBindingBytes(envelope.binding));
    let index = 0;
    for (const part of parts()) {
      guard();
      check(
        Buffer.isBuffer(part) &&
          part.length <= block &&
          digest(part) === sums[index],
        "integrity",
      );
      if (++index === 1) continue;
      if (index === sums.length) cipher.setAuthTag(part);
      else yield cipher.update(part);
    }
    check(index === sums.length, "integrity");
    try {
      check(cipher.final().length === 0);
    } catch {
      check(false, "integrity");
    }
    guard();
  }

  // Authenticate first. Only the bounded manifest survives this pass.
  const bytes = Buffer.alloc(prefix);
  let total = 0;
  for (const piece of plaintext()) {
    if (total < prefix) piece.copy(bytes, total);
    total += piece.length;
  }
  const length = bytes.readUInt32BE();
  check(length > 0 && length <= prefix - 4);
  const value = parse(bytes.subarray(4, 4 + length));
  check(value && value.workspace === workspace);
  const plan = manifest(workspace, value.rows, value.available, true);
  check(bytes.equals(plan.bytes), "integrity");

  // Consume the attachment region exactly once, including empty entries.
  function* attachments() {
    let position = 0;
    for (const piece of plaintext()) {
      if (position >= prefix) yield piece;
      position += piece.length;
    }
  }
  const reader = attachments();
  let rest = Buffer.alloc(0);
  try {
    for (const [hash, span] of plan.spans) {
      const actual = sha();
      let remaining = span.length;
      while (remaining) {
        if (!rest.length) {
          const next = reader.next();
          check(!next.done, "integrity");
          rest = next.value;
        }
        const take = Math.min(remaining, rest.length);
        actual.update(rest.subarray(0, take));
        rest = rest.subarray(take);
        remaining -= take;
      }
      check(actual.digest("hex") === hash, "integrity");
    }
    check(rest.length === 0 && reader.next().done, "integrity");
  } finally {
    reader.return();
  }

  function* stream(hash) {
    guard();
    check(plan.spans.has(hash), "unavailable");
    const { offset, length } = plan.spans.get(hash);
    let position = 0;
    for (const piece of attachments()) {
      const start = Math.max(0, offset - position);
      const end = Math.min(piece.length, offset + length - position);
      if (start < end) {
        guard();
        yield new Uint8Array(piece.subarray(start, end));
        guard();
      }
      position += piece.length;
    }
    guard();
    return { verified: true, length };
  }
  guard();
  return { rows: plan.rows, available: plan.available, stream };
}

export function preflight(workspace, rows, available) {
  manifest(workspace, rows, available, false).bytes.fill(0);
}
