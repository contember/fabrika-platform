# Delivery automation contracts

`DeliveryControlRpcContract` extends the existing `ControlRpcContract`. Composition roots opt in
when they implement the new procedures. Existing routers and client mocks retain their current
contract during integration. All DTOs use version 1 where persisted policy or authorization evidence
is involved. Timestamps use epoch seconds. Policy revisions are positive, monotonically increasing
integers. Policy edits use compare-and-set, including the observed platform revision for project edits.

## Policy

The platform administrator controls one organization's ceiling. PR creation, merge and each
deployment environment have independent `enabled` and `approvalRequired` booleans. The default
permits PR creation without a review and disables merge and all deployments. An unlisted environment
is disabled. A project may disable a capability or add an approval requirement. It cannot enable a
disabled platform capability or remove a platform approval requirement.

`assertProjectDeliveryRestrictions` validates edits against the current ceiling.
`resolveDeliveryPolicy` applies each restriction independently. Stored project policies remain
fail-closed if an administrator later lowers the ceiling. A removed environment does not regain a
deployment capability through project configuration. A missing project restriction inherits the
platform rule.

## Evidence and attribution

IAM owns native OAuth and downstream delegation. Control derives `DeliveryDelegatedActorDto` from
the IAM-verified delegation. A principal, actor or delegation identifier supplied by a client is not
authorization. IAM permissions, resource scope and delegation restrictions must be checked separately
from automation policy. The helpers do not mint credentials or approximate IAM permission intersections.

`DeliveryRevisionDto` names the connected repository, installation, proposed branch, base branch,
base commit, proposed commit and exact registration. GitHub commit IDs are lowercase full 40-digit
object IDs. The registration digest must cover the canonical persisted source/build configuration,
environment coordinates, domain/public origin, trigger configuration, namespace identity and target,
and provider target/artifact envelopes. Integration owns canonical serialization and hashing. A
registration change invalidates the evidence even if the commit is unchanged. Never hash credentials
into registration identity.

Subjects are discriminated by `publish`, `pull-request`, `merge` and `deploy`. A merge binds the PR number,
head/base commits, merge method and check snapshot. Check evidence requires an `identity`:
`{ kind: 'check-run', name, appId }` or `{ kind: 'status', context }`. A check-run from another App,
or a status with the same display name, cannot satisfy a required check-run. Name-only legacy check
evidence is rejected. Checks must name the proposed commit; their order does not affect evidence
identity. Source integration must observe and enforce repository-required checks and branch protection.
A deployment after a merge binds the returned merge commit, including
squash/rebase outcomes, rather than deploying the proposed head. Hosted automation requires non-null
merged-PR evidence; enabling environment deployment never permits an unmerged proposed head. A human
may merge the PR in the repository when automatic merge is disabled. That observed merge can still
earn a deployment decision under the independent environment policy.

`deliveryAutomation.decide` resolves the live policy and observes source/registration before storing
a decision. When approval is required, an authenticated reviewer uses
`deliveryAutomation.recordApproval`. Control copies the persisted decision's subject, policy and
delegated actor into the approval and supplies the reviewer's IAM principal. A review cannot retarget
the decision. Re-evaluation uses the same decision ID and a trusted approval record.

`evaluateDeliveryAutomation` accepts trusted inputs. `assertDeliveryDecision` revalidates trusted
stored evidence immediately before effects. It rejects expired decisions, policy revision changes,
registration/source/check/PR changes and actor changes. Parsers validate structure; they do not prove
authenticity. Never use a caller-supplied decision or approval DTO as authority.

Every hosted deploy trigger must check the relevant environment policy: manual RPC, push webhook and repo
poll. Queue execution, retry, and reconciliation must re-check current policy and exact evidence before
effects. Optional `TriggerDeployRequest.expectedCommitSha` and `decisionId` preserve existing caller
shapes; their absence never exempts an automated trigger from policy. Persist the immutable commit and
decision reference and pass the expected commit into the existing provider resolution API. Existing
native authenticated operator deployment keeps its separate manual trigger contract and authorization
path. It does not fabricate PR evidence or construct a hosted `DeliveryDeploySubjectDto`. Control
classifies these paths from trusted caller/registration state; omitting a decision ID cannot relabel
hosted automation as a native operator deployment.

## Publication before a commit exists

`deliveryPublications.create` accepts `CreateDeliveryPublicationRequest`:
`{ operationId, sourceBindingId, revisionId, revisionDigest, modelFiles, commitMessage }`.
The parser rejects unknown properties, including source coordinates, actor/admin attribution,
check/protection assertions, compiler output, commit identities and write allowlists. Its response is
`DeliveryPublicationDto`: `{ operationId, revisionDigest, publication }`. Creation persists intent;
it does not authorize or perform a source write.

Control resolves `sourceBindingId` to an authorized persisted source and registration. Its injected
`DeliverySourceCompilerPort.compile` receives those resolved identities, `revisionId`, `revisionDigest`,
`modelFiles` and the abort signal. It returns `{ modelPaths, compiledFiles }`; the public client cannot
provide either output. Control supplies stable commit identities/timestamps and observes the base/head
before assembling the immutable intent and trusted bundle.

`revisionDigest` retains the builder's full immutable revision identity, including plan and files.
The parser checks only its lowercase 64-digit SHA-256 shape. Control's trusted revision resolver/compiler
must verify that full identity against its authoritative immutable revision before authorization.
The request contains no plan, so hashing `modelFiles` cannot perform that verification.
`deliveryModelRevisionSha256(modelFiles)` is a separate canonical model-change input digest for
idempotency binding. Bind the operation to the full asserted revision identity and immutable input
digest; never replace `revisionDigest` with that helper's result. Retries must retain the same complete
source/registration snapshot, compiler output and commit metadata.

`DeliveryPublicationSubjectDto` authorizes a prospective publication under the PR capability. It has
no proposed commit SHA. Its publication identity binds source and registration, expected base commit,
expected branch head (null means create only), trusted configuration digest and exact intent digest.
PR-only policy can therefore permit source publication and PR creation without permitting merge or
deploy. A changed input requires a new decision/review.

`assertDeliveryPublicationDecision` binds the private publication request/intent/source to the
trusted publication decision. `assertDeliverySourceMutationDecision` binds PR/merge requests to their
exact decision subjects. Both supplement `assertDeliveryDecision`'s current-policy/time checks.

`source.publishRevision` accepts only `{ operationId, decisionId, publicationId }`. Control loads the
immutable publication by ID, verifies the registered source and derives the `publish` subject from
that stored intent. It must not accept model files, compiler output or an allowlist from this RPC.
For decision requests containing a publication subject, Control likewise resolves the stored
publication and compares the requested identity before evaluating it.

Control assembles `DeliveryPublicationIntentDto` from model file changes and fixed commit metadata.
It constructs `DeliveryTrustedSourceBundleDto` from trusted provider configuration/compiler output.
The bundle contains exact allowed model paths and immutable compiled files. Custody must obtain the
authoritative bundle from trusted storage or an authenticated Control-only boundary and verify it
against the bound source/configuration. A self-consistent client-selected bundle is not authority.
`assertDeliveryPublicationIntent` checks both digests, source/registration bindings, exact path
membership and combined file budgets. Model files cannot overwrite compiled files. Duplicate or
ancestor/descendant file paths are rejected within changes, compiler output and model allowlists,
and across allowlists and compiled paths. Deletion entries also participate in these collision checks.

Files are UTF-8 regular files only. A null model content deletes an authorized path. There are no
shell hooks, executable modes, symlinks, globs or client-selected authorization paths. The combined
publication is limited to 256 files (including deletions), 64 KiB per file and 256 KiB total UTF-8
content across model changes and trusted compiled files. Limits are inclusive. NUL, lone UTF-16
surrogates and non-text control characters are rejected before encoding. Paths reject traversal,
`.git` components, the `.github` parent itself and `.github/workflows` paths, including parent deletion
or replacement. Non-workflow files such as `.github/README.md` remain eligible. Commit metadata
supplies message, author and committer names/emails and fixed epoch-second timestamps; custody must
use these exact values in UTC, not provider wall-clock defaults. Canonical digest helpers parse and
sort file/path collections before hashing. The bundle digest excludes its own `sha256`; the intent
digest excludes only its own `intentSha256`.

Custody verifies the expected base and branch head, constructs the exact tree/commit from model and
compiled files, and checks the upstream object/branch result. The parent is the expected branch head,
or expected base for a new branch. It returns `DeliveryPublishedRevisionDto`, including the actual
commit/branch revision, intent/config digests, parent, operation/decision/publication IDs and actor.
`assertDeliveryPublishedRevision` verifies that receipt against the original request/intent. Only
then does Control use the returned commit to create a `pull-request` subject; it never invents a
prospective commit before publication.

The hosted sequence is:

1. The caller creates a publication with `deliveryPublications.create`. Control persists a source-bound
   intent and trusted compiler bundle. It evaluates
   `{ kind: 'publish', publication: intent.publication }` before any commit exists.
2. The caller sends `source.publishRevision({ operationId, decisionId, publicationId })`. Control
   loads the intent/bundle; custody publishes and returns the actual immutable revision.
3. Control evaluates `{ kind: 'pull-request', revision: receipt.revision,
   expectedCommitSha: receipt.revision.commitSha }`, then creates the PR.
4. Repository observation records an actual merge, automated or human. Control evaluates a deploy
   subject whose `expectedCommitSha` is the observed PR `mergeCommitSha`, not its head SHA.
5. A lost publication response uses `source.status({ operationId })` to recover the original receipt
   and resume at step 3 without making a new publication.

## Private source effects

The optional `SourceConnectionPort.mutations` seam exposes publication, PR creation, merge and
operation status. Control supplies `DeliverySourceBindingDto`, trusted decision, request and abort
signal. Publication also supplies the immutable intent and trusted bundle. Responses carry no token.

Merged-PR observations retain the historical PR/revision base in `baseCommitSha` and require
`currentBaseCommitSha` for the freshly observed target-ref head. PR and protection evidence stay bound
to the historical base/head. For a deployment, Control additionally requires the current target-ref
head and observed merge commit to equal the exact expected deployment commit. For an unmerged PR or
an observation without a PR, an optional current-base witness must equal `baseCommitSha`.

The private compiler request allows 64 KiB of public publication input plus 8 KiB for trusted source
and registration coordinates. Both private transports enforce this combined bound. The public
publication RPC envelope remains capped at 64 KiB.

The optional `SourceConnectionPort.observations` supplies `SourceObservationPort.observe` with resolved
`sourceBinding`, `registration`, optional `pullRequestNumber` and the abort signal. It receives no
credentials or caller actor/check assertions. `DeliverySourceObservationDto` contains source and
registration identities, epoch-second `observedAt`, base/head commits (head may be null), required
check identities, check evidence, optional PR evidence and protection state bound to those same commits.
`parseDeliverySourceObservation` rejects inconsistent PR/check/protection commit chains.
`assertDeliverySourceObservation` compares the snapshot with Control's resolved identities and optional
requested PR number. Neither helper establishes the authenticity or freshness of arbitrary JSON.
Control must obtain this snapshot from the authenticated source owner, check its observation time,
and compare it with the stored decision immediately before authorization/effects. No public RPC accepts
observations as authority; public decision subjects must be checked against freshly resolved trusted evidence.

`assertDeliverySourceMergeObservation` requires an unmerged PR, satisfied protection and successful
evidence for every configured required check identity. Unknown and blocked protection fail closed.
Source-owned protection observation is a branch configuration/check snapshot, not a claim that all
GitHub merge constraints are complete. GitHub's merge endpoint and expected-head precondition remain
the final enforcement of upstream mergeability, with base/head revalidation before the effect.

Source identities are discriminated by provider:

- Zerops: `{ provider: 'zerops', connectionId, installationId, owner, repository, ref, baseRef }`.
- Cloudflare: `{ provider: 'cloudflare', installationId, owner, repository, ref, baseRef }`.

Cloudflare neither needs nor accepts a synthetic connection ID. The generic mutation seam uses this
identity, not Zerops' `ProviderSourceBinding`/`keyed-v2` transport. Each composition resolves its own
custody transport independently. `assertDeliverySourceDecisionBinding` pairs the source with the
trusted decision. Its binding check supplements current-policy/time validation, not replaces it.

The source binding must match the subject's connection/installation/repository and the authorized
persisted connection. The repository must already be connected, registered and verified within the
platform organization. `operationId` is an idempotency key, durably bound to the complete request and
delegated actor. Reusing it with changed content or coordinates is a conflict. Retries return the
original receipt. `deliverySourceOperationRequestSha256` hashes the complete canonical operation
request, intent when publishing, source and actor. The intent binds the trusted bundle by digest.
`assertDeliverySourceMutationResult` validates the receipt's operation, revision,
PR and commit chain. The custody implementation observes upstream branch/PR/check state and uses
GitHub's expected-head merge precondition before mutation. It must refuse a moved base or head.

The GitHub App may hold `contents:write` and `pull_requests:write` for builder effects. Existing deploy
archive/read-token issuance must still explicitly request repository-restricted `contents:read`
tokens. Write credentials never cross the mutation port, browser RPC or builder response.

`StartGitHubSourceConnectionRequest.capability` is an optional credential capability:
`'source-read' | 'builder-write'`. `parseStartGitHubSourceConnectionRequest` defaults omission to
`source-read`; write capability requires explicit opt-in. Control must persist the requested capability
and validate the corresponding App identity throughout setup/recovery. This is separate from the
provider identifier. IAM OAuth scope/grant profiles are also separate from this GitHub credential
capability: the existing builder pairing profile must not gain delivery-write permissions implicitly.
A delivery-write OAuth profile requires its own explicit permissions and verification in IAM/Control.

The public Control HTTP/RPC consumer owns the 64 KiB JSON ingress limit before parsing. These object
parsers cannot cap a request stream and do not claim to do so. Compiled source is produced privately,
so the combined publication content budget is independent of the public JSON ingress budget.
The existing private source transport's 4 MiB wire limit is unchanged.

Custody persists an operation record before external effects. On response loss, Control uses
`source.status({ operationId })`; it resolves the original source, actor and request digest from
authorized stored operation data, not from the client. The private `status` method receives that
`DeliverySourceOperationIdentityDto` plus the IAM-verified actor and abort signal. States are
`not-found`, `pending`, `indeterminate`, `failed` and `completed`. Completed status contains the
original typed publication/PR/merge receipt. `assertDeliverySourceOperationStatus` refuses changed
operation IDs, source, actor or request digest. Control must then apply the corresponding receipt
validator against its original request. An indeterminate operation is reconciled using its original
durable checkpoint/upstream evidence, never blindly repeated with a new operation ID. Status lookup
does not itself authorize another effect, including after a decision expires.

## Integration points

- `packages/control/src/control-rpc.ts`: adopt the extended contract, mount its procedures, and keep
  the new deploy fields in the actual request parser. Enforce the public 64 KiB JSON ingress limit and
  adopt the capability-defaulting setup parser. Publication creation resolves registered sources and
  injects the trusted compiler/revision resolver. Publication/status RPCs resolve stored,
  authorized intents/operations; they never forward caller-owned source bundles or allowlists.
- `packages/control/src/actions.ts` and `packages/control/src/iam.ts`: scoped IAM permissions and
  verified delegated actor attribution; platform policy edits remain administrator-controlled.
- Control repositories/migrations: store versioned policy, decisions, approvals, registration
  identities, immutable publication intents/trusted compiler bundles and idempotent operation
  receipts with atomic compare-and-set.
- `packages/control/src/api/runs.ts`, `webhook.ts`, `repo-poll.ts`, `run-lifecycle.ts`: policy checks
  for every trigger and before queued/reconciled effects; persist/pass the exact expected commit.
- `packages/control/src/node/source-connection.ts`, `node/source-client.ts` and provider composition
  roots: implement the optional private observation and mutation seams, starting with Zerops custody publication and
  operation recovery; Cloudflare resolves installation-only identity in its own source owner.
- `packages/control/src/source-connection/configuration.ts` and `status.ts`: current identity
  validation/projection assumes `contents:read`; integrate the new App capabilities without changing
  deploy-token restriction semantics.
- GitHub App/source validation and manifests: recognize write capabilities while keeping deploy
  tokens explicitly read-only and confined to the connected repository.
- Builder/dashboard: adopt the extended RPC client and open interactive review only when the
  decision outcome is `approval-required`.
- IAM OAuth profiles and Control scopes: keep builder pairing separate from an explicitly granted
  delivery-write profile; verify the real delegated actor before publication creation and effects.

No composition root, database migration, OAuth flow or live deployment is implemented by this contract package.
