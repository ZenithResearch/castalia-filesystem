# Storage v1 conformance index

> This historical product evidence index retains its original pins. The local workspace and encryption suites now cover additional profiles. The clean-restore scenario remains separate. See the [developer guide](STORAGE-GUIDE.md).

See [portable data](PORTABLE-DATA.md) for the local S10–S13 reference binding and [independent storage tests](../tests/portable.test.mjs) for C01–C10. The [earlier selection examples](PORTABLE-SELECTION-EXAMPLES.md) are optional. Neither suite qualifies persisted restoration or live grants.

[Shared storage](STORAGE-V1.md) governs placement, consent, verification evidence and preservation. [Workspace portability](STORAGE-V1-WORKSPACES.md) records the reader-first proposal and its pending end-to-end case. Use disposable data only. Retain exact original bytes for canonical filesystem objects and signed proof artifacts. Compare the supported decrypted contents after randomized encrypted re-export.

| Evidence | Canonical check or owner | Acceptance and limits |
|---|---|---|
| Filesystem v1 byte compatibility | [Golden directory](../castalia-filesystem-core/fixtures/empty-directory-v1.json), [snapshot tests](../castalia-filesystem-core/tests/snapshots.rs), [Wasm parity](../castalia-filesystem-wasm/tests/parity.mjs), [source validation](VALIDATION.md) | Existing canonical bytes, IDs, bounded parsing and native/Wasm behavior. Preserve the exact wire representation. A changed manifest order or whitespace is a different byte sequence. |
| Native independent snapshot restore | [Storage portability tests](../castalia-filesystem-core/tests/storage_portability.rs) | Build distinct synthetic roots in one disposable object store. Copy each bounded reachable graph independently, drop the source, restore from each retained copy to a separate empty store. Compare exact root, all copied objects and original file bytes. Refuse sibling roots and paths. Missing payload and unsupported version fail before the destination receives the root. Real Core readers and writer APIs with in-memory object adapters. |
| Scoped disclosure | [Synthetic scenarios](../tests/storage-v1-disclosure.test.mjs) | Confirm exact selected Matrix, Nostr and claims fields. Exercise no grant on refusal, idempotent release, retained prior disclosure, wrong app/context/owner, changed binding, missing record and stale review after a label edit. An ephemeral model exercises proposed storage behavior. It provides no Wallet, authentication, signing, persistence or application-isolation evidence. |
| Recovery and personal Castaway domain | Wallet `ef3b347` owns [portable vault](https://github.com/ZenithResearch/castalia-wallet/blob/ef3b347cd669467104e62fcb90be99585fa63939/docs/castaway-portable-vault.md), [custody vector](https://github.com/ZenithResearch/castalia-wallet/blob/ef3b347cd669467104e62fcb90be99585fa63939/docs/contracts/castalia-wallet-custody-v1.vector.json) and [root descriptor fixtures](https://github.com/ZenithResearch/castalia-wallet/tree/ef3b347cd669467104e62fcb90be99585fa63939/contracts/wallet-identities/v1). Web builds Core `3949d38`. | Use those readers and fixtures rather than substitute Filesystem samples. Historical same-pin Swift/Web vault tests establish supported semantic exchange on their recorded targets. Transfer `5cb22d7` refuses Web’s Wallet-bound envelope at selection. |
| Web manual path | Web local preservation commit `cce7401` on `674982c`, qualified Filesystem `5d67f6e`. Web's existing adapter, Vitest and Playwright suites are the consumer evidence. | 42 focused unit and contract checks and 20 browser tests passed on the preserved diff. Cases include real browser downloads, independent Files checks, clean-profile restore, and two distinct archives through the actual Wasm/ZIP reader. Picker doubles cover sequencing. Platform grants and installed uninstall/reinstall require separate tests. |
| Original membership evidence | Verification Core `495b66d`, `tests/admission_history.rs` and separate trusted fixture inputs. Use the same independent profile for both checks. | Verify the original compact or paged history outside workspace storage. Verify original receipt and member/account binding on a matching synthetic fixture. Separate historical admission from present key control, current service state and app authentication. |
| Independent application workspaces | [Pending case](STORAGE-V1-WORKSPACES.md#pending-clean-restore-acceptance) | Restore A1 and A2 separately after discarding A’s disposable state. Retain B, root Wallet identity and original standalone proof, enforce permission and schema boundaries, and confirm preservation under cross-client re-export. Current strict Castaway and Files readers cannot represent the complete scenario. No installed claim. |

Run the local checks from this repository with the pinned Rust toolchain and the supported Node major:

```sh
node scripts/verify-extraction.mjs
node --test tests/storage-v1-disclosure.test.mjs
cargo test --locked -p castalia-filesystem-core --test storage_portability
```

The runtime crates, manifests, lockfiles and generated bytes are unchanged by these tests. The Filesystem owner maintains shared storage conformance. Wallet and Verification Core maintain their domain vectors. Web and native hosts maintain adapter integration suites.
