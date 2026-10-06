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

On 2026-10-04 the user approved the detailed
[trusted-data design](../specs/hosted-builder-trusted-data.md), now recorded by
[ADR-0049](../decisions/0049-isolate-generated-code-from-app-data.md): per-app/environment trusted
front doors, isolated generated server execution, restricted/versioned definitions and policy/workflow
ceilings, invocation capabilities, predetermined atomic SQL batches, managed Cloudflare roles/secret
custody changes and separate trusted/execution Zerops projects. Committed outbox authority remains
bounded and separate from normal invocation completion, with live reauthorization before sends.
Existing dependency versions are required. This removes the data-design approval hold, not the
implementation, independent review, dual-backend or cross-plane acceptance gates.

On 2026-10-05 the user instructed completion after explicitly approving all three
production-composition seams in
[ADR-0050](../decisions/0050-connect-private-preview-routing-artifacts-and-delivery-flows.md):
private Cloudflare candidate routing, Zerops prepared unpublished source identity and
publication-flow-scoped delegation. Their approval gate is closed. Owners continue router,
artifact/allocation, delegation, default-root and connected-E2E implementation; this is not a
finished-hosting claim. The leader-owned chronological run log holds the latest exact evidence.
The [Builder operator inventory](../../packages/builder-hosted-spike/README.md#operator-startup-and-private-collaborators)
records source-inspected configuration, private provisioning and explicit Source migration needs.

The approved runtime specification places SSO identity, backend data authorization, default scoped data and
integration permission ceilings, security runtime/secrets, job/preview/publication policy and audit/
operations under structural platform control. Generated code's authorization checks alone are not a
guarantee. Arbitrary backend SQL, raw secrets or a shared-realm authentication bypass are not an
acceptable substitute. Validated restricted data-type/schema/policy/workflow inputs are selected;
they cannot widen operator ceilings. State separately what the platform enforces and what remains business correctness:
authorized code can misuse authorized data, so no absolute bug-free/security claim follows.

### Product acceptance — implementation witnesses pending

Keep the fixed starter as a focused implementation witness. The approved data design requires two
distinct application models and two differently authorized SSO users. Use the following candidate
business scenarios to make that witness concrete; their app-specific policies and executable fixtures
must be specified without silently expanding the approved product scope:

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

These scenarios are not a passing E2E or release-completion claim. Data architecture is approved;
its required behavior has not yet passed implementation acceptance.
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
  implementation witnesses. ADR-0049 subsequently resolves its separate data-design gate.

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

### Verified package checkpoint supplied by the leader (2026-10-03)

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

At this historical checkpoint, repair commits were IAM/contract `7632b0d`, proxy `c84b3c0` and self-contained GitHub optional
dispatch guard `d9d0789`; earlier auth/GitHub/SDK commits remain `2a486e4` / `9bbf5b9` / `62ab52d`.
Runtime and source were uncommitted at that checkpoint. These are supplied witnesses; scopes overlap and counts are not combined.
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

### Earlier integration checkpoint supplied by the leader (2026-10-04)

- Execution/check integration is the next step, followed by trusted data and Delivery integration;
  the goal remains the full hosted product, not only a check service. The public execution seam in
  `@fabrika/provider-contract` follows ADR-0048 and is now accepted and committed as `36184ca`.
  Fresh error normalization closes the codec-error secret leak; final independent review has no
  findings. Leader normal-workspace typecheck, **25 tests / 364 assertions**, scoped lint/format/diff
  passed. This accepts the execution contract, not an adapter or the complete product.
- Data-contract leader normal-workspace typecheck and **63 tests / 159 assertions** passed;
  independent review reports no findings. The initial review test could not resolve `zod`; workspace
  setup resolved that blocker before the normal-workspace gate. This is contract evidence, not
  implemented runtime authorization or a native data-kernel behavior witness.
- Docker's one fix round repaired the P1 cross-attempt lane and P2 error-redaction defects. Independent
  acceptance passed **23 tests / 169 assertions**, SQLite probes and normal-workspace typecheck.
  The agent reports a real offline check passed; the leader's final real-Docker rerun is pending.
  New Postgres tests are being implemented and are not verified. Keep those gates separate from
  the earlier Docker 1-test/3-assertion witness; no full adapter/backend acceptance follows.
- Swarm client/private-custody leader normal-workspace typecheck and **34 tests / 195 assertions**
  passed. Review found three defects: P1 cross-attempt project-lane admission, P2 SQL-error redaction
  and P2 handling of incoming `SwarmError`. One bounded fix round is pending. This is not acceptance
  of the full Swarm provider or a broker. Preview dispatch must deny until the authorized provisioner
  and trusted data composition exist.
- Generic execution coordination, async hosted consumers, data model semantics and IAM data-authority
  implementation are in progress. No passing full-product workflow or implemented data-authorization
  guarantee is claimed. The earlier builder typecheck reported **six errors** at the integration seam;
  a fresh integrated rerun must establish their disposition. Supplied earlier
  diagnostics: `server.ts:29` expects 1 argument but receives 6; `service.ts:83` has a missing await
  and expects 3 arguments but receives 1; `service.ts:95` expects 5 but receives 3;
  `service.ts:111` expects 5 but receives 4; `templates.test.ts:170` passes a possibly undefined argument.
  These earlier errors are not waived by scoped package passes; DOCS did not rerun typecheck.
- The verified commit chain adds execution contract `36184ca` to auth `2a486e4`, GitHub `9bbf5b9`, SDK `62ab52d`, IAM `7632b0d`,
  proxy `c84b3c0`, GitHub guard `d9d0789`, with documentation checkpoint `a9e00cc` and earlier YAML
  correction `d2f3c2c`. Preserve the preceding evidence counts; scopes overlap and are not summed.
- The leader's `bun install --ignore-scripts` preserved all **423 existing dependency identities**.
  Added aliases are workspaces only; `zod` uses the existing version. This supplies workspace setup
  evidence, not new dependency-version approval or a command run by DOCS.
- Delivery's approved bounded re-gate below is being implemented; its policy contracts remain
  unfrozen. Source's verified dispatch unit remains uncommitted while those contracts are underway;
  Control/source/consumer integration cannot claim a passing publication workflow. The data-design
  hold is removed by explicit approval, while its concrete contracts and behavior witnesses remain
  required. No complete hosted workflow, full repository/CI pass or further cloud deployment is claimed.

### Earlier committed and in-progress checkpoint supplied by the leader (2026-10-04)

These are subsequent supplied results, not tests rerun by DOCS. Earlier counts and pending states
remain chronological evidence; scopes overlap and are not summed. Preview, staging and CRUD hosting
are **unfinished**. Neither the next backlog item nor the full product is marked complete.

| Boundary                                          | Latest evidence                                                                                                                                          | Acceptance limit / next gate                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Durable CHECK coordinator                         | Committed `a39ad24`; leader actual-Postgres 41 passed / 0 skipped; separate legacy witness 1 test / 6 assertions                                         | CHECK coordination only; preview/staging activation remains unfinished                                               |
| Lossless JSON boundary                            | Committed `2577b90`; P1/P2 semantic repair accepted; independent 60 tests / 280 assertions                                                               | Parsing preserves JSON meaning; it does not implement runtime data authorization                                     |
| Swarm bounded transport/private custody           | Committed `1b30d76`; leader 65 tests / 530 assertions including actual Postgres                                                                          | Previous custody fix round closed; full adapter/broker remains in implementation and unaccepted                      |
| Nested pages/ID narrowing/atomic-effect contracts | Committed `16f6d5f`; independent 84 passed / 0 failed and typecheck passed                                                                               | Core cursor, policy and atomic SQL behavior still require implementation witnesses                                   |
| Cloudflare trusted role graph                     | Committed `735b18b`; leader 44 tests / 88 assertions and normal typecheck; native dry-run                                                                | Graph/credential-targeting evidence, not a Cloudflare rollout or candidate-first activation witness                  |
| Native Cloudflare broker                          | Author-complete offline: 27 SDK/SQLite tests plus 6 real local-image tests                                                                               | Independent review pending; no Cloudflare cloud acceptance                                                           |
| IAM data-authority metadata                       | Original source permission snapshot/grants and immutable delegation expiry fixes accepted by focused review: 13 SQLite cases, 13 Postgres cases skipped  | Core IAM work uncommitted; skipped Postgres cases prove no Postgres behavior; full gate below fails                  |
| Full IAM leader gate                              | Actual Postgres: **696 passed / 3 FAILED / 0 skipped / 3,287 assertions / 53 files**                                                                     | Diagnosis pending for hook race/32-retry and dispatch races; never report this run as passed acceptance              |
| Source observation integration                    | Author actual-Postgres 266 passed / 0 skipped, using older millisecond fixtures                                                                          | Independent P1 epoch-seconds defect under repair; integration not accepted                                           |
| Private auth data-authority HTTP client           | Author 19 tests; independent combined 43 tests, no findings; normal typecheck; inputs/responses bounded to 64 KiB and 5 seconds                          | Client boundary accepted; core IAM implementation remains uncommitted                                                |
| Bound creation                                    | Author 44 passed / 2 Postgres skips; generic definition plus immutable bindings and idempotent one-project-per-app/environment semantics                 | Server bindings/backup integration remains active; generic starter real-Bun landing/health/build is not CRUD hosting |
| Local shutdown scope                              | Read-only scope rule accepted: scope AND current execution-provider/installation labels; author 9 tests with real Docker and foreign containers retained | Independent rerun hit a load error; workspace aliases now fixed, leader local gate pending                           |

The native broker's pinned local base runs actual Bun **1.3.14**. It ignores the Node spawn UID/GID
options; the author fixed privilege dropping through POSIX and verified thread credentials in the
real local image. The user explicitly approved `node:child_process.spawn` and directed implementation
without another approval question. An earlier summary describing spawn as rejected was incorrect.
This local witness does not establish cloud runtime behavior or accepted broker isolation.

The SQL kernel, invocation/outbox trusted front door, full Swarm adapter/broker, Cloudflare
candidate-first rollout and source/Control publication orchestration are actively being implemented.
Their transient signatures and authored work are **unaccepted and not execution evidence**;
invocation dependencies are now linked. The existing historical local-stack containers remain
untouched. No new cloud request, repository creation, push or publish is authorized by this checkpoint.

The approved spec now states nested per-parent pages/counts/cursors and narrowing `byIds`, 1–32
integration effects committed with domain changes, explicit trusted-facade `operationId` shared by
IAM and SQL/outbox, and receipt-first idempotent replay without fresh effects. Child dispatch policy
generation is independent of IAM invocation generation. Preserve original source permissions/grants
and immutable expiry; normal parent completion/expiry does not invalidate already committed outbox
authority, while cancellation, revocation and revision deactivation prevent new dispatch.

### Current unit review disposition

| Unit                                                  | Review disposition                                                                                                                      | Required next gate                                                                                                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| auth-seams / WU1                                      | Committed `2a486e4` and SDK transport `62ab52d`; both reviewed without findings; local-port fix done                                    | Retain focused transport witnesses; full IAM OAuth/proxy integration remains independently gated                                                                  |
| delivery-seams / WU6                                  | Approved bounded re-gate is in implementation; policy contracts remain unfrozen                                                         | Private ingress, server-compiled publication/source observations, explicit opt-in profiles, shared native/OAuth handler and trusted-total/path witnesses below    |
| GitHub / WU3                                          | Earlier profile commit `9bbf5b9`; self-contained optional dispatch guard committed `d9d0789`; final dispatch review without findings    | Preserve verified dispatch boundary; full source/Control/publication integration remains separate                                                                 |
| templates / WU7                                       | Not committed; data design now approved under ADR-0049                                                                                  | Implement separate trusted/generated artifacts; close shared-realm/raw-credential, service-ID registration and pagination/body findings; re-gate against the spec |
| runtime / WU2                                         | CHECK coordinator committed `a39ad24`, actual-Postgres leader 41 passed / 0 skipped; legacy 1/6                                         | CHECK only; preview/staging/data activation, provisioner and fresh-revision/healthy-old witnesses remain open                                                     |
| IAM / WU8                                             | Earlier repair `7632b0d` remains committed; latest full actual-Postgres gate 696 passed / 3 failed / 0 skipped                          | Diagnose hook/dispatch races before acceptance; focused metadata/client reviews do not close the failing full gate                                                |
| proxy / WU9                                           | All three P2 repairs closed; final real-Caddy 290/1,502 and all three typechecks green; no review findings; committed `c84b3c0`         | Preserve one shared authorizer and transport-observable escaped-path semantics; complete preview/Control/E2E integration gates                                    |
| Control / WU10                                        | Incomplete; webhook/poll paths do not yet enforce policy                                                                                | Enforce effective policy at every publication/deployment ingress, including webhook/poll; re-gate with corrected delivery contracts                               |
| source / WU11                                         | Earlier narrow dispatch witness retained; observation author 266 passed / 0 skipped actual Postgres, but epoch-seconds P1 repair active | Older millisecond fixtures did not catch the defect; re-review correction and Delivery/Control publication integration before acceptance                          |
| hosted-consumer / WU12 and affected data provisioning | Bound creation authored 44 passed / 2 PG skips; async consumers/data semantics/IAM/front-door work integrating                          | Generic landing/health/build is not CRUD hosting; server binding/backup, SQL/invocation/outbox and integrated typecheck gates remain open                         |
| Execution contract                                    | Accepted and committed `36184ca`; clean final review; leader normal typecheck and 25 tests / 364 assertions; scoped quality green       | Preserve accepted dispatch/redaction semantics in adapter and coordinator integration; contract acceptance is not full execution acceptance                       |
| Docker execution adapter                              | One lane/redaction fix round closed; independent acceptance 23/169, SQLite probes and normal typecheck passed                           | Leader final actual offline rerun pending; Postgres tests underway/unverified; no full backend or preview acceptance                                              |
| Swarm client/private custody                          | Bounded transport/encrypted private custody committed `1b30d76`; leader 65/530 including actual Postgres                                | Custody repair closed; full adapter/broker remains in implementation and unaccepted                                                                               |
| Cloudflare trusted graph / native broker              | Graph committed `735b18b`, leader 44/88 plus typecheck/dry-run; broker author offline 27 SDK/SQLite + 6 local-image tests               | Broker independent review pending; candidate-first rollout under implementation; no Cloudflare cloud acceptance                                                   |
| Baseline-test unit                                    | Review passed; committed `d2f3c2c`                                                                                                      | YAML correction gate passed with the supplied focused evidence; no further fix round is pending for this unit                                                     |

The managed-CIMD architecture blocker is resolved by the user-approved ADR-0046 trust decision.
Auth and GitHub approvals close their reported fix-round findings, not the whole workflow. Delivery
still needs a further fix/re-gate. ADR-0047's historical data-design hold is now resolved by ADR-0049;
its immutable body records the earlier decision boundary.

### Trusted data design — approved, implementation gates open

The former proposal graduated to the approved
[spec](../specs/hosted-builder-trusted-data.md) and ADR-0049 on 2026-10-04. It selects
per-app/environment trusted placement over a central API and separates generated server code from
database/IAM custody. Its detailed restricted AST, live IAM intersection, invocation/SQL ceilings,
outbox authority, native custody, migration and fresh-preview contracts govern implementation.
No Contember Node/Postgres engine adoption or Cloudflare-native implementation proof is claimed.

Freeze concrete data/IAM/provider seams with their owners before consumers implement them. Required
witnesses include real D1/Postgres rollback and contention, revocation/late-effect races, direct-call
and cross-scope denials, field/filter/join/count leaks, bounded outbox delivery after normal invocation
completion, uncertain-send refusal, migration restore and healthy-old-preview preservation. The
spec contains the full list and ownership handoffs. Data-API 64 KiB/256 KiB limits do not close the
independent Delivery source-publication budget/profile/ingress review.

### Execution contract — accepted implementation, adapter integration pending

ADR-0048 adopts the existing open provider-envelope pattern, one static execution adapter independent
of deployment and private provider lease custody. The independently step-reviewed dispatch semantics
are binding: SQL CAS persists an exclusive active marker before an external effect; a monotonic stop
tombstone prevents future admission. Stop is confirmed only when **all** admitted senders are proven
closed and external termination is proven. Paused/crashed/lost-response admissions remain unknown.
Clock advance, lease/TTL expiry, new fences, budgets and new attempts across the same project lane
cannot reclaim/bypass that admission. Late acquire responses enter only private durable cleanup
custody, never execution. Swarm has no acquire idempotency key and GET cannot recover a lease secret;
TTL is not termination proof. Fresh error normalization closed the codec-error redaction repair;
the leader accepted and committed the contract as `36184ca` after a clean independent review,
normal-workspace typecheck, 25 tests / 364 assertions and scoped lint/format/diff checks. Earlier
pending-fix entries remain historical. Docker and Swarm adapter gates are separate.

### Delivery publication — approved bounded re-gate, implementation underway

The latest user approval narrows the pending Delivery fix to the following contract and ingress
behavior. The implementation unit is running; approval does not freeze unfinished contracts or
accept a publication workflow. Record this gate here without changing accepted ADR bodies.

- Accept publication only through exact authenticated private ingress. The trusted server compiles
  the publication and its publication ID; callers cannot replace it with arbitrary source or self-
  attested evidence. Trusted source observations bind head/base, PR, check results and protection
  state before the permitted action.
- Capabilities/profiles are explicit opt-in. Native `/api/rpc` and OAuth
  `/api/automation/rpc` use the same handler and policy checks; neither route can bypass the
  effective caller/app/environment/action intersection. Binding existence or a source event grants
  no merge/deploy authority.
- Enforce **64 KiB per file and 256 KiB combined total across all trusted publication files**,
  including server-added/generated files. Apply the total to the full trusted bundle, not only the
  model-submitted subset. Reject ancestor/path collisions before mutation. These bounds are
  independent of the data API's request/response limits.
- Preserve the existing immutable revision digest identity over **files plus plan**. A separate
  files-only helper may represent publication content; it cannot silently redefine the stored
  revision digest or source/review identity.
- No automatic repository creation, workflow edits, force-push or cloud deployment is authorized
  by this fix. Source retains its verified mutation-dispatch boundary and private credential custody.
  Its unit remains uncommitted until the policy contracts and affected routes are re-gated.

Required acceptance: consistent refusal through both ingress routes, server-owned publication/source
evidence, opt-in policy narrowing, exact complete-bundle byte bounds, ancestor-collision denials and
files-plus-plan identity preservation. Control/source/consumer integration and independent review
must pass before the Delivery seam is declared frozen.

### Zerops Swarm VM — approved adapter and bounded manual lifecycle witness

The following official-documentation research was checked on 2026-10-03, before the
subsequent implementation approval and limited live probe:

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

On 2026-10-04 the user approved the replaceable execution design in ADR-0048 and **only** a temporary
standalone LIGHT project in `prg1`, `swarm-vm@1`, minimum 0/maximum 1 VM, 1 CPU, 1 GB RAM and 5 GB
disk for a bounded lifecycle probe followed by deletion. No public route or VPN setup was used.
The official orchestrator `/swagger/openapi.yml` was retrieved through the authenticated platform
UI proxy: **62,058 bytes**, API version **1.0.0**, SHA-256
`39edb731a31a419f9dfa0e33008f29c3d6656e3c30763babb3a9babad31bbc6e`.

The first probe verified pool bounds, acquired a VM and inspected it without a lease. Its strict
wrong-lease oracle then failed: the API returned `held-by-other`, not the assumed unknown-lease reason.
The first project was deleted. The corrected probe required HTTP **400**, `containerAction` and the
sanitized observed reason **held-by-other**. It used a second project with the same bounds, rather
than changing the expected result to success. The leader reports all **nine manual checks passed**:

| Manual check          | Supplied observation                                                                |
| --------------------- | ----------------------------------------------------------------------------------- |
| Pool limits           | Authorized 0/1 VM and resource bounds                                               |
| Acquire               | ACTIVE, current-image, clean VM                                                     |
| Inspect without lease | Observation succeeds without revealing lease custody                                |
| Wrong lease           | HTTP 400 `containerAction`, sanitized reason `held-by-other`                        |
| Normal exec           | UID 2023; Linux `6.6.142-0-virt`; Docker `26.1.5`; `API_TOKEN`/`ADMIN_TOKEN` absent |
| Renew                 | 600-second TTL                                                                      |
| Release               | Reset completed                                                                     |
| Reacquire             | Same VM, new lease; previous `/tmp` file absent                                     |
| Delete/wait           | HTTP 200 and empty inventory                                                        |

Both temporary projects were deleted, with deletion validated by a separate project-list check.
The probe was a local scratch harness, not committed and not a regression suite. The evidence is
supplied by the leader, not rerun by DOCS. It does not prove hostile workload isolation, broker or
firewall enforcement, deny-all egress, adapter crash safety, preview provisioning or the full hosted
product. The nine successful checks do not make TTL a termination proof for unknown mutations.
Further cloud mutation/deployment needs new approval; the limited test authorizes no application
rollout or durable Swarm installation.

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
CHECK coordinator is committed as `a39ad24`, leader actual-Postgres 41 passed / 0 skipped with separate
legacy 1/6; **full runtime remains partial and unaccepted**. Execution contract `36184ca` is accepted.
Docker's one lane/redaction repair round passed independent 23/169 acceptance and SQLite
probes; later real-backend disposition must be independently recorded. Swarm transport/private custody
is committed `1b30d76` at leader 65/530 including actual Postgres; full adapter/broker remains in
implementation. Adapter integration and healthy-old-preview/fresh-revision data witnesses remain open;
the earlier backend/check witnesses do not establish that lifecycle.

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
  and healthy-old-preview retention under the approved trusted-data spec and ADR-0049.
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

**Current disposition:** the user approved the bounded private-ingress/publication/opt-in/byte-budget/
path and identity re-gate above; implementation is running. Policy contracts are not frozen or complete.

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
  Witness exact private publication ingress, server-owned publication/source evidence, opt-in profiles
  and the shared native/OAuth handler. Bound each file to 64 KiB and all trusted files combined to
  256 KiB; reject ancestor collisions and preserve files-plus-plan revision identity before re-review.
  Do not infer a complete publication workflow from prior unit results.
- **Touch points.** `packages/control-contract/**` excluding its manifest, and
  `packages/control/src/source-connection-port.ts`. The latter remains exclusively reserved here;
  it is not claimed frozen before completion and review.

### WU7 — Provider starters (effort M; templates unit)

**Current disposition:** not committed; implement the approved trusted-data specification.
Review findings: P1 shared-realm auth bypass/raw DB credentials, P1 unnecessary service-ID registration
blocking, and P2 pagination/body limits remain behavior gates, not a continuing data-design hold.

- **Problem.** The baseline has one fixed Bun/SQLite starter rather than independent target artifacts.
- **Verify first.** Inspect the existing starter and provider compiler contracts before changing source.
- **Scope.** Zerops starter first, then independent Cloudflare starter and template witnesses.
- **Acceptance / witness.** Each starter produces the selected provider's artifact outside Control;
  template tests use independent expected behavior and preserve immutable source identity. Both
  provider gates remain required.
- **Touch points.** Builder `src/template.ts`, `src/templates/**`, `src/templates.test.ts` only.

### WU8 — IAM lifecycle (effort L; IAM owner)

**Current disposition:** latest leader full actual-Postgres gate has **696 passed / 3 failed /
0 skipped / 3,287 assertions / 53 files**. Hook race/32-retry and dispatch-race diagnosis is pending;
this is a failed gate. Focused metadata fixes passed review at 13 SQLite cases with 13 Postgres skips;
the private HTTP client passed independent combined 43 tests, but core IAM is uncommitted.

**Earlier accepted repair:** SQL and malformed-scope repairs approved and committed with IAM/contract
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

**Current disposition:** source observation integration author reports actual-Postgres 266 passed /
0 skipped, but its older millisecond fixtures missed an independent P1 epoch-seconds defect. Repair
is active; observation/publication integration is not accepted.

**Earlier narrow repair:** final dispatch review reports no findings; narrow source/GitHub repair is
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

**Current disposition:** bound creation author 44 passed / 2 PG skips; immutable server bindings and
backup integration remain active. Generic real-Bun starter landing/health/build is not CRUD hosting.
Earlier consumer 16/94 and data-contract 63/159 remain history; committed JSON/nested/effect seams
have subsequent witnesses above. SQL kernel, invocation/outbox front door and IAM data authority
are still being implemented and unaccepted. A fresh integrated builder typecheck must establish
the earlier six-error checkpoint's disposition; preview/staging/CRUD and full cross-plane gates remain open.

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
remains incomplete; hosted-consumer/data work follows the approved spec and concrete seam gates. Territory
assignment does not imply full workflow approval: Delivery still requires a fix/re-gate. No complete
publication/deployment workflow is claimed.

| Owner                  | Exclusive write territory (package manifests excluded except integration)                                                                                                                              | Handoff                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| auth-seams / WU1       | `packages/auth-core/**`, `packages/auth/**`, `packages/jwks/**`, `packages/proxy-contract/**`, `packages/iam-contract/**`                                                                              | IAM lifecycle, proxy consumers and Control                                                |
| delivery-seams / WU6   | `packages/control-contract/**`, `packages/control/src/source-connection-port.ts`                                                                                                                       | Control/source enforcement and hosted consumers                                           |
| GitHub / WU3           | `packages/github-app/**`                                                                                                                                                                               | Private source adapter and provider callers; no builder-held credentials                  |
| runtime / WU2          | Builder `src/model.ts`, `src/store.ts`, `src/store.test.ts`, `src/runtime.ts`, `src/{model,runtime}.test.ts`, `src/persistence/**`, `src/execution/**`                                                 | Templates, hosted consumers and composition                                               |
| templates / WU7        | Builder `src/template.ts`, `src/templates/**`, `src/templates.test.ts`                                                                                                                                 | Runtime/source model and hosted consumers                                                 |
| DOCS / WU5             | Current integration assignment: trusted-data spec and its old idea path, specs/ideas indices, ADR-0048/0049, ADR-0047 frontmatter only, decisions index, `docs/INDEX.md`, this sprint and spike README | All other docs, code, manifests and workflows; exact files assigned by the leader         |
| IAM / WU8              | `packages/iam/**`                                                                                                                                                                                      | Shared auth contracts remain auth-seams-owned                                             |
| proxy / WU9            | `packages/proxy-core/**`, `packages/proxy/**`, `packages/provider-cloudflare/src/proxy-worker.ts`                                                                                                      | Proxy contracts remain auth-seams-owned                                                   |
| Control / WU10         | `packages/control/**` except `src/source-connection-port.ts`                                                                                                                                           | Delivery seam port remains delivery-seams-owned and is not yet frozen                     |
| source / WU11          | `packages/source-zerops/**`, `packages/provider-zerops/src/source/**`, `packages/provider-zerops/src/source.ts`                                                                                        | Cloudflare uses its independent Control/source path; no common source service             |
| hosted-consumer / WU12 | Builder `src/service.ts`, `src/mcp.ts`, `src/server.ts`, `src/schema.ts`, `src/ui.ts`, `src/ui.js`, `src/style.css`, `src/{service,mcp,server,schema,ui}.test.ts`, `e2e/**`                            | Runtime, templates, contracts and integration                                             |
| integration / WU4      | `packages/local-stack/**`, `packages/installation-*/**`, root manifests/scripts/lockfile, `.github/workflows/**`, all package manifests                                                                | Assigned code changes go to their owners; no concurrent edits in their territory          |
| Leader                 | All remaining unassigned files                                                                                                                                                                         | Explicit assignment before another unit writes; no concurrent edits in reserved territory |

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
- Broad backend/tenant-engine adoption is not approved. Implement only the approved trusted-data
  spec using existing dependencies/versions and native Worker/D1 and Bun/Postgres compositions;
  Contember's Node/Postgres engine is not a demonstrated Cloudflare implementation.
- The sole live exception is the completed temporary Swarm test above. No additional cloud mutation
  or deployment follows from data/adapter implementation approval.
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
  Its originally open data-design gate is resolved by ADR-0049; the old body is historical and immutable.
- [ADR-0048](../decisions/0048-separate-execution-providers-from-deployment.md) accepts public open
  execution contracts and private Docker/Swarm VM adapters, independent static deployment selection,
  credential-free handles/private lease custody and non-expiring external mutation admission.
- [ADR-0049](../decisions/0049-isolate-generated-code-from-app-data.md) and the
  [spec](../specs/hosted-builder-trusted-data.md) accept per-app/environment trusted data placement,
  isolated generated server code, restricted definitions, native kernels and bounded invocation/outbox authority.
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
   full runtime remains unaccepted. Data design is approved under ADR-0049. Preserve ADR-0046/0047 and
   do not infer integrated completion from focused witnesses.
2. Complete the approved bounded Delivery re-gate above, including server-owned publication/source
   evidence, explicit opt-in profiles, shared native/OAuth handler, complete trusted-file budgets,
   ancestor collisions and unchanged files-plus-plan revision identity. Fresh tests/review are required;
   keep policy contracts unfrozen while implementation runs.
   Complete Control policy enforcement on webhook/poll as well as direct RPC; no complete publication
   or deployment workflow can be claimed before these gates pass.
3. Integrate execution/check first using contract `36184ca` and durable CHECK coordinator `a39ad24`.
   Preserve committed Swarm custody `1b30d76` while implementing its full adapter/broker. Re-gate
   local shutdown after the load-error/alias repair; independently review the author-complete native
   broker and implement candidate-first provider rollout. Diagnose the failed full IAM gate and
   repair source's epoch-seconds defect. Rerun integrated builder typecheck against the earlier six-error checkpoint.
   Adapter previews must deny until provisioned; do not substitute the manual probe for regression witnesses.
4. Implement the approved trusted-data spec under ADR-0049 through owner-frozen contracts. Resolve
   the P1/P2 template findings and implement ADR-0047 binding selection and platform-automatic
   preview provisioning with fresh revision data. Amend runtime selected-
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
   completion. Keep this sprint active while required gates, delivery fixes or data implementation remain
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

The current integration checkpoint includes the explicitly approved trusted-data design and execution
adapter work. Earlier entries describing a data-design hold remain historical, not active blockers.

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
- 2026-10-04 — User approved independent execution providers → ADR-0048, and the detailed trusted-data
  design → ADR-0049 / approved spec. Data-design hold removed; execution/check integration first,
  then required Data/Delivery integration for the full hosted goal. Concrete contracts, review and
  implementation witnesses remain open; existing dependency versions and verified local unit commits required.
- 2026-10-04 — Independently step-reviewed execution dispatch semantics frozen; implementation still
  has one codec-error secret-leak fix round pending the leader gate, uncommitted. Private Docker
  offline-check implementation and Swarm client/lease custody are in progress; previews deny pending
  provisioner. Fresh builder typecheck has six errors at the integration seams listed above.
- 2026-10-04 — Limited authorized Swarm manual probe: official 62,058-byte/version-1.0.0 spec recorded
  above; first wrong-lease oracle failed on `held-by-other`, first project deleted; corrected HTTP-400
  `containerAction` oracle passed all nine checks at identical bounds in a second project. Both
  projects deleted and independently absent from project listing. Scratch harness is not committed
  or a regression suite; no hostile isolation, broker/firewall or full hosted acceptance claim.
- 2026-10-04 — DOCS integration: proposal graduated to specs; navigation and ADR-0048/0049 added;
  ADR-0047 changed only by exact `amended-by: 0049` frontmatter. Scoped dprint/diff checks, 190
  relative file links and five heading fragments passed across ten assigned documents. Current
  gates and historical evidence remain distinct. DOCS ran no code/cloud tests and made no commits.
- 2026-10-04 — Subsequent read-only DOCS review reports no findings. Execution contract codec-error
  normalization accepted after a clean independent review and committed `36184ca`; leader normal
  typecheck, 25 tests / 364 assertions and scoped lint/format/diff passed. This closes the earlier
  contract fix gate, not adapter or full-product integration.
- 2026-10-04 — Data-contract leader normal-workspace typecheck and 63 tests / 159 assertions passed;
  independent review has no findings after resolving its initial missing-`zod` setup failure. Contract
  evidence does not establish runtime authorization. Leader `bun install --ignore-scripts` preserved
  423 existing dependency identities; additions are workspace aliases with the existing `zod` version.
- 2026-10-04 — Docker's one fix round closed P1 cross-attempt lane/P2 error redaction; independent
  acceptance 23 tests / 169 assertions, SQLite probes and normal typecheck passed. Agent real offline
  check passed; leader final real run pending. New Postgres tests underway, not verified. Swarm client/
  custody leader normal typecheck and 34/195 passed; review leaves P1 cross-attempt lane, P2 SQL-error
  redaction and P2 incoming-`SwarmError` handling for one pending fix round; no full provider/broker.
- 2026-10-04 — Generic coordinator, async consumers, data model semantics and IAM data-authority
  implementation active; no functional full-product claim. Approved Delivery re-gate above is in
  implementation: exact private ingress, server-owned publication/source observations, opt-in profiles,
  shared native/OAuth handler, 64 KiB/file and 256 KiB total trusted files, ancestor collisions and
  unchanged files-plus-plan revision identity. Source's verified dispatch unit remains uncommitted
  on underway policy contracts. No new repository/workflow/force-push/cloud authority is granted.
- 2026-10-04 — Subsequent commits: CHECK coordinator `a39ad24` (leader actual PG 41 passed / 0 skipped,
  legacy 1/6); accepted JSON semantic fixes `2577b90` (independent 60/280); Swarm bounded transport/
  encrypted custody `1b30d76` (leader 65/530 including actual PG); nested-page/byIds/integration-effect
  contracts `16f6d5f` (independent 84 passed / 0 failed, typecheck); CF trusted graphs `735b18b`
  (leader 44/88, normal typecheck, native dry-run only). These commits do not finish preview/staging/CRUD hosting.
- 2026-10-04 — Native CF broker author-complete offline: 27 SDK/SQLite + 6 real local-image tests,
  actual Bun 1.3.14 pinned base. Node UID/GID options are ignored there; POSIX privilege drop verified
  thread credentials. `node:child_process.spawn` was explicitly user-approved; earlier rejected-summary
  interpretation corrected. Independent review pending; no CF cloud acceptance or rollout.
- 2026-10-04 — IAM metadata snapshot/grants/immutable-expiry fixes accepted by focused review,
  13 SQLite cases / 13 PG skips; private HTTP client author 19, independent combined 43/no findings,
  normal typecheck, 64 KiB input/response and 5-second bounds. Core IAM uncommitted. Leader full actual
  PG run **696 passed / 3 failed / 0 skipped / 3,287 assertions / 53 files**, hook race/32-retry and
  dispatch-race diagnosis pending. This run fails acceptance and is not waived by focused review.
- 2026-10-04 — Source observation author actual-PG 266 passed / 0 skipped used older millisecond
  fixtures; independent P1 epoch-seconds defect under repair, integration unaccepted. Bound creation
  author 44 passed / 2 PG skips; generic definitions, immutable bindings and idempotent one-project/
  app-environment semantics authored, server binding/backup integration active. Real-Bun generic
  starter landing/health/build is not CRUD hosting.
- 2026-10-04 — SQL kernel/invocation/outbox front door, full Swarm adapter/broker, CF candidate-first
  rollout and source/Control publication orchestration actively being written, unaccepted; transient
  signatures are not executed evidence, invocation dependencies linked. Shutdown scope AND current
  provider/install labels accepted read-only; author 9 real-Docker tests retain foreign containers;
  independent rerun load error resolved by workspace aliases, leader local gate pending. Historical
  running local-stack containers untouched; no new cloud/repository/push/publish authority.
- 2026-10-04 — Approved data spec clarified: nested parent-specific page/count/cursor and narrowing
  byIds; 1–32 `{ integrationId, payload }` effects, including effect-only mutation; one trusted facade
  operationId shared across IAM/SQL/outbox; exact receipt replay before fresh reservation creates no
  new effects. Child generation independent of invocation generation, source snapshot/grants/expiry
  immutable; normal parent completion/expiry preserves committed outbox authority, cancellation/
  revocation/revision deactivation prevents new dispatch. Implementation and full-product gates stay open.
- 2026-10-04 — User approved completing the interconnected employee flow with integration/E2E tests
  and mocked external providers, without production validation. The active completion gate is binding
  selection → immutable custom revision → check → private enrollment/fresh-data preview → independent
  Control publication/PR/merge/deploy. Further generic infrastructure work must serve this flow.
- 2026-10-04 — Guided/hosted classification repair supplied full Control acceptance: 679 passed,
  0 failed/skipped, 3,503 assertions across 63 files with actual Postgres. The unchanged guided daemon
  completed two deployments and revocation. An immutable app/environment hosted marker replaces the
  generic pairing receipt as classifier; missing configuration never downgrades a persisted marker.
- 2026-10-04 — Native Builder supplied 24 focused passes / 251 assertions and both offline Worker
  builds. Leader root typecheck initially failed only on an ambient D1 type leaked through the public
  CF provider; explicit imported types and their existing package dependency repair the consuming
  installation typecheck. Concurrent connected-E2E fixtures are still under implementation; no final
  root typecheck or complete hosted-flow pass is reported.
- 2026-10-04 — Independent runtime review accepted 49 scoped frontdoor/compiler tests and emitted
  native/Bun builds. Independent CF rollout repair review accepted 112 tests and package typecheck.
  SQL review accepted five repairs but reproduced a required incoming relation bypass when an endpoint
  implicitly deletes a join row. Leader opened a separate bounded root-cause repair with a dual-dialect
  rollback regression; SQL acceptance remains open.
- 2026-10-04 — Outbox repair re-review accepted the approved logical-fence semantics. Exclusive admission
  commits at the `pending` → `sending` SQL CAS. Final send authorization is the successful gate's SQL
  snapshot; delaying delivery of that result does not move authorization after cancellation. A later
  cancellation tombstone blocks subsequent authorization and automatic resend, but cannot prove that
  the already-authorized sender has stopped. SQL, IAM and HTTP have no shared atomic cancellation point.
  A local mutex would not establish a cross-process guarantee. Scoped evidence: 30 passed, no skips,
  including real SQLite replay/dispatch; no external exactly-once or instantaneous revocation claim.
- 2026-10-04 — Accepted Swarm execution adapter/broker committed locally as `06a5d24`. Leader leased
  gate: 86 passed, 0 failed/skipped, 2,366 assertions with actual Postgres; adapter and broker typechecks,
  scoped format and lint passed. Native Swarm source execution remains separately unenabled. Private
  IAM target enrollment, Control provisioning, both preview compositions and the connected E2E gate
  are in progress. No push, publication or application deployment occurred.
- 2026-10-04 — Accepted immutable IAM data authority, separate target provisioning and Control-only
  private delegation refresh committed locally as `2c84d64`. Independent enrollment checks: 64 passed,
  0 failed/skipped, 321 assertions with SQLite and actual Postgres. Bounded SDK transports committed as
  `879dfd2`; leader full auth SDK gate: 169 passed, 0 failed, 5,556 assertions. Builder must use its
  ephemeral source OAuth credential for interactive delegation; it never holds the Control refresh key.
- 2026-10-04 — Accepted SQL kernel, invocation/data HTTP, trusted frontdoor and outbox committed as
  `cc34f8c`. The dependent implicit-join deletion rollback repair closed the earlier SQL finding.
  Leader data-core gate: 186 passed, 0 failed/skipped, 1,012 assertions with actual Postgres; typecheck,
  scoped lint and formatting passed. These package results do not establish the whole hosted flow.
- 2026-10-04 — Native Source merge → deployment counterexample repaired: historical PR base/head
  remain immutable; fresh `currentBaseCommitSha` must equal the actual merge and expected deploy SHA.
  Native GitHub HTTP-mock publication → PR → squash merge advancing `main` → queued exact-SHA deploy
  passed independently on SQLite and Postgres. Wrong SHAs/ref and movement after enqueue refuse effects.
  Contract and private compiler overhead accepted independently: 47 passed / 257 assertions; private
  request bound is 73,728 bytes, while the public publication RPC remains limited to 65,536 bytes.
  Contract committed as `c8dd7fc`; implementation integration remains uncommitted.
- 2026-10-04 — Leader local Postgres/S3 backend gate: 163 passed, 0 failed, 585 assertions across
  11 files. Docker custody regression committed as `f7d0fa5`. Initial combined root gate failed;
  clock-sensitive UUID/deadline tests were made deterministic without relaxing their assertions
  (`9de70fe`), and the stale proxy strip-list expectation now requires the trusted gate marker
  (`53ef57e`). The unchanged guided daemon passed its focused two-deploy/revocation rerun. Strict
  emitted native wrappers, connected preview recovery and the final root gates are still open.
- 2026-10-04 — Control private IAM enrollment author reports 724 full Control passes with Postgres.
  Independent review passed 21 focused tests / 192 assertions but reproduced a pending-receipt model
  digest contradiction. One bounded repair round now compares the complete parsed receipt with its
  immutable reservation identity, including actions, targets, permissions and stable request IDs.
- 2026-10-04 — Connected integration exposed another production gap hidden by test-side configuration
  changes: static Source custody knew only the template ref, while publication uses an exact immutable
  revision ref. Private ceiling-bounded Source revision enrollment, compiler path/bundle evidence and
  native/Bun transports are being connected. Zerops allocation/origin discovery and private role upload
  are implemented; candidate-specific trusted-project health and durable stable-proxy selection remain
  active. No complete passing two-provider hosted acceptance or final release gate is claimed.
- 2026-10-04 — Leader isolated release pack and tarball smoke passed for all 30 public packages at
  the local validation tag `v0.0.0-ci.0`; no package was published. The corrected clock/quota regressions
  passed 93 tests across three files with real Postgres. Native strict type-graph isolation now passes
  the 14-test emitted-wrapper suite; the full provider package passed 204 tests / 1,909 assertions.
- 2026-10-04 — Latest leader connected hosted gate: 8 passed, 2 failed, 205 assertions across five
  files. Binding-scoped OAuth creation/read, real IAM/MCP, Control refresh, both emitted-runtime CRUD
  cases and the current Cloudflare full-flow fixture passed. Zerops preview recovery and PR-only
  consent remain failing. Preview fixtures still require replacement with real provider coordination;
  provider labels on a local runtime are not native preview acceptance.
- 2026-10-04 — Independent Source enrollment review reproduced changed model bytes at identical
  paths passing an enrolled immutable revision ref. One repair round now compares the actual canonical
  publication model digest with the enrolled digest before reservation or dispatch. Other enrollment
  transport/ceiling checks passed on SQLite and Postgres; the unit is not accepted until re-review.
- 2026-10-05 — User instructed completion after the explicit three-seam approval request → ADR-0050.
  Implementation resumes for the private Cloudflare probe router, Zerops prepared-preview source
  identity and publication-flow-scoped delegations. Source model-byte repair passed bounded independent
  acceptance and was committed as `d493bc7`. Control/Source owner reports 1,098 tests passed with actual
  Postgres, no failures/skips, including complete receipt integrity and connected publication. The
  last whole hosted gate remains 8 passed / 2 failed until the production compositions are connected
  and rerun; default Builder startup currently lacks those attachments.
- 2026-10-05 — Completion integration preparation: native Builder build includes the actual
  `cloudflare-native.ts` entrypoint; concrete provider and Source dependencies are runtime-owned.
  Generated Zerops artifact check and release dependency validation pass. Leased pack and isolated
  tarball smoke pass for all 30 public packages, including the native rollout and private Zerops
  probe public subpaths. Release-script typecheck and scoped lint/format pass. These checks ran before
  the remaining root/provider edits finished and are not the final integrated acceptance gate.
  Node startup's hardcoded Docker dependency is being replaced with explicit static Docker/Swarm
  composition using the previously accepted execution adapter; no live Swarm execution is authorized.
- 2026-10-05 — Interim root typecheck was terminated by the command's 120-second timeout after
  multiple package checks completed. It is not a passing root gate. The final root run requires a
  longer command budget after the active compositions settle.
- 2026-10-05 — Leader Node execution-composition gate uses actual SQLite and Postgres: 8 passed,
  0 failed/skipped, 552 assertions. The static Swarm factory performs no startup/prepare HTTP calls;
  native mock transport witnesses CHECK/artifact/confirmed stop and unknown-run custody after restart.
  Independent read-only review accepted the four-file unit with no findings. Root caller must preserve the raw operator recipe before parsing and
  align its existing Docker test fixture target; these are not bypassed by the unit's passing gate.
- 2026-10-05 — Approved execution, trusted-data and completion-boundary decisions/spec are committed
  locally as `814bc6c`; no push or deployment. Connected acceptance added an original-delegation-expiry
  regression: OAuth refresh succeeds but retrying the old IAM delegation request currently extends
  its ceiling. A separate IAM root-cause unit is fixing issuance; the failing assertion remains.
  Complete E2E still waits for default provider preview/deployment compositions rather than injected
  preview maps or a deployment provider returning `succeeded`.
- 2026-10-05 — Default queued deployment also requires a compiler-approved native deployment
  reference pinned to the actual merged commit and revision; a Control enrollment bundle is not a
  native rollout approval. Source's published candidate custody and Control's private runtime
  allocation/preview/retirement roots are being connected. Stable Zerops selection's mandatory baked
  proxy verification now has a serving-side owner on the existing private health listener; no health,
  environment or fixture response substitutes for the artifact proof.
- 2026-10-05 — User again instructed completion after the explicit remaining three-boundary status
  report → ADR-0051. Operator allocation templates, Control/IAM-owned exact inspection enrollment,
  read-only full-trusted IAM binding and baked/loaded proxy evidence with project-local inspection are
  approved. Implementation and both default-root E2E gates remain open. The hosted CI gate now also
  includes the actual default-native test and prepares the trusted broker/Caddy images; no live
  application deployment or publication is part of this change.
- 2026-10-05 — Independent review accepted ADR-0051 and its navigation entries. Delegation review
  closed the live-mint and initial-bootstrap regressions after actual Postgres rechecks, but found a
  new P1: later bootstrap membership can replace lost original source-grant permissions on retry,
  private refresh and data establishment. The prior repair round is closed; a separately gated IAM
  provenance unit now preserves original authority backing rather than trusting later elevation.
  No IAM all-green or complete-product acceptance is claimed from the 972-pass/1-fail interim run.
- 2026-10-05 — The original-source authority unit passed independent review and 40 SQLite/actual
  Postgres checks. Its versioned persisted provenance prevents later bootstrap membership from
  replacing lost original grant permissions. The latest IAM/auth run passed 1,216 tests with zero
  failures or skips (11,054 assertions, 83 files); this is package evidence, not product acceptance.
  The dedicated `fabrika-test-pg` container disappeared during concurrent local work. The leader
  restored an isolated cached Postgres 17 instance on `127.0.0.1:55433` and confirmed readiness.
  Helpers inspect its fresh credentials privately. The previously frozen broker image is also
  absent; current compiler changes require a fresh verified image before final hosted acceptance.
  The hosted CI job now provisions its own PostgreSQL service for the mandatory Source witness.
- 2026-10-05 — Independent automatic-inspector review found one P1 credential-separation defect:
  padded administrator-key configuration bypasses raw inspection-key collision checks, allowing an
  inspection credential to perform foreign-app administrative writes. Its single repair round must
  validate normalized credentials in shared IAM assembly before Worker or Bun exposes capabilities.
  The previously green 1,216-test run does not establish acceptance of this boundary.
  Serving evidence now includes a compiled baked artifact with fresh real-Caddy autosave inspection,
  private proof success, public proof refusal and runtime-manifest override refusal. Independent
  serving review is active; its compiler/Control/Source attachment remains a separate product gate.
- 2026-10-05 — Both IAM authority units are independently accepted and landed locally in `63e5fed`.
  The repaired full IAM/auth suite passed 1,222 tests, zero failures/skips, 11,163 assertions across
  83 files. Independent collision rechecks passed nine SQLite/Postgres tests and the original
  production-module reproduction. The inspector key cannot become an administrator credential.
  The local Docker composition repair is independently accepted: selected roots must match the
  Compose mount, and Swarm is rejected before settings writes or cleanup. Its scoped run passed
  11 tests with one optional real-Docker lifecycle witness skipped; package typecheck passed.
  The hosted suite now uses `--isolate`. The latest completed root typecheck has two remaining
  provider/Source test typing errors; root formatting found 20 draft files needing formatting.
  Root lint exited successfully with 16 warnings and 1,913 informational diagnostics. Neither
  successful lint nor package evidence closes the default two-provider product acceptance gate.
- 2026-10-05 — Default Builder proxy-binding attachment passed its upgraded shared-fixture scope:
  25 tests, zero failures, 347 assertions. The producer is real Control SQL allocation custody with
  separate Source SQL, default recorded inventory and mounted private HTTP read; no static success
  reader. Builder typecheck and both offline native builds passed. Source's serving relay positive
  still constructs the read handler directly; it has not exercised the compiler-emitted default
  Bun listener. That emitted-listener Postgres witness and the full Builder immutable published
  index graph remain product gates. The limited Source startup witness mocks its upstream published
  registration transport. Serving recheck closed rejected-build output residue, but found a new P2:
  failed rollback deletes the predecessor config backup. A separately gated backup-custody unit
  must preserve that recovery file; its prior repair round is closed.
- 2026-10-05 — The leader created the private `fabrika-connected-test-custody` network and attached
  the designated custody backends at `fabrika-custody-postgres:5432` and
  `http://fabrika-custody-storage:9000`. A trusted container completed a real SQL query and bucket
  read. The new native database harness subsequently verified both custody backends, signed S3
  reads, real per-allocation Postgres 18 DNS aliases, install/rollback/reopen and owned-resource
  closure. Generated execution retains its separate network and credential restrictions.
  The rebuilt native broker `sha256:8a9092c1287ae88998c433b30aad9c024b4f54143c97ebb42c0a7d5f7801e059`
  is available; its 69 execution, 19 factory and four transport checks are pre-repair scoped evidence.
  Independent Source review found three P2s: Source-version drift across probes, registration
  responses too small for supported migrations, and latest-CHECK selection invalidating original
  prepared custody. Their single coordinated repair round is active. Compiler review also requires
  the canonical namespace parser to accept Control's colon grammar. Artifact identity remains open
  until post-repair transitive bundle bytes are compared; no stale image proof is relabeled.
- 2026-10-05 — The coordinated native operation contract now separates operation custody from the
  actual source revision. Artifact factory, broker and catalog sources derive operation identity
  from the immutable build reference; candidate Worker and physical D1 names use that operation.
  The stable proxy/router, logical dataset and IAM revision remain unchanged. Independent scoped
  artifact review found no actionable defects. Source-only execution checks passed 59 tests with
  11 image-dependent skips; factory/transport checks passed 26 tests with two Docker skips. These
  overlapping scopes are not a combined total or corrected-image acceptance. Broker/catalog byte
  comparison and emitted-runtime verification remain gated on all-owner source freezes.
- 2026-10-05 — The compiler frontdoor and asynchronous test-key unit is frozen. Cloudflare emits
  service then human gates; Zerops preserves its public Data exception before those gates. Actual
  proxy/JWT tests cover invalid-bearer refusal, human fallback and unchanged claims without token
  minting. The five-file isolated regression passed 94 tests, and the emitted-wrapper scope passed
  17 tests; those scopes are not additive. Builder strict typechecking passes after the external
  execution fixture parses the unchanged canonical recipe through its existing schema. Independent
  review accepted this new compiler unit with no findings and reran both actual compiled proxy/JWT
  cases: two passed, zero failed, 728 assertions. The original CHECK/namespace review is separate.
- 2026-10-05 — Shared native custody stays Builder-owned. Control's approved operator input is
  `FABRIKA_CONTROL_NATIVE_RUNTIME_RESOURCES`, with `accountId`, infrastructure `stage`, unqualified
  `scriptName`, and actual Builder recipe inventory in
  `builder: { name, rolloutDatabase: { id, name }, artifactBucketName }`. Control must match account
  and stage, and require its existing service-reference qualification to equal `builder.name`
  exactly. The recipe uses its supplied name directly. Rollout D1 and execution R2 references use
  the exact recipe identities; no default basename, prefix stripping or second DO namespace is
  permitted. The owner graph checks passed 16 tests with zero failures and 122 assertions against
  actual Builder recipes and installed IaC generation across local, stage and production settings.
  Regeneration without native inventory preserved the exact Control Wrangler bytes and all three
  existing migrations. The owner reports final Control and provider strict typechecks, scoped format
  and lint checks passing. Independent storage-reference/graph review remains open, as do initial
  proxy-manifest alignment and both complete default-provider employee flows. The external
  CHECK witness may use the already-cached exact production
  recipe image after digest/version checks; it does not authorize recipe changes or an OCI rebuild.
- 2026-10-05 — Startup coordination is consolidated in
  [the canonical revC contract](../specs/zerops-trusted-startup.md): fixed
  `.fabrika/installed-candidate.json`, flat inspection registration/input and health,
  no inspection-ID environment variable, and a 65,536-byte manifest. Source's local
  expanded projection and materialized GZIP each have an approved 8 MiB ceiling;
  existing compiler and full Git archive budgets remain unchanged. The real fixed
  allocation bootstrap port retains its two-field receipt. A Source fixture that
  attempted full placement with bootstrap v1 is corrected to test refusal before
  effects, preserving the original allocation/ownership proof.
- 2026-10-05 — Current-run leader verification found and repaired two concrete
  provider-consumer mismatches. IAM issues a canonical 30-byte `px_` credential;
  only the probe source-key parser now accepts that form alongside its existing
  32–4096-byte range. Other authority-key bounds and separation remain intact.
  The role-build reader accepts the exact trusted manifest deploy path while
  retaining read support for the original descriptor; generated projection is
  unchanged. An asynchronous provider fixture caused isolated-test initialization
  failures and now computes its actual descriptor hash synchronously. Five edited
  files are handed back to the sole provider integrator for final checks and freeze.
  The corrected isolated provider scope passed 56 tests, zero failures, 755 assertions.
  This replaces the earlier provider snapshot as test evidence, not final byte closure.
- 2026-10-05 — The actual emitted default Zerops listener passed its focused
  startup witness with Postgres: one test, zero failures, 1,275 assertions. It reads
  its bounded own manifest and automatically installs private candidate health,
  then uses real IAM service issuance/minting, narrow inspection and generated DATA
  reads. Ordinary public frontdoor remains user-only. Source's actual mounted HTTP
  prepared-upload witness subsequently passed one test, zero failures, 1,329 assertions.
  These scopes are not a combined employee-flow or published-deployment acceptance.
- 2026-10-05 — User instructed completion of the current run without starting more
  agents. No further agents were started. Current release validation passes for
  30 public packages using the local validation argument `--tag=v0.0.4`; nothing
  was published. Root lint exits successfully with 17 warnings and 1,935 informational
  diagnostics. Root format check still finds draft files, and root typechecking
  has fixture diagnostics and a terminated 120-second attempt. Neither is passed.
  Provider corrected freeze, Source/Control startup integration, coherent native
  artifact bytes and both complete default-root employee flows remain open.
- 2026-10-05 — Provider integrator replaced the obsolete snapshot with a checked
  twelve-file source freeze. The existing independent reviewer matched all twelve
  hashes and closed the unit without actionable findings. Its isolated combined
  scope passed 57 tests, zero failures, 771 assertions; the earlier forbidden-ID
  P2 is closed. The actual-issued IAM credential regression and exact old/new
  descriptor-list negative cases are included. Compiler then matched the provider
  freeze and passed its three-test startup/artifact/metadata scope with actual
  IAM and Postgres (3,201 assertions). This overlaps the leader startup witness;
  counts are not added. No corrected OCI artifact or complete product claim follows.
- 2026-10-05 — The longer leader root typecheck completed with Source, Builder and
  provider packages passing. Only the in-progress Control assignment test has a
  `Uint8Array<ArrayBufferLike>` versus `ArrayBuffer` diagnostic at native GZIP
  decoding; the diagnostic is sent to its existing owner without scheduling a new
  agent run. Root scripts checking was not reached. Source's bounded archive repair
  is approved: one concrete canonical manifest beyond at most 256 original files,
  plus required deduplicated/bounded parent-directory TAR entries using the existing
  internal header writer. Original file bytes/hashes and compiler limits are retained.
