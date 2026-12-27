import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { artifact, galleryDisplay, hyphaDocument, selectedObject } from "./helpers/portable-selection.mjs";

// A second consumer sees only the selected view and its stream.
// Commit bytes to the destination only after the stream finishes successfully.
async function inspect(selection) {
  const item = selection.read();
  const [attachment] = item.attachments;
  const bytes = await buffer(Readable.from(selection.open(attachment.role)));
  return { id: item.id, title: item.title, edge: item.relationship, bytes };
}

function sample() {
  const bytes = Buffer.from("synthetic display bytes");
  const manifest = {
    schema: "gallery.artwork-bundle.v1",
    artwork: { id: "art", artistID: "maker", title: "Study", sourceNote: "private" },
    maker: { id: "maker", name: "Credit" },
    display: { id: "c3333333-3333-4333-8333-333333333333", filename: "display.jpg" },
    assets: [{ ...artifact("fixture:display", "image/jpeg", bytes), role: "display", filename: "display.jpg" }],
  };
  return { manifest, bytes };
}

test("display-only reader follows a credit and returns an annotation with a revision guard", async () => {
  const { manifest, bytes } = sample();
  const original = structuredClone(manifest);
  const state = { revision: 1 };
  const selection = selectedObject(galleryDisplay(manifest, state.revision),
    () => [bytes.subarray(0, 4), bytes.subarray(4)],
    (id, expected, text) => {
      if (state.revision !== expected || id !== manifest.artwork.id) throw new Error("conflict");
      state.annotation = text;
      state.revision++;
    });
  const result = await inspect(selection);
  assert.equal(result.id, manifest.artwork.id);
  assert.deepEqual(result.edge, { kind: "creditedMaker", id: "maker", name: "Credit" });
  assert.deepEqual(result.bytes, bytes);
  assert.equal(JSON.stringify(selection.read()).includes("private"), false);
  await assert.rejects(buffer(Readable.from(selection.open("original"))), /unavailable/);
  selection.annotate("Reviewed");
  assert.throws(() => selection.annotate("Stale"), /conflict/);
  assert.deepEqual(state, { revision: 2, annotation: "Reviewed" });
  assert.deepEqual(manifest, original);
});

test("unavailable or changed dependencies fail before consumer acceptance", async () => {
  const { manifest, bytes } = sample();
  const item = galleryDisplay(manifest, 1);
  for (const replacement of [[], [Buffer.alloc(bytes.length)], [bytes, bytes]]) {
    await assert.rejects(inspect(selectedObject(item, () => replacement)), /mismatch/);
  }
  assert.throws(() => galleryDisplay({ ...manifest, schema: "future" }, 1), /unsupported/);
  assert.throws(() => galleryDisplay({ ...manifest, maker: { id: "other" } }, 1), /inconsistent/);
});

test("signed document view keeps contact labels private and source bytes immutable", async () => {
  const bytes = Buffer.from("synthetic signed-file stand-in");
  const report = { id: "doc", title: "Invoice", contact: "Private name" };
  const metadata = selectedObject(
    hyphaDocument(report, "test key", undefined, undefined, 1),
    () => assert.fail("metadata-only approval opened a file"),
  );
  assert.deepEqual(metadata.read().attachments, []);
  await assert.rejects(buffer(Readable.from(metadata.open("signedPdf"))), /unavailable/);
  const selection = selectedObject(hyphaDocument(report, "test key", "fixture:pdf", bytes, 1), () => [bytes]);
  const result = await inspect(selection);
  assert.deepEqual(result.edge, { kind: "signerKey", id: "test key" });
  assert.equal(JSON.stringify(selection.read()).includes("Private name"), false);
  assert.throws(() => selection.annotate("replace"), /read only/);
  result.bytes.fill(0);
  assert.deepEqual((await inspect(selection)).bytes, bytes);
});

const gallery = process.env.CASTALIA_GALLERY_FIXTURES;
const hypha = process.env.CASTALIA_HYPHA_EXAMPLES;
test("Gallery owner fixture supplies the exact selected JPEG", { skip: !gallery }, async () => {
  const bundle = readFileSync(join(gallery, "valid-scan.galleryartwork"));
  assert.equal(bundle.subarray(0,12).toString(), "GALLERYART1\n");
  const start = 16 + bundle.readUInt32BE(12);
  const manifest = JSON.parse(bundle.subarray(16, start));
  let offset = start;
  let jpeg;
  for (const file of manifest.assets) {
    if (file.role === "display") jpeg = bundle.subarray(offset, offset + file.byteLength);
    offset += file.byteLength;
  }
  assert.equal(offset, bundle.length);
  const selection = selectedObject(galleryDisplay(manifest, 1), () => [jpeg]);
  const result = await inspect(selection);
  assert.equal(result.edge.id, manifest.artwork.artistID);
  assert.deepEqual(result.bytes, jpeg);
  assert.equal(selection.read().attachments.length, 1);
});

test("Hypha worked invoice projection preserves the complete signed file", { skip: !hypha }, async () => {
  const cases = JSON.parse(readFileSync(join(hypha, "cases.json")));
  const worked = JSON.parse(readFileSync(join(hypha, "worked.json")));
  const { report } = cases.find(entry => entry.file === "verified/invoice.pdf");
  const pdf = readFileSync(join(hypha, "verified/invoice.pdf"));
  const item = hyphaDocument(report, worked.keysFingerprint, "fixture:invoice", pdf, 1);
  assert.equal(item.attachments[0].ref.sha256,
    "c55dfa8c756fe8e3be9d55ca16d5df97555825a97b7282fe34ba7117a232b8b1");
  const result = await inspect(selectedObject(item, () => [pdf]));
  assert.equal(result.id, report.id);
  assert.equal(result.edge.id, worked.keysFingerprint);
  assert.equal(JSON.stringify(item).includes(report.contact), false);
  assert.deepEqual(result.bytes, pdf);
});
