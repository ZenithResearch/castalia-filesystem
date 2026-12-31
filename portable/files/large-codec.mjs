// Host-internal codec. Only the session coordinator releases scoped handles.
import { types } from "node:util";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import {
  check,
  limits,
  id,
  record,
  revision,
  digest,
  octets,
} from "../model.mjs";
import {
  canonicalBindingBytes,
  assertSameBinding,
  SHIPPING_LIMITS,
} from "./shipping-contract.mjs";
import {
  filesBase64url,
  filesDecodeKey,
  parseFilesKeyEnvelope,
} from "./files-key-contract.mjs";
export const format = "castalia.portable.files.v2";
const block = 65536,
  manifest = 1048576;
export const profile = Object.freeze({
  ...limits,
  record: 262144,
  content: SHIPPING_LIMITS.plaintextBytes - manifest,
  staging: 0,
});
const sha = () => createHash("sha256");
function add(hash, b) {
  const n = Buffer.alloc(4);
  n.writeUInt32BE(b.length);
  hash.update(n).update(b);
}
function header(envelope, nonce) {
  const raw = Buffer.from(
    JSON.stringify({
      format,
      envelope: parseFilesKeyEnvelope(envelope),
      nonce: filesBase64url(nonce),
    }),
  );
  check(raw.length <= 4096 && nonce.length === 12);
  return raw;
}
function plain(obj, prototype) {
  check(obj && !types.isProxy(obj) && Object.getPrototypeOf(obj) === prototype);
  for (const k of Reflect.ownKeys(obj)) {
    if (prototype === Array.prototype && k === "length") continue;
    const d = Object.getOwnPropertyDescriptor(obj, k);
    check(typeof k === "string" && d.enumerable && "value" in d);
  }
}
export function validateInput(rows, available) {
  for (const [list, max] of [
    [rows, 1024],
    [available, 32],
  ]) {
    check(Array.isArray(list) && !types.isProxy(list) && list.length <= max);
    plain(list, Array.prototype);
    check(Object.keys(list).length === list.length);
    for (let i = 0; i < list.length; i++) check(Object.hasOwn(list, i));
  }
  for (const row of rows) {
    plain(row, Object.prototype);
    check(Object.hasOwn(row, "nonce") && Object.hasOwn(row, "revision"));
  }
}
function describe(workspace, rows, available) {
  validateInput(rows, available);
  id(workspace);
  check(
    Array.isArray(rows) &&
      rows.length <= 1024 &&
      Array.isArray(available) &&
      available.length <= 32,
  );
  const names = new Set(),
    lengths = new Map();
  let count = 0,
    total = 0,
    used = 0;
  const encoded = rows.map((row) => {
    const { nonce, revision: pin, ...body } = row;
    const clean = record(body, profile);
    check(
      typeof nonce === "string" &&
        revision(workspace, clean, nonce).revision === pin &&
        !names.has(clean.id),
    );
    names.add(clean.id);
    for (const ref of clean.contents) {
      check(++count <= 4096 && (total += ref.length) <= 1073741824);
      check(!lengths.has(ref.sha256) || lengths.get(ref.sha256) === ref.length);
      lengths.set(ref.sha256, ref.length);
    }
    const wire = {
      ...row,
      payload: Buffer.from(clean.payload).toString("base64"),
    };
    check((used += Buffer.byteLength(JSON.stringify(wire))) <= manifest);
    return wire;
  });
  let size = 0,
    i = 0;
  const objects = [];
  for (const [hash, length] of lengths)
    if (hash === available[i]) {
      check((size += length) <= profile.content);
      objects.push({ hash, length });
      i++;
    }
  check(i === available.length);
  const bytes = Buffer.from(
    JSON.stringify({ format, workspace, rows: encoded, available }),
  );
  check(bytes.length <= manifest - 4);
  const meta = Buffer.alloc(manifest);
  meta.writeUInt32BE(bytes.length);
  bytes.copy(meta, 4);
  return { meta, objects, size };
}
export function preflight(workspace, rows, available) {
  const { meta } = describe(workspace, rows, available);
  meta.fill(0);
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
  const { meta, objects } = describe(workspace, rows, available);
  const receipt = sha(),
    cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(canonicalBindingBytes(envelope.binding));
  function emit(b) {
    guard();
    add(receipt, b);
    push(b);
  }
  const buf = Buffer.alloc(block);
  try {
    emit(header(envelope, nonce));
    for (let pos = 0; pos < manifest; pos += block)
      emit(cipher.update(meta.subarray(pos, pos + block)));
    let at = 0;
    for (const { hash, length } of objects) {
      const h = sha();
      let n = 0;
      guard();
      for await (const value of source(hash)) {
        guard();
        const size = octets(value);
        check(size > 0 && size <= block && (n += size) <= length);
        const b = new Uint8Array(value);
        check(b.length === size);
        h.update(b);
        let pos = 0;
        while (pos < size) {
          const k = Math.min(block - at, size - pos);
          buf.set(b.subarray(pos, pos + k), at);
          at += k;
          pos += k;
          if (at === block) {
            emit(cipher.update(buf));
            at = 0;
          }
        }
      }
      guard();
      check(n === length && h.digest("hex") === hash);
    }
    if (at) emit(cipher.update(buf.subarray(0, at)));
    check(cipher.final().length === 0);
    emit(cipher.getAuthTag());
    guard();
    return receipt.digest("hex");
  } finally {
    meta.fill(0);
    buf.fill(0);
  }
}
export function inspect({ parts, expected, binding, guard }) {
  const sums = [],
    h = sha();
  let first, last, penultimate;
  for (const b of parts()) {
    guard();
    check(sums.length < 2050 && b.length > 0 && b.length <= block);
    if (!sums.length) {
      check(b.length <= 4096);
      first = Buffer.from(b);
    }
    if (sums.length >= 3) check(penultimate === block);
    penultimate = last;
    last = b.length;
    add(h, b);
    sums.push(digest(b));
  }
  check(
    last === 16 &&
      sums.length >= 18 &&
      (sums.length > 18 || penultimate === block) &&
      h.digest("hex") === expected,
  );
  const parsed = JSON.parse(first.toString());
  const envelope = parseFilesKeyEnvelope(parsed.envelope),
    nonce = filesDecodeKey(parsed.nonce, 12);
  assertSameBinding(envelope.binding, binding);
  check(header(envelope, nonce).equals(first));
  guard();
  return { envelope, nonce, sums };
}
export function decode({
  parts,
  info: { envelope, nonce, sums },
  key,
  workspace,
  guard,
}) {
  const fingerprint = digest(key);
  function* decrypt() {
    check(digest(key) === fingerprint);
    guard();
    const d = createDecipheriv("aes-256-gcm", key, nonce);
    d.setAAD(canonicalBindingBytes(envelope.binding));
    let index = 0;
    for (const b of parts()) {
      guard();
      check(digest(b) === sums[index++]);
      if (index === 1) continue;
      if (index === sums.length) d.setAuthTag(b);
      else yield d.update(b);
    }
    check(index === sums.length && d.final().length === 0);
    guard();
  }
  // Authenticate before interpreting any private bytes.
  const meta = Buffer.alloc(manifest);
  let pos = 0;
  try {
    for (const chunk of decrypt()) {
      if (pos < manifest) chunk.copy(meta, pos);
      pos += chunk.length;
      chunk.fill(0);
    }
    const n = meta.readUInt32BE();
    check(n > 0 && n <= manifest - 4 && pos >= manifest);
    const doc = JSON.parse(meta.toString("utf8", 4, 4 + n));
    check(Array.isArray(doc.rows) && doc.rows.length <= 1024);
    const rows = doc.rows.map((row) => {
      check(typeof row.payload === "string");
      return {
        ...row,
        payload: new Uint8Array(Buffer.from(row.payload, "base64")),
      };
    });
    const {
      objects,
      size,
      meta: canonical,
    } = describe(workspace, rows, doc.available);
    check(pos === manifest + size && canonical.equals(meta));
    canonical.fill(0);
    // Walk the concatenation once for all digests, or replay one requested item.
    function* walk(wanted, checkAccess) {
      let offset = 0;
      const it = decrypt();
      for (let i = 0; i < 16; i++) {
        const part = it.next().value;
        check(part?.length === block);
        part.fill(0);
      }
      let b;
      try {
        for (const { hash, length } of objects) {
          let left = length;
          const h = sha();
          while (left) {
            if (!b || offset === b.length) {
              b?.fill(0);
              b = it.next().value;
              check(b);
              offset = 0;
            }
            const k = Math.min(left, b.length - offset);
            const slice = b.subarray(offset, offset + k);
            h.update(slice);
            offset += k;
            left -= k;
            if (hash === wanted) {
              checkAccess();
              guard();
              yield new Uint8Array(slice);
            }
          }
          check(h.digest("hex") === hash);
        }
        check((!b || offset === b.length) && it.next().done);
        checkAccess();
        guard();
      } finally {
        b?.fill(0);
        it.return();
      }
    }
    check(walk(null, guard).next().done);
    return {
      rows,
      available: doc.available,
      *stream(hash, checkAccess = guard) {
        const obj = objects.find((x) => x.hash === hash);
        check(obj);
        yield* walk(hash, checkAccess);
        return { verified: true, length: obj.length };
      },
    };
  } finally {
    meta.fill(0);
  }
}
