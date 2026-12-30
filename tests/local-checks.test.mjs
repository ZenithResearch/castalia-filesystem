import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-source.sh", import.meta.url));
const source = readFileSync(script, "utf8");

test("local verification rejects an ambiguous or mismatched revision before building", () => {
  for (const [value, reason] of [
    ["HEAD", /full commit SHA/],
    ["0".repeat(40), /differs from expected commit/],
  ]) {
    const run = spawnSync("bash", [script, value], { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, reason);
    assert.equal(run.stdout, "");
  }
});

test("local verification checks the checkout before and after native and WASM gates", () => {
  const steps = source.split("\n");
  const guards = steps.flatMap((s, i) => s === "check_source" ? [i] : []);
  assert.equal(guards.length, 2);
  for (const command of ["node --test", "node scripts/verify-extraction", "cargo test", "cargo clippy", "cargo fmt", "cargo check", "wasm-pack build", "node castalia-filesystem-wasm/tests/parity.mjs"]) {
    const index = steps.findIndex((line) => line.startsWith(command));
    assert.ok(guards[0] < index && index < guards[1], command);
  }
  assert.match(source, /git status --porcelain --untracked-files=all/);
  assert.match(source, /set -euo pipefail/);
});

test("local WASM parity uses pinned, preinstalled tools and locked offline dependencies", () => {
  assert.match(source, /wasm-pack 0\.14\.0/);
  assert.match(source, /wasm-bindgen 0\.2\.127/);
  assert.match(source, /wasm-pack build .*--target nodejs .*--mode no-install .*--locked --offline/);
  assert.doesNotMatch(source, /cargo install|curl |git push|npm publish/);
});
