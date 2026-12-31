# Encrypted Files snapshots · candidate profile 1

**Decision.** Encrypt every private save in this profile. Restrict it to an authorized Files submission with an associated Wallet. Refuse missing authority, missing provider or denial. Unbound local workspaces can still run in memory. Never redirect a failed private save into native DiskStore, a public folder or a backup API.

This is an application-independent reference on Node 24.18.0. The Web Crypto envelope module runs separately from the Node working store. A provider-compatible host is required. Source interoperability under a synthetic Chrome transport does not give Node a browser extension session. No installed host, live submission, release format or transparent per-write durability is claimed.

## Trust and identity

| Name | Meaning |
|---|---|
| S10 workspace reference | Stable logical identity inside the encrypted package. A reference grants nothing. |
| Files context | Host-verified owner, pinned index service, storage account, accepted namespace and Files workspace. The host explicitly maps the logical workspace to this context. |
| Submission and revision | A Files submission groups snapshots. Allocate a fresh revision ID before sealing each immutable view, independently of the resulting hash. An object edit affects its own S10 revision. A snapshot can contain many unchanged revisions. |
| Content and physical identity | S10 SHA-256 identifies plaintext bytes inside. SHA-256 of the canonical Files binding selects a write-once slot. SHA-256 of the entire encrypted packet identifies a particular representation. Neither hash grants access. |

A trusted host checks accepted registration, current connection, owner, namespace, submission authority and service policy before use. Validate against independent state, never metadata supplied by an untrusted package. Follow the selection and canSubmit/canUpdateOwn checks in [Files shipping](https://github.com/ZenithResearch/castalia-filesystem/blob/446ff13ec1073507844797705fe2de7b8187a61a/packages/browser/src/shipping.mjs#L890-L924). Do not fabricate a service for a local workspace. The adapter performs no network registration or shipping. The new bytes do not purport to pass a snapshot-v1 shipment verifier.

Only the trusted host holds the provider, context, working stores and receipt database. Require an approved top-level origin isolated from untrusted scripts. Wallet separately confirms each wrap and unwrap with a fresh origin, audience, nonce, request ID and digest valid for at most 120 seconds. The existing provider uses page messaging. The approved caller sees the data key, never the Wallet root or wrapping key. Origin approval alone grants no application read. The host must enforce app scope separately, including open, list, read, content, changes and transfer rights. Never hand the provider to untrusted application code.

## Host integration

Use the [ordinary workspace interface](PORTABLE-DATA.md) unchanged. Give applications only scoped handles. Feed save with a complete, authorized source handle over a trusted conforming store. Avoid backing it with plaintext persistence. Use host-controlled private local directories, owner-only permissions and an independent protected receipt database outside movable storage. A receipt records a proposed packet, never that publication succeeded.

```js
import { memory } from "../portable/memory.mjs";
import { directory, database, receipts } from "../portable/files/stores.mjs";
import { snapshotSlot, saveSnapshot, copySnapshot, openSnapshot }
  from "../portable/files/snapshot.mjs";

// All arguments are supplied by the trusted host. "binding" is independently
// verified and allocated for this save. Epochs change monotonically on revocation.
export async function exchange(source, session, locations, app) {
  const index = receipts(locations.hostIndex);
  const a = directory(locations.privateDirectory);
  const b = database(locations.privateDatabase);
  try {
    const ctx = { ...session, prepareReceipt: index.prepareReceipt };
    await saveSnapshot(source, a, ctx);
    const hash = index.expected(snapshotSlot(ctx.binding));
    copySnapshot(a, b, ctx, hash);
    return await openSnapshot(b, ctx, hash, memory, app.allow, app.generation);
  } finally {
    a.close();
    b.close();
    index.close();
  }
}
```

Session fields are workspace, immutable binding, trusted provider, actual origin, optional AbortSignal, synchronous generation() and authorized(action, workspace, binding). Require literal true for each save, copy or open. Recheck grants and association on host changes including account, lock, origin, service, connection or scope changes. Advance generation and close sessions immediately. The app supplies no authority. Host-owned app.allow(workspace, operation, key) and app.generation() enforce separate visibility. Keep the returned close function in the host and dispose after use. Use memory or the built-in volatile sqlite factory for open. New objects use handle.creationPrefix. Changes require another explicit save with a fresh Files revision and current host authority.

The two hosting decisions are independent. An authorized ciphertext copy needs no Wallet prompt and yields no plaintext. Opening the copy requires an independently trusted binding and expected hash, the same associated Wallet, a supported origin, explicit approval and fresh app scope. Changing a storage location is safe under the same binding. Changing service or account requires a separately authorized new revision. No automatic rebinding. Move receipt trust independently of the package.

## Candidate encoding

The [binding and consent helper](../portable/files/files-key-contract.mjs) and [shipment primitives](../portable/files/shipping-contract.mjs) are byte-identical to packages/browser/src at Filesystem 446ff13ec1073507844797705fe2de7b8187a61a, blobs 47fac5c5b5b08f2ca7ccb153011a8d0c0104f413 and d2fc88609cafe47a73bf25d01461ad7d81bb478d. Reuse these files from the registration stack on convergence. Compare with the [unchanged Wallet contract](https://github.com/ZenithResearch/castalia-wallet/blob/a97965dd9840fad57eaf6aef5615a8d508ab8697/docs/files-key-wrapping-v1.md) when upgrading. No consumer pin change.

1. Encode the S10 working view as frames. Each uses an unsigned one-byte tag, unsigned four-byte big-endian byte count and that many bytes. Start with 0 and UTF-8 logical workspace ID. For every live object emit 1 and compact UTF-8 ECMAScript JSON of the S10 row without payload, including revision and nonce, then 2 and exact raw payload. Emit 3 and each locally present referenced blob once at first reference. Finish with a single empty 4 and no trailing bytes. Missing bytes remain unresolved. Validate lengths, digest, unique identities, nonce-bound revision, structure, scope and stable view. Metadata object key order follows the sender. Use the S10 sorted revision calculation in model.mjs. Opaque bytes never pass through JSON. Deleted objects, unreachable blobs, previous versions and implicit backend indexes are excluded. Represent portable indexes, directories, names and evidence as ordinary rows or content.
2. Generate a random 32-byte revision key. Obtain the existing Wallet envelope. Encrypt all frames in one AES-256-GCM shipment with fresh 12-byte nonce, canonical binding bytes as additional authenticated data and a 16-byte tag. The envelope and shipment have separate nonces. No derivation from public identity or signature.
3. Serialize a four-byte big-endian header length, then compact UTF-8 JSON in fixed order with format set to castalia.portable.files.v1, envelope and nonce, then ciphertext including tag. Envelope fields are schema, binding, nonce and ciphertext. Binding order is schema, ownerMemberKey, serviceId, storageAccountId, namespaceId, workspaceId, submissionId, revisionId. Use canonical unpadded base64url for binary header fields. Require exact canonical header, independent expected digest and binding before unwrap. Validate all frames privately before release.
4. Retain S10 limits including 64 KiB API chunks and 4 MiB per content item. Bound encoded plaintext to 16 MiB and aggregate declared lengths including repeats to 64 MiB. Maximum packet overhead is 4 + 4096 + 16 bytes beyond frames. Whole-message Web Crypto requires several bounded copies in memory. No claim of constant-memory streaming. Reject over-limit data. A new streaming format needs separate review.

## Failure and exposure

- The POSIX store writes ciphertext only to an exclusive 0600 random staging file, syncs it, rechecks authority and view, links without overwrite, syncs the directory and removes staging. An abrupt stop can leave an unreferenced encrypted staging link. Ignore pending names. Clean only after establishing no active writer. SQLite uses a full-synchronous transaction with ciphertext and slot only. The working SQLite is in memory with memory temp storage. Never point the persistent API at an untrusted prebuilt database.
- Preserve the first receipt with compare-and-set before publication. After lost acknowledgement check that exact slot and hash. If absent abandon that revision and allocate another. Replay identical packets safely. Conflicting bytes fail. There is no mutable latest pointer, multi-writer merge or service freshness guarantee. A cancellation after commit cannot undo publication. A pending provider prompt may outlive local cancellation. Discard late results and request fresh approval for retries.
- Visible fields include binding, envelope, format, nonces, sizes, occupied slots, equality of copies, timing and access patterns. Keep clear identifiers opaque. No clear user path, index, link, schema, object ID, payload or content digest is needed in the persistent store. No default plaintext export or migration. Keep existing data and readers intact. Explicit public or plaintext exports require separate informed host authorization outside this module.
- Packet digest checks bytes against trusted expectations. Authenticated decryption checks possession of the scoped key and binding. Neither proves authorship, provenance, freshness, completeness of external content or authority to disclose. A holder of the data key can create ciphertext. Host validation and independent receipts matter. Transient plaintext and data keys exist in trusted memory. Best-effort buffer wiping cannot erase JS strings, previous copies, swap or crash dumps. Do not log requests, clear data or keys.

Run `node --test tests/encrypted.test.mjs tests/portable.test.mjs`. The default suite uses a synthetic protocol double. Actual Wallet source interoperability is a separate isolated qualification. No public hosting or real credentials are required.

## Independent interoperability check

The [test peer](../tests/files-peer.mjs) validates a multi-row snapshot, edits the first record by appending a link, issues a fresh stamp and seals a new Files revision. The [fixture](../tests/exchange-case.mjs) checks untouched records, unavailable bytes, repeated links, stale targets and exact limits. The default run uses a protocol double. Both drivers share fixture assertions, the provider and persistent adapters. The peer and reference share the public binding and envelope parsers, consent builder, Node runtime, ECMAScript JSON and underlying cryptographic platform. The peer independently implements record checks, frame parsing and emission, sorting, stamp calculation, canonical byte construction and AES-GCM calls through Node cipher APIs. The reference uses Web Crypto for shipment encryption. This qualifies a bounded same-language test exchange. The peer requires a nonempty view with room for its first-row edit. It supplies neither production policy nor independent Wallet validation.

For a separate run against the unchanged Wallet source use the following from Filesystem on POSIX.

```sh
bash tests/wallet-interop/run.sh /path/to/castalia-wallet
```

Use Node 24.18.0, TypeScript 5.9.3 on PATH, Rust stable via rustup and a populated offline Cargo cache for the pinned Wallet lock. The local Git object database must include a97965dd9840fad57eaf6aef5615a8d508ab8697 and its relevant trees. The script extracts only pinned sources into a fresh owner-only temporary directory and prints its location. It leaves the isolated build there for inspection. TypeScript emission uses --noCheck. This is a runtime test. No caller Wallet, service endpoint, real credentials, exported custody or application repository is needed. The synthetic transport joins Chrome provider and approval code to an ephemeral Rust Wallet over a child pipe. It does not exercise installed extension messaging, actual confirmation UI, namespace registration or a live service.

## RQ1 compatibility and host responsibilities

- **Canonical.** Writers emit an available blob at its first referring row. The logical record budget counts compact unstamped metadata plus raw payload. The metadata frame allows up to 256 additional bytes for the mandatory nonce and revision. This allowance never increases the logical limit.
- **Accepted for compatibility.** A reader can also receive that blob once on a later row referring to the same hash and length. Resolve availability only after checking the complete private stream. Re-encode at first reference on the next save. Omitting a blob entirely represents unavailable bytes. Retain links and references.
- **Invalid.** Reject duplicate or orphan blobs, contradictory lengths, missing stamps, mismatched revisions, extra frames, malformed data, failed authentication and dishonest sizes. Private decoding returns bounded integrity or limit errors without a parser cause. Never log packet input, plaintext, credentials, requests, paths or arbitrary exceptions from host code. The host owns callback, OS and provider diagnostics.
- **Unsupported.** No new version, migration, unbound private store, implicit conversion or general shipment format. Keep prior personal and native formats on their existing readers.

Use local POSIX filesystems with trusted ancestors, a private owned directory (0700), ordinary owned database files (0600), no path replacement and no concurrent changes to permissions. Use filesystem path strings. URI, transient, symlink database and multiply linked database configurations are refused. SQLite verifies the main file path, keeps temporary work in memory and checks rollback, WAL and shared-memory sidecars. New databases and receipts start owner-only regardless of a permissive umask. Keep receipts in a separate host trust domain. For a former 0644 file, stop users, verify ownership and provenance, secure the directory and each database and sidecar before reopening. No automatic chmod or data rewrite. Directory slots can legitimately have pending hard links after interruption.

The host must enforce ACLs, prevent path races and ensure a durable volume and functioning filesystem locks and sync. File modes alone cannot establish those properties. Windows, network storage, volatile mounts and physical power failure are unqualified. [RQ1 tests and assumptions](RQ1.md) distinguish interruption before commit from lost acknowledgement.

Before requesting Wallet approval the host must have a current source view for save or current openWorkspace permission for open. The reference repeats these checks across subject lookup and approval. Denial can therefore precede any encrypted payload diagnostics. Treat host policy callbacks as trusted, synchronous and safe to repeat.
