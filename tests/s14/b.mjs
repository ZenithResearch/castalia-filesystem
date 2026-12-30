import { types } from "node:util";

const utf8 = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const maxBytes = 60 * 1024;

function requireNote(condition) {
  if (!condition) throw new Error("restricted");
}

// Count values (including containers), not property names. Refuse inputs
// that JSON.stringify would silently omit, compute or coerce.
function validateTree(root) {
  let remaining = 4096;
  function visit(value, depth) {
    requireNote(--remaining >= 0 && depth <= 12);
    if (
      value === null ||
      typeof value === "boolean" ||
      typeof value === "string"
    )
      return;
    if (typeof value === "number") {
      requireNote(Number.isSafeInteger(value) && !Object.is(value, -0));
      return;
    }
    requireNote(typeof value === "object" && !types.isProxy(value));
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    requireNote(
      array
        ? prototype === Array.prototype
        : prototype === Object.prototype || prototype === null,
    );
    const keys = Reflect.ownKeys(value);
    if (array) requireNote(keys.length === value.length + 1);
    for (const [index, key] of keys.entries()) {
      if (array && key === "length") continue;
      requireNote(typeof key === "string" && (!array || key === String(index)));
      const field = Object.getOwnPropertyDescriptor(value, key);
      requireNote(field.enumerable && "value" in field);
      visit(field.value, depth + 1);
    }
  }
  visit(root, 1);
}

function encode(fields) {
  requireNote(fields.size === 2);
  const title = fields.get("title");
  const extra = fields.get("extra");
  requireNote(
    typeof title === "string" && title.length >= 1 && title.length <= 80,
  );
  requireNote(
    extra !== null &&
      typeof extra === "object" &&
      !types.isProxy(extra) &&
      !Array.isArray(extra),
  );
  const body = Object.fromEntries(fields);
  validateTree(body);
  const bytes = utf8.encode(JSON.stringify(body));
  requireNote(bytes.length <= maxBytes);
  return bytes;
}

function read(row) {
  const version = row.schema?.version;
  requireNote(
    row.schema?.id === "example.note" && (version === "1" || version === "2"),
  );
  const bytes = row.payload;
  requireNote(types.isUint8Array(bytes) && bytes.byteLength <= maxBytes);
  const fields = new Map(Object.entries(JSON.parse(decode.decode(bytes))));
  const encoded = encode(fields);
  requireNote(
    encoded.length === bytes.length &&
      encoded.every((byte, i) => byte === bytes[i]),
  );
  return {
    fields,
    editable:
      version === "1" && !Object.hasOwn(fields.get("extra"), "critical"),
  };
}

export function create(title, extra) {
  return encode(
    new Map([
      ["title", title],
      ["extra", extra],
    ]),
  );
}

export function inspect(row) {
  try {
    const { fields, editable } = read(row);
    return { title: fields.get("title"), editable };
  } catch {
    return null;
  }
}

export function rename(row, title) {
  try {
    const { fields, editable } = read(row);
    requireNote(editable);
    fields.set("title", title);
    const payload = encode(fields);
    const { nonce, revision, payload: previous, ...metadata } = row;
    requireNote(
      utf8.encode(JSON.stringify(metadata)).length + payload.length <=
        64 * 1024,
    );
    return { ...structuredClone(metadata), payload };
  } catch {
    throw new Error("restricted");
  }
}
