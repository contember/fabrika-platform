# Hosted builder completion handoff

## Rebase checkpoint — 2026-10-06

The `mcp-spike` branch was rebased onto local main at `6090968`. The duplicate
installation descriptor test commit was superseded by main's semantic descriptor
tests. Hosted decisions were renumbered to ADR-0049 through ADR-0057.

Integration verification: the repository typecheck, formatter, linter and diff
checks passed. The targeted Control/provider/runner suite passed 308 tests with
PostgreSQL enabled. The full repository test command did not pass: it reached
the ten-minute limit with failures, including isolated-test initialization errors
and bundle-boundary assertions. No live provider acceptance or push was performed.

The shared namespace admission and recovery integration preserves both execution
paths. A remaining architectural issue is the runtime-owned proxy's historical
`buildFromGit` transport: source identity is checked after activation, unlike the
ordinary namespace's pinned upload to a reserved version. Extending immutable
uploads to hosted proxy builds was approved in scope but is not implemented.
The investigated approach is a Source-generated Git-tree-checked file inventory,
bound to an exact upload/version receipt and checked by the compiler and inspector.
It also requires an explicitly compatible pinned build recipe; existing pins and
unresolved historical operations must not be silently converted. The final user
instruction was to finish the rebase, rather than continue expanding its design.

The original product handoff below remains historical context.

Updated 2026-10-05. **The product goal is NOT complete.** Component test passes and
source hash freezes do not establish a deployable application from ChatGPT.

## Goal

Employees use their own ChatGPT/Claude through MCP to select a preconfigured
repository/application/environment binding, create arbitrary application logic,
run CHECK, open a protected fresh-data preview, and independently publish, create
a PR, merge and deploy according to operator policy. Fabrika runs no coding model.

Complete both Cloudflare and Zerops default-root flows. Internal IAM, SQL kernels,
compiler, Builder, Control, Source and execution/provider coordinators must be real.
External cloud/GitHub transports may be mocked. Mocking deployment success or
mounting candidate health manually does not prove acceptance.

## User instructions and working state

- Reply in Czech; code and documentation in English.
- The latest user request is a handoff. Previously: finish the current run and
  **do not start additional agents**. Do not resume the old coordination fan-out.
- Keep work minimal. No new framework, generic executor, table or coordinator
  without a concrete requirement. Read `CLAUDE.md` and affected package instructions.
- No pushes, releases, live cloud/GitHub changes, application deployment, new OCI
  builds, workflow modifications for published apps, or dependency changes are authorized.
- Preserve proxy-only gate evaluation, typed Control RPC, provider-specific secret
  custody, immutable original CHECK/source authority and unknown-effect fencing.
- Generated execution remains nonroot, `network=none`, without private credentials,
  platform/repository mounts or Docker socket. Do not silently reinterpret isolation.
- Use CPU leases for heavy work. Root `test` and `test:hosted` retain `--isolate`.
- Do not stash, blanket-stage, revert others' work or overwrite unfamiliar edits.
- **Current Git state is detached HEAD at `63e5fed`**, confirmed during this handoff.
  Most subsequent implementation is uncommitted. No branch or PR was created in
  this continuation. Do not assume a named branch or create one without permission.
- Fresh live session check at handoff showed only the leader session running:
  `ses_f03a65e68ffexq8Ok4YsWvd9iG`. The old subagent runs have ended.

## Read first

- `docs/reference/overview.md`: product purpose.
- `docs/sprints/sprint-2026-10-02-hosted-builder-productionization.md`: active plan
  and historical run log. Historical pending entries can be superseded by this handoff.
- `docs/specs/zerops-trusted-startup.md`: canonical startup revC contract.
- `docs/specs/hosted-builder-trusted-data.md` and ADRs 0053–0056.
- `docs/decisions/0022-the-proxy-is-the-only-enforcement-point.md`.
- `docs/reference/zerops-platform.md`: verified native archive/network/lifecycle facts.
- `packages/builder-hosted-spike/OPERATOR_RUNTIME_PROBE.md`: existing operator
  issuance composition; production scope/expiry are explicit inputs.

## Current progress

### Accepted foundations

Existing local commits include actual IAM OAuth/delegation, SQL data kernels,
Docker/Swarm execution custody, Source mutation guards and private inspection.
The last commit is `63e5fed` (automatic inspection and immutable delegation backing).
Earlier full IAM/auth verification: 1,222 passed, zero failures/skips. Do not repeat
that unchanged suite merely to accumulate evidence.

Uncommitted but independently accepted units include Cloudflare operation-scoped
rollout identity, shared Builder-owned D1/R2/DO resource references, public token
forwarding, compiler service/human gates, and proxy artifact publication/rollback.
The native artifact image predates current shared-source changes.

### Canonical Zerops startup — implemented

- Path `.fabrika/installed-candidate.json`; maximum 65,536 UTF-8 bytes.
- Exact manifest: `{formatVersion:1, attemptId, candidate, kernel, enrollment,
  inspection:{registrationId,input}, health:{path,actionId,input,query}}`.
- Checked compiler metadata is separately `{inspectionInput,health}`.
- Full environment v2: four existing base values plus candidate-probe key,
  inspection key and probe-source key. No `FABRIKA_DATA_INSPECTION_ID` environment field.
- Only the probe-source key accepts actual IAM's 30-byte `px_` + 27 base64url
  characters, alongside the existing 32–4096-byte range. Other key bounds and
  distinctness checks remain enforced. Real IAM issuance regression passes.
- Control persists `{attemptId,placement,trustedVersionId,generatedVersionId}`
  before trusted upload using immutable NULL-only CAS in its existing admission.
- Source reads assignment through the existing authenticated allocation endpoint
  with optional `placementAttemptId`, checks original allocation and stores upload
  intent in the existing `SourceMutationStore`. No new startup endpoint or table.
- Trusted receipt has original three fields plus manifest and exact compressed
  upload hashes. Generated receipt retains three. Fixed allocation bootstrap
  retains its separate two-field receipt; it is not a full deployment bypass.
- Original captured CHECK survives newer CHECKs and completed retries. Unknown
  upload outcomes do not resend, including after restart/worker recovery.
- Archive permits at most 256 original files plus one concrete canonical manifest;
  emits unique bounded parent directory entries before files using existing TAR
  writer; preserves original contents. Expanded and GZIP local limits are each 8 MiB.
- Emitted trusted entry reads/checks its manifest and mounts private health before
  opening the listener. It does not wait for post-ACTIVE candidate SQL.
- `createTrustedCandidateHealthFrontdoor(FrontdoorOptions)` is service-only,
  credential-provenance-bound, GET/HEAD and read-action-only. It uses the same
  verifier, live IAM `Data.open`, generated DATA execution and cleanup. Ordinary
  public `createTrustedFrontdoor` remains user-only.

### Final component evidence

Counts overlap; do not add them. Source hashes below were independently matched
by several owners. Repeated hash notices are not additional functional verification.

| Unit                                                             | Final evidence                                                                                                                                                | Review status                                           |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Provider startup, environment, assignment, receipt, build reader | Owner 57/0/769; independent 57/0/771; strict, formatting, lint and browser bundles pass                                                                       | Exact 12-file review closed, no actionable findings     |
| Compiler/default startup                                         | 7/0/4,534 across four files with `--isolate`; Builder strict and 10-file formatting/lint pass                                                                 | Final new 10-file independent verdict not received      |
| Private candidate Data frontdoor                                 | 65/0/344, actual SQLite and PG; IAM/Data strict and four-file formatting/lint pass                                                                            | Requested existing reviewer; final verdict not received |
| Source startup/archive/custody                                   | 12/0/14,057; final parser/recovery 2/0/2,821; generated archive 1/0/1,331; GZIP limit 1/0; strict and format pass; 11 portable + 11 Node bundles build/import | New 24-file independent review pending                  |
| Control assignment/environment                                   | Scoped root 3/0/14,269 with SQLite+PG; SQL 2/0/1,318; PG migration 1/0/2; strict and format pass                                                              | Bounded review closed, no actionable findings           |

Source scoped lint: no errors/warnings, 241 informational key-access suggestions
in shared files; four new files clean. Control scoped lint: no errors/warnings,
13 informational suggestions in shared files; new test clean. A review's 111-test
count includes 106 imported fixtures, not 111 newly scoped tests.

Final ledgers/check records (machine-local `/tmp/opencode`):

- Provider 12: `fabrika-zerops-startup-corrected-freeze-sha256.txt`.
- Compiler 10: `compiler-trusted-startup-freeze-sha256.txt`.
- Source 24: `source-trusted-startup-final-freeze-sha256.txt`.
- Source 22 bundles: `source-trusted-startup-final-bundle-sha256.txt`.
- Source record: `source-trusted-startup-final-freeze.json`.
- Control 11: `control-startup-assignment-freeze-sha256.txt`.
  Ledger SHA256 `e530fc379193a901356e108a39e6d374917f3267a9fa131df460c2e06aa06428`.
  Final assignment test SHA starts `4f8a8f03272facdf`; old `e8f69311…` is obsolete.
- Control record: `control-startup-assignment-final-freeze.json`.
- Data frontdoor 4: `runtime-candidate-frontdoor-sha256.txt`.

Original Source P2/CHECK repair reviews and snapshots are separate historical
units. Do not call the new startup tests closure of those old review requests.

## What works, and what is mocked

Actual default emitted Bun startup has been exercised with genuine IAM service
issuance/minting, narrow inspection, generated/Data HTTP and real PostgreSQL.
The fixture maps registered IAM origins to actual HTTP handlers through a fetch
spy and maps generated/Data origins to real loopback listeners. No manual probe
mount or static health callback proves that new startup test.

This is **not** actual native Zerops deployment, native DNS, Caddy, Source published
delivery or whole-product acceptance. Source/Control tests exercise real custody
and IAM/SQL with external native/Git/S3/proxy transports mocked.

Previously verified real local CHECK witnesses remain valid for their scope:
configured default Node CHECK/restart 1/0/13, actual Swarm broker/check/closure
1/0/14. Cloudflare scoped PR-only and expired-consent flows passed, but final queued
deployment has not passed against a coherent current image.

## Main unfinished functional boundary

`packages/builder-hosted-spike/e2e/connected-zerops-cloud.ts` build/deploy currently
sets `activeAppVersionId` and returns FINISHED/ACTIVE without executing uploaded
build/start bytes. Version readback is selected mock metadata, not running-byte proof.

No existing helper provides the missing isolated role runtime:

- `e2e/connected-native-database.ts`: PG18 service DNS and trusted harness only.
  Explicitly forbids generated attachment to its trusted network. `runHarness`
  exposes trusted repository/socket access and must not run generated code.
- `src/testing/emitted-zerops-listener.ts`: materializes emitted files and runs a
  supplied witness child; not a native-role DNS/version lifecycle manager.
- `e2e/connected-preview.ts`: custom SQLite/wrapper fixture, not default native root.
- `e2e/connected-native-platform.ts`: CF CHECK broker execution, not Zerops app runtime.

Required eventual proof: admitted original upload + immutable project/service/
version/allocation role → declared actual build/start → real startup before ACTIVE;
readback bound to exact running bytes, failed startup retains predecessor, role
isolation, genuine default IAM/DataPG health, positive owned-resource cleanup.

### Important approval history — do not repeat the coordination loop

The leader repeatedly approved and then revoked a proposed separate-network test
substrate. Those relays were contradictory and are **not a stable implementation
contract**. The final decision was delivered directly with `resume:false` to
existing E2E, Root and Source inboxes:

**Do not implement a new deploy-effect substrate in this run.** Preserve
`network=none`; no new private-DNS/HTTP transport grant, cached-image selection or
offline build mechanism is approved for that missing substrate. Close the run
with the blocker. Do not restart old agents or send another duplicate request.

For a future continuation, resolve this single concrete execution/isolation
decision with the user before creating a new mechanism. Do not infer that the
user's no-new-agents instruction meant the product itself was complete.

## Cloudflare artifact gate

The retained previous image is
`sha256:8a9092c1287ae88998c433b30aad9c024b4f54143c97ebb42c0a7d5f7801e059`.
It predates final operation/startup/shared-source changes and is not final acceptance.
Do not relabel/reuse it as proof of changed emitted bytes.

The artifact owner exclusively owned catalog/broker generation and comparison with
extracted image bytes. No corrected OCI build or final byte equivalence completed.
No new image build is currently authorized. Source-only checks with skipped image
tests cannot establish this gate.

## Final root checks and failures

- **Root typecheck passed**, including scripts:
  `/tmp/opencode/hosted-current-run-root-types-final.log`.
- Release validation passed for 30 public packages using `--tag=v0.0.4` as a local
  validation argument; no tag created or publication:
  `hosted-current-run-release-validate.log`.
- Root lint exited zero with 17 warnings/1,935 infos at that snapshot. Some owned
  cleanup occurred afterward; no final warning-clean root result is claimed.
- Last root format check failed on five draft files. Owners subsequently formatted
  Source/Control files and leader formatted Builder `src/persistence/backup.ts`.
  A final whole-root format check has not been recorded after all those changes.
- **Root tests did not pass.** `python3 /tmp/opencode/control-pg-check.py bun run test`
  crashed after approximately 426 seconds with Bun 1.3.14 segmentation fault at 0x0,
  then shell exit 132. Log: `hosted-current-run-root-tests.log`. Do not remove
  `--isolate`, change dependency/runtime versions or claim completed partial output.
- Connected companion run initially 7 pass/1 fail: Zerops valid publication was
  refused because the E2E Source allowlist omitted the new compiler-owned
  `.fabrika/runtime/trusted-startup.ts`. Existing E2E owner added that exact path
  in `e2e/connected-source.ts`; focused both-provider tests then passed 2/0/42:
  `connected-source-current-regression-fixed.log`. Production Source correctly refused.
- Control PG pre-PUT refusal was an **owned test assertion**, not Source failure:
  PG COUNT returns string `"0"`. Fixed with an existence query and moved assertions
  outside callbacks so HTTP error normalization cannot hide them. Final roots pass.

## What did not work

- Treating many component passes, freezes and repeated hash checks as product completion.
- Repeated owner-to-owner approval relays without one consumed authoritative decision.
- Calling the older helper “legacy” as if customer compatibility had been established.
  Its remaining generated-upload usage is concrete; no evidence required old full-deploy bypasses.
- Enforcing minimum 32 bytes on an IAM key that the actual issuer generates as 30 bytes.
- Updating emitted deployFiles without updating the provider's exact build reader.
- Async top-level fixture initialization under `--isolate`: binding TDZ failures.
  Fixed using actual synchronous SHA-256 of the same native descriptor bytes.
- Source tests importing Control HTTP root brought Cloudflare ambient types into
  Source typechecking. Unit fixture now uses actual guarded Control SQL; production
  still uses actual authenticated HTTP, independently covered by Control tests.
- Leader edits overlapping a provider owner without immediate provenance handoff.
  Resolved: leader authored five files (environment/test, build reader/test, placement
  fixture); provider integrator accepted them and produced final reviewed 12-file freeze.

## Next steps for a fresh conversation

1. Read this handoff and current Git state. Preserve the detached worktree and
   uncommitted work. Do not launch/resume agents unless the user changes that restriction.
2. Verify outstanding review verdicts if needed from existing records; absent a
   verdict, do not mark Source24, Compiler10 or Data-core4 independently accepted.
   Finish read-only review directly if authorized continuation requires it.
3. Resolve the single missing execution/isolation contract with the user. There is
   no approved existing role runtime port to discover by repeated grep. Then, if
   authorized, implement only the external native mock deploy-effect boundary.
4. Complete both default-root employee flows with genuine CHECK/custody/runtime
   execution, protected fresh-data preview, independent PR/merge/deploy, exact SHAs,
   restart/lost responses and revocation. No static ACTIVE/healthy shortcuts.
5. After coherent source acceptance, measure current CF catalog/broker against
   the old image. Obtain explicit authorization if a corrected OCI build is needed.
6. Diagnose the root Bun crash with the smallest meaningful isolated reproduction;
   preserve required flags and versions. Finish root format/lint/tests, generated
   resource checks and isolated release pack/consumer smoke after final changes.
7. Commit accepted units atomically using explicit paths after required checks.
   No blanket adds, new branches, pushes/releases or live deployment by assumption.

No percentage estimate is a completion criterion. The prior 15–20% remaining
estimate was informal; the missing execution substrate is a substantive uncertainty.

## Useful local tooling and retained resources

- `/tmp/opencode/control-pg-check.py <command>` privately supplies actual PG
  credentials **and already leases two cores**. Do not nest a CPU lease around it.
- `/tmp/opencode/fabrika-completion-backends.py <command>` privately supplies
  retained PG/S3/image inputs; it does not lease cores. Inspect before using; the
  configured CF image is the old baseline, not current acceptance.
- `fabrika-test-pg`: host 127.0.0.1:55433; trusted alias
  `fabrika-custody-postgres:5432`.
- `fabrika-connected-test-s3`: host 127.0.0.1:59000; trusted alias
  `fabrika-custody-storage:9000`.
- Retained network `fabrika-connected-test-custody`, owner label
  `fabrika.test.owner=hosted-completion`. Preserve foreign resources.
- Do not print credentials from Docker inspection or local auth configuration.
- Detailed continuation notes: `/tmp/opencode/hosted-current-run-leader-handoff.md`.
  This repository handoff supersedes its interim status where they differ.

## Old owner sessions — references only, do not restart

| Area                            | Session                          |
| ------------------------------- | -------------------------------- |
| Source                          | `ses_f03155d4effezVOtKGCGTT2ZLF` |
| Control                         | `ses_ef8d049dfffeQ8uuKmC1Ch2lpE` |
| Compiler                        | `ses_ef8a61fa9ffe9dGoXRPvO80TYQ` |
| Provider                        | `ses_ef90d6b53ffeCUjHy20xjChnBs` |
| E2E / provider review           | `ses_ef8122bdeffej12u1Y2Z94Kiu7` |
| Artifact                        | `ses_ef6d5ac44ffec13BjaCLrx9c02` |
| Root                            | `ses_ef972f92fffe7Xn1sbdxZGXGLV` |
| IAM / private Data health       | `ses_ef6d88e89ffe5b3QOhWWoZ3UyG` |
| Existing compiler/Data reviewer | `ses_ef40b4bfeffexq9CrTrJaUCS5H` |
| Original Source repair reviewer | `ses_ef459b603ffe1Edxq0UXuTjKVG` |
