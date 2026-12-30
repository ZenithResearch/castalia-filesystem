# RQ1 · Storage v1 acceptance matrix

Applies to [S10–S13](PORTABLE-DATA.md) and the [service-bound Files profile](ENCRYPTED-FILES.md). No application-specific schemas, catalog, trust decision or new Wallet capability. The same eight operations manipulate working state. Durable publication is a separate host action.

| Guarantee | Required outcome and executable controls |
|---|---|
| Atomicity | RQ1/F1 in portable.test.mjs rejects malformed creates and replacements, retains old bytes, links, pins, transfer and deletion. C05 checks conditional single winners. |
| Authorization | RQ1/F2 in portable.test.mjs and encrypted.test.mjs checks callback-time invalidation, closure, list filtering, stream release and both grants at final publication. C04 checks transfers and cursors. |
| Revision integrity | RQ1/F3 checks missing, malformed and wrong indexes in either direction and computed slots. C07 checks assembly, stale views and duplicate IDs. C09 checks preserved stamps. |
| Durability | RQ1/F4 and F6 check temporary path refusal and independent file reopen. persistence.test.mjs exits before and after commit on each backend and reconciles immutable receipts. |
| Confidentiality | RQ1/F5 checks parser errors and logs under denied scope. RQ1/F6 checks staging, journal, WAL and receipt modes. Encrypted marker scans cover synthetic successful writes and interruptions. |
| Portability | C09 and encrypted peer exchange compare exact opaque bytes, schemas, shared and absent blobs, repeated and foreign links, edits, revisions and staleness. |
| Compatibility | RQ1/F7 accepts delayed shared content and emits first-reference bytes. RQ1/F8 separates framing and logical limits including exact and one-byte-over edits. C02 checks the unchanged revision vector. |
| Completed verification | C06 and RQ1/F1 require actual byte length, end of stream, digest, scope and uncancelled completion. Encrypted tests reject truncation, mutation and binding substitution before handle release. |
| Failure isolation | RQ1/F3 closes failed destinations. Interrupted peer publication preserves the prior slot and allows exact retry. An immutable receipt alone is never proof of publication. |

From a clean checkout with the [local toolchain](../README.md) run

```sh
npm run check:local -- "$(git rev-parse HEAD)"
node --permission --allow-fs-read=portable --allow-fs-read=tests/portable.test.mjs --allow-fs-read=tests/fixtures/portable-v1.json tests/portable.test.mjs
node --test tests/encrypted.test.mjs tests/persistence.test.mjs
bash tests/wallet-interop/run.sh /path/to/castalia-wallet
```

Use the pinned offline prerequisites in the Files guide. The restricted core uses no product fixtures. The isolated provider exercise uses disposable custody and simulated confirmations. Acknowledgement loss requires reading the original slot and comparing the immutable receipt. The interruption tests cover process exit on the test filesystem. They establish no power-loss, installed host, service, freshness, provenance or production guarantee.
