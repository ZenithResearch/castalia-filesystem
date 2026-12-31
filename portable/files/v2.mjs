// Trusted host coordinator. Keep the provider, stores and receipt ledger private.
import { randomBytes, randomUUID } from "node:crypto";
import { check, id, record } from "../model.mjs";
import { host, assertStable } from "../storage.mjs";
import { memory } from "../memory.mjs";
import { session } from "./seal.mjs";
import { snapshotSlot, openSnapshot } from "./snapshot.mjs";
import {
  filesBase64url,
  filesDecodeKey,
  parseFilesKeyEnvelope,
  parseFilesKeyBinding,
} from "./files-key-contract.mjs";
import { assertSameBinding } from "./shipping-contract.mjs";
import * as wire from "./large-codec.mjs";
export { format, profile } from "./large-codec.mjs";
export const legacy = "castalia.portable.files.v1";
const denied = () =>
  Object.assign(Error("Files unavailable"), { code: "unavailable" });
export function negotiate(requested, peer) {
  if (
    (requested === legacy || requested === wire.format) &&
    Array.isArray(peer) &&
    peer.includes(requested)
  )
    return requested;
  throw denied();
}
export function openFiles(
  store,
  ctx,
  expectedHash,
  backend,
  allow,
  generation,
) {
  if (ctx.format === legacy)
    return openSnapshot(store, ctx, expectedHash, backend, allow, generation);
  if (ctx.format === wire.format)
    return openLarge(store, ctx, expectedHash, allow, generation);
  throw denied();
}
function access(ctx, op) {
  const { workspace, generation, authorized, signal, format } = ctx;
  check(format === wire.format);
  id(workspace);
  const binding = parseFilesKeyBinding(ctx.binding),
    slot = snapshotSlot(binding),
    epoch = generation();
  function stable() {
    check(!signal?.aborted && generation() === epoch);
  }
  function guard() {
    stable();
    check(authorized(op, workspace, binding) === true);
    stable();
  }
  guard();
  return { workspace, slot, binding, guard, stable };
}
function wallet(ctx, a, current) {
  return session({
    ...ctx,
    binding: a.binding,
    authorized: () => {
      current();
      a.guard();
      current();
      a.stable();
      return true;
    },
  });
}
function read(store, a, expected, codec) {
  const parts = () => store.parts(a.slot);
  const info = codec.inspect({
    parts,
    expected,
    binding: a.binding,
    guard: a.guard,
  });
  return { parts, info };
}
// Ciphertext only. Exact retry uses the same slot and independent trusted receipt.
async function copy(from, to, ctx, expected, codec) {
  try {
    const a = access(ctx, "copy");
    const { parts, info } = read(from, a, expected, codec);
    await to.write(
      a.slot,
      async (push) => {
        let i = 0;
        for (const part of parts()) {
          a.guard();
          check(i++ < info.sums.length);
          push(part);
        }
        check(i === info.sums.length);
        return expected;
      },
      a.guard,
    );
    read(to, a, expected, codec);
    return expected;
  } catch {
    throw denied();
  }
}
function selection(input, allow, workspace, codec) {
  check(
    input.workspace === workspace &&
      Array.isArray(input.rows) &&
      input.rows.length <= 1024,
  );
  wire.validateInput(input.rows, input.available);
  const rows = [];
  let used = 0;
  for (const value of input.rows) {
    const { nonce, revision, ...body } = value;
    const row = record(body, wire.profile);
    check(
      typeof nonce === "string" &&
        nonce.length === 36 &&
        typeof revision === "string" &&
        revision.length === 64,
    );
    check(
      (used +=
        row.payload.length +
        Buffer.byteLength(
          JSON.stringify(body, (k, v) => (k === "payload" ? undefined : v)),
        )) <= 1048576,
    );
    rows.push({ ...value, ...row, nonce, revision });
  }
  check(Array.isArray(input.available) && input.available.length <= 32);
  const available = [...input.available];
  codec.preflight(workspace, rows, available);
  function grant(op, key) {
    check(allow(workspace, op, key) === true);
  }
  function current() {
    grant("list");
    for (const row of rows) {
      grant("list", row.id);
      grant("read", row.id);
    }
    for (const hash of available) grant("openContent", hash);
  }
  current();
  return {
    rows,
    available,
    source: (hash) => {
      grant("openContent", hash);
      return input.source(hash);
    },
    current,
  };
}
// A distinct test peer can be wired by the trusted host. Never accept codecs from clients.
export function coordinator(codec) {
  async function saveLarge(input, store, ctx, allow, generation) {
    const key = randomBytes(32);
    try {
      const epoch = generation(),
        a = access(ctx, "save"),
        w = wallet(ctx, a, () => {
          input.stable?.();
          check(generation() === epoch);
        });
      const { workspace, slot, binding } = a;
      const plan = selection(input, allow, workspace, codec);
      function guard() {
        w.guard();
      }
      function fence() {
        plan.current();
        guard();
      }
      fence();
      const envelope = parseFilesKeyEnvelope(
        await w.approve("wrap", { binding, key: filesBase64url(key) }),
      );
      assertSameBinding(envelope.binding, binding);
      fence();
      let receipt;
      await store.write(
        slot,
        async (push) => {
          receipt = await codec.encode({
            ...plan,
            workspace,
            key,
            envelope,
            nonce: randomBytes(12),
            push,
            guard,
          });
          await w.owner();
          fence();
          return receipt;
        },
        () => {
          fence();
          check(ctx.ledger.prepareReceipt(slot, receipt) === undefined);
          check(ctx.ledger.expected(slot) === receipt);
          fence();
        },
      );
      read(store, a, receipt, codec);
      return receipt;
    } catch {
      throw denied();
    } finally {
      key.fill(0);
    }
  }
  async function openLarge(store, ctx, expected, allow, generation) {
    let key, owner;
    try {
      const epoch = generation(),
        a = access(ctx, "open"),
        w = wallet(ctx, a, () => check(generation() === epoch));
      let closed = false;
      const stable = () => {
        try {
          check(!closed && generation() === epoch);
          a.stable();
          return epoch;
        } catch {
          throw denied();
        }
      };
      function guard() {
        stable();
        w.guard();
        stable();
      }
      function policy(...args) {
        try {
          guard();
          const ok = allow(...args) === true;
          guard();
          return ok;
        } catch {
          throw denied();
        }
      }
      check(policy(a.workspace, "openWorkspace"));
      const { parts, info } = read(store, a, expected, codec);
      guard();
      const reply = await w.approve("unwrap", {
        binding: a.binding,
        envelope: info.envelope,
      });
      key = filesDecodeKey(reply.key);
      const decoded = codec.decode({
        parts,
        info,
        key,
        workspace: a.workspace,
        guard,
      });
      await w.owner();
      guard();
      const data = memory(),
        readers = new Set();
      for (const row of decoded.rows) data.put(row, []);
      const lengths = new Map(
        decoded.rows.flatMap((r) =>
          r.contents.map((c) => [c.sha256, c.length]),
        ),
      ); // Bound the editable working set as well as the persisted representation.
      let allocated = decoded.rows.length;
      const backend = {
        ...data,
        privateSnapshot: true,
        put(row, staged, stable) {
          const fresh = !data.has(row.id);
          check(!fresh || allocated < 1024, "limit");
          const rows = Array.from(data.entries(), (r) =>
            r.id === row.id ? row : data.get(r.id),
          );
          if (fresh) rows.push(row);
          const present = new Set();
          for (const item of rows)
            for (const ref of item.contents) {
              if (decoded.available.includes(ref.sha256)) {
                check(lengths.get(ref.sha256) === ref.length, "integrity");
                present.add(ref.sha256);
              }
            }
          codec.preflight(a.workspace, rows, [...present]);
          stable();
          data.put(row, staged);
          if (fresh) allocated++;
        },
        creationPrefix: randomUUID() + ":",
        limits: wire.profile,
        hasContent: (hash) => decoded.available.includes(hash),
        stage() {
          throw denied();
        },
        stream(ref, release) {
          const hash = ref.sha256;
          check(
            decoded.available.includes(hash) &&
              lengths.get(hash) === ref.length,
            "unavailable",
          );
          return (async function* () {
            const it = decoded.stream(hash);
            try {
              check(readers.size < 8);
              readers.add(it);
              let length = 0;
              for (;;) {
                release();
                guard();
                const step = it.next();
                release();
                guard();
                if (step.done) {
                  check(
                    step.value?.verified === true &&
                      length === step.value.length &&
                      length === ref.length,
                  );
                  return { verified: true, length };
                }
                length += step.value.length;
                check(length <= ref.length);
                yield new Uint8Array(step.value);
              }
            } catch {
              throw denied();
            } finally {
              readers.delete(it);
              it.return();
            }
          })();
        },
        close() {
          closed = true;
          key.fill(0);
          for (const it of readers) it.return();
          readers.clear();
          data.close();
        },
      };
      owner = host(
        Object.assign(() => backend, { reopen: () => backend }),
        policy,
        stable,
      );
      const handle = owner.openWorkspace(a.workspace);
      // Export requires the original complete view, independently of list filtering.
      function capture() {
        check(policy(a.workspace, "list"));
        guard();
        assertStable(handle);
        const version = data.version(),
          rows = [],
          available = [],
          seen = new Set();
        function fence() {
          assertStable(handle);
          check(version === data.version());
          stable();
        }
        for (const entry of data.entries()) {
          check(policy(a.workspace, "list", entry.id));
          const row = handle.read(entry.id, entry.revision);
          rows.push(row);
          for (const ref of row.contents)
            if (!seen.has(ref.sha256) && backend.hasContent(ref.sha256)) {
              seen.add(ref.sha256);
              available.push(ref.sha256);
              check(policy(a.workspace, "openContent", ref.sha256));
            }
        }
        fence();
        return {
          workspace: a.workspace,
          rows,
          available,
          stable: () => {
            guard();
            fence();
          },
          source(hash) {
            const ref = rows
              .flatMap((r) => r.contents)
              .find((x) => x.sha256 === hash);
            return (async function* () {
              const it = handle.openContent(ref);
              try {
                for (;;) {
                  const step = await it.next();
                  if (step.done) {
                    check(
                      step.value?.verified === true &&
                        step.value.length === ref.length,
                    );
                    return;
                  }
                  yield step.value;
                }
              } finally {
                await it.return();
              }
            })();
          },
        };
      }
      return Object.freeze({ handle, capture, close: () => owner.close() });
    } catch {
      key?.fill(0);
      owner?.close();
      throw denied();
    }
  }
  return Object.freeze({
    saveLarge,
    openLarge,
    copyLarge: (from, to, ctx, expected) =>
      copy(from, to, ctx, expected, codec),
  });
}
export const { saveLarge, openLarge, copyLarge } = coordinator(wire);
