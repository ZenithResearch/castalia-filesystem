// A keeps a typed note and its original object for a field-local edit.
import { record } from "../../portable/model.mjs";
import { parseBody, encodeBody } from "../../interoperability/schema.mjs";
const refuse = () => {
  throw Error("restricted");
};
function name(title) {
  if (typeof title !== "string" || !title.length || title.length > 80) refuse();
  return title;
}
function note(row) {
  if (
    row.schema?.id !== "example.note" ||
    !["1", "2"].includes(row.schema.version)
  )
    refuse();
  const body = parseBody(row.payload);
  if (
    !body ||
    Object.keys(body).length !== 2 ||
    !body.extra ||
    Object.getPrototypeOf(body.extra) !== Object.prototype
  )
    refuse();
  return {
    title: name(body.title),
    vendor: body.extra.vendor,
    editable: !Object.hasOwn(body.extra, "critical"),
    body,
  };
}
export function inspect(row) {
  try {
    const { title, editable } = note(row);
    return { title, editable };
  } catch {
    return null;
  }
}
export function vendor(row) {
  return note(row).vendor;
}
export function create(title, extra) {
  const payload = encodeBody({ title, extra });
  note({ payload, schema: { id: "example.note", version: "1" } });
  return payload;
}
export function rename(row, title) {
  try {
    const model = note(row);
    if (!model.editable) refuse();
    model.body.title = name(title);
    const { revision, nonce, ...input } = row;
    return record({
      ...input,
      payload: new TextEncoder().encode(JSON.stringify(model.body)),
    });
  } catch {
    refuse();
  }
}
