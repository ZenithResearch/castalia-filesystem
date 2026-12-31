import { check, digest, id, record, revision, limits } from "../model.mjs";
import { host, snapshotView, transfer } from "../storage.mjs";
import { sqlite } from "../sqlite.mjs";
import { memory } from "../memory.mjs";
import { parseFilesKeyBinding } from "./files-key-contract.mjs";
import { canonicalBindingBytes } from "./shipping-contract.mjs";
import { inspectPackage, limit, packageLimit, seal, unseal } from "./seal.mjs";

// Bounded framing avoids a workspace-sized JSON parse and base64 expansion of files.
function referenceBudget() {
  let expanded = 0;
  const lengths = new Map();
  return function accept({ sha256, length }) {
    check(!lengths.has(sha256) || lengths.get(sha256) === length, "integrity");
    lengths.set(sha256, length);
    expanded += length;
    check(expanded <= 64 * 1024 * 1024, "limit");
  };
}

function encode(source) {
  let size = 0;
  const parts = [];
  function frame(tag, bytes) {
    size += 5 + bytes.length;
    check(size <= limit, "limit");
    const prefix = Buffer.alloc(5);
    prefix[0] = tag;
    prefix.writeUInt32BE(bytes.length, 1);
    parts.push(prefix, bytes);
  }
  frame(0, Buffer.from(source.workspace));
  const ids = new Set();
  const accept = referenceBudget();
  const current = snapshotView(
    source,
    ({ payload, ...meta }) => {
      check(!ids.has(meta.id), "integrity");
      ids.add(meta.id);
      meta.contents.forEach(accept);
      frame(1, Buffer.from(JSON.stringify(meta)));
      frame(2, payload);
    },
    (_, bytes) => frame(3, bytes),
  );
  // Explicit terminator distinguishes a complete stream from a prefix
  // ending exactly on a frame boundary, even from another encoder.
  frame(4, Buffer.alloc(0));
  return { bytes: Buffer.concat(parts, size), current };
}

function decode(clear, workspace, store) {
  const input = Buffer.from(clear.buffer, clear.byteOffset, clear.length);
  let pos = 0;
  function frame(tag, max) {
    check(pos + 5 <= input.length && input[pos] === tag, "integrity");
    const n = input.readUInt32BE(pos + 1);
    pos += 5;
    check(n <= max && pos + n <= input.length, "integrity");
    pos += n;
    return input.subarray(pos - n, pos);
  }
  check(frame(0, 160).equals(Buffer.from(workspace)), "integrity");
  const accept = referenceBudget();
  while (input[pos] !== 4) {
    const raw = frame(1, limits.record + 256);
    const meta = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(raw),
    );
    check(
      raw.equals(Buffer.from(JSON.stringify(meta))) &&
        !Object.hasOwn(meta, "payload"),
      "integrity",
    );
    const { nonce, revision: token, ...body } = meta;
    const row = record({ ...body, payload: frame(2, limits.record) });
    check(
      !store.has(row.id) &&
        typeof nonce === "string" &&
        revision(workspace, row, nonce).revision === token,
      "integrity",
    );
    const refs = new Map();
    for (const ref of row.contents) {
      accept(ref);
      refs.set(ref.sha256, ref.length);
    }
    while (input[pos] === 3) {
      const blob = frame(3, limits.content);
      const hash = digest(blob);
      check(
        refs.get(hash) === blob.length && !store.hasContent(hash),
        "integrity",
      );
      store.putContent(hash, new Uint8Array(blob));
    }
    store.put({ ...row, nonce, revision: token }, []);
  }
  frame(4, 0);
  check(pos === input.length, "integrity");
}

export function snapshotSlot(binding) {
  return digest(canonicalBindingBytes(binding));
}

function operation(context, action) {
  const { provider, origin, signal, authorized, workspace, generation } =
    context;
  const binding = parseFilesKeyBinding(context.binding);
  const slot = snapshotSlot(binding);
  id(workspace);
  const epoch = generation();
  const stable = () => generation() === epoch && !signal?.aborted;
  const allowed = () =>
    stable() && authorized(action, workspace, binding) === true && stable();
  function guard() {
    check(allowed(), "unavailable");
  }
  guard();
  return {
    slot,
    stable,
    workspace,
    guard,
    session: { provider, origin, signal, binding, authorized: allowed },
  };
}

function verified(store, slot, expected) {
  const supplied = store.read(slot);
  check(
    supplied instanceof Uint8Array && supplied.length <= packageLimit,
    "integrity",
  );
  const data = new Uint8Array(supplied);
  check(digest(data) === expected, "integrity");
  return data;
}

export async function saveSnapshot(source, store, context) {
  const { slot, workspace, session, guard } = operation(context, "save");
  check(source.workspace === workspace, "unavailable");
  const { bytes, current } = encode(source);
  try {
    const data = await seal(bytes, {
      ...session,
      authorized() {
        current(guard);
        return true;
      },
    });
    const hash = digest(data);
    const beforeCommit = () => {
      current(guard);
    };
    beforeCommit();
    await context.prepareReceipt(slot, hash);
    beforeCommit();
    store.publish(slot, data, beforeCommit);
    verified(store, slot, hash);
    return hash;
  } finally {
    bytes.fill(0);
  }
}

export function copySnapshot(from, to, context, expectedHash) {
  const { slot, guard, session } = operation(context, "copy");
  const data = verified(from, slot, expectedHash);
  guard();
  inspectPackage(data, session.binding);
  to.publish(slot, data, guard);
  verified(to, slot, expectedHash);
}

// Rehydrate privately, then expose only a handle governed by application scope.
export async function openSnapshot(
  store,
  context,
  expectedHash,
  backend,
  allow,
  generation,
) {
  const { slot, workspace, session, guard, stable } = operation(
    context,
    "open",
  );
  check(backend === memory || backend === sqlite, "unavailable");
  const epoch = generation();
  const clear = await unseal(verified(store, slot, expectedHash), {
    ...session,
    authorized() {
      guard();
      check(generation() === epoch, "unavailable");
      check(allow(workspace, "openWorkspace") === true, "unavailable");
      guard();
      check(generation() === epoch, "unavailable");
      return true;
    },
  });
  const staging = memory();
  const scratch = host(
    () => staging,
    () => true,
  );
  let destination;
  try {
    guard();
    const source = scratch.createWorkspace(workspace);
    // Parser exceptions may include clear excerpts. Discard native diagnostics
    // and causes before they cross the private staging boundary.
    try {
      decode(clear, workspace, staging);
    } catch (error) {
      check(false, error?.code === "limit" ? "limit" : "integrity");
    }
    let loading = true;
    // Carry both grants into the handle's final synchronous commit fence,
    // including when the handle becomes the source of a different save.
    function currentEpoch() {
      check(stable() && generation() === epoch, "unavailable");
      return epoch;
    }
    function policy(...args) {
      guard();
      currentEpoch();
      return loading || allow(...args) === true;
    }
    destination = await transfer(source, backend, policy, currentEpoch);
    loading = false;
    guard();
    const handle = destination.openWorkspace(workspace);
    return Object.freeze({ handle, close: () => destination.close() });
  } catch (error) {
    destination?.close();
    throw error;
  } finally {
    clear.fill(0);
    scratch.close();
  }
}
