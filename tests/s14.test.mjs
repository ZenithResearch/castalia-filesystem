import test from "node:test";
import assert from "node:assert/strict";
import { memory } from "../portable/memory.mjs";
import { sqlite } from "../portable/sqlite.mjs";
import { host } from "../portable/storage.mjs";
import { digest } from "../portable/model.mjs";
import {
  declare,
  catalog,
  parseBody,
  encodeBody,
} from "../interoperability/schema.mjs";
import { projection, discover } from "../interoperability/index.mjs";
import fixture from "./fixtures/s14.json" with { type: "json" };
import { offline } from "./s14/exchange.mjs";
const yes = () => true,
  zero = () => 0,
  create = { expected: null };
const bytes = (x) => new TextEncoder().encode(x);
const [doc, second] = fixture.definitions.map(bytes);
const { schema } = fixture;
const spec = { schema, sha256: digest(doc), dependencies: [] };
const editor = {
  ...spec,
  validate: true,
  interpret: true,
  display: true,
  edit: true,
  replace: true,
};
const pin = (workspace, { id, revision }) => ({ workspace, id, revision });
const denied = { code: "unavailable" };

test("S14.1/2 exact declarations, alias independence, missing, conflicting and restricted support", () => {
  const d = declare("d", {
    ...spec,
    title: "Alias",
    publisher: "unverified",
    document: pin("notes", { id: "doc", revision: digest("x") }),
    extensions: { thirdParty: [null, 3] },
  });
  const assess = catalog([d, declare("alias", spec)], [doc]);
  assert.deepEqual(assess(schema, editor), {
    store: true,
    preserve: true,
    identify: true,
    validate: true,
    interpret: true,
    display: true,
    edit: true,
    replace: true,
    status: "ready",
  });
  for (const unsupported of [
    undefined,
    { ...schema, version: "1.0" },
    { ...schema, id: "Example.note" },
  ]) {
    const result = assess(unsupported, editor);
    assert.equal(result.status, "unsupported");
    assert(result.preserve && !result.edit);
  }
  for (const key of ["validate", "interpret", "edit", "replace"]) {
    const restricted = assess(schema, { ...editor, [key]: false });
    assert(!restricted.edit && !restricted.replace);
  }
  assert.equal(catalog([d], [second])(schema, editor).status, "missing");
  assert.equal(catalog([], [])(schema, editor).status, "missing");
  const other = declare("e", { ...spec, sha256: digest(second) });
  for (const rows of [[other], [other, d], [d, other]])
    assert.equal(
      catalog(rows, [doc, second])(schema, editor).status,
      "conflict",
    );
  assert.throws(() =>
    declare("x", { ...spec, document: { workspace: "notes", id: "doc" } }),
  );
  assert.throws(() => catalog([d], Array(33).fill(doc)));
  assert.throws(() => catalog(Array(33).fill(d), []));
  assert.throws(() => catalog([d], [new Uint8Array(32769)]));
  assert.doesNotThrow(() => catalog([d], [new Uint8Array(32768)]));
});

test("S14.1 dependency depth, shared nodes, cycles, repeated dependencies and budgets", () => {
  const ref = (n) => ({
    schema: { ...schema, version: String(n) },
    sha256: digest(doc),
  });
  const make = (n, ...deps) =>
    declare("d" + n, { ...ref(n), dependencies: deps.map(ref) });
  const graph = [make(1, 2, 3), make(2, 3), make(3, 4), make(4, 5), make(5)];
  assert(catalog(graph, [doc])(schema, editor).edit);
  assert.equal(
    catalog(graph.slice(0, 4), [doc])(schema, editor).status,
    "missing",
  );
  assert.throws(() => catalog([...graph.slice(0, 4), make(5, 1)], [doc]));
  assert.throws(
    () => catalog([...graph.slice(0, 4), make(5, 6), make(6)], [doc]),
    { code: "limit" },
  );
  assert.throws(() => make(1, 2, 2));
  assert.throws(() => make(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));
  for (const invalid of [
    '{"a":1,"a":2}',
    "1.0",
    '{"x": 1}',
    "1e99",
    "{}\n",
    "\ufeff{}",
    "[".repeat(13) + "0" + "]".repeat(13),
  ])
    assert.throws(() => parseBody(bytes(invalid)));
  assert.throws(() => encodeBody(Array(4096).fill(null)));
  assert.throws(() => encodeBody("x".repeat(61439)));
  assert.equal(encodeBody("x".repeat(61438)).length, 61440);
});

for (const backend of [memory, sqlite]) {
  test(
    backend.name +
      " S14.3/4 scoped pages, independent grants, stale pins, closure, no hidden counts",
    async (t) => {
      let epoch = 0,
        time = 1000,
        approved = true,
        deny = "",
        during = "";
      const root = host(
        backend,
        (_, op) => op !== deny,
        () => epoch,
      );
      t.after(() => root.close());
      const h = root.createWorkspace("views"),
        x = root.createWorkspace("notes");
      const first = await x.write(
        { id: "n", links: [], contents: [], payload: bytes("private") },
        create,
      );
      const ref = pin("notes", first);
      const hidden = await x.write(
        { id: "hidden", links: [], contents: [], payload: doc },
        create,
      );
      const body = {
        ...fixture.index,
        entries: [ref, ref, { ...ref, id: "absent" }],
      };
      const saved = await h.write(projection("view", body), create);
      const selection = {
        root: pin("views", saved),
        scope: body.scope,
        audience: body.audience,
      };
      const policy = {
        generation: () => epoch,
        now: () => time,
        authorized: (r) => {
          if (during === "auth") epoch++;
          return approved && r.revision === saved.revision;
        },
        target: () => {
          if (during === "resolve") approved = false;
          return x;
        },
      };
      const open = () => discover(h, selection, policy);
      const view = open();
      const p = view.page({ size: 1 });
      assert.equal(JSON.stringify(p).includes(hidden.id), false);
      assert.deepEqual(Object.keys(p), ["rows", "next"]);
      const token = p.rows[0].token;
      assert.deepEqual(view.page({ size: 1 }), p);
      const q = view.page({ size: 1, cursor: p.next });
      assert.deepEqual(q.rows[0].entry, ref);
      assert.throws(() => view.page({ size: 2, cursor: p.next }), denied);
      assert.throws(() => open().page({ size: 1, cursor: p.next }), denied);
      assert.throws(() => open().resolve(token), denied);
      assert.throws(() => view.resolve({ ...ref, id: "hidden" }), denied);
      p.rows[0].entry.id = "hidden";
      assert.equal(view.resolve(token).id, "n");
      const last = view.page({ size: 1, cursor: q.next });
      assert.equal(last.next, undefined);
      assert.throws(() => view.resolve(last.rows[0].token), denied);
      for (const key of ["scope", "audience"])
        assert.throws(
          () => discover(h, { ...selection, [key]: "else" }, policy),
          denied,
        );
      for (const op of ["read", "resolve"]) {
        const scoped = host(backend, (_, action) => action !== op);
        const target = scoped.createWorkspace("notes");
        await target.write(
          { id: "n", links: [], contents: [], payload: doc },
          create,
        );
        const v = discover(h, selection, { ...policy, target: () => target });
        assert.throws(() => v.resolve(v.page().rows[0].token), denied);
        scoped.close();
      }
      const alt = discover(h, selection, { ...policy, target: () => h });
      assert.throws(() => alt.resolve(alt.page().rows[0].token), denied);
      during = "resolve";
      assert.throws(() => view.resolve(token), denied);
      during = "";
      approved = true;
      await x.write(
        { id: "n", links: [], contents: [], payload: doc },
        { expected: first.revision },
      );
      assert.throws(() => view.resolve(token), { code: "stale" });
      time = 2000;
      assert.throws(() => view.page({ size: 1, cursor: p.next }), denied);
      time = 1000;
      const closed = open();
      closed.close();
      assert.throws(() => closed.page(), denied);
      await h.write(projection("view", { ...body, entries: [] }), {
        expected: saved.revision,
      });
      assert.throws(() => view.page({ size: 1, cursor: p.next }), denied);
      assert.throws(() => view.resolve(token), denied);
      assert.throws(open, denied);
    },
  );
  test(
    backend.name +
      " S14.4 generation changes within callbacks retire views and tokens",
    async (t) => {
      for (const event of [
        "owner",
        "app",
        "recipient",
        "scope",
        "auth",
        "resolve",
      ]) {
        const root = host(backend, yes);
        t.after(() => root.close());
        const h = root.createWorkspace("views");
        const save = await h.write(projection("v", fixture.index), create);
        let epoch = 0,
          armed = false;
        const v = discover(
          h,
          { root: pin("views", save), scope: "subset", audience: "team" },
          {
            generation: () => epoch,
            now: zero,
            authorized: () => {
              if (armed && event === "auth") epoch++;
              return true;
            },
            target: () => {
              epoch++;
              return h;
            },
          },
        );
        const token = v.page().rows[0].token;
        armed = true;
        if (event === "resolve") assert.throws(() => v.resolve(token), denied);
        else if (event !== "auth") epoch++;
        assert.throws(() => v.page(), denied);
        assert.throws(() => v.resolve(token), denied);
      }
    },
  );
}
test("S14.3 projection bounds and pin syntax", () => {
  const ref = fixture.index.entries[0];
  for (const revision of [null, undefined, "", "abc", "A".repeat(64)]) {
    assert.throws(() =>
      projection("view", { ...fixture.index, entries: [{ ...ref, revision }] }),
    );
  }
  assert.doesNotThrow(() =>
    projection("v", { ...fixture.index, entries: Array(128).fill(ref) }),
  );
  assert.throws(() =>
    projection("v", { ...fixture.index, entries: Array(129).fill(ref) }),
  );
});

test("S14.6 offline A to B to A", () => offline(false));
test("S14.6 offline B to A to B", () => offline(true));
