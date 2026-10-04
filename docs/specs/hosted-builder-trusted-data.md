# Hosted builder: trusted data boundary

**Design approved on 2026-10-04.** Implement a trusted front door/data service
per application and environment, with generated server code running separately.
[ADR-0049](../decisions/0049-isolate-generated-code-from-app-data.md) records the
decision. Approval establishes the design and implementation direction; it does
not establish implemented guarantees, passing acceptance tests or deployment.

## Requirements and decision boundary

Employees use their own ChatGPT/Claude through MCP; Fabrika runs no LLM. Initial
scope includes custom entities, fields, relations, workflows, UI and generated
server-side business logic. One installation serves one organization, without
multitenancy. Application, project, environment and actor boundaries still apply.

Use shared contracts/logical core with Cloudflare Worker/D1 and Zerops
Bun/Postgres compositions. The Cloudflare backend requires only native Cloudflare
services, not external Node/Postgres hosting.

[ADR-0047](../decisions/0047-select-preconfigured-bindings-and-provision-revision-previews.md)
accepts operator binding selection, automatic authorized preview provisioning,
fresh revision data and healthy-candidate activation. ADR-0049 resolves its
previously open data topology and engine boundary. See the
[active sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md)
for the authoritative product requirements and implementation gates.

[ADR-0050](../decisions/0050-connect-private-preview-routing-artifacts-and-delivery-flows.md)
adds the approved private candidate router, unpublished Zerops prepared-source
identity and publication-chain delegation boundaries. All three seams are approved
for completion; root wiring and connected acceptance remain implementation work.
The [Builder operator inventory](../../packages/builder-hosted-spike/README.md#operator-startup-and-private-collaborators)
maps existing configuration, private collaborators and explicit migrations without
claiming completed default startup.

Execution is a separate axis under
[ADR-0048](../decisions/0048-separate-execution-providers-from-deployment.md).
The user separately authorized only a temporary LIGHT Swarm VM lifecycle probe
in `prg1`: minimum 0, maximum 1 VM, 1 CPU, 1 GB RAM and 5 GB disk, followed by
deletion. Its supplied manual witness is recorded in the active sprint. It proves
neither this data boundary nor a complete hosted product. Further cloud deployment
requires separate approval.

## Source-inspected constraints motivating the design

These are the proposal's source-inspection findings, not a claim that subsequent
in-progress code already meets the design. Recheck the owners' current code at
each implementation gate.

- [ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md)
  keeps public admission and gate evaluation at the proxy. Object/action
  authorization remains separate; a new data service must not evaluate gates.
- The [template runtime](../../packages/builder-hosted-spike/src/templates/runtime.ts)
  imports generated application code into the runtime holding identity and
  database access. Header stripping does not isolate modules in that realm.
- [SqlDatabase](../../packages/platform/src/sql.ts) provides prepared statements
  and atomic ordered `batch()`, not transaction callbacks. Its
  [Postgres implementation](../../packages/platform-node/src/sql-postgres.ts)
  uses `Bun.SQL.begin` internally. DML stays in the common SQL subset; DDL is
  dialect-specific.
- The inspected [runtime](../../packages/builder-hosted-spike/src/runtime.ts)
  stops the selected candidate before replacement startup. The
  [Docker host](../../packages/builder-hosted-spike/src/execution/host.ts)
  allocates application data by project/environment, not revision. These are
  implementation prerequisites, not completed preview guarantees.
- The [Cloudflare provider](../../packages/provider-cloudflare/src/provider.ts)
  targets the deepest `APP` Worker for managed variables/secrets. Its
  [graph validation](../../packages/provider-cloudflare/src/plan.ts) permits
  deployable children only along that chain.
- [Zerops platform facts](../reference/zerops-platform.md#hierarchy-and-isolation)
  establish project-shared networking. Service environment isolation does not
  block networking or explicit cross-service variable references.

## Placement alternatives

Both options require separate generated execution and the same trusted kernel.
Central placement need not mean one shared database.

| Axis                   | Per-app trusted service                        | Central trusted service                           |
| ---------------------- | ---------------------------------------------- | ------------------------------------------------- |
| Custody                | Each deployment holds its dataset credentials  | One service can access multiple apps              |
| Blast radius           | Primarily app/environment scoped               | Shared routing/auth defects and outages           |
| Operations             | More services, bindings and rollouts           | Fewer services; simpler kernel rollout            |
| Isolation              | Physical dataset separation is straightforward | Every call requires correct dataset selection     |
| Cross-app transactions | Explicit separate integration                  | Easier only where storage supports atomicity      |
| Native fit             | Individual Worker D1 bindings                  | Binding provisioning/sharding grows with datasets |

**Accepted choice: per-app.** For a small fleet, independent isolation
outweighs deployment count. Shared code keeps authorization fixes unified.
Central placement becomes preferable if measured provisioning overhead dominates
or concrete cross-app operations justify it. Neither condition is established;
changing placement would require a new decision.

## Native execution and credential custody

### Cloudflare

```text
Browser -> existing proxy -> trusted front door -> generated Worker
                                  ^                    |
                                  +-- data-only RPC ---+
                                  |
                                  D1
```

The trusted Worker holds D1 and trusted IAM access. Generated code receives
neither DB/IAM bindings nor provider/admin credentials. Its data binding targets
a separate data-only entrypoint, requiring an invocation capability on every
call. Connectivity alone grants no authority. Internal Workers have no public
route, `workers_dev: false` and disabled preview URLs.

Use explicit managed roles for proxy, front door and generated code.
The original `CODE` child failed the deployment-chain rule. Change graph
validation, deployment ordering and variable/secret targeting together. Adding
a wrapper to the current `APP` chain is insufficient: deepest-child targeting
could still expose credentials. Trusted artifacts and configuration come from
platform-owned inputs; generated source cannot replace them or add bindings.

Private revision-specific candidate connectivity uses the operator-owned router
approved in ADR-0050. Builder holds a fixed service binding; trusted orchestration
uploads a fixed router version whose `APP` targets the exact trusted candidate.
Router probes require private authentication and exact paths; the router has no
DB/IAM/provider credentials or public endpoint. Serialize changes by concrete
account/router name with durable admissions and target/version evidence before
stable-proxy activation. An injected test fetcher is not production connectivity.

### Zerops

Place trusted Bun/data services and Postgres in a trusted project outside
the generated workload's project/network. Generated code calls bounded HTTPS
operations with an invocation capability. It receives no DSN, IAM key or
service-root credential. Transport authentication cannot replace data
authorization, and an authenticated remote root wrapper is not a scoped API.

Unpublished preview uses a tagged revision/compilation/prepared-artifact identity,
not a fabricated Git commit. Source's private prepared-artifact boundary resolves
checked bytes and allocation from broker custody, accepting no selectable URL or
storage key. Allocate native origins before final compilation; compilation reads
completed immutable receipts and has no provisioning effects. Published delivery
retains the actual exact-commit archive path. Preview does not publish Git.

Swarm orchestrator tokens stay with trusted orchestration. Pool project
networking and configured environment require custody checks; placing Postgres
beside an untrusted pool is insufficient. Keep execution replaceable. Preserve
the existing credential-free, network-disabled local Docker compilation check.
Neither adapter authorization nor VM isolation alone proves data isolation or
deny-all egress.

## Invocation lifecycle and authorization semantics

1. The proxy admits the request and injects IAM identity. The trusted front door
   verifies it, validates input, resolves the deployed action and checks current
   authority.
2. Allocate a random, short-lived opaque capability, stored only as a hash. Bind
   trusted state to project, app, environment, dataset, immutable revision,
   actor/authentication provenance, action, allowed data effects, policy
   generation, expiry, quotas and execution fence.
3. Pass sanitized input, minimal actor information and the capability to generated
   code. Pass no browser cookie or access JWT. Generated code cannot supply
   authoritative actor, environment, revision or dataset coordinates.
4. Each call enforces **current IAM authority ∩ operator ceiling ∩ active app
   policy ∩ invocation/action limits**. Request filters only narrow access.
5. Mutations recheck invocation state and local policy/revision/fence within their
   atomic SQL plan. Reads apply restrictions before returning data. Retry writes
   through bounded idempotency receipts.
6. Completion, cancellation, timeout or revision deactivation closes the
   invocation. Subsequent calls fail; a retained capability cannot start new work.
   Normal completion or invocation expiry does not invalidate separately
   committed outbox dispatch authority; its lifecycle is defined below.

Add a narrow IAM live-authorization inspection contract using existing
session/provenance resolution. This is an approved addition, not an existing
`IamRpc` capability. Signature verification and a JWT permission snapshot do not
establish current session/grant validity. Trusted code alone invokes inspection;
identity never comes from an unverified generated-runtime assertion. Capture the
original source permission snapshot, grant identities and immutable delegation
expiry as upper bounds; current authority can narrow them, never extend them.
Invocation and child dispatch policy generations are checked independently.

Serialize local invocation/policy/revision fences with accepted operations and
prove the race behavior. Abort signals alone do not prevent late writes. Reject
operations authorized after revocation is observed. An already authorized
transaction may finish: IAM and app data have no shared distributed transaction,
so instantaneous cross-service revocation at commit is not promised.

GET/HEAD invocations are read-only regardless of generated requests. Mutations
require declared mutating actions and trusted origin/CSRF checks. Background jobs
need separate policy-bounded service authority, not an expired human capability.
The outbox authority below is the bounded form for committed external
effects, not a general background-job grant.

## Dynamic definitions and mandatory ceilings

Use a restricted JSON AST containing:

- Model: stable entity/field IDs, scalar types, requiredness, unique constraints,
  indexes, relations and deletion rules.
- Actions: validated inputs, HTTP semantics, allowed data operations/transitions.
- Policy: row restrictions and field permissions.
- Workflow: states, transitions, guards and bounded data effects.

Include an AST format version, immutable schema revision, compatible kernel/API
version and definition digest. Parse with shared schemas and validate references,
types and bounds before deployment. Record original source identity separately
from canonical execution meaning; normalization must not silently change stored
revision identities or hashes.

Initial scalars cover text, integer, boolean, explicit decimal representation,
date/time, enum and bounded JSON; relations cover one-to-one, one-to-many and
many-to-many. Arbitrary domain models do not imply unlimited SQL features.
Never evaluate supplied JavaScript, SQL, imports or expressions as definitions.

Each entity gets kernel-owned identity, ownership/scope, version and operation
stamp fields. Mandatory dataset, ownership or explicitly granted scope clauses
sit outside editable policy. Default access is actor-scoped; wider scope requires
trusted grants. App rules may further restrict but cannot disable ceilings,
overwrite protected fields or grant IAM roles. Enforce intersection rather than
attempting general predicate-implication proofs.

Authorize projections, filters, sorting, joins, relation traversal/assignment,
counts, existence checks and aggregates. A hidden field must not leak through
any of these. Reject unsupported combinations. Protected workflow state changes
use transition operations; generic updates cannot override them.

Root results and each relation page expose rows, a nullable count and a nullable
next cursor. Each nested page/count/cursor belongs to its own parent/relation,
independently of root and sibling pagination, at both supported relation edges.
Apply the same authorization restrictions to rows and counts. Signed relation
cursors bind the local query definition and parent chain, retaining predicates,
ordering, projection and target selection. Parsing their shape does not verify
cursor integrity or authorization.

Optional `byIds` selects 1–100 unique row IDs at the root or either relation edge.
It only narrows existing filters and authority. Root selection may narrow a
continuation to its signed parent without replacing the child cursor's restrictions;
nested selection narrows target rows. Possession of an ID grants no access.

Generated server code can calculate values and orchestrate permitted operations.
Authorized code can still make bad business decisions, misuse readable data or
return misleading UI. This boundary does not guarantee business correctness,
bug-free code or prevention of every authorized disclosure. Brokered integration
ceilings do not establish deny-all provider network egress.

## Atomic workflows through existing SQL ports

Expose typed `query`, `mutate` and `transition`, never arbitrary SQL. Compile each
mutation into a fully prepared bounded batch. Known inputs and expected versions
determine its statements. A read followed by JavaScript branching is not an
atomic transaction unless represented in one compiled SQL plan.

For multi-step actions:

- Guard writes with expected versions, row policy and invocation fences.
- Stamp effects with the trusted operation ID.
- Follow required writes with SQL assertions that cause a constraint error when
  the expected effect did not occur.
- Commit domain changes, workflow state, audit/outbox, bounded dispatch authority
  and idempotency receipt together. Use stamped soft deletes; permanent purge is
  trusted maintenance.

Mutations/transitions may declare 1–32 integration effects shaped as
`{ integrationId, payload }`, with losslessly validated JSON object payloads.
Integration IDs resolve trusted operator policy; generated code supplies no URL,
target, headers, credentials, actor/authority, digest or separate effect idempotency
key. The enclosing command's idempotency key covers all effects. An effect-only
`mutate` may have empty domain steps only with nonempty effects; standalone emit
uses that effect-only mutation, not a separate raw integration path. A command
with neither is rejected. Queries cannot emit effects. Omitted effects remain absent,
and a present empty effects array is rejected. Effect-only receipts may contain
no domain changes but must identify committed outbox events.

The trusted facade establishes one explicit `operationId` for the accepted
command and passes that same identity through IAM reservation and SQL/outbox
commit. Generated code cannot choose a separate authority/event operation.
Within the authenticated command's bound actor/revision/input identity, check for
an existing idempotency receipt before requiring fresh reserved authority: an
exact replay returns that receipt and creates no new domain effect,
reservation or outbox event. Only a genuinely new operation may consume freshly
reserved authority; bind its receipt, effects and dispatch authority atomically.
Reject changed input under an existing command identity.

**Zero affected rows do not automatically roll back a batch.** Detecting failure
in JavaScript after `batch()` returns is too late. Assertion statements must
raise SQL errors before commit. Their DDL is dialect-specific; validate both
SQLite/D1 and Postgres contention/rollback semantics. Batch results do not expose
`run()`'s affected-row metadata through the shared port. Reject unsupported plans
rather than inventing transaction callbacks or atomic behavior.

### Durable outbox dispatch authority

This approved separate authority requires explicit dispatch/integration ceilings. The
trusted mutation compiler may create it only for an explicitly permitted effect
within the actor's live authority, operator ceiling, app policy and invocation
limits. It grants no additional human permission or general service access.

Persist the authority with its outbox event in the same batch. Bind it to actor
and verified authentication/grant provenance, project, app, environment, dataset,
immutable revision, action, operation/event ID, policy generation, approved
integration/target, immutable effect payload/digest, expiry, retry budget and
dispatch fence. Store no browser JWT/cookie. Generated code receives neither this
authority nor integration credentials. Trusted IAM inspection must resolve the
recorded provenance against live state, not trust a supplied actor ID.

Normal invocation completion or expiry leaves committed authority usable until
its own deadline. Allow at most 24 hours and three send attempts, further
restricted by approved ceilings and the source grant's validity. Rollback creates
neither event nor authority. Serialize explicit cancellation with mutation commit:
if cancellation wins, the guarded batch fails; if commit wins, domain changes
remain committed. Post-commit cancellation invalidates pending dispatch authority
and fences claimed work before send; it cannot undo an already sent effect.

Treat normal parent invocation completion/expiry separately from cancellation or
revocation. A committed child outbox authority has its own policy generation and
deadline; parent completion/expiry alone does not invalidate it. Preserve original
source grant provenance, permission ceiling and immutable source/delegation expiry
metadata rather than extending them during inspection or reservation. Actual grant
revocation, cancellation and revision deactivation still prevent new dispatch.

Actual session/grant revocation, actor disablement, child dispatch-policy generation change or
revision deactivation invalidates pending authority. Do not silently rebind it to
new policy/revisions. Before each send, the trusted dispatcher checks live IAM
provenance/permissions, current ceilings/policy, expiry, cancellation and dispatch
fence. IAM outage fails closed with bounded deferral. These checks retain the
distributed revocation limit above: a remote effect already authorized/in flight
cannot be atomically cancelled by IAM or rolled back with the database.

Claim events with CAS and a dispatch-specific fence; request invocation closure
is not that fence. Expired/cancelled authority cannot retry. Use one stable
external idempotency key per event across attempts. Database commit and remote
delivery are not atomic: after timeout, crash or lost response, reconcile using
the upstream's idempotency/status contract. Without a safe upstream contract,
record an uncertain outcome and prohibit automatic resend. Lease expiry or a
duplicate queue message must not repeat an uncertain external mutation. No
exactly-once delivery claim follows.

External mutation admission is not an expiring queue lease. Persist an exclusive
active admission with SQL CAS before sending, and serialize cancellation with a
monotonic tombstone. A paused/crashed sender or lost response remains unknown;
clock advance, authority expiry, a new fence, a retry budget or a new attempt
cannot prove that sender closed or permit a duplicate send. Safe upstream status/
idempotency reconciliation may resolve the outcome; absence of such proof blocks
automatic resend. Invocation completion does not close separately committed
dispatch authority, and a dispatch tombstone does not undo an in-flight effect.

## Migrations, preview lifecycle and limits

Diff stable IDs, not display names. Renames preserve identity and physical mapping.
Validate the full target model, relations, policies and workflows. Classify
changes as additive, backfill/rebuild or destructive. Real-environment destructive
changes require explicit migration authority, verified backup/restore and active
revision compatibility checks. Source approval alone is insufficient.

Use dialect-specific D1/Postgres migrations. Preserve existing ledger identities
`(bundle, filename)` and stable locks. Never rename persisted migration files or
recalculate persisted IDs unchecked. Restore must recover data, schema revision,
policy compatibility and ledger together before routing resumes.

An authorized platform job resolves the operator binding, prepares isolated
placement, registers configured literal hosts with proxy/IAM and allocates a new
D1 database or Postgres database per preview revision. No production/staging copy
enters preview. A prepared binding must not depend on unrelated generated
service-ID registration.

Provision -> migrate -> start -> verify health -> CAS switch routing against
expected selection/fence. Candidate failure preserves the selected runtime and
dataset. Cleanup verifies ownership/selection before deletion. Staging and
production retain separate bindings/datasets; preview selection cannot migrate
or reset them. Candidate placement must permit old and new runtimes to coexist.

Approved data-API limits:

| Boundary           | Limit                                       |
| ------------------ | ------------------------------------------- |
| Request / response | 64 KiB / 256 KiB                            |
| Page size          | Default 25; maximum 100                     |
| Relations / AST    | Depth 2; bounded nodes and selected fields  |
| Invocation         | 30 seconds; 32 data calls                   |
| Mutation           | 64 SQL statements; 100 affected domain rows |

Use opaque policy-bound cursors and fixed-size mutation receipts. Do not expand
arbitrary results after commit. Specify AST node/field caps before implementation.
Delivery's separately approved 64 KiB/file and 256 KiB total trusted-publication
budgets remain an independent implementation/review gate in the active sprint.

Errors: 400 invalid input; 403 capability/action refusal; indistinguishable 404
hidden/unavailable object; 409 CAS conflict; 413 size limit; 429 quota; 503
authority unavailable. Logs contain bounded codes and identifiers, not
credentials, capabilities or row values. Correlate operations/errors with source,
revision and action through existing Operations contracts.

## Dependencies, ownership and acceptance

Reuse existing `zod`, `jose`, Web Crypto, `@fabrika/platform`,
`@fabrika/platform-node` and provider packages. Keep `auth-core` dependency-free.
Use the repository's existing dependency versions. No new third-party runtime
dependency is approved by this design.

Public Contember source inspected: `packages/schema/src/schema/acl.ts`,
`engine-content-api/src/acl/PredicatesInjector.ts`,
`engine-content-api/src/mapper/MapperFactory.ts`, mutation resolver and database
manifest in `contember/contember`. Reuse model/ACL concepts and meaningful edge
cases; evaluate dependency-free schema types separately. Its engine uses
`pg` and repeatable-read callback transactions. Do not adopt that engine or its
tenant subsystem as a demonstrated Worker/D1 implementation.

Implementation ownership boundaries:

1. New data contracts/core: AST/policy compiler and atomic-plan executor.
2. IAM owner: live inspection DTO, implementation and both transports.
3. Provider/infrastructure owner: managed graph, custody, datasets and restore.
4. Runtime owner: invocations, execution fences and preview routing CAS.
5. Template/consumer owner: generated SDK, server entry and model authoring.
6. Integration owner: dual-backend and cross-plane acceptance.

Freeze shared contracts before consumer work. Recheck existing callers before
altering IAM, provider graphs or SQL behavior; retain current port contracts.

Required witnesses: real D1/Postgres behavior; direct-call and cross-app/project/
environment denials; forged actor/capability refusal; revocation/late-effect races;
GET mutation refusal; field/filter/join/count leaks; concurrent transitions;
failed-step rollback; migration restore; fresh revision data and healthy-old
preservation; committed outbox delivery after normal completion; pre/post-commit
cancellation; dispatch revocation/expiry; uncertain-send and duplicate-queue
refusal. Use two distinct application models, such as equipment loans and
purchase approvals, with two differently authorized SSO users. Mocked checks do
not substitute for provider custody and lifecycle witnesses.

## Approved decisions and implementation gates

The user approved the detailed design, including:

1. Per-app/environment trusted topology, separate generated execution and dataset
   ownership.
2. Restricted/versioned AST, supported types/relations, protected fields,
   operator ceilings and workflow enforcement.
3. Invocation capabilities, live IAM intersection, revocation semantics and
   batch-only transaction plans; separate durable outbox authority, approved
   dispatch/integration ceilings, deadline/retry bounds and uncertain-send rules.
4. Managed Cloudflare graph/credential targeting and trusted Zerops project
   placement.
5. Payload/operation limits, migration authority and compatibility/restore rules.

Resolve exact AST node/field caps in the concrete contracts before implementation.
Prove assertion/fencing behavior on both databases, verify native custody claims
and complete provider preview provisioning witnesses before implementation
acceptance. No deny-all egress claim follows without a separate witness. The
execution/check integration proceeds first; data and Delivery integration remain
required for the full product. Freeze and independently review each shared seam,
then verify and locally commit its unit through the coordinating session. Current
review and integration dispositions belong in the active sprint.

Publication delegations bind the durable operation/chain under ADR-0050. A new
flow may establish fresh bounded authority; exact retries keep original actor,
request, delegation and expiry ceilings. Builder stores no source JWT and receives
no Control refresh credential. Fresh authorized observation of an old outcome
does not replace its mutation identity or authorize another dispatch.
