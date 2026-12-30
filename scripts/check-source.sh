#!/usr/bin/env bash
# Run on macOS or Linux from a clean checkout. Never install tools or publish.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# -le 1 ]] || fail "Usage: npm run check:local -- [full commit SHA]"
head=$(git rev-parse --verify HEAD)
expected=${1-$head}
[[ "$expected" =~ ^[0-9a-f]{40}$ ]] || fail "Expected a full commit SHA"
check_source() {
  local actual changes
  actual=$(git rev-parse --verify HEAD)
  [[ "$actual" == "$expected" ]] || fail "Checkout differs from expected commit"
  changes=$(git status --porcelain --untracked-files=all)
  [[ -z "$changes" ]] || fail "Clean checkout required"
}
check_source
export RUSTUP_TOOLCHAIN=nightly-2026-06-21
export CARGO_NET_OFFLINE=true
[[ $(node --version) == v24.18.0 ]] || fail "Node 24.18.0 required"
[[ $(rustc --version) == "rustc 1.98.0-nightly (8b6558a02 2026-06-20)" ]] || fail "Pinned Rust nightly required"
[[ $(wasm-pack --version) == "wasm-pack 0.14.0" ]] || fail "wasm-pack 0.14.0 required"
[[ $(wasm-bindgen --version) == "wasm-bindgen 0.2.127" ]] || fail "wasm-bindgen-cli 0.2.127 required"
work=$(mktemp -d "${TMPDIR:-/tmp}/filesystem-source.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
export CARGO_TARGET_DIR="$work/target"
export CARGO_INCREMENTAL=0
printf 'Checking %s on %s/%s\n' "$head" "$(uname -s)" "$(uname -m)"
node --test tests/*.test.mjs
node scripts/verify-extraction.mjs
cargo test --workspace --all-targets --locked --offline
cargo clippy --workspace --all-targets --locked --offline -- -D warnings
cargo fmt --all -- --check
cargo fmt --manifest-path castalia-filesystem-wasm/Cargo.toml -- --check
cargo check -p castalia-filesystem-core --target wasm32-unknown-unknown --locked --offline
wasm-pack build castalia-filesystem-wasm --target nodejs --release --mode no-install --no-opt --out-dir "$work/node-pkg" -- --locked --offline
node castalia-filesystem-wasm/tests/parity.mjs "$work/node-pkg"
check_source
printf 'PASS local source checks %s\n' "$head"
