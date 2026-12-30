# Portable storage · S10–S13

Local reference binding for Node 24.18.0. Run `node --test tests/portable.test.mjs` without external fixtures or network. Existing snapshot formats, readers, package exports and personal vaults are unchanged. This is an in-process contract, with no public wire format.

## S10 · Records

A workspace reference is a stable, host-namespaced string such as `sample:one`. A reference carries no authority. A workspace and object ID identify one logical object across transfers. Paths and labels never select a replacement.

The [fixture](../tests/fixtures/portable-v1.json) stores text in payloadUtf8 to make exact test bytes readable. The actual input uses a Uint8Array.

| Field | Binding |
|---|---|
| id | 1–160 ASCII letters, digits, underscores, colons, dots or hyphens. The same grammar applies to identifiers, labels and schema versions. |
| payload | Any bytes including empty. The application owns encoding, field presence and interpretation. |
| schema | Optional pair of id and version. No resolution or interpretation. |
| links | Ordered list of workspace and id pairs, optionally label and revision. Keep repeats, cycles and dangling targets. |
| contents | Ordered list of length in bytes and lowercase sha256 hex over complete bytes, optionally label and type. Type has at most 160 UTF-16 code units. A reference can remain unresolved. |

A newly created workspace has an empty handle.creationPrefix. Each receiving copy gets a fresh UUID followed by a colon as its creationPrefix. For new objects use `handle.creationPrefix + localId` within the 160-character bound. An unprefixed create on a transferred workspace fails with conflict. Keep existing IDs exactly as read when editing. This prevents new objects claiming historical IDs across transfers without publishing a deleted or withheld inventory. Collision avoidance relies on fresh UUIDs. The handle prefix stays stable on reopening that copy.

Supply plain data records with all fields except schema. Unsupported structural fields fail validation. A schema can be wholly unfamiliar. Read returns the fields above plus nonce and revision. Exclude those two when writing. A normal write generates a new UUID nonce. The revision is lowercase SHA-256 of UTF-8 compact JSON of the array `[workspace, nonce, metadata, payloadSHA256]`. Metadata contains the object fields except payload, nonce and revision, with keys sorted recursively in ascending ASCII order. Arrays retain order. Strings use JSON.stringify escaping. The payload digest is lowercase hex. The test vector checks a fixed nonce. A revision compares states for equality and makes no trust or time claim.

## S11 · Operations

```js
import { host } from "./portable/storage.mjs";
import { memory } from "./portable/memory.mjs";

// Disposable example. A real caller receives a scoped handle from its host.
const root = host(memory, workspace => workspace === "sample:one");
const w = root.createWorkspace("sample:one");
const object = {id: "a", payload: new Uint8Array([1]), links: [], contents: []};
const saved = await w.write(object, {expected: null});
const readback = w.read("a", saved.revision);
root.close();
```

The trusted host owns the store factory and synchronous policy `allow(workspace, operation, key)`. Only literal true permits access. Bind owner and caller through the policy closure. Pass a generation function as the third host argument and change its token on any scope or identity change. Old handles fail even if a later grant allows the same operations. Closing a handle ends its use. Closing the host invalidates all handles and disposes stores. This model assumes trusted local code and one JS execution agent.

| Operation | Behavior |
|---|---|
| createWorkspace(id), openWorkspace(id) | Return a handle with workspace and limits. No implicit create or replacement. |
| list({size, cursor}) | Returns rows of id and revision, page number, view and next cursor. Omit cursor initially. Stop when next is undefined, including a possible final empty page. Policy checks list for the collection and each ID. Cursors are handle-local, fixed-size and stale on mutation. A failed iterator advance invalidates the affected cursor. Restart the enumeration on stale. |
| read(id, expected?) | Check read scope and return a detached complete record at the requested revision or latest. |
| write(object, {expected, streams, signal}) | Async create with explicit null or replace with the current revision. streams defaults to empty. Supply pairs of content index and iterable of nonempty Uint8Array chunks, once per new digest. Each needs putContent scope for that digest. Supply an empty iterable for empty bytes. Returns id, revision and contents. |
| delete(id, expected) | Conditional removal reserves the ID in this store. No cascading deletes or shared content garbage collection. |
| resolve(link) | Call on the separately authorized target workspace handle. Check scope and optional pin. Returns workspace, id and revision. Reading still requires read scope. |
| openContent(ref, {signal}) | Requires openContent scope on the digest. Verify a private copy before exposure. Async iteration returns verified chunks. The terminal next() carries done=true and value with verified=true and length. Early return has no success marker. |

Approval is object-wide. Shared projections and field policies belong to callers. Unknown application bytes are never normalized. Pass a cooperative AbortSignal to cancel streaming. The source must yield or end for cancellation checks to run. Stage supplied bytes privately, require EOF, exact length and digest, recheck permissions and revision before atomic publication. Existing references without a supplied stream are links only. No implicit fetch.

Limits per call are 128 rows per page, 256 links and 256 content references, 64 KiB combined compact metadata and raw payload, 64 KiB chunks, 4 MiB per content item and 8 MiB total new content staged per write. Capacity null means unknown. Both stores keep data in process memory. Larger media need a different staging backend. These bounds are reference settings. Errors carry code invalid, limit, unavailable, stale, conflict, integrity or interrupted. Source and underlying runtime errors may also propagate.

## S12–S13 · Independent stores and exchange

The [Map adapter](../portable/memory.mjs) uses detached records and insertion order. The [SQLite adapter](../portable/sqlite.mjs) uses a private in-memory database, JSON metadata, BLOBs, transactions and keyset paging. They implement separate readers and writers behind the [same scoped API](../portable/storage.mjs) and [structural rules](../portable/model.mjs). The evidence covers two storage implementations in one language.

The host-only test coordinator `transfer(sourceHandle, backendFactory, allow, generation?)` creates a private fresh destination. It copies listed records and stages each missing blob once, one at a time in the private destination. A record can therefore transfer more than 8 MiB of aggregate references while public write limits remain unchanged. After the last write it checks the stable source selection against the destination by ID, revision, content availability, digest and cardinality before returning a new host. The final scan also requires strictly increasing adapter-local order keys (Map insertion position or SQLite ID), so a repeated row cannot mask a missing one. Denied content fails the transfer. Missing content stays unresolved. Discard the private host on failure. Only this path retains existing revision stamps. Normal creation cannot choose them. No reconciliation with an existing workspace, transfer of deleted-ID history, prior versions, authority or claim of complete backup. New IDs use the receiving prefix described above.

The assembly helper accepts an exact retry of the most recent page without emitting rows again. It rejects repeated IDs within or across pages even with a different revision. Standalone assembly retains up to 65,536 IDs and fails with limit beyond that. Transfer uses the private destination index instead, with each page fully committed before the next page is accepted.

[Tests](../tests/portable.test.mjs) cover direct access, opaque data, identities, isolation, races, streaming, cursor assembly, limits, both offline exchange directions and dependency checks. [Optional domain examples](PORTABLE-SELECTION-EXAMPLES.md) remain separate. To measure a synthetic collection in a new process, run `node scripts/measure-portable.mjs sqlite 10000` or substitute memory. Reported bytes count logical record bytes at the adapter boundary. RSS includes the whole process and resident data.

## Service-bound private persistence

The optional [encrypted Files profile](ENCRYPTED-FILES.md) commits an entire authorized view to immutable ciphertext. The eight operations above continue to manipulate a working view. A successful in-memory write alone gives no persistence guarantee.

## RQ1 acceptance rules

The [acceptance matrix](RQ1.md) applies to both adapters. Use plain data records and dense arrays of own enumerable data entries. Hidden fields, computed entries, sparse arrays and proxies are invalid. Validate the detached record before stamping. Payload and stream bounds use the actual Uint8Array byte count. A zero-filled staging buffer never supplies missing input.

Use synchronous, non-reentrant policies, a pure generation reader and a fresh, never reused generation token for every grant, identity or scope change. The default constant generation is only for fixed grants. Host callbacks must neither mutate a store nor invoke operations on it. The binding checks generation and closure on both sides of policy evaluation, including denied list entries. A Files handle also tracks its original Files session through subsequent saves. Close and revoke on host state changes. These checks cannot retract previously released bytes or detect changes the host fails to report.

Every visible index entry has an ID and a mandatory lowercase 64-hex revision. A list checks the pin against the record. Assembly validates the detached row shape and retry identity. An isolated page cannot establish freshness. Transfers and full snapshot reads verify pins against the selected state. A denied row cannot contribute its revision to a filtered page. Complete snapshots refuse partial access. Only ordinary latest reads and intentionally unpinned links may omit the target revision.
