# An agent prepares, a person confirms once

**Summary.** An agent prepares a whole job (register an application with a protected environment, set its secrets, give
its first access, deploy it) as one approval request. A person reads one page and confirms once. The actions that still
need a form in the console become requests too, except the few that must stay a person's own act.

**Status.** Proposed. The open choices at the end are not decided; nothing that changes who may do what is built before
they are.

**Depends on.** Nothing. **Changes when it ships.** [ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md)
§8 and §9, [ADR-0050](../decisions/0050-approved-access.md) §4, and [ADR-0109](../decisions/0109-declared-procedures-are-mcp-tools-the-proxy-serves.md)
if the MCP audience becomes a request.

## Problem

An agent can already ask for most changes of a protected environment that exists
([ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md) §8). It cannot ask for the environment's
beginning. `register` refuses a caller that is not a person in the console as soon as it names a domain, a trigger ref
or a public origin of an environment that starts protected (`api/registry/registration.ts`, `approval/human.ts`). The
person then fills in the registration, sets secrets, approves the first access change and gives the first grants: several
pages for one intention, with values the agent knew all along.

## Inventory

Taken from the two tables that the tests hold against the shipped routers (`approval-gate-coverage.test.ts` in Control,
`admin-rpc-approval-categories.test.ts` in IAM), the never-requested list (`approval/requests/refused.ts`), every call of
the person checks in `approval/human.ts` and `iam.ts`, and the actions the command line's presets carry
(`control-contract/src/cli-access.ts`). "Machine right" means the code admits a key or a grant that holds the action
and applies the change at once, without a request.

### Already a request

Secrets and vault values, variables, `apps.update`, `apps.environments.put` (a new protected environment of an existing
application included), token key rotation, suspend and resume, data operations and the backup schedule, an agent's
grant, an agent's key, a deploy of a protected environment (a parked run), and a commit's access change ahead of its
deploy (an approval plan).

### Only a person today, proposed as a request

| Action                                                                           | Today                                                                                                                                | Proposed                                                   |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `register` with an environment that starts protected                             | a person, when it names a domain, trigger ref or public origin; **a key holding global `app.manage` otherwise registers it at once** | a request, always                                          |
| Registration, secrets, variables, grants and first deploy of one new application | separate pages                                                                                                                       | one request with steps                                     |
| `apps.environments.delete`, `apps.delete` with a protected environment           | a person; on the never-requested list                                                                                                | a request of its own, never a step, always with a passkey  |
| `apps.environments.setMcp`                                                       | a person with global `access.approve`; on the never-requested list                                                                   | a request of its own, approved by the same person as today |

### Administration without a request

No person rule stops these, or only for some callers. An agent holds them only through a broad machine right, which then
applies at once. Nobody can prepare them for a confirmation.

| Action                                                                                           | Today                                              | Proposed                                                  |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------- |
| A grant to another person, edit or removal of a grant, `appPeople.*`                             | console session, or `iam.admin`                    | a request; for a grant without an expiry the page says so |
| Invite, enable or promote a person, enrolment mails                                              | `iam.admin`; partly a user administrator's session | a request, later                                          |
| Named policies, return origins, external applications, terminal profiles, brand, password policy | `iam.admin`                                        | a request, later                                          |
| `namespaces.create`, `adopt`, `update`                                                           | global `namespace.manage`, in no preset            | a request, later                                          |
| Mail rules, release and requeue                                                                  | global `mail.manage`, in no preset                 | a request, later                                          |
| Operations: health checks, alert rules and channels                                              | `operations.manage`, in no preset                  | a request, later                                          |

### Stays a person's direct act

| Action                                                         | Why                                                                                                                                                      |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deciding any request, run or plan, and its passkey challenge   | this is the approval itself                                                                                                                              |
| `apps.environments.protect` and its passkey challenge          | an agent would prepare the loosening of its own gate; a person who confirms many requests would confirm this one too                                     |
| Approving an agent's device grant, builder pairing             | it is what gives the agent its identity; before it there is nobody to ask                                                                                |
| Passkeys, second factor, password, own sign-ins                | they prove that the person is the person                                                                                                                 |
| `passkeys.reset`, `secondFactor.reset`, the SCIM token         | they replace the proof of who a person is, or return a secret                                                                                            |
| Creating and installing a GitHub App, linking a GitHub account | the flow runs at GitHub under the person's login; the agent can prepare the link, not the consent                                                        |
| Reading data content and `data.dump`                           | an approval would hand the content to the agent                                                                                                          |
| Workload, membership and share-link keys                       | they return a secret in a form Control could read; an agent's own key already has a request that encrypts it                                             |
| `namespaces.remove`, `releaseClaims`, `principals.erase`       | they free names or records for good ([ADR-0034](../decisions/0034-the-control-plane-creates-the-projects-it-owns.md)); rare, and no agent job needs them |

Actions that only narrow access (revoke, disable, drop, reject) need no approval and keep their rule.

### Values a person types today

An application's secret value and a GitHub App client secret. The first is the agent's to send when it has the value: a
request already seals it and shows a length and a fingerprint. A value that only a person holds stays typed by that
person; no design removes that without the platform reading another secret store. The client secret belongs to the GitHub
flow above.

## Design

### One request with steps

A new kind, `bundle`, in the existing `approval_requests` table. Its input is an ordered list of steps, each the input of
a step kind, validated by that kind's own schema. It has one link, one digest, one deadline, one decision.

- **What may be a step is a closed list**: `apps.register` (first, at most one), `apps.secrets.put`,
  `apps.variables.put`, `iam.grants.create` and `deploy` (last, at most one). All of one environment. A kind added later
  is not a step until somebody adds it. Nothing destructive, no approval configuration and no key issuance is ever one.
- **Sealed values.** A secret's value is sealed when the request is stored, as today, and the digest covers its
  fingerprint. The page shows the name, the length and the fingerprint.
- **The digest covers every step and every before-state.** Changing anything means a new request. An approval posts the
  digest the page showed.
- **The strictest rule of all steps decides**: two approvers if any step takes two, no self-approval if any step forbids
  it, a passkey if any step asks for one. `refuse` on any step's category refuses the request when it is asked.
- **The approver must hold the right to every step**, or the page offers no Approve and says which right is missing.
- **It always waits.** A mode `off` lets a key's single write through today; it never lets a bundle through. There is no
  setting for this.

### Registration as a step

- It binds: the application and the environment do not exist, the starting protection
  (`getStartingProtection`), the provider's own summary of the target and artifact, and the repository with the GitHub
  binding Control resolved.
- `requestReachOf` answers null for an application that does not exist. It is extended for this kind only, and judges
  the environment by its starting protection, as `apps.environments.put` does for a new environment.
- `register` called directly by a caller that is not a person, for an environment that starts protected, becomes this
  request. That also closes the gap in the inventory: without a domain or a trigger ref a key registers `prod` today and
  nobody confirms it. This is stricter than now.

### First deploy as a step

- The step names a full commit SHA. When the request is made, Control reads the commit as an approval plan does
  (`planCommitReader`), classifies its access against an empty baseline and stores the candidate and baseline digests.
  The page shows that access in the components of the approval page, every closer-review line open.
- On approval, Control creates the run with the approval for exactly these two digests (`runs.approval_json`).
  Publication already compares them (`approves`, `approval/publish.ts`). If they differ, the run parks as today: the
  person is asked again, and nothing unseen is published.
- The commit must be reachable from the trigger ref or the default branch, checked when asked and again by the run.
- **Declared secrets must be in the request or already set.** A provider whose artifact declares them fails the deploy
  when one is missing (`assertDeclaredSecretsSet`), so the request is refused when asked and names them. Where the
  provider checks them only at deploy, the page cannot promise this and says so.

### First access as a step

IAM refuses a grant at an application or of a role it does not know, and learns both from the schema, which Control
writes only when a run's version is live (`applyApprovedSchema`). For an environment this request creates, the approved
snapshot's schema is written to IAM before the grants, then each grant is made with the approver's own console token.
Nothing stores the approver's authority for later.

The roles and grants then exist before the application runs. If the deploy fails, they remain and reach nothing until a
deploy succeeds. The page says this. **To verify in the pull request:** that IAM keeps such grants when the next commit
declares the same roles, and what it does with a grant of a role the next commit drops. If this fails, the grants leave
the bundle and become a second request the agent makes after the deploy.

### Execution and its outcome

Steps run in order, in the decision's call, as the approver, each with its kind's own checks and the before-state read
again. The first failure stops the rest. Nothing is rolled back: the result lists each step as done, failed or not
started, and the agent asks for the rest in a new request. The deploy step ends when the run is queued; the run has its
own page, and `--wait` follows it.

A Control that stops in the middle leaves the request `unknown`. What was done is read from the recorded steps, and a
step is recorded before the next one starts. No step is ever run a second time.

### Who may ask

The right to ask stays separate from the right to do. Asking for a bundle takes `access.request` at the application's
id, which a grant can name before the application exists (`request:<app>`). The agent then needs neither the global
`create` preset, which can delete every application its person may, nor `deploy` and `operate`.

Asking makes Control read a repository. So the requester gets back only the request's id, link and state, and refusals
that name what it sent itself: never the contract, the access lines or the reason a repository could not be read beyond
"not readable". Nothing bounds how many requests one requester keeps open today; the first
pull request adds a bound, since the right to ask gets wider.

### The page

First one sentence in the platform's words: what will exist afterwards. Then who asked and through what, the steps in
order with their real effect, the access of the first version, and warnings. The agent's own text is marked as the
agent's. Nothing that widens access is folded. The raw target and manifest are behind a link, as for a new environment
today. The button says what it does: "Approve: register, set 2 secrets, give 1 grant, deploy".

### Audit

One record per step under the approver, as today, each with the request's id, the requester and the credential it used.
The request's own rows keep the digest, the decision and each step's outcome.

## What does not change

- A person in the console decides. No key, grant or agent decides its own request or another's.
- An approval covers the stored content and nothing else, and ends at its deadline (24 hours by default).
- No setting turns this approval off.
- The proxy stays the only enforcement point.

## Rollout

The bundle needs no column: `kind`, `input_json`, `before_json` and `result_json` hold it. `category` holds the one of
the strictest step, for lists only; the rules are computed from the steps. A rolled-back Control does not know the kind,
shows it as unknown and cannot execute it.

A key that registers a protected environment today without a domain gets the request answer (409 `approval_requested`,
exit 75) after the upgrade. Installations whose automation does this must wait for the approval; the release notes say so.

## Tests

Refusals first, on both databases, through the real router:

- a key, a device grant and the requester's own grant cannot approve; nor can a person who lacks one step's right;
- a changed digest, an expired request, an application or domain that appeared meanwhile and a changed starting
  protection each execute nothing;
- a commit whose access differs at publication parks; an unreachable commit is refused;
- a step outside the closed list, two environments, or a step under `refuse` is refused when asked;
- `off` on every category still waits;
- a failure in the middle runs nothing after it, and a second approval runs nothing again;
- the requester's answer holds nothing read from the repository.

Then the whole case on a test installation: one link, one confirmation, a running application.

## Pull requests

1. Registration as a request of its own, with the direct `register` becoming it.
2. The bundle: registration, variables, secrets and the first deploy, with its page.
3. First access as a step.
4. Deleting a protected environment or its application, and the MCP audience.
5. Administration, one plane per pull request.

Each gets an independent security review.

## Open choices

1. **Secrets inside the bundle.** Recommended: yes. Without them the first deploy of an application that declares
   secrets fails, and one confirmation is not enough.
2. **Passkey.** Recommended: follow the strictest step's setting for a bundle, and always require one for a deletion.
3. **How far to go.** Recommended: pull requests 1 to 4 now; administration only after the register case has run for real.
4. **Who may ask.** Recommended: the existing `request:<app>` preset, which changes nothing by itself. Grants of that
   preset a person approved earlier then also cover asking for a bundle.
5. **The approval configuration.** Recommended: stays a person's direct act.

## Alternatives considered

- **One press over several separate requests**, as the page for waiting secrets and variables does. Kept for what it
  serves. It does not fit here: each later step needs the earlier one's result, so it could not be asked before it.
- **Let an agent register directly and approve only the deploy.** Rejected: a domain, a trigger ref and a public origin
  decide where sessions go and what runs later, without a deploy.
- **Apply grants after the deploy with the platform's provisioning key.** Rejected: nobody's own authority would stand
  behind the grant when it is written.
