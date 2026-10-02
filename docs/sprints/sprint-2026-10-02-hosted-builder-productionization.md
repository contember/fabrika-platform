# Sprint — Hosted builder productionization (2026-10-02)

**Goal.** Implement and verify one organization's hosted MCP builder with IAM OAuth, durable isolated
execution, policy-bounded Git writes and Control-owned application deployment: Zerops first, then
independent Cloudflare, with both target gates required.

**Theme.** Extend the executable local experiment into an operable hosted implementation and CI
contract. The client writes code; Fabrika runs no model. Passing this sprint establishes local and CI
witnesses, not production readiness or live managed-client compatibility. The user approved
implementation and CI with disjoint subagent units. No public deployment is authorized in this sprint.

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
Correct the assertions using an independent oracle for canonical meaning and original-source
identity. That correction and its verification are pending; do not skip the tests or waive them as
permanent baseline failures. The integration owner owns the correction, separate from hosted feature
behavior.

## Work units

### WU1 — Authentication seams (effort M; auth-seams unit)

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
- **Acceptance / witness.** Real Postgres/S3 tests prove immutable revision identity, stale-edit
  refusal, cross-project refusal, revision-bound review and crash recovery. Fault tests prove single
  lease ownership, bounded cancellation/expiry, no orphan routing activation and retention that keeps
  selected artifacts. Policy tests prove PR implies neither merge nor deploy, project cannot widen
  platform caps, and an environment A grant cannot deploy B. Generated checks/previews cannot read
  host mounts, credentials, socket or another project's data/network. Both provider paths submit the
  explicit commit through typed Control RPC; Docker staging alone cannot pass this gate.
- **Touch points.** Builder `src/model.ts`, `src/store.ts`, `src/store.test.ts`, `src/runtime.ts`,
  new `src/persistence/**` and `src/execution/**`, plus `src/model.test.ts` and `src/runtime.test.ts`.
  Reusable platform ports retain their existing contracts.

### WU3 — Explicit GitHub write profiles (effort M; GitHub unit)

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

### WU4 — CI and infrastructure composition (effort M; future integration owner)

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
- **Touch points.** `packages/control-contract/**` excluding its manifest, and
  `packages/control/src/source-connection-port.ts`. The latter remains exclusively reserved here;
  it is not claimed frozen before completion and review.

### WU7 — Provider starters (effort M; templates unit)

- **Problem.** The baseline has one fixed Bun/SQLite starter rather than independent target artifacts.
- **Verify first.** Inspect the existing starter and provider compiler contracts before changing source.
- **Scope.** Zerops starter first, then independent Cloudflare starter and template witnesses.
- **Acceptance / witness.** Each starter produces the selected provider's artifact outside Control;
  template tests use independent expected behavior and preserve immutable source identity. Both
  provider gates remain required.
- **Touch points.** Builder `src/template.ts`, `src/templates/**`, `src/templates.test.ts` only.

### WU8 — IAM lifecycle (effort L; future IAM owner)

- **Problem.** Shared authentication contracts do not implement durable OAuth consent/token state.
- **Verify first.** Consume reviewed auth-seams contracts after completion; trace both SQL backends.
- **Scope.** IAM-native authorization-code/S256 PKCE, managed CIMD, live consent/delegation checks,
  refresh rotation and revocation with existing `jose`, Web Crypto and SQL.
- **Acceptance / witness.** Exact resource/redirect/PKCE, replay, expiry, disabled-principal,
  arbitrary-audience and refresh-reuse negative tests; single-use races in SQLite and real Postgres.
- **Touch points.** `packages/iam/**` excluding its manifest; auth-seams files are owner handoffs.

### WU9 — Proxy integration (effort M; future proxy owner)

- **Problem.** OAuth admission must join the existing single proxy enforcement path.
- **Verify first.** Consume reviewed auth/proxy contracts after completion; trace existing mint callers.
- **Scope.** IAM bearer admission, OAuth path declarations and injected identity handling, preserving
  canonical gate semantics and browser session-provenance review context.
- **Acceptance / witness.** Invalid/wrong-audience bearer and forged injected header deny; IAM outage
  is a distinct outage denial. No new gate evaluator or public application service route.
- **Touch points.** `packages/proxy-core/**`, `packages/proxy/**` excluding manifests, and
  `packages/provider-cloudflare/src/proxy-worker.ts`.

### WU10 — Control enforcement (effort L; future Control owner)

- **Problem.** Typed contracts alone cannot enforce hosted app/action/environment delegation.
- **Verify first.** Consume reviewed delivery/auth seams after completion; inspect mutation callers.
- **Scope.** Live delegated authority, capability/policy checks and typed dispatch to the provider's
  private source adapter; preserve explicit commit and provider checkpoint recovery.
- **Acceptance / witness.** Deny wrong audience/app/environment/action, stale policy and cross-provider
  source binding before credential selection. Zerops first, then independently verified Cloudflare;
  neither target gate can be satisfied by Docker staging.
- **Touch points.** `packages/control/**` except `src/source-connection-port.ts` and package manifest.

### WU11 — Private source mutations (effort L; future source owner)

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

### WU12 — Hosted tools, policies and review (effort L; future hosted-consumer owner)

- **Problem.** Baseline tools enforce unconditional approval and local staging only.
- **Verify first.** Consume completed/reviewed runtime, templates, auth and delivery seams; trace all
  tool/UI authorization and source/job/review identities.
- **Scope.** PR-only default, separate platform merge/environment caps and stricter project policy;
  human review only where required, with verified session-provenance UI context distinct from hosted
  automation delegation. Invoke credential-free private source mutations through typed Control and
  compile/deploy the explicit commit for Zerops first, then independent Cloudflare.
- **Acceptance / witness.** Both provider E2E gates plus policy narrowing, stale review/source,
  cross-project and cross-provider negative witnesses; no Git credentials in builder or generated
  source/jobs/tool results. Retain modern MCP protocol and meaningful baseline lifecycle witnesses.
- **Touch points.** Builder `src/service.ts`, `src/mcp.ts`, `src/server.ts`, `src/schema.ts`,
  `src/ui.ts`, `src/ui.js`, `src/style.css`, `src/{service,mcp,server,schema,ui}.test.ts` and `e2e/**`.

## Exclusive write territories

These are implementation-unit assignments, not module ownership changes. Read access is unrestricted.
Each file has exactly one writer. All package manifests (`package.json`), including those inside
otherwise assigned directories, are reserved to integration. The leader may adjust assignments only
after affected units stop and acknowledge the new boundary; append the adjustment before writes resume.

The first six rows are the actual current assignments; future owners are reserved separately below.
Shared seams remain in progress until their agents report completion and the leader reviews and
confirms the contracts. This table assigns territory; it does not claim any seam is already frozen.

| Owner                         | Exclusive write territory (package manifests excluded except integration)                                                                                                   | Handoff                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| auth-seams / WU1              | `packages/auth-core/**`, `packages/auth/**`, `packages/jwks/**`, `packages/proxy-contract/**`, `packages/iam-contract/**`                                                   | IAM lifecycle, proxy consumers and Control                                                |
| delivery-seams / WU6          | `packages/control-contract/**`, `packages/control/src/source-connection-port.ts`                                                                                            | Control/source enforcement and hosted consumers                                           |
| GitHub / WU3                  | `packages/github-app/**`                                                                                                                                                    | Private source adapter and provider callers; no builder-held credentials                  |
| runtime / WU2                 | Builder `src/model.ts`, `src/store.ts`, `src/store.test.ts`, `src/runtime.ts`, `src/{model,runtime}.test.ts`, `src/persistence/**`, `src/execution/**`                      | Templates, hosted consumers and composition                                               |
| templates / WU7               | Builder `src/template.ts`, `src/templates/**`, `src/templates.test.ts`                                                                                                      | Runtime/source model and hosted consumers                                                 |
| DOCS / WU5                    | `docs/**`, `packages/builder-hosted-spike/README.md`                                                                                                                        | All code, manifests and workflows                                                         |
| Future IAM / WU8              | `packages/iam/**`                                                                                                                                                           | Shared auth contracts remain auth-seams-owned                                             |
| Future proxy / WU9            | `packages/proxy-core/**`, `packages/proxy/**`, `packages/provider-cloudflare/src/proxy-worker.ts`                                                                           | Proxy contracts remain auth-seams-owned                                                   |
| Future Control / WU10         | `packages/control/**` except `src/source-connection-port.ts`                                                                                                                | Delivery seam port remains delivery-seams-owned, frozen only after completion/review      |
| Future source / WU11          | `packages/source-zerops/**`, `packages/provider-zerops/src/source/**`, `packages/provider-zerops/src/source.ts`                                                             | Cloudflare uses its independent Control/source path; no common source service             |
| Future hosted-consumer / WU12 | Builder `src/service.ts`, `src/mcp.ts`, `src/server.ts`, `src/schema.ts`, `src/ui.ts`, `src/ui.js`, `src/style.css`, `src/{service,mcp,server,schema,ui}.test.ts`, `e2e/**` | Runtime, templates, contracts and integration                                             |
| Future integration / WU4      | `packages/local-stack/**`, `packages/installation-*/**`, root manifests/scripts/lockfile, `.github/workflows/**`, all package manifests                                     | Assigned code changes go to their owners; no concurrent edits in their territory          |
| Leader                        | All remaining unassigned files                                                                                                                                              | Explicit assignment before another unit writes; no concurrent edits in reserved territory |

Existing `packages/builder/**` local behavior remains governed by ADR-0042; the hosted unit cannot
silently repurpose it. Units return changed files, checks with actual results, `outsideTerritory` and
`blocked` to the leader. Only the leader integrates shared-manifest changes and final completion claims.

## Acceptance, fault and recovery gates

| Gate                     | Acceptance witness                                                                                                                                                                                                   | Fault/recovery requirement                                                                                                                                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAuth and proxy          | Managed metadata fixture → human consent → builder-resource bearer through real proxy; browser review uses verified session-provenance context                                                                       | Bad redirect/resource/PKCE/CIMD, metadata outage, code replay, refresh reuse and IAM outage deny; wrong-audience bearer never reaches a use case; browser authority never becomes automation delegation                                                                    |
| Policy and delegation    | PR-only default; explicitly enabled merge and each environment tested independently                                                                                                                                  | Tightened policy/disabled human revokes new work; stale approval or app/env mismatch denies immediately before external action                                                                                                                                             |
| SQL and S3 identity      | Immutable digest/source/job references survive restart with real backends                                                                                                                                            | Blob failure creates no usable revision; corrupt/missing selected artifact is explicit failure; concurrent stale edit/lease loser cannot overwrite or activate                                                                                                             |
| Execution and preview    | Actual credential-free test/build, project-separated private preview and bounded logs                                                                                                                                | Kill worker/host during work, expire lease and restart; reconcile labeled containers without double-running or deleting another job; failed startup retains previous selection                                                                                             |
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
- User steering is **Zerops first, then independent Cloudflare**; both app target gates remain
  required. Each Control composition still selects one provider bundle. Provider choice is not a
  runtime-port choice or permission to share credential selection across providers.

## Sequencing

1. Auth-seams, delivery-seams, GitHub, runtime, templates and DOCS work in their actual assigned
   territories. The leader reviews their completed work and confirms concrete OAuth/delegation, Git,
   persistence/execution and Control contracts before declaring seams frozen. Document external
   operation identity and failure results; do not infer completion from this plan.
2. Assign future IAM, proxy, Control, source, hosted-consumer and integration owners after prerequisite
   seams complete. Independent work may proceed in parallel only against confirmed contracts and
   disjoint territory. Integration owns all package manifests and the independent YAML test correction.
3. Implement and run the Zerops source/Control/template/E2E path **first**. Its source binding is the
   verified `connectionId` + `installationId` pair; Git mutations stay inside the private source adapter.
4. Implement and witness Cloudflare **independently after Zerops**, through its existing installation/
   source/Control path, without a Zerops connection row or common cross-provider source service.
   Run negative cross-provider credential-selection witnesses. Both target acceptance gates remain.
5. Leader runs required typecheck, lint, format, full tests and release checks under CPU leases,
   verifies the corrected YAML assertions with an independent oracle, reviews negative/recovery
   witnesses, and records exact commands, results and skipped backend counts. Any new failure blocks
   completion. Keep this sprint active while required gates or the baseline correction remain open.
6. Schedule backlog 92 after infrastructure inputs arrive. Only its real-host witnesses can close the
   client/provider/backup operational acceptance gap.

## Risks and remaining infrastructure inputs

| Risk/input                                 | Required evidence or owner action                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Managed-client protocol support            | Obtain exact ChatGPT/Claude CIMD identities/redirects and current client requirements; measure `2026-07-28` compatibility rather than silently enabling legacy fallback                                                  |
| Public identity and routing                | Operator supplies HTTPS issuer, builder/review/preview origins, DNS/TLS and private topology; generated apps cannot share the trusted review origin                                                                      |
| Docker host compromise/resource exhaustion | Dedicated host identity, authenticated private connection, network policy, image pinning, disk quotas/retention and orphan reconciliation; measure resource behavior on that host                                        |
| Persistence and recovery                   | Postgres and S3 coordinates/custody, backup/restore procedure and consistency witness; do not put secrets in this document                                                                                               |
| GitHub permission approval                 | Repository list and provider-specific bindings: Zerops connection/installation pair, independent Cloudflare installation; owner-approved `contents:write` + `pull_requests:write`, allowed branches and protection rules |
| Cloud targets                              | Prepared app identities, namespaces, environments, source connections, scoped provider credentials and permitted deploy policies for both targets                                                                        |
| Scope intersection                         | IAM and Control agree explicit app/action/environment claims; OR-scoped legacy permission lists cannot stand in for intersection                                                                                         |
| Lost responses and revocation races        | Durable external-operation records and final live policy checks; already-issued JWTs remain valid only within documented TTL bounds                                                                                      |
| Existing provider/audit limits             | Track backlog 86 and 71 separately; do not report this implementation as production-ready while required operational witnesses remain open                                                                               |

## Run log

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
