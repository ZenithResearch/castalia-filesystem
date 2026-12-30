// In-process conformance example. The host supplies an approved projection
// after its own validation. No public API, vault parser or grant issuer.
import { createHash } from "node:crypto";

export function artifact(id, mediaType, bytes) {
  return {
    id,
    mediaType,
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function selectedObject(projection, openBytes, commitAnnotation) {
  const selected = structuredClone(projection);
  const supported = ["gallery.artwork-bundle.v1", "signed-object/v1"];
  if (!supported.includes(selected.schema)) throw new Error("unsupported schema");
  const roles = new Map(selected.attachments.map(item => [item.role, item.ref]));
  if (roles.size !== selected.attachments.length) throw new Error("ambiguous role");

  return {
    describe: () => [...supported],
    read: () => structuredClone(selected),
    async *open(role) {
      const ref = roles.get(role);
      if (!ref) throw new Error("unavailable");
      const digest = createHash("sha256");
      let length = 0;
      for await (const chunk of openBytes(ref.id)) {
        length += chunk.length;
        if (length > ref.byteLength) throw new Error("length mismatch");
        digest.update(chunk);
        yield Uint8Array.from(chunk);
      }
      if (length !== ref.byteLength || digest.digest("hex") !== ref.sha256)
        throw new Error("integrity mismatch");
    },
    annotate(text) {
      if (!commitAnnotation) throw new Error("read only");
      if (typeof text !== "string" || !text.trim()) throw new Error("invalid annotation");
      return commitAnnotation(selected.id, selected.revision, text);
    },
  };
}

// Both projections intentionally copy only fields granted in these examples.
// Native media and signed files remain under the domain reader's control.
export function galleryDisplay(manifest, revision) {
  if (manifest.schema !== "gallery.artwork-bundle.v1")
    throw new Error("unsupported schema");
  const display = manifest.assets.find(asset => asset.role === "display");
  if (!display || display.filename !== manifest.display.filename ||
      manifest.artwork.artistID !== manifest.maker.id)
    throw new Error("inconsistent reference");
  return {
    schema: manifest.schema,
    id: manifest.artwork.id,
    revision,
    title: manifest.artwork.title,
    relationship: { kind: "creditedMaker", id: manifest.maker.id, name: manifest.maker.name },
    attachments: [{
      role: "display",
      ref: {
        id: "urn:uuid:" + manifest.display.id.toLowerCase(),
        mediaType: "image/jpeg",
        byteLength: display.byteLength,
        sha256: display.sha256,
      },
    }],
  };
}

export function hyphaDocument(report, keysFingerprint, attachmentId, signedPdf, revision) {
  return {
    schema: "signed-object/v1",
    id: report.id,
    revision,
    title: report.title,
    relationship: { kind: "signerKey", id: keysFingerprint },
    attachments: signedPdf === undefined ? [] : [{
      role: "signedPdf",
      ref: artifact(attachmentId, "application/pdf", signedPdf),
    }],
  };
}
