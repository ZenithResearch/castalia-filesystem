// Filesystem host only. The context is trusted independently of the package.
import {
  buildFilesConsent,
  filesBase64url,
  filesDecodeKey,
  filesWebOrigin,
  parseFilesKeyBinding,
  parseFilesKeyEnvelope,
  FILES_KEY_PROTOCOL,
} from "./files-key-contract.mjs";
import {
  assertSameBinding,
  encryptShipment,
  decryptShipment,
} from "./shipping-contract.mjs";

export const limit = 16 * 1024 * 1024;
const headerLimit = 4096;
export const packageLimit = 4 + headerLimit + limit + 16;
const encoder = new TextEncoder();

function requireState(ok) {
  if (!ok) throw new Error("Files snapshot unavailable");
}

export function session({ provider, origin, binding, signal, authorized }) {
  const expected = parseFilesKeyBinding(binding);
  filesWebOrigin(origin);
  function guard(consent) {
    requireState(
      !signal?.aborted &&
        authorized() === true &&
        !signal?.aborted &&
        provider?.filesKeyProtocol === FILES_KEY_PROTOCOL &&
        [
          "getSubject",
          "wrapFilesKey",
          "unwrapFilesKey",
          "requestFilesServiceAuthentication",
        ].every((name) => typeof provider[name] === "function"),
    );
    if (consent) {
      const now = Date.now();
      requireState(now >= consent.issuedAtMs && now < consent.expiresAtMs);
    }
  }
  // Ignore late provider completions. Only the provider can dismiss its UI.
  function pending(call, consent) {
    return new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const cancel = () => {
        stop();
        reject(new Error("Files approval interrupted"));
      };
      const timer = setTimeout(
        cancel,
        consent ? Math.max(0, consent.expiresAtMs - Date.now()) : 120000,
      );
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        Promise.resolve(call()).then(
          (value) => {
            stop();
            resolve(value);
          },
          () => {
            stop();
            reject(new Error("Files approval unavailable"));
          },
        );
      } catch {
        cancel();
      }
    });
  }
  async function owner(consent) {
    guard(consent);
    const subject = await pending(() => provider.getSubject(), consent);
    guard(consent);
    const key =
      subject.dreggOwnerPublicKey ??
      subject.memberKey ??
      subject.subjectId?.replace(/^did:castalia:member:/, "");
    requireState(key === expected.ownerMemberKey);
  }
  async function approve(operation, body) {
    const consent = await buildFilesConsent(operation, body, origin);
    await owner(consent);
    guard(consent);
    const method = operation === "wrap" ? "wrapFilesKey" : "unwrapFilesKey";
    const result = await pending(
      () => provider[method]({ ...body, consent }),
      consent,
    );
    await owner(consent);
    guard(consent);
    return result;
  }
  guard();
  return { expected, approve, owner, guard };
}

function header(envelope, nonce) {
  return encoder.encode(
    JSON.stringify({ format: "castalia.portable.files.v1", envelope, nonce }),
  );
}

export async function seal(bytes, context) {
  const { expected, approve, owner, guard } = session(context);
  requireState(bytes instanceof Uint8Array && bytes.length <= limit);
  const clear = new Uint8Array(bytes);
  const key = crypto.getRandomValues(new Uint8Array(32));
  try {
    const envelope = parseFilesKeyEnvelope(
      await approve("wrap", {
        binding: expected,
        key: filesBase64url(key),
      }),
    );
    assertSameBinding(expected, envelope.binding);
    guard();
    const { nonce, ciphertext } = await encryptShipment(clear, key, expected);
    const prefix = header(envelope, nonce);
    requireState(prefix.length <= headerLimit);
    const out = new Uint8Array(4 + prefix.length + ciphertext.length);
    new DataView(out.buffer).setUint32(0, prefix.length);
    out.set(prefix, 4);
    out.set(ciphertext, 4 + prefix.length);
    await owner();
    guard();
    return out;
  } finally {
    key.fill(0);
    clear.fill(0);
  }
}

export function inspectPackage(bytes, expected) {
  requireState(
    bytes instanceof Uint8Array &&
      bytes.length >= 20 &&
      bytes.length <= packageLimit,
  );
  const copy = new Uint8Array(bytes);
  const n = new DataView(copy.buffer).getUint32(0);
  const length = copy.length - n - 4;
  requireState(n <= headerLimit && length >= 16 && length <= limit + 16);
  const raw = copy.subarray(4, n + 4);
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new Error("Files snapshot unavailable");
  }
  requireState(parsed);
  const { envelope: supplied, nonce } = parsed;
  const envelope = parseFilesKeyEnvelope(supplied);
  assertSameBinding(expected, envelope.binding);
  filesDecodeKey(nonce, 12);
  const canonical = header(envelope, nonce);
  requireState(
    n === canonical.length && raw.every((b, i) => b === canonical[i]),
  );
  return { envelope, nonce, ciphertext: copy.subarray(n + 4) };
}

export async function unseal(bytes, context) {
  const { expected, approve, owner, guard } = session(context);
  const { envelope, nonce, ciphertext } = inspectPackage(bytes, expected);
  const result = await approve("unwrap", { binding: expected, envelope });
  const key = filesDecodeKey(result.key);
  let clear;
  try {
    guard();
    clear = await decryptShipment(ciphertext, key, expected, nonce);
    await owner();
    guard();
    return clear;
  } catch (error) {
    clear?.fill(0);
    throw error;
  } finally {
    key.fill(0);
  }
}
