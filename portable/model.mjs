import { types } from "node:util";
import { createHash, randomUUID } from "node:crypto";

export const limits = Object.freeze({
  page: 128,
  assembly: 65536,
  record: 65536,
  content: 4194304,
  staging: 8388608,
  chunk: 65536,
  capacity: null,
  algorithm: "sha256",
});

export function check(ok, code = "invalid") {
  if (!ok) throw Object.assign(new Error(code), { code });
}

export function id(value) {
  check(typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value));
  return value;
}

function shape(obj, required, optional = []) {
  check(
    obj &&
      !types.isProxy(obj) &&
      Object.getPrototypeOf(obj) === Object.prototype,
  );
  check(required.every((k) => Object.hasOwn(obj, k)));
  check(
    Reflect.ownKeys(obj).every((k) => {
      const d = Object.getOwnPropertyDescriptor(obj, k);
      return (
        d.enumerable &&
        "value" in d &&
        (required.includes(k) || optional.includes(k))
      );
    }),
  );
}

function pin(value) {
  check(typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
}

export function link(ref) {
  shape(ref, ["workspace", "id"], ["label", "revision"]);
  id(ref.workspace);
  id(ref.id);
  if ("label" in ref) id(ref.label);
  if ("revision" in ref) pin(ref.revision);
}

export function content(ref, profile = limits) {
  shape(ref, ["sha256", "length"], ["label", "type"]);
  pin(ref.sha256);
  check(Number.isSafeInteger(ref.length) && ref.length >= 0);
  check(ref.length <= profile.content, "limit");
  if ("label" in ref) id(ref.label);
  if ("type" in ref)
    check(typeof ref.type === "string" && ref.type.length <= 160);
}

export function indexKey(row) {
  check(row && !types.isProxy(row));
  const entry = Object.getOwnPropertyDescriptor(row, "id");
  check(entry?.enumerable && "value" in entry);
  return id(entry.value);
}

export function indexRow(row) {
  shape(row, ["id", "revision"]);
  id(row.id);
  pin(row.revision);
  return row;
}

function dense(items, max, visit) {
  check(!types.isProxy(items) && Array.isArray(items));
  check(items.length <= max, "limit");
  check(
    Object.getPrototypeOf(items) === Array.prototype &&
      Reflect.ownKeys(items).length === items.length + 1,
  );
  for (let i = 0; i < items.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(items, i);
    check(entry?.enumerable && "value" in entry);
    visit(entry.value);
  }
}

export function pageRows(items) {
  const rows = [];
  dense(items, limits.page, (row) => rows.push({ ...indexRow(row) }));
  return rows;
}

export function octets(bytes) {
  check(types.isUint8Array(bytes));
  return byteLength.call(bytes);
}

function validate(input, profile) {
  shape(input, ["id", "payload", "links", "contents"], ["schema"]);
  id(input.id);
  check(octets(input.payload) <= profile.record, "limit");
  if ("schema" in input) {
    shape(input.schema, ["id", "version"]);
    id(input.schema.id);
    id(input.schema.version);
  }
  for (const [items, validate] of [
    [input.links, link],
    [input.contents, (ref) => content(ref, profile)],
  ]) {
    dense(items, 256, validate);
  }
  const lengths = new Map();
  for (const ref of input.contents) {
    check(
      !lengths.has(ref.sha256) || lengths.get(ref.sha256) === ref.length,
      "integrity",
    );
    lengths.set(ref.sha256, ref.length);
  }
}

const byteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "byteLength",
).get;

export function record(input, profile = limits) {
  validate(input, profile);
  const { payload: bytes, ...rest } = input;
  const payload = new Uint8Array(bytes);
  const metadata = structuredClone(rest);
  const detached = { ...metadata, payload };
  validate(detached, profile);
  check(
    Buffer.byteLength(JSON.stringify(metadata)) + payload.length <=
      profile.record,
    "limit",
  );
  return detached;
}

export function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The nonce travels with the revision. Bind the token to the exact state,
// including link order, independently of a backend's metadata key order.
export function revision(workspace, row, nonce = randomUUID()) {
  check(typeof nonce === "string" && /^[0-9a-f-]{36}$/.test(nonce));
  const { payload, ...metadata } = row;
  const state = JSON.stringify(
    [workspace, nonce, metadata, digest(payload)],
    (_, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    },
  );
  return { nonce, revision: digest(state) };
}
