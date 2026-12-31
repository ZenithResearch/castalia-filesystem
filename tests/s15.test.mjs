import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { memory } from "../portable/memory.mjs";
import { sqlite } from "../portable/sqlite.mjs";
import { host } from "../portable/storage.mjs";
import { digest } from "../portable/model.mjs";
import { projection, discover } from "../interoperability/index.mjs";
import {
  bytes,
  encode,
  item,
  pin,
  content,
  workspace,
  trial,
} from "./s15/exchange.mjs";
import * as A from "./s15/a.mjs";
import * as B from "./s15/b.mjs";
import samples from "./fixtures/s15.json" with { type: "json" };

test("S15 A–E complete editor exchange, Map → SQLite → Map", () =>
  trial(false));
test("S15 A–E complete editor exchange, SQLite → Map → SQLite", () =>
  trial(true));
test("S15 distinct media roles with identical derivatives and multi-chunk sources", async () => {
  for (const reverse of [false, true])
    await trial(reverse, undefined, {
      document: new Uint8Array(65537),
      assets: [new Uint8Array(65538), bytes("same"), bytes("same")],
    });
});
const gallery = process.env.CASTALIA_GALLERY_FIXTURES,
  hypha = process.env.CASTALIA_HYPHA_EXAMPLES;
test(
  "S15 optional generated bundle roles and worked invoice return through both clients",
  { skip: !gallery || !hypha },
  async () => {
    const bundle = readFileSync(gallery + "/valid-scan.galleryartwork");
    assert.equal(bundle.subarray(0, 12).toString(), "GALLERYART1\n");
    let offset = 16 + bundle.readUInt32BE(12);
    const manifest = JSON.parse(bundle.subarray(16, offset));
    assert.equal(manifest.schema, "gallery.artwork-bundle.v1");
    assert.deepEqual(
      manifest.assets.map((a) => a.role),
      ["original", "scanPreview", "display"],
    );
    const assets = manifest.assets.map((a) => {
      const b = bundle.subarray(offset, (offset += a.byteLength));
      assert.equal(digest(b), a.sha256);
      return b;
    });
    assert.equal(offset, bundle.length);
    const { report } = JSON.parse(readFileSync(hypha + "/cases.json")).find(
      (c) => c.file === "verified/invoice.pdf",
    );
    assert(report.id);
    const document = readFileSync(hypha + "/verified/invoice.pdf");
    assert.equal(
      digest(document),
      "c55dfa8c756fe8e3be9d55ca16d5df97555825a97b7282fe34ba7117a232b8b1",
    );
    for (const reverse of [true, false])
      await trial(reverse, undefined, {
        document,
        documentId: report.id,
        assets,
        artId: manifest.artwork.id,
        assetIds: manifest.assets.map((a) => a.filename),
      });
  },
);

for (const [name, client] of Object.entries({ A, B })) {
  test("S15 " + name + " explicit schema support, lossless edits only", () => {
    const row = item("card", "invoice", samples.invoice);
    const refuse = (candidate) => {
      assert(!client.inspect(candidate)?.editable);
      assert.throws(() => client.rename(candidate, "Changed"), /restricted/);
    };
    for (const version of ["2", "3"]) {
      const candidate = { ...row, schema: { ...row.schema, version } };
      assert.equal(
        client.inspect(candidate)?.title,
        version === "2" ? "Study" : undefined,
      );
      refuse(candidate);
    }
    for (const payload of [
      Uint8Array.of(255),
      bytes('{"title":"first",' + JSON.stringify(samples.invoice).slice(1)),
      encode({ ...samples.invoice, role: "publisher" }),
      encode({ ...samples.invoice, extra: { critical: false } }),
      encode({ ...samples.invoice, extra: { n: 1e17 } }),
    ])
      refuse({ ...row, payload });
    const full = { ...samples.invoice, extra: { pad: "" } };
    full.extra.pad = "a".repeat(61440 - encode(full).length);
    const edge = { ...row, payload: encode(full) };
    assert(client.inspect(edge).editable);
    assert.throws(() => client.rename(edge, "longer"), /restricted/);
    const extra = {
      unknown: null,
      empty: "",
      trail: [],
      state: ["unknown", "withheld", "unavailable", "unsupported"],
      assertions: [
        { width: 3, unit: "cm" },
        { width: 5, unit: "in" },
      ],
    };
    const candidate = {
      ...row,
      payload: encode({ ...samples.invoice, extra }),
    };
    const result = client.rename(candidate, "new");
    assert.deepEqual(
      result.payload,
      encode({ ...samples.invoice, title: "new", extra }),
    );
    assert.equal(client.inspect(candidate).title, "Study");
    assert(!Object.hasOwn(extra, "absent"));
  });
}

// Toy source-side allowlist for one approved purpose. Never hand the source to a reader.
function select(source, approved) {
  const result = [];
  if (source.eligible === true && approved.has("title"))
    result.push(item("doc", "selection", { title: source.title }));
  if (
    approved.has("display") &&
    !source.privateDigests.includes(digest(source.display))
  )
    result.push({
      ...item("image", "selection", {}),
      contents: [content("display", source.display)],
    });
  if (approved.has("key")) {
    const data = { key: source.key };
    if (
      approved.has("methodAndTrail") &&
      Array.isArray(source.trail) &&
      source.method
    )
      Object.assign(data, { method: source.method, trail: source.trail });
    result.push(item("key", "selection", data));
  }
  return result;
}
const source = {
  eligible: true,
  title: "Study",
  privateDigests: [digest(bytes("master")), digest(bytes("scan"))],
  display: bytes("preview for display"),
  key: "key-7",
  method: "directory",
  alias: "secret",
  trail: ["one", "two"],
  note: "private",
  approval: true,
};
const chosen = new Set(["key", "title", "display"]);
test("S15 minimization, eligibility and indivisible source history", () => {
  const baseline = select(source, chosen);
  assert.deepEqual(
    select(
      {
        ...source,
        alias: null,
        approval: false,
        note: "",
        hidden: [1, 2, 3],
        trail: undefined,
      },
      chosen,
    ),
    baseline,
  );
  assert.deepEqual(baseline, [
    item("doc", "selection", { title: "Study" }),
    {
      ...item("image", "selection", {}),
      contents: [content("display", source.display)],
    },
    item("key", "selection", { key: "key-7" }),
  ]);
  assert.deepEqual(select(source, new Set()), []);
  assert.deepEqual(
    select({ ...source, display: bytes("master") }, new Set(["display"])),
    [],
  );
  assert.deepEqual(
    select({ ...source, display: bytes("scan") }, new Set(["display"])),
    [],
  );
  assert.deepEqual(
    select({ ...source, eligible: false }, chosen),
    baseline.slice(1),
  );
  const history = new Set(["key", "methodAndTrail"]);
  for (const trail of [undefined, [], ["one", "two", "one"]]) {
    const projected = select({ ...source, trail }, history)[0];
    assert.deepEqual(
      projected.payload,
      encode(
        trail
          ? { key: source.key, method: source.method, trail }
          : { key: source.key },
      ),
    );
  }
});

for (const backend of [memory, sqlite])
  for (const ending of [
    "withdrawal",
    "expiry",
    "master",
    "scan",
    "signed",
    "metadataOnly",
  ])
    test(
      "S15 " +
        backend.name +
        " isolated index, object, evidence and blob grants, " +
        ending,
      async () => {
        const overlap = ["master", "scan", "signed"].includes(ending);
        const imageBytes = overlap ? bytes(ending) : source.display;
        const display = content("display", imageBytes),
          original = content("original", bytes("master"));
        const file = content("signed", bytes("signed")),
          preview = content("scanPreview", bytes("scan"));
        let epoch = 1,
          now = 10,
          opens = 0;
        const restricted = [original, file, preview];
        const subset = select(
          {
            ...source,
            display: imageBytes,
            privateDigests: restricted.map((c) => c.sha256),
          },
          chosen,
        );
        const reads = new Set(["root", ...subset.map((row) => row.id)]);
        const byteApproval = ending !== "metadataOnly";
        const permitted = new Set(
          byteApproval
            ? subset.flatMap((row) => row.contents.map((c) => c.sha256))
            : [],
        );
        const allowed = (_w, op, id) => {
          if (epoch === 1) return true;
          if (epoch !== 2 || now >= 20) return false;
          if (op === "openWorkspace") return true;
          if (op === "openContent") {
            opens++;
            return permitted.has(id);
          }
          return ["read", "resolve"].includes(op) && reads.has(id);
        };
        const root = host(backend, allowed, () => epoch);
        const producer = root.createWorkspace(workspace);
        const entries = [];
        for (const row of subset) {
          const stamp = await producer.write(row, {
            expected: null,
            streams: row.id === "image" ? [[0, [imageBytes]]] : [],
          });
          entries.push({ ...pin(stamp), schema: row.schema });
        }
        const proof = await producer.write(
          {
            ...item("proof", "proof", { private: true }),
            links: [pin(entries[0])],
          },
          { expected: null },
        );
        // Existence of one indirect reference is authorized here. Its body is not.
        entries.push(pin(proof));
        await producer.write(
          {
            ...item("private", "original", { alias: source.alias }),
            contents: restricted,
          },
          {
            expected: null,
            streams: [
              [0, [bytes("master")]],
              [1, [bytes("signed")]],
              [2, [bytes("scan")]],
            ],
          },
        );
        const selection = { audience: "reader", scope: "display" };
        const selected = pin(
          await producer.write(
            projection("root", { ...selection, expires: 20, entries }),
            { expected: null },
          ),
        );
        epoch++;
        const h = root.openWorkspace(workspace);
        const open = (audience = "reader", scope = "display") =>
          discover(
            h,
            { root: selected, audience, scope },
            {
              generation: () => epoch,
              now: () => now,
              authorized: (r) =>
                r.audience === "reader" &&
                r.scope === "display" &&
                r.workspace === workspace &&
                r.id === "root" &&
                r.revision === selected.revision,
              target: (w) => (w === workspace ? h : undefined),
            },
          );
        const denied = (fn) =>
          assert.throws(
            fn,
            (e) =>
              e.code === "unavailable" &&
              e.message === "unavailable" &&
              e.cause === undefined,
          );
        denied(() => open("other").page());
        denied(() => open("reader", "forward").page());
        const view = open(),
          page = view.page();
        assert.deepEqual(
          page.rows.map((r) => r.entry),
          entries,
        );
        assert.equal(opens, 0);
        const {
          doc,
          image,
          key,
          proof: evidence,
        } = Object.fromEntries(page.rows.map((r) => [r.entry.id, r.token]));
        const copied = view.resolve(doc);
        assert.deepEqual(copied.contents, []);
        assert.deepEqual(
          view.resolve(key).payload,
          encode({ key: source.key }),
        );
        if (overlap) {
          assert.equal(image, undefined);
          denied(() => h.read("image"));
        } else assert.deepEqual(view.resolve(image).contents, [display]);
        assert.equal(opens, 0);
        denied(() => view.resolve(evidence));
        for (const id of ["private", "absent", "proof", "spec0"])
          denied(() => h.read(id));
        denied(() => h.list());
        for (const blob of [
          file,
          preview,
          original,
          content("missing", bytes("missing")),
        ])
          denied(() => h.openContent(blob));
        for (const client of [A, B])
          assert.throws(() => client.rename(copied, "replace"), /restricted/);
        await assert.rejects(
          h.write(item("private", "selection", { title: "replace" }), {
            expected: copied.revision,
          }),
          { code: "unavailable" },
        );
        if (overlap || !byteApproval) {
          denied(() => h.openContent(display));
          root.close();
          return;
        }
        assert.deepEqual(
          await buffer(h.openContent(display)),
          Buffer.from(source.display),
        );
        const cursor = view.page({ size: 1 }).next;
        const active = open();
        const activeToken = active.page().rows[0].token;
        const pending = h.openContent(display);
        const derived = digest(copied.payload);
        if (ending === "expiry") now = 20;
        else epoch++;
        denied(() => view.page());
        denied(() => view.resolve(doc));
        denied(() => root.openWorkspace(workspace));
        denied(() => active.resolve(activeToken));
        denied(() => view.resolve(doc));
        denied(() => view.page({ cursor, size: 1 }));
        await assert.rejects(buffer(pending), { code: "unavailable" });
        denied(() => h.openContent(display));
        assert.equal(digest(copied.payload), derived);
        root.close();
      },
    );

// The host already validated this synthetic source and selected the exact v1 handlers.
// Narrow recipients can consume complete descriptive cards without the full editor's grants.
for (const [name, client] of Object.entries({ A, B }))
  test(
    "S15 " +
      name +
      " reads approved cards without attachment, history or edit access",
    async () => {
      let generation = 1;
      const approved = new Set(["invoice", "art", "party"]);
      const authority = host(
        memory,
        (_w, op, id) =>
          generation === 1 ||
          (generation === 2 &&
            (op === "openWorkspace" || (op === "read" && approved.has(id)))),
        () => generation,
      );
      const sender = authority.createWorkspace(workspace);
      const issued = [];
      for (const [id, kind] of [
        ["invoice", "invoice"],
        ["art", "art"],
        ["party", "contact"],
      ]) {
        const { extra, ...visible } = samples[kind];
        const body = extra ? { ...visible, extra: {} } : visible;
        const stamp = await sender.write(item(id, kind, body), {
          expected: null,
        });
        issued.push(stamp);
      }
      generation++;
      const reader = authority.openWorkspace(workspace);
      const [invoice, art, party] = issued.map(({ id, revision }) =>
        reader.read(id, revision),
      );
      assert.deepEqual(client.inspect(invoice), {
        title: "Study",
        role: "signerKey",
        ref: "key-7",
        editable: true,
      });
      assert.deepEqual(client.inspect(art), {
        title: "Study",
        role: "creditedMaker",
        ref: "key-7",
        editable: true,
      });
      assert.deepEqual(client.inspect(party), {
        ...samples.contact,
        trusted: false,
        editable: false,
      });
      for (const row of [invoice, art, party]) {
        assert.deepEqual(row.links, []);
        assert.deepEqual(row.contents, []);
      }
      const changed = client.rename(invoice, "attempt");
      await assert.rejects(
        reader.write(changed, { expected: invoice.revision }),
        { code: "unavailable" },
      );
      assert.deepEqual(reader.read(invoice.id), invoice);
      authority.close();
    },
  );
