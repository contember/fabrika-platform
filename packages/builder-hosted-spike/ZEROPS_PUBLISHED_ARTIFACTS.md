# Private published Zerops artifact transport

`src/hosted-zerops-published-transport.ts` exposes the Builder-owned immutable
published index through two private HTTP operations. The composition root creates
`createHostedZeropsPublishedArtifacts` with the actual Source prepared-artifact
inspection port and admitted Control evidence resolver, then mounts the handler.
Migration `src/persistence/migrations/0005_hosted_published_artifacts.sql` owns the SQL index. Transport does
not maintain a second index or dispatch Source builds.

## Handler

```ts
const handler = createHostedZeropsPublishedArtifactsHttp({
	artifacts, // actual HostedZeropsPublishedArtifacts
	readKey, // separate immutable registration reader credential
	prepareKey, // separate run-only approval preparation credential
	forbiddenKeys, // existing compiler, native, provisioning and other private keys
})
```

Keys must be printable ASCII, 32–1024 characters, different from one another, and
absent from `forbiddenKeys`. Root owns approved configuration and environment
names. This module reads no environment variables and selects no default origin.

| POST path                                          | Bearer key   | Strict JSON body                                                                                                               |
| -------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `/private/zerops-published-artifacts/registration` | `readKey`    | `{ "sourceIdentity": { "kind": "published", "commitSha": "<40 lower-case hex>" }, "allocationSha256": "<64 lower-case hex>" }` |
| `/private/zerops-published-artifacts/prepare`      | `prepareKey` | `{ "runId": "<UUID>" }`                                                                                                        |

Both return `{ "result": ZeropsPublishedRuntimeRegistration }`. Missing schema is
explicit `registration.schema: null` on the wire. Source's existing parser returns
the domain representation `AppSchema | undefined`. Loader output must match the
requested merged commit and allocation digest.

Authentication precedes streamed body reads and index access. Requests are limited
to 16 KiB, registration and prepare responses to Source's public
`ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES` (5,079,040 bytes). The body-read deadline is 5 seconds and the
operation deadline is 120 seconds. Responses use `Cache-Control: no-store`.
Query strings, unexpected fields, preview identities and caller-provided artifact
paths are rejected. Failure responses contain fixed error codes, not credentials
or internal exceptions. Lost outcomes do not trigger automatic retries.

## Clients and composition

```ts
const reader = createHostedZeropsPublishedRegistrationClient({
	origin,
	key: readKey,
	fetch,
})
const registration = await reader.resolveRegistration(
	sourceIdentity,
	allocationSha256,
	signal,
)

const resolvePublishedDeployment = createHostedPublishedDeploymentHttpResolver({
	origin: controlOrigin,
	key: controlPublishedEvidenceReadKey,
	fetch,
})
```

Client options are exactly `{ origin, key, fetch? }`. Origins must be HTTP(S)
origins without credentials, paths, queries or fragments. Requests refuse
redirects; streamed responses are bounded, parsed and checked against the requested
immutable identity. Neither client retries.

The Control client calls `/private/published-deployments/resolve` with only
`{ runId }`, parses the complete connected receipt and published evidence, and
requires the returned run ID to match. Its key is independently scoped through
Control's `FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS` configuration. It is not
the Builder prepare key. Deployment evidence responses retain their separate
2,000,000-byte limit.

The actual Source client is `HttpZeropsPreparedArtifactClient` from
`packages/source-zerops/src/prepared-transport.ts`. Its constructor options are
`{ baseUrl, provisioningKey, fetch? }`. Pass only its `inspect` port into the
published factory. This is Source's existing prepared-artifact authority; a new
read-only Source authority requires an explicit Source-owned contract.

Control can mount its scoped Source-facing relay at
`/private/runtime-preview/published-registration` and call the Builder reader over
HTTP. Control retains durable binding/app/environment scope checks. Neither
transport nor a direct immutable index lookup establishes new deployment admission.
