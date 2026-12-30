// Host-side optional profile. All persisted inputs come through Storage v1.
import { types } from "node:util";
import {
  check,
  id,
  digest,
  octets,
  indexRow,
  record,
} from "../portable/model.mjs";

export function fields(value, required, optional = []) {
  check(value && Object.getPrototypeOf(value) === Object.prototype);
  check(required.every((k) => Object.hasOwn(value, k)));
  check(
    Object.keys(value).every(
      (k) => required.includes(k) || optional.includes(k),
    ),
  );
}
export function pair(value) {
  fields(value, ["id", "version"]);
  return JSON.stringify([id(value.id), id(value.version)]);
}
export function pinned(value) {
  fields(value, ["workspace", "id", "revision"]);
  id(value.workspace);
  indexRow({ id: value.id, revision: value.revision });
}

function bounds(value) {
  let count = 0;
  function visit(x, depth) {
    check(++count <= 4096 && depth <= 12, "limit");
    if (x === null || typeof x === "string" || typeof x === "boolean") return;
    if (typeof x === "number") {
      check(Number.isSafeInteger(x) && !Object.is(x, -0));
      return;
    }
    check(typeof x === "object" && !types.isProxy(x));
    const list = Array.isArray(x);
    check(
      Object.getPrototypeOf(x) === (list ? Array.prototype : Object.prototype),
    );
    const keys = Reflect.ownKeys(x);
    if (list) check(keys.length === x.length + 1);
    for (const [i, key] of keys.entries()) {
      if (list && key === "length") continue;
      check(typeof key === "string" && (!list || String(i) === key));
      const field = Object.getOwnPropertyDescriptor(x, key);
      check(field.enumerable && "value" in field);
      visit(field.value, depth + 1);
    }
  }
  visit(value, 1);
}
export function decode(row, kind) {
  check(
    pair(row.schema) === pair({ id: "castalia.s14." + kind, version: "1" }),
    "unsupported",
  );
  check(!row.links.length && !row.contents.length);
  return parseBody(row.payload);
}
export function parseBody(payload) {
  check(octets(payload) <= 61440, "limit");
  const bytes = Buffer.from(payload);
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    check(false);
  }
  bounds(value);
  check(bytes.equals(Buffer.from(JSON.stringify(value))));
  return value;
}
// Builder inputs are trusted plain JSON data. Validate the exact encoded form too.
export function encodeBody(value) {
  bounds(value);
  const payload = Buffer.from(JSON.stringify(value));
  check(payload.length <= 61440, "limit");
  return new Uint8Array(payload);
}
export function control(key, kind, value) {
  const payload = encodeBody(value);
  return record({
    id: key,
    schema: { id: "castalia.s14." + kind, version: "1" },
    links: [],
    contents: [],
    payload,
  });
}
function hash(value) {
  check(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
  return value;
}
function declaration(row) {
  const d = decode(row, "declaration");
  fields(
    d,
    ["schema", "sha256", "dependencies"],
    ["title", "publisher", "document", "extensions"],
  );
  pair(d.schema);
  hash(d.sha256);
  if ("document" in d) pinned(d.document);
  for (const k of ["title", "publisher"])
    if (k in d)
      check(typeof d[k] === "string" && d[k].length > 0 && d[k].length <= 256);
  if ("extensions" in d)
    check(
      d.extensions && Object.getPrototypeOf(d.extensions) === Object.prototype,
    );
  check(Array.isArray(d.dependencies) && d.dependencies.length <= 8, "limit");
  const keys = new Set();
  for (const dependency of d.dependencies) {
    fields(dependency, ["schema", "sha256"]);
    hash(dependency.sha256);
    keys.add(pair(dependency.schema));
  }
  check(keys.size === d.dependencies.length);
  return d;
}
export function declare(key, value) {
  const row = control(key, "declaration", value);
  declaration(row);
  return row;
}

// Construct from the host's reviewed local declarations and supplied bytes.
// No imports or evaluation of the described languages.
export function catalog(rows, documents) {
  check(
    Array.isArray(rows) &&
      rows.length <= 32 &&
      Array.isArray(documents) &&
      documents.length <= 32,
    "limit",
  );
  const available = new Set();
  for (const bytes of documents) {
    check(octets(bytes) <= 32768, "limit");
    available.add(digest(bytes));
  }
  const entries = new Map(),
    conflicts = new Set();
  for (const row of rows) {
    const d = declaration(row),
      key = pair(d.schema);
    const signature = JSON.stringify([
      d.sha256,
      d.dependencies.map((x) => [pair(x.schema), x.sha256]),
    ]);
    if (entries.has(key) && entries.get(key).signature !== signature)
      conflicts.add(key);
    entries.set(key, { ...d, signature });
  }
  const memo = new Map(),
    active = new Set();
  function inspect(key, expected) {
    const d = entries.get(key);
    if (!d) return { status: "missing", depth: 0 };
    if (conflicts.has(key) || expected !== d.sha256)
      return { status: "conflict", depth: 0 };
    if (memo.has(key)) return memo.get(key);
    check(!active.has(key));
    active.add(key);
    let depth = 0,
      status = available.has(expected) ? "ready" : "missing";
    for (const dep of d.dependencies) {
      const child = inspect(pair(dep.schema), dep.sha256);
      depth = Math.max(depth, child.depth + 1);
      check(depth <= 4, "limit");
      if (child.status === "conflict" || status === "ready")
        status = child.status;
    }
    active.delete(key);
    const result = { depth, status };
    memo.set(key, result);
    return result;
  }
  for (const [key, d] of entries) inspect(key, d.sha256);
  // Local policy is separate from the received graph. The root and every
  // reachable child must agree on the ordered dependencies, including none.
  function matches(root, support) {
    const children = support.children ?? [];
    check(Array.isArray(children) && children.length <= 31, "limit");
    const reviewed = new Map();
    for (const item of [support, ...children]) {
      const key = pair(item.schema);
      check(!reviewed.has(key));
      const links = item.dependencies ?? [];
      check(Array.isArray(links) && links.length <= 8, "limit");
      reviewed.set(
        key,
        JSON.stringify([
          hash(item.sha256),
          links.map((x) => [pair(x.schema), hash(x.sha256)]),
        ]),
      );
    }
    const seen = new Set();
    function visit(key) {
      if (seen.has(key)) return true;
      seen.add(key);
      const d = entries.get(key);
      return (
        d.signature === reviewed.get(key) &&
        d.dependencies.every((x) => visit(pair(x.schema)))
      );
    }
    return visit(root);
  }
  return function evaluate(schema, support) {
    const capabilities = {
      store: true,
      preserve: true,
      identify: schema !== undefined,
      validate: false,
      interpret: false,
      display: false,
      edit: false,
      replace: false,
    };
    if (!schema || !support || pair(schema) !== pair(support.schema))
      return { ...capabilities, status: "unsupported" };
    const { status } = inspect(pair(schema), hash(support.sha256));
    if (status !== "ready") return { ...capabilities, status };
    if (!matches(pair(schema), support))
      return { ...capabilities, status: "conflict" };
    const validate = support.validate === true,
      interpret = validate && support.interpret === true;
    const display = interpret && support.display === true;
    const edit = interpret && support.edit === true && support.replace === true;
    return {
      ...capabilities,
      status: edit ? "ready" : "restricted",
      validate,
      interpret,
      display,
      edit,
      replace: edit,
    };
  };
}
