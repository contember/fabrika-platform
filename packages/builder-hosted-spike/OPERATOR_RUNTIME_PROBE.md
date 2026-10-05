# Zerops runtime probe operator composition

This document covers the operator-authorized installation of runtime probe
credentials. Control owns production environment and vault-reference delivery.
Provider owns the startup parser and environment contract. Source owns immutable
upload custody. Compiler owns the automatic initializer.

The authoritative startup contract is
[Zerops trusted startup revC](../../docs/specs/zerops-trusted-startup.md), confirmed
2026-10-05T12:54:36Z. It supersedes earlier startup handoffs.

## Integration status

Provider's revC API and Data-core's `createTrustedCandidateHealthFrontdoor` are
implemented and checked for consumption. Independent review and cross-owner
integration are in progress. The private factory is service-only and read-only,
with the same live IAM authority and `Data.open` checks. Compiler owns wiring it
into the fixed private probe. The ordinary public frontdoor remains user-only.
Default emitted startup now has focused genuine service/generated/Data/Postgres
health evidence. Native Source/Control upload, selection and publication joins
remain pending. Existing user-principal image results do not prove service health
in a corrected image.

## Sealed inputs and grant mapping

Read the original checked compiler configuration and its data definition. Use
the canonical provider parser for compiled `candidateProbe` metadata. Do not
derive probe authority from a runtime request or a newer compilation.

1. Require the registered Source application and audience to equal
   `candidateProbe.inspectionInput.source.app` and `.audience`. For this contract,
   application and audience must be equal.
2. Find the exact compiled GET route for `candidateProbe.health.path`. Its action
   must equal `candidateProbe.health.actionId` and have mode `read`.
3. Find that action in the sealed definition. The IAM permission is
   **`action.permission`**, not the action ID. Do not add `runtime.read`.
4. Use the original binding scope and explicit operator-approved scope ceiling.
   A scope-less binding needs explicit approval for a global grant. Existing
   `permits` semantics and the Data operator policy remain authoritative.
5. Require an explicit operator-approved credential expiry in Unix seconds.
   The issuer must already hold the requested permission on that scope.

`data-core/src/invocation.ts` checks the live authority against `action.permission`
and the binding scope. It also enforces the original operator policy. A key grant
does not replace data constraints or authorize another action.

## Existing IAM issuance

Use the existing `IamClient` bound to the sealed Source application. Issue the
credential at an authorized operator enrollment or test assembly with the
operator's real request credentials:

```ts
const result = await iam.issueKey(authorizedOperatorRequest, {
	service: {
		label: probeLabel,
		permissions: [healthAction.permission],
		scope: approvedScope,
	},
	expiresAt: credentialExpiresAt,
})
```

These variables are validated installation inputs, not runtime-selected values.
The existing SDK forwards the issuer credential and request ID. The service mode
creates a new service principal, checks delegation, stores its explicit grant,
and stores only the credential hash in IAM. It returns the opaque key once,
together with the credential and principal IDs.

The current IAM issuer returns `API_KEY_PREFIX` (`px_`) plus 27 base64url
characters from 20 random bytes: 30 UTF-8 bytes. Pass the issued key unchanged.
The provider boundary correction accepts this canonical form for
`FABRIKA_PROBE_SOURCE_KEY` separately
from its existing 32–4,096-byte range. The candidate-probe and inspection-key
minimums remain 32 bytes; credential separation still applies.

Place the returned key in the operator's existing environment or encrypted vault
custody. Retain the returned IDs for management and revocation. Do not print the
key or put it in a manifest, receipt, checked artifact, or generated runtime.
Runtime health uses the existing `mintFromKey` transport for a fresh application
JWT. Live IAM authority must reject revoked, disabled, expired, or foreign-app
credentials. No JWT is persisted.

### Approved local acceptance fixture

The E2E owner may issue a new service credential through
`h.builder.auth.rpc.issueKey`, using `h.alice.token` as the installation issuer,
after verifying all of these sealed inputs:

- The health action is read-only and its permission is exactly `booking.manage`.
- The original binding is scope-less and the original operator ceilings explicitly
  permit the global grant.
- Source application and audience equal the actual registered application.

The service grant is exactly `booking.manage` with `scope: null`. Its credential
expiry is `Math.floor(Date.now() / 1000) + 3600`. Deliver the newly issued opaque key
through Control's environment reference; Alice's token is only the issuer proof.
This scope and one-hour expiry are approved for the local fixture only.
Production continues to require explicit operator scope and expiry inputs.

## Exact inspection reader

Use an operator-authorized narrow inspection registration and its distinct key.
Its policy must match the sealed inspection input's Source application/audience
and exact target. The runtime reader may differ from Source's external reader;
both must inspect the same enabled live target state.

Private Control/IAM reciprocal target enrollment remains the existing
[ADR-0051](../../docs/decisions/0051-derive-runtime-allocation-and-inspection-from-operator-policy.md)
flow. The trusted runtime receives read-only inspection authority, not enrollment
or administrator authority.

## Control reference delivery

The existing `FABRIKA_CONTROL_ZEROPS_RUNTIME_CREDENTIALS` inventory binds each
entry to `{bindingId,appId,env,refs}`. References use existing `env:<name>` or
`vault:<id>` syntax. Control's `parseRuntimePlacementCredentials`, `context`, and
`trustedEnvironment` in `src/node/runtime-placement.ts` own admission, extraction,
collision checks, and delivery. Their v2 integration must pass before use.

| Runtime field                 | Operator source                                   |
| ----------------------------- | ------------------------------------------------- |
| `FABRIKA_DATABASE_URL`        | Control's verified allocation database connection |
| `FABRIKA_CURSOR_KEY`          | Existing scoped runtime reference                 |
| `FABRIKA_IAM_RPC_KEY`         | Existing IAM transport reference                  |
| `FABRIKA_DATA_IAM_KEY`        | Existing Data authority reference                 |
| `FABRIKA_CANDIDATE_PROBE_KEY` | Existing private candidate bridge credential      |
| `FABRIKA_DATA_INSPECTION_KEY` | Exact runtime inspection reader credential        |
| `FABRIKA_PROBE_SOURCE_KEY`    | Newly issued app-bound service credential         |
| Declared integration fields   | Existing operator integration references          |

Inspection, probe-source, bridge, IAM transport, Data IAM, and privileged platform
credentials must remain distinct. Control validates the exact required reference
set; do not widen it or reuse a provisioning, admission, relay, or administrator
key. Generated services receive none of these credentials.

## Startup manifest

Provider's public `@fabrika/provider-zerops/trusted-startup` revC API is on disk and
ready for consumption. Its independent review and full integration are pending:

- Reserved path: `.fabrika/installed-candidate.json`.
- Maximum: 65,536 UTF-8 bytes.
- Exact fields: `{formatVersion:1,attemptId,candidate,kernel,enrollment,
  inspection:{registrationId,input},health:{path,actionId,input,query}}`.
- Inspection registration ID is nonsecret and Source-stamped in the manifest.
  It is not a `FABRIKA_DATA_INSPECTION_ID` environment field.
- The manifest contains no credential or JWT. Its hash is separate from the hash
  of the actual compressed upload bytes.

Source derives the manifest from original sealed custody and the authenticated
persisted version assignment. Compiler mounts it before the listener starts.
Startup performs no candidate SQL wait or new Source HTTP read. Completed upload
and selection receipts remain separate from proof of fresh candidate health.
