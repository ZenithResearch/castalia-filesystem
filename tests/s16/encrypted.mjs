// Disposable, one-row experiment. This is not a portable.files.v1 writer.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  openSync,
  closeSync,
  writeFileSync,
  readSync,
  fstatSync,
  linkSync,
  unlinkSync,
  fsyncSync,
  rmSync,
  mkdtempSync,
  statSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import {
  digest,
  revision,
  record,
  limits,
  octets,
} from "../../portable/model.mjs";
import { session } from "../../portable/files/seal.mjs";
import { snapshotSlot } from "../../portable/files/snapshot.mjs";
import { receipts } from "../../portable/files/stores.mjs";
import {
  canonicalBindingBytes,
  SHIPPING_LIMITS,
  assertSameBinding,
} from "../../portable/files/shipping-contract.mjs";
import {
  FILES_KEY_PROTOCOL,
  filesBase64url,
  filesDecodeKey,
  parseFilesKeyEnvelope,
  validateFilesRequest,
} from "../../portable/files/files-key-contract.mjs";
import * as A from "../s15/a.mjs";
import * as B from "../s15/b.mjs";
import sample from "../fixtures/s15.json" with { type: "json" };

const block = 65536,
  workspace = "synthetic.private";
export const maximum = SHIPPING_LIMITS.plaintextBytes - block;
const hash = () => createHash("sha256");
function requireValid(ok) {
  if (!ok) throw Error("trial unavailable");
}
function prefix(length) {
  const value = Buffer.alloc(4);
  value.writeUInt32BE(length);
  return value;
}
function header(envelope, nonce) {
  const raw = Buffer.from(
    JSON.stringify({ format: "test.s16.single", envelope, nonce }),
  );
  requireValid(raw.length <= 4096);
  return raw;
}
function description(row) {
  const body = Buffer.from(
    JSON.stringify({
      workspace,
      row: { ...row, payload: Buffer.from(row.payload).toString("base64") },
    }),
  );
  requireValid(body.length <= block - 4);
  const packet = Buffer.alloc(block);
  packet.writeUInt32BE(body.length);
  body.copy(packet, 4);
  return packet;
}

function validate(row) {
  const { nonce, revision: token, ...item } = row;
  requireValid(typeof nonce === "string" && item.contents.length === 2);
  record(item, { ...limits, content: maximum });
  requireValid(revision(workspace, item, nonce).revision === token);
  validateLength(item.contents[0].length);
}
function decode(raw) {
  try {
    const size = raw.readUInt32BE();
    requireValid(size > 0 && size <= block - 4);
    const { row } = JSON.parse(raw.subarray(4, size + 4).toString());
    row.payload = new Uint8Array(Buffer.from(row.payload, "base64"));
    validate(row);
    requireValid(description(row).equals(raw));
    return row;
  } catch {
    throw Error("trial unavailable");
  }
}

// The host owns each fresh test root and the independent receipt index.
// Directory records use length prefixes. SQLite is a sequence of bounded BLOBs.
function store(root, sql, slot) {
  const path = join(root, slot);
  function database(readOnly = false) {
    const db = new DatabaseSync(path, { readOnly });
    db.exec(
      "PRAGMA temp_store=MEMORY;PRAGMA synchronous=FULL;PRAGMA cache_size=-1024",
    );
    return db;
  }
  return {
    async write(emit, prepare) {
      if (sql) {
        closeSync(openSync(path, "wx", 0o600));
        const db = database();
        try {
          db.exec(
            "BEGIN IMMEDIATE; CREATE TABLE parts(n INTEGER PRIMARY KEY, b BLOB NOT NULL) STRICT",
          );
          const put = db.prepare("INSERT INTO parts(b) VALUES(?)");
          await emit((b) => put.run(b));
          prepare();
          db.exec("COMMIT");
        } finally {
          db.close();
        }
      } else {
        const stage = join(root, randomUUID());
        const fd = openSync(stage, "wx", 0o600);
        try {
          await emit((b) => {
            writeFileSync(fd, prefix(b.length));
            writeFileSync(fd, b);
          });
          fsyncSync(fd);
          prepare();
          linkSync(stage, path);
        } finally {
          closeSync(fd);
          unlinkSync(stage);
        }
      }
    },
    *parts() {
      if (sql) {
        const db = database(true);
        try {
          let next = 1;
          for (const { n, b } of db
            .prepare(
              "SELECT n,CASE WHEN length(b)<=65536 THEN b END b FROM parts ORDER BY n",
            )
            .iterate()) {
            requireValid(n === next++ && b && b.length > 0);
            yield Buffer.from(b.buffer, b.byteOffset, b.byteLength);
          }
        } finally {
          db.close();
        }
      } else {
        const fd = openSync(path, "r");
        try {
          const size = fstatSync(fd).size;
          let pos = 0;
          function read(n) {
            const b = Buffer.alloc(n);
            let i = 0;
            while (i < n) {
              const got = readSync(fd, b, i, n - i, null);
              requireValid(got > 0);
              i += got;
              pos += got;
            }
            return b;
          }
          while (pos < size) {
            const n = read(4).readUInt32BE();
            requireValid(n > 0 && n <= block);
            yield read(n);
          }
          requireValid(pos === size && fstatSync(fd).size === size);
        } finally {
          closeSync(fd);
        }
      }
    },
  };
}

function access(ctx, op) {
  const epoch = ctx.generation();
  const stable = () => ctx.generation() === epoch;
  const approval = session({
    ...ctx,
    authorized: () =>
      stable() &&
      ctx.authorized(op, workspace, ctx.binding) === true &&
      stable(),
  });
  const guard = () => {
    approval.guard();
    requireValid(ctx.app(op, workspace) === true && stable());
    approval.guard();
  };
  guard();
  return { ...approval, guard, slot: snapshotSlot(approval.expected) };
}
function tap(h, b) {
  h.update(prefix(b.length)).update(b);
}
function validateLength(n) {
  requireValid(Number.isSafeInteger(n) && n > 0 && n <= maximum);
}
function readPacket(place, accessor, expected, length) {
  // Check the entire bounded packet before requesting approval. Keep only
  // the per-block ciphertext digest list for exact replay after authentication.
  const sums = [],
    h = hash();
  let head;
  const chunks = Math.ceil(length / block);
  for (const b of place.parts()) {
    accessor.guard();
    const i = sums.length;
    requireValid(i <= chunks + 2);
    if (i === 0) {
      requireValid(b.length <= 4096);
      head = b;
    } else if (i === chunks + 2) requireValid(b.length === 16);
    else
      requireValid(
        b.length === (i === chunks + 1 ? length - (chunks - 1) * block : block),
      );
    sums.push(digest(b));
    tap(h, b);
  }
  requireValid(sums.length === chunks + 3 && h.digest("hex") === expected);
  let raw;
  try {
    raw = JSON.parse(head.toString());
  } catch {
    throw Error("trial unavailable");
  }
  const envelope = parseFilesKeyEnvelope(raw.envelope);
  assertSameBinding(envelope.binding, accessor.expected);
  requireValid(head.equals(header(envelope, raw.nonce)));
  const iv = filesDecodeKey(raw.nonce, 12);
  return { sums, envelope, iv };
}

async function save(ctx, row, stream) {
  const a = access(ctx, "save"),
    { length, sha256 } = row.contents[0];
  validateLength(length);
  validate(row);
  const meta = description(row);
  const key = randomBytes(32),
    iv = randomBytes(12);
  try {
    const envelope = parseFilesKeyEnvelope(
      await a.approve("wrap", {
        binding: a.expected,
        key: filesBase64url(key),
      }),
    );
    assertSameBinding(envelope.binding, a.expected);
    a.guard();
    const place = store(ctx.root, ctx.sql, a.slot);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(canonicalBindingBytes(a.expected));
    const packet = hash(),
      content = hash();
    let expected;
    await place.write(
      async (write) => {
        const emit = (b) => {
          a.guard();
          tap(packet, b);
          write(b);
        };
        emit(header(envelope, filesBase64url(iv)));
        emit(cipher.update(meta));
        let remaining = length;
        for await (const value of stream) {
          requireValid(
            octets(value) === Math.min(block, remaining) && remaining > 0,
          );
          const chunk = new Uint8Array(value);
          requireValid(
            chunk.length === Math.min(block, remaining) && remaining > 0,
          );
          remaining -= chunk.length;
          content.update(chunk);
          emit(cipher.update(chunk));
        }
        requireValid(remaining === 0 && content.digest("hex") === sha256);
        requireValid(!cipher.final().length);
        emit(cipher.getAuthTag());
        expected = packet.digest("hex");
        await a.owner();
      },
      () => {
        a.guard();
        ctx.ledger.prepareReceipt(a.slot, expected);
        a.guard();
      },
    );
    readPacket(place, a, expected, length);
    return expected;
  } finally {
    key.fill(0);
    meta.fill(0);
  }
}

// A complete authenticated pass precedes release. No unverified plaintext
// is parsed as a row, made available to a consumer or written to disk.
async function receive(ctx, { revision: pin, contents: [{ length }] }, use) {
  const a = access(ctx, "open");
  validateLength(length);
  const place = store(ctx.root, ctx.sql, a.slot);
  const { sums, envelope, iv } = readPacket(
    place,
    a,
    ctx.ledger.expected(a.slot),
    length,
  );
  const reply = await a.approve("unwrap", { binding: a.expected, envelope });
  const key = filesDecodeKey(reply.key);
  let live = true,
    completed = false,
    metadata,
    received;
  try {
    const run = function* (release) {
      const cipher = createDecipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(canonicalBindingBytes(a.expected));
      const observed = hash();
      let cursor = 0;
      for (const b of place.parts()) {
        requireValid(live && sums[cursor] === digest(b));
        a.guard();
        cursor++;
        if (cursor === 1) continue;
        if (cursor === sums.length) {
          cipher.setAuthTag(b);
          continue;
        }
        const clear = cipher.update(b);
        if (cursor === 2) {
          if (!release) metadata = clear;
          else clear.fill(0);
        } else {
          observed.update(clear);
          if (release) yield clear;
          else clear.fill(0);
        }
      }
      requireValid(cursor === sums.length && !cipher.final().length);
      if (!release) {
        received = decode(metadata);
        requireValid(
          received.revision === pin && received.contents[0].length === length,
        );
      }
      requireValid(observed.digest("hex") === received.contents[0].sha256);
      a.guard();
      if (release) completed = true;
    };
    requireValid(run(false).next().done);
    await a.owner();
    a.guard();
    const chunks = run(true);
    try {
      await use(structuredClone(received), chunks);
      requireValid(completed);
      a.guard();
    } finally {
      chunks.return();
    }
  } finally {
    metadata?.fill(0);
    live = false;
    key.fill(0);
  }
}

export function double() {
  const origin = "https://test.invalid",
    hex = () => randomBytes(32).toString("hex");
  const binding = {
    schema: "castalia.files-key-binding.v1",
    ownerMemberKey: hex(),
    serviceId: hex(),
    storageAccountId: "trial",
    namespaceId: hex(),
    workspaceId: hex(),
    submissionId: hex(),
    revisionId: hex(),
  };
  const keys = new Map();
  const provider = {
    filesKeyProtocol: FILES_KEY_PROTOCOL,
    getSubject: async () => ({ memberKey: binding.ownerMemberKey }),
    requestFilesServiceAuthentication() {
      throw Error("unexpected login");
    },
    async wrapFilesKey(r) {
      await validateFilesRequest("wrap", r, { origin, nowMs: Date.now() });
      const e = {
        schema: "castalia.files-key-envelope.v1",
        binding: r.binding,
        nonce: filesBase64url(randomBytes(12)),
        ciphertext: filesBase64url(randomBytes(48)),
      };
      keys.set(JSON.stringify(e), r.key);
      return e;
    },
    async unwrapFilesKey(r) {
      await validateFilesRequest("unwrap", r, { origin, nowMs: Date.now() });
      return { key: keys.get(JSON.stringify(r.envelope)) };
    },
  };
  return { binding, origin, provider, authorized: () => true };
}

function* input(n) {
  for (let i = 0; i < n; i += block) {
    const b = Buffer.alloc(Math.min(block, n - i), (i / block) % 251);
    if (b.length >= 4) b.writeUInt32BE(i);
    yield b;
  }
}
function original(n) {
  validateLength(n);
  const h = hash();
  for (const b of input(n)) h.update(b);
  const row = {
    id: "private-study",
    schema: { id: "example.invoice", version: "1" },
    payload: new TextEncoder().encode(JSON.stringify(sample.invoice)),
    links: [{ workspace: "outside", id: "proof", revision: digest("absent") }],
    contents: [
      { sha256: h.digest("hex"), length: n },
      { sha256: digest("missing"), length: 7 },
    ],
  };
  return { ...row, ...revision(workspace, row) };
}

export async function exchange(
  length,
  reverse,
  context = double(),
  select = () => {},
) {
  const rss = process.memoryUsage().rss,
    start = performance.now();
  const root = mkdtempSync(join(tmpdir(), "s16-packet-")),
    authority = mkdtempSync(join(tmpdir(), "s16-receipts-")),
    ledger = receipts(join(authority, "receipts.db"));
  const [sender, peer] = reverse ? [B, A] : [A, B];
  const grant = (sql) => {
    const binding = {
      ...context.binding,
      revisionId: randomBytes(32).toString("hex"),
    };
    select(binding);
    return {
      ...context,
      binding,
      root,
      ledger,
      sql,
      generation: () => 0,
      app: () => true,
    };
  };
  try {
    const row = original(length),
      first = grant(reverse);
    const t0 = performance.now();
    await save(first, row, input(length));
    const t1 = performance.now();
    let admitted;
    let edited, second;
    await receive(first, row, async (data, stream) => {
      admitted = performance.now();
      assert.deepEqual(data, row);
      assert.equal(peer.inspect(data).title, "Study");
      const update = peer.rename(data, "revised");
      edited = { ...update, ...revision(workspace, update) };
      assert.notEqual(row.revision, edited.revision);
      second = grant(!reverse);
      await save(second, edited, stream);
    });
    const t2 = performance.now();
    await receive(second, edited, async (data, stream) => {
      assert.deepEqual(data, edited);
      assert.equal(sender.inspect(data).title, "revised");
      assert.deepEqual(data.contents, row.contents);
      assert.deepEqual(data.links, row.links);
      assert.deepEqual(
        data.payload,
        new TextEncoder().encode(
          JSON.stringify({ ...sample.invoice, title: "revised" }),
        ),
      );
      let seen = 0;
      for (const b of stream) {
        const wanted = Buffer.alloc(
          Math.min(length - seen, block),
          Math.floor(seen / block) % 251,
        );
        if (wanted.length >= 4) wanted.writeUInt32BE(seen);
        requireValid(b.equals(wanted));
        seen += b.length;
      }
      assert.equal(seen, length);
    });
    const last = performance.now();
    return {
      length,
      reverse,
      baselineRSS: rss,
      peakKiB: process.resourceUsage().maxRSS,
      generationMs: t0 - start,
      saveMs: t1 - t0,
      preReleaseMs: admitted - t1,
      reopenEditReturnMs: t2 - t1,
      finalReadMs: last - t2,
      receiptBytes: statSync(join(authority, "receipts.db")).size,
      diskBytes: readdirSync(root).reduce(
        (n, name) => n + statSync(join(root, name)).size,
        0,
      ),
    };
  } finally {
    ledger.close();
    rmSync(authority, { recursive: true, force: true });
    rmSync(root, { force: true, recursive: true });
  }
}
export const probes = { original, input, receive, save, store };
if (import.meta.main) {
  const length = Number(process.argv[2] ?? 50 * 1024 ** 2 + 131072);
  for (const reverse of [false, true])
    console.log(JSON.stringify(await exchange(length, reverse)));
}
