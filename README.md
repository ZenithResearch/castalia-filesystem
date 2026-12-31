# Castalia Filesystem

Portable immutable filesystem snapshots and a browser Worker WASM bridge for Castalian applications. This repository maintains the reviewed Castalia filesystem code independently of Dregg. It has no Dregg dependency and provides no organisation registry, membership authority, synchronization or remote storage service.

**[Start with the Storage v1 developer guide](docs/STORAGE-GUIDE.md)** for a runnable example, profile limits, current contracts and maintenance policy.

See the [Storage v1 qualification record](docs/STORAGE-QUALIFICATION.md) for the merged milestones, verification evidence, service limits and open follow-up issues.

## Current scope

The portable core supplies strict canonical v1 manifests, bounded reads, snapshot construction and copy-on-write revisions. The optional native adapter and CLI remain available for focused testing; kernel FUSE mounts are not qualified. Browser storage adapters and authoritative namespace integration are subsequent work.

Existing manifest bytes, content IDs, namespace fields and fixtures are preserved. Snapshot namespace is an opaque identity, not authorization. See [the wire contract](docs/SNAPSHOT-V1.md), [provenance](docs/SOURCE-PROVENANCE.md) and [candidate builds](docs/CANDIDATE-BUILDS.md).

[Portable storage](docs/PORTABLE-DATA.md) defines the application-independent Node reference binding. Run `node --test tests/portable.test.mjs` on the pinned Node version.

[Encrypted Files snapshots](docs/ENCRYPTED-FILES.md) add a local, service-bound persistence profile. Run `node --test tests/encrypted.test.mjs`. Existing Rust storage behavior is unchanged.

[Storage v1](docs/STORAGE-V1.md) specifies the shared storage behavior. The [conformance index](docs/STORAGE-V1-CONFORMANCE.md) distinguishes native reader checks, host integration evidence and the separate pending clean-restore scenario.

## Verify

Use Node 24.18.0 and the Rust toolchain in `rust-toolchain.toml`.

```sh
node scripts/verify-extraction.mjs
node --test tests/*.test.mjs
cargo test --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo fmt --all -- --check
```

WASM builds additionally require wasm-pack 0.14.0 and wasm-bindgen-cli 0.2.127. Fetch reviewed dependencies with Cargo `--locked` before the offline build. Candidate packages are generated from a clean committed checkout:

```sh
node scripts/build-package.mjs --out-dir /absolute/new/output-directory
node scripts/verify-package.mjs /absolute/new/output-directory MANIFEST_SHA256 SOURCE_COMMIT
```

Builds and CI do not publish packages, merge branches or deploy applications. A passing library candidate does not qualify its consumers for production.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE) and the retained historical attribution in [source provenance](docs/SOURCE-PROVENANCE.md). See the [third-party notices](docs/THIRD-PARTY-NOTICES.md) and [distribution review](docs/AGPL-DISTRIBUTION.md); package verification does not establish clearance.

## Local source checks

From a clean clone on macOS or Linux run `npm run check:local`. To check a reviewed revision use `npm run check:local -- <full-commit-sha>`. The runner verifies the commit and clean tree again after running Node tests, source extraction checks, Rust tests, Clippy, formatting, wasm32 compilation and parity against an actual release-mode Node WASM package. It returns a nonzero exit status on failure. It does not post a hosted status, install software or publish artifacts.

Use Node 24.18.0 and rustup. Prepare a new machine once while online with the following commands. Skip tools that are already installed at the pinned version.

```sh
rustup toolchain install nightly-2026-06-21 --profile minimal --component rustfmt --component clippy --target wasm32-unknown-unknown
cargo install wasm-pack --version 0.14.0 --locked
cargo install wasm-bindgen-cli --version 0.2.127 --locked
cargo fetch --locked
cargo fetch --manifest-path castalia-filesystem-wasm/Cargo.toml --locked
```

The check uses cached Rust dependencies and disposable build directories. Set TMPDIR to an absolute location with adequate space. Optional owner fixtures still require CASTALIA_GALLERY_FIXTURES and CASTALIA_HYPHA_EXAMPLES. With neither input the Gallery, Hypha and combined S15 checks report three skips. See [fixture paths](docs/PORTABLE-SELECTION-EXAMPLES.md). Use `npm test` for quick iteration on an edited tree.

## Optional interoperability

See [S14 declarations and scoped indexes](docs/S14.md) and [local conformance](docs/S14-ACCEPTANCE.md). See also [client trials](docs/S15.md), [large nonprivate stores](docs/S16.md) and [negotiated encrypted Files v2](docs/E5.md). The index profile is opt-in and keeps the eight workspace operations unchanged.
