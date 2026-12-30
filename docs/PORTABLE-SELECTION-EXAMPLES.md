# Historical application projection examples

These optional experiments predate the [generic binding](PORTABLE-DATA.md). They are not core requirements or reusable adapters. The fixture helper yields chunks before final validation. Only the buffering example waits for completion. Do not use its stream as a verified source.

This draft is a contract for host adapters. Its executable examples are in [selection tests](../tests/storage-v1-selection.test.mjs) and [the in-process example](../tests/helpers/portable-selection.mjs). It introduces no serialized envelope. Existing domain validators remain authoritative. A host selects a previously validated record, obtains approval for a particular projection and supplies only that projection and the corresponding byte sources to the consumer.

## S10 · Schemas and relationships

Use the [normalized Core vocabulary at 4a5e54d](https://github.com/ZenithResearch/zenith-ontology-normalized/blob/4a5e54d744c0b1ed0e4dc5750ad98eb52dd11bc2/modules/core.jsonld) for shared meanings. Both outputs qualify as zn:Artifact. A selected attachment has a zn:HAS_ARTIFACT relationship. Use the existing [ArtifactRef profile](https://github.com/ZenithResearch/zenith-ontology-normalized/blob/4a5e54d744c0b1ed0e4dc5750ad98eb52dd11bc2/schemas/core.schema.json) for attachment identity, media type, exact byte length and SHA-256. The reference ID is a URI supplied by the host or derived from a real media UUID. It cannot imply access. Keep a source-specific role alongside the reference. Scope record identity by source domain and host workspace. Treat the host revision as an opaque concurrency token.

| Source and example | Approved view | Withheld or application-specific meaning |
|---|---|---|
| Gallery Native MVP 35a16ca, ContractFixtures/contracts/artwork-bundle-v1.md, gallery.artwork-bundle.v1 | Artwork UUID and title, creditedMaker edge to the maker UUID and credited name, display role to selected JPEG | The maker edge specializes provenance attribution (zn:ATTRIBUTED_TO). Retain the credit as supplied. No proof of authorship or reassignment of a persona. Master, preview, private notes and unrequested material stay outside the selection. |
| [Hypha 7b81f28 signed-object/v1](https://github.com/ZenithResearch/hypha-ios/blob/7b81f28ade995c076539f078432fc254c4ac224b/docs/format.md) | Document ID, title, signerKey edge to the key-pair fingerprint and optionally the complete signed PDF | The key fingerprint is a domain reference. Local contact names and trusted bindings remain private. SHA-384 of the original PDF and SHA-256 of the complete selected attachment cover different bytes. Keep the original signed details, sums and signatures intact. |

The role names and edge labels above are local projections. No shared ontology term is reserved for the signer key relationship or a particular file role. No app can infer identity from a displayed name. A full signed PDF discloses its embedded details, sums and signer data. Require explicit whole-file approval for that selection. A metadata-only view must have no PDF stream. A Gallery bundle likewise discloses more than a display-only selection. Preserve originals in the source and reject unsupported rewrites.

## S11 · Storage operations

1. Discover the supported types and versions without requesting the member inventory. The example lists two source profiles.
2. Request one target, purpose, desired fields, relationships, roles and permitted operations. Host mediation binds the approved subset to the caller, owner, workspace and revision. See [scope cases](../tests/storage-v1-disclosure.test.mjs). No ambient list or filesystem access.
3. Read the approved view. Resolve only returned edges and open only returned attachment roles. Distinguish unavailable data and invalid content. Stream by approved reference through a bounded provider. Preserve native limits. On any failed integrity check discard staged bytes before exposing the result as accepted. The example uses small, bounded test fixtures.
4. Submit a supported edit with the revision reviewed. The host checks the current grant and revision at commit time. The demonstration writes an annotation separately, leaving the source intact. A concurrent edit requires a fresh read. A read-only selection cannot commit.
5. Transfer by explicit selection. Keep application export, preview and import in the native codecs. Match source identity and revision, detect conflicts and preserve unknown bytes or refuse the operation. Never infer publication or authority. The example demonstrates in-process projection only. A production bridge would require separate review.

## S12–S13 · Evidence and remaining work

Run the ordinary Node tests with the existing test command. To include both upstream fixture checks, set CASTALIA_GALLERY_FIXTURES to Gallery's ContractFixtures/contracts/fixtures directory and CASTALIA_HYPHA_EXAMPLES to Hypha's format/examples directory. Only use synthetic owner fixtures at the identified revisions.

The Gallery test reads the valid reference bundle and checks its selected JPEG against the manifest. The Hypha test reads the expected report and worked key fingerprint supplied with the pinned invoice. It checks transport, without deriving a signature verdict. The independent consumer uses only the selected view, records and streams. The synthetic host demonstrates a revision-guarded annotation and rejection of stale writes.

Pending work includes production host adapters and domain validation, real permission lifecycle, bounded streaming at source limits, and a cross-implementation edit followed by domain re-import. Hypha's source is a proposed format with fixtures. Keep this contract usable during app development. No changes to existing Castaway contents or Wallet authority are required for the examples.
