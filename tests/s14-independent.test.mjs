import test from "node:test";
import assert from "node:assert/strict";
import { create, inspect, rename } from "./s14/b.mjs";
import fixture from "./fixtures/s14.json" with { type: "json" };

const bytes = (text) => new TextEncoder().encode(text);
const metadata = {
  id: "n",
  schema: fixture.schema,
  links: Array(2).fill({ workspace: "notes", id: "n" }),
  contents: [{ length: 2, sha256: "f".repeat(64), type: "text/plain" }],
};
const row = {
  ...metadata,
  payload: bytes(fixture.payload),
  nonce: crypto.randomUUID(),
  revision: "a".repeat(64),
};

test("fixture and detached unstamped write", () => {
  assert.deepEqual(
    create("before", JSON.parse(fixture.payload).extra),
    row.payload,
  );
  assert.deepEqual(inspect(row), { title: "before", editable: true });
  const result = rename(row, "after");
  assert.deepEqual(result, { ...metadata, payload: bytes(fixture.edited) });
  result.links[0].id = "new";
  assert.equal(row.links[0].id, "n");
  assert.deepEqual(row.payload, bytes(fixture.payload));
});

test("order, critical presence and exact version", () => {
  const body = '{"extra":{"__proto__":null,"x":[true,1]},"title":"one"}';
  assert.deepEqual(
    rename({ ...row, payload: bytes(body) }, "two").payload,
    bytes(body.replace("one", "two")),
  );
  for (const item of [
    { ...row, payload: create("before", { critical: false }) },
    { ...row, schema: { ...fixture.schema, version: "2" } },
  ]) {
    assert.deepEqual(inspect(item), { title: "before", editable: false });
    assert.throws(() => rename(item, "new"), /^Error: restricted$/);
  }
  assert.equal(
    inspect({ ...row, schema: { ...fixture.schema, version: "3" } }),
    null,
  );
});

test("reject malformed bytes, lossy input and excessive size", () => {
  for (const text of [
    "\uFEFF" + fixture.payload,
    fixture.payload + " ",
    '{"title":"a","title":"b","extra":{}}',
    fixture.payload.replace("2,2", "2,9007199254740992"),
    fixture.payload.replace("2,2", "2,2.0"),
  ]) {
    const invalid = { ...row, payload: bytes(text) };
    assert.equal(inspect(invalid), null);
    assert.throws(() => rename(invalid, "new"), /^Error: restricted$/);
  }
  for (const extra of [
    { x: undefined },
    { x: Array(1) },
    { x: "x".repeat(61440) },
    { x: Array(4093).fill(null) },
  ]) {
    assert.throws(() => create("a", extra), /restricted/);
  }
  assert.throws(() => rename(row, "😀".repeat(41)), /restricted/);
});
