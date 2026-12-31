import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const chrome = pathToFileURL(process.cwd() + "/chrome/");
const { createCastaliaWalletProvider } = await import(
  new URL("provider.js", chrome)
);
const { createFilesKeyHandler, createFilesReplayStore } = await import(
  new URL("files-key-handler.js", chrome)
);
import { seal, unseal } from "../../portable/files/seal.mjs";

const child = spawn("./custody", [], {
  stdio: ["pipe", "ignore", "inherit", "pipe"],
});
const lines = createInterface({ input: child.stdio[3] })[
  Symbol.asyncIterator
]();
async function recv() {
  const next = await lines.next();
  if (next.done || next.value === "FAIL") throw Error("custody unavailable");
  return next.value;
}
const call = async (...fields) => {
  child.stdin.write(fields.join("\t") + "\n");
  return recv();
};
try {
  const owner = await recv(),
    origin = "https://fixture.invalid";
  const binding = {
    schema: "castalia.files-key-binding.v1",
    ownerMemberKey: owner,
    serviceId: "1".repeat(64),
    storageAccountId: "test-account",
    namespaceId: "2".repeat(64),
    workspaceId: "3".repeat(64),
    submissionId: "4".repeat(64),
    revisionId: "5".repeat(64),
  };
  let expectedBinding = Object.freeze(binding);
  let next;
  let session = 0,
    mode = "ok",
    offset = 0,
    replayData,
    grant = true,
    approvals = 0,
    wraps = 0,
    unwraps = 0,
    subject = owner;
  const replay = createFilesReplayStore({
    get: async () => replayData,
    set: async (v) => {
      replayData = v;
    },
  });
  const state = {
    memberKey: owner,
    approvedOrigins: new Set([origin]),
    wrap: async (b, k) => {
      wraps++;
      return JSON.parse(
        await call("wrap", JSON.stringify(b), Buffer.from(k).toString("hex")),
      );
    },
    unwrap: async (b, e) => {
      unwraps++;
      return Buffer.from(
        await call("unwrap", JSON.stringify(b), JSON.stringify(e)),
        "hex",
      );
    },
  };
  const nowMs = () => Date.now() + offset;
  const handler = createFilesKeyHandler({
    runCustody: (fn) => fn(),
    getState: async () => (mode === "locked" ? null : state),
    epoch: () => session,
    nowMs,
    currentOrigin: async () => origin,
    isCurrent: () => true,
    reserve: (c, k) => replay.reserve(c, k, nowMs()),
    confirm: async (summary) => {
      assert.equal(summary.origin, origin);
      assert.deepEqual(
        summary.binding,
        summary.operation === "wrap" && next ? next : expectedBinding,
      );
      approvals++;
      if (mode === "expired") offset = 130000;
      if (mode === "changed") session++;
      if (mode === "revoked") grant = false;
      if (mode === "switched") subject = "e".repeat(64);
      return mode !== "denied";
    },
  });
  const provider = createCastaliaWalletProvider(async ({ method, payload }) => {
    if (method === "castalia.wallet.getSubject")
      return {
        dreggOwnerPublicKey: subject,
        subjectId: "did:castalia:member:" + subject,
      };
    if (method === "castalia.wallet.wrapFilesKey")
      return handler("wrap", payload, origin);
    if (method === "castalia.wallet.unwrapFilesKey")
      return handler("unwrap", payload, origin);
    throw Error("unexpected method");
  });
  const context = { provider, origin, binding, authorized: () => grant };
  const plain = new TextEncoder().encode(
    "opaque synthetic data\0" + crypto.randomUUID(),
  );
  const packet = await seal(plain, context);
  assert.equal(Buffer.from(packet).includes(plain), false);
  assert.deepEqual(await unseal(packet, context), plain);
  assert.deepEqual([approvals, wraps, unwraps], [2, 1, 1]);
  console.log(
    "PASS real public Wallet Core + Chrome provider, handler and replay store, approved wrap/unwrap",
  );
  for (const reason of [
    "locked",
    "denied",
    "expired",
    "changed",
    "revoked",
    "switched",
  ]) {
    mode = reason;
    await assert.rejects(unseal(packet, context));
    console.log("PASS refusal", reason);
    offset = 0;
    grant = true;
    subject = owner;
    mode = "ok";
  }
  const before = approvals;
  await assert.rejects(
    unseal(packet, { ...context, origin: "https://wrong.invalid" }),
  );
  for (const field of [
    "ownerMemberKey",
    "serviceId",
    "storageAccountId",
    "namespaceId",
    "workspaceId",
    "submissionId",
    "revisionId",
  ])
    await assert.rejects(
      unseal(packet, {
        ...context,
        binding: { ...binding, [field]: "f".repeat(64) },
      }),
    );
  assert.equal(approvals, before);
  console.log(
    "PASS wrong origin and all seven binding mismatches without confirmation",
  );
  const damaged = packet.slice();
  damaged[damaged.length - 1] ^= 1;
  await assert.rejects(unseal(damaged, context));
  assert.deepEqual(await unseal(packet, context), plain);
  console.log("PASS damaged content rejected, valid retry after fresh consent");
  expectedBinding = Object.freeze({ ...binding, revisionId: "6".repeat(64) });
  await (
    await import("./peer-run.mjs")
  ).integration(
    { ...context, binding: expectedBinding },
    (b) => {
      next = b;
    },
    () => {
      expectedBinding = next;
    },
  );
  console.log("PASS independent exchange through existing provider");
  const { encrypted } = await import("../s14/exchange.mjs");
  await encrypted(context, (b) => {
    expectedBinding = b;
    next = undefined;
  });
  await (
    await import("../s15/exchange.mjs")
  ).encrypted(context, (b) => {
    expectedBinding = b;
    next = undefined;
  });
  const large = await import("../s16/encrypted.mjs");
  for (const reverse of [false, true]) {
    const counts = [wraps, unwraps];
    const metrics = await large.exchange(
      50 * 1024 ** 2 + 131072,
      reverse,
      context,
      (b) => {
        expectedBinding = b;
        next = undefined;
      },
    );
    assert.deepEqual([wraps, unwraps], [counts[0] + 2, counts[1] + 2]);
    console.log("PASS S16 encrypted trial", JSON.stringify(metrics));
  }
  const e5 = await import("../e5/exchange.mjs");
  for (const n of [52559872, 133169152])
    for (const reverse of [false, true]) {
      const before = [wraps, unwraps, approvals];
      const metrics = await e5.exchange(n, reverse, context, (b) => {
        expectedBinding = b;
        next = undefined;
      });
      assert.deepEqual(
        [wraps, unwraps, approvals],
        [before[0] + 2, before[1] + 2, before[2] + 4],
      );
      console.log("PASS E5 independent exchange", JSON.stringify(metrics));
    }
  const f = e5.fixture(context, (b) => {
    expectedBinding = b;
    next = undefined;
  });
  try {
    const { saveLarge, openLarge } = await import(
      "../../portable/files/v2.mjs"
    );
    const store = f.stores[0](),
      ctx = f.ctx(),
      args = [e5.yes, e5.epoch];
    const hash = await saveLarge(e5.example(65537), store, ctx, ...args);
    for (const reason of [
      "locked",
      "denied",
      "expired",
      "changed",
      "revoked",
      "switched",
    ]) {
      mode = reason;
      await assert.rejects(
        openLarge(store, ctx, hash, ...args),
        /Files unavailable/,
      );
      console.log("PASS E5 refusal", reason);
      offset = 0;
      grant = true;
      subject = owner;
      mode = "ok";
    }
    const view = await openLarge(store, ctx, hash, ...args);
    view.close();
    console.log("PASS E5 retry");
  } finally {
    f.close();
  }
} finally {
  child.stdin.end();
}
