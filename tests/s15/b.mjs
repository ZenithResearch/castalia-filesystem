const roles = new Map([
  ["example.invoice", "signerKey"],
  ["example.art", "creditedMaker"],
]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const nonempty = (value) => typeof value === "string" && value.length > 0;
const validTitle = (value) => nonempty(value) && value.length <= 80;
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function bounded(value, level = 1) {
  if (level > 12) return false;
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (value === null || typeof value !== "object") return true;
  return Object.values(value).every((child) => bounded(child, level + 1));
}

function readFields(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 61440) return null;
  try {
    // Preserve a leading BOM so JSON.parse rejects it.
    const text = decoder.decode(bytes);
    const record = JSON.parse(text);
    if (object(record) && bounded(record) && JSON.stringify(record) === text) {
      return new Map(Object.entries(record));
    }
  } catch {
    // Malformed UTF-8 or JSON.
  }
  return null;
}

function interpret(row) {
  const { id, version } = row?.schema ?? {};
  const contact = id === "example.contact";
  if (!contact && !roles.has(id)) return null;
  if (version !== "1" && (contact || version !== "2")) return null;
  const fields = readFields(row.payload);
  if (!fields) return null;

  if (contact) {
    const key = fields.get("key");
    const algorithm = fields.get("algorithm");
    const source = fields.get("source");
    if (
      fields.size !== 3 ||
      !nonempty(key) ||
      !(algorithm === null || nonempty(algorithm)) ||
      !["directory", "unknown"].includes(source)
    )
      return null;
    return {
      fields,
      view: { key, algorithm, source, trusted: false, editable: false },
    };
  }

  const title = fields.get("title");
  const role = fields.get("role");
  const ref = fields.get("ref");
  const extra = fields.get("extra");
  if (
    fields.size !== 4 ||
    !validTitle(title) ||
    role !== roles.get(id) ||
    !nonempty(ref) ||
    !object(extra)
  )
    return null;
  const editable = version === "1" && !Object.hasOwn(extra, "critical");
  return { fields, view: { title, role, ref, editable } };
}

export function inspect(row) {
  return interpret(row)?.view ?? null;
}

export function rename(row, title) {
  const card = interpret(row);
  if (!card?.view.editable || !validTitle(title)) throw new Error("restricted");
  card.fields.set("title", title);
  const payload = encoder.encode(
    JSON.stringify(Object.fromEntries(card.fields)),
  );
  if (payload.byteLength > 61440) throw new Error("restricted");
  const { id, schema, links, contents } = row;
  return { ...structuredClone({ id, schema, links, contents }), payload };
}
