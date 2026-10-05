# Private published deployment evidence

`POST /private/published-deployments/resolve` reads evidence for one running,
independently authorized Control deployment. The Node server mounts this route.
It accepts a Bearer credential and the strict JSON body `{ "runId": "<UUID>" }`.
The response is `{ "result": PublishedDeploymentEvidence }`.
Requests are bounded to 16 KiB and HTTP responses to 4 MiB. Authentication
precedes streamed-body reads and registry access.

Configure callers through `FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS`:

```json
[
	{
		"key": "<separate private reader key>",
		"bindingId": "<operator binding UUID>",
		"appId": "<registered app>",
		"env": "<registered environment>"
	}
]
```

The Node composition uses `FABRIKA_ZEROPS_SOURCE_URL` and the separate
`FABRIKA_ZEROPS_SOURCE_PUBLISHED_ARTIFACT_KEY` to call Source's
`/private/published-artifacts/read`. Source serves that credential through
`FABRIKA_SOURCE_PUBLISHED_ARTIFACT_KEY`. Neither credential may be reused for
compiler, enrollment, mutation, delegation refresh, IAM management, or proxy
authentication.

The native entrypoint is `ControlPublishedDeployment` in
`src/published-deployment-worker.ts`. Its method is
`resolvePublishedDeployment({ secret }, { runId })`. It authenticates before
composing Control or Source custody. The operator must supply an actual
native Source configuration or an explicit `DELIVERY_PUBLISHED_ARTIFACT_SOURCE`
port and the same caller configuration. `cloudflareDeliveryPorts` exposes the
actual native Source reader. This entrypoint has no public `fetch` method. Its
deployment graph and deployed runtime compatibility still require verification.

## Evidence and fences

The reader:

1. Resolves the run and the durable hosted binding inside the caller's exact
   binding/app/environment scope. Missing and out-of-scope runs share one 404.
2. Requires a running, noncancelled run, its exact persisted deploy decision,
   live IAM authorization, fresh Source observations, and the existing Control
   registry/policy/approval admission fences.
3. Resolves the original validated Source publication receipt and complete
   connected compiler/IAM/Source enrollment. It checks the model-file digest
   and trusted compiler bundle against that enrollment.
4. Calls the actual read-only Source port with the stored publication operation,
   Source binding, revision, and deploy subject. Caller input contains no SHA,
   paths, files, or artifact location.
5. Requires the historical base/head, current merged commit, pull request, and
   complete model/compiler file contents to match the original evidence.
6. Rechecks the run, decision, registry fence, connected receipt, and publication
   after the Source read.

The returned fields are `runId`, `connected`, `publication`, `subject`,
`observation`, and `mergedFiles`. The type is exported from
`@fabrika/control/published-deployment` and structurally matches the hosted
artifact factory's published evidence contract.

Reading evidence does not dispatch a Source mutation, extend an expired
decision, admit a pending queue item, or establish runtime deployment success.

## Zerops published registration relay

The Node root mounts `POST /private/runtime-preview/published-registration`.
Its exact body is `{ "sourceIdentity": { "kind": "published", "commitSha":
"<40-character SHA>" }, "allocationSha256": "<64-character digest>" }`.
It returns `{ "result": ZeropsPublishedRuntimeRegistration }`, with explicit
`registration.schema: null` when absent. The original `preparedSourceIdentity`
and `privateSourceBinding` are mandatory.

Configure the complete group:

- `FABRIKA_CONTROL_BUILDER_PUBLISHED_ARTIFACT_ORIGIN`: private Builder origin.
- `FABRIKA_CONTROL_BUILDER_PUBLISHED_ARTIFACT_READ_KEY`: Builder's
  `FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY`.
- `FABRIKA_CONTROL_RUNTIME_PUBLISHED_REGISTRATION_CALLERS`: JSON array of
  `{ key, bindingId, appId, env }`, using the caller format above. The Source
  caller uses its separately configured `FABRIKA_SOURCE_PUBLISHED_RUNTIME_KEY`.

An absent group disables the relay. A partial group refuses startup. Inbound
keys must differ from the Builder index read key, published evidence reader,
compiler, Source mutation/preparation/enrollment, provisioning, refresh, and
IAM/proxy credentials. Builder's preparation key is never sent by this relay.

The relay authenticates before reading request streams or SQL. Requests are
bounded to 16 KiB; Builder responses and relay responses are bounded to
2,000,000 bytes. Private exchanges have a 120-second deadline and do not follow
redirects. The only outbound route is Builder's
`/private/zerops-published-artifacts/registration`.

Builder owns the immutable commit-plus-allocation SQL index. Control imports no
Builder runtime factory and creates no copy of that index. It checks the
returned SHA, allocation, app/environment, repository, and private Source
connection/installation against an exact scoped durable hosted binding. It
checks live Control registration before and after the read. Index reads never
fall back to preparation or select the newest run.

For focused fixtures, `@fabrika/control/runtime-published-registration` exports
`createBuilderPublishedRegistrationReader({ origin, key, fetch? })`,
`createRuntimePublishedRegistrationHttp({ repositories, callers, forbiddenKeys,
reader })`, and `runtimePublishedRegistrationConfig(env, source)`.

Live IAM inspection uses exact per-revision permissions automatically enrolled
by the connected private provisioner under reciprocal named operator ceilings.
Configure Control's `inspectionReaders` and IAM's provisioner/reader registration
IDs as described in `REVISION_PROVISIONING.md`. Health preparation still calls
the narrow live inspector; missing or invalidated exact permission refuses it.

## Fixed Zerops namespace startup

`FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES` is an array of immutable initial
namespace registrations accepted by `parseZeropsRuntimeSelectionNamespace`.
It includes the concrete project/proxy coordinates, HTTPS public build source,
exact build commit, initial approved manifest, and initial approved proxy
version. Namespace and proxy-service IDs must be unique.

Install the exported `zerops-runtime-selection` migration bundle before startup.
The server and cron entrypoints explicitly await
`runtime.runtimeNamespaces.enrollNamespaces(signal)` before reconciliation or
serving. Enrollment writes local SQL metadata only. Runtime assembly and head
reads do not enroll missing heads. Removing or changing initial configuration
does not replace an existing approved head.

Selected runtime routes resolve through Source's exact indexed
`{ appId, env, upstream }` lookup. Classic routes without `runtimeRoles` need no
candidate record and must retain their declared upstream. This lookup is not a
private runtime HTTP bridge: probe composition still requires actual project-local
connectivity and independently verified immutable proxy artifact custody.

The Node provider wraps native namespace `provision` and `reconcile` with
`assertUnmanagedNamespace` before any native effect. The check uses retained
initial registrations, including namespace, proxy-service, and project aliases.
Removing runtime configuration does not bypass it. Missing or corrupt custody,
SQL errors, and aborted calls fail closed.

## Native selection composition

The Node root composes `createZeropsNativeRuntimeSelection` with the actual
receipt-capable Zerops API, prepared Source client, fixed namespace registry,
project-local Source bridges, and baked-artifact inspector. It passes the same
returned `.proxyWriter` to `NAMESPACE_PROXY` and the provider's `beforeDeploy`.
Both classic proxy republication and runtime selection use this writer.

Configure these groups together with the fixed namespace and prepared Source
configuration above:

- `FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES`: an array of
  `{ namespaceId, projectId, proxyServiceId, sourceUrl, sourceServiceId, relayKey, candidateProbeKey }`.
- `FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS`: an array of
  `{ key, namespaceId, appId, env }`.

Each caller is restricted to its exact namespace/application/environment. Caller,
Source relay, and candidate probe keys must be distinct from other configured
private credentials. The private Node listener mounts
`/private/runtime-selection/{select,inspect,predecessor}` before public application
routing. An absent group returns 404; a partial group refuses startup.

Artifact reads pin the known proxy version from the retained receipt. The Source
bridge independently checks project-local service/version custody before and
after the read. The inspector compares the baked manifest, actual build commit,
and loaded Caddy configuration using the serving package's canonical recipe.
Missing trusted artifact-dispatch custody refuses verification.

## Zerops placement composition

`createControlRuntimePlacement` supplies both the private preview port and the
queued published placement factory. The Node root gives this factory to the
Zerops provider's fifth argument and shares its actual allocation producer with
the private `/private/runtime-preview/{prepare,inspect}` handlers.

Configure `FABRIKA_CONTROL_ZEROPS_RUNTIME_CREDENTIALS` as an array of
`{ bindingId, appId, env, refs }`. The refs contain the exact declared cursor,
IAM RPC, Data IAM, and integration secret names. Values use operator `env:` refs
or purpose-bound `vault:` refs. The composition obtains `FABRIKA_DATABASE_URL`
from the allocated private PostgreSQL service's native SYSTEM connection string.
Full-mode `FABRIKA_CANDIDATE_PROBE_KEY` comes from the fixed bridge and must match
Source's `FABRIKA_SOURCE_CANDIDATE_PROBE_KEY`.

New full placements use the [revC startup contract](../../docs/specs/zerops-trusted-startup.md).
The scoped reference inventory also supplies `FABRIKA_DATA_INSPECTION_KEY` and
`FABRIKA_PROBE_SOURCE_KEY` through the existing environment/vault resolver. Vault
purpose remains `runtime-trusted:<bindingId>/<appId>/<env>/<runtimeField>` in the
platform scope. The nonsecret inspection registration ID belongs only in the
Source-stamped manifest. Control refuses `FABRIKA_DATA_INSPECTION_ID` references.
The dedicated `FABRIKA_PROBE_SOURCE_KEY` environment value may populate only that
runtime field; matching platform, Source transport, proxy, relay, provisioning or
administrator credentials remain denied. The two new keys must be distinct from
other delivered credentials and the fixed bridge authorities.

Placement admissions retain the original identity, repository/application
exclusions, per-effect claims, and selection request. A retry never repeats an
unknown effect. Preview inspection releases only the original admission after
the retained selection agrees with the current proxy head and exact Source
candidate, and the private capability probe proves live health. Completion is
idempotent; replay cannot remove a successor's exclusions.

After actual native candidate versions are created, the trusted upload wrapper
checks the original plan/source/descriptor, allocation projects/services, attempt,
and version ownership. It reserves the public version assignment in the existing
admission's `version_assignment_json` and `version_assignment_sha256` columns before
calling Source. The reservation is immutable; preview event callbacks are not
assignment custody.
Serialize the public assignment parser's result directly. Preserve the original
allocation document representation rather than reordering its nested provider
fields before comparison with Source custody.

The existing authenticated `POST /private/runtime-preview/allocation` accepts
an explicit assignment lookup:

```ts
{
	bindingId, operationId, revisionId, revisionDigest, placementAttemptId
}
```

`operationId` is the original allocation ID. `placementAttemptId` is the original
placement UUID. This branch returns `{result: {allocation, versionAssignment}}`;
ordinary allocation lookups keep their original response. Source reads the
assignment using its existing scoped Control origin/key. Control rechecks the
original binding, allocation, revision, Source custody, configuration and credential
digests. A claimed admission must retain its original exclusions and version/upload
effect claims. Completed assignment reads are historical observations and cannot
claim or dispatch another placement. Request/response budgets remain 16 KiB/1 MiB,
with a 120-second operation deadline.

Published registration envelopes use Source's public
`ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES` budget (5,079,040 bytes) in both the
Builder reader and the Control reply. Their request budget remains 16,384 bytes.
Merged-file deployment evidence and Cloudflare native approval DTOs retain their
separate budgets.

## Cloudflare queued native attachment

The Cloudflare root wraps the classic provider with
`attachCloudflareNativePublishedProvider`. Durable hosted markers require a
configured native scope. Classic applications keep their existing provider path.
The root factory accepts only its consumed provider bindings; an optional
`nativeTransport` supplies the external Cloudflare HTTP transport for acceptance.

The native group contains these actual ports:

- `RUNTIME_ROLLOUT_DB`: the native workflow custody database.
- `EXECUTION_ARTIFACTS`: the immutable compiler artifact store.
- `RUNTIME_PROXY_SELECTIONS` and `RUNTIME_PROBE_ROUTING`: shared native namespaces.
- `RUNTIME_PUBLISHED_ARTIFACTS`: the private Builder HTTP service.

Operator configuration uses:

- `FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS`: an array of
  `{ bindingId, appId, env, iamService, checkRecipeDigest, probeRouter: { name, initialVersion } }`.
- `FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS`: a private secret containing an array of
  `{ bindingId, secrets }`, including the consumed read-only inspection authority.
- The existing `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`,
  `FABRIKA_ROLLOUT_KEY`, and `FABRIKA_PROBE_KEY`.

Builder `prepare-published` and `load-published` authenticate with
`FABRIKA_ROLLOUT_KEY`. The trusted compiler HTTP credential remains separate.
Absent native configuration disables hosted native execution; partial groups
refuse composition before effects.

Control permanently claims published artifact preparation for the admitted run.
It persists the exact approval reference and receipt before native workflow
effects. The admitted run maps to the artifact's immutable approval reference;
the reference need not equal the run ID. Approval operation equals that reference,
while `source.runId` independently matches the admitted run. The workflow handle
remains `{ version: 1, reference, fingerprint }`. Restart loads only that reference. A lost preparation response retains
unknown custody and cannot prepare a replacement. Every workflow approval read
repeats current Control/IAM admission and fresh merged Source evidence. The
existing neutral engine executes the public native workflow steps.

## Shared native resource graph

Builder alone declares and owns the native proxy-selection and probe-routing
Durable Object namespaces. Control's `fabrika.config.ts` binds references to those
same namespaces, existing rollout D1 database, execution-artifact R2 bucket, and
Builder's private published-artifact service. References declare no provisioning,
adoption, destruction, or migration operations.
Control disables Oblaka's automatic Durable Object deletion because that feature
does not distinguish cross-script references from locally owned classes. Removing
native inventory and scopes removes only the bindings and preserves migration
history; Builder remains responsible for its namespace lifecycle.

Configure `FABRIKA_CONTROL_NATIVE_RUNTIME_RESOURCES` as a nonsecret JSON object:

```ts
{
	accountId: string,
	stage: string,
	scriptName: string,
	builder: {
		name: string,
		rolloutDatabase: { id: string, name: string },
		artifactBucketName: string,
	},
}
```

Use the actual input/output of `cloudflareBuilderResourceRecipe`:

- `accountId` is the owning Cloudflare account and must equal `CLOUDFLARE_ACCOUNT_ID`.
- `stage` is Control's infrastructure stage (`ctx.env`), independent of application environment.
- `scriptName` is the explicit, unqualified operator basename. It has no default.
- `builder.name` is the recipe's actual `builder.name`. It must equal `scriptName`
  locally or `${stage}-${scriptName}` off-local. No prefix is stripped or inferred.
- `builder.rolloutDatabase.id` is the recipe's `RUNTIME_ROLLOUT_DB.database_id`.
  Its name must equal `${builder.name}-rollout` from the same recipe entry.
- `builder.artifactBucketName` is the recipe's `EXECUTION_ARTIFACTS.bucket_name`
  and must equal `${builder.name}-execution-artifacts`.

The parser in `native-runtime-resources.ts` rejects extra fields, malformed names
and UUIDs, account/stage/owner mismatches, and inventory JSON above 16 KiB before
graph assembly. Native scopes and inventory must be configured together. With
neither configured, the classic graph remains available. Credentials remain
pipeline secret names; secret values are never written to generated configuration.

DO and service references use the same local/off-local naming rule and must resolve
to the recipe's exact Builder name. The fixed classes are
`NativeRuntimeProxySelection` and `NativeRuntimeProbeRouting`. D1 and R2 references
use exact recorded identifiers without a stage prefix. Regenerate Control's
Wrangler configuration with `bun run oblaka`, preserving its migration history.

The runtime attachment and locator custody have scoped checks. Native custody is
operation-scoped and preserves the actual revision. Full connected execution still
requires the provider's operation migration and the cooperating preview/publication
roots to use these same operator-recorded resource identities.
