# Storage v1 qualification and maintenance record

**Ready for maintenance within the shared Filesystem scope.** The reference implementation, file formats and local conformance tests are qualified at [af48eb4](https://github.com/ZenithResearch/castalia-filesystem/tree/af48eb429517bd13e05113232e952ec91df84975). The [developer guide](STORAGE-GUIDE.md) covers profile selection, integration and maintenance. The [onboarding example](../tests/onboarding.test.mjs) exercises a minimal consumer.

## What shipped

| Milestone | Reviewed changes | What the evidence covers |
|---|---|---|
| Core and browser bridge | [#8](https://github.com/ZenithResearch/castalia-filesystem/pull/8), [#1](https://github.com/ZenithResearch/castalia-filesystem/pull/1) | [Immutable snapshots](SNAPSHOT-V1.md), extraction, [WASM builds](CANDIDATE-BUILDS.md) and parity |
| S10–S13 | [#10](https://github.com/ZenithResearch/castalia-filesystem/pull/10) | [Portable objects](PORTABLE-DATA.md), revisions, ordered relationships, eight scoped operations and offline exchange across stores |
| E1–E4 | [#11](https://github.com/ZenithResearch/castalia-filesystem/pull/11) | [Service-bound Files v1](ENCRYPTED-FILES.md), existing Wallet operations, receipt checks, persistence and reopening |
| RQ1 | [#12](https://github.com/ZenithResearch/castalia-filesystem/pull/12) | [Regression guarantees](RQ1.md) for input validation, revocation, mandatory pins, durable configuration, diagnostics, permissions and compatibility |
| S14 | [#13](https://github.com/ZenithResearch/castalia-filesystem/pull/13) | [Offline declarations and scoped indexes](S14.md), [independent client trials](S14-ACCEPTANCE.md), stale views and lossless edits |
| S15 | [#14](https://github.com/ZenithResearch/castalia-filesystem/pull/14) | [Synthetic document, artwork and contact trials](S15.md). Applications retain their own adapters, field meanings, consent and trust policies. |
| S16 | [#15](https://github.com/ZenithResearch/castalia-filesystem/pull/15) | [Large nonprivate stores](S16.md), bounded streaming, process interruption, reopening and enumeration of 100,000 lightweight records. The million-reference trial was exploratory. |
| E5 | [#16](https://github.com/ZenithResearch/castalia-filesystem/pull/16) | [Negotiated Files v2](E5.md), [wire contract](E5-WIRE.md), [persistent stores](E5-STORES.md) and independent codec exchange. This supersedes the experimental S16 encrypted trial. |
| RQ2 | [#17](https://github.com/ZenithResearch/castalia-filesystem/pull/17) | Fixed the outcome reported after a committed replacement encountered cleanup failure and rechecked v1 authority before a Wallet prompt. Added onboarding and cross-checked earlier profiles. |

## Supported boundaries

- Small working views allow 64 KiB per record, 4 MiB per content item and 8 MiB staged per write. A reference or index entry grants no target access.
- Large stores persist **plaintext** for explicitly nonprivate data. Limits are 256 KiB per record, 512 MiB per item and 576 MiB staged per write. Never use them as a fallback for private saves.
- Files v1 retains the small item limit, 16 MiB framed plaintext and 64 MiB aggregate declared lengths including repeats.
- Files v2 requires explicit agreement on both sides. One authorized immutable revision allows a 1 MiB manifest and 127 MiB of distinct available content. The 50 MiB document plus 128 KiB signing allowance fits. Changing a working view requires a new authorized save to persist it.

## Reproducing the baseline

The final RQ2 candidate `86f8703` and merged `af48eb4` had identical tree `8990857e763d9a0b203cffabaa5420f2684aba83`. On macOS arm64 with Node 24.18.0 the merged run recorded 240 Node passes with the optional examples, 35 Rust passes, extraction, formatting, Clippy and WASM parity. Separate runs covered Wallet source interoperability, previous packet versions, interruption and capacity. Three reviewers rechecked the corrections. These are local engineering results.

Follow the [checkout prerequisites and fixture instructions](../README.md#verify). In a clean checkout run

```sh
npm run check:local -- "$(git rev-parse HEAD)"
```

Record skipped owner fixtures explicitly. Follow the [guide](STORAGE-GUIDE.md) for the separate Wallet source harness and the linked milestone documents for larger workloads. Keep new evidence tied to the exact revision, environment and profile. Performance measurements depend on the host and available disk.

## Ownership and remaining decisions

The historical development line [#3](https://github.com/ZenithResearch/castalia-filesystem/pull/3) → [#4](https://github.com/ZenithResearch/castalia-filesystem/pull/4) → [#5](https://github.com/ZenithResearch/castalia-filesystem/pull/5) → [#6](https://github.com/ZenithResearch/castalia-filesystem/pull/6) → [#7](https://github.com/ZenithResearch/castalia-filesystem/pull/7) → [#9](https://github.com/ZenithResearch/castalia-filesystem/pull/9) remains separate. Preserve registration and shipping sources during consumer review. Local verification supersedes the old CI proposal. At qualification Wallet consumed registration from `446ff13` and Web used `5d67f6e` for WASM. Each consumer controls its own pin.

The historical receiver carried ciphertext in an isolated simulation. Its receipt alone does not confirm peer support or the trusted hash of an entire framed v2 packet. Live admission, installed approvals, real service behavior, deployment and physical power-loss testing remain outside the qualified claims.

Follow the issues below for owner decisions. Open a new shared engineering milestone only for a reproducible defect or demonstrated cross-application requirement with an owner and acceptance checks.

- [#18 — Files v2 · Decide receiver admission and trusted receipt exchange](https://github.com/ZenithResearch/castalia-filesystem/issues/18)
- [#19 — Registration · Preserve the Wallet dependency while reviewing package ownership](https://github.com/ZenithResearch/castalia-filesystem/issues/19)
- [#20 — Reconcile historical browser, shipping and CI branches](https://github.com/ZenithResearch/castalia-filesystem/issues/20)
- [#21 — Web · Evaluate the WASM source pin and legacy manual backup actions](https://github.com/ZenithResearch/castalia-filesystem/issues/21)
- [#22 — Document adoption · Validate signed content and separate metadata grants](https://github.com/ZenithResearch/castalia-filesystem/issues/22)
- [#23 — Artwork adoption · Confirm bundle semantics and media limits](https://github.com/ZenithResearch/castalia-filesystem/issues/23)
- [#24 — Contact adoption · Agree on identity, provenance and acceptance rules](https://github.com/ZenithResearch/castalia-filesystem/issues/24)
- [#25 — Qualify installed hosts and record application adoption evidence](https://github.com/ZenithResearch/castalia-filesystem/issues/25)
- [#26 — Capacity follow-up · Assess private content beyond one Files v2 revision](https://github.com/ZenithResearch/castalia-filesystem/issues/26)
- [#27 — Deferred roadmap · Record prerequisites for unbound storage, synchronization and recovery](https://github.com/ZenithResearch/castalia-filesystem/issues/27)
