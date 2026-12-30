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
  const supported = {
    ...editor,
    dependencies: [ref(2), ref(3)],
    children: [2, 3, 4, 5].map((n) => ({
      ...ref(n),
      dependencies: n === 5 ? [] : [ref(n + 1)],
    })),
  };
  assert(catalog(graph, [doc])(schema, supported).edit);
  for (const altered of [
    [make(1)],
    [make(1, 3, 2), ...graph.slice(1)],
    [graph[0], make(2), ...graph.slice(2)],
  ]) {
    const answer = catalog(altered, [doc])(schema, supported);
    assert.equal(answer.status, "conflict");
    assert(!answer.edit);
  }
  assert.equal(catalog(graph, [doc])(schema, editor).status, "conflict");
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

import * as A from "./s14/a.mjs";
import * as B from "./s14/b.mjs";

for (const backend of [memory, sqlite]) {
  test(
    backend.name +
      " S14.2 both clients refuse lossy limit edits before replacement",
    async (t) => {
      const store = host(backend, yes);
      t.after(store.close);
      const h = store.createWorkspace("notes");
      const max = 61440 - A.create("x", { data: "" }).length;
      const payload = A.create("x", { data: "x".repeat(max) });
      await h.write(
        { schema, id: "n", payload, contents: [], links: [] },
        create,
      );
      const old = h.read("n");
      for (const client of [A, B]) {
        assert.equal(client.rename(old, "y").payload.length, 61440);
        assert.throws(() => client.rename(old, "xx"), /restricted/);
        assert.deepEqual(h.read("n"), old);
        assert.equal(client.inspect(h.read("n")).title, "x");
      }
    },
  );
  test(
    backend.name + " S14.4 terminal fences on separate host handles",
    async (t) => {
      for (const revoke of ["index", "target", "none"]) {
        let a = 0,
          b = 0,
          resolved = false,
          lastRead = false,
          armed = false;
        const indexes = host(
          backend,
          (_, op) => {
            if (armed && op === "read") {
              lastRead = true;
              if (resolved && revoke === "target") b++;
            }
            return true;
          },
          () => a,
        );
        const targets = host(
          backend,
          (_, op) => {
            if (op === "resolve") resolved = true;
            return true;
          },
          () => b,
        );
        t.after(indexes.close);
        t.after(targets.close);
        const h = indexes.createWorkspace("views"),
          x = targets.createWorkspace("notes");
        const note = await x.write(
          { id: "n", payload: doc, links: [], contents: [] },
          create,
        );
        const saved = await h.write(
          projection("i", { ...fixture.index, entries: [pin("notes", note)] }),
          create,
        );
        const v = discover(
          h,
          { root: pin("views", saved), scope: "subset", audience: "team" },
          {
            authorized: () => {
              if (lastRead && revoke === "index") a++;
              return true;
            },
            generation: zero,
            now: zero,
            target: () => x,
          },
        );
        const token = v.page().rows[0].token;
        armed = true;
        if (revoke === "index") assert.throws(() => v.page(), denied);
        else if (revoke === "target")
          assert.throws(() => v.resolve(token), denied);
        else assert.deepEqual(v.resolve(token), x.read("n", note.revision));
      }
    },
  );
}

for (const factory of [memory, sqlite])
  test(
    factory.name +
      " S14.4 recipient projections conceal withheld targets and errors",
    async (t) => {
      const generation = () => 0;
      const root = host(factory, () => true),
        h = root.createWorkspace("meta");
      const body = { audience: "red", scope: "local", expires: 22 };
      const s = host(
        factory,
        (_, op, key) =>
          !(key === "denied" && op === "resolve") &&
          !(key === "withheld" && op === "read"),
      );
      const d = s.createWorkspace("files");
      const obj = {
        links: [],
        contents: [],
        payload: new TextEncoder().encode("BODY_MARKER"),
      };
      const entries = [];
      for (const id of ["denied", "withheld", "present", "absent"]) {
        const revision =
          id === "absent"
            ? "a".repeat(64)
            : (await d.write({ ...obj, id }, { expected: null })).revision;
        entries.push({ workspace: "files", id, revision });
      }
      const all = { ...body, entries };
      const red = { ...body, entries: entries.slice(2) };
      const blue = { ...all, audience: "blue" };
      const v = [];
      for (const item of [red, blue]) {
        const { id, revision } = await h.write(
          projection(item.audience, item),
          { expected: null },
        );
        const slot = {
          root: { workspace: "meta", id, revision },
          audience: item.audience,
          scope: "local",
        };
        const policy = {
          generation,
          authorized: (r) =>
            r.audience === id && r.revision === revision && r.scope === "local",
          now: () => 0,
          target: () => d,
        };
        v.push(discover(h, slot, policy));
        assert.throws(
          () => discover(h, { ...slot, audience: "wrong" }, policy),
          { code: "unavailable" },
        );
      }
      const [redV, blueV] = v;
      const r = redV.page(),
        b = blueV.page();
      assert.equal(r.rows.length, 2);
      assert.equal(b.rows.length, 4);
      assert.equal(redV.resolve(r.rows[0].token).id, "present");
      assert(!JSON.stringify(r).includes("withheld"));
      for (const tok of [
        r.rows[0].token,
        b.rows[0].token,
        b.rows[1].token,
        b.rows[3].token,
        {},
      ]) {
        assert.throws(
          () => blueV.resolve(tok),
          (e) =>
            e.code === "unavailable" &&
            e.cause === undefined &&
            !/withheld|denied|absent|BODY_MARKER/.test(e.stack),
        );
      }

      t.after(root.close);
      t.after(s.close);
    },
  );

test("S14.4 stale targets never request latest, even under deny or invalidation", async (t) => {
  const root = host(memory, yes);
  t.after(root.close);
  const h = root.createWorkspace("views");
  const ref = fixture.index.entries[0];
  const saved = await h.write(projection("v", fixture.index), create);
  const selection = {
    root: pin("views", saved),
    scope: "subset",
    audience: "team",
  };
  const calls = [];
  const traced = {
    workspace: ref.workspace,
    read(key, revision) {
      calls.push(revision);
      throw Object.assign(Error(), { code: "stale" });
    },
    resolve(entry) {
      calls.push(entry.revision);
      throw Object.assign(Error(), { code: "stale" });
    },
  };
  const view = discover(h, selection, {
    generation: zero,
    now: zero,
    authorized: yes,
    target: () => traced,
  });
  // A foreign wrapper cannot satisfy the final native host fence.
  assert.throws(() => view.resolve(view.page().rows[0].token), denied);
  assert.deepEqual(calls, [ref.revision, ref.revision]);
  for (const block of [
    "read",
    "resolve",
    "none",
    "revoke",
    "callback",
    "cached",
  ]) {
    let cached;
    let generation = 0,
      armed = false;
    const targets = host(
      sqlite,
      (_, op) => {
        if (cached && (op === "read" || op === "resolve")) throw cached;
        if (block === "callback" && ["read", "resolve"].includes(op))
          throw Object.assign(Error("stale policy"), { code: "stale" });
        if (op === "resolve") armed = true;
        return op !== block;
      },
      () => generation,
    );
    t.after(targets.close);
    const target = targets.createWorkspace(ref.workspace);
    await target.write(
      { id: ref.id, payload: doc, links: [], contents: [] },
      create,
    );
    if (block === "cached") {
      try {
        target.read(ref.id, ref.revision);
      } catch (e) {
        cached = e;
      }
      assert.equal(cached.code, "stale");
    }
    const v = discover(h, selection, {
      generation: zero,
      now: zero,
      authorized: () => {
        if (block === "revoke" && armed) generation++;
        return true;
      },
      target: () => target,
    });
    assert.throws(
      () => v.resolve(v.page().rows[0].token),
      block === "none" ? { code: "stale" } : denied,
    );
  }
});
