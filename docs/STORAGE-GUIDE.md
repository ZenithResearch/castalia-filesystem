# Storage v1 developer guide

Use source from [ZenithResearch/castalia-filesystem](https://github.com/ZenithResearch/castalia-filesystem). Pin a reviewed commit. The Node reference modules run from the checkout without an npm install. The root package is private build tooling. The independent Rust core and Worker WASM bridge implement [canonical snapshots](SNAPSHOT-V1.md). Their roots, manifests and storage choices are separate from the Node workspace profiles. Existing native disk writes have no new encryption guarantee.

## First workspace

Use Node 24.18.0 from the repository root.

```sh
node --test tests/onboarding.test.mjs
node --test tests/portable.test.mjs tests/s14*.test.mjs tests/s15.test.mjs
node --test tests/encrypted.test.mjs tests/persistence.test.mjs tests/e5*.test.mjs
```

Follow the [runnable example](../tests/onboarding.test.mjs). It writes a record, reopens the same workspace in memory, checks the pinned revision and terminal stream result, then discovers an approved entry and retires access. Its test owner controls both workspaces. In a real host, isolate each caller and keep the host and raw handles private.

The [eight operations](PORTABLE-DATA.md#s11--operations) use a host for createWorkspace and openWorkspace and a scoped handle for list, read, write, delete, resolve and openContent. A workspace names a logical collection. Its reference selects it across backends. Pair it with an object ID and add a revision to select exact state. A link can dangle. A content reference selects exact bytes by digest and length. None of these identifies an authorized caller.

* Bind the owner and caller to a synchronous policy. Grant each operation separately, including putContent, resolution, reading and content release. Change the generation token on every authority change, even temporary withdrawal. Close obsolete views.
* Create with expected null, replace or delete with the exact current revision. Use the receiving handle's creationPrefix for new IDs. Preserve ordered links, repeated roles, unresolved references and unknown payload bytes. For edits omit the old stamp. An ordinary rewrite creates a new revision. Use host transfer for a fresh authorized copy retaining stamps. Files v2 refuses generic transfer. In v1 transfer is a trusted host export capability. Keep it private and never route private data to plaintext persistence.
* Supply streams only for new bytes. Drain to the verified terminal result before committing a copy. An interrupted stream is incomplete. Follow list cursors until next is undefined. Restart stale enumeration. On conflict reread and review. Reject invalid, limit and integrity failures. Treat unavailable as opaque and avoid exposing raw exceptions. Never relax permissions or switch to plaintext after an error.

## Choose the smallest suitable profile

| Profile | Limits and entry points | Host responsibility |
|---|---|---|
| Small working view | [Map](../portable/memory.mjs) or [in-memory SQLite](../portable/sqlite.mjs) behind [host](../portable/storage.mjs). 64 KiB metadata plus payload combined, 4 MiB/item, 8 MiB staged/write, 128 rows/page | Volatile. Use 1–65536 byte chunks for nonempty streams. Standalone page assembly stops at 65536 IDs. Transfer uses destination membership. |
| [S16 large](S16.md) | [largeStore](../portable/large.mjs), directory or segmented SQLite. 256 KiB record budget, 512 MiB/item, 576 MiB staged/write | Explicit nonPrivate opt-in, isolated owner-only POSIX root per workspace. Allow extra space for journals, staged bytes and copies. Enumeration depends on disk and workload. Scale trials give no latency guarantee. |
| [Encrypted Files v1](ENCRYPTED-FILES.md) | [saveSnapshot and openSnapshot](../portable/files/snapshot.mjs). Small item limits, 16 MiB framed plaintext and 64 MiB cumulative declared lengths including repeats | Whole-message memory. Keep the trusted receipt and original binding. Existing packets retain this format. |
| [Encrypted Files v2](E5.md) | [negotiate, saveLarge and openFiles](../portable/files/v2.mjs). Up to 1024 rows within a 1 MiB manifest, 127 MiB distinct available bytes, 128 MiB total plaintext | Require explicit mutual format support. A 50 MiB document plus 128 KiB and two 32 MiB assets fit. A single 128 MiB asset fails. No automatic migration or splitting. |

Both private formats require an accepted service context, a fresh immutable revision for each new save and approval through the associated Wallet provider per wrap or unwrap. A working edit needs an explicit host save for durability. Verify the [wire contract](E5-WIRE.md), [publication order and retry rules](E5-STORES.md) and [capacity decision](E5-ADR.md). A local packet includes framing beyond the shipment cipher bytes. An existing browser archive reader cannot be assumed to decode it. Confirm peer support and receipt handling before deployment. There is no unbound private persistence or live service claim. The S16 encrypted trial is historical.

## Application-owned integration

Start with [S14](S14.md) only for data intentionally offered for discovery. Bind exact case-sensitive schema ID and version to a reviewed definition digest and compatible dependencies. Never fetch definitions implicitly. Forward unsupported bytes unchanged. Decline edits if a lossless rewrite is uncertain. The [schema helpers](../interoperability/schema.mjs) and [index helpers](../interoperability/index.mjs) are optional. Pin the authorized index revision, audience, scope and expiry. Page at most 32 entries from at most 128 pins. Verify the target grant and actual schema independently. Recheck freshness before edits.

Use [S15](S15.md) as synthetic client examples. Keep evidence bytes pinned to their subject. Applications own mappings, validation, signatures, trust and disclosure choices. Hosts enforce grants and supply secure storage, isolation and provider access. [RQ1](RQ1.md) documents regression requirements. Earlier recovery proposals and clean-install exercises do not gate these contracts.

## Verify and maintain

Follow the [toolchain setup](../README.md#local-source-checks) and run `npm run check:local -- "$(git rev-parse HEAD)"` from a clean committed tree. Record optional fixture skips separately. Use [candidate builds](CANDIDATE-BUILDS.md) for generated WASM packages. Run [Wallet source interoperability](../tests/wallet-interop/run.sh) separately with TypeScript 5.9.3, cached locked stable Rust dependencies and a local Wallet Git checkout containing the script's pinned revision. Run `bash tests/wallet-interop/run.sh /absolute/path/to/castalia-wallet`. Use disposable data only.

* Preserve existing readers, stamps and golden vectors. Version semantic changes. Require an explicit format decision and negotiation for incompatible encrypted changes. Retain old-reader tests and exercise an independent peer in both directions.
* For a new backend rerun portable and scoped suites in both directions, including failed writes, cancellation, revocation, reopen where persistent and measured boundary loads. Document trust, resource and durability assumptions.
* Review shared changes independently against affected consumers. Check manifests, locks, package hashes and generated outputs before any dependency update. Each consumer approves its own pins.
* Retain exact commits, tree IDs, commands, environment, logs, limits, failures and rollback sources. Verify the candidate and merged revision locally. Release and deployment require separate decisions.
* Open a new shared milestone only for a reproducible contract failure or demonstrated cross-application need with acceptance tests and a named maintainer.
