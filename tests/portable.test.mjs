import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { memory } from "../portable/memory.mjs";
import { sqlite } from "../portable/sqlite.mjs";
import {
  assembly,
  host,
  transfer,
  snapshotView,
} from "../portable/storage.mjs";
import { digest, limits, revision } from "../portable/model.mjs";
import fixture from "./fixtures/portable-v1.json" with { type: "json" };

const yes = () => true;
const w = fixture.workspace;
const bytes = (str) => new TextEncoder().encode(str);
const abc = bytes(fixture.contentUtf8);
const { payloadUtf8, ...metadata } = fixture.unknown;
const unknown = { ...metadata, payload: bytes(payloadUtf8) };
const ref = unknown.contents[0];
const item = (id, payload = "") => ({
  id,
  payload: bytes(payload),
  links: [],
  contents: [],
});
const create = { expected: null };
const supply = (source, opts) => ({
  ...create,
  streams: [[0, source]],
  ...opts,
});
const doc = (key) => ({ ...item(key), contents: [ref] });
const code = (code) => ({ code });
const collect = async (stream) => new Uint8Array(await buffer(stream));

test("C02 revision vector is stable across metadata key order", () => {
  assert.deepEqual(revision(w, unknown, fixture.stamp.nonce), fixture.stamp);
  const reordered = {
    ...unknown,
    schema: { version: "7", id: "example.unfamiliar" },
  };
  assert.deepEqual(revision(w, reordered, fixture.stamp.nonce), fixture.stamp);
  assert.notEqual(
    revision(w, { ...unknown, links: [] }, fixture.stamp.nonce).revision,
    fixture.stamp.revision,
  );
});

for (const backend of [memory, sqlite]) {
  const run = (name, body) =>
    test(backend.name + " " + name, async (t) => {
      const root = host(backend, yes);
      t.after(() => root.close());
      await body(root.createWorkspace(w), root, t);
    });

  const other = backend === memory ? sqlite : memory;

  run(
    "C03/C05 transferred workspaces never rebind omitted IDs",
    async (_, root, t) => {
      const scoped = host(
        backend,
        (_, op, key) => op !== "list" || key !== "hidden",
      );
      t.after(() => scoped.close());
      const h = scoped.createWorkspace(w);
      const links = ["deleted", "hidden"].map((id) => ({ workspace: w, id }));
      for (const { id } of links) await h.write(item(id), create);
      await h.write({ ...item("holder"), links }, create);
      h.delete("deleted", h.read("deleted").revision);
      let source = h;
      let previousPrefix;
      for (const adapter of [other, backend]) {
        const dest = await transfer(source, adapter, yes);
        t.after(() => dest.close());
        source.close();
        source = dest.openWorkspace(w);
        for (const link of source.read("holder").links) {
          await assert.rejects(
            source.write(item(link.id, "unrelated"), create),
            code("conflict"),
          );
          assert.throws(() => source.resolve(link), code("unavailable"));
        }
        assert.match(source.creationPrefix, /^[a-f0-9-]{36}:$/);
        if (previousPrefix) {
          assert.notEqual(previousPrefix, source.creationPrefix);
          await assert.rejects(
            source.write(item(previousPrefix + "another"), create),
            code("conflict"),
          );
        }
        previousPrefix = source.creationPrefix;
        const fresh = source.creationPrefix + "new";
        await source.write(item(fresh), create);
        assert.equal(dest.openWorkspace(w).read(fresh).id, fresh);
      }
    },
  );

  run(
    "C07 a throwing policy cannot skip rows on cursor retry",
    async (_, root, t) => {
      let fail = true;
      const scoped = host(backend, (_, op, key) => {
        if (fail && op === "list" && key === "b") {
          fail = false;
          throw Error("interrupted policy");
        }
        return true;
      });
      t.after(() => scoped.close());
      const h = scoped.createWorkspace(w);
      for (const key of ["a", "b", "c"]) await h.write(item(key), create);
      const args = { size: 1, cursor: h.list({ size: 1 }).next };
      assert.throws(() => h.list(args), /interrupted policy/);
      assert.throws(() => h.list(args), code("stale"));
      assert.deepEqual(
        h.list().rows.map((r) => r.id),
        ["a", "b", "c"],
      );
    },
  );

  run(
    "C07 duplicate IDs fail within and across pages, including conflicting revisions",
    async (h) => {
      for (const key of ["a", "b", "c"]) await h.write(item(key), create);
      const first = h.list({ size: 1 });
      const pages = assembly(first.view);
      const second = h.list({ size: 1, cursor: first.next });
      const third = h.list({ size: 1, cursor: second.next });
      assert.throws(
        () => pages.accept({ ...first, rows: [...first.rows, ...first.rows] }),
        code("conflict"),
      );
      pages.accept(first);
      assert.deepEqual(pages.accept(first), []);
      pages.accept(second);
      for (const row of [
        first.rows[0],
        { ...third.rows[0], id: first.rows[0].id },
      ])
        assert.throws(
          () => pages.accept({ ...third, rows: [row] }),
          code("conflict"),
        );
      pages.accept(third);
      pages.accept(h.list({ size: 1, cursor: third.next }));
      pages.finish();
    },
  );

  run(
    "C07/C09 reject a same-count index repeating an earlier ID",
    async (h) => {
      // Source order can differ from the receiving store's order.
      for (const key of ["z", "a", "m"]) await h.write(item(key), create);
      const raw = other();
      const factory = () => ({
        ...raw,
        *entries() {
          const [first, second] = raw.entries();
          yield first;
          yield second;
          yield first;
        },
      });
      await assert.rejects(transfer(h, factory, yes), code("integrity"));
      const good = await transfer(h, other, yes);
      assert.deepEqual(
        good
          .openWorkspace(w)
          .list()
          .rows.map((row) => row.id)
          .sort(),
        ["a", "m", "z"],
      );
      good.close();
    },
  );

  run(
    "C09 a later write cannot silently damage an earlier record or blob",
    async (h) => {
      await h.write(doc("a"), supply([abc]));
      await h.write(item("b"), create);
      for (const fault of ["drop", "extra", "alter", "content"]) {
        const raw = other();
        let closed = false,
          damaged = false;
        const factory = () => ({
          ...raw,
          put(row, staged) {
            raw.put(row, staged);
            if (row.id !== "b") return;
            damaged = true;
            if (fault === "drop") raw.remove("a");
            if (fault === "extra") raw.put({ ...row, id: "extra" }, []);
            if (fault === "alter")
              raw.put({ ...raw.get("a"), payload: bytes("changed") }, []);
          },
          bytes(hash) {
            return damaged && fault === "content"
              ? bytes("bad")
              : raw.bytes(hash);
          },
          close() {
            closed = true;
            raw.close();
          },
        });
        await assert.rejects(transfer(h, factory, yes));
        assert.equal(closed, true);
        assert.deepEqual(await collect(h.openContent(ref)), abc);
      }
    },
  );

  run(
    "C08/C09 aggregate over staging limit transfers incrementally and reuses content",
    async (h, root, t) => {
      const contents = [];
      let expected = null;
      for (let i = 1; i <= 3; i++) {
        const data = new Uint8Array(3 * 1024 * 1024).fill(i);
        contents.push({ length: data.length, sha256: digest(data) });
        function* chunks() {
          for (let j = 0; j < data.length; j += limits.chunk)
            yield data.subarray(j, j + limits.chunk);
        }
        ({ revision: expected } = await h.write(
          { ...item("a"), contents },
          { expected, streams: [[i - 1, chunks()]] },
        ));
      }
      await h.write({ ...item("b"), contents }, create);
      assert.equal(limits.staging, 8 * 1024 * 1024);
      let writes = 0;
      const dest = await transfer(
        h,
        () => {
          const raw = other();
          return {
            ...raw,
            putContent(hash, data) {
              writes++;
              raw.putContent(hash, data);
            },
          };
        },
        yes,
      );
      t.after(() => dest.close());
      root.close();
      const copy = dest.openWorkspace(w);
      assert.equal(copy.read("a").revision, expected);
      assert.deepEqual(copy.read("b").contents, contents);
      for (const r of contents)
        assert.equal(digest(await collect(copy.openContent(r))), r.sha256);
      assert.equal(writes, 3);
    },
  );

  run("C01 direct open, missing and collision", async (h, root) => {
    await h.write(item("x"), create);
    h.close();
    assert.throws(() => h.read("x"), code("unavailable"));
    assert.equal(root.openWorkspace(w).read("x").id, "x");
    assert.throws(() => root.openWorkspace("missing"), code("unavailable"));
    assert.throws(() => root.createWorkspace(w), code("conflict"));
  });

  run("C02 opaque and malformed records", async (h) => {
    await h.write(unknown, supply([abc]));
    const saved = h.read("3");
    assert.deepEqual(saved.payload, bytes(payloadUtf8));
    assert.deepEqual(saved.schema, unknown.schema);
    saved.payload.fill(0);
    assert.deepEqual(h.read("3").payload, bytes(payloadUtf8));
    for (const bad of fixture.invalidLinks)
      await assert.rejects(
        h.write({ ...item("bad"), links: [bad] }, create),
        code("invalid"),
      );
    await assert.rejects(
      h.write({ ...item("bad"), schema: { id: "x" } }, create),
      code("invalid"),
    );
    await assert.rejects(
      h.write({ ...item("bad"), revision: saved.revision }, create),
      code("invalid"),
    );
    assert.throws(() => h.read("bad"), code("unavailable"));
  });

  run("C03 IDs, edges, cycles and pins", async (h, root) => {
    const other = root.createWorkspace("sample:two");
    await other.write(item("3", "other"), create);
    const first = await h.write(unknown, create);
    const pinned = { workspace: w, id: "3", revision: first.revision };
    await h.write({ ...item("4", payloadUtf8), links: [pinned] }, create);
    const links = h.read("3").links;
    assert.deepEqual(links, unknown.links);
    assert.equal(h.resolve(links[0]).id, "4");
    assert.deepEqual(h.resolve(pinned), pinned);
    assert.throws(() => h.resolve(links[2]), code("unavailable"));
    assert.equal(other.resolve(links[2]).workspace, "sample:two");
    assert.throws(() => h.resolve(links[3]), code("unavailable"));
    assert.throws(() => h.openContent(ref), code("unavailable"));
    await h.write(item("3"), { expected: first.revision });
    assert.throws(() => h.resolve(pinned), code("stale"));
  });

  run("C04 scope and revocation", async (_, root, t) => {
    let valid = true;
    const scoped = host(
      backend,
      (workspace, op, key) =>
        valid && workspace === w && key !== "private" && op !== "delete",
    );
    t.after(() => scoped.close());
    const h = scoped.createWorkspace(w);
    assert.throws(() => scoped.openWorkspace("other"), code("unavailable"));
    await assert.rejects(h.write(item("private"), create), code("unavailable"));
    await h.write(doc("a"), supply([abc]));
    const copy = h.read("a");
    assert.throws(() => h.delete("a", copy.revision), code("unavailable"));
    const pending = h.openContent(ref);
    const write = h.write(item("b"), create);
    valid = false;
    await assert.rejects(write, code("unavailable"));
    await assert.rejects(pending.next(), code("unavailable"));
    assert.throws(() => h.list(), code("unavailable"));
    assert.equal(copy.id, "a");
    const foreign = root.openWorkspace(w);
    assert.throws(() => foreign.openContent(ref), code("unavailable"));
  });

  run("C05 single winner, tombstones and shared bytes", async (h) => {
    const { revision: expected } = await h.write(doc("x"), supply([abc]));
    await h.write(doc("y"), create);
    const attempts = [
      h.write(item("x", "a"), { expected }),
      h.write(item("x", "b"), { expected }),
    ];
    h.delete("x", expected);
    for (const result of await Promise.allSettled(attempts))
      assert.equal(result.status, "rejected");
    await assert.rejects(h.write(item("x"), create), code("conflict"));
    assert.deepEqual(
      await collect(h.openContent(h.read("y").contents[0])),
      abc,
    );
    const rev = h.read("y").revision;
    const edits = await Promise.allSettled(
      ["a", "b"].map((v) => h.write(item("y", v), { expected: rev })),
    );
    assert.equal(edits.filter((e) => e.status === "fulfilled").length, 1);
    assert.throws(() => h.delete("y", rev), code("stale"));
  });

  run("C06 verify before release, abort and retry", async (h) => {
    for (const chunks of [[bytes("abd")], [bytes("ab")], [abc, bytes("!")]]) {
      await assert.rejects(
        h.write(doc("x"), supply(chunks)),
        code("integrity"),
      );
      assert.throws(() => h.openContent(ref), code("unavailable"));
    }
    const stop = new AbortController();
    async function* cancel() {
      yield abc;
      stop.abort();
    }
    await assert.rejects(
      h.write(doc("x"), supply(cancel(), { signal: stop.signal })),
      code("interrupted"),
    );
    assert.throws(() => h.read("x"), code("unavailable"));
    await h.write(doc("x"), supply([abc]));
    const it = h.openContent(ref);
    assert.deepEqual((await it.next()).value, abc);
    assert.deepEqual(await it.next(), {
      done: true,
      value: { verified: true, length: 3 },
    });
    const empty = { length: 0, sha256: digest(bytes("")) };
    await h.write({ ...item("z"), contents: [empty] }, supply([]));
    assert.equal((await h.openContent(empty).next()).value.verified, true);
    assert.throws(
      () => h.openContent({ ...ref, length: 2 }),
      code("integrity"),
    );
    const early = h.openContent(ref);
    await early.next();
    assert.equal((await early.return()).value, undefined);
  });

  run("C07 cursor retry, change and isolation", async (h, root) => {
    for (const key of ["a", "b", "c"]) await h.write(item(key), create);
    const first = h.list({ size: 1 });
    const args = { size: 1, cursor: first.next };
    const second = h.list(args);
    assert.deepEqual(h.list(args), second);
    assert.throws(() => root.openWorkspace(w).list(args), code("stale"));
    assert.throws(
      () => root.createWorkspace("other").list(args),
      code("stale"),
    );
    assert.throws(() => h.list({ size: 2, cursor: first.next }), code("stale"));
    assert.throws(() => h.list({ cursor: {} }), code("stale"));
    await h.write(item("d"), create);
    assert.throws(() => h.list(args), code("stale"));
  });

  run(
    "C07 assembly rejects missing, reordered, conflicting or mixed pages",
    async (h) => {
      for (const key of ["a", "b", "c"]) await h.write(item(key), create);
      const p = h.list({ size: 1 });
      const q = h.list({ size: 1, cursor: p.next });
      const r = h.list({ size: 1, cursor: q.next });
      const pages = assembly(p.view);
      assert.throws(() => pages.accept(q), code("stale"));
      assert.equal(pages.accept(p).length, 1);
      assert.throws(() => pages.accept(r), code("stale"));
      assert.equal(pages.accept(q).length, 1);
      assert.deepEqual(pages.accept(h.list({ size: 1, cursor: p.next })), []);
      assert.throws(() => pages.accept({ ...q, rows: [] }), code("conflict"));
      assert.throws(
        () => pages.accept({ ...r, view: r.view + 1 }),
        code("stale"),
      );
      assert.throws(() => pages.finish(), code("interrupted"));
      pages.accept(r);
      pages.accept(h.list({ size: 1, cursor: r.next }));
      pages.finish();
    },
  );

  run(
    "C04 changing host scope retires cursors and uncommitted transfers",
    async (_, root, t) => {
      let generation = 0;
      const scoped = host(backend, yes, () => generation);
      t.after(() => scoped.close());
      const h = scoped.createWorkspace(w);
      await h.write(doc("a"), supply([abc]));
      const cursor = h.list({ size: 1 }).next;
      const pending = transfer(h, memory, yes);
      generation++;
      await assert.rejects(pending, code("unavailable"));
      assert.throws(() => h.list({ size: 1, cursor }), code("unavailable"));
      assert.throws(
        () => scoped.openWorkspace(w).list({ size: 1, cursor }),
        code("stale"),
      );
    },
  );

  run(
    "C06 backend corruption fails before the first byte",
    async (_, root, t) => {
      const raw = backend();
      const corrupted = host(
        () => ({ ...raw, bytes: () => bytes("bad") }),
        yes,
      );
      t.after(() => corrupted.close());
      const h = corrupted.createWorkspace(w);
      await h.write(doc("a"), supply([abc]));
      assert.throws(() => h.openContent(ref), code("integrity"));
      await assert.rejects(transfer(h, memory, yes), code("integrity"));
    },
  );

  run("C09 changing a source during copy discards destination", async (h) => {
    await h.write(doc("a"), supply([abc]));
    const pending = transfer(h, memory, yes);
    h.delete("a", h.read("a").revision);
    await assert.rejects(pending, code("stale"));
  });

  run("C08 exact bounds and safe refusal", async (h) => {
    assert.equal(h.limits.capacity, null);
    assert.throws(() => h.list({ size: limits.page + 1 }), code("limit"));
    for (let i = 0; i <= limits.page; i++)
      await h.write(item(String(i)), create);
    const p = h.list();
    assert.equal(p.rows.length, limits.page);
    assert.equal(h.list({ cursor: p.next }).rows.length, 1);
    const { payload, ...meta } = item("max");
    const length = limits.record - Buffer.byteLength(JSON.stringify(meta));
    await assert.rejects(
      h.write({ ...meta, payload: new Uint8Array(length + 1) }, create),
      code("limit"),
    );
    await h.write({ ...meta, payload: new Uint8Array(length) }, create);
    const large = [0, 1].map((i) => new Uint8Array(limits.content).fill(i));
    const refs = large.map((v) => ({ length: v.length, sha256: digest(v) }));
    function* chunks(v) {
      for (let i = 0; i < v.length; i += limits.chunk)
        yield v.subarray(i, i + limits.chunk);
    }
    const streams = () => large.map((v, i) => [i, chunks(v)]);
    const both = { ...item("large"), contents: refs };
    await assert.rejects(
      h.write(
        { ...both, contents: [...refs, ref] },
        { ...create, streams: [...streams(), [2, [abc]]] },
      ),
      code("limit"),
    );
    await assert.rejects(
      h.write(
        { ...both, contents: [{ ...refs[0], length: limits.content + 1 }] },
        create,
      ),
      code("limit"),
    );
    await assert.rejects(h.write(both, supply([large[0]])), code("limit"));
    await h.write(both, { ...create, streams: streams() });
    assert.equal(digest(await collect(h.openContent(refs[1]))), refs[1].sha256);
  });

  run(
    "C09 multi-page private selection with missing content and links",
    async (_, root, t) => {
      const scoped = host(
        backend,
        (ws, op, key) => op !== "list" || key !== "hidden",
      );
      t.after(() => scoped.close());
      const src = scoped.createWorkspace(w);
      await src.write(item("hidden"), create);
      await src.write(unknown, create);
      for (let n = 0; n < limits.page; n++)
        await src.write(item("x" + n), create);
      const next = await transfer(
        src,
        backend === memory ? sqlite : memory,
        yes,
      );
      t.after(() => next.close());
      scoped.close();
      const h = next.openWorkspace(w);
      const p = h.list();
      assert.equal(p.rows.length, limits.page);
      assert.equal(h.list({ cursor: p.next }).rows.length, 1);
      assert.throws(() => h.read("hidden"), code("unavailable"));
      assert.deepEqual(h.read("3").links, unknown.links);
      assert.throws(() => h.openContent(ref), code("unavailable"));
    },
  );

  run(
    "C06 revocation midway through verified output and failed replace",
    async (_, root, t) => {
      let allowed = true;
      const scoped = host(backend, (ws, op) => op !== "openContent" || allowed);
      t.after(() => scoped.close());
      const h = scoped.createWorkspace(w);
      const data = new Uint8Array(limits.chunk + 1);
      const big = { sha256: digest(data), length: data.length };
      const old = await h.write(
        { ...item("a"), contents: [big] },
        supply([data.slice(0, limits.chunk), data.slice(-1)]),
      );
      const stream = h.openContent(big);
      assert.equal((await stream.next()).value.length, limits.chunk);
      allowed = false;
      await assert.rejects(stream.next(), code("unavailable"));
      await assert.rejects(
        h.write(doc("a"), supply([bytes("bad")], { expected: old.revision })),
        code("integrity"),
      );
      assert.equal(h.read("a").revision, old.revision);
    },
  );

  run("C09 offline round trip and revision continuity", async (a, root, t) => {
    await a.write(unknown, supply([abc]));
    const original = a.read("3");
    const pin = { workspace: w, id: "3", revision: original.revision };
    await a.write({ ...item("4"), links: [pin] }, create);
    const before = a.read("4");
    const middle = await transfer(a, backend === memory ? sqlite : memory, yes);
    t.after(() => middle.close());
    root.close();
    const b = middle.openWorkspace(w);
    assert.deepEqual(b.read("3"), original);
    assert.deepEqual(b.read("4"), before);
    assert.deepEqual(await collect(b.openContent(ref)), abc);
    await b.write(
      { ...item("4", "changed"), links: [pin] },
      { expected: before.revision },
    );
    const edited = b.read("4");
    assert.notEqual(edited.revision, before.revision);
    const end = await transfer(b, backend, yes);
    t.after(() => end.close());
    middle.close();
    const fresh = end.openWorkspace(w);
    assert.deepEqual(fresh.read("4"), edited);
    assert.deepEqual(fresh.read("3"), original);
    assert.deepEqual(fresh.resolve(pin), pin);
    assert.deepEqual(await collect(fresh.openContent(ref)), abc);
    await assert.rejects(
      fresh.write(item("4"), { expected: before.revision }),
      code("stale"),
    );
  });
}

test("C10 only local modules and Node built-ins", () => {
  const dir = new URL("../portable/", import.meta.url);
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".mjs")) continue;
    const source = readFileSync(new URL(name, dir), "utf8");
    for (const [, path] of source.matchAll(/from ['"]([^'"]+)['"]/g))
      assert.match(path, /^(node:|\.\/[a-z]+\.mjs$)/);
    assert.doesNotMatch(source, /hypha|gallery|fable|astra|fetch\(/i);
  }
});

for (const backend of [memory, sqlite]) {
  const other = backend === memory ? sqlite : memory;
  test(
    backend.name + " RQ1/F1 hidden or computed slots cannot damage a record",
    async (t) => {
      const root = host(backend, yes);
      t.after(() => root.close());
      const h = root.createWorkspace(w);
      await h.write(unknown, supply([abc]));
      const old = h.read(unknown.id);
      let calls = 0;
      for (const field of ["links", "contents"])
        for (const accessor of [false, true]) {
          for (const creating of [true, false]) {
            const row = structuredClone(unknown);
            if (creating) row.id = "new";
            const entry = row[field][0];
            Object.defineProperty(
              row[field],
              0,
              accessor
                ? {
                    get() {
                      calls++;
                      return entry;
                    },
                    enumerable: true,
                  }
                : { value: entry, enumerable: false },
            );
            await assert.rejects(
              h.write(row, { expected: creating ? null : old.revision }),
              code("invalid"),
            );
            assert.throws(() => h.read("new"), code("unavailable"));
            assert.deepEqual(h.read(old.id), old);
          }
        }
      assert.equal(calls, 0);
      const large = new Uint8Array(65537);
      Object.defineProperty(large, "byteLength", { value: 0 });
      Object.defineProperty(large, "length", { value: 0 });
      await assert.rejects(
        h.write({ ...unknown, payload: large }, { expected: old.revision }),
        code("limit"),
      );
      const copy = await transfer(h, other, yes);
      t.after(() => copy.close());
      const back = copy.openWorkspace(w);
      assert.deepEqual(back.read(old.id), old);
      assert.deepEqual(await collect(back.openContent(ref)), abc);
      h.delete(old.id, old.revision);
      assert.throws(() => h.read(old.id), code("unavailable"));
    },
  );

  test(
    backend.name + " RQ1/F2 revoke inside the last policy callback",
    async (t) => {
      let epoch = 0,
        trigger;
      const root = host(
        backend,
        (_, op, key) => trigger?.(op, key) ?? true,
        () => epoch,
      );
      t.after(() => root.close());
      const h = root.createWorkspace(w);
      await h.write(doc("a"), supply([abc]));
      const old = h.read("a");
      for (const [op, skip, attempt] of [
        ["read", 0, (x) => x.read("a")],
        ["list", 0, (x) => x.list()],
        ["resolve", 0, (x) => x.resolve({ id: "a", workspace: w })],
        ["delete", 0, (x) => x.delete("a", old.revision)],
        [
          "write",
          1,
          (x) => x.write(item("a", "changed"), { expected: old.revision }),
        ],
        ["putContent", 2, (x) => x.write(doc("new"), supply([abc]))],
        ["openContent", 1, (x) => x.openContent(ref).next()],
        ["read", 0, (x) => transfer(x, other, yes)],
      ]) {
        const fresh = root.openWorkspace(w);
        let count = 0;
        trigger = (action, key) => {
          if (action === op && key !== undefined && count++ === skip) {
            epoch++;
            return action !== "list";
          }
          return true;
        };
        await assert.rejects(
          async () => attempt(fresh),
          code("unavailable"),
          op,
        );
        trigger = undefined;
        const check = root.openWorkspace(w);
        assert.deepEqual(check.read("a"), old);
        assert.equal(check.list().rows.length, 1);
      }
      const closing = root.openWorkspace(w);
      trigger = () => {
        closing.close();
        return true;
      };
      assert.throws(() => closing.read("a"), code("unavailable"));
      trigger = () => {
        root.close();
        return true;
      };
      assert.throws(() => root.openWorkspace(w), code("unavailable"));
    },
  );

  test(
    backend.name + " RQ1/F3 index pins are mandatory in both directions",
    async (t) => {
      for (const bad of [undefined, "garbage", "0".repeat(64)]) {
        const raw = backend();
        const corrupt = (row) =>
          bad === undefined ? { id: row.id } : { ...row, revision: bad };
        const faulty = (store) => ({
          ...store,
          *entries() {
            for (const row of store.entries()) yield corrupt(row);
          },
        });
        const root = host(() => faulty(raw), yes);
        t.after(() => root.close());
        const h = root.createWorkspace(w);
        await h.write(item("a"), create);
        const valid = h.read("a").revision;
        assert.equal(h.read("a", valid).revision, valid);
        assert.throws(() => h.list());
        assert.throws(
          () =>
            snapshotView(
              h,
              () => assert.fail("visited"),
              () => {},
            ),
          code(bad?.length === 64 ? "stale" : "invalid"),
        );
        await assert.rejects(transfer(h, other, yes));
        const clean = host(other, yes);
        t.after(() => clean.close());
        const from = clean.createWorkspace(w);
        await from.write(item("a"), create);
        const page = from.list();
        const pages = assembly(page.view);
        if (bad?.length !== 64)
          assert.throws(
            () => pages.accept({ ...page, rows: page.rows.map(corrupt) }),
            code("invalid"),
          );
        pages.accept(page);
        assert.throws(() =>
          pages.accept({ ...page, rows: page.rows.map(corrupt) }),
        );
        let closed = false;
        await assert.rejects(
          transfer(
            from,
            () => {
              const store = backend();
              return {
                ...faulty(store),
                close() {
                  closed = true;
                  store.close();
                },
              };
            },
            yes,
          ),
        );
        assert(closed);
        const retry = await transfer(from, backend, yes);
        assert.deepEqual(retry.openWorkspace(w).list().rows, page.rows);
        retry.close();
      }
    },
  );
}

test("RQ1/F3 assembly never invokes computed row slots", () => {
  let invoked = false;
  const rows = [];
  Object.defineProperty(rows, 0, {
    enumerable: true,
    get() {
      invoked = true;
      return { id: "a", revision: "a".repeat(64) };
    },
  });
  assert.throws(
    () => assembly("v").accept({ view: "v", number: 0, rows }),
    code("invalid"),
  );
  assert(!invoked);
});

for (const backend of [memory, sqlite]) {
  test(
    backend.name + " RQ1/F1/F3 exact octets and concealed index faults",
    async (t) => {
      const raw = backend();
      const root = host(
        () => ({
          ...raw,
          *entries() {
            for (const row of raw.entries())
              yield row.id === "hidden" ? { id: row.id } : row;
          },
        }),
        (_, op, key) => op !== "list" || key !== "hidden",
      );
      t.after(() => root.close());
      const h = root.createWorkspace(w);
      await h.write(item("hidden"), create);
      const old = await h.write(item("visible"), create);
      const chunk = Uint8Array.of(1);
      Object.defineProperty(chunk, "length", { value: 3 });
      const padded = { sha256: digest(Uint8Array.of(1, 0, 0)), length: 3 };
      await assert.rejects(
        h.write(
          { ...item(old.id), contents: [padded] },
          supply([chunk], { expected: old.revision }),
        ),
        code("integrity"),
      );
      assert.equal(h.read(old.id).revision, old.revision);
      assert.deepEqual(h.list().rows, [{ id: old.id, revision: old.revision }]);
      assert.throws(
        () =>
          snapshotView(
            h,
            () => {},
            () => {},
          ),
        code("unavailable"),
      );
      const dest = await transfer(h, backend === memory ? sqlite : memory, yes);
      t.after(() => dest.close());
      assert.deepEqual(dest.openWorkspace(w).list().rows, h.list().rows);
    },
  );
}
