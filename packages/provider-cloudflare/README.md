# Cloudflare provider

Apps declare their native Oblaka graph through `defineApp({ resources })`. Config evaluation remains executable code in the deployment process.

## Trusted and generated runtime roles

An operator-authored app can declare:

```ts
runtimeRoles: {
	trusted: 'myapp-trusted-r1',
	generated: 'myapp-generated-r1',
}
```

The metadata is readonly and copied into a frozen object by `defineApp`. It identifies Workers in this exact graph:

```text
proxy
  APP -> trusted
           DB -> D1Database
           IAM -> ServiceReference('propustka-worker')  [optional]
           IAM_DATA_AUTHORITY -> ServiceReference('propustka-worker', 'IamDataAuthority')  [optional]
           GENERATED -> generated
                          DATA -> ServiceReference(trustedName, 'Data')
  IAM -> ServiceReference('propustka-worker')
```

Trusted and generated Workers must disable routes, workers.dev and preview URLs. Generated declares exactly one binding, `DATA`, and no variables, assets or triggers. Its named `Data` binding does not expose the trusted default entrypoint. The trusted artifact must independently validate invocation capabilities on every data operation; graph validation does not implement that runtime authorization.

Full trusted may also bind `IAM_DATA_AUTHORITY`, matching the compiler's exact native reference to `propustka-worker` and named `IamDataAuthority` entrypoint. Default `IAM` remains available for the SDK. Foreign IAM services, unnamed authority references and other entrypoints are refused. Proxy retains default `IAM`; generated still binds only the trusted `Data` entrypoint. Bootstrap has DB only and receives neither IAM binding nor the trusted registration key.

The compiler's trusted wrapper reads `FABRIKA_DATA_IAM_KEY` and passes it as `DataAuthorityCaller.secret` to the separate private IAM data-authority RPC. This is an application registration credential, not a provider deployment credential. Its variable placement is restricted to full trusted; configured pipeline secrets also continue to target full trusted only. Strict rollout config comparison includes the exact named service reference and rejects extra, inherited or unknown service bindings. This does not grant new methods or open authority on generated's `Data` entrypoint.

Worker and D1 names must use the app's `<appId>-` prefix. Worker names and normalized directories must be distinct. Each Worker has a contained relative `dir` and `main`; D1 migrations and asset paths are also bounded. The existing platform-adoption refusal and raw Worker-options allowlist apply to role graphs even under the platform deployment policy. Unknown resources and overridden native resource methods are refused.

Managed environment values and pipeline secrets target the trusted Worker. Environment names cannot shadow bindings or deployment credentials. Managed names cannot collide with trusted variables or pipeline declarations. An app without `runtimeRoles` keeps its deepest-`APP` targeting and existing deployment lifecycle.

## Rollout integration boundary

**Role-mode deployment currently fails before any build, provisioning, migration, secret write or route activation, including dry runs.** The legacy sequential deploy loop cannot provide the required rollout. Its bounded refusal is:

```text
cloudflare: trusted runtime rollout unavailable; bootstrap, private candidate probe and proxy cutover are required
```

Internal integration helpers are exported from their owning source modules:

- `plan.ts`: `resolveRuntimeGraph(root, runtimeRoles)` identifies the three Workers after rejecting Worker cycles and repeated declarations. Call `assertAuthoredGraph` with `appId` and `runtimeRoles` to validate the complete declaration.
- `plan.ts`: `orderRuntimeWorkerConfigs(graph, configs, env)` checks the final native config names and paths and returns generated, trusted, proxy order. This is artifact ordering, not a rollout executor.
- `provider.ts`: `credentialWorker(config, root)` selects the credential recipient; `withManagedEnvironment(config, root, run)` clones the graph with managed values on that recipient. Validate the authored graph before augmentation.

The next rollout coordinator must implement revision-specific trusted and generated Workers, a Data-only trusted bootstrap, generated deployment, full trusted deployment, a production private candidate probe, and proxy switch only after a successful probe. It must install trusted secrets before probing, preserve the previous deployment until the candidate is healthy, and enforce revision ownership and bounded retention. On-disk path and symlink checks must run against the final artifacts before consumption; the current execution refusal does not establish those future deployment checks.

Names with an app prefix and role metadata are declaration bounds, not an account ownership registry or a credential sandbox. Operator-owned compiler files and mutation policy must protect the graph, policy and runtime artifacts. Arbitrary repository code still runs beside the account credential on the existing deployment path; the outstanding custody boundary is tracked in project backlog 86.

## Candidate-first rollout coordinator

`CloudflareCollaborators.runtimeRollout` can now supply a complete provider-private rollout composition. With that composition, `provider.ts` uses `openRuntimeRollout()` instead of the legacy plan. Without it, the refusal above remains in force. A partial composition also fails closed.

The coordinator executes:

1. Build with deployment credential names omitted, then prepare and validate immutable artifacts.
2. Claim immutable stable-proxy ownership by `(accountId, remote proxy name)` for the application/environment scope, then reserve the operation, revision, Worker names and dataset name in private custody.
3. Create a fresh operation-specific candidate D1 and apply checked migration bytes.
4. Upload and activate the registered Data-only trusted bootstrap, with DB only and no secrets or variables.
5. Upload and activate generated, with only its named `DATA` reference.
6. Replace the known bootstrap version with full trusted, including trusted pipeline secrets.
7. Verify the registered revision, D1 identity, action-model digest, IAM generation, trusted kernel and generated health through an operator-owned private service.
8. Upload an inactive stable-proxy version, then select it under expected-predecessor custody and verify activation. Proxy code, IAM bindings, variables and compatibility configuration must remain unchanged; only `APP` changes.

Each effect is marked pending **before** the call. Its receipt is persisted only after positive verification. Interruption, an ambiguous response or lost persistence leaves the operation pending. Neither elapsed time nor a lease permits replay. Repeating an immutable completed operation uses its receipts; changed source, compilation, migrations, secrets or registration produces a fingerprint conflict. All records retain the predecessor. There is no automatic rollback or deletion, including after uncertain cutover.

### Provider-private APIs

All following exports live in `src/runtime-rollout.ts`; no public target/artifact DTO was extended.

| API                                                                                          | Contract                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openRuntimeRollout(input, collaborators)`                                                   | Returns the ordered provider deploy session.                                                                                                                                                    |
| `RuntimeRolloutCollaborators.prepare(input)`                                                 | Operator compiler/registry returns `RuntimeRolloutRecipe`: immutable operation/revision/source, expected proxy version, registered artifact digests, config/module paths and migration digests. |
| `RuntimeRolloutCustody.claim(intent)`                                                        | Reserves immutable identities and returns the durable rollout record.                                                                                                                           |
| `RuntimeRolloutCustody.compareAndSet(previous, next)`                                        | Atomically claims effects and stores receipts; ambiguous pending effects require reconciliation.                                                                                                |
| `createD1RuntimeRolloutCustody(controlD1)`                                                   | Concrete native D1-binding custody implementation. Operator migrations install `RUNTIME_ROLLOUT_CUSTODY_SQL` in private control D1, separate from preview data.                                 |
| `createNativeRuntimeDeployment(options)`                                                     | Concrete Cloudflare HTTP upload, D1, read-back, probe-client and selection adapter. Account credentials stay in the closure.                                                                    |
| `deployCandidate(artifact, datasetId, secrets, signal)`                                      | Returns `{ name, version, digest }`; proxy upload remains inactive.                                                                                                                             |
| `verifyCandidate(input, signal)`                                                             | Returns exact identity/version proof plus positive registration/kernel/generated health. Deadline is 30 seconds; the private verifier must enforce the supplied 32-call ceiling.                |
| `selectProxy({ scope, expectedPriorVersion, candidate, proof, trusted, generated }, signal)` | Rechecks candidate activation versions and runs native activation/read-back through `ProxySelectionGuard.select({ accountId, proxyName }, scope, expectedPriorVersion, proof, effect)`.         |

The native adapter uses Workers script creation, version upload and deployment APIs, version metadata and multipart source read-back, subdomain settings, account custom-domain and zone-route reads, and D1 create/query/read APIs. It refuses candidate-name adoption. Bootstrap and generated names must be absent; full trusted must replace the known bootstrap version. It checks named entrypoints, binding targets, version tags, uploaded source hashes, runtime compatibility and private activation. Provider credentials and secret values are never persisted in the rollout record or embedded in generated artifacts.

Cloudflare does not accept a first upload through the versions API. For each new candidate name, the adapter uses script `PUT` to create and deploy fixed provider-owned deny code, with no bindings, secrets or application handlers. It then disables workers.dev and preview URLs and verifies subdomain settings, custom domains, zone routes, the active deny version, its source, runtime settings and empty bindings. Only after those checks does it upload the registered bootstrap or generated code through the versions API, verify it, recheck privacy and activate it. A creation or privacy failure leaves the effect unresolved; it never triggers a candidate upload, predecessor cutover or blind retry. The existing stable proxy still uses inactive version uploads only. See Cloudflare's [first-upload restriction](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/) and [script upload API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/).

`runtime_proxy_owners` reserves the actual account/proxy pair before candidate cloud effects. Its owner scope cannot be changed or deleted. A different application/environment owner is refused even when app-prefix bounds admit the same remote proxy name; the same owner may deploy successive revisions and replay immutable completed operations. `RUNTIME_ROLLOUT_PROXY_OWNERSHIP_SQL` is the additive operator migration for an existing custody database; the full fresh schema includes it. Previously persisted intents without `accountId` and `proxyName` fail closed and require evidence-driven operator reconciliation before reuse. Do not infer ownership from prefixes or lease age.

### Production composition still required

`defaultCloudflareCollaborators` deliberately has no rollout composition. The concrete frontdoor/bootstrap compiler and candidate registry are still external integration work. Registration must attest that bootstrap has no application HTTP/session handler or invocation issuer; the provider cannot prove arbitrary JavaScript semantics from its digest. This implementation accepts exact, strict-JSON Wrangler configs and registered single-module `index.js` bundles. Unsupported options, assets, additional modules and executable build hooks in those configs fail closed.

The legacy private verifier accepts a bound operator service, not a public candidate URL. The native handler authenticates private probes and checks live registration and kernel state; its trusted compiler hooks supply dedicated read-only synthetic authority and generated health. This package neither reuses end-user JWTs nor installs IAM administration credentials. The native ordered workflow reaches newly named candidates through the fixed private router described below; installation supplies its stable binding.

Cloudflare's inspected deployment API has no expected-prior CAS field. `ProxySelectionGuard` therefore requires provider-private serialized DO custody keyed by the supplied concrete `{ accountId, proxyName }`, covering **all** writers to that resource. The separate scope identifies the owner; it is not the serialization key. The callback-based guard remains supported; native composition uses `NativeRuntimeProxySelection`, which checks D1 ownership/receipts, re-verifies live candidate health and owns activation/read-back. Both paths retain ambiguous writes. Supplying a read-before-write callback without serialization does not satisfy the contract. Native privacy checks enumerate the account's zones with bounded pagination and inspect every zone's Worker routes; denied or malformed inventory reads fail closed. The installation token must permit those reads.

A previously registered stable proxy version is required, including its source-hash tag. Initial stable-proxy installation, asset/multi-module compilation, control-side D1 wiring, probe-server implementation and evidence-driven reconciliation/retention cleanup remain integration work. The coordinator never calls Oblaka's destructive dangling-resource reconciliation. No live Cloudflare bootstrap, service-binding propagation, private probe or cutover guarantee has been established by local tests.

### Native ordered rollout session

`@fabrika/provider-cloudflare/runtime-rollout-native/root` exports `createNativeRuntimeRolloutWorkflow(configuration, ports)`. It consumes compiler/operator-approved R2 keys and SHA-256 pins, without filesystem, Bun compilation or Oblaka inputs. The native and existing checkout-based sessions share the ordered custody executor.

- `handle(reference)` returns a deterministic `{ version, reference, fingerprint }` before effects, so the caller can retain it even if admission returns no response.
- `prepare(reference, signal)` verifies the CHECK artifact, complete Worker bundles, bootstrap approval and migrations, then admits the immutable intent in control D1.
- `execute(handle, step, signal)` runs one ordered effect; `run(handle, signal)` runs the remaining known steps through dataset creation, initialization, DB-only bootstrap, generated, full trusted, private verification, inactive proxy upload and serialized selection.
- `inspect(handle, signal)` reads D1 custody after reconstruction. It returns `not-found`, `ready`, `unknown` or `selected`, including the recorded concrete receipts. Inspection does not require R2 artifact availability. Pending admission remains unresolved and cannot execute again automatically.

`ports.approvals.load(reference, signal)` reads private compiler/registration custody; there is no future-revision approval list in the workflow configuration. The provider strictly parses its receipt with `parseNativeRuntimeRolloutApproval`. It binds source/compilation identity, CHECK execution reference and fixed recipe digest, the R2 CHECK artifact, exact single-module `cloudflare-worker-esm-v1` bundles and metadata, bootstrap key/digest, registration, migrations, predecessor and trusted secret names. The provider derives the exact trusted-name/bootstrap approval from this receipt. The current CHECK artifact format is `bun-server-js-v1`; it is verified as provenance and is not uploaded as a Worker or compiled by this workflow. The compiler must separately supply the fully bundled generated Worker derived from that successful CHECK, the full trusted Worker with immutable definition/schema/environment and private probe hooks, and unchanged stable proxy bytes/settings. A digest verifies bytes; the compiler receipt must establish their provenance and authority.

Rollout custody is keyed by `(scope, operation)` and inspected through `inspect(scope, operation, revision)`. The approval requires `operation === reference`; this is the immutable artifact build reference, not an independently admitted Control run ID. Actual source revision, logical dataset and IAM/model coordinates remain unchanged. Preview and publication of that revision use distinct operations and distinct candidate Worker/physical D1 names. Resource reservations bind scope, operation and revision. CAS excludes any other pending operation in the scope, including operations on the same revision. Exact retries converge; changed revision, intent or resource ownership is refused. Stable proxy/router ownership remains shared, and preparation of a publication does not replace its healthy preview predecessor.

Required top-level `operation` accompanies the private probe input, installed identity, candidate proof, routing input/receipt and selection DTO. The coordinator obtains it from the immutable intent. Parsers reject absent or mismatched operation fields; runtime probe bodies must match the installed operation as well as registration, physical dataset and exact versions. The workflow handle remains `{ version: 1, reference, fingerprint }`.

For existing revision-keyed databases, `native/root` exports the explicit service-owned `migrateD1RuntimeRolloutOperationCustody(database)` operator migration. It validates legacy row coordinates against their immutable intent, maps known stored proof/routing identities to that intent's operation, and copies them into operation-keyed tables in one snapshot-guarded D1 batch. Original rows remain byte-for-byte in `runtime_rollouts_revision_legacy` and `runtime_rollout_resources_revision_legacy`. Pending flags, immutable intent, predecessors and receipts are retained. Constructors never run this migration. Legacy DO state or installed runtime identity without operation remains unchanged and fails closed; migration does not prove fresh health or release an unknown admission.

Approved Worker variable values are strings bounded to 16,384 UTF-8 bytes each, preserved exactly during parsing, upload and read-back. They may contain JSON, wildcard gate paths and whitespace; coordinate and binding-name validation remains separate. The canonical proxy manifest comes from `@fabrika/proxy-contract`: `{ apps: [{ id, hosts: [publicHost], upstream: 'APP', scheme: 'https', gates: { rules: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }] } }] }`. `hosts` is plural and no top-level version is required. These are private compiler/operator-approved variables, never model/request-selected environment entries; proxy upload still requires exact equality with predecessor configuration outside `APP`.

`NativeWorkerArtifact` and `NativeCompiledWorkerReference` support the optional declaration `versionMetadataBinding: 'FABRIKA_VERSION'`. The native workflow requires it on full trusted and generated artifacts. Uploads bind `{ name: 'FABRIKA_VERSION', type: 'version_metadata' }`; runtime metadata supplies `{ id, tag, timestamp }`, with the existing `workers/tag` source-digest annotation. The compiled wrappers can independently observe their deployed id/tag instead of embedding unknown version IDs or their own final source hashes. This binding supplies no authority or credentials. Bootstrap and proxy do not receive it through this workflow.

`NativeProbeInput.datasetId`, `RolloutRecord.datasetId` and `CandidateProof.datasetId` identify the physical Cloudflare D1 allocation. Required `CandidateRegistration.logicalDatasetId` identifies the compiler-pinned logical kernel/IAM dataset and participates in registration fingerprints. Both `NativeKernelBinding.datasetId` and the live enrollment snapshot's `datasetId` must match this logical ID. Kernel SQL reads use the logical ID on the actual bound database. The native workflow requires `databaseIdBinding: 'FABRIKA_DATABASE_ID'` only on full trusted artifacts; upload injects the physical allocation ID as plaintext alongside `DB` and verifies both through native read-back. The private probe request must match the installed compiled identity; it cannot replace either ID or choose an IAM target.

Full trusted references also require `candidateIdentityBinding: 'FABRIKA_CANDIDATE_IDENTITY_JSON'`. At trusted upload, the shared coordinator supplies the immutable operation, compiler registration and persisted bootstrap/generated receipts as a fifth optional `deployCandidate` argument, `NativeTrustedCandidateDeployment`. The uploader checks bootstrap name/version/digest against the trusted predecessor and registration, then injects a bounded plaintext `NativeInstalledCandidateIdentity` pin: `{ operation, registration, datasetId, generated, trusted: { name, digest } }`. It verifies exact native binding read-back before activation. Other roles, caller-supplied variables/secrets with this binding name, and missing deployment receipts are refused. The four-argument deployment API remains supported for artifacts without this declaration.

The trusted wrapper calls provider-owned `readNativeCandidateIdentity(env)`, exported from `runtime-rollout-native` and `native/root`, before inspecting enrollment or minting authority. This synchronous helper parses only the installed pin, checks its physical ID against `FABRIKA_DATABASE_ID`, verifies the trusted digest against `FABRIKA_VERSION.tag`, and obtains the actual trusted version from `FABRIKA_VERSION.id`. The result is a complete `NativeProbeInput` for `createNativeCandidateProbeHandler`; that handler requires exact body equality before runtime hooks. The own version ID is supplied by native metadata, not predicted before upload. Neither the first authenticated request nor a self-embedded source digest can establish installed identity.

Full trusted services are exactly `GENERATED`, `IAM`, `IAM_DATA_AUTHORITY` (entrypoint `IamDataAuthority`) and `IAM_DATA_ENROLLMENT_INSPECTION` (entrypoint `IamDataAuthorityInspection`, type `IamDataAuthorityInspectionRpc`), with IAM services targeting operator-pinned `configuration.iamService`. The inspection entrypoint exposes only `inspectEnrollment`; no binding aliases or provisioning entrypoint are accepted. Inspection uses `inspectEnrollment({ registrationId: env.FABRIKA_DATA_INSPECTION_ID, secret: env.FABRIKA_DATA_INSPECTION_KEY }, compiledInput)`. Its independent IAM `DATA_AUTHORITY_INSPECTION_CONFIG` policy binds the exact target, source and published Source receipt. Those values come from immutable compiler custody. This is a read-only credential, not a provisioning mutation key. `FABRIKA_PROBE_SOURCE_KEY` supplies restricted synthetic authority through existing `IAM.mintFromKey`; all three names must appear in approved `secretNames` and operator `trustedSecrets`. Provisioning credential names and binding collisions are refused. Bootstrap, generated, router and proxy receive none of these credentials or the inspection service.

#### Read-only proxy predecessor

`native/root` exports `createNativeProxySelectionReader({ accountId, key, namespace })`, `NativeProxySelectionReadNamespace`, `NativeProxyCurrentVersionInput`, `NativeProxyInitialVersion` and `nativeProxyResourceName`. Its `currentVersion({ scope, proxyName }, signal): Promise<string>` calls authenticated `NativeRuntimeProxySelection.currentVersion(key, { accountId, scope, proxyName })` on the fixed account/proxy DO. It validates resource identity, immutable app/environment owner and the live single 100%-active native version. It shares the selection lane and refuses in-memory, durable or D1 pending writers. Before ownership exists, `RUNTIME_PROXY_SELECTION_CONFIG` must contain exactly one matching operator-pinned `{ scope, proxyName, initialVersion }`; the live version must equal that pin. After positive selection, live version must match the durable selected receipt. It writes no custody and requires no candidate verifier.

#### Fixed private routing and root bindings

The native workflow uses a fixed, operator-owned private router per application/environment. The stable service binding targets that router, not a future revision Worker. `NativeRuntimeProbeRouting`, exported from `runtime-rollout-native/worker`, owns its concrete `(accountId, routerName)` lane. `RUNTIME_PROBE_ROUTER_CUSTODY_SQL` installs immutable owner custody in control D1. The existing `candidateProbes` catalog remains available for the older collaborator API; it is not used by this workflow.

The workflow configuration is:

```ts
{
	accountId, apiToken, key, probeKey, iamService, checkRecipeDigest,
	probeRouter: { name, initialVersion },
	trustedSecrets,
}
```

Its ports are `{ database, artifacts, proxySelections, probeRouting, approvals, transport? }`. `key` is private control RPC authentication; `probeKey` is a distinct, restricted probe credential. The workflow installs `FABRIKA_CANDIDATE_PROBE_KEY` only on full trusted. No administrative credential reaches the router or generated Worker.

The operator DO Worker supplies:

| Binding                                         | Purpose                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| `FABRIKA_ROLLOUT_KEY`                           | Control RPC authentication                                                |
| `FABRIKA_PROBE_KEY`                             | Restricted probe authentication; must differ from the control key         |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Trusted provider API custody                                              |
| `RUNTIME_ROLLOUT_DB`                            | Private control D1, with rollout and router ownership migrations          |
| `RUNTIME_PROBE_ROUTING`                         | Stable `NativeRuntimeProbeRouting` namespace                              |
| `RUNTIME_PROBE_ROUTER_CONFIG`                   | JSON array of `{ scope, proxyName, routerName, binding, initialVersion }` |
| Each configured `binding`                       | Fixed service binding to that scope's router                              |

The selection DO uses `RUNTIME_PROBE_ROUTING` for live re-verification. Its legacy `RUNTIME_CANDIDATE_PROBE` path remains supported when the routing namespace is absent.

The fixed router source is exported as `NATIVE_PRIVATE_PROBE_ROUTER_SOURCE`. It authenticates only `POST /__fabrika/private/candidate-probe`, bounds the body, forwards only to its installed `APP`, and returns 404 for other paths. Its version has only `APP`, the restricted `FABRIKA_PROBE_KEY`, plaintext `ROUTER_NAME`, and native `ROUTER_VERSION` (`version_metadata`) bindings. It receives no D1, IAM, provider token or control RPC key. Native version metadata is included in the authenticated response and checked against the deployment receipt; forwarding through a different router version cannot establish proof.

Router upload and activation use the existing native HTTP implementation, including source/runtime/binding read-back, expected predecessor, disabled workers.dev/preview URLs and absence of custom domains/zone routes. Operator installation must create the private stable router before deploying a Worker that binds it; pin that installation version as `initialVersion`. The native API also supports exclusive first creation with `initialVersion: null`. It first creates binding-free deny code, establishes privacy, and records that concrete deny predecessor before activating a router version.

The DO persists target receipts and a process admission before API effects. It records the uploaded router version and concrete predecessor before activation. Completion atomically stores a receipt and releases only the positively completed process. Ambiguous upload, activation, probing or persistence retains the admission indefinitely across reconstruction. Neither elapsed time nor a matching older proof permits replay. Inspection returns the pending process and last concrete receipt; the workflow includes this routing state alongside coordinator custody. Selection requires the recorded route receipt and repeats live registration/kernel/generated verification through the same concrete routing lane before proxy mutation.

Router mutations require the exact pending coordinator phase 5. Duplicate observers must satisfy that phase when they arrive; once queued, they may receive only the same positively persisted routing receipt, never resend an unknown effect. Fresh `verify(receipt)` also admits exact pending selection phase 7 or completed, nonpending phase 8 whose selected version equals its recorded proxy version. It requires both immutable SQL resource owners, the original current DO/SQL route receipt, bootstrap and candidate receipts, logical/physical dataset coordinates and exact proof. It checks the live frozen proxy version before and after health, retains router source/binding/privacy and candidate-version checks before and after the probe, and rechecks SQL authorization before releasing its durable verification admission. A previous receipt cannot prove current health after restart or replace the current router receipt for a newer candidate. Failed fresh verification remains pending indefinitely.

Local acceptance drives the actual fixed router module, both DO implementations, control D1 custody and the trusted probe with real DataService/frontdoor/kernel queries. Cloudflare API effects, native bindings/storage and external authority fixtures are represented locally. These checks do not establish live Cloudflare propagation or lifecycle behavior. Installation and Builder roots attach these exported resources and private compiler receipts separately; this package does not deploy them.

There is no verified retirement/stop contract in this workflow. Its retained admissions and deployment receipts do not prove quiescence of already-admitted runtime or external dispatch work. A caller must not report successful retirement from a version switch, script deletion, timeout, shutdown, fence age or an older health proof. A future retirement contract needs authoritative logical kernel/registration coordinates and positive closure evidence for unresolved work; the current workflow performs no automatic rollback or deletion.
