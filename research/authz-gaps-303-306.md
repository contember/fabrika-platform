# Backlog 303–306 checked against origin/main 675d3b3b9 (2026-12-11)

**TLDR.** All four items are still open; no commit since they were filed (2026-11-25/26) touched their cause. None
lets an agent with an ordinary device grant (`read`/`deploy`/`operate`/`request`) take a Control key or a secret
without a person. 305 and 306 each need a credential a person handed out (deploy rights at an environment whose
`deploy-request` is `off`, or a machine `iam.admin`). Recommendation: 305 fix now (a refusal of the combination, ~2 h);
306 fix now by the narrow refusal (~2 h); 304 fix now (~3–4 h, the only one where a usable key can outlive its request);
303 accept except the app-wide-write-before-`prod` item (fold it in or fix, see below).

## 305 — a deploy issues workload keys under a stricter `credentials` mode (medium)

**Still open.**
- `packages/control/src/workload-credentials.ts:334-347`: `iamWorkloadKeyIssuer` calls `workloads.issueKey` with the
  provisioning key, which `credentialsRefusal` exempts (`packages/iam/src/credentials-gate.ts:59`).
- `packages/control/src/workload-credentials.ts:147-165`: `credentialSlots` adds one connector key per imported owner, at
  `appEnvironmentId(owner, env)`, the owner's environment.
- `packages/control/src/approval/api.ts:333-412`: `setEnvironmentProtectionUseCase` accepts any combination of
  `deploy-request` and `credentials`; `packages/dashboard/src/lib/environment-protection.ts:131-156` shows both with no
  warning.
- `packages/control/src/approval/diff.ts:340-341`: a new job is a widening line with rule `job.added`, which
  `changeCategories` (`packages/control-contract/src/approval-policy.ts:64-89`) maps to no category, so no mode holds it.

**Exploit.**
- Who: an agent with a `deploy:<app>` device grant (or a key with `deploy.run`) at an environment set
  `credentials: person` and `deploy-request: off`.
- What: it starts a manual run of a commit whose contract declares a job (or webhook) with actions X. Control issues
  the job's key at that environment; the key holds X, at most 30 days, rotated by each deploy.
- Gain: the key goes into the deployed code's environment, not to the agent. The agent holds it only if the code it
  deployed hands it out. With the default `deployRequestCommits: merged` the commit must be on the trigger ref, so
  someone with repo write merged it. Bounded to actions the application's own catalog declares at its own environment;
  never a Control action.
- Connector variant: a consumer's deploy issues a key at a protected owner environment, holding only the export the
  owner approved for that consumer. Widens nothing the owner did not approve.
- In short: whoever may deploy code to the environment already controls what its code does; the gap is that the
  `credentials` setting reads as a promise it does not keep.

**Fix.**
- `setEnvironmentProtectionUseCase` refuses (400, naming both categories) a policy whose `deploy-request` is looser
  than `credentials`; the console form shows the same rule before saving. A stored row with the combination keeps
  working (refusal on the next save only).
- Connector key: record in ADR-0083 §8 that the owner's approved export is the gate (no change in code), with a test of
  an unprotected consumer and a protected owner.
- Estimate: ~2 h (use case + form + tests + ADR), plus a review round and CI.

## 306 — a machine's IAM-level policy edit restores an issuer's cover (medium)

**Still open.**
- `packages/iam/src/credentials-gate.ts:152-157`: `targetOf` answers `null` for IAM's own app id, so `credentialsRefusal`
  judges nothing there.
- `packages/iam/src/admin/policies.ts:84,113` and `packages/iam/src/admin/app-schema.ts:129`: `policies.create`,
  `policies.update` and `PUT /admin/apps/:app/schema` call `requireCredentialsMode(c, [{ app, scope: null }], 'role')`,
  which at `app = propustka` passes every caller.
- Only a grant to the issuer (`issuedKeysReach`, `credentials-gate.ts:115`) and re-enabling are judged.

**Exploit.**
- Who: a machine caller holding `iam.admin` (a `px_` key a person gave `iam.admin`, or the `admin` device grant, 1 h).
- Precondition: a key K issued for someone else by an issuer I who no longer holds `iam.admin` (demoted after issuing)
  but still holds a custom policy (or the `user-admin` role) R at IAM. K is narrowed to what I holds at K's app.
- What: the machine adds `iam.admin` to R (`policies.update`, or a schema reconcile of `propustka` over REST). K holds
  its whole issued set again, at an environment whose `credentials` is `person`. Side effect: I becomes an installation
  administrator.
- Gain: K's holder (not necessarily the machine) gets back authority K's issuer had when issuing it, no more. The
  machine needs a credential a person already trusted with installation administration (ADR-0083 §9).

**Fix.**
- Narrow refusal instead of judging every holder: a caller that is neither a person nor the provisioning key may not
  create or update a policy at IAM's own audience that holds `iam.admin`, and may not `PUT` IAM's own schema (403). No
  index needed, no fan-out over holders. Tests: both paths with a machine `iam.admin` key; a person still succeeds.
- Alternative (cheaper, ~1 h): state in ADR-0083 §9 that such an edit is trusted because a person gave the key
  `iam.admin`, and test the current behaviour.
- Estimate: ~2 h for the refusal, plus a review round and CI.

## 304 — a requested key can outlive its request (minor)

**Still open; one aspect wider than filed.**
- `packages/control/src/approval/requests/kinds/keys.ts:221-230`: `provisionRequestedKey` runs without
  `execution.signal`; `requests/iam.ts:161-162` takes none.
- `keys.ts:251-252`: `follow` closes the request `failed` when IAM has no row yet; nothing revokes by request id. The
  only revocation is `sweepUnfetchedKeys` (`packages/control/src/approval/requests/deliveries.ts:33-47`), for delivery
  rows past their deadline.
- New: `keys.ts:238` writes the delivery unfenced, and `fetchApprovalRequestKeyUseCase`
  (`packages/control/src/approval/requests/api.ts:211-229`) hands it out without checking the request's state, so a request that
  reads `failed` can still deliver its key.
- `approval/requests/api.ts:237-238` (`isRequester`): with no OAuth client, any other `px_` key of the same principal passes and burns the
  delivery; a fetched delivery is never revoked.
- IAM: `requested_api_keys.jwe` (`packages/iam/src/admin/api-keys.ts:291-297`) is never cleared; `apiKeys.requested`
  answers it to any `iam.admin` caller.
- The four test gaps are all still open.

**Exploit.** Nobody but the requesting agent can open the key (JWE to its private key). The risks are a live key
nobody tracks for up to 30 days after a slow IAM call; an agent ending up with a key from a request that reads `failed`;
and, with a leaked agent private key, any `iam.admin` caller reading the JWE from IAM.

**Fix.** On `follow` finding no row, IAM gets a tombstone verb so the late `provisionRequested` loses (409); pass the
signal; `fetchKey` refuses unless the request is `executed`; IAM's cron clears `jwe` past expiry and on Control's
fetched report; bind a clientless delivery to the requesting credential id. The four tests. Estimate ~3–4 h.

## 303 — follow and exactness edges of approval requests (minor)

**Item by item.**
- Provider-prepared fields in the put's follow: **fixed in effect** by 5aabd4c1b (2026-11-27). Core refuses a prepared
  registration that changes domain, public origin or namespace (`packages/control/src/api/registry/registration.ts:176-183`),
  so the follow's comparison (`approval/requests/kinds/registry.ts:257-258`) cannot misfire. 0 h.
- Suspend/resume behind a namespace proxy: **open**. `kinds/data.ts:131` settles `executed` from the registry record
  without the republish; `approval-request-external-kinds.test.ts:755` asserts it. Nobody gains: an approved
  "take offline" may read `executed` while the proxy still serves. Fix: the follow or the sweep queues the republish.
  ~1.5 h.
- `namesSource` requires global `app.manage` for unchanged `repoUrl`/`githubInstallationId`: **open**, only too strict
  (`kinds/registry.ts:457`). Fix: compare with the stored row first. ~0.5 h.
- `appPatch` refuses `''`: **open**, cosmetic (`kinds/registry.ts:378,382` `min(1)`). ~0.25 h.
- **App-wide write before `prod` exists: open, and the one item with a real effect.**
  - `packages/control/src/approval/requests/route.ts:36-48` (`gateDirectWrite`): for `env = '*'` the starts-protected
    branch (`:40`) is skipped; with no protected environment yet, nothing judges and the write applies.
  - Who: a non-person with the `operate:<app>` preset (or a key with `app.manage`/`secret.manage`).
  - What: all-environments variables and secrets (secrets on Cloudflare; Zerops refuses all-env provider secrets) and
    app-wide `apps.update` fields (`defaultBranch`, `workerDir`, `configPath`) while the app has no `prod`.
  - Survives `prod`'s registration: yes. `prod` starts protected and inherits the layer; its creation request page
    shows the declared names, not that the layer already holds agent-set values; a person creating `prod` in the console
    sees no page at all.
  - Fix: in `gateDirectWrite`, for the all-environments layer add every absent environment that starts protected to
    the reach and answer 403 as the single-environment write does. ~2 h with tests.
- Test gaps: **all open** (`approval-gate-coverage.test.ts:156,161,176`; no interruption tests for `data.start` after
  the record, `data.recover`, `resume` with a record, a proxied suspend; provider-kept secrets on the Zerops shape
  only). ~2 h.

## Summary

| Item | State on 675d3b3b9 | Who can exploit, what they gain | Fix | Estimate |
| ---- | ------------------ | ------------------------------- | --- | -------- |
| 305 | open | a deployer at an env with `deploy-request` looser than `credentials`: a job/webhook key (app's own actions, ≤30 d) in the deployed code, no person | refuse the combination (400) + console rule; ADR line for connector keys | ~2 h + review/CI |
| 306 | open | a machine `iam.admin` credential: re-widens keys whose issuer lost `iam.admin`, by editing a policy/schema at IAM's own audience | refuse a machine policy at IAM's audience holding `iam.admin` and a machine `PUT` of IAM's schema (or ADR "trusted") | ~2 h (ADR-only ~1 h) |
| 304 | open, slightly wider | the requesting agent only: a key from a request that reads `failed`, or a live untracked key up to 30 d | IAM tombstone on `failed`, signal, `fetchKey` only when `executed`, clear IAM's JWE, bind clientless delivery | ~3–4 h |
| 303 | 1 fixed, rest open | item 5: an `operate:<app>` agent sets all-env variables/secrets that `prod` inherits protected | 403 for all-env writes while a starts-protected env is absent; others cosmetic/tests | ~2 h (item 5) + ~4.5 h (rest) |
