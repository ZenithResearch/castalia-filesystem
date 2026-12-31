import test from "node:test";
import assert from "node:assert/strict";
import { host } from "../portable/storage.mjs";
import { memory } from "../portable/memory.mjs";
import { digest } from "../portable/model.mjs";
import { discover, projection } from "../interoperability/index.mjs";

test("Start here: write, reopen, discover one approved pin and verify its bytes", async (t) => {
  // One trusted owner in a disposable process. Never share this host.
  let epoch = 0;
  const generation = () => epoch;
  const store = host(
    memory,
    (w) => w === "scratch" || w === "views",
    generation,
  );
  t.after(() => store.close());
  const bytes = Uint8Array.of(1, 2, 3);
  const ref = { sha256: digest(bytes), length: bytes.length };
  const first = store.createWorkspace("scratch");
  const saved = await first.write(
    {
      id: "sample",
      schema: { id: "example", version: "1" },
      payload: Uint8Array.of(7),
      links: [],
      contents: [ref],
    },
    { expected: null, streams: [[0, [bytes]]] },
  );
  first.close();
  const target = store.openWorkspace("scratch");
  const pin = {
    workspace: target.workspace,
    id: saved.id,
    revision: saved.revision,
  };
  const row = target.read(pin.id, pin.revision);
  assert.deepEqual(row.payload, Uint8Array.of(7));
  const stream = target.openContent(row.contents[0]);
  const parts = [];
  for (;;) {
    const { done, value } = await stream.next();
    if (done) {
      assert.deepEqual(value, { verified: true, length: ref.length });
      break;
    }
    parts.push(value); // Only buffer tiny samples.
  }
  assert.deepEqual(Buffer.concat(parts), Buffer.from(bytes));

  const views = store.createWorkspace("views");
  const audience = "reader",
    scope = "preview";
  const index = await views.write(
    projection("chosen", { audience, scope, expires: 2000, entries: [pin] }),
    { expected: null },
  );
  const root = {
    workspace: views.workspace,
    id: index.id,
    revision: index.revision,
  };
  // Fixed test clock and explicit approval. A host supplies live policy and time.
  const view = discover(
    views,
    { root, audience, scope },
    {
      generation,
      now: () => 1000,
      authorized: (q) =>
        q.workspace === root.workspace &&
        q.id === root.id &&
        q.revision === root.revision &&
        q.audience === audience &&
        q.scope === scope,
      target: (w) => (w === target.workspace ? target : undefined),
    },
  );
  const [{ token }] = view.page({ size: 1 }).rows;
  assert.equal(view.resolve(token).revision, pin.revision);
  epoch++;
  assert.throws(() => view.resolve(token), { code: "unavailable" });
  view.close();
});
