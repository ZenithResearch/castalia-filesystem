// A keeps the complete typed card, including its opaque extension tree.
const text = (s) => typeof s === "string" && s.length > 0;
function validTree(value, level = 1) {
  if (level > 12) return false;
  if (typeof value === "number") return Number.isSafeInteger(value);
  return (
    !value ||
    typeof value !== "object" ||
    Object.values(value).every((child) => validTree(child, level + 1))
  );
}
function decode(row) {
  try {
    if (row.payload.length > 61440) return;
    const raw = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(row.payload);
    const data = JSON.parse(raw);
    if (!data || !validTree(data) || JSON.stringify(data) !== raw) return;
    const { id, version } = row.schema;
    const keys = JSON.stringify(Object.keys(data).sort());
    if (
      id === "example.contact" &&
      version === "1" &&
      keys === JSON.stringify(["algorithm", "key", "source"]) &&
      text(data.key) &&
      (data.algorithm === null || text(data.algorithm)) &&
      ["directory", "unknown"].includes(data.source)
    )
      return { view: { ...data, trusted: false, editable: false } };
    const role =
      id === "example.invoice"
        ? "signerKey"
        : id === "example.art"
          ? "creditedMaker"
          : null;
    if (
      !role ||
      !["1", "2"].includes(version) ||
      keys !== JSON.stringify(["extra", "ref", "role", "title"]) ||
      !text(data.title) ||
      data.title.length > 80 ||
      data.role !== role ||
      !text(data.ref) ||
      !data.extra ||
      typeof data.extra !== "object" ||
      Array.isArray(data.extra)
    )
      return;
    return {
      data,
      view: {
        title: data.title,
        role,
        ref: data.ref,
        editable: version === "1" && !Object.hasOwn(data.extra, "critical"),
      },
    };
  } catch {
    return;
  }
}
export function inspect(row) {
  return decode(row)?.view ?? null;
}
export function rename(row, title) {
  const card = decode(row);
  if (!card?.view.editable || !text(title) || title.length > 80)
    throw Error("restricted");
  card.data.title = title;
  const { nonce, revision, ...input } = structuredClone(row);
  input.payload = new TextEncoder().encode(JSON.stringify(card.data));
  if (!inspect(input)?.editable) throw Error("restricted");
  return input;
}
