import assert from "node:assert/strict";
import test from "node:test";

// Ephemeral scenario model for Filesystem's proposed storage-facing semantics.
// The contexts and records are arranged by the test. Wallet Auth owns app
// authentication, Wallet owns descriptors, custody and envelopes, and
// Verification Core owns proof verification. This models none of those
// operations and defines no production API, wire format or reference encoding.
function scenario() {
  const context = {
    app: "example-desk",
    workspace: "desk A1",
    purpose: "contact preview",
    schema: "synthetic descriptor selection",
    owner: "synthetic owner",
  };
  const state = {
    owner: context.owner,
    revision: 1,
    records: new Map([
      [
        "matrix",
        {
          kind: "matrix",
          label: "Chat",
          identifier: "@member:example.test",
          server: "https://matrix.example.test",
        },
      ],
      [
        "nostr",
        {
          kind: "nostr",
          label: "Relay",
          identifier: "22".repeat(32),
          server: "wss://relay.example.test",
        },
      ],
      [
        "claims",
        {
          displayName: "Example Member",
          headline: "Researcher",
          biography: "Private draft",
        },
      ],
    ]),
  };
  const approvals = new Map();
  // This tuple represents association identity only. Descriptor parsing and
  // input limits remain the Wallet codec's responsibility.
  const binding = ({ kind, identifier, server }) => [kind, identifier, server];

  return {
    context,
    state,
    select(request, recordId, approvedFields) {
      const record = state.records.get(recordId);
      if (request.owner !== state.owner || !record || !approvedFields?.length)
        return undefined;
      const fields = approvedFields.filter(
        (field) =>
          request.fields.includes(field) && Object.hasOwn(record, field),
      );
      if (!fields.length) return undefined;
      const reference = Symbol();
      approvals.set(reference, {
        owner: request.owner,
        app: request.app,
        workspace: request.workspace,
        purpose: request.purpose,
        schema: request.schema,
        revision: state.revision,
        recordId,
        binding: binding(record),
        fields,
      });
      return reference;
    },
    resolve(reference, caller) {
      const approval = approvals.get(reference);
      if (
        !approval ||
        approval.app !== caller.app ||
        approval.workspace !== caller.workspace ||
        approval.purpose !== caller.purpose ||
        approval.schema !== caller.schema ||
        approval.owner !== caller.owner ||
        approval.owner !== state.owner ||
        approval.revision !== state.revision
      )
        return undefined;

      const record = state.records.get(approval.recordId);
      if (
        !record ||
        binding(record).some(
          (value, index) => value !== approval.binding[index],
        )
      )
        return undefined;

      return Object.fromEntries(
        approval.fields.map((field) => [field, record[field]]),
      );
    },
    release(reference) {
      approvals.delete(reference);
    },
  };
}

test("one selection yields exactly the approved Matrix, Nostr, or claims fields", () => {
  const { context, select, resolve } = scenario();
  const contactRequest = {
    ...context,
    fields: ["kind", "identifier", "server"],
  };
  assert.deepEqual(
    resolve(select(contactRequest, "matrix", ["identifier"]), context),
    { identifier: "@member:example.test" },
  );
  assert.deepEqual(
    resolve(select(contactRequest, "nostr", ["kind", "server"]), context),
    { kind: "nostr", server: "wss://relay.example.test" },
  );

  const claimsContext = {
    ...context,
    purpose: "byline",
    schema: "synthetic claim selection",
  };
  const claimsRequest = {
    ...claimsContext,
    fields: ["displayName", "headline", "vault"],
  };
  const selected = select(claimsRequest, "claims", [
    "displayName",
    "biography",
    "vault",
  ]);
  assert.deepEqual(resolve(selected, claimsContext), {
    displayName: "Example Member",
  });
  assert.equal(select(claimsRequest, "vault", ["vault"]), undefined);
});

test("refusal and release prevent disclosure, with idempotent release", () => {
  const { context, select, resolve, release } = scenario();
  const request = { ...context, fields: ["identifier"] };
  assert.equal(select(request, "matrix", null), undefined);
  assert.equal(resolve(undefined, context), undefined);

  const reference = select(request, "matrix", ["identifier"]);
  const priorCopy = resolve(reference, context);
  release(reference);
  release(reference);
  assert.equal(resolve(reference, context), undefined);
  assert.deepEqual(priorCopy, { identifier: "@member:example.test" });
});

test("approval is scoped to application, workspace, purpose, schema, owner and revision", () => {
  const { context, state, select, resolve } = scenario();
  const reference = select({ ...context, fields: ["identifier"] }, "matrix", [
    "identifier",
  ]);
  assert.equal(
    resolve(reference, { ...context, app: "another app" }),
    undefined,
  );
  assert.equal(
    resolve(reference, { ...context, workspace: "desk A2" }),
    undefined,
  );
  assert.equal(
    resolve(reference, { ...context, schema: "another schema" }),
    undefined,
  );
  assert.equal(
    resolve(reference, { ...context, purpose: "another purpose" }),
    undefined,
  );
  assert.equal(
    resolve(reference, { ...context, owner: "another owner" }),
    undefined,
  );
  state.owner = "another owner";
  assert.equal(resolve(reference, context), undefined);
  state.owner = context.owner;
  const matrix = state.records.get("matrix");
  state.records.set("matrix", { ...matrix, label: "Renamed chat" });
  state.revision++;
  assert.equal(resolve(reference, context), undefined);
  assert.deepEqual(
    resolve(
      select({ ...context, fields: ["identifier"] }, "matrix", ["identifier"]),
      context,
    ),
    { identifier: matrix.identifier },
  );
});

test("a reference cannot redirect to a replaced, changed or missing record", () => {
  const { context, state, select, resolve } = scenario();
  const reference = select({ ...context, fields: ["identifier"] }, "matrix", [
    "identifier",
  ]);
  const original = state.records.get("matrix");
  // Hold the revision fixed to exercise the association check independently.
  for (const changed of [
    state.records.get("nostr"),
    { ...original, identifier: "@someone:example.test" },
    { ...original, server: "https://other.example.test" },
  ]) {
    state.records.set("matrix", changed);
    assert.equal(resolve(reference, context), undefined);
  }
  state.records.delete("matrix");
  state.records.set("different record", original);
  assert.equal(resolve(reference, context), undefined);
});
