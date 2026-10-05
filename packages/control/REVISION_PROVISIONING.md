# Private revision enrollment

Control owns the immutable compiler reservation and connected IAM/Source receipt. IAM owns target enrollment,
administrator ceilings and live invocation authority. Source owns exact-ref enrollment and GitHub credential custody. Enrollment grants no actor permission
and does not publish, deploy, activate a preview, or allocate provider resources.

## Trust boundary

Only the trusted preview provisioner calls this API. It resolves an existing operator binding,
obtains immutable revision evidence from the authenticated trusted compiler, and supplies the
fresh dataset identity produced by trusted compilation/provisioning. Neither MCP nor generated
code receives its credential or chooses source, placement, constraints or permission ceilings.

Control parses the full revision, validates the definition, and recomputes the files/plan/definition
digest against the independent `revisionId` and `revisionDigest` reference. It separately verifies
the canonical model digest. These checks establish immutable content identity; they do not prove
who authored the evidence. The connected flow calls the actual authenticated `DeliverySourceCompilerPort`;
the private caller cannot provide `modelPaths`, `compiledFiles` or an arbitrary trusted bundle.
Do not expose this API to an ordinary authenticated application or model caller.

The dataset ID is an assertion by that trusted provisioner, not an allocation performed by Control.
The receipt permanently reserves it for one binding/revision. The provisioner must use the same ID
in compiled runtime configuration and fresh dataset installation. The compiler integration test
witnesses that identity through actual compiler output, IAM enrollment and model installation.

## Operator configuration

`FABRIKA_CONTROL_HOSTED_BINDINGS` retains its existing schema. Each entry binds `bindingId` to
the exact existing source and `DeliveryRegistrationIdentityDto`. Obtain the registry identity with
`deliveryRegistrationIdentity(repositories, appId, env)` before configuring compilation/enrollment.

`FABRIKA_CONTROL_REVISION_BINDINGS` is a JSON array, bounded to 64 KiB and 256 entries:

```json
[
	{
		"bindingId": "operator-binding",
		"sourceBindingId": "approved-source",
		"dataRegistrationId": "trusted-data",
		"constraintsDigest": "<64 lowercase hex characters>",
		"permissions": [
			{ "action": "records.read", "scope": null },
			{
				"action": "records.write",
				"scope": { "type": "project", "value": "approved-project" }
			}
		],
		"inspectionReaders": [
			{
				"inspectionRegistrationId": "trusted-runtime-reader",
				"source": { "app": "approved-app", "audience": "approved-app" }
			}
		]
	}
]
```

Permissions must be concrete and unique. For every model action, Control selects the configured
permissions whose action equals the definition's `permission`. A missing match refuses enrollment.
The input cannot replace this list, the data registration, source binding or constraints digest.
IAM independently checks each resulting target/permission set against its operator provisioning
ceiling and pinned invocation sources.

Connected trusted runtime bindings configure `inspectionReaders` with the fixed
IAM reader registration and invocation source. No future dataset, revision, or
action IDs belong in this configuration. Control derives each exact read target
from the reserved compiler-pinned data enrollment and stores its reader/source
pins and original request ID before any effects.

IAM requires reciprocal operator configuration: the provisioner's
`DATA_AUTHORITY_PROVISIONING_CONFIG` entry lists `inspectionRegistrationIds`, and
the reader's `DATA_AUTHORITY_INSPECTION_CONFIG` entry has `targets: []` plus
`provisioningRegistrationIds`. After all metadata-bearing data enrollments,
Control calls the real `enrollInspectionTarget` method for each exact target.
It parses the full result and checks coordinates, source, published registration,
constraints, and full-definition model digest before acceptance.

Trusted runtime code receives only `IAM_DATA_ENROLLMENT_INSPECTION`, bound to
the narrow native `IamDataAuthorityInspection` entrypoint, or the SDK's
`HttpIamDataAuthorityInspectionRpc` over
`/data-authority-inspection/inspectEnrollment`. Its distinct caller key grants
only exact live reads. It receives no provisioning port or secret. IAM owns the
live generation and enrollment digest; stored request pins are not health proof.

Legacy receipts without readers remain distinct immutable identities. Adding
readers to the same reserved revision conflicts rather than modifying historical
custody.

Separate private credentials:

- `FABRIKA_CONTROL_REVISION_PROVISIONING_KEY`: preview provisioner → Control, at least 32 characters.
- `FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION`: IAM's registered private provisioner ID.
- `FABRIKA_IAM_DATA_PROVISIONING_KEY`: Control → IAM provisioning secret, distinct from the Control key.
- `IAM_DATA_PROVISIONING`: native `IamDataAuthorityProvisioningRpc` port. On Bun, Control composes
  the SDK's `HttpIamDataAuthorityProvisioningRpc` using `FABRIKA_IAM_RPC_URL`.
- `FABRIKA_DELIVERY_COMPILER_URL`, `FABRIKA_DELIVERY_COMPILER_KEY` and
  `FABRIKA_DELIVERY_COMPILER_SEMANTICS=readonly-deterministic`: authenticated compiler HTTP on Bun.
- `FABRIKA_ZEROPS_SOURCE_URL` and `FABRIKA_ZEROPS_SOURCE_PROVISIONING_KEY`: Control's Bun client for
  private Source enrollment. Its provisioning key must differ from the Source mutation RPC, Control
  provisioning and IAM provisioning keys. Source configures its matching key as
  `FABRIKA_SOURCE_REVISION_PROVISIONING_KEY`.
- `DELIVERY_SOURCE_REVISION_ENROLLMENT`: the Source-owned private port. Native composition uses
  `createCloudflareDeliverySource(...).revisionBindings` with explicit
  `FABRIKA_SOURCE_REVISION_BINDINGS=[{ sourceBindingId, appId, env }]` opt-in and immutable static
  `FABRIKA_SOURCE_BUILDER_BINDINGS` ceilings. Install Source's exported
  `SOURCE_REVISION_BINDING_MIGRATIONS` explicitly in its private database.

No browser JWT, IAM invocation-service secret or generic administrator credential belongs in a receipt.

## Callable APIs

In-process trusted provisioning code uses
`createConnectedRevisionProvisioner(options).enrollRevision(input, signal)` from
`src/revision-source-provisioning.ts`. The options hold repositories, compiler, IAM and Source ports,
private IAM caller, connected storage and getters for the two operator configurations.
The internal `createRevisionProvisioner` in `src/revision-provisioning.ts` remains the IAM-only enroller;
its receipt alone never admits a static-template publication.

Input:

```ts
{
  bindingId: string
  revisionId: string      // independent immutable reference
  revisionDigest: string
  datasetId: string      // trusted fresh dataset UUID
  modelDigest: string
  revision: {
    id: string
    digest: string
    files: { path: string, content: string }[]
    plan: { summary: string, decisions: string[], acceptance: string[] }
    definition: DataDefinition
  }
}
```

The Bun server accepts private `POST /private/revision-provisioning/enrollRevision`, with the
Control provisioning key as a Bearer credential and this input as JSON. Authentication happens
before body consumption. Body reading is bounded to 1 MiB and five seconds. Success returns
`{ result: receipt }`; responses are `Cache-Control: no-store`. This is outside public Control RPC.
The installation must keep this private path inaccessible through its public proxy routing.

Native provisioning uses the dedicated `ControlRevisionProvisioning` Worker entrypoint exported
by `src/revision-provisioning-worker.ts`. Bind this module only to the trusted provisioner, with
Control's existing D1 database, the configuration above, and IAM's named
`IamDataAuthorityProvisioning` service. Supply explicit compiler/Source ports or the native Source
bindings and authenticated `DELIVERY_COMPILER` service with compiler key and readonly semantics.
Call `enrollRevision({ secret: controlKey }, input)`.
This module supplies no public fetch handler.

The authored Control graph opts into a separate private `vozka-revision-provisioning` Worker when
`FABRIKA_CONTROL_REVISION_BINDINGS` is configured. It requires `FABRIKA_DELIVERY_COMPILER_SERVICE`,
shares Control's `DB` and Source's `SOURCE_MUTATION_DB`, and binds the named IAM
`IamDataAuthorityProvisioning` entrypoint as `IAM_DATA_PROVISIONING`. It has no routes, assets, queue,
or public proxy binding. Its exported `ControlRevisionProvisioning` entrypoint and default entrypoint
both accept the private `enrollRevision({ secret }, input)` call. A trusted Builder can reference
`vozka-revision-provisioning` with the `ControlRevisionProvisioning` entrypoint; the environment prefix
is applied by `ServiceReference`.

The application graph includes a `CONTROL_REVISION_PROVISIONING` resource edge so the graph walker
discovers and provisions the dedicated Worker and its shared databases. Application code does not call
this edge, and the application has no enrollment key. The private entrypoint authenticates before it
parses operator configuration or composes custody ports.

Provision these secrets on that dedicated Worker through the installation's CI secret targeting:
`FABRIKA_CONTROL_REVISION_PROVISIONING_KEY`, `FABRIKA_IAM_DATA_PROVISIONING_KEY`,
`FABRIKA_DELIVERY_COMPILER_KEY`, and `GITHUB_APP_PRIVATE_KEY`. The graph contains names and non-secret
configuration only. The normal Control pipeline targets its application Worker and does not distribute
those secrets to the dedicated provisioning Worker. Source enrollment migrations must also be installed
explicitly. Resource graph construction is not evidence of deployed credentials or installed Source schema.

The request is exactly the input above: `bindingId`, `revisionId`, `revisionDigest`, `datasetId`,
`modelDigest`, and full `revision` evidence. The `datasetId` remains a trusted caller assertion checked
for immutable identity; Control does not extract or independently allocate it from generated TypeScript.
The trusted compiler/provisioner must connect it to the actual compiled Data binding and dataset install.

## Persistence and recovery

1. Validate full revision/definition evidence and the configured operator binding. Enroll the durable
   hosted app/environment marker. Its source ref remains `refs/heads/fabrika/template`.
2. Derive only `refs/heads/fabrika/{revisionId}` and compile using the actual read-only compiler port.
   Validate Source's closed input contract before reserving output or calling IAM.
   Persist the exact bundle, model-file digest and immutable input/configuration identity in
   `delivery_revision_source_enrollments` before IAM or Source effects. Conflicting compiler output
   permanently marks the reservation conflicted and cannot replace its original artifacts. This
   applies before and after acceptance: stored accepted bytes remain intact, but later admission is
   blocked even if the compiler subsequently returns its old output.
3. Reserve the IAM receipt in `delivery_revision_enrollments`, unique by binding/revision and globally
   by dataset. Require its operator configuration digest to equal the compiler reservation before
   reserving IAM targets. Call IAM once per action using stable deterministic request IDs and verify every exact
   target, permission set, and full-definition metadata. When readers are
   configured, reserve their exact requests in the same receipt and admit them
   through IAM after all data targets succeed. Inspection request IDs retain the
   elected receipt ID, action ID, and canonical reader index on every retry.
4. Call Source's private `enrollRevision` port with the exact derived ref, registration and compiler-owned
   `modelPaths`, `compiledFilesSha256` and `trustedSourceBundleSha256`. Verify its complete output identity.
5. Recheck operator configuration and accept the connected receipt through registry-fenced SQL.
   It retains compilation, IAM receipt and Source receipt. Null `receipt_json` remains pending,
   including after IAM-only success or a lost Source response. Retry only the identical enrollment.

The same registry fence brackets compilation, reservation and final acceptance. Compiler conflicts
compare artifact identities, not JSON key order or whitespace; equivalent stored serialization never
replaces the reservation bytes. Source refusal maps to 403, an enrollment conflict to 409, and an
unavailable or unknown transport outcome to 503.

Source's `modelDigest` hashes canonical model-file bytes through `deliveryModelRevisionSha256`.
IAM's `modelDigest` hashes the canonical Data definition. These are distinct identities in the connected
receipt; neither substitutes for the full files/plan/definition revision digest. The compiler bundle ID
is the immutable revision ID, so enrollment and publication pin the same bundle digest.

Publication creation, completion and later stored-publication admission require the connected receipt
for static-template bindings. Historical access compares the embedded compilation against its stored
reservation, verifies model/revision and artifact digests, and publication admission independently
checks the IAM historical receipt. Source independently rechecks its live operator ceiling at lookup.

Concurrent exact retries elect one receipt and reuse its request IDs. A retry repeats IAM's
idempotent enrollment calls, including after prior acceptance; it does not treat an old receipt as
live authority. Changed evidence, dataset, configuration, source or registration cannot overwrite
the reservation. Removing configuration never removes the hosted marker or enables classic deploy.

The reservation's identity also stores the parsed operator binding and permission ceiling, without
credentials. Replay compares the entire parsed winning receipt against the newly derived receipt;
only the elected receipt ID and its deterministic action request IDs may differ. Historical reads
independently reconstruct the receipt from that identity and validate the full revision, model and
configuration digests. Malformed, noncanonical or contradictory storage fails closed before IAM calls.

`repositories.delivery.revisions.accepted(bindingId, revisionId)` exposes the historical immutable
receipt to trusted compiler/provisioner composition, including the Delivery registration digest.
It is not a live authorization check. IAM still intersects current actor authority with its live
administrator ceiling; ceiling change/removal disables the enrolled targets. Control and IAM have
no shared transaction, so an IAM enrollment may remain when final Control acceptance refuses a race.
It never becomes a successful Control receipt through timeout or a new request identity.
