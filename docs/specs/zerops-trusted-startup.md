# Zerops trusted startup — canonical contract revC

Confirmed by the coordinating owner at **2026-10-05T12:54:36Z** against the final user instructions.

This contract supersedes all earlier startup path, manifest-shape and credential-name
handoffs for the hosted-builder sprint. The provider owns its public types and parsers
at `@fabrika/provider-zerops/trusted-startup`. Implementation evidence belongs in the
[active sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md).

## Manifest and environment

- Reserved path: `.fabrika/installed-candidate.json`.
- Maximum manifest size: **65,536 UTF-8 bytes**.
- Exact manifest fields: `{formatVersion: 1, attemptId, candidate, kernel, enrollment,
  inspection: {registrationId, input}, health: {path, actionId, input, query}}`.
- Reuse the existing candidate, kernel, enrollment, IAM inspection, `JsonObject` and
  `Query` contracts and their parsers. The manifest contains no credentials or JWTs.
- Separate checked compiler metadata remains
  `candidateProbe: {inspectionInput, health}`. Preserve `authorityInspection`.
- Full trusted environment v2 requires the existing four base values
  (`FABRIKA_DATABASE_URL`, `FABRIKA_CURSOR_KEY`, `FABRIKA_IAM_RPC_KEY`,
  `FABRIKA_DATA_IAM_KEY`), `FABRIKA_CANDIDATE_PROBE_KEY`,
  `FABRIKA_DATA_INSPECTION_KEY`, `FABRIKA_PROBE_SOURCE_KEY`, and only declared
  integration values. The inspection registration ID comes from the manifest;
  `FABRIKA_DATA_INSPECTION_ID` is not an allowed environment field.
- Bootstrap v1 is unchanged. Historical full v1 artifacts remain readable; new full
  startup requires v2 and cannot retrofit different bytes into an original CHECK.

## Assignment, upload and startup order

1. Provider creates the actual generated and trusted app versions. Control reserves
   `{attemptId, placement, trustedVersionId, generatedVersionId}` once in the existing
   placement admission before the first trusted Source upload. Exact retries compare
   the same assignment; unknown attempts cannot replace it.
2. Source independently checks that assignment through the existing authenticated
   allocation read, using its optional `placementAttemptId`. Ordinary responses remain
   unchanged; explicit assignment responses contain `{allocation, versionAssignment}`.
3. Source resolves original sealed CHECK/published custody, source identity, descriptor,
   compiled health, kernel and exact IAM inspection authority. It appends the manifest
   only to the trusted role archive and rejects an original reserved-path collision.
4. Source materializes and hashes the exact compressed upload before PUT. Reuse the
   existing mutation ledger with a stable trusted-service/version operation ID. Persist
   the manifest and upload hashes in the immutable intent; unknown uploads do not resend.
5. Trusted upload receipts contain the original `appVersionId`, `sourceIdentity` and
   `descriptorSha256`, plus `installationManifestSha256` and `trustedUploadSha256`.
   Generated receipts retain exactly the original three fields.
6. The emitted trusted entry reads its own fixed-path manifest, checks it against the
   sealed compiler configuration and mounts candidate health before opening its listener.
   Startup does not read or wait for the post-ACTIVE candidate row.
7. After ACTIVE, Source reconciles the completed upload and exact native versions before
   recording candidate custody. Existing Source relay checks retain fresh before/after
   native-version fences around health verification.

Expanded role projection and materialized GZIP each have an **8 MiB** local ceiling.
Public compiler limits remain 65,536 bytes per file and 262,144 bytes combined. Published
delivery still verifies the full exact-commit Git archive under its existing 512 MiB limit.
The manifest hash excludes the enclosing archive hash; that hash is persisted separately.

## Authority and ownership

- Provider owns public startup/environment parsers and role-specific receipt validation.
- Control owns immutable assignment and private environment/vault-reference delivery.
- Source owns manifest materialization and existing upload-ledger custody.
- Compiler owns sealed probe metadata, fixed-file deployment and automatic initialization.
- Root/IAM compose an existing app-bound service credential with the sealed health
  action's permission and explicit operator scope/expiry. App and audience must match
  the registered inspection source. Runtime minting and live narrow inspection use
  existing IAM SDKs; no provisioning or administrator credential reaches the runtime.
- Generated execution receives neither the manifest nor private credentials. Candidate
  health must exercise genuine generated Data access and live IAM authorization.

Recording candidates after ACTIVE is verified. A blocking startup dependency could
create a cycle if native ACTIVE readiness depends on the listener; that platform
dependency has not been measured. This contract avoids assuming the candidate row exists.
