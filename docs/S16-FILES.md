# S16.3 · Service-bound Files experiment

> Historical experiment only. Select negotiated Files v2 for large private snapshots. See the [developer guide](STORAGE-GUIDE.md).

[Decision](S16.md) · [Existing contract](ENCRYPTED-FILES.md) · [Executable trial](../tests/s16/encrypted.mjs)

**Status.** Test-only, synthetic data. The shipping contract bounds one plaintext shipment at 128 MiB and its ciphertext at 128 MiB plus 16 bytes. The approved portable Files v1 snapshot imposes its own smaller bounds. Raising its limits would break existing readers and leave whole-message allocations. Its 4 MiB item, 16 MiB framed plaintext and 64 MiB aggregate reference limits remain in force. Existing packets, APIs and Wallet purposes are unchanged.

## Trial boundary and identities

The experiment tests a one-row view, one present blob, one absent reference and an opaque external evidence link. Consumers provide a trusted object revision pin and expected present length, independently of the complete packet receipt and Files binding. The source and destination clients parse and edit cards using their separate S15 implementations. Each receiver decodes the authenticated row itself, checks the unchanged S10 revision algorithm against the pin and verifies the actual stream. Both clients share the packet codec, provider session, synthetic driver, serialization and Node runtime. No independent implementation of this experimental envelope, shipping-service acceptance, real permission UI, general multi-row reader or adoption is implied.

Each leg allocates a new immutable Files revision. Preserve the exact binding, web origin and independent approval for every wrap and unwrap. See the existing [session](../portable/files/seal.mjs) and Wallet a97965d docs/files-key-wrapping-v1.md. The harness selects a synthetic authorized service and owner. A separate whole-view application grant in the trial covers that one row and available blob. Operation guards recheck generation, signal and authority at each block. There is no authorization for unbound persistence, partial publication or fallback to a clear store.

## Bounded experiment

- Generate a fresh random 32-byte revision key, require the provider's matching envelope, and use Node AES-256-GCM with a fresh 12-byte nonce, canonical Files binding as AAD and a 16-byte tag. Encrypt a fixed 65536-byte description followed by 1 through 134152192 bytes in chunks of 65536 except the final chunk. The description contains a big-endian four-byte count, compact UTF-8 JSON with workspace and stamped row, base64 payload and zero padding. The metadata budget is 65532 encoded bytes. The whole plaintext fits one shipment. There is no per-part release or custom cipher.
- The canonical clear header identifies test.s16.single, the parsed envelope and base64url nonce in that order, at most 4096 bytes. Write header, encrypted description, encrypted chunks and tag. SHA-256 covers the complete sequence with a four-byte big-endian length before each part. Directory files store those lengths literally. SQLite stores the same parts in row order. Storage paths are hashes of canonical bindings. Sizes, binding, envelope, location and access patterns remain observable.
- Keep a write-once expected hash in a separate host-controlled receipt database. Prepare it before publication. Directory mode fsyncs ciphertext then links without replacement. SQLite uses an exclusive new file, one FULL synchronous transaction, memory temp store and 1 MiB cache target. A failed trial can leave a receipt for an absent packet, abandoned encrypted staging file or an empty slot database. Discard such revisions. Never republish a conflicting slot. The harness owns isolated private directories, assumes trusted paths and databases, and removes them on normal exit. No physical power-loss guarantee.
- Reopen and check the trusted packet digest, framing, canonical header and exact expected binding before requesting unwrap. Retain at most 2050 ciphertext hashes. A private pass checks every block against those hashes, verifies the final tag, decodes the canonical description, validates the pinned revision and verifies the complete plaintext digest. Only then expose the row and replay the identical authenticated ciphertext through a fresh decipher, rechecking each block before yield and checking completion again. Any error terminates the operation. Never treat an abandoned iterator as a consumed object. Mutable key buffers are wiped on exit. JS strings and runtime allocations cannot be reliably erased.

## Reproduction

Run on Node 24.18.0 from a clean checkout.

```sh
node --test tests/s16-encrypted.test.mjs tests/encrypted.test.mjs
node tests/s16/encrypted.mjs 52559872
node tests/s16/encrypted.mjs 134152192
bash tests/wallet-interop/run.sh /path/to/castalia-wallet
```

The standalone runs use a disposable consent-validating provider double. The isolated Wallet harness additionally uses pinned Wallet code, two fresh wraps and two unwraps per direction at 50 MiB plus 128 KiB. The directory-first case runs before SQLite-first in the same process. Repeat in fresh processes for independent measurements. Each JSON line reports input bytes, generated-source cost, encrypted save including packet reread, first verified row latency, combined reopen/edit/return time including that latency, final read and exact comparison, logical storage for the two closed packets, separate receipt file size, baseline RSS in bytes and process high-water RSS in KiB. High-water marks include earlier work in that process and GC effects. Storage counts exclude temporary journal peaks and filesystem allocation rounding. Timings include hashing and synthetic authorization. No machine-specific performance gate applies.

## Decision before adoption

The header and single-record profile are disposable. Extending the approved encrypted profile requires a reviewed, explicitly negotiated version with multi-object semantics, independent implementations, memory and crash qualification, host grant integration and an agreed compatibility path. A 512 MiB original exceeds a single approved shipment. A multi-revision alternative would require separate agreement on transaction completeness, consent granularity, ordering, refusal, retained orphan cleanup and independent receipts. No such relationship or new authority is assumed here.
