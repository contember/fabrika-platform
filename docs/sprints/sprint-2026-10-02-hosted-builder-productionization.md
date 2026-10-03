# Sprint — Hosted builder productionization (2026-10-02)

**Goal.** Implement and verify one organization's hosted MCP builder with IAM OAuth, durable isolated
execution, policy-bounded Git writes and Control-owned application deployment: Zerops first, then
independent Cloudflare, with both target gates required.

**Theme.** Extend the executable local experiment into an operable hosted implementation and CI
contract. The client writes code; Fabrika runs no model. Passing this sprint establishes local and CI
witnesses, not production readiness or live managed-client compatibility. The user approved
implementation and CI with disjoint subagent units. No public deployment is authorized in this sprint.

## Authoritative product clarification and revised-spec gate

The user clarified the main product goal: employees in small and medium-sized companies build their
own applications using their own ChatGPT/Claude through MCP, with platform-controlled authentication,
authorization, previews, central management and observability. The durable
[product-purpose reference](../reference/overview.md#product-purpose) distinguishes this requirement
from implemented guarantees and architecture approval. Fabrika runs no model. Employees must be able
to propose their own entities, fields, relations, UI and workflows; a predefined requests-only data
API cannot satisfy the general product goal.

The user's subsequent selections establish these **authoritative initial-product requirements**:

- **Cloudflare services only** for the independent Cloudflare data backend; no external Node/Postgres
  hosting is required by that target.
- **Custom model-generated server code**, including app-specific business logic, belongs in initial
  scope; UI and declarative workflows alone are insufficient.
- **Provider-native pairing like IAM and the other services.** The acknowledged leader interpretation
  is shared contracts/logical core with Cloudflare Worker/D1 and Zerops Bun/Postgres implementations.
  This is the required native runtime pattern, not approval of a particular new backend design.

Data topology, engine, invocation capabilities, dependencies and the new backend remain unapproved
pending the detailed proposal. These requirements do not claim implementation or adoption.

**This clarification demands a revised runtime specification.** It does not silently supersede the
approved architecture or authorize a shared data API, per-app composition, editable metadata/schema
policy or declarative definition engine. Data topology and metadata/schema policy remain research
questions requiring the requested detailed proposal and explicit user approval. Keep affected data,
template and consumer work at that gate. Runtime foundation fixes can proceed independently.

The revised proposal must place SSO identity, backend data authorization, default scoped data and
integration permission ceilings, security runtime/secrets, job/preview/publication policy and audit/
operations under structural platform control. Generated code's authorization checks alone are not a
guarantee. Arbitrary backend SQL, raw secrets or a shared-realm authentication bypass are not an
acceptable substitute. Validated declarative data-type/schema/workflow inputs are one proposal to assess,
not a chosen design. State separately what the platform enforces and what remains business correctness:
authorized code can misuse authorized data, so no absolute bug-free/security claim follows.

### Candidate product acceptance — scope/spec approval pending

Keep the fixed starter as a focused implementation witness. Propose these two distinct applications
as the revised product acceptance goal; their detailed scopes, policies and executable specification
need approval before implementation or acceptance gates change:

| Application       | Candidate app-owned model and relations                                                       | Candidate state flow                                 |
| ----------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Equipment loans   | Equipment, loan and employee/borrower references; loans relate borrowers to equipment         | Request → approval → checkout → return               |
| Purchase approval | Purchase, line items and approval decisions; purchases relate requesters, items and approvers | Draft → submission → approval/rejection → completion |

- Generate both from employee chat through MCP, with no platform LLM. Demonstrate different user-
  proposed models, relations, UI and state flows, rather than renaming the same fixed requests table.
- Use two SSO users with distinct app, object and scope permissions. Include successful permitted
  actions and direct-call/cross-user/cross-app/cross-object denials enforced outside generated code.
- Exercise preview, edit and fresh revision preview data, PR publication and policy-enabled merge/
  deploy. Preserve PR-only default and independent merge/environment authority; enable only the
  explicitly permitted operations. Retain healthy old previews on candidate failure.
- Correlate deployed source/revision with central errors and health. Assess central inventory for
  owner, source/revision, policy, live environments, cost limits and backups as product requirements,
  not authorization to implement unapproved operations features.

This candidate is not a passing E2E, release-completion claim or approval of data architecture.
Existing repository/provider gates remain required; real-client/infrastructure acceptance stays in
[backlog 92](../backlog/92-verify-hosted-builder-on-real-infrastructure.md).

## Refs re-verified at HEAD (2026-10-02)

Snapshot: `6b79dbac1705e2ff2796b600e678e88dde24c764` (`6b79dba`). The following code facts were reread
at that baseline before parallel edits. Later integration must recheck changed seams rather than
treating these line numbers as evidence of completed work.

- ✔ Modern-only MCP uses SDK v2, fresh per-request servers, `2026-07-28`, JSON responses and a 160 KB
  body limit — `packages/builder-hosted-spike/src/mcp.ts:22–26,83–93`.
- ✔ Path gates are proxy-owned; MCP currently uses the service path. Builder and runtime verify
  injected identity and enforce project permissions — `packages/builder-hosted-spike/src/schema.ts:30–42`,
  `packages/builder-hosted-spike/src/server.ts:44–64`,
  `packages/builder-hosted-spike/src/service.ts:7–12`.
- ✔ Browser reviews require a human principal and `project.review`; staging always requires exact
  checked, approved source in the spike — `packages/builder-hosted-spike/src/service.ts:98–112`.
  ⚠ This unconditional approval is baseline behavior; hosted approval becomes policy-specific.
- ✔ SQLite stores parsed records and immutable revision digests, interrupts running jobs on startup,
  and serializes edits locally — `packages/builder-hosted-spike/src/store.ts:24–38,60–80,101–125`.
  ⚠ This is not shared Postgres durability or distributed concurrency.
- ✔ Actual Docker checks have no network and receive readonly source and bounded writable output;
  checks and runtimes use an unprivileged user, readonly root, dropped capabilities and resource
  limits — `packages/builder-hosted-spike/src/runtime.ts:83–106,126–143`.
- ⚠ Runtime containers currently share one network and common preview/staging origins. Activation
  checks health before selection and retains previous selection on failure —
  `packages/builder-hosted-spike/src/runtime.ts:146–187`,
  `packages/builder-hosted-spike/src/schema.ts:5–7`.
- ✔ Runtime forwarding strips credentials and response cookies —
  `packages/builder-hosted-spike/src/server.ts:62–78`.
- ✔ Local composition registers builder/runtime separately and routes them through the existing
  proxy — `packages/local-stack/src/builder-spike.ts:39–85`.
- ✔ IAM already owns consent-bound device authorization and uses `jose` for signing. The device
  flow is distinct from the new OAuth flow — `packages/iam/src/device.ts:37–47,106–152`,
  `packages/iam/src/signing.ts:15–27` and [ADR-0042](../decisions/0042-connect-local-builders-through-human-consent.md).
- ✔ Control has typed builder pairing/receipt, app/environment, run and deploy RPC contracts —
  `packages/control-contract/src/rpc.ts:128–185`. No second administrative REST surface is needed.
- ✔ GitHub deployment tokens explicitly request one repository and read-only Contents access —
  `packages/github-app/src/client.ts:142–155`; App identity validation currently models read-only
  contents — `packages/github-app/src/types.ts:28–35`.
- ✔ Runtime ports forbid runtime imports/I/O, and existing Bun adapters implement Postgres/S3/queue
  capabilities — `packages/platform/src/index.ts:1–13`,
  `packages/platform-node/src/index.ts:9–23`.
- ✔ CI already exercises quality, Postgres/S3 tests, build and release-consumer checks —
  `.github/workflows/ci.yml:18–42,43–94,96–139`.

### Follow-up decision and committed evidence

- ✔ Documentation contract committed as `dbe13da`; ADR-0044's historical body remains immutable.
  [ADR-0046](../decisions/0046-trust-exact-managed-cimd-endpoints.md) supersedes only its managed-CIMD
  private-destination requirement. Exact operator-configured HTTPS ChatGPT/Claude metadata endpoints
  and their DNS authority are trusted; redirects are manually rejected, and unregistered client URLs
  are never fetched. Public-only DNS enforcement or a general SSRF-safe fetch layer is not claimed.
- ✔ The YAML correction is committed as `d2f3c2c`; its independent expected build payload separates
  canonical execution meaning from original source identity in
  `packages/installation-zerops/zerops/__tests__/example-app.test.ts:185–228,448–454`. The leader reports passing
  focused witnesses below. This resolves the two old baseline assertion failures; it does not prove
  the full repository suite or hosted system complete.
- ✔ New user-approved creation/preview requirements are recorded in
  [ADR-0047](../decisions/0047-select-preconfigured-bindings-and-provision-revision-previews.md):
  opaque selection of existing operator bindings, concrete-coordinate consent, automatic authorized
  platform preview provisioning and fresh data per revision. These are requirements, not completed
  implementation witnesses. The separate core data API remains unapproved and under investigation.

### Baseline verification supplied by the coordinating session

These are recorded results supplied for `6b79dba`, not tests rerun by the documentation unit:

| Witness                                           | Recorded result                              | Interpretation                                                                                                                                      |
| ------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modern MCP raw HTTP and scripted SDK/workflow E2E | 4 tests, 88 assertions passed                | Local protocol and lifecycle evidence; not ChatGPT/Claude browser evidence                                                                          |
| Builder store suite                               | 6 tests, 17 assertions passed                | SQLite revision/review/restart evidence                                                                                                             |
| Full typecheck, lint, format and release checks   | Passed                                       | Baseline repository/package checks, not hosted infrastructure acceptance                                                                            |
| Main existing test suite                          | 2 known normalized-YAML expectation failures | Existing `packages/installation-zerops/zerops/__tests__/example-app.test.ts` baseline failures; keep visible and classify separately at integration |

Witness sources: `packages/builder-hosted-spike/e2e/protocol.test.ts`,
`packages/builder-hosted-spike/e2e/workflow.test.ts`,
`packages/builder-hosted-spike/src/store.test.ts`, root `package.json:10–20` and the coordinating
session's verification report. This document does not turn that report into a fresh execution record.

**Baseline triage disposition.** The coordinating session identified the two YAML assertions as stale
under [ADR-0043](../decisions/0043-validate-and-render-one-zerops-descriptor-meaning.md): validated
canonical YAML is the execution document; original bytes and digest remain the source identity.
The baseline-test unit corrected the assertions using an independent oracle for canonical meaning
and original-source identity. Review passed and the correction is committed in `d2f3c2c`. The old
failures are fixed, not skipped or waived; this correction is separate from hosted feature behavior.

### Earlier focused verification supplied by the leader

These rows preserve historical checkpoints; use the latest table and dispositions for current gates.

| Witness                                     | Historical result                                                                                                        | Disposition                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| YAML correction witness                     | 21 tests / 67 assertions passed                                                                                          | Review passed; committed `d2f3c2c`; two stale baseline assertions fixed       |
| Leader focused regression                   | 276 tests / 851 assertions passed                                                                                        | Earlier focused check; not a full-suite, hosted E2E or production result      |
| Auth + GitHub / independent GitHub review   | 304 tests / 1,198 assertions; 68 tests / 417 assertions passed                                                           | Earlier unit evidence for `2a486e4` / `9bbf5b9`; later repairs verified below |
| Earlier proxy run                           | 226 tests / 728 assertions passed                                                                                        | Superseded by final 290-test real-Caddy run                                   |
| Earlier IAM Postgres gate / SQL owner check | 201 passed / 2 failed / 870 assertions in 15 files; owner 122 passed / 0 failed / 0 skipped in six files                 | Ledger/timestamp repairs now approved and leader-verified                     |
| Intermediate IAM 597-test run               | 596 passed / 1 failed / 2,373 assertions                                                                                 | Failure corrected, not waived; final 597-pass gate below                      |
| Earlier source checks                       | 30 passed / 1 skipped / 197 assertions in four files; separate real-Postgres recovery 5 passed / 44 assertions, no skips | Overlapping scopes, not summed; final dispatch review and 245-test run below  |
| Runtime integrity re-review                 | 19 passed / 108 assertions in six files; no findings                                                                     | Bounded mocked/in-memory integrity approval; full runtime still partial       |

### Latest evidence supplied by the leader (2026-10-03)

| Witness                              | Reported result                                                                                                                           | Current limit / disposition                                                                                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| IAM + iam-contract full package gate | CPU-leased real-Postgres `bun test packages/iam packages/iam-contract`: 597 passed / 0 failed / 2,389 assertions / 52 files               | SQL/scope repairs approved; final independent review without findings; committed `7632b0d`; not full-repository CI/E2E                                                         |
| IAM quality gates                    | All IAM/iam-contract typechecks green; changed 43 TypeScript files lint-clean; entire IAM + changed contract dprint and diff checks clean | Broader IAM lint exits 0 with four unchanged warnings in `admin/api-keys.ts` / `policies.ts`; not a full-repository clean-lint claim                                           |
| Proxy final gate                     | Real Caddy image `2.10.2`: 290 passed / 0 failed / 0 skipped / 1,502 assertions / 17 files                                                | All three P2 repairs closed; independent review without findings; committed `c84b3c0`; all three typechecks and scoped 13-file lint/dprint/diff green                          |
| Source + GitHub final dispatch gate  | Real Postgres: 245 passed / 0 failed / 0 skipped / 12 files, both suites including hard-crash recovery                                    | Final dispatch review without findings; GitHub optional guard committed `d9d0789`; source uncommitted pending unfrozen Delivery contracts, not full source-workflow acceptance |
| Source/GitHub quality gates          | GitHub/source/provider-Zerops typechecks green; scoped lint/dprint/diff clean                                                             | Narrow dispatch repair verified; Delivery/Control route re-gate remains required                                                                                               |
| SDK delegation transport             | 33 tests / 389 assertions passed                                                                                                          | Independently reviewed without findings; committed `62ab52d`; leased auth typecheck and scoped checks passed                                                                   |
| Runtime leader checks                | Seven files: 20 passed / 113 assertions; separate real-Docker offline check: 1 passed / 3 assertions                                      | Actual Postgres concurrency/fencing/edit-CAS/snapshot-restore with MemoryBlobs, not S3; credential-free CPU-leased Docker check; full runtime still partial                    |
| Hosted consumer                      | 16 boundary tests / 94 assertions                                                                                                         | Incomplete and uncommitted; awaits data/spec and core seams; no live E2E                                                                                                       |

Current repair commits are IAM/contract `7632b0d`, proxy `c84b3c0` and self-contained GitHub optional
dispatch guard `d9d0789`; earlier auth/GitHub/SDK commits remain `2a486e4` / `9bbf5b9` / `62ab52d`.
Runtime and source remain uncommitted. These are supplied witnesses; scopes overlap and counts are not combined.
Whole CI, complete backend/execution integration, fresh preview provisioning and a complete policy-enforced
workflow remain unverified. A test pass does not close an active review fix round.

These counts come from the coordinating session and were not rerun by DOCS. Preserve the original
`6b79dba` baseline table as history; use the committed correction and current focused results for the
present YAML disposition and the latest report for ongoing unit status. Full repository and
cross-plane gates remain open until actually run and recorded.

The additional real Bun HTTP probe exercised SDK → actual IAM `handleDelegationHttp`: success, denial
and a wrong separate service key all passed. Its delegation use case was stubbed; this proves the
transport/handler boundary, not the full OAuth lifecycle. The earlier owner's session-method
expectation correction and affected 10-test pass remain historical; the full IAM/contract gate now
passes. Its actual OIDC-session Worker fixture mints before the live grant with empty token permissions;
bare JWT Worker/RPC inspect, approve, deny and list attempts are refused. Final IAM review
`ses_eff0c36c8ffeRidtc4k5NEZaOd` and proxy repair review `ses_eff160c5cffevZ8OndO3fVbSwA` report no findings.
Proxy escaped-path semantics are transport-observable: Cloudflare `Request.url` is normalized, not
the original raw wire path. The repaired boundary preserves those semantics without claiming raw-wire parity.

### Current unit review disposition

| Unit                                                  | Review disposition                                                                                                                            | Required next gate                                                                                                                                                            |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| auth-seams / WU1                                      | Committed `2a486e4` and SDK transport `62ab52d`; both reviewed without findings; local-port fix done                                          | Retain focused transport witnesses; full IAM OAuth/proxy integration remains independently gated                                                                              |
| delivery-seams / WU6                                  | After one fix, remaining P1 findings; another unit fix round and re-gate required                                                             | Correct publication ingress, 64 KiB/256 KiB budget consistency and ancestor-path handling; do not claim the seam frozen or publication workflow complete                      |
| GitHub / WU3                                          | Earlier profile commit `9bbf5b9`; self-contained optional dispatch guard committed `d9d0789`; final dispatch review without findings          | Preserve verified dispatch boundary; full source/Control/publication integration remains separate                                                                             |
| templates / WU7                                       | Not committed; affected work held pending a new approved data specification                                                                   | P1 shared-realm auth bypass/raw DB credentials; P1 unnecessary service-ID registration blocking; P2 pagination/body limits; proposal and user approval precede implementation |
| runtime / WU2                                         | Leader 20/113 across seven files with actual Postgres; separate real-Docker offline check 1/3; uncommitted                                    | Partial runtime only; MemoryBlobs is not S3; healthy-old-preview/fresh-revision data model held pending data approval                                                         |
| IAM / WU8                                             | SQL/scope repairs approved; full real-Postgres package gate 597 passed / 0 failed / 2,389 assertions; no review findings; committed `7632b0d` | Retain session/live-grant and bare-JWT refusals; cross-plane/full-repository CI/E2E still open                                                                                |
| proxy / WU9                                           | All three P2 repairs closed; final real-Caddy 290/1,502 and all three typechecks green; no review findings; committed `c84b3c0`               | Preserve one shared authorizer and transport-observable escaped-path semantics; complete preview/Control/E2E integration gates                                                |
| Control / WU10                                        | Incomplete; webhook/poll paths do not yet enforce policy                                                                                      | Enforce effective policy at every publication/deployment ingress, including webhook/poll; re-gate with corrected delivery contracts                                           |
| source / WU11                                         | Narrow dispatch repair verified; final review without findings; real-Postgres combined gate 245 passed / 0 failed / 0 skipped; uncommitted    | Imports unfrozen Delivery contracts; re-gate Delivery/Control routes before integration/commit; full source workflow not accepted                                             |
| hosted-consumer / WU12 and affected data provisioning | Incomplete; 16 boundary tests / 94 assertions; affected data work held                                                                        | Await revised data/runtime spec and core seams; no accepted topology or editable metadata/schema policy, no live E2E                                                          |
| Baseline-test unit                                    | Review passed; committed `d2f3c2c`                                                                                                            | YAML correction gate passed with the supplied focused evidence; no further fix round is pending for this unit                                                                 |

The managed-CIMD architecture blocker is resolved by the user-approved ADR-0046 trust decision.
Auth and GitHub approvals close their reported fix-round findings, not the whole workflow. Delivery
still needs a further fix/re-gate. ADR-0047 accepts creation/preview behavior without approving the
separate data architecture.

### Core data API proposal — user approval pending

The user requests a **detailed proposal before approval** of a separate trusted data API and
model-controlled process arrangement. The coordinating session reports two read-only design agents
researching it. Their investigation is not implementation authorization, and DOCS launches no agents.
Neither per-app nor central API topology is selected. Keep affected templates, consumers and data
provisioning held until the user approves the proposal and the resulting concrete specification.

The proposal must address these decision-relevant points before implementation resumes:

- Satisfy the provider-native requirements above and support custom generated server-side business
  logic under platform-owned security boundaries. Specify the engine, invocation capabilities and
  dependencies for Worker/D1 and Bun/Postgres without requiring external Node/Postgres hosting for
  Cloudflare. Contember research cannot count as a native Cloudflare implementation witness.
- Compare per-app and central trusted data API placement, ownership and isolation with real tradeoffs;
  do not present either as already chosen. Describe which process is model-controlled, where trusted
  authorization would run and what data/credentials could cross each boundary.
- Support user-proposed entities, fields, relations and workflows for distinct applications. Define
  editable metadata/schema policy, validation, migrations and platform-enforced permission ceilings;
  evaluate declarative definitions without treating them as selected. A requests-only API is insufficient.
- Explain how the design resolves the P1 shared-realm authentication bypass and raw database
  credential exposure found in templates. Specify independently enforceable project/app/environment
  and principal boundaries, including direct-call and cross-project failure witnesses.
- Explain creation from approved operator bindings and automatic preview provisioning without the P1
  unnecessary service-ID registration dependency blocking use of an already prepared binding.
- Specify fresh data per preview revision, healthy old selection on candidate failure, cleanup and
  provider-separate staging/production data. Identify the backend/API/provisioning contracts required
  to implement these approved lifecycle requirements without choosing an unapproved topology.
- Define pagination, request/response body bounds and error behavior for the P2 findings, and reconcile
  proposed payload budgets with the delivery contract's outstanding 64 KiB/256 KiB review findings.
- Provide typed API and migration/restore/credential-custody contracts, meaningful authorization and
  fault witnesses, and exact owner handoffs. State what requires user approval before source/code work.

This is a proposal brief and hold point, not an accepted data API design or an implementation result.

### Zerops Swarm VM execution candidate — read-only research

Official documentation checked on 2026-10-03 after the user asked about Zerops sandboxes:

- [Swarm overview](https://docs.zerops.io/swarm/overview) documents `swarm@1` Linux containers and
  `swarm-vm@1` Docker-capable VMs with their own kernel. The private orchestrator offers HTTP acquire,
  renew, release, exec/run, snapshot, restore and fork operations. VM startup can take minutes; exact
  deployed API contracts come from that orchestrator's `/swagger`, not a live witness in this research.
- [Connection/security](https://docs.zerops.io/swarm/how-to/connect): pool workloads never receive
  `API_TOKEN`/`ADMIN_TOKEN`; service HTTP calls require the API token. Default VPN-only SSH prevents
  pool SSH to other pool containers/services. This is not general network isolation: the pool shares
  the project network and receives its configured service environment; explicit cross-service variable
  references remain possible. Deny-all/selective egress is unverified; independent data authorization
  and secret/network isolation remain necessary.
- [Pool creation](https://docs.zerops.io/swarm/how-to/create): reset-dependent pools need minimum `0`
  and API-created warm containers with a primary snapshot; minimum-created containers cannot reset.
- [Image deployment](https://docs.zerops.io/swarm/how-to/deploy): VM base is currently `docker@26.1`.
  Deploy preserves existing pool images and acquire can return outdated containers, so adoption would
  need explicit rollout/image pinning. This has not been tested against a live pool.
- [Zerops Box](https://zerops.io/box) is a distinct announced product marked **Soon**, not this
  documented Swarm service or evidence of an available Box implementation.

Swarm VM is a promising **Zerops execution candidate only**. There is no adoption or architecture
approval, implementation or live acceptance witness. It cannot replace the approved Docker execution
boundary without a new approval/re-gate covering credentials, egress, isolation, lifecycle and recovery.
It does not settle or replace the separate trusted data-security design.

## Work units

### WU1 — Authentication seams (effort M; auth-seams unit)

**Current disposition:** auth seams committed `2a486e4`; private HTTP delegation transport committed
`62ab52d`, independently reviewed without findings. Leader native-HTTP/delegation checks passed
33 tests / 389 assertions; leased auth typecheck and scoped Biome/dprint/diff checks passed. The real
Bun HTTP SDK-to-IAM-handler probe passed with a stubbed use case, not a full OAuth lifecycle. Local-
port fix is done; IAM implementation review and proxy integration remain separate.

- **Problem.** Device pairing supplies app-only machine grants, not managed-client OAuth or
  app-and-environment hosted delegation (`packages/iam/src/device.ts:106–152`).
- **Verify first.** Trace signing, live permission resolution, repositories and both SQL backends;
  inspect all proxy mint callers before changing bearer handling. Freeze OAuth and delegation DTOs
  with the leader and builder unit before consumers implement them.
- **Scope.** Typed OAuth/delegation contracts, audience and provenance claims, shared token verification
  and proxy-facing mint contracts. Distinguish hosted automation delegation from the review UI's
  verified session context. Use existing dependencies and hand IAM/proxy implementations to WU8/WU9.
- **Acceptance / witness.** Contract/token tests reject malformed claims, arbitrary audiences and
  invalid app/environment restrictions; distinguish session-provenance review from automation
  authority. Preserve existing bearer behavior and package direction. Full IAM/proxy lifecycle gates
  remain WU8/WU9 and cross-plane integration requirements.
- **Touch points.** `packages/auth-core/**`, `packages/auth/**`, `packages/jwks/**`,
  `packages/proxy-contract/**`, `packages/iam-contract/**`, excluding package manifests.

### WU2 — Durable persistence and execution (effort L; runtime unit)

**Current disposition:** leader seven-file check passed 20 tests / 113 assertions, including actual
Postgres concurrent acceptance, fenced finish, edit CAS and snapshot restore with MemoryBlobs (not
S3). A separate CPU-leased real-Docker credential-free offline check passed 1 test / 3 assertions.
Earlier independent integrity review passed 19/108 without findings; its bounded fixes remain closed.
No commit; **full runtime remains partial and unaccepted**. Healthy-old-preview/fresh-revision data
model work is held pending data approval; these backend/check witnesses do not establish that lifecycle.

- **Problem.** State and concurrency are process-local, Docker shares preview placement, and staging
  bypasses Control (`store.ts:24–38`, `runtime.ts:146–187`, `service.ts:104–112`).
- **Verify first.** Trace project/revision/job/review identities through store, tools and UI; exercise
  existing restart and stale-source witnesses. Confirm SQL/blob and execution seams before replacing
  storage or calling Control. Consume leader-owned RPC and IAM DTOs without casts.
- **Scope.** Postgres metadata and immutable S3 bytes through existing ports;
  bounded durable jobs/leases, deterministic restart reconciliation and retention; authenticated
  dedicated Docker execution host and isolated project preview placement; explicit model contracts
  for policy-bound source/job/review identity. Compile outside Control and source. Hand hosted tool,
  policy, Git/Control orchestration and UI changes to WU12; hand starters to WU7.
  Apply ADR-0047's fresh data per revision, platform-owned literal-host/network/proxy/IAM provisioning
  and healthy-old-preview retention; do not select or implement an unapproved core data API topology.
- **Acceptance / witness.** Real Postgres/S3 tests prove immutable revision identity, stale-edit
  refusal, cross-project refusal, revision-bound review and crash recovery. Fault tests prove single
  lease ownership, bounded cancellation/expiry, no orphan routing activation and retention that keeps
  selected artifacts. Policy tests prove PR implies neither merge nor deploy, project cannot widen
  platform caps, and an environment A grant cannot deploy B. Generated checks/previews cannot read
  host mounts, credentials, socket or another project's data/network. Both provider paths submit the
  explicit commit through typed Control RPC; Docker staging alone cannot pass this gate.
  Revision B starts with fresh preview data after writes to A; B's failed candidate provisioning or
  activation preserves selected healthy A and its data. Staging/production data is unaffected. Run
  actual Postgres/Docker witnesses; mocked unit checks are not substitutes.
- **Touch points.** Builder `src/model.ts`, `src/store.ts`, `src/store.test.ts`, `src/runtime.ts`,
  new `src/persistence/**` and `src/execution/**`, plus `src/model.test.ts` and `src/runtime.test.ts`.
  Reusable platform ports retain their existing contracts.

### WU3 — Explicit GitHub write profiles (effort M; GitHub unit)

**Current disposition:** profile commit `9bbf5b9` retains its earlier independent approval (68/417).
Self-contained optional dispatch guard is committed `d9d0789`; final dispatch review has no findings.
Leader combined GitHub/source real-Postgres run passed 245 tests, no failures/skips, across 12 files;
GitHub/source/provider-Zerops typechecks and scoped lint/dprint/diff are green. Source/Control/full
publication workflow acceptance remains separate.

- **Problem.** Existing shared client and identity types only accept read-only source authority
  (`packages/github-app/src/client.ts:142–155`, `types.ts:28–35`).
- **Verify first.** Inspect every read-token and App-identity caller. Freeze explicit authoring
  token/profile and bounded Git operation contracts with source and delivery-seams owners. Confirm upgrading an App does not
  widen existing deployment token requests.
- **Scope.** Separate single-repository `contents: read` deploy tokens from authoring
  `contents: write`/`pull_requests: write` tokens. Trusted API operations for bounded immutable
  commits/branches/PRs and independently authorized expected-head merge. Deterministic upstream
  error/redaction and response-loss reconciliation contracts; no code execution, App custody export,
  repository creation or force-push. Source performs the operations; this unit supplies the shared
  client, not a builder-held token path or a common cross-provider source service.
- **Acceptance / witness.** Fake GitHub boundary tests inspect exact installation/repository/permission
  requests, reject malformed/upgraded identity responses correctly and retain read-only deployments.
  Expected-head conflicts and protection failures cannot become successful merge results. Lost
  responses reconcile existing operation identity instead of writing twice. Tokens never appear in
  result/error/log fixtures. Real App approval and protected-branch witnesses remain backlog 92.
- **Touch points.** `packages/github-app/**`, excluding its package manifest. Provider/source caller
  changes belong to WU11 and the integration owner.

### WU4 — CI and infrastructure composition (effort M; integration owner)

- **Problem.** Current CI has backend witnesses but no dedicated hosted OAuth/Git/policy/execution
  E2E gate (`.github/workflows/ci.yml:43–94`).
- **Verify first.** Identify leased local commands, required backend environment and isolated Docker
  composition. Confirm E2E actually runs rather than skipping when variables or services are absent.
- **Scope.** Dedicated deterministic hosted E2E with Postgres/S3 and Docker, explicit startup/readiness,
  cleanup and bounded redacted diagnostics; retain repository quality and release gates. Wire the
  dedicated execution-host composition and managed-client test metadata fixtures without production
  secrets. No CI live provider publish/deploy action is added by this sprint.
- **Acceptance / witness.** Run CI-equivalent hosted witnesses locally, deliberately fail readiness or
  omit a backend and observe a failed gate rather than a green skip. Capture provider seam outcomes,
  OAuth replay/narrowing, PR-only policy, socket/credential isolation and restart reconciliation. CI
  artifacts contain only redacted logs and non-secret identifiers; cleanup targets this composition.
- **Touch points.** `.github/workflows/**`, `packages/local-stack/**`, installation packages, root
  manifests/scripts/lockfile and every package manifest. Hosted E2E code belongs to WU12.

### WU5 — Decisions and implementation contract (effort S; DOCS unit)

- **Problem.** Existing ADRs intentionally describe local-only coding and read-only source App scope.
- **Verify first.** Read docs conventions, templates, ADR-0042/0029/0022, current indices and actual
  baseline code. Distinguish supplied test results from checks performed by this unit.
- **Scope.** This active sprint, minimal accepted hosted/source-write amendments, partial-supersession
  pointers, navigation indices, spike README and a separate real-infrastructure witness item.
- **Acceptance / witness.** Targeted dprint check, relative-link validation and diff/territory review.
  ADR historical rationale is retained; accepted decisions do not claim implementation completion.
- **Touch points.** `docs/**` and `packages/builder-hosted-spike/README.md` exclusively.

### WU6 — Typed delivery seams (effort M; delivery-seams unit)

**Current disposition:** after one fix round, remaining P1 publication-ingress, 64 KiB/256 KiB budget and
ancestor-path findings require another implementation fix round and re-gate. Not frozen or complete.

- **Problem.** IAM claims, Git profiles, builder consumers and Control authorization must agree;
  app-only grants cannot express the hosted environment intersection (`control-contract/src/rpc.ts:128–185`).
- **Verify first.** Re-read each changed boundary and all callers; agree concrete DTOs and operation
  identity before parallel implementation. Recheck static provider composition and port constraints.
- **Scope.** Typed Control operations and authenticated private source-mutation contracts with
  provider-specific binding, expected source/head and policy-decision identity. No key/token transfer
  is part of these DTOs. Hand enforcement to WU10/WU11 and hosted consumers to WU12.
- **Acceptance / witness.** Contract tests reject malformed provider/source coordinates and unsafe
  mutation inputs. Cross-plane negative tests and both target deployment witnesses remain required
  when callers/owners implement the contracts; seam completion alone does not pass those gates.
  Correct and witness publication ingress, consistent payload budgets and ancestor-path rejection
  before re-review; do not infer a complete publication workflow from prior unit results.
- **Touch points.** `packages/control-contract/**` excluding its manifest, and
  `packages/control/src/source-connection-port.ts`. The latter remains exclusively reserved here;
  it is not claimed frozen before completion and review.

### WU7 — Provider starters (effort M; templates unit)

**Current disposition:** not committed; affected work held for a new approved data specification.
Review findings: P1 shared-realm auth bypass/raw DB credentials, P1 unnecessary service-ID registration
blocking, and P2 pagination/body limits. The detailed proposal above must precede user approval.

- **Problem.** The baseline has one fixed Bun/SQLite starter rather than independent target artifacts.
- **Verify first.** Inspect the existing starter and provider compiler contracts before changing source.
- **Scope.** Zerops starter first, then independent Cloudflare starter and template witnesses.
- **Acceptance / witness.** Each starter produces the selected provider's artifact outside Control;
  template tests use independent expected behavior and preserve immutable source identity. Both
  provider gates remain required.
- **Touch points.** Builder `src/template.ts`, `src/templates/**`, `src/templates.test.ts` only.

### WU8 — IAM lifecycle (effort L; IAM owner)

**Current disposition:** SQL and malformed-scope repairs approved and committed with IAM/contract
as `7632b0d`. CPU-leased full real-Postgres `bun test packages/iam packages/iam-contract` passed
597 tests / 0 failures / 2,389 assertions across 52 files. Independent review
`ses_eff0c36c8ffeRidtc4k5NEZaOd` reports no findings. All IAM/contract typechecks are green; changed
43 TypeScript files lint-clean, entire IAM + changed contract dprint and diff checks clean. Broader
IAM lint exits 0 with four unchanged warnings in `admin/api-keys.ts` / `policies.ts`; no full-repository
clean-lint claim.

The actual OIDC-session Worker fixture mints before live grant with empty token permissions and
refuses bare JWT Worker/RPC inspect/approve/deny/list. The intermediate 597-test run (596 passed,
1 failed, 2,373 assertions) was corrected, not waived. Package acceptance does not close cross-plane
or full-repository CI/E2E gates.

Earlier leader actual-Postgres checks yielded **201 passed / 2 failed / 870 assertions** across 15
files: ledger entries `0009`/`0010` missing and OAuth/mint BIGINT timestamps violating the existing
INTEGER/number contract. The owner now completed the four-file SQL repair with INTEGER timestamps,
exact ledger and actual number assertions, reporting **122 passed / 0 failed / 0 skipped** across
six files. These are historical checkpoints, superseded by the final leader gate above. Earlier
session-method correction and affected 10-test pass remain history.

The earlier explicitly re-gated SQL repair ("Opravit IAM (Doporučeno)") is now verified and approved.
Its bounded scope, now included in `7632b0d`, was these two Postgres migrations and two test files:

- `packages/iam/migrations-postgres/0009_oauth.sql`
- `packages/iam/migrations-postgres/0010_oauth_admission_and_delegation_identity.sql`
- `packages/iam/src/__tests__/postgres-schema.test.ts`
- `packages/iam/src/__tests__/oauth-postgres.test.ts`

This bounded repair does not approve a broader timestamp/schema redesign or data topology.

- **Problem.** Shared authentication contracts do not implement durable OAuth consent/token state.
- **Verify first.** Consume reviewed auth-seams contracts after completion; trace both SQL backends.
- **Scope.** IAM-native authorization-code/S256 PKCE, managed CIMD, live consent/delegation checks,
  refresh rotation and revocation with existing `jose`, Web Crypto and SQL. Follow ADR-0046: resolve
  exact operator registrations before fetching only their configured HTTPS metadata URL, use manual
  redirect handling and reject redirects, and trust configured endpoint DNS authority. No arbitrary
  client URL fetch, DCR, public-only DNS guarantee or generic outbound URL surface.
- **Acceptance / witness.** Exact resource/redirect/PKCE, replay, expiry, disabled-principal,
  arbitrary-audience and refresh-reuse negative tests; single-use races in SQLite and real Postgres.
  A fetch spy proves unregistered identities make zero requests; exact registered-URL, redirect,
  metadata/byte/deadline/cache negative witnesses enforce the managed retrieval contract. Public-only
  DNS enforcement is not an acceptance requirement for this version.
- **Touch points.** `packages/iam/**` excluding its manifest; auth-seams files are owner handoffs.

### WU9 — Proxy integration (effort M; proxy owner)

**Current disposition:** final independent repair review `ses_eff160c5cffevZ8OndO3fVbSwA` reports no
findings; all three P2 repairs closed, committed `c84b3c0`. Leader real-Caddy image `2.10.2` run passed
290 tests / 0 failures / 0 skips / 1,502 assertions across 17 files. All three leased typechecks
(proxy-core/proxy/provider-Cloudflare) and scoped 13-file lint/dprint/diff checks are green. One shared
authorizer remains. Escaped-path dispatch follows transport-observable semantics: Cloudflare
`Request.url` is normalized, not the original raw wire path; no raw-wire parity claim. Earlier
timeout, 226/728 witness and P2 findings remain history; preview/Control/full E2E gates stay open.

- **Problem.** OAuth admission must join the existing single proxy enforcement path.
- **Verify first.** Consume reviewed auth/proxy contracts after completion; trace existing mint callers.
- **Scope.** IAM bearer admission, OAuth path declarations and injected identity handling, preserving
  canonical gate semantics and browser session-provenance review context.
- **Acceptance / witness.** Invalid/wrong-audience bearer and forged injected header deny; IAM outage
  is a distinct outage denial. No new gate evaluator or public application service route.
- **Touch points.** `packages/proxy-core/**`, `packages/proxy/**` excluding manifests, and
  `packages/provider-cloudflare/src/proxy-worker.ts`.

### WU10 — Control enforcement (effort L; Control owner)

**Current disposition:** incomplete; webhook/poll paths are not yet policy-enforced. Corrected delivery
contracts and all-ingress policy witnesses are required before claiming publication/deploy completion.

- **Problem.** Typed contracts alone cannot enforce hosted app/action/environment delegation.
- **Verify first.** Consume reviewed delivery/auth seams after completion; inspect mutation callers.
- **Scope.** Live delegated authority, capability/policy checks and typed dispatch to the provider's
  private source adapter; preserve explicit commit and provider checkpoint recovery.
  Cover effective policy on direct RPC, webhook and poll ingress; selecting a prepared binding or
  observing a repository event does not imply authorization to merge or deploy.
- **Acceptance / witness.** Deny wrong audience/app/environment/action, stale policy and cross-provider
  source binding before credential selection. Zerops first, then independently verified Cloudflare;
  neither target gate can be satisfied by Docker staging.
- **Touch points.** `packages/control/**` except `src/source-connection-port.ts` and package manifest.

### WU11 — Private source mutations (effort L; source owner)

**Current disposition:** final dispatch review reports no findings; narrow source/GitHub repair is
verified. Leader real-Postgres run passed 245 tests / 0 failures / 0 skips across 12 files in both
suites, including hard-crash Postgres recovery. GitHub/source/provider-Zerops typechecks and scoped
lint/dprint/diff are clean. Self-contained GitHub guard is committed `d9d0789`; source remains
**uncommitted because it imports unfrozen Delivery contracts**. Full source workflow is not accepted;
Delivery/Control route re-gate is still required. Prior stale-row/UTF-8/operator and residual preflight/
expiry findings are closed for the narrow repair; earlier counts remain in the historical table.

- **Problem.** Hosted Git operations must retain provider-specific source credential custody.
- **Verify first.** Trace App-key/token custody and read-token callers; consume reviewed private
  mutation contracts after the delivery-seams and GitHub units complete.
- **Scope.** Authenticated private Git mutation RPC with credential-free payloads, expected provider/
  source/head and live policy binding; invoke the shared GitHub client without exporting credentials.
  Zerops uses `connectionId` + `installationId`. Cloudflare retains its independent installation/
  source/Control path through its owning Control/integration unit, without a Zerops connection row.
- **Acceptance / witness.** Unauthorized/private-RPC, wrong binding/head/policy and cross-provider
  credential selection deny before mutation. Lost responses reconcile without duplicate writes;
  deployment tokens remain read-only; source runs no code and exposes no public port.
- **Touch points.** `packages/source-zerops/**` excluding its manifest,
  `packages/provider-zerops/src/source/**` and `packages/provider-zerops/src/source.ts`.
  Cloudflare and other provider caller changes require the respective owner handoff.

### WU12 — Hosted tools, policies and review (effort L; hosted-consumer owner)

**Current disposition:** 16 boundary tests / 94 assertions reported; incomplete and uncommitted, with no
live E2E. Consumer completion awaits data/runtime specification and core seams. Affected data work is
held for the detailed proposal and approval; neither topology nor editable metadata/schema policy is chosen.

- **Problem.** Baseline tools enforce unconditional approval and local staging only.
- **Verify first.** Consume completed/reviewed runtime, templates, auth and delivery seams; trace all
  tool/UI authorization and source/job/review identities.
- **Scope.** PR-only default, separate platform merge/environment caps and stricter project policy;
  human review only where required, with verified session-provenance UI context distinct from hosted
  automation delegation. Invoke credential-free private source mutations through typed Control and
  compile/deploy the explicit commit for Zerops first, then independent Cloudflare.
  Creation selects an authorized opaque operator binding ID and consent displays concrete known
  repository/app/environment coordinates. No model provisioning/admin path. Preview requests schedule
  authorized platform jobs using configured literal hosts, isolated network and proxy/IAM registration;
  model-visible surfaces receive no provisioning credentials.
- **Acceptance / witness.** Both provider E2E gates plus policy narrowing, stale review/source,
  cross-project and cross-provider negative witnesses; no Git credentials in builder or generated
  source/jobs/tool results. Retain modern MCP protocol and meaningful baseline lifecycle witnesses.
- **Touch points.** Builder `src/service.ts`, `src/mcp.ts`, `src/server.ts`, `src/schema.ts`,
  `src/ui.ts`, `src/ui.js`, `src/style.css`, `src/{service,mcp,server,schema,ui}.test.ts` and `e2e/**`.

### Bounded repair gates — verified checkpoint

These coordinated units repair existing contracts, not data topology. They exclude manifests and keep
one writer per touched boundary through the existing owners; no broad ownership transfer is implied.

| Repair unit                     | Stage / narrow territory                                                                                                                                   | Specification and completion gate                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Proxy metadata/admission        | Verified, committed `c84b3c0`; relevant paths/tests in `packages/proxy-core/**`, `packages/proxy/**`, `packages/provider-cloudflare/**`                    | Three P2 findings closed; shared authorizer preserved; final review without findings and leader real-Caddy/typecheck/scoped checks green; full E2E remains open                   |
| Source/GitHub dispatch boundary | Narrow fix verified; `packages/source-zerops/**` uncommitted pending Delivery contracts; self-contained `packages/github-app/**` guard committed `d9d0789` | Actual-client/clock-fault dispatch boundary and hard-crash recovery gate verified; final review without findings; not full source-workflow acceptance                             |
| IAM malformed scope / SQL       | Verified, committed `7632b0d`; bounded repairs/tests in `packages/iam-contract/**` and `packages/iam/**`                                                   | Strict parser and discriminated attempt preserved; trusted error callbacks/no allocations verified; final review without findings and full IAM/contract real-Postgres gate passed |

The frozen source/GitHub spec uses an optional request-scoped boundary: asynchronous prepare and a
synchronous guard after preflight/serialization, before **every mutating fetch**. Source owns decision
TTL, fenced unknown-before-effect state and monotonic attempted-dispatch proof. A fresh attempt with
proven zero dispatch may terminal-fail; historical unknown or any invoked mutation remains conservative
unknown. GET reconciliation remains allowed after expiry. The verified narrow boundary covers actual
GitHub client zero-POST preflight failure, expiry during preflight/serialization, mutation guards and
historical-unknown recovery without duplicate dispatch. This does not freeze Delivery contracts or
establish the complete source/publication workflow.

The verified scope repair handles empty, duplicate and tab-containing scope with a trusted
`invalid_scope` callback only after validating client, redirect, resource and
metadata. Invalid request identity cannot cause a redirect or code/pending-authorization allocation.

## Exclusive write territories

These are implementation-unit assignments, not module ownership changes. Read access is unrestricted.
Each file has exactly one writer. All package manifests (`package.json`), including those inside
otherwise assigned directories, are reserved to integration. The leader may adjust assignments only
after affected units stop and acknowledge the new boundary; append the adjustment before writes resume.

The first six rows retain their assigned territory. IAM/contract and proxy repairs are reviewed and
committed; source's verified narrow fix remains uncommitted on unfrozen Delivery contracts. Control
remains incomplete and affected hosted-consumer/data work is held as recorded above. Territory
assignment does not imply full workflow approval: Delivery still requires a fix/re-gate. No complete
publication/deployment workflow is claimed.

| Owner                  | Exclusive write territory (package manifests excluded except integration)                                                                                                   | Handoff                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| auth-seams / WU1       | `packages/auth-core/**`, `packages/auth/**`, `packages/jwks/**`, `packages/proxy-contract/**`, `packages/iam-contract/**`                                                   | IAM lifecycle, proxy consumers and Control                                                |
| delivery-seams / WU6   | `packages/control-contract/**`, `packages/control/src/source-connection-port.ts`                                                                                            | Control/source enforcement and hosted consumers                                           |
| GitHub / WU3           | `packages/github-app/**`                                                                                                                                                    | Private source adapter and provider callers; no builder-held credentials                  |
| runtime / WU2          | Builder `src/model.ts`, `src/store.ts`, `src/store.test.ts`, `src/runtime.ts`, `src/{model,runtime}.test.ts`, `src/persistence/**`, `src/execution/**`                      | Templates, hosted consumers and composition                                               |
| templates / WU7        | Builder `src/template.ts`, `src/templates/**`, `src/templates.test.ts`                                                                                                      | Runtime/source model and hosted consumers                                                 |
| DOCS / WU5             | `docs/**`, `packages/builder-hosted-spike/README.md`                                                                                                                        | All code, manifests and workflows                                                         |
| IAM / WU8              | `packages/iam/**`                                                                                                                                                           | Shared auth contracts remain auth-seams-owned                                             |
| proxy / WU9            | `packages/proxy-core/**`, `packages/proxy/**`, `packages/provider-cloudflare/src/proxy-worker.ts`                                                                           | Proxy contracts remain auth-seams-owned                                                   |
| Control / WU10         | `packages/control/**` except `src/source-connection-port.ts`                                                                                                                | Delivery seam port remains delivery-seams-owned and is not yet frozen                     |
| source / WU11          | `packages/source-zerops/**`, `packages/provider-zerops/src/source/**`, `packages/provider-zerops/src/source.ts`                                                             | Cloudflare uses its independent Control/source path; no common source service             |
| hosted-consumer / WU12 | Builder `src/service.ts`, `src/mcp.ts`, `src/server.ts`, `src/schema.ts`, `src/ui.ts`, `src/ui.js`, `src/style.css`, `src/{service,mcp,server,schema,ui}.test.ts`, `e2e/**` | Runtime, templates, contracts and integration                                             |
| integration / WU4      | `packages/local-stack/**`, `packages/installation-*/**`, root manifests/scripts/lockfile, `.github/workflows/**`, all package manifests                                     | Assigned code changes go to their owners; no concurrent edits in their territory          |
| Leader                 | All remaining unassigned files                                                                                                                                              | Explicit assignment before another unit writes; no concurrent edits in reserved territory |

Existing `packages/builder/**` local behavior remains governed by ADR-0042; the hosted unit cannot
silently repurpose it. Units return changed files, checks with actual results, `outsideTerritory` and
`blocked` to the leader. Only the leader integrates shared-manifest changes and final completion claims.

## Acceptance, fault and recovery gates

| Gate                     | Acceptance witness                                                                                                                                                                                                   | Fault/recovery requirement                                                                                                                                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAuth and proxy          | Exact operator-configured HTTPS managed CIMD fixture → human consent → builder-resource bearer through real proxy; browser review uses verified session-provenance context                                           | Unregistered client identity makes zero fetches; manual redirect responses, bad redirect/resource/PKCE/metadata, byte/deadline failures, replay, refresh reuse and IAM outage deny; configured endpoint DNS is trusted under ADR-0046, not public-only enforced            |
| Policy and delegation    | PR-only default; explicitly enabled merge and each environment tested independently                                                                                                                                  | Tightened policy/disabled human revokes new work; stale approval or app/env mismatch denies immediately before external action                                                                                                                                             |
| SQL and S3 identity      | Immutable digest/source/job references survive restart with real backends                                                                                                                                            | Blob failure creates no usable revision; corrupt/missing selected artifact is explicit failure; concurrent stale edit/lease loser cannot overwrite or activate                                                                                                             |
| Creation bindings        | Opaque MCP ID selects only an authorized preconfigured operator repository/app/environment binding; consent names concrete coordinates                                                                               | Unknown/unauthorized binding or attempted coordinate substitution denies; model has no provisioning/admin authority; current caller/policy checks still apply                                                                                                              |
| Execution and preview    | Authorized platform provisioning from literal operator hosts, isolated network and proxy/IAM registration; fresh data for every preview revision; credential-free generated jobs                                     | Candidate provisioning/registration/startup/health failure preserves the healthy selected old preview and its data; cleanup cannot delete it; no wildcard gate matcher, model credentials or staging/production data reuse; real Postgres/Docker witnesses required        |
| Publication ingress      | Corrected delivery contracts and policy enforcement on direct RPC, webhook and poll ingress, with consistent 64 KiB/256 KiB budgets and ancestor-path checks                                                         | Unauthorized event/poll cannot publish/deploy; payload/path failures deny before irreversible effects; delivery fixes must pass a fresh re-gate; current implementation is incomplete                                                                                      |
| GitHub repository writes | GitHub App client + trusted private source service/adapter perform bounded commit/PR via authenticated credential-free mutation RPC; App keys/tokens stay with the provider source owner; read tokens stay read-only | Wrong source/provider/head/policy or unauthorized private RPC denies before credential selection/mutation; external response loss, moved head, revoked installation and branch protection reconcile or refuse; no duplicate write or force-push                            |
| Provider delivery        | Compiled artifact and explicit available commit through typed Control: Zerops first, then independent Cloudflare; both gates required                                                                                | Cross-provider credential selection denies: Zerops requires `connectionId` + `installationId`, Cloudflare uses its independent installation/source/Control path without a Zerops row; delegation expiry, source mismatch and ambiguous trigger follow existing checkpoints |
| CI and repository        | Hosted E2E runs without skips; quality/release gates preserve package direction; ADR-0043 stale YAML assertions corrected with an independent oracle                                                                 | Backend/readiness failure fails visibly, secrets are redacted, composition-specific cleanup runs on failure; two baseline assertions are corrected, not skipped or permanently waived                                                                                      |

Bounded limits, lease expiry, retention and token TTL are configuration contracts with explicit parsed
defaults and tests. The leader records selected values before declaring the implementation operable.
No invented numeric production capacity or recovery-time target is implied by the baseline.

## Out of scope (explicit)

- Live public deployment, real ChatGPT/Claude connection acceptance and real provider application
  rollouts are [backlog 92](../backlog/92-verify-hosted-builder-on-real-infrastructure.md). Infrastructure
  and client prerequisites are not yet supplied for those witnesses.
- Multi-tenant SaaS, billing, central GitHub App custody, automatic repository creation, arbitrary
  OAuth client registration and replacing the local builder have no approved requirement here.
- Platform self-deployment remains operator/CI-owned. Application tools cannot update the installation.
- Implementation of the separate core data API/model-controlled process arrangement is not approved.
  Per-app versus central topology remains undecided while two read-only design investigations proceed.
  Affected template, consumer and data-provisioning changes await the detailed proposal, user approval
  and a new concrete specification; do not ship the recorded P1/P2 template findings.
- Existing [Cloudflare executor credential exposure](../backlog/86-a-cloudflare-deploy-holds-the-account-token-beside-the-repositorys-code.md)
  and [durable domain-audit delivery](../backlog/71-deliver-domain-audit-events-durably.md) are separate
  work. Preserve their recorded limits; this sprint cannot claim hardened cloud execution or durable
  global audit delivery merely because dedicated hosted checks are isolated.
- The concurrent [Zerops production-readiness sprint](sprint-2026-09-23-zerops-production-readiness.md)
  remains a separate contract; coordinate shared files through the leader rather than rewriting it.

## Decisions

- [ADR-0044](../decisions/0044-host-a-bounded-builder-through-iam-and-control.md) adds the one-org hosted
  mode, IAM OAuth/CIMD/delegation, policy-specific review, Bun/Postgres/S3 durability and dedicated
  Docker execution while preserving proxy-only gates, runtime ports and typed Control RPC.
- [ADR-0045](../decisions/0045-bound-hosted-git-writes-separately-from-source-delivery.md) permits
  bounded hosted Git writes in existing connections with exact App permissions and separate read-only
  deploy tokens. It retains source's no-execution boundary and local builder's no-push contract.
- [ADR-0046](../decisions/0046-trust-exact-managed-cimd-endpoints.md) resolves the IAM managed-CIMD
  architecture blocker: exact operator-configured HTTPS metadata URLs only, manual redirect rejection,
  no fetch for unregistered identities and explicit endpoint/DNS trust. It does not require or claim
  public-only DNS enforcement; arbitrary CIMD/DCR remain excluded and generic clients require a
  separately approved future egress layer.
- [ADR-0047](../decisions/0047-select-preconfigured-bindings-and-provision-revision-previews.md)
  accepts preconfigured creation binding selection, concrete-coordinate consent, authorized automatic
  platform preview provisioning and fresh data per revision with healthy-old-preview preservation.
  It does not approve the core data API or choose per-app versus central topology.
- User steering is **Zerops first, then independent Cloudflare**; both app target gates remain
  required. Each Control composition still selects one provider bundle. Provider choice is not a
  runtime-port choice or permission to share credential selection across providers.

## Sequencing

1. Continue independent IAM, source and proxy work within assigned territory using approved auth and
   GitHub boundaries committed in `2a486e4` and `9bbf5b9`, plus reviewed SDK transport `62ab52d`.
   IAM/contract SQL/scope repairs are verified and committed `7632b0d`; proxy repair is verified and
   committed `c84b3c0`; self-contained GitHub guard is committed `d9d0789`. Retain their final review
   and leader witnesses. Source's narrow dispatch fix is verified but source remains uncommitted on
   unfrozen Delivery contracts; re-gate Delivery/Control before full workflow acceptance or source
   integration. Runtime integrity and actual-Postgres/offline-Docker witnesses are bounded;
   full runtime remains unaccepted and affected data topology held. Preserve ADR-0046/0047 and
   do not infer integrated completion from focused witnesses.
2. Delivery needs an additional implementation fix round for the remaining P1 publication-ingress,
   64 KiB/256 KiB budget and ancestor-path findings, followed by fresh tests/review. Keep it unfrozen.
   Complete Control policy enforcement on webhook/poll as well as direct RPC; no complete publication
   or deployment workflow can be claimed before these gates pass.
3. Keep affected template, hosted-consumer and data-provisioning work held. Two read-only design
   investigations are researching the core data API; wait for their detailed proposal and explicit
   user approval before approving a separate trusted API/model-controlled process design or selecting
   per-app versus central topology or editable metadata/schema policy. The product clarification
   demands a revised runtime spec supporting app-owned models/relations/workflows and structural
   platform security. Obtain scope/spec approval for the candidate equipment-loan and purchase-
   approval acceptance scenario. Resolve the P1/P2 template findings; foundation fixes are not held.
4. After approval of the concrete affected data specification, implement ADR-0047 binding selection
   and platform-automatic preview provisioning with fresh revision data. Amend runtime selected-
   availability behavior accordingly; run actual Postgres/Docker and old-preview-failure witnesses.
   Unit-only results are insufficient. Integration retains all package manifests and owner handoffs.
5. Implement and run the Zerops source/Control/template/E2E path **first**. Its source binding is the
   verified `connectionId` + `installationId` pair; Git mutations stay inside the private source adapter.
6. Implement and witness Cloudflare **independently after Zerops**, through its existing installation/
   source/Control path, without a Zerops connection row or common cross-provider source service.
   Run negative cross-provider credential-selection witnesses. Both target acceptance gates remain.
7. Leader runs required typecheck, lint, format, full tests and release checks under CPU leases,
   retains the corrected YAML independent-oracle regression witness, reviews negative/recovery
   witnesses, and records exact commands, results and skipped backend counts. Any new failure blocks
   completion. Keep this sprint active while required gates, delivery fixes or data approval remain
   open. Supplied focused results, scoped lint/dprint and real-Caddy tests are not a whole-CI pass.
8. Schedule backlog 92 after infrastructure inputs arrive. Only its real-host witnesses can close the
   client/provider/backup operational acceptance gap.

## Risks and remaining infrastructure inputs

| Risk/input                                 | Required evidence or owner action                                                                                                                                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed-client protocol support            | Look up current official CIMD/callback/OAuth documentation; operator approves exact HTTPS metadata URLs and callbacks and trusts endpoint DNS authority under ADR-0046; measure protocol compatibility; no public-only DNS or generic SSRF guarantee |
| Public identity and routing                | Operator supplies HTTPS issuer, builder/review/preview origins, DNS/TLS and private topology; generated apps cannot share the trusted review origin                                                                                                  |
| Docker host compromise/resource exhaustion | Dedicated host identity, authenticated private connection, network policy, image pinning, disk quotas/retention and orphan reconciliation; measure resource behavior on that host                                                                    |
| Persistence and recovery                   | Postgres and S3 coordinates/custody, backup/restore procedure and consistency witness; do not put secrets in this document                                                                                                                           |
| GitHub permission approval                 | Repository list and provider-specific bindings: Zerops connection/installation pair, independent Cloudflare installation; owner-approved `contents:write` + `pull_requests:write`, allowed branches and protection rules                             |
| Cloud targets                              | Prepared app identities, namespaces, environments, source connections, scoped provider credentials and permitted deploy policies for both targets                                                                                                    |
| Scope intersection                         | IAM and Control agree explicit app/action/environment claims; OR-scoped legacy permission lists cannot stand in for intersection                                                                                                                     |
| Lost responses and revocation races        | Durable external-operation records and final live policy checks; already-issued JWTs remain valid only within documented TTL bounds                                                                                                                  |
| Existing provider/audit limits             | Track backlog 86 and 71 separately; do not report this implementation as production-ready while required operational witnesses remain open                                                                                                           |

## Run log

Entries below are chronological historical checkpoints. Superseded failures, pending reviews and
repair stages are retained as history; current evidence and dispositions above govern the active gate.

- 2026-10-02 — User-approved implementation/CI contract recorded at `6b79dba`; code facts reread by
  DOCS. Baseline verification counts are supplied by the coordinating session, not rerun here.
- 2026-10-02 — Accepted hosted and Git-write decisions → ADR-0044 / ADR-0045. Real-host/client/provider
  verification remains a separate follow-up → backlog 92.
- 2026-10-02 — DOCS checks passed: targeted dprint check for 11 files, 185 relative links, preservation
  of both historical ADR bodies and assigned write territory, and targeted `git diff --check`.
  No implementation, E2E or production verification was run by this unit.
- 2026-10-02 — Review fix: recorded Zerops-first steering with independent Cloudflare acceptance,
  provider-specific source bindings and negative credential-selection witnesses; corrected private
  source mutation custody, browser-review versus automation authority and actual/future territories.
  Shared seams are not declared frozen. ADR-0043 stale-assertion correction with an independent oracle
  remains pending under integration; the tests must not be skipped.
- 2026-10-02 — Review-fix DOCS checks passed: targeted formatting/check for 11 files, 187 relative
  links, unchanged historical ADR-0029/0042 bodies, assigned DOCS territory and targeted diff check.
  No code tests, E2E or live verification were run by this unit.
- 2026-10-02 — User resolved the managed-CIMD architectural blocker → ADR-0046. Fetch only exact
  operator-configured HTTPS ChatGPT/Claude metadata URLs, reject manual redirects, never fetch
  unregistered identities and trust endpoint DNS authority. Public-only DNS enforcement is not claimed
  or required for this bounded version; generic-client egress needs a future approved layer.
- 2026-10-02 — Baseline-test review passed; independent canonical-YAML correction committed `d2f3c2c`.
  Leader reports YAML 21 tests / 67 assertions and focused regression 276 tests / 851 assertions passed.
  The two old failures are fixed; no full-suite pass is reported. Auth (paired targets/OAuth interop/
  profile), delivery (publication/provider binding/non-merged workflow) and GitHub (blob validation)
  each require one fix round before their contracts are accepted as frozen.
- 2026-10-02 — User approved preconfigured opaque creation binding selection and concrete-coordinate
  consent, automatic authorized platform preview provisioning from literal hosts/isolated network/
  proxy-IAM registration and fresh per-revision preview data with healthy-old-preview retention →
  ADR-0047. Real staging/production data stays provider-separate; no model provisioning/admin authority.
- 2026-10-02 — Core data API is unapproved. Two read-only design investigations are researching a
  detailed proposal; no per-app/central topology or separate trusted API/model-process design is chosen.
  Affected templates/consumer/data provisioning are held. Template review: P1 shared-realm auth bypass/
  raw DB credentials, P1 unnecessary service-ID registration blocking and P2 pagination/body limits;
  unit not committed and needs a new approved specification.
- 2026-10-02 — Latest coordinating evidence: auth fix round approved without findings, local-port fix
  done; leader auth/GitHub 304 tests / 1,198 assertions and scoped lint/dprint passed. Independent
  GitHub approved at 68 tests / 417 assertions; leader proxy 226 tests / 728 assertions passed with
  real Caddy/native ports. No whole-CI pass is reported.
- 2026-10-02 — Delivery after one fix still has P1 publication-ingress, 64 KiB/256 KiB budget and
  ancestor-path findings; another unit fix/re-gate is required and the seam is not frozen. Control
  webhook/poll policy enforcement is incomplete. Source reports 82 tests and dependencies fixed;
  runtime reports 15 unit tests / 70 assertions, real Postgres/Docker unverified and older selected-
  availability behavior not yet the new fresh-preview contract. Independent IAM/source/proxy work
  continues; affected template/consumer/data work remains held pending proposal approval.
- 2026-10-02 — Authoritative employee-built application product purpose recorded in
  [overview](../reference/overview.md#product-purpose). Product clarification demands a revised runtime
  spec; equipment loans and purchase approval with distinct models/relations/state flows, two SSO
  users, scoped denials, preview/edit/PR/policy-enabled merge/deploy and central errors are candidate
  acceptance only. Detailed data topology, editable metadata/schema policy and candidate scope/spec
  approval remain pending; accepted ADR bodies are preserved.
- 2026-10-02 — Auth seams committed `2a486e4`, GitHub committed `9bbf5b9`; approved unit scopes remain
  distinct from integrated completion. Other ongoing units are uncommitted. Whole CI is not reported
  passed; supplied focused counts are not DOCS-run tests.
- 2026-10-02 — IAM implementation has a supplied real-Postgres witness and one active review fix round
  for stable delegation/operation identity, live TTL, public pending-authorization limits and
  `invalid_scope`. Source has one active review fix round for stale reserve after claim, double merge/
  intent deadlock and pre-effect byte budgets; stopped-worker recovery integration is required. Fix
  results/approvals remain pending. Manifest owner fixed platform-node declaration/link; latest source
  integration typecheck passed.
- 2026-10-02 — Runtime foundation fix round done with 19 reported tests for canonical backup keys,
  unique operation/artifact ownership, ancestor paths and inventory overflow; re-review pending. Only
  affected data topology/provisioning is held; real Postgres/Docker and fresh-preview gates stay open.
  Original proxy agent supplied three green typechecks; leader CPU-leased attempt timed out after
  120 seconds, with no failing TypeScript diagnostic reported, so independent typecheck remains pending.
  Consumer reports 16 boundary tests / 94 assertions; incomplete, awaiting data/spec/core seams, no live E2E.
- 2026-10-02 — Leader checkpoint: SDK transport reviewed without findings and committed `62ab52d`;
  runtime integrity re-review closes the bounded fixes (19/108, mocked/in-memory only), not full runtime.
  Source fixes and isolated real-Postgres recovery checks passed; independent re-review pending, no
  commit. Counts/limits are in the current evidence table and unit dispositions; scopes are not summed.
- 2026-10-02 — Leader IAM actual-Postgres gate: 201 passed / 2 failed / 870 assertions across 15 files;
  migration ledger and BIGINT-versus-INTEGER/number timestamp contract block acceptance. User explicitly
  approved the narrow additional SQL/test repair recorded in WU8; active, verification/re-review pending
  while the first IAM review round remains active. Proxy typecheck rerun pending; no whole-CI claim.
- 2026-10-02 — New leader runtime evidence: seven files 20/113 including actual Postgres with
  MemoryBlobs, plus separate CPU-leased real-Docker credential-free offline check 1/3. Integrity
  review 19/108 remains historical; full runtime/data lifecycle still partial and unaccepted.
- 2026-10-02 — Proxy's three leased leader typechecks passed; review found three P2 findings and user
  approved narrow coordinated repair, now in read-only spec. Source re-review leaves two P1 inner-
  preflight/expiry dispatch defects; coordinated source/GitHub frozen-spec implementation is active.
  New repair territories and actual-client/clock-fault gates are recorded above; no acceptance/commit.
- 2026-10-02 — IAM SQL repair owner-completed (122 passed, 0 failed/skipped across six files), leader
  verification pending. First-fix review closes stable delegation ID/admission but leaves malformed-
  scope P2; user-approved IAM/iam-contract scope repair active. Data approval unchanged; no whole-CI pass.
- 2026-10-03 — IAM/contract full CPU-leased real-Postgres gate: 597 passed / 0 failed / 2,389 assertions
  / 52 files; OIDC-session Worker/live-grant and bare-JWT refusal fixture verified. Final review
  `ses_eff0c36c8ffeRidtc4k5NEZaOd` has no findings; SQL/scope repairs approved, committed `7632b0d`.
  Intermediate 596-pass/1-fail/2,373-assertion run corrected, not waived. Typechecks/scoped quality green;
  broader IAM lint's four unchanged warnings are not a full-repository lint-clean claim.
- 2026-10-03 — Proxy final review `ses_eff160c5cffevZ8OndO3fVbSwA` has no findings; three P2 repairs
  closed, committed `c84b3c0`. Leader Caddy `2.10.2`: 290 passed / 0 failed / 0 skipped / 1,502
  assertions / 17 files; three typechecks and scoped 13-file quality checks green. Transport-observable
  escaped paths preserved; normalized Cloudflare `Request.url` is not original raw-wire parity.
- 2026-10-03 — Source/GitHub final real-Postgres gate: 245 passed / 0 failed / 0 skipped / 12 files,
  including hard-crash recovery; final dispatch review without findings, three typechecks/scoped
  quality green. GitHub optional guard committed `d9d0789`; source uncommitted on unfrozen Delivery
  contracts. Narrow fix verified, full workflow not accepted; Delivery/Control route re-gate required.
- 2026-10-03 — Consumer count corrected to 16 boundary tests / 94 assertions. Runtime remains partial
  at 20/113 plus separate offline Docker 1/3 with MemoryBlobs, not S3. Full-repository CI/E2E and data
  proposal approval remain open; no synthetic sum or new data architecture adoption.
- 2026-10-03 — User requested Zerops sandbox research → Swarm VM candidate above, based only on
  official documentation. No live pool calls, adoption or architecture approval; Docker replacement
  needs explicit re-gating and independent data-security/isolation guarantees remain required.
