# An agent asks for a new protected environment; a person approves it with one click

**TLDR.** Today an agent cannot create an environment that starts protected (`prod`, or one that was deleted while
protected). Control refuses with 403 because no approval request can wait for an environment that does not exist yet.
The proposal is to let `apps.environments.put` on such an absent environment become an ordinary approval request. The
request waits in the `approval_requests` row, which has no foreign key to the environment. The environment's _starting
protection_ (the tombstone, or the `prod` default) judges it. The approval page shows a summary built from the manifest
(domain, services, secret and variable names, what gets created, who asked); the raw manifest stays one click away.
Approving runs the same `putAppEnvUseCase` as the console, as the approver. Nothing else changes: secrets, variables and
data writes on an absent environment keep their 403, and `apps.register` keeps its person rules.

## What is refused today, and why (verified)

- Commit `09b6db8c0` (2026-11-25, "a non-person's write on an absent environment that starts protected is refused")
  added the refusal to `gateDirectWrite`. It is at `packages/control/src/approval/requests/route.ts:35-40`:
  `reachOf` returns null for an absent environment, and when `startsProtected` holds, any non-person's write there
  answers 403 (`startsProtectedRefusal`, `route.ts:58-61`).
- Why the commit did it: before it, a key's put, variable or vault-kept secret on an absent `prod` answered 200 and
  wrote it. Registration then ran those values without any person being asked (review finding 1 on `#439`).
- The request path has the same gap. `createApprovalRequestUseCase` answers 404 when `reachOf` is null
  (`packages/control/src/approval/requests/api.ts:149-150`). The `apps.environments.put` kind requires an existing
  environment in `admit` and `captureBefore` (`kinds/registry.ts:113-133`, comment: "an environment that does not exist
  yet has nowhere for a request to wait, so its registration is never requested").
- The person-only checks on a new environment that starts protected (`approval/human.ts`):
  `requirePersonToPointDomain`, `requirePersonToPointTriggerRef` and `requirePersonToPointPublicOrigin`. Even without
  the gate, a key's put with a domain would get 403 there.
- Jonáš's reading is therefore right. A device grant (every bearer is a non-person, `isConsolePerson`) gets 403 from the
  gate, and `approvals.requests.create` gets 404. Only the console form works, and it takes the pasted
  `fabrika.manifest.json` (`dashboard/src/components/app-detail/EnvironmentForm.tsx`).

## Where the request waits before the environment exists

- **In its `approval_requests` row, as every request does.** The table has no foreign key to `app_envs` on purpose:
  "the record outlives its application and environment" (`migrations-postgres/0038_approval_requests.sql`). No schema
  change is needed.
- **The starting protection judges it, not a live row.** The registry already reads what a new environment of
  `(app, env)` starts as: `getStartingProtection` (`db/registry.ts:702`). That is the `app_env_protection` tombstone's
  flag, categories, policy and settings, or the defaults with `protected = 1` for `prod`. `appEnvPolicy` and
  `appEnvSettings` already take exactly those columns. So `reachOf` gains one case: an absent environment that starts
  protected reaches its starting protection. Every rule that reads the reach (`refusingEnvironment`, `decidersOf`,
  `requestTtlHoursOf`, `stricterPolicy` at execution) then works unchanged.
- **An absent environment that does not start protected** (any name but `prod`, never protected) stays as today: an
  agent's put applies directly. A person protects it afterwards with `apps.environments.protect`.

```mermaid
sequenceDiagram
  participant A as Agent (key or device grant)
  participant C as Control
  participant P as Person (console)
  A->>C: apps.environments.put prod (manifest, domain, …)
  C->>C: gate: env absent, starts protected, registry mode ≠ refuse
  C->>C: admit (validation, claims, domain free) and store the request
  C-->>A: 409 approval_requested + link
  P->>C: open link: summary, raw manifest on demand
  P->>C: Approve (passkey if the settings ask)
  C->>C: lease <app>:<env>; still absent? same starting protection?
  C->>C: putAppEnvUseCase as the approver (IAM gates, provider services, row)
  C-->>P: executed
```

## What changes, in short

1. `gateDirectWrite` (`route.ts`): on an absent environment that starts protected, `apps.environments.put` becomes a
   request (409 `approval_requested`, as for any other gated write). The starting policy's `registry: refuse` keeps the
   403. Every other category on the absent environment keeps its 403: secrets, variables and data have no environment
   to wait for, and they are set through ordinary requests once it exists.
2. `reachOf` (`rules.ts`): the starting-protection case above, typed as the columns the judges read (not a fake
   `AppEnvRow`).
3. The `apps.environments.put` kind (`kinds/registry.ts`):
   - `admit` and `captureBefore` accept an absent environment.
   - For an absent one, the before-state is `{ absent: true, protectionRevision, startingDigest }`: the tombstone's
     revision and a digest of the starting protection. If the environment is created meanwhile, or the tombstone
     changes, the request closes `stale` at execution, as every kind does.
   - `admit` refuses up front what the execution would refuse before any provider call: `assertNewEnvironmentName`,
     `admitAppEnvPut` (dev rules, authoring, trigger ref taken), `assertProxyDomain`, `assertCrossOrigins`,
     `assertDomainAvailable`, the namespace lookup, and the provider's `registrationResourceClaims` (for example, a
     Zerops proxy target without a domain).
4. The execution is the existing one, with no new write path: `putAppEnvUseCase` as the approver, under the
   `<app>:<env>` lease. It writes IAM's gates first, and the provider's `prepareRegistration` creates the services; then
   it writes the row at `{ absent: true }`. The approver is a person in the console, so the domain, trigger-ref and
   public-origin person checks pass as they do for the console form today.
5. The summary: an optional, pure provider method `describeArtifact(artifact)` in `@fabrika/provider-contract`. Zerops
   answers the manifest's services (hostname, type) and its declared secret and variable names, reusing
   `manifestServiceHostnames`, `declaredSecrets` and `declaredVariables`. A provider without the method gets the
   provider-neutral facts only.
6. The raw manifest: a read procedure `approvals.requests.input` returns the stored input. It is visible to the same
   readers as the full description (`mayExecute`), and the page loads it only on "Show the raw manifest". This keeps a
   49 KB input out of `approvals.requests.list`.
7. CLI: `fabrika control apps environments put` already goes through `directWrite`, which prints the link of a 409
   `approval_requested`. MCP is not touched.

## What the approval page shows

The lead is one sentence: **"Create the protected environment `holding-os@prod`"**. Below it, the facts in this order:

| Fact                          | Source                                                     | Note                                                                                                                                            |
| ----------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Asked by                      | requester principal, OAuth client or key (existing header) | the client id is the agent's text                                                                                                               |
| Starts protected because      | `prod` default, or "it was protected when it was deleted"  | from the starting protection                                                                                                                    |
| Domain                        | `environment.domain`                                       | "none" when absent                                                                                                                              |
| Public origin, cross origins  | input                                                      | only when set                                                                                                                                   |
| Trigger ref                   | input, canonical (`refs/heads/…`)                          | "none: deploys only by hand" when absent                                                                                                        |
| Deployment namespace          | `namespaceId` + the namespace's name                       |                                                                                                                                                 |
| Services the provider creates | `describeArtifact`: hostname and type, one per line        | Zerops: from the manifest's import document                                                                                                     |
| Secrets it declares           | names only, from `declaredSecrets`                         | "values are set after creation, each through its own request"                                                                                   |
| Variables it declares         | names only                                                 |                                                                                                                                                 |
| Contract                      | contract digest from the manifest, when present            | the first deploy shows its access lines                                                                                                         |
| What approving does           | fixed text                                                 | registry row, IAM gates for `<app>@<env>`, the provider's services; **no deploy**: the first deploy of an agent parks as its own deploy request |
| Manifest                      | provider, version, size, `sha256:`                         | "Show the raw manifest" opens it                                                                                                                |
| Expires                       | deadline                                                   |                                                                                                                                                 |

- All of it is plain data. The text the agent wrote is marked as the agent's (`agentText`), the rest as Control's own
  (`ownText`), as the existing kinds do.
- A reader who may only refuse sees what is created, but not the raw manifest (the same `full` rule as today).
- Wording and layout follow the deploy-request page of `#427`: the page renders a phone-width view, and the summary
  comes before the raw data.

## Trust rules

- **Who may ask:** the put's own action, `app.manage` at the application (`operate:<app>` preset), held by the
  requester's token. The same holds for the `apps.environments.put` kind today.
- **Who may approve:** unchanged. A person in the console, with no `Authorization` header (`requireHumanApprover`), who
  holds `access.approve` at `<app>/<env>` and `app.manage` at the app (the execution runs as them). The number of
  approvers, `requesterMayApprove` and step-up come from the starting settings: the tombstone's, or the strict defaults
  for a new `prod` (one approver, the requester's person may approve, no passkey for `registry`).
- **The request grants nothing until approved.** The row is inert. No provider call, no IAM write and no claim is made
  at ask time; `admit` only reads. A secret value is never part of this request.
- **The execution checks everything again:** the policy as it stands now (`stricterPolicy`), the before-state (still
  absent, same starting protection), and the full put use case with its own 409s (domain taken meanwhile, trigger ref
  taken). Any difference closes the request `stale` or `failed`, and nothing is half-written: IAM gates are written
  before the row, and `convergeIamGates` repairs them, as for a console create.
- **Not widened:** `apps.register` (a new app with a protected environment) stays a person's, and so do secrets,
  variables and data writes on an absent environment. Deleting a protected environment stays a person's.

## Expiry

- The request expires at `requestTtlHours` of the starting settings: the tombstone's, else the default (24 h,
  `REQUEST_TTL_HOURS.default`). `sweepApprovalRequests` expires it, as it does every other request.
- An expired or refused request has nothing to release: it sealed nothing and claimed nothing.

## Rollout of an existing installation

- Generated files: none. Environment variables: none. Schema: none (no migration; the row shape is the existing one).
- Provider state: an approved request creates services exactly as the console form does today.
- Behaviour change: an agent's put of an absent `prod` answers 409 with a link instead of 403. An older CLI already
  prints the link from the message.

## Questions for the user

1. **Scope: creation only, or secrets too?** Recommended: creation only. After approval, each secret goes through
   its own request on the now-existing environment, or a person sets them. The alternative is a request that carries
   the secret values sealed, as `kinds/secrets.ts` does, approved in the same click: more code and a larger page.
2. **`apps.register` for a brand-new app whose first environment is `prod`:** keep it person-only (recommended; an
   agent registers the app with `stage` first, then asks for `prod`), or make it a request too (it also creates the
   app row and its GitHub binding, a wider change)?
3. **Who sees the raw manifest:** deciders only (recommended, the current `full` rule), or every reader of the request?

## Evidence plan

- Unit and integration tests in `packages/control/src/__tests__`:
  - the gate on an absent `prod`: a put becomes a request, while a secret, a variable and a data write keep their 403;
  - creation, approval, execution and a row created;
  - stale when the environment appears or the tombstone changes;
  - expiry;
  - `registry: refuse` in a tombstone gives 403;
  - the page DTO holds the summary facts, and the raw input is visible to deciders only.
- The Zerops `describeArtifact` is tested on the manifest fixture.
- On the Zerops test installation: an agent's device grant (`operate:<app>`) runs `apps environments put --env=prod`
  and gets the link; a person approves it on the console. Screenshots of the request (CLI output) and of the approval
  page go to the evidence store.
- Estimate: about 4–6 h of agent time, including the review round and CI. The waits on the user are approving the
  design, then the device code and the approval click on the test installation.
