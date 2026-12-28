import { randomUUID } from "node:crypto";
import {
  check,
  content,
  digest,
  id,
  limits,
  link,
  record,
  revision,
} from "./model.mjs";

const handles = new WeakMap();

function active(ctx, op, key) {
  check(
    ctx && !ctx.closed && ctx.allow(ctx.workspace, op, key) === true,
    "unavailable",
  );
}

function current(ctx, key, expected) {
  const row = ctx.store.get(key);
  check(row, "unavailable");
  const { nonce, revision: token, ...body } = row;
  check(
    row.id === key &&
      revision(ctx.workspace, record(body), nonce).revision === token,
    "integrity",
  );
  check(expected === undefined || row.revision === expected, "stale");
  return row;
}

function verify(bytes, ref) {
  check(
    bytes && bytes.length === ref.length && digest(bytes) === ref.sha256,
    "integrity",
  );
}

async function stage(ctx, item, streams, signal) {
  const staged = new Map();
  let total = 0;
  for (const [index, source] of streams) {
    check(!signal?.aborted, "interrupted");
    check(Number.isSafeInteger(index));
    const ref = item.contents[index];
    check(ref && !staged.has(ref.sha256));
    total += ref.length;
    check(total <= limits.staging, "limit");
    active(ctx, "putContent", ref.sha256);
    const bytes = new Uint8Array(ref.length);
    let offset = 0;
    for await (const chunk of source) {
      check(!signal?.aborted, "interrupted");
      active(ctx, "putContent", ref.sha256);
      check(chunk instanceof Uint8Array && chunk.length > 0);
      check(chunk.length <= limits.chunk, "limit");
      check(offset + chunk.length <= bytes.length, "integrity");
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    check(!signal?.aborted, "interrupted");
    check(offset === bytes.length, "integrity");
    verify(bytes, ref);
    staged.set(ref.sha256, bytes);
  }
  return staged;
}

async function commit(ctx, input, expected, streams, signal, imported) {
  const item = record(input);
  const checkState = () => {
    active(ctx, "write", item.id);
    check(!signal?.aborted, "interrupted");
    if (expected === null) check(!ctx.store.has(item.id), "conflict");
    else {
      check(typeof expected === "string");
      current(ctx, item.id, expected);
    }
  };
  checkState();
  const stamp = revision(ctx.workspace, item, imported?.nonce);
  if (imported) check(stamp.revision === imported.revision, "integrity");
  const staged = await stage(ctx, item, streams, signal);
  for (const hash of staged.keys()) active(ctx, "putContent", hash);
  checkState();
  // No await between compare and publication in this single-agent binding.
  ctx.store.put({ ...item, ...stamp }, staged);
  return { id: item.id, revision: stamp.revision, contents: item.contents };
}

function bind(ctx) {
  const cursors = new WeakMap();
  function list({ size = limits.page, cursor } = {}) {
    active(ctx, "list");
    check(
      Number.isSafeInteger(size) && size > 0 && size <= limits.page,
      "limit",
    );
    const state =
      cursor === undefined
        ? {
            version: ctx.store.version(),
            view: randomUUID(),
            iter: ctx.store.entries(),
            size,
            number: 0,
          }
        : cursors.get(cursor);
    check(
      state && state.version === ctx.store.version() && state.size === size,
      "stale",
    );
    if (!state.page) {
      const rows = [];
      let done = false;
      while (rows.length < size) {
        const step = state.iter.next();
        if (step.done) {
          done = true;
          break;
        }
        if (ctx.allow(ctx.workspace, "list", step.value.id) === true)
          rows.push(step.value);
      }
      let next;
      if (!done) {
        next = Object.freeze({});
        cursors.set(next, {
          iter: state.iter,
          version: state.version,
          view: state.view,
          size,
          number: state.number + 1,
        });
      }
      state.page = { rows, next, number: state.number, view: state.view };
      delete state.iter;
    }
    for (const row of state.page.rows) active(ctx, "list", row.id);
    return { ...state.page, rows: structuredClone(state.page.rows) };
  }

  const handle = Object.freeze({
    workspace: ctx.workspace,
    limits,
    list,
    read(key, expected) {
      active(ctx, "read", id(key));
      return current(ctx, key, expected);
    },
    write(input, { expected, streams = [], signal } = {}) {
      return commit(ctx, input, expected, streams, signal);
    },
    delete(key, expected) {
      active(ctx, "delete", id(key));
      check(typeof expected === "string");
      current(ctx, key, expected);
      ctx.store.remove(key);
    },
    resolve(ref) {
      link(ref);
      check(ref.workspace === ctx.workspace, "unavailable");
      active(ctx, "resolve", ref.id);
      const row = current(ctx, ref.id, ref.revision);
      return { workspace: ctx.workspace, id: row.id, revision: row.revision };
    },
    openContent(ref, { signal } = {}) {
      content(ref);
      const hash = ref.sha256;
      active(ctx, "openContent", hash);
      const bytes = ctx.store.bytes(hash);
      check(bytes, "unavailable");
      verify(bytes, ref);
      return (async function* () {
        for (let offset = 0; offset < bytes.length; offset += limits.chunk) {
          active(ctx, "openContent", hash);
          check(!signal?.aborted, "interrupted");
          yield bytes.slice(offset, offset + limits.chunk);
        }
        active(ctx, "openContent", hash);
        check(!signal?.aborted, "interrupted");
        return { verified: true, length: bytes.length };
      })();
    },
    close() {
      ctx.closed = true;
    },
  });
  handles.set(handle, ctx);
  return handle;
}

// The host retains the factory and policy. Clients receive only bound handles.
export function host(backend, allow, generation = () => 0) {
  const workspaces = new Map();
  let stopped = false;
  function context(workspace, operation) {
    const opened = generation();
    const ctx = {
      workspace: id(workspace),
      allow: (...args) => !stopped && generation() === opened && allow(...args),
    };
    active(ctx, operation);
    return ctx;
  }
  const api = Object.freeze({
    createWorkspace(workspace) {
      const ctx = context(workspace, "createWorkspace");
      check(!workspaces.has(workspace), "conflict");
      ctx.store = backend();
      workspaces.set(workspace, ctx.store);
      return bind(ctx);
    },
    openWorkspace(workspace) {
      const ctx = context(workspace, "openWorkspace");
      ctx.store = workspaces.get(workspace);
      check(ctx.store, "unavailable");
      return bind(ctx);
    },
    close() {
      stopped = true;
      for (const store of workspaces.values()) store.close();
      workspaces.clear();
    },
  });
  return api;
}

// A bounded in-order consumer. Retrying the previous exact page is safe.
// Cursors are opaque identities in this in-process binding.
export function assembly(view) {
  let previous;
  return {
    accept(page) {
      check(page.view === view, "stale");
      if (previous && previous.number === page.number) {
        check(
          previous.next === page.next &&
            previous.rows === JSON.stringify(page.rows),
          "conflict",
        );
        return [];
      }
      check(
        previous
          ? previous.next && page.number === previous.number + 1
          : page.number === 0,
        "stale",
      );
      previous = {
        number: page.number,
        rows: JSON.stringify(page.rows),
        next: page.next,
      };
      return page.rows;
    },
    finish() {
      check(previous && !previous.next, "interrupted");
    },
  };
}

// Host coordinator. Only publish the private destination after readback.
export async function transfer(source, backend, allow, generation) {
  const from = handles.get(source);
  active(from, "list");
  const view = from.store.version();
  const destination = host(backend, allow, generation);
  let pages;
  try {
    const target = destination.createWorkspace(source.workspace);
    const to = handles.get(target);
    let cursor;
    do {
      const page = source.list({ cursor });
      pages ??= assembly(page.view);
      for (const row of pages.accept(page)) {
        const {
          revision: rev,
          nonce,
          ...item
        } = source.read(row.id, row.revision);
        const streams = new Map();
        const seen = new Map();
        for (const [index, ref] of item.contents.entries()) {
          if (seen.has(ref.sha256)) {
            check(seen.get(ref.sha256) === ref.length, "integrity");
            continue;
          }
          seen.set(ref.sha256, ref.length);
          active(from, "openContent", ref.sha256);
          if (from.store.hasContent(ref.sha256)) {
            // Open lazily so only one source buffer is retained during staging.
            streams.set(
              index,
              (async function* () {
                yield* source.openContent(ref);
              })(),
            );
          }
        }
        await commit(to, item, null, streams, undefined, {
          nonce,
          revision: rev,
        });
        const copy = target.read(row.id, rev);
        const { nonce: salt, revision: token, ...body } = copy;
        check(
          revision(source.workspace, body, salt).revision === token,
          "integrity",
        );
        for (const i of streams.keys()) {
          for await (const chunk of target.openContent(item.contents[i]))
            check(chunk.length);
        }
      }
      cursor = page.next;
    } while (cursor);
    pages.finish();
    active(to, "list");
    active(from, "list");
    check(view === from.store.version(), "stale");
    return destination;
  } catch (error) {
    destination.close();
    throw error;
  }
}
