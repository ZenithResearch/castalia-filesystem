import { createHash, randomUUID } from "node:crypto";
import {
  check,
  content,
  digest,
  id,
  indexRow,
  indexKey,
  octets,
  pageRows,
  limits,
  link,
  record,
  revision,
} from "./model.mjs";

const handles = new WeakMap();
// A callback can throw its own "stale" error. Only the binding can attest
// that an authorized read reached the exact revision comparison.
export function revisionMismatch(handle, error) {
  const ctx = handles.get(handle);
  return !!ctx && error instanceof Error && ctx.mismatch === error;
}

// Internal host fence for compositions of existing operations. No policy
// call here: another callback could invalidate the handle just checked.
export function assertStable(handle) {
  const ctx = handles.get(handle);
  check(ctx, "unavailable");
  ctx.stable();
}

function active(ctx, op, key) {
  // Do not mistake a prior, possibly rethrown error for this comparison.
  if (ctx) ctx.mismatch = undefined;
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
      revision(ctx.workspace, record(body, ctx.store.limits), nonce)
        .revision === token,
    "integrity",
  );
  if (expected !== undefined && row.revision !== expected) {
    const error = Object.assign(new Error("stale"), { code: "stale" });
    ctx.mismatch = error;
    throw error;
  }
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
  try {
    for (const [index, source] of streams) {
      check(!signal?.aborted, "interrupted");
      check(Number.isSafeInteger(index));
      const ref = item.contents[index];
      check(ref && !staged.has(ref.sha256));
      total += ref.length;
      check(total <= (ctx.store.limits ?? limits).staging, "limit");
      active(ctx, "putContent", ref.sha256);
      if (ctx.store.stage) {
        content(ref, ctx.store.limits);
        const value = await ctx.store.stage(ref, source, () => {
          check(!signal?.aborted, "interrupted");
          active(ctx, "putContent", ref.sha256);
        });
        staged.set(ref.sha256, value);
        continue;
      }
      content(ref);
      const bytes = new Uint8Array(ref.length);
      let offset = 0;
      for await (const chunk of source) {
        check(!signal?.aborted, "interrupted");
        active(ctx, "putContent", ref.sha256);
        const size = octets(chunk);
        check(size > 0);
        check(size <= limits.chunk, "limit");
        check(offset + size <= bytes.length, "integrity");
        bytes.set(chunk, offset);
        offset += size;
      }
      check(!signal?.aborted, "interrupted");
      check(offset === bytes.length, "integrity");
      verify(bytes, ref);
      staged.set(ref.sha256, bytes);
    }
    return staged;
  } catch (error) {
    discard(ctx, staged);
    throw error;
  }
}
function discard(ctx, staged) {
  if (ctx.store.discard)
    for (const value of staged.values()) ctx.store.discard(value);
}

async function commit(ctx, input, expected, streams, signal, imported) {
  const item = record(input, ctx.store.limits);
  const checkState = () => {
    active(ctx, "write", item.id);
    check(!signal?.aborted, "interrupted");
    ctx.stable();
    if (expected === null) {
      // Imported IDs already belong to this workspace. Never allocate a new
      // identity from an earlier writer's namespace after a transfer.
      check(imported || item.id.startsWith(ctx.creationPrefix), "conflict");
      check(!ctx.store.has(item.id), "conflict");
    } else {
      check(typeof expected === "string");
      current(ctx, item.id, expected);
    }
  };
  checkState();
  const stamp = revision(ctx.workspace, item, imported?.nonce);
  if (imported) check(stamp.revision === imported.revision, "integrity");
  const staged = await stage(ctx, item, streams, signal);
  try {
    for (const hash of staged.keys()) active(ctx, "putContent", hash);
    checkState();
    // No await between compare and publication in this single-agent binding.
    ctx.store.put({ ...item, ...stamp }, staged, ctx.stable);
    return { id: item.id, revision: stamp.revision, contents: item.contents };
  } finally {
    discard(ctx, staged);
  }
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
      // Consume before advancing. If iteration or policy throws, the cursor
      // must stay invalid instead of silently dropping the unreturned rows.
      if (cursor) cursors.delete(cursor);
      const rows = [];
      let done = false;
      while (rows.length < size) {
        const step = state.iter.next();
        if (step.done) {
          done = true;
          break;
        }
        const row = step.value;
        const key = indexKey(row);
        if (ctx.allow(ctx.workspace, "list", key) === true) {
          check(indexRow(row).id === key, "integrity");
          current(ctx, row.id, row.revision);
          rows.push({ ...row });
        }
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
      if (cursor) cursors.set(cursor, state);
    }
    for (const row of state.page.rows) active(ctx, "list", row.id);
    check(ctx.store.version() === state.version, "stale");
    return { ...state.page, rows: structuredClone(state.page.rows) };
  }

  const handle = Object.freeze({
    workspace: ctx.workspace,
    creationPrefix: ctx.creationPrefix,
    limits: ctx.store.limits ?? limits,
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
      ref = { ...ref };
      check(ref.workspace === ctx.workspace, "unavailable");
      active(ctx, "resolve", ref.id);
      const row = current(ctx, ref.id, ref.revision);
      return { workspace: ctx.workspace, id: row.id, revision: row.revision };
    },
    openContent(ref, { signal } = {}) {
      content(ref, ctx.store.limits);
      ref = { ...ref };
      const hash = ref.sha256;
      active(ctx, "openContent", hash);
      if (ctx.store.stream)
        return ctx.store.stream(ref, () => {
          active(ctx, "openContent", hash);
          check(!signal?.aborted, "interrupted");
          ctx.stable();
        });
      const bytes = ctx.store.bytes(hash);
      check(bytes, "unavailable");
      verify(bytes, ref);
      return (async function* () {
        for (let offset = 0; offset < bytes.length; offset += limits.chunk) {
          active(ctx, "openContent", hash);
          check(!signal?.aborted, "interrupted");
          ctx.stable();
          yield bytes.slice(offset, offset + limits.chunk);
        }
        active(ctx, "openContent", hash);
        check(!signal?.aborted, "interrupted");
        ctx.stable();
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
export function host(backend, allow, generation) {
  return makeHost(backend, allow, generation);
}

function makeHost(backend, allow, generation = () => 0, importedWorkspace) {
  const prefix = importedWorkspace ? randomUUID() + ":" : "";
  const workspaces = new Map();
  let stopped = false;
  function context(workspace, operation) {
    const opened = generation();
    const ctx = {
      workspace: id(workspace),
      creationPrefix: workspace === importedWorkspace ? prefix : "",
      stable() {
        check(
          generation() === opened && !stopped && !ctx.closed,
          "unavailable",
        );
      },
      allow(...args) {
        ctx.stable();
        const result = allow(...args);
        ctx.stable();
        return result;
      },
    };
    active(ctx, operation);
    return ctx;
  }
  const api = Object.freeze({
    createWorkspace(workspace) {
      const ctx = context(workspace, "createWorkspace");
      check(!workspaces.has(workspace), "conflict");
      ctx.store = backend.create
        ? backend.create(workspace, ctx.creationPrefix)
        : backend();
      workspaces.set(workspace, ctx.store);
      return bind(ctx);
    },
    openWorkspace(workspace) {
      const ctx = context(workspace, "openWorkspace");
      ctx.store = workspaces.get(workspace);
      if (!ctx.store && backend.reopen) {
        ctx.store = backend.reopen(workspace);
        workspaces.set(workspace, ctx.store);
      }
      check(ctx.store, "unavailable");
      ctx.creationPrefix = ctx.store.creationPrefix ?? ctx.creationPrefix;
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
export function assembly(view, alreadyCopied) {
  // The transfer path reuses the destination index. A standalone consumer
  // has a bounded ID set and must supply an index for larger collections.
  const ids = alreadyCopied ? null : new Set();
  let previous;
  return {
    accept({ view: observed, rows: input, number, next }) {
      check(observed === view, "stale");
      const rows = pageRows(input);
      if (previous && previous.number === number) {
        check(
          previous.next === next && previous.rows === JSON.stringify(rows),
          "conflict",
        );
        return [];
      }
      check(
        previous
          ? previous.next && number === previous.number + 1
          : number === 0,
        "stale",
      );
      const batch = new Set();
      for (const row of rows) {
        const key = id(row.id);
        check(
          !batch.has(key) && !(ids ? ids.has(key) : alreadyCopied(key)),
          "conflict",
        );
        batch.add(key);
      }
      if (ids) {
        check(ids.size + batch.size <= limits.assembly, "limit");
        for (const key of batch) ids.add(key);
      }
      previous = {
        number,
        rows: JSON.stringify(rows),
        next,
      };
      return rows;
    },
    finish() {
      check(previous && !previous.next, "interrupted");
    },
  };
}

// This store is private until the whole transfer passes final verification.
// Stage one missing blob at a time, independently of the object's total size.
// A transport must explicitly acknowledge complete verification. Check the
// actual octets as well, including on final readback from a different adapter.
async function* checkedStream(handle, ref, signal) {
  const iterator = handle.openContent(ref, { signal });
  const hash = createHash("sha256");
  let length = 0,
    done = false;
  try {
    for (;;) {
      const step = await iterator.next();
      check(!signal?.aborted, "interrupted");
      if (step.done) {
        check(
          step.value?.verified === true &&
            step.value.length === ref.length &&
            length === ref.length &&
            hash.digest("hex") === ref.sha256,
          "integrity",
        );
        done = true;
        return;
      }
      const n = octets(step.value);
      check(
        n > 0 && n <= limits.chunk && length + n <= ref.length,
        "integrity",
      );
      const chunk = new Uint8Array(step.value);
      check(chunk.length === n, "integrity");
      hash.update(chunk);
      length += n;
      yield chunk;
    }
  } finally {
    if (!done) await iterator.return?.();
  }
}

async function copyContent(source, from, to, item, signal) {
  for (const [index, ref] of item.contents.entries()) {
    const hash = ref.sha256;
    active(from, "openContent", hash);
    if (!from.store.hasContent(hash) || to.store.hasContent(hash)) continue;
    const one = await stage(
      to,
      item,
      [[index, checkedStream(source, ref, signal)]],
      signal,
    );
    try {
      check(!signal?.aborted, "interrupted");
      from.stable();
      active(to, "putContent", hash);
      to.store.putContent(hash, one.get(hash));
    } finally {
      discard(to, one);
    }
  }
}

// Compare by identity after the last write. Backends can enumerate in
// different orders. Read validates the full record against its revision.
async function compareFinal(source, target, from, to, copied, signal) {
  const version = to.store.version();
  let count = 0;
  let cursor;
  do {
    check(!signal?.aborted, "interrupted");
    const page = source.list({ cursor });
    for (const row of page.rows) {
      const original = source.read(row.id, row.revision);
      target.read(row.id, row.revision);
      for (const ref of original.contents) {
        const hash = ref.sha256;
        active(from, "openContent", hash);
        const present = from.store.hasContent(hash);
        check(present === to.store.hasContent(hash), "integrity");
        if (present) {
          active(to, "openContent", hash);
          for (const [ctx, reader] of [
            [from, source],
            [to, target],
          ]) {
            if (ctx.store.stream) {
              for await (const chunk of checkedStream(reader, ref, signal))
                check(octets(chunk) > 0, "integrity");
            } else verify(ctx.store.bytes(hash), ref);
          }
        }
      }
      count++;
    }
    cursor = page.next;
    if (to.store.stream && count % 1024 === 0)
      await new Promise((resolve) => setImmediate(resolve));
  } while (cursor);
  check(count === copied, "integrity");
  // Count the private store directly, including unexpected unlisted rows.
  // Require strictly increasing destination-local keys. This catches
  // repeated IDs without retaining the entire index or assuming source order.
  let previous;
  let actual = 0;
  for (const row of to.store.entries()) {
    indexRow(row);
    const key = to.store.orderKey(row.id);
    check(
      key !== undefined && (previous === undefined || previous < key),
      "integrity",
    );
    previous = key;
    check(++actual <= count, "integrity");
    if (to.store.stream && actual % 1024 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      check(!signal?.aborted, "interrupted");
      to.stable();
    }
    active(from, "list", row.id);
    source.read(row.id, row.revision);
  }
  check(actual === count && to.store.version() === version, "integrity");
}

export async function transfer(source, backend, allow, generation, signal) {
  const from = handles.get(source);
  check(!from?.store.privateSnapshot, "unavailable");
  active(from, "list");
  const view = from.store.version();
  const destination = makeHost(backend, allow, generation, source.workspace);
  try {
    const target = destination.createWorkspace(source.workspace);
    const to = handles.get(target);
    let cursor, pages;
    let copied = 0;
    do {
      check(!signal?.aborted, "interrupted");
      const page = source.list({ cursor });
      pages ??= assembly(page.view, (key) => to.store.has(key));
      for (const row of pages.accept(page)) {
        const {
          revision: rev,
          nonce,
          ...item
        } = source.read(row.id, row.revision);
        active(to, "write", row.id);
        record(item, to.store.limits);
        await copyContent(source, from, to, item, signal);
        await commit(to, item, null, [], signal, { nonce, revision: rev });
        copied++;
      }
      cursor = page.next;
      if (to.store.stream && copied % 1024 === 0)
        await new Promise((resolve) => setImmediate(resolve));
    } while (cursor);
    pages.finish();
    active(from, "list");
    active(to, "list");
    check(view === from.store.version(), "stale");
    await compareFinal(source, target, from, to, copied, signal);
    active(to, "list");
    active(from, "list");
    check(view === from.store.version(), "stale");
    check(!signal?.aborted, "interrupted");
    from.stable();
    to.stable();
    to.store.finish?.();
    return destination;
  } catch (error) {
    destination.close();
    throw error;
  }
}

// Host-only snapshot traversal. A filtered list cannot attest completeness.
// Inspect every live entry under the existing handle and refuse partial views.
export function snapshotView(source, visitRow, visitBlob) {
  const ctx = handles.get(source);
  active(ctx, "list");
  check(!ctx.store.stream, "unavailable");
  const version = ctx.store.version();
  function currentView(guard) {
    active(ctx, "list");
    guard?.();
    ctx.stable();
    check(ctx.store.version() === version, "stale");
  }
  const seen = new Set();
  for (const entry of ctx.store.entries()) {
    const id = indexKey(entry);
    active(ctx, "list", id);
    const { revision } = indexRow(entry);
    const row = source.read(id, revision);
    visitRow(row);
    for (const ref of row.contents) {
      active(ctx, "openContent", ref.sha256);
      if (seen.has(ref.sha256) || !ctx.store.hasContent(ref.sha256)) continue;
      const bytes = ctx.store.bytes(ref.sha256);
      verify(bytes, ref);
      seen.add(ref.sha256);
      visitBlob(ref.sha256, bytes);
    }
  }
  currentView();
  return currentView;
}
