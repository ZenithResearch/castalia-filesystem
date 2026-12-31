import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buffer } from "node:stream/consumers";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  truncateSync,
  openSync,
  closeSync,
  writeSync,
} from "node:fs";
import { largeStore } from "../portable/large.mjs";
import { digest } from "../portable/model.mjs";
import { host, transfer } from "../portable/storage.mjs";
import { memory } from "../portable/memory.mjs";
import { collections } from "./s16/collections.mjs";

const yes = () => true,
  create = { expected: null },
  block = Buffer.alloc(65536, 42);
const ref = {
  length: block.length * 2,
  sha256: digest(Buffer.concat([block, block])),
};
const row = { id: "a", payload: Uint8Array.of(1), contents: [ref], links: [] };
const supply = { ...create, streams: [[0, [block, block]]] };
const code = (code) => ({ code });
function scratch(t, kind) {
  const path = mkdtempSync(join(tmpdir(), "s16-"));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  const factory = largeStore(path, kind, { nonPrivate: true });
  const make = (allow = yes, generation) => {
    const root = host(factory, allow, generation);
    t.after(() => root.close());
    return root;
  };
  return { path, make, factory };
}
for (const kind of ["directory", "sqlite"]) {
  test(kind + " S16 independent collection pages and scoped views", () =>
    collections(257, 513, kind),
  );
  test(
    kind +
      " S16 empty, repeated, shared and missing content, persistent identity and budget",
    async (t) => {
      const { path, make } = scratch(t, kind);
      assert.throws(() => largeStore(path, kind));
      const root = make(),
        h = root.createWorkspace("w");
      assert.throws(() => make().openWorkspace("w"));
      const legacy = host(memory, yes);
      t.after(() => legacy.close());
      const small = legacy.createWorkspace("w");
      const big = { ...row, payload: new Uint8Array(131072) };
      await assert.rejects(small.write(big, create), code("limit"));
      await assert.rejects(
        h.write({ ...row, payload: new Uint8Array(h.limits.record) }, create),
        code("limit"),
      );
      await assert.rejects(
        h.write(
          { ...row, contents: [{ ...ref, length: h.limits.content + 1 }] },
          create,
        ),
        code("limit"),
      );
      await assert.rejects(
        h.write(row, { ...create, streams: [[0, [new Uint8Array(65537)]]] }),
        code("limit"),
      );
      const saved = await h.write(big, supply);
      await h.write({ ...row, id: "b" }, supply);
      h.delete("a", saved.revision);
      root.close();
      const opened = make();
      assert.throws(() => opened.openWorkspace("other"), code("unavailable"));
      const x = opened.openWorkspace("w");
      await assert.rejects(x.write(row, create), code("conflict"));
      assert.deepEqual(
        await buffer(x.openContent(ref)),
        Buffer.concat([block, block]),
      );
      const back = await transfer(x, memory, yes);
      t.after(() => back.close());
      assert.deepEqual(back.openWorkspace("w").read("b"), x.read("b"));
    },
  );
  test(
    kind +
      " S16 changed scope, concurrent revision, incomplete and cancelled writes",
    async (t) => {
      const { make, path } = scratch(t, kind);
      let epoch = 1;
      const root = make(yes, () => epoch);
      const h = root.createWorkspace("w"),
        before = await h.write(row, create);
      const replace = (source) =>
        h.write(row, { expected: before.revision, streams: [[0, source]] });
      for (const bad of [
        [block],
        [block, block, block],
        [block, Buffer.alloc(block.length)],
      ])
        await assert.rejects(replace(bad), code("integrity"));
      function* revoke() {
        yield block;
        epoch++;
        yield block;
      }
      await assert.rejects(replace(revoke()), code("unavailable"));
      const x = root.openWorkspace("w");
      assert.deepEqual(x.read("a").revision, before.revision);
      assert.throws(() => x.openContent(ref), code("unavailable"));
      const update = { ...row, payload: Uint8Array.of(3) };
      async function* interleave() {
        yield block;
        await x.write(update, { expected: before.revision });
        yield block;
      }
      await assert.rejects(
        x.write(row, {
          expected: before.revision,
          streams: [[0, interleave()]],
        }),
        code("stale"),
      );
      assert.deepEqual(x.read("a").payload, update.payload);
      assert(!readdirSync(path).some((n) => n.startsWith("stage-")));
      const stamp = await x.write({ ...row, id: "b" }, supply);
      const c = new AbortController();
      const read = x.openContent(ref, { signal: c.signal });
      assert.equal((await read.next()).done, false);
      c.abort();
      await assert.rejects(read.next(), code("interrupted"));
      const pending = x.openContent(ref);
      await pending.next();
      epoch++;
      await assert.rejects(pending.next(), code("unavailable"));
      assert.equal(root.openWorkspace("w").read("b").revision, stamp.revision);
    },
  );
  test(
    kind + " S16 interrupted transfer stays unpublished, retry uses new prefix",
    async (t) => {
      const from = scratch(t, kind).make().createWorkspace("w");
      const dest = scratch(t, kind);
      await from.write(row, supply);
      const c = new AbortController();
      await assert.rejects(
        transfer(
          from,
          dest.factory,
          (_w, op) => {
            if (op === "putContent") c.abort();
            return true;
          },
          () => 0,
          c.signal,
        ),
        code("interrupted"),
      );
      assert.throws(() => dest.make().openWorkspace("w"), code("unavailable"));
      const retry = await transfer(from, dest.factory, yes);
      const prefix = retry.openWorkspace("w").creationPrefix;
      assert(prefix);
      retry.close();
      const h = dest.make().openWorkspace("w");
      assert.equal(h.creationPrefix, prefix);
      assert.deepEqual(h.read("a"), from.read("a"));
      await assert.rejects(
        h.write({ ...row, id: "bad" }, create),
        code("conflict"),
      );
    },
  );
  for (const damage of ["missing", "changed"])
    test(
      kind + " S16 " + damage + " tail rejected before first byte",
      async (t) => {
        const { path, make } = scratch(t, kind);
        const root = make();
        await root.createWorkspace("w").write(row, supply);
        root.close();
        const file = join(path, "blob-" + ref.sha256);
        if (kind === "sqlite") {
          const db = new DatabaseSync(join(path, "large.db"));
          db.exec(
            damage === "missing"
              ? "DELETE FROM pieces WHERE i=1"
              : "UPDATE pieces SET data=zeroblob(65536) WHERE i=1",
          );
          db.close();
        } else if (damage === "missing") truncateSync(file, block.length);
        else {
          const fd = openSync(file, "r+");
          writeSync(fd, Buffer.alloc(1), 0, 1, block.length);
          closeSync(fd);
        }
        const h = make().openWorkspace("w");
        await assert.rejects(h.openContent(ref).next(), code("integrity"));
        await assert.rejects(
          h.write({ ...row, id: "damaged" }, supply),
          code("integrity"),
        );
        assert.throws(() => h.read("damaged"), code("unavailable"));
      },
    );
  test(
    kind + " S16 abrupt exit while staging, retry and verify after reopening",
    async (t) => {
      const { path, make } = scratch(t, kind);
      const root = make();
      const saved = await root
        .createWorkspace("w")
        .write({ ...row, contents: [] }, create);
      root.close();
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
 import {host} from './portable/storage.mjs'
 import {largeStore} from './portable/large.mjs'
 const h=host(largeStore(${JSON.stringify(path)},'${kind}',{nonPrivate:true}),()=>true).openWorkspace('w')
 function* parts(){ yield Buffer.alloc(65536,42); process.exit(73) }
 await h.write({id:'a',payload:Uint8Array.of(3),links:[],contents:[${JSON.stringify(ref)}]},{expected:'${saved.revision}',streams:[[0,parts()]]})
 `,
        ],
        { cwd: new URL("../", import.meta.url) },
      );
      assert.equal(result.status, 73, result.stderr.toString());
      assert(readdirSync(path).some((n) => n.startsWith("stage-")));
      const x = make().openWorkspace("w");
      assert(!readdirSync(path).some((n) => n.startsWith("stage-")));
      assert.equal(x.read("a").revision, saved.revision);
      await x.write(row, { ...supply, expected: saved.revision });
      assert.deepEqual(
        await buffer(x.openContent(ref)),
        Buffer.concat([block, block]),
      );
    },
  );
  test(kind + " S16 transaction failure preserves earlier state", async (t) => {
    const { path, make } = scratch(t, kind);
    const root = make();
    const before = await root
      .createWorkspace("w")
      .write({ ...row, contents: [] }, create);
    root.close();
    const db = new DatabaseSync(join(path, "large.db"));
    db.exec(
      "CREATE TRIGGER no_space BEFORE INSERT ON objects BEGIN SELECT RAISE(ABORT,'simulated capacity failure'); END",
    );
    db.close();
    const next = make();
    await assert.rejects(
      next
        .openWorkspace("w")
        .write(row, { ...supply, expected: before.revision }),
      /simulated capacity failure/,
    );
    next.close();
    const h = make().openWorkspace("w");
    assert.equal(h.read("a").revision, before.revision);
    assert.throws(() => h.openContent(ref), code("unavailable"));
    assert(!readdirSync(path).some((n) => n.startsWith("blob-")));
  });
}
for (const kind of ["directory", "sqlite"]) {
  test(
    kind + " S16 policy receives a snapshot of the requested identity",
    async (t) => {
      const { make } = scratch(t, kind);
      const other = { sha256: digest("different"), length: 9 };
      const requested = { ...ref },
        link = { workspace: "w", id: "a" };
      const root = make((_w, op, id) => {
        if (op === "openContent") {
          Object.assign(requested, other);
          return id === ref.sha256;
        }
        if (op === "resolve") {
          link.id = "b";
          return id === "a";
        }
        return true;
      });
      const h = root.createWorkspace("w");
      await h.write(row, supply);
      await h.write(
        { ...row, id: "b", contents: [other] },
        { ...create, streams: [[0, [Buffer.from("different")]]] },
      );
      assert.equal(h.resolve(link).id, "a");
      assert.deepEqual(
        await buffer(h.openContent(requested)),
        Buffer.concat([block, block]),
      );
    },
  );
  for (const failure of ["short", "bad", "noComplete", "initial"]) {
    test(
      kind + " S16 faulty stream " + failure + " prevents transfer publication",
      async (t) => {
        const first = scratch(t, kind),
          second = scratch(t, kind);
        const faulty = failure === "initial" ? first : second;
        const create = faulty.factory.create;
        let calls = 0;
        faulty.factory.create = (...args) => {
          const store = create(...args);
          return {
            ...store,
            stream: (...args) => {
              if (++calls > 1) return store.stream(...args);
              return (async function* () {
                yield block;
                if (failure !== "short")
                  yield failure === "bad" ? Buffer.alloc(block.length) : block;
                if (failure === "bad" || failure === "short")
                  return { verified: true, length: ref.length };
              })();
            },
          };
        };
        const h = first.make().createWorkspace("w");
        await h.write(row, supply);
        await assert.rejects(
          transfer(h, second.factory, yes),
          code("integrity"),
        );
        assert.throws(
          () => second.make().openWorkspace("w"),
          code("unavailable"),
        );
      },
    );
  }
}

test("S16 suspended directory readers do not retain file descriptors", async (t) => {
  const { make, path } = scratch(t, "directory");
  const h = make().createWorkspace("w");
  await h.write(row, supply);
  const { statSync, fstatSync } = await import("node:fs");
  const { dev, ino } = statSync(join(path, "blob-" + ref.sha256));
  const readers = [];
  try {
    for (let i = 0; i < 8; i++) {
      const reader = h.openContent(ref);
      await reader.next();
      readers.push(reader);
    }
    for (let fd = 0; fd < 512; fd++) {
      let info;
      try {
        info = fstatSync(fd);
      } catch {
        continue;
      }
      assert(info.dev !== dev || info.ino !== ino);
    }
  } finally {
    for (const it of readers) await it.return();
  }
});

for (const kind of ["directory", "sqlite"])
  test(
    kind + " S16 exhausted staging volume cleans up and permits retry",
    async (t) => {
      const { path, make } = scratch(t, kind);
      const root = make();
      const saved = await root
        .createWorkspace("w")
        .write({ ...row, contents: [] }, create);
      root.close();
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
 import fs from "node:fs"
 import {syncBuiltinESMExports} from "node:module"
 import assert from "node:assert/strict"
 import {host} from "./portable/storage.mjs"
 import {largeStore} from "./portable/large.mjs"
 const owner=host(largeStore(${JSON.stringify(path)},"${kind}",{nonPrivate:true}),()=>true)
 const h=owner.openWorkspace("w")
 const write=fs.writeSync
 let attempts=0
 fs.writeSync=(...args)=>{
 if(++attempts===2) throw Object.assign(new Error("capacity"),{code:"ENOSPC"})
 return write(...args)
 }
 syncBuiltinESMExports()
 const block=Buffer.alloc(65536,42)
 await assert.rejects(h.write({id:"a",payload:Buffer.of(1),links:[],contents:[${JSON.stringify(ref)}]},{expected:"${saved.revision}",streams:[[0,[block,block]]] }),{code:"ENOSPC"})
 assert.equal(attempts,2)
 owner.close()
 `,
        ],
        { cwd: new URL("../", import.meta.url) },
      );
      assert.equal(result.status, 0, result.stderr.toString());
      assert(!readdirSync(path).some((n) => n.startsWith("stage-")));
      const h = make().openWorkspace("w");
      assert.equal(h.read("a").revision, saved.revision);
      await h.write(row, { ...supply, expected: saved.revision });
    },
  );

for (const kind of ["directory", "sqlite"])
  test(
    kind + " S16 staging unlink failure rolls back before publication",
    async (t) => {
      const { path, make } = scratch(t, kind);
      const root = make(),
        h = root.createWorkspace("w");
      // A directory write consumes a fresh stage by rename. Resupply an
      // existing digest there to exercise the duplicate cleanup path.
      const saved =
        kind === "directory"
          ? await h.write(row, supply)
          : await h.write({ ...row, contents: [] }, create);
      const unlink = fs.unlinkSync;
      let injected = false;
      const replace = () => ({ ...supply, expected: saved.revision });
      const changed = { ...row, payload: Uint8Array.of(9) };
      try {
        fs.unlinkSync = (file) => {
          if (!injected && file.startsWith(join(path, "stage-"))) {
            injected = true;
            throw Object.assign(new Error("capacity"), code("ENOSPC"));
          }
          return unlink(file);
        };
        syncBuiltinESMExports();
        await assert.rejects(h.write(changed, replace()), code("ENOSPC"));
      } finally {
        fs.unlinkSync = unlink;
        syncBuiltinESMExports();
        root.close();
      }
      assert(injected);
      const again = make().openWorkspace("w");
      assert.equal(again.read("a").revision, saved.revision);
      assert(!readdirSync(path).some((name) => name.startsWith("stage-")));
      if (kind === "sqlite")
        assert.throws(() => again.openContent(ref), code("unavailable"));
      await again.write(changed, replace());
      assert.deepEqual(again.read("a").payload, changed.payload);
    },
  );
