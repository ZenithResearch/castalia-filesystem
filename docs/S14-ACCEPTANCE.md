# S14.7 · Conformance and adoption

[Candidate specification](S14.md) · [Decision record](S14-ADR.md) · [Storage invariants](RQ1.md)

Use Node 24.18.0 and the pinned local tools in the README in a clean checkout. The default runner covers both clients and both volatile working stores. The last command additionally exercises the same matrix on service-bound Files with the [isolated provider prerequisites](ENCRYPTED-FILES.md#independent-interoperability-check).

```sh
npm run check:local -- "$(git rev-parse HEAD)"
node --test tests/s14*.test.mjs tests/portable.test.mjs tests/encrypted.test.mjs tests/persistence.test.mjs
node --permission --allow-fs-read=portable --allow-fs-read=interoperability --allow-fs-read=tests/s14 --allow-fs-read=tests/fixtures/s14.json --allow-fs-read=tests/s14.test.mjs tests/s14.test.mjs
bash tests/wallet-interop/run.sh /path/to/castalia-wallet
```

| Invariant | Executable evidence and required outcome |
|---|---|
| Storage compatibility | RQ1 suite, including restricted portable tests, interrupted database and directory commits, durable receipt reopen and original peer. No changed control interpretation by storage. |
| Schema identity | S14.1 exact declarations distinguish case, version, digest, aliases, conflicting claims and missing documents. |
| Semantic compatibility | S14.2 handler ceilings, v2 display-only in B and critical extension refusal. Unknown remains opaque. |
| Lossless preservation | Independent fixture tests plus S14.6 compare full rows, unfamiliar arrays, nulls, opaque bytes, repeated links, unchanged revisions and expected replacement bytes. |
| Authorization independence | S14.4 recipient projections and stale-target tests require target read and resolve separately. Raw storage handles stay with the trusted driver. |
| Scoped discovery | Two ordered recipient subsets, invisible entries absent, no source total, foreign tokens refused and indistinguishable denial diagnostics. |
| Freshness | Scoped page retries, invalid cursor, changed revision, expiry, generation and terminal handle tests revoke old pages and references. |
| Reference integrity | Pin syntax tests and stale call tracing. Neither read nor resolve asks for latest. |
| Portability | Both S14.6 directions close the sender, use the opposite backend, modify and independently reopen on return. Encrypted runs also use directory, SQLite, receipts and freshly approved Files revisions. |
| Evidence integrity | Separate proof record retains the original subject pin. The edited row fails resolution at that pin. This demonstrates association only. |
| Provider independence | Restricted local driver with only generic modules and synthetic data, no network, registry, provider or domain package. |
| Resource bounds | S14.1 graph depth, repetition, aggregate counts, size limits, exact edit and overflow, 128-entry projection cap and bounded paging. |
| Failure isolation | Denied, interrupted, oversized and stale writes leave previous valid revisions intact. No cross-object transaction or undo of released copies. |

## Independent implementation exercise

Hand a developer only S14.md, PORTABLE-DATA.md and tests/fixtures/s14.json. Implement the three synchronous synthetic client functions, substitute for tests/s14/b.mjs and run the standalone and exchange cases. The second implementation here was authored separately from that packet. It uses its own JSON and structural checks and Map model. A uses a typed model and the generic bounded JSON helpers. No shared domain codec. Both run in Node with ECMAScript JSON and UTF-8. They share the synthetic definition texts, driver, local support evaluation, discovery and authorization helpers, S11 binding, S10 revision calculation and Files layer. Map and SQLite implement distinct physical stores. This demonstrates independent domain clients over shared infrastructure, not two independent implementations of the whole stack or a second language.

## Milestones and boundaries

- S14.0 mechanism comparison and ownership → S14.1 declarations → S14.2 compatibility.
- S14.3 scoped index → S14.4 freshness and visibility.
- Both branches plus RQ1 → S14.5 helpers → S14.6 independent exchange → S14.7 conformance and integration.
- Real client participation needs reviewed definitions, lossless owner codecs, live host scope and expiry integration, projection approval and independent application tests. No automatic adoption.
- S15 remains requirements only. Neither application participation nor disclosure policy follows from a successful synthetic run.
