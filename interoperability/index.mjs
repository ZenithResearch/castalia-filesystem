import { assertStable, revisionMismatch } from "../portable/storage.mjs";
import { check, id } from "../portable/model.mjs";
import { fields, pair, pinned, control, decode } from "./schema.mjs";

function index(row) {
  const body = decode(row, "index");
  fields(body, ["audience", "scope", "expires", "entries"]);
  id(body.audience);
  id(body.scope);
  check(Number.isSafeInteger(body.expires) && body.expires > 0);
  check(Array.isArray(body.entries) && body.entries.length <= 128, "limit");
  for (const entry of body.entries) {
    fields(entry, ["workspace", "id", "revision"], ["schema"]);
    const { schema, ...ref } = entry;
    pinned(ref);
    if (schema !== undefined) pair(schema);
  }
  return body;
}

export function projection(key, approved) {
  const row = control(key, "index", approved);
  index(row);
  return row;
}

function unavailable() {
  check(false, "unavailable");
}
function privateCall(fn) {
  try {
    return fn();
  } catch {
    unavailable();
  }
}

// The host owns the exact selection and both handles. Pass only this view to a client.
export function discover(
  handle,
  selection,
  { generation, authorized, now, target },
) {
  return privateCall(() => {
    const { root, audience, scope } = structuredClone(selection);
    pinned(root);
    const opened = generation();
    if (handle.workspace !== root.workspace) unavailable();
    let closed = false;
    function guard() {
      if (
        closed ||
        generation() !== opened ||
        authorized({ ...root, audience, scope }) !== true ||
        generation() !== opened ||
        closed
      )
        unavailable();
    }
    function read() {
      guard();
      const row = handle.read(root.id, root.revision);
      guard();
      return row;
    }
    const data = index(read());
    if (data.audience !== audience || data.scope !== scope) unavailable();
    function current(destination) {
      read();
      const time = now();
      if (!Number.isSafeInteger(time) || time < 0 || time >= data.expires)
        unavailable();
      if (closed || generation() !== opened) unavailable();
      assertStable(handle);
      if (destination) assertStable(destination);
    }
    current();
    const cursors = new WeakMap(),
      tokens = new WeakMap();
    const items = data.entries.map((entry) => {
      const token = Object.freeze({});
      tokens.set(token, entry);
      return { entry, token };
    });
    const continuations = new Map();
    return Object.freeze({
      close() {
        closed = true;
      },
      page(options = {}) {
        return privateCall(() => {
          const { size = 16, cursor } = options;
          if (!Number.isSafeInteger(size) || size < 1 || size > 32)
            unavailable();
          let start = 0;
          if (cursor !== undefined) {
            const state = cursors.get(cursor);
            if (!state || size !== state.size) unavailable();
            start = state.start;
          }
          const rows = items
            .slice(start, start + size)
            .map(({ entry, token }) => ({
              entry: structuredClone(entry),
              token,
            }));
          let next;
          if (start + size < items.length) {
            const key = size + ":" + start;
            if (!continuations.has(key))
              continuations.set(key, Object.freeze({}));
            next = continuations.get(key);
            cursors.set(next, { size, start: start + size });
          }
          current();
          return { rows, next };
        });
      },
      resolve(token) {
        const result = privateCall(() => {
          current();
          const { schema, ...ref } = tokens.get(token);
          const destination = target(ref.workspace);
          if (destination.workspace !== ref.workspace) unavailable();
          // Both operations must authorize this exact selection. A stale
          // outcome from only one operation cannot reveal target existence.
          let row, mismatch;
          try {
            row = destination.read(ref.id, ref.revision);
          } catch (error) {
            if (error?.code !== "stale") unavailable();
            mismatch = revisionMismatch(destination, error);
          }
          try {
            destination.resolve(ref);
          } catch (error) {
            if (!mismatch || !revisionMismatch(destination, error))
              unavailable();
            current(destination);
            return null;
          }
          if (!row || row.id !== ref.id || row.revision !== ref.revision)
            unavailable();
          current(destination);
          return row;
        });
        check(result, "stale");
        return result;
      },
    });
  });
}
