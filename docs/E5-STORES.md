# E5.5 · Publishing immutable encrypted packets

The [host adapter](../portable/files/v2-store.mjs) stores exactly one [v2 packet](E5-WIRE.md) per immutable Files binding. It handles encrypted data and approved clear framing only. Keep the raw store, receipt service and binding under trusted host control. Application callers receive only the separately authorized view. Neither the slot nor a receipt grants permission.

## Host requirements

Use Node 24.18.0 on a local POSIX filesystem that supports hard links, exclusive creation, flushing files and directories, and SQLite locking. Pass a dedicated pre-existing 0700 directory and either `"directory"` or `"sqlite"` to `packetStore(root, kind)`. Give all writers for a given binding the same independently trusted, durable write-once [receipt ledger](../portable/files/stores.mjs) outside the movable packet root. Pin the expected revision and digest independently of the packet.

The host controls all paths, including ancestors, and prevents path replacement, edits, injected databases, aliases to external files and unexpected ACL grants throughout use. The adapter checks ownership, private mode, entry type and permitted names. These checks do not create a sandbox. Treat a database file as host storage only. Exchange authenticated packets through the stream contract. Never open another party's database directly.

For either layout, the file name is the lowercase SHA-256 hex of the canonical binding. A directory file holds the exact length-prefixed packet. A SQLite file contains a STRICT table `parts(n INTEGER PRIMARY KEY,b BLOB NOT NULL)` with dense positive keys starting at 1. Each row holds an unprefixed part. The reader reconstructs four-byte lengths when computing the receipt. Readers reject database sidecars. Only use the physical layout associated with the chosen root.

## Commit protocol

1. The host calls `await store.write(slot, emit, prepare)`. A unique 0600 stage in the same root accepts one synchronous `push(bytes)` at a time. The trusted encoder or transfer driver supplies header, ciphertext and tag in order. It checks its own authority, cancellation and integrity, then returns the complete packet digest from `emit(push)`. The store validates sizes even if the producer supplied its own array length property.
2. A directory stage is flushed and closed. A database stage commits one transaction with FULL synchronization and DELETE journaling, then closes. Neither stage is published. The store reopens the actual stage, checks framing and recomputes the complete digest. A mismatched or incomplete stage cannot reach `prepare`.
3. The synchronous `prepare()` must recheck authority, pin the expected hash in the external ledger and recheck authority immediately before returning undefined. On failure it must throw. The host must supply a non-reentrant callback that leaves storage paths untouched. An immutable receipt can outlive a failed write.
4. An atomic hard link creates the final name without replacement. Existing slots, including racing publications, succeed only on an exact matching packet digest. The store flushes the directory and removes its temporary name. Success returns the digest. A competing different digest fails. The ledger also prevents distinct approved digests from winning in separate roots.
5. Read with `store.parts(slot)`, a synchronous iterable of unprefixed parts. Each pass has its own file descriptor or read-only connection, closed at completion or iterator return. Consume fully or close early with `return()` in a finally block. Receiving the final chunk does not establish successful completion. The host must check the trusted digest, binding, Wallet approval, tag and logical contents, and enforce application scope before releasing data.

## Interruption and resources

| Observed state | Action |
|---|---|
| Stage only | Disregard it. Choose a fresh revision for a new encryption. |
| Receipt only | No publication can be asserted. Retry the exact original packet if independently retained and authorized. Otherwise leave the receipt and use a fresh immutable revision. |
| Packet and matching receipt | Reopen and validate before accepting. The caller may have missed the acknowledgement. |
| Missing receipt, conflicting packet or damaged entry | Fail closed. Never infer a missing trusted receipt from the packet, overwrite the slot or treat an unverified entry as current. |

A terminated writer can leave a `.e5-<uuid>` encrypted stage, its SQLite rollback journal or a second hard link to an already committed packet. Run `store.cleanup()` **offline after all operations against that root have stopped**. This removes only recognized temporary names. It preserves final slots and receipts. Keep unrelated roots separate. Cleanup is neither secure erasure nor deletion of historical revisions.

Budget one additional stage per concurrent write even on a duplicate retry. The final link shares the staged inode. The wire bound is 134,230,040 bytes including maximum header, prefixes and tag. A SQLite packet also needs page overhead. This implementation refuses packet files over 160 MiB, uses a 1 MiB SQLite cache target, memory temporary tables, disabled mmap and parts of at most 65,536 bytes. Budget separately for rollback journals, directory entries, receipts, retained packets and concurrent readers. Hosts bound outstanding operations, enforce stream cancellation and run blocking I/O on a dedicated worker. No free-space reservation or fixed process-memory guarantee follows from these limits.

Names, slot equality, times, packet lengths, access patterns, clear header including envelope and nonce, and the receipt identifier are observable to the storage host. No file, journal or stage requires private workspace metadata or plaintext. Keep native errors and paths out of application diagnostics. The adapter returns one generic error. Protect host memory, process logs and crash dumps separately.

Run `node --test tests/e5-store.test.mjs`. Synthetic physical fixtures test actual process exit during staging, after receipt, between link and cleanup, and after publication on both layouts. They also test exact retries, overlapping submissions, private paths, tampered stages, truncation, short writes, simulated ENOSPC and SQLite quota exhaustion. They exercise framing and commits separately from the authenticated interop suite. The tests make no physical power-loss or real volume exhaustion claim.
