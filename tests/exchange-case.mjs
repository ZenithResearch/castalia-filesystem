// Synthetic expectations shared by the two test drivers only.
import assert from "node:assert/strict";
import { buffer } from "node:stream/consumers";
import { createHash } from "node:crypto";

export async function companions(handle, original, shared) {
  const hash = (x) => createHash("sha256").update(x).digest("hex");
  const pin = {
    workspace: handle.workspace,
    id: original.id,
    revision: original.revision,
  };
  const missing = { sha256: hash("absent"), length: 6 };
  const empty = { sha256: hash(""), length: 0 };
  const blank = {
    id: "z-blank",
    links: [pin, { workspace: "elsewhere", id: original.id }, pin],
    contents: [shared, empty, shared, missing],
    payload: new Uint8Array(),
    schema: { id: original.schema.id, version: "next" },
  };
  const old = await handle.write({ ...blank, links: [] }, { expected: null });
  await handle.write(blank, { expected: old.revision, streams: [[1, []]] });
  const meta = {
    id: "z-max",
    schema: { id: "other.unknown", version: "unpublished" },
    links: [],
    contents: [shared],
  };
  const full = {
    ...meta,
    payload: new Uint8Array(
      65536 - Buffer.byteLength(JSON.stringify(meta)),
    ).fill(0xfe),
  };
  await handle.write(full, { expected: null });
  await handle.write(
    {
      id: "z-opaque",
      links: [],
      contents: [],
      payload: Uint8Array.of(0, 255, 128, 65),
    },
    { expected: null },
  );
  const unchanged = [blank.id, full.id, "z-opaque"].map((id) =>
    handle.read(id),
  );
  return async (back) => {
    assert.equal(back.list().rows.length, 4);
    for (const row of unchanged)
      assert.deepEqual(back.read(row.id, row.revision), row);
    assert.throws(() => back.read(blank.id, old.revision), { code: "stale" });
    assert.throws(() => back.resolve(pin), { code: "stale" });
    assert.throws(() => back.resolve(blank.links[1]), { code: "unavailable" });
    assert.throws(() => back.openContent(missing), { code: "unavailable" });
    assert.deepEqual(await buffer(back.openContent(empty)), Buffer.alloc(0));
  };
}
