import { companions } from "../exchange-case.mjs";
import { database, directory, receipts } from "../../portable/files/stores.mjs";
import {
  saveSnapshot,
  openSnapshot,
  copySnapshot,
  snapshotSlot,
} from "../../portable/files/snapshot.mjs";
import { memory } from "../../portable/memory.mjs";
import { sqlite } from "../../portable/sqlite.mjs";
import { host } from "../../portable/storage.mjs";
import { digest } from "../../portable/model.mjs";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
export async function integration(context, selectNext, acceptNext) {
  const root = mkdtempSync("./case-");
  mkdirSync(root + "/files", { mode: 0o700 });
  const workspace = "example:secret-name-8bda293";
  const journal = receipts(root + "/receipts.db");
  const scope = {
    ...context,
    workspace,
    generation: () => 0,
    prepareReceipt: journal.prepareReceipt,
  };
  const allow = () => true;
  const source = host(memory, allow);
  const handle = source.createWorkspace(workspace);
  const blob = new TextEncoder().encode("nonpublic evidence file 10385");
  const file = { sha256: digest(blob), length: blob.length };
  const row = {
    id: "example:test",
    schema: { id: "undocumented", version: "v9" },
    payload: new TextEncoder().encode("private evidence body 20384"),
    links: [{ workspace, id: "missing" }],
    contents: [file],
  };
  const revision = await handle.write(row, {
    expected: null,
    streams: [[0, [blob]]],
  });
  const initial = handle.read(row.id);
  const compare = await companions(handle, initial, file);
  const disk = directory(root + "/files");
  const published = await saveSnapshot(handle, disk, scope);
  journal.close();
  const receipt = receipts(root + "/receipts.db");
  const slot = snapshotSlot(scope.binding);
  const hash = receipt.expected(slot);
  assert.equal(hash, published);
  receipt.close();
  const { unseal } = await import("../../portable/files/seal.mjs");
  const clear = await unseal(disk.read(slot), context);
  assert.deepEqual([...clear.slice(-5)], [4, 0, 0, 0, 0]);
  clear.fill(0);
  console.log(
    "PASS closed/reopened independent receipt DB, authenticated final frame",
  );
  disk.close();
  source.close();
  const db = database(root + "/copied.db");
  copySnapshot(directory(root + "/files"), db, scope, hash);
  db.close();
  const reopened = database(root + "/copied.db");
  let epoch = 0;
  const access = await openSnapshot(
    reopened,
    scope,
    hash,
    sqlite,
    allow,
    () => epoch,
  );
  assert.deepEqual(access.handle.read(row.id, revision.revision), initial);
  const recovered = [];
  for await (const chunk of access.handle.openContent(file))
    recovered.push(chunk);
  assert.deepEqual(Buffer.concat(recovered), Buffer.from(blob));
  epoch++;
  assert.throws(() => access.handle.read(row.id));
  access.close();
  const { exchange } = await import("../../tests/files-peer.mjs");
  const next = Object.freeze({
    ...context.binding,
    revisionId: "7".repeat(64),
  });
  selectNext(next);
  const result = await exchange(reopened.read(slot), scope, hash, next);
  const nextSlot = snapshotSlot(next);
  const index = receipts(root + "/receipts.db");
  index.prepareReceipt(nextSlot, result.hash);
  reopened.publish(nextSlot, result.packet, () =>
    assert(scope.authorized("save", workspace, next)),
  );
  const updated = { ...scope, binding: next };
  const destination = directory(root + "/files");
  copySnapshot(reopened, destination, updated, index.expected(nextSlot));
  reopened.close();
  acceptNext();
  const back = await openSnapshot(
    destination,
    updated,
    index.expected(nextSlot),
    memory,
    allow,
    () => epoch,
  );
  await compare(back.handle);
  const edited = back.handle.read(row.id);
  assert.notEqual(edited.revision, initial.revision);
  assert.deepEqual(edited, {
    ...initial,
    nonce: edited.nonce,
    revision: edited.revision,
    links: [...initial.links, { workspace, id: "peer-change" }],
  });
  const chunks = [];
  for await (const chunk of back.handle.openContent(file)) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(blob));
  back.close();
  index.close();
  destination.close();
  for (const path of readdirSync(root, { recursive: true }).filter(
    (x) => x !== "files",
  )) {
    const bytes = readFileSync(root + "/" + path);
    for (const sentinel of [
      workspace,
      row.schema.id,
      blob,
      row.payload,
      file.sha256,
      revision.revision,
    ])
      assert.equal(bytes.includes(sentinel), false);
  }
  console.log(
    "PASS persistent directory -> closed/reopened SQLite, synthetic Wallet, identity/revision/data, revocation, final marker checks",
  );
}
