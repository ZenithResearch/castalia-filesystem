#!/usr/bin/env bash
# Optional POSIX test only. Source comes from the exact Git object, never the checkout.
set -euo pipefail
umask 077
here="$(cd "$(dirname "$0")" && pwd)"
wallet="$(cd "${1:?Provide the path to a Wallet Git repository}" && pwd)"
pin=a97965dd9840fad57eaf6aef5615a8d508ab8697
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1
git -C "$wallet" cat-file -e "$pin^{commit}"
test "$(tsc --version)" = "Version 5.9.3"
work="$(mktemp -d "${TMPDIR:-/tmp}/filesystem-interop.XXXXXXXX")"
cd "$work"
printf 'Disposable test directory: %s\n' "$PWD"
git -C "$wallet" archive "$pin" Cargo.toml Cargo.lock crates vendor/secs-grant-contract packages/provider-types \
  apps/chrome-extension/src/{provider,files-key-contract,files-key-handler}.ts | tar -xf -
tsc --noCheck --target ES2022 --module ESNext --outDir packages/provider-types/dist packages/provider-types/src/*.ts
mkdir -p node_modules/@castalia-wallet
ln -s "$PWD/packages/provider-types" node_modules/@castalia-wallet/provider-types
tsc --noCheck --target ES2022 --module ESNext --outDir chrome \
  apps/chrome-extension/src/{provider,files-key-contract,files-key-handler}.ts
printf '{"type":"module"}\n' > chrome/package.json
cargo +stable build --offline --locked --target-dir target --lib -p castalia-wallet-core
rustc +stable --edition=2024 -L dependency=target/debug/deps \
  --extern castalia_wallet_core=target/debug/libcastalia_wallet_core.rlib \
  "$here/custody.rs" -o custody
node "$here/peer-audit.mjs"
