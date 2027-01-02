---
id: 0083
title: An environment chooses which kinds of change wait for approval
status: accepted
date: 2026-11-24
---

# 0083 — An environment chooses which kinds of change wait for approval

## Context

[ADR-0050](0050-approved-access.md) gives each environment one switch, `protected`. On a protected environment a
deploy waits for a person when one of its lines needs closer review: a step off the paved road, something anyone sets
off without signing in, a mutation served on `GET`, people becoming visible, a file collection adopted or released, a
terminal naming who signs in, or a migration statement not known to keep every stored value. Every other change
publishes at once.

Two kinds of permission change never waited:

- **In the contract.** A role that gains an action, a role opened to external principals and a new role are plain
  widenings: they publish on `prod` at once and are reviewed after the fact.
- **In the console.** A grant, an edit of a grant and a revocation through IAM's administration API
  (`grants.*`, and an application administrator's `appPeople.grant` / `appPeople.revoke`) apply in their own
  transaction and are only audited.

Some teams want a person to approve those too, on some environments and not on others. A second switch per kind would
multiply the console's settings; a fixed stricter list would bring back the prompt fatigue ADR-0050 avoids. The
choice belongs to whoever may protect the environment, per environment.

A coding agent also acts through its own credential, and the person who drives it mostly reads a phone. It can deploy,
write secrets and variables, run data operations and change registry rows. Some of those were refused outright to a
non-person on a protected environment (a manual deploy, the trigger ref, the domain), and the rest applied at once for
any key that held the action, with nothing able to make them wait. An agent also had no way to ask for what only a
person may do (a deploy of a protected environment, a grant, a key) and hand the person one link to answer it.

Teams differ here as well. Some want a person to approve what an agent does; others give their agents full access, as
they already do with their cloud accounts. The answer to any approval requirement is a setting, not a fork of the code.

## Decision

**We will judge every change that reaches a protected environment with one gate, over a mode per category that the
environment chooses.** A change is a deploy run's lines, or one action of a non-person. Each category has a mode, `off`,
`plan`, `person` or `refuse`, which says what evidence lets a change of that category through. A deploy's evidence is a
person's decision on the parked run, or a plan entry approved ahead of the deploy; any other action's evidence is a
person's decision on an **approval request** that Control stores, inert and exact, and that the agent hands the person
as one link. Two presets are first-class: **strict**, the default, where a person approves what an agent asks for, and
**permissive**, where an agent configures and deploys with no approval.

### 1. The categories

A deploy category is a fact the diff already records on a line (ADR-0050 §3), never a new judgement:

| Category        | A line belongs to it when                                                                                                                                                                            | Default  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `off-road`      | it needs closer review for reason `off-road` (SQL, unscoped tables, connect, link issuing, a contract outside the staged kit, access views, database code, an MCP tool and what a model reads of it) | `plan`   |
| `anyone-calls`  | reason `anyone-calls` (a public procedure, the actions it newly holds, a kick from it)                                                                                                               | `plan`   |
| `get-mutation`  | reason `get-mutation`                                                                                                                                                                                | `plan`   |
| `people`        | reason `people`                                                                                                                                                                                      | `plan`   |
| `adoption`      | reason `adoption`                                                                                                                                                                                    | `plan`   |
| `terminal`      | reason `terminal`                                                                                                                                                                                    | `plan`   |
| `deletes-data`  | reason `deletes-data` (a migration statement not known to keep every stored value)                                                                                                                   | `person` |
| `role-actions`  | it widens with rule `role.grants` or `role.via`: a role gains an action, directly or through a relation                                                                                              | `off`    |
| `role-external` | it widens with rule `role.external`: a role opened to external principals                                                                                                                            | `person` |
| `role-added`    | rule `role.added`: a new role                                                                                                                                                                        | `off`    |
| `public`        | it widens with rule `endpoint.public`, or is rule `endpoint.added` with audience `anyone`: an endpoint (an SPA among them) anyone opens without signing in                                           | `person` |
| `csp`           | it widens with rule `csp.source` or `csp.feature`: a CSP directive admits another origin, or the pages gain the camera or WebAssembly (ADR-0022)                                                     | `person` |

On a protected environment `role-external`, `public` and `csp` wait for a person by default: each lets someone outside
the organization reach the application, or its pages reach another origin, which no reviewer of the code alone judges.
The first deploy of an application with an endpoint anyone opens (a health check among them) to a protected environment
therefore waits too. An unprotected environment runs no gate: a change of any category publishes there at once.

A closer-review line stored before lines carried a reason belongs to every closer-review category, so it takes the
strictest of their modes. The mapping is one pure function in `@fabrika/control-contract` (`changeCategories`).

The other categories are actions with no deploy line. Each judges an action of a **non-person** (§6); a person acting
in the console is their own evidence, as before:

| Category         | Covers                                                                                                                                                                                                   | Default  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `deploy-request` | a manual run of the environment started by a non-person (ADR-0050 §4)                                                                                                                                    | `person` |
| `secrets`        | `apps.secrets.put/delete`, `vault.set/rotate/delete`, `rotateTokenKey`, the all-environments layer included                                                                                              | `person` |
| `variables`      | `apps.variables.put/delete`, the all-environments layer included                                                                                                                                         | `person` |
| `data`           | `data.start` (maintenance modes, side restore), `data.recover`, suspend and resume, the backup schedule                                                                                                  | `person` |
| `registry`       | `apps.update` and `apps.environments.put`, every field of each: trigger ref, domain, public origin, cross-origin list, provider target, artifact and namespace, the app's source, build fields and owner | `person` |
| `agent-grants`   | a grant an agent asks for at the application environment: one role its approved contract declares, for the agent or another principal, for at most 30 days (§4)                                          | `person` |
| `credentials`    | a key an agent asks for, issued to someone other than the agent: exact Control actions at one application, for at most 30 days, encrypted to the agent's public key (§8)                                 | `person` |
| `grants`         | a person's own console grant, grant edit or revocation in IAM (§4)                                                                                                                                       | `off`    |
| `agent-write`    | a `write` grant a person approves on IAM's device page for an agent to act as them at the environment (ADR-0090 §5); modes `off` and `refuse` only                                                       | `off`    |

A resume of a protected environment is a person's under every `data` mode, as deleting one is: it puts back online
what a person may have taken offline in an incident. It takes `app.manage`, not the `access.approve` a delete takes,
since it changes no protection. Under `off` a non-person's resume is refused (403); under `person` the request waits,
and the person who approves it resumes the environment. While a protected environment is suspended, the same holds for
`data.start` and `data.recover`, which could open its object again: a non-person may only keep it `closed`. A suspend
stays open to a key under `off`.

`agent-write` is no action of Control's and has no pending item: the device page is already a person's decision on
exactly that grant, so `plan` and `person` do not apply, and it takes no approvers. IAM judges it from Control's mirror
(§4), when the person approves and at every exchange: `refuse` serves `read` grants only, and `off` serves `write`,
confirmed with a passkey bound to the device attempt while its `stepUp` is `webauthn` (the default). A `write` grant
whose approval no passkey confirmed is refused there as under `refuse`, so a protected environment fails closed.

A write to the all-environments layer (`env: null`) is a write to every protected environment of the application, and
the strictest of their modes applies; the request names them all. It is also a write to every environment that does
not exist yet but starts protected (`prod`, or one deleted while protected), which would inherit the layer: while one
is absent, a non-person's write that its starting protection holds back is refused (403), as a write naming it is,
even where an existing environment would have taken it as a request. An explicit request of the layer
(`approvals.requests.create`) is judged by those environments too, as they start. An `apps.update` reaches every environment of the
application the same way.

Each action category holds on every direct write of the procedures it covers. The write meets the gate before it runs:
under `off` it applies with the requester's authority; under `refuse` it is a 403 naming the category; under `person` it
does not apply, and Control stores it as an approval request with the procedure as its kind and its input as asked,
exactly as `approvals.requests.create` would (§8). The answer is an RPC error, 409, of type `approval_requested`: its
message names the link, and its data is `{ id, url, state }` with a secret's fingerprint. A write that did not apply
never answers 200, so a client older than requests shows the message with the link and never mistakes it for an applied
write; the command-line client prints the request and exits 75, or follows it with `--wait`. A write that changes
nothing (every field it names already holds that value, as the request page would show "Changes: none") applies as
under `off`; a secret is never judged so, since that would take reading a plaintext. A person in the console applies
directly. On an environment that does not exist yet but starts protected (`prod`, or one deleted while protected), its
creation (`apps.environments.put`) waits as a request too: the row has no foreign key to the environment, and the
protection the environment starts with (the tombstone's, or `prod`'s defaults) judges it until it exists. The request
binds that the environment is still absent, that starting protection and what the provider says the registration
creates; its page shows that summary, and the manifest itself to a person who may decide and carry it out. Every other
non-person's write there is refused (403): it would wait for an environment nobody approved. A registration
(`register`) of an application whose environment starts protected always waits, whatever it names and whatever mode was
kept: an application nobody has seen has nothing a person could have approved before. `apps.environments.put` and `apps.update` bind
the mode they were judged under to the environment's `generation`, so a stricter mode saved between the check and the
write refuses the write. A table test lists every mutation of Control's router with its category or the reason it is
exempt (§9).

### 2. The choice and its settings are stored with the environment

`app_envs.approval_policy` holds a mode per category as its difference from the defaults, so a category a later
release adds applies to every environment that did not set it. Null is the defaults. It succeeds
`app_envs.approval_categories`, the earlier list of added and removed categories, which is still written beside it so
a Control rolled back reads it as before: an added category converts to `person`, or `plan` for a closer-review one
other than `deletes-data`; a removed one to `off`; null stays null.

The settings are one nullable column beside it, `approval_settings`, holding their difference from the defaults as
`approval_policy` does, so a setting a later step adds needs no migration; null and an absent key read as the default.
`approvers` takes every category but `grants`, whose two-person rule IAM keeps (§4). Each setting lands with the step
that first uses it:

| Setting                | Default                                                          | Alternative                                                                                                                             |
| ---------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `deployRequestCommits` | `merged`                                                         | `any`: an unmerged commit may be requested, still never a workspace ref                                                                 |
| `requestTtlHours`      | 24, for requests and parked runs                                 | 1–168                                                                                                                                   |
| `requesterMayApprove`  | `true`, per category, grants and keys included                   | `false`: someone other than the requester's person decides                                                                              |
| `approvers`            | 1, per category                                                  | 2: two different people decide, each on the same digest                                                                                 |
| `stepUp`               | `webauthn` for `credentials` and `agent-write`, `none` elsewhere | `webauthn` (a passkey assertion bound to the decision, or for `agent-write` to the device attempt) or `none`, any category but `grants` |
| `credentialCeiling`    | `requester`: actions the requester holds                         | `approver`: actions the approver holds in Control, the page warning which exceed the requester's                                        |
| `planEvidence`         | `console`                                                        | `console+github`: an approving GitHub review of a linked person approves a plan too                                                     |
| `planBinding`          | `transition`                                                     | `after-state`                                                                                                                           |
| `planTtlDays`          | 30                                                               | 1–365                                                                                                                                   |

The policy and the settings are kept in `app_env_protection` with the `protected` flag, so a recreated environment
starts from the choice its deleted predecessor left (ADR-0050 §4). They apply only while the environment is protected;
an unprotected environment's requests are decided under the defaults.
They change through `apps.environments.protect`, under the rules of the flag: `access.approve` at the coordinates, a
person in the console, the environment's deployment lease, a refusal while a run is `running`, and one audit row
(`access.protect`, with the policy and the settings before and after). A change that weakens what deciding takes in a
category with `stepUp: webauthn` also takes a passkey assertion bound to the change (ADR-0050 §5), and the audit row
names the passkey; turning `credentialCeiling` to `approver` weakens `credentials`. A protected environment may not
hold `deploy-request` `off` beside a `credentials` that takes a person or refuses (400, `policyConflict`): every
deploy issues its workloads' keys (§8), so an agent's deploy would hand out keys no person saw. A row stored before the
rule keeps working and is refused only when it is saved protected again; turning protection off stays open. The change advances
`protection_revision` and `generation`, so a run classified under the old choice classifies again. There is no installation level of defaults or floors yet.

### 3. The modes and the gate

- `off`: nothing is needed. The change applies at once and is recorded. A non-person's action then runs with the
  **requester's** own authority, so `off` never lets an agent do what its credential cannot.
- `plan`: a covering plan entry, or a person's decision on the pending item. A change the plan does not cover waits for
  the person, who sees only the uncovered lines.
- `person`: only a person's decision on this pending item. A plan never counts.
- `refuse`: a non-person may not do it at all, not even by asking (403). The behaviour before requests existed.

The modes are ordered `off < plan < person < refuse`, and a change waits until the evidence satisfies the strictest
mode among its categories. **One function decides**, `gate(changes, policy, plan)` in `@fabrika/control-contract`,
answering `pass`, `wait` with the uncovered lines and the strictest mode, or `refuse`. Control's deploy gate, the
request path and the console all call it; it replaces `waitsForApproval`. An unprotected environment has every category
`off`.

Not every mode fits every category. `plan` applies only to the deploy categories, the ones a pull request carries;
`refuse` only to a non-person's action; `grants` takes `off` or `person`. Saving any other pair is refused with a 400,
so the gate never meets a mode it cannot decide.

A plan entry binds the content of one subject of the snapshot before and after, never a pull request: a later push that
changes the subject no longer matches it. Entries compose as a chain: a line is covered when approved transitions lead
from the baseline's fragment to the candidate's (`planBinding: transition`), or, under `after-state`, when the
candidate's fragment is approved whatever it replaced. An entry is consumed in the compare-and-swap of the publication
it covered, so an approved widening that was shipped and narrowed again cannot come back unseen. A plan is asked for one
commit (`approvals.plans.create`) and decided in the console under a parked run's rules; its entries cover a deploy
until `planTtlDays` after the approval. A subject whose fragment the commit leaves unchanged gets no entry, and a commit
with no entry to make waits for a person at its deploy, as `person` does.

Under `planEvidence: console+github` a GitHub review approves a plan too: exactly the plan Control's access check
showed on the reviewed commit, never what git history says the reviewer saw. A deploy of a protected environment that
carries lines no active entry covers asks GitHub, with the bound connection's App, which merged pull requests its range
holds: the commits of its first-parent chain from the published run's commit, each the merge commit of a pull request
of the same repository. GitHub associates a commit with its pull request some time after the merge, so a commit it
names none for is asked by the number its subject gives (`Merge pull request #N`, a squash's `(#N)`), and counts only
when that pull request's merge commit is the commit. A pull request's review counts when it is its reviewer's latest
that sets a state, approves, is not by a bot or by the pull request's author, and its reviewer's GitHub account is
linked to a person who holds `access.approve` at the coordinates when the deploy runs (IAM's
`githubAccounts.reviewers`). An agent that holds its person's own GitHub token can still submit a review GitHub
attributes to that person, and no GitHub signal tells the two apart: a team that turns GitHub reviews on accepts that. It approves the plan of the access check that the reviewed commit's check run showed for the
environment when the review was submitted, and only when that check compared with the snapshot the environment publishes
now. `pull_request_access_checks` records when GitHub accepted each check's post and when another post on the head
replaced it (a new baseline, a re-run, an unreadable head), marked before that post goes out. One job at a time posts
a check run name on a head, under a lease keyed by the repository, and a post that outran its lease records nothing as
shown, so the record follows what the check run shows. A review within a minute of a post
counts for neither side of it, since the record is Control's clock and the review GitHub's. A check that compares with
the current publication but had been replaced, as after a return to an earlier publication, was not what the reviewer
saw, and the check job posts it again. After a later publication the check the reviewer saw compares with another
snapshot, so the review stops counting. The check's lines are the deploy's classification of every kind (endpoints, roles, tables, migrations, database
code, SQL statements), and they must have fit the check run on GitHub whole. Control reads the reviewed commit again,
and imports the review only when the commit gives the check's snapshot digest and Control classifies it into the
check's lines, so a Control upgrade in between that words a line otherwise counts the review for nothing. The plan,
from the published snapshot to the reviewed commit's, is stored as an approved plan whose requester is the pull
request's author (`github`) and whose decider is the reviewer, with the review and the check as its evidence
(`approval_plan_github_reviews`). A review id is unique there per environment, so an environment imports a review
once, whatever its entries became. The merged change may differ from the reviewed commit: the entries cover only the
lines the plan held, and every other line waits. A review approves only a plan one person may decide without a
passkey: it carries none and counts as one approver. Where `requesterMayApprove` is off, the author's linked person may
not approve it, and an author linked to no person leaves nobody who may. A GitHub failure, a range that is not a plain
advance or holds more commits than Control reads, more reviews than Control reads, no posted check and a commit a
deploy would refuse count no review, and the lines wait. So does a check posted while another application of the same repository
had an environment of the same name, whose check run carries the same name (GitHub shows one run per name), and every
review while such an application exists. The check run
renders each line as one Markdown line without HTML, so a name an application chose cannot hide the lines after it.
Turning it on weakens what deciding takes, like `planBinding: after-state`.

A server module's SQL statement is a subject of its own (`sql-statement:<file>@<digest>`), matched by file and text,
never by line, as the diff matches it. Its fragment is how many times the file holds that text, the raw SQL every
site declares (`declared[site].sql`), and the contract's tables and dimensions. Nothing ties a statement to a site or a
table: the declared reach decides whether `ctx.sql` runs it, from which callers and whether it may write, and the
table policies and the dimensions' containment decide what a `ctx.sql.scope` in it renders. So a plan of a statement
holds while other statements, the statement's line, roles, endpoints or migrations change. It stops covering the
statement when its text, any site's `sql`, a table or a dimension changes. A statement line carries its file, digest
and direction (`AccessChangeDto.statement`), and a changed one also carries the digest of the statement it replaces,
since the diff shows that removal only through it. Such a line binds both statements: it is covered only when the plan
approved the new statement's count and the replaced one's, so a copy the plan kept cannot ride out with it. Its identity leaves out its words, which name its line. A plan
stored before statements were subjects bound them to the whole snapshot under the application's entry: such a line
has no subject now, no entry covers it, and the plan page marks it superseded, to be planned again.

### 4. A console grant waits as a grant request

IAM keeps three gates per IAM application id `<app>@<env>` (`app_grant_approvals`): whether the environment's grants
wait, because IAM is where a grant is written; its `credentials` mode (`off` when unprotected), because IAM is where a
key is issued (§8); and its `agentWrite` gate, because IAM is where an agent's grant is approved and exchanged
(ADR-0090 §5): `open` when unprotected or under `off` without a passkey, `passkey` under `off` with `stepUp: webauthn`,
`refuse` under `refuse`. Control is the only writer, and IAM enforces that: `grantApproval.set` answers only the
provisioning key, never an installation administrator, who could otherwise switch a gate off, grant or issue, and
switch it back. Every protection change of an environment writes all three gates in one call under the environment's
deployment lease, carrying the environment's protection revision, and IAM ignores a revision older than the one it
holds, so a caller that lost the lease cannot undo its successor's gates. Control writes the stricter side first, gate
by gate: a change that tightens either gate writes IAM the stricter of before and after (at the revision its own write
will reach) before its own row, and the looser side after its row, at the row's revision. A failed first write
changes nothing (502); a failed second write leaves IAM the stricter (502). Nothing reverts IAM after a failed Control
write: a failure in between leaves IAM stricter while the console may say it is not, the console reports it, and the
next protection change converges both. A new environment's gates reach IAM before its row, as it starts and at its
starting revision (registration, and an `apps.environments.put` that creates one): a key that acts in every environment
of an application counts only the environments IAM knows, so a `prod` IAM did not know would not count. One that starts
protected is not created when IAM does not take them (503). Control's maintenance pass writes the gates of every
environment IAM has not taken at its current protection revision (`iam_gate_mirrors` records what IAM took), so a new
environment whose write failed, a failed second write and an installation upgraded to the `credentials` or `agentWrite`
mirror converge with no operator step (the `agentWrite` upgrade forgets every recorded acknowledgement once, Control
migration 0047); until then IAM reads an environment it knows and holds no mode for as `person`, and no `agentWrite`
gate as `refuse`. A write without a gate, an older Control's, clears it, so IAM never keeps a looser gate Control no
longer states; an IAM older than a gate refuses the field, and Control writes the others without it. A platform audience is refused: no grant at the console or IAM
waits. `grants` waits when its mode is `person`.

While an application's grants wait, `grants.create`, `grants.update`, `grants.delete`, `appPeople.grant` and
`appPeople.revoke` at that application run every check they run today, then write a **grant request**
(`grant_requests`) instead of the change, with its record `iam.grant.request`, and answer `pending` with the request.
A cross-app grant reaches no application and never waits. Grants that are an application's own behaviour (membership
assignments and invitations, a scope's creator role, share links, device and workload keys) do not wait: they are not
console grants.

- **A pending request has no effect.** Nothing that resolves permissions reads `grant_requests`. The grant is written
  only when a person approves it.
- **Who approves.** An IAM administrator of the application (`iam.admin`, or `iam.users.manage` there), as a person in a
  signed-in session (never a `px_` key), who is not the requester. Approving is making the change: IAM runs the
  original use case's checks again with the approver as the administrator, and refuses (409) what the approver could
  not do now, the role and the application included. The requester may withdraw (reject) their own request, also an
  application's administrator who asked through `appPeople.grant` and administers nothing in IAM.
- **Atomic.** The approval claims the request (`pending` → `approved`, under a fresh decision id) and writes the grant
  change guarded on that claim in one transaction, so two approvers make one change. A change that writes nothing
  despite the checks (a concurrent change took its place) closes the request `failed` in the same transaction. A
  request that renews an expired role renews it in place, as the direct path does.
- **Audit.** The request writes `iam.grant.request`; the approval writes the change's own record
  (`iam.grant.create` / `update` / `revoke`) with the request id and the requester, under the approver; a rejection
  writes `iam.grant.request.reject`. Each in its change's own transaction.
- **Expiry.** A request expires 7 days after it was made (`GRANT_REQUEST_TTL_SECONDS`); an expired request cannot be
  approved and leaves the list of open requests. A grant request made through `appPeople.grant` keeps the expiry its
  requester's authority allowed (S8).

This gate stays as it is beside the agent's requests. **An agent's grant** (`agent-grants`, the request kind
`iam.grants.create`) is one role at one application environment, for the agent's own principal or another one: an
agent's own credential comes from the device flow and holds nothing at an application, so asking for itself is the
common case, and the person sees for whom. The role must be one the environment's approved contract declares (not
IAM's built-in `admin`, not a custom policy), granted application-wide or in a value of its dimension as the contract
says, and the grant ends at most 30 days after it is asked for. The requester holds `access.request` at the
application, which a key may hold and, of the command-line presets, only `request`, which holds nothing else ([ADR-0049](0049-author-applications-through-mcp-in-control.md)); the request binds the principal (its label and its grants at the application) and the role as the
approved contract declares it, so a change of either before the execution closes it `stale`. Control reads that with
its provisioning key, so only the deciders see it, never the requester; and a principal IAM does not know is not refused
when the request is created, so asking tells the agent nothing about which principals exist. The application's IAM
administrators decide it (§8). An approval makes the grant as the approver's own console grant (`grants.create`), through the IAM
gateway's transport with the approver's console token, so IAM runs every check it runs for the console, and its
audit row names the Control request and its requester. Where the application's `grants` waits, IAM turns that call
into its grant request for a second administrator, on top of the request's approval: the request is then `executed`,
linking IAM's grant request, and is never executed again; IAM's request records the Control request, and its
approval's record names IAM's request. An execution whose outcome Control did not see is followed through IAM's
grants and open grant requests, read with the provisioning key. Under `off`, including an unprotected environment,
there is nothing to approve: an agent's credential grants nothing in IAM, so the request is refused (409) rather
than executed with the requester's authority (§3).

### 5. The console

The application's Approvals tab, under "Approval rules", reads each protected environment as what waits for approval in
each group of categories, then its nearest preset and the rules and settings that differ from it, every rule one
disclosure away. A holder of `access.approve` edits
an environment's rules on their own page, a matrix of modes per category that starts from the strict or permissive preset,
with one save. Loosening a category asks for a confirmation, as turning approvals off does. Everyone else reads them. The Approvals page lists the
parked deploys, the open requests and the open grant requests the viewer may decide, and every item opens on its own
link, mobile-first: who asked (the person and the client), exactly what, against what it replaces, with text the agent
wrote escaped and marked as the agent's. The link is a read-only GET; only the page's POST decides. A grant form that
gets `pending` says the change waits for another administrator.

**The waiting secrets and variables of one environment are approved together**, on
`<console>/approvals/environments/<app>/<env>` (`*` for the all-environments layer). It is several decisions, not one:
each ticked request is posted on its own with the digest it showed, and ends on its own. Only the kinds that write a
value can be ticked, named one by one and never taken from the category, since a token key rotation is `secrets` too. A
person ticks only what they see whole, and of several requests for one secret or variable only the newest, which the
request's `target` tells (§8). Each stands open, nothing starts ticked and nothing ticks them all: one press on many
things must not become one press on things nobody read. A deploy keeps its own page. The link to it appears once every
ticked request is `executed`, with a warning that names what still waits, because a deploy that publishes puts waiting
secrets and variables out of date.

### 6. Who is a non-person

The gate counts as a person only a user principal without OAuth or link claims (`isPerson`) acting in a console
session, a request without an `Authorization` header: the rule of approving (ADR-0050 §5). Every bearer is a
non-person, a person's own `px_` key included, so an agent handed that key cannot pass the gate as its owner. A service
principal, the builder key (ADR-0042), the command-line client's device-grant token and an MCP token are non-persons.

### 7. The presets

A preset is a set of modes and settings that the console's modes page writes in one step, per environment. Neither is
a special case in the code, and every value stays editable afterwards.

- **Strict**, the default for a new installation and for an environment that becomes protected: the defaults of §1
  and §2. A team tightens it per category with `requesterMayApprove: false`, `approvers: 2` and `stepUp`.
- **Permissive**: every category `off` but `service`, whose only mode is `person`
  ([ADR-0097](0097-an-application-calls-a-private-service-container-the-platform-owns.md)), `stepUp` `none` and
  `deployRequestCommits` `any`. The environment stays
  protected, so its access lines are still classified and recorded, and going back to strict is one step. An agent
  configures, deploys, writes secrets and runs data operations with no approval, with its own credential's authority
  and nothing more.

### 8. An approval request is the pending registry write

A deploy's pending item is its parked run (ADR-0050 §4–5). **Any other action of a non-person that waits is an
`approval_requests` row in Control**, IAM-owned actions included, because an agent reaches only Control's `/api/rpc`
and must have no path to IAM's administration. The service that executes the change keeps the request; for an IAM
action that is Control, which on approval calls IAM through its IAM gateway with the approver's console token, so IAM
checks the approver as it does today.

- **Inert and exact.** The row holds the kind and the canonical input with its SHA-256; the coordinates; the
  requester (principal, OAuth client id and grant id from the verified token); the **before-state** the action depends
  on (an environment's `generation` and the stored value or its digest, an `apps.update` patch's expected before-value
  per field, the provider target and artifact an `apps.environments.put` replaces, a restore's serving object and
  object list); the state, the decision, the result and an absolute deadline. Rows are never edited: a different
  action is a new request. A secret value is sealed in the vault under the request's own purpose, and the page shows
  its name, length and fingerprint (the first 8 hex characters of its SHA-256), which the agent prints beside the link.
  A kind that writes or deletes a secret or a variable also answers it as `target` (`{ type, name }`), so two requests
  for the same one are told apart without reading the description, which is text for people.
- **The requester's right to ask** is checked when the request is created, from the requester's own token: the action
  itself, or `access.request` at the application for a grant, a key or a registration (a key holding it, or the device
  grant's `request` preset), which the agent cannot execute itself. A grant names the application's id, so it may ask for
  one that does not exist yet. One requester holds at most 100 undecided requests.
- **A registration** (`register`) creates the application with its first environment. It binds that the application is
  absent, the protection the environment starts with, what the provider says the registration creates, and where the
  source is read from: the repository, its GitHub connection and its default branch. Approving it takes `access.approve`
  there and global `app.manage`, the right the change is carried out with. What Control read of the repository is shown
  to that person only; a requester without `app.manage` is told that the repository cannot be read, or that
  the domain, target or namespace cannot be used, never why, and the same of a registration that failed.
- **A new application with what it needs to run** (`setup`) is one request: the registration, the variables and secrets
  of its environment, the first roles people gain in it, and the first deploy of one commit, done in that order under one
  approval. It always waits. The
  strictest of its categories decides, those of every access line the commit publishes included, and a category under
  `refuse` refuses it when asked. The approver needs the right to every step. Control reads the commit when it is asked
  for, over an empty publication, and the page shows that access and who gains which role by it. A
  role is given as the approver's own console grant, so only a person who administers the application in IAM approves a
  request that gives one: the step writes the commit's schema to IAM first, since IAM knows no role before it. It is
  refused when asked where grants wait for a second administrator (`grants: person`). The commit must be
  in the environment's trigger ref or the default branch, protected or not. The run it starts carries the approval of
  exactly those two digests, the registration and the protection (`deployedWith`), and who asked: on a protected
  environment other access parks for a person whatever its modes, another registration or protection fails the run, and the
  requester's person stays barred from approving
  it where the settings say so. An unprotected environment deploys without an approval, and the page says it. A
  commit that cannot be the first deploy is refused in one sentence that never says why, since the requester may not be
  one who may read the repository; Control's log says it. A step that fails stops the rest and takes nothing back; the
  result names each step as done, failed or not started, and the agent asks for the rest one by one.
  A grant that an earlier application of the same name left takes effect again once the commit brings its role back: the
  page names those people, and another one before the approval closes the request `stale`. Whoever approves such a
  request administers the application in IAM, whether it gives a role itself or not.
- **The people of an environment** (`people`) are one request: who is invited, whose account changes, who gains,
  changes or loses a role there, and who is mailed a link to sign in, done in that order, each as the approver's own change in IAM. It always waits, on an
  unprotected environment too; `agent-grants` judges who decides it, and under `refuse` it is refused when asked. People are
  named by their address, and whether IAM knows one is never told to the requester. Its deciders are the application's IAM administrators. An
  approver who does not administer the installation gives only what they hold: every action of the role, in the place it is
  given, or the same role there. An end of the approver's own role is not compared, since they can give a role without an
  end in the console too. Taking a role away or ending it sooner needs nothing more. An account reaches every application, so
  only an installation administrator approves its change: enabled, disabled, or a person from outside made one of the
  organization. The page names what an enabled person gets back everywhere. A role is changed only whole: a grant of several
  places is changed in the console. An application whose grants wait for a second administrator (`grants: person`) refuses
  the request, since IAM would hold each change for someone else. A link, to set a first password or to sign in with, goes to
  the person alone: without a mailer IAM makes none for a request, and no answer, result or record holds it. What became
  of a mail cannot be read back, so one IAM did not confirm is a failure that says so, and nothing sends it again. An application's own people administrators
  (`members.manage`, ADR-0012) do not decide it: they act inside the application.
- **A named policy** (`policy`) is one request: one of IAM's own policies at an application environment as it will be, its
  name, description and every exact action of the approved contract. Changing one changes what every holder may do, so only
  an installation administrator decides it, as in IAM, and it always waits. The page names what it gains and loses, who holds
  it and what each may newly give others with all else they hold there, and any of it changed before the approval closes the request `stale`. A grant names
  its role by key alone, so one left from a policy or role that is gone counts at once for a new one: the page names those holders. The
  requester is not told whether a policy of the key was there; how an approved request ended may show it.
- **A deletion** (`apps.environments.delete`, `apps.delete`, `policy.delete`) is a request of its own, never a step of
  another, and deciding it always takes a passkey, whatever `stepUp` says and on an unprotected environment too
  (`alwaysPasskey`, which any kind may set). No direct write turns into one. An environment or an application goes as in the
  console, as the approver with `app.manage`, and only as the page showed it. The page says what nothing can restore or
  erase afterwards: backups, and the originals a move into a data jurisdiction left outside (ADR-0113 §5). A policy's is
  decided by an installation administrator, and the page names who loses it.
- **Who an environment serves its MCP tools to** (`apps.environments.setMcp`, ADR-0109 §1) is asked for with
  `access.request` and approved by who would set it: a person with a global `access.approve`. The page names each tool the
  environment's contract declares, or a dev environment's workspaces each declare, and says whose model reads the answers.
  Another tool deployed meanwhile closes the request `stale`.
- **A deployment namespace** (`namespaces.create`, `namespaces.adopt`, `namespaces.update`) is asked for an application's
  environment, neither of which need exist before the first two (only an application it is exclusive to), and carried out with a global `namespace.manage`. The
  request carries the options of a plan, never a provider target: Control plans it, so the proxy, the one enforcement point
  (ADR-0022), is always the installation's own. A change reaches every application in the namespace, so the page names them
  and the strictest of their settings judges it; one that joined or left meanwhile closes the request `stale`. A resource
  that a namespace or an environment here lives in already cannot be taken over, and the page says, in the provider's words,
  what a takeover does to what the resource holds.
- **The mail gate** (`mail.rules.set`, `mail.rules.remove`, `mail.messages.release`, `mail.messages.requeue`, ADR-0019 §8) is
  asked for an application's environment and carried out with a global `mail.manage`. A rule is the environment's own;
  one of every application takes a global `access.request` or `mail.manage` to ask for, and every environment judges it. The page names the
  rules that decide before it and in its place, and says where no transport exists, so no rule decides. A message is one the environment sent: an installation service's, which
  carries one-time links, no request reaches, and no page shows a recipient, a subject or a text.
- **Alerts and health checks** (`operations.alerts.set`, `operations.channels.set` and `.remove`,
  `operations.healthChecks.set` and `.remove`) belong to Operations, and Control gains no right to change them. It reads
  the environment's settings with the key of its catalog reconcile, in a form that holds a digest of a webhook's address and never the address,
  and the change is the approver's: their console token carries it out, so Operations checks its own `operations.manage` and audits the person.
  Operations writes only over the setting the page showed, decided in the write itself, and answers 409 otherwise. The
  address of a webhook often holds a token, so it waits sealed like a secret; the page shows its host, length and
  fingerprint, what a message holds, and who is told nothing any more. The sign-in alerts of the installation's own source no request reaches.
- **The decision** posts the request id and the digest it showed. It is one conditional update, `pending` → `approved`
  under a fresh decision id, checked against the deadline in the same write; a second tap changes nothing. The
  approver's right to execute is checked at decision time, and the action executes with the approver's authority and
  the requester recorded beside them. At execution, under the environment's lease, Control compares the bound
  before-state with the current one; a mismatch closes the request `stale`, and the agent asks again.
- **The lifecycle** is `pending → approved | rejected | expired`, then `executing (operation id) → executed | failed |
  unknown`, and `stale`. The operation id is recorded before any external effect: a secret the provider keeps binds
  the provider's own version of it (never the value, which a sensitive provider variable does not return), IAM's key
  issuance takes the request id as its idempotency key, and a data operation records its own steps (ADR-0069) under the
  request's operation id, so `unknown` retries or follows it. A provider secret is followed, never put again: an
  unchanged version says the value did not land, a moved one that it did.
- **Who approves.** A person in the console with the action's approval right (`access.approve` at the coordinates, the
  application's IAM administration for an IAM action: `iam.admin`, or `iam.users.manage` at that application
  environment, which Control asks IAM's `me` for with the person's console token; `access.approve` alone decides no IAM
  action). The person may approve their own agent's request, grants and keys
  included. `requesterMayApprove: false` makes someone other than the requester's person decide. A service key's request
  has no human owner, and no verified token names the key's issuer, so there it fails closed: nobody approves it, and
  anyone with the approval right may refuse it. `approvers: 2` takes two different people on the same digest; the item
  stays `pending` after the first, and a rejection by either closes it. Both apply to parked runs too, and the stricter
  among a change's categories wins. `stepUp: webauthn` makes the decision carry a passkey assertion bound to it: the
  approval page calls Control's `approvals.challenge` or `approvals.requests.challenge`, and Control calls IAM over its
  IAM client for a single-use challenge, bound to the item's kind, id and digest and to the decision; the page posts the
  assertion with the decision, and Control has IAM verify it with the approver's console token against the binding of
  the item it decides, and decides nothing otherwise. Changing a `webauthn` category's settings in the weaker direction
  takes a passkey too (§2). Neither the console token nor the proxy changes (ADR-0050 §5 says why).
- **Expiry.** Every pending item has an absolute deadline, `requestTtlHours` after it starts waiting: a request when it
  is created, a parked run when it parks. Past it the item is `expired`; a parked run that expires fails and deploys
  nothing. The sweep only cleans up; it authorizes nothing. The final approval executes in the same call, under
  the environment's lease, so an approval does not wait to expire: a policy made stricter since the request was made
  applies at that execution, where `gate()` and the deciders are judged again, and closes the request `stale`. An
  approved request whose execution never started (Control stopped in between) is closed `failed` by the sweep, nothing
  having changed, and the agent asks again.
- **Audit.** The row itself is the record of authority: requester, approver, decision id and times, written in the
  transition. `auth.audit` records follow as for any change.
- **Outcome.** Creating answers `{ id, url, state }`, the link `<console>/approvals/requests/<id>` (a parked run keeps
  `<console>/approvals/<run id>`). The agent reads the request's state; Fabrika sends no notification.

A key for someone else (`credentials`, the kind `iam.apiKeys.provision`) holds exact Control actions at one application,
scoped to it, never `access.approve` or an action Control checks only as a global grant (400, naming it), so it acts in every environment of the application and the strictest protected one judges it; where none
gates `credentials` (none is protected, or it is `off`) the request is refused (409), since an agent's credential issues
nothing in IAM. The agent sends the application, the actions, a label, an expiry at most 30 days ahead and a public
P-256 or X25519 JWK (a private one, another curve, a point no key agreement works with or a later expiry is 400). The stored input adds the key's RFC 7638
thumbprint, which the page shows and the agent prints beside the link, and the actions the requester's own token lacks
at the application: under `credentialCeiling: requester` such an action is refused when the request is created (403),
under `approver` the page warns of each. A `request` device grant holds `access.request` alone, so under `requester` it
asks for no key of another action. An IAM installation administrator decides it, since only `iam.admin` issues a
key, and the approver must hold every action of the key in Control. On approval Control calls IAM's
`apiKeys.provisionRequested` with the approver's console token and the request id as the idempotency key. IAM issues the
key as the approver, its audit row naming the request and the requester, enforces the 30-day ceiling, and answers the
key only encrypted to the agent's public key (compact JWE, `ECDH-ES` with `A256GCM`, the thumbprint as `kid`), so the
plaintext reaches neither the approver's browser nor Control. An `unknown` execution is followed by asking IAM for the
key under the request id with the provisioning key, so a retry never issues a second key. Control keeps the JWE until
the requester (the same principal through the same OAuth client, or through no client for a key) fetches it once with
`approvals.requests.fetchKey`, which deletes Control's copy, and only once the request is `executed`; at the request's
deadline, or an hour after the key was issued when that is later, the sweep drops an unfetched one and revokes the key
in IAM; a key an interrupted execution left on a request that closed otherwise, the next sweep drops and revokes at once,
and one IAM issued under a failed request after Control gave up on the call, which Control never recorded, the sweep
finds by the request id and revokes. IAM keeps its own copy of the
JWE under the request id, readable by `iam.admin` (`apiKeys.requested`) and useless without the private key, until
Control reports it fetched (`apiKeys.requestedFetched`, the provisioning key only) or its daily maintenance finds the key
expired, revoked or rotated; the row stays, so the request id still issues no second key, and a follow that finds it without
its JWE withdraws any delivery the interrupted execution left, revokes the key and settles `executed` with nothing to
hand out. No DTO, audit row or log line carries the JWE. A key requester has no OAuth client, so another key of the
same principal can fetch the delivery first: the requester's own fetch then answers 410, and the key, counted as
fetched, stays valid until its expiry. This is accepted, not bound to the requesting key: only the private key in the
requesting process opens the JWE, so no one gains access outside the principal, and the worst case is a swap between
the principal's own keys. Binding it would need the requesting key's id in the verified token, a protocol change.

**IAM's direct path meets the same mode.** A `px_` key holding `iam.admin` issues keys without any person, so IAM's own
key issuance meets the `credentials` mode Control mirrors (§4) for every caller that is not a person in a signed-in
session (§6): `apiKeys.provision` and the REST `POST /admin/api-keys`, `apiKeys.rotate` (a new secret for the
principal's grants), `shareLinks.issue`, `workloads.issueKey`, `membershipKeys.issue`, and `issueKey` for a key for
someone else (a self-bound key is the caller's own identity). A key at an application environment takes its mode. A key
at Control's console audience acts in every environment of the application its `app` scope names, or of every
application under any other scope, and a cross-app key in every environment: such a key takes the strictest mode among
them. An environment IAM holds no mode for reads as `person`. Among them is each application's `prod`, whether it exists
or not: `prod` starts protected, and a key issued before it exists would act in it for up to 30 days. For the same
reason a key reaching every application (a Control key with no `app` scope, or a cross-app key) reads as `person` at
least, whatever the modes of the environments IAM knows: IAM cannot know an application registered later. The cost: a
machine caller other than the provisioning key issues no Control key scoped to an application whose `prod` IAM holds no
mode for (Control has not mirrored one), and no global or cross-app key at all; a person issues it in the console, or
the agent asks through Control. A key at one environment is judged by that environment
alone. Under `person` IAM answers 403 naming Control's request path (`approvals.requests.create` of kind
`iam.apiKeys.provision`, or `fabrika control access request-key`); under `refuse`, 403. A person in the console issues as before. A key at IAM itself or Operations reaches no application and
keeps the installation's rule (§9). This is authorization in IAM's use cases, not an enforcement decision (ADR-0022).

A machine caller's grant to a key meets `credentials` too, since it widens a live credential as issuing one would:
`grants.create` and `grants.update` to a service principal judge the grant's reach by the same rules, before the grant
applies or waits as a grant request (§4). `policies.create`, `policies.update` and `PUT /admin/apps/:app/schema` widen
every holder of a role at once: a grant names its role by key alone, so a policy created under the key of a role deleted
or dropped by a reconcile reaches every key still naming it. IAM does not judge whether one widens a key, so a machine
caller is refused there wherever the application's mode is `person` or `refuse`. Re-enabling a disabled key
(`principals.update`) gives back its grants, so it judges their reach as a rotation does. A workload principal (a job,
a webhook, a connector) holds no grant but what its schema declares at its own environment, so re-enabling one judges
that environment. Disabling narrows and is not judged. A key one principal issued for another holds no more than its issuer covers: nothing while the issuer is
disabled, its whole set while the issuer holds `iam.admin` at IAM, and otherwise what the issuer holds at the key's
application. So re-enabling any principal, a user included, judges the reach of every live key it issued for someone
else (a share link aside, whose issuance through its mount the mode does not judge), and a grant to any principal judges
the keys it widens: a global `iam.admin` grant at IAM, or its extension, every key bound to another principal; a grant at
an application what those keys hold there; a cross-app grant all of them. A person and the provisioning key keep their
rule on all six.

Two issuances keep their rule, both made with the provisioning key, the operator's own credential, which the check
exempts on every path: Control's own workload, membership and connector keys, which every deploy issues, and the
bootstrap `POST /admin/api-keys`, which makes the first machine caller before any console or key exists. A
non-provisioning key on that REST path meets the mode like any other caller. The deploy exemption gives workload keys to
whoever may deploy, so a protected environment's `deploy-request` may not be `off` while its `credentials` takes a
person or refuses (§2). A connector key lands at the owner environment from a consumer's deploy, which the owner's `credentials`
mode does not judge: the consumer's deploy publishes, and so is issued the key, only when its import is exactly an export
the owner's approved contract serves to it, and the key holds no more than that export; an export still waiting for a
person at the owner counts for nothing. The maintenance pass renews a key issued so without judging the edge again;
the owner cannot publish a contract that breaks it (`ownerEdgeProblems`).

`apiKeys.provision` from a machine caller (a key, the admin device grant) takes an expiry at most 30 days ahead, as
every issuance by an application or a machine does; a later one or none is refused (400), not clamped, so the caller
sees what it gets. A person in a signed-in session chooses any future expiry or none, and the key's grant takes the
same: such a person already holds `iam.admin`, is exempt from the `credentials` mode, and decides a standing key (an
installation's own reader, say) as they decide a standing grant; the key is revoked in the console like any other. It
holds no more than its issuer covers at each exchange (S8): everything while the issuer holds `iam.admin`, then what
they hold at the key's application, and nothing once they are disabled; a rotation makes the rotating administrator its
issuer. An expiry is at most 2038-01-19, the largest IAM stores. The provisioning key is exempt too: the local stack's
machine key is made with it and does not expire. Control's own workload and membership keys, an application's keys (`issueKey`, share links) and an agent's requested key keep at most
30 days. A rotation keeps the key's expiry unless it states a new one, under the same rule: a person rotates to any
future expiry or none, and a machine caller only to one at most 30 days ahead, stated or kept, so it never turns a key
without expiry into a fresh secret of its own.

### 9. What no mode and no request reaches

These are not categories, and no mode or plan lets one through. They always take a person:

- the approval configuration itself (the flag, the modes, the settings), deciding a pending item, approving or revoking
  a plan entry;
- deleting a protected environment, which a person does directly or confirms with a passkey as a request of its own (§8);
- who an environment serves its MCP tools to, which a person sets or confirms as a request of its own (§8);
- installation administration in IAM (`iam.admin` grants, terminals, brand, password policy, bootstrap
  administrators, signing and vault keys, the provisioning key, the second-factor reset), which keeps its rule: a
  session where it needs one, and a `px_` key holding `iam.admin` where it accepts one, because a person chose to give
  that key `iam.admin`. Issuing a key is not installation administration where the key acts at an application: there it
  meets the application's `credentials` mode (§8). A key at IAM itself or Operations keeps this rule, and so does a
  policy or role at IAM's own audience (and Operations', which the gate does not judge either) and IAM's own schema: a machine caller holding `iam.admin` (a `px_` key or the
  `admin` device grant) may give one `iam.admin`. That makes every holder an installation administrator, and so restores
  the whole set of every key a holder issued for someone else (§8), past the `credentials` mode of where those keys act.
  It is trusted for the same reason: `iam.admin` is the right meant to administer IAM, and a person gave it to that
  key. A grant of `iam.admin` to one principal is still judged by the reach of its issued keys (§8). Invitations,
  promotion and enabling or disabling a person are asked for as part of a `people` request (§8), decided by the same administrators;
- source connections and builder pairing, a browser flow anyway.

The request of a deletion, of serving MCP tools, of a namespace, of the mail gate or of an alert or a health check is a registry change to the gate in one respect: an environment whose
`registry` mode is `refuse` refuses it when it is asked. Save those, no request may name any of them, nor these, which
keep the rule they have today: namespace removal and claim release (ADR-0034 frees resources the next application could adopt with their old secrets), reading data content (an approval
would deliver production content to the agent), and anything that would return a secret to the agent in a form Control
could read. A request of such a kind is refused when it is created (400 naming the kind), not at approval.

Every mutation of Control's router and of IAM's `/admin/rpc` is either gated by a category or listed as exempt with its
reason. A table test over both routers fails when a new mutation is neither. Operations' procedures keep `operations.manage`, which no
command-line preset carries, on any environment; the test names the request that asks for each, or why none does. IAM's table gates every issuing mutation,
a grant to a key or to a key's issuer, re-enabling a principal and the change of a role or policy by `credentials` (§8), a grant beside its `grants`, and lists the
provisioning key's two exceptions with their reason, and it checks that each gated one refuses a machine `iam.admin`
key under `person`. No mode applies to the installation's own
resources, which keep their rule: namespaces and the mail gate (`namespace.manage` and `mail.manage`, global, which no
command-line preset carries; each has its requests, which the environments they reach judge as `registry`, §8), and IAM's named policies and an application's return origins (`iam.admin`), save that a
machine caller's creation or edit of a policy at an application, or at Control's console audience, meets `credentials` (§8).

### Rollout

Each category takes effect only from the change that adds the requests it waits in: `deploy-request` with the parked
non-person run; `secrets`, `variables`, `data` and `registry` together, once their writes with an external effect go
through requests (decision D8); `agent-grants` with the agent's grant request; `credentials` with keys for others,
behind the WebAuthn step-up, and on IAM's direct path once the request exists to send a machine caller to. A hole is
closed by routing a write through a request, never by refusing it outright.

IAM's direct path converges with two additive migrations: IAM's `app_grant_approvals.credentials` (null) and Control's
`iam_gate_mirrors` (empty). From IAM's upgrade, an environment without a mode reads as `person`, so a machine caller
issues no key at an application environment until Control's maintenance pass (every 5 minutes) writes each
environment's mode: the window fails closed, and no operator step is needed. One pass writes at most 200 environments,
so convergence takes one pass per 200 environments; an environment IAM keeps refusing, or answers at a later revision
than Control's, is not recorded as taken and takes a slot on every pass until it converges. Both upgrade workflows
deploy IAM before Control, but IAM can still be older than Control: rolled back alone, or with Control deployed alone.
Such an IAM refuses the `credentials` field as unknown; Control then writes the grant gates without it, logs one line
per pass, and records nothing, so the pass writes the mode once IAM is upgraded (ADR-0062). After an IAM rollback and
re-upgrade, a tightening made while IAM was older is missing from IAM, which reads the mode it held before, until the
next pass writes it: an IAM without the mode answers none, so Control recorded nothing for it, and the pass writes every
environment again once IAM takes the mode. The window is at most one pass after the upgrade.

IAM does not guard the mode with the revision it was written at, as it guards the `agent-write` gate (ADR-0090 §5).
That gate came with its stamp, but every release since the mode came writes it without one, so a stamp cannot tell a
mode a rolled-back IAM left stale from one such a release kept current. A guard would read the current mode as `person`
after a rollback to such a release, and Control, which recorded that mode as taken, would not write it again: the
environment would stay at `person` until its next protection change. It would still miss a stale mode on a row such a
release created, one a migration stamped while a rolled-back IAM was being upgraded, and one whose revision a retried
protection change reused, so the window would stay open there. Closing it needs Control to write every environment
again after IAM is upgraded, which nothing tells Control today.

An installation without the provisioning
key cannot write the mirror, and its IAM keeps reading `person`; an installation with IAM and no Control has the operator
write it with the provisioning key ([`security-deployment.md`](../reference/security-deployment.md)). From then on, a machine caller's `apiKeys.provision` takes an
expiry at most 30 days ahead; existing keys keep theirs.

Before D8 a non-person's secret, variable and data write applied at once, its write of the trigger ref, domain, public
origin or an application's source and build fields was refused, and its write of the cross-origin list, provider
target, artifact or namespace applied at once. From D8 on, an agent's secret, variable, data or registry write on a
protected environment waits for a person; setting those categories to `off` restores the earlier behaviour, and also
lets a non-person write the fields it was refused. An existing installation converges with no migration: an environment
whose policy is null reads the defaults, `person` for the four, from the upgrade on.

A key with global `app.manage` used to register an application with a new `prod` at once when it named no domain, trigger
ref or public origin. From the release that made a registration a request, it is answered 409 `approval_requested`, as
for every other waiting write; an application that is registered already is not affected.

## Consequences

- An environment nobody configures behaves as under ADR-0050 for deploys, and waits for three more categories: the
  closer-review categories wait, `plan` waiting for a person unless an approved plan covers the change, and so do `role-external`, `public`
  and `csp`. An agent's action on it waits for a person, category by category as the
  requests land.
- A protected environment with no choice of its own waits for a person on a role opened to external principals, an
  endpoint anyone opens (a new health check, a public page or procedure), a CSP origin and a page capability (the
  camera, WebAssembly), a first deploy
  that has such an endpoint included. An existing installation meets this from its upgrade on. The choice is stored as
  its difference from the defaults, so migration `0046` writes the three out as `off` on every environment that saved a
  choice (either column set), the permissive preset among them; only an environment with no choice of its own takes the
  new defaults. A run parked before the upgrade is re-read under the new defaults, so its lines of the three may now
  wait as well. A Control rolled back below this change reads the written-out modes as its own defaults.
- An agent hands the person one link per pending item and learns the outcome by reading it; the person approves on a
  phone what the page shows, and nothing else can be approved through that link.
- A team that wants today's behaviour for secrets, variables and data sets those categories `off`; one that wants no
  agent deploys sets `deploy-request` `refuse`; one that trusts its agents applies the permissive preset.
- The `grants` choice lives in two stores, Control's environment and IAM's application, and so does `credentials`.
  Control writes both and the stricter one first, under a revision IAM orders by; a partial failure fails closed and is
  reported. Control's maintenance pass repairs what IAM missed at Control's revision: a looser write after Control's row,
  a new environment, an upgrade. It cannot repair IAM left stricter at a later revision than Control's (IAM took the
  tightening, then Control's own write failed): IAM ignores the older revision, and only the next protection change
  converges both, the pass retrying meanwhile. Nothing but the provisioning key writes IAM's rows.
- Approving a console grant takes a second IAM administrator. An installation with one administrator cannot approve its
  own grants; it sets the category `off` first, which takes `access.approve` and is audited.
- A request records the client that asked, not the task: until agent task keys add an `act` claim, the OAuth client id
  is the attribution.
- The gate decides what the platform's APIs do. On Cloudflare a deploy's executor runs with the account's credentials
  beside the repository's code (ADR-0048), so code in a deployed commit can still reach the account; the gate does not
  close that.
- **Rollout.** Every change is additive: the policy and settings columns (null), the request table (empty), IAM's
  passkeys (empty), IAM's `credentials` column (null) and Control's `iam_gate_mirrors` (empty). An existing environment reads the defaults, converted from the categories it chose. Behaviour that
  changes on an existing installation, each when its requests land: a person's own `px_` key stops passing the
  protected-environment checks and its manual deploy parks; parked runs start to expire, a run parked before the
  upgrade getting its deadline when the sweep first sees it; a non-person's secret, variable, data and registry write
  on a protected environment waits for a person; deciding a `credentials` item takes a passkey, and so does unprotecting
  an environment or loosening its `credentials` (the first passkey needs only the session); a machine key holding
  `iam.admin` that issues keys meets the `credentials` mode, refused everywhere until Control's first maintenance pass
  mirrors it, and a machine caller's `apiKeys.provision` takes an expiry at most 30 days ahead (a person's takes any
  or none). No generated file and no environment variable changes.
  One operator step, for `planEvidence: console+github` only: an existing GitHub App gets the user-authorization
  callback URL and a client secret in its GitHub settings, and the secret is stored on the console's source page
  ([`provider-bundles.md`](../reference/provider-bundles.md), "Linking a person's GitHub account"); an App created from
  the console after this has both. Without it reviews count for nothing and console approvals still work.
  Rolling Control back below the policy reads the old column, and the deploy gate falls back to its categories; a run
  classified under a non-default choice stores it, which an older Control's strict classification reader refuses, so
  that run classifies again or fails. Rolling IAM back leaves requests unread, grants ungated and its key issuance unjudged by `credentials`; rolling
  Control back leaves IAM's `credentials` as last written until that older Control writes an environment's gates (a
  protection change), which carries no mode and sets it to null: IAM then reads that environment as `person`, never a
  looser mode left behind, and a machine caller issues no key there until Control is upgraded again.

## Alternatives considered

- **One switch per kind of change, outside the protection flag.** Rejected: the flag also governs who deploys a
  protected environment (ADR-0050 §4); categories without it would split that rule in two.
- **On/off per category.** Rejected: a closer-review line that a pull request's reviewer already approved would still
  wait, and a team that wants no agent deploys could not say so. Four ordered modes say both.
- **Store the chosen list as is.** Rejected: a category a later release adds would not apply to any environment that
  ever saved a choice. The difference from the defaults keeps new defaults on.
- **Keep the grant gate only in IAM, set from IAM's console.** Rejected: whoever may grant would also switch the gate
  off; changing it takes `access.approve` in Control, a separate authority, like the flag.
- **Let anyone with Control's `access.approve` approve a console grant.** Rejected: IAM decides grants and does not
  resolve Control's vocabulary; an IAM administrator of the application is who may make the grant.
- **Refuse a non-person's secret, variable and data writes on a protected environment.** Rejected: an agent that is
  refused works around the refusal; a request lets the person say yes from a phone.
- **One-action tokens through the device flow (RFC 9396 `authorization_details`), or a CIBA backchannel.** Rejected:
  the approval would happen in IAM without Control's access diff, end as a bearer credential the agent carries, and
  need a comparison per procedure and a spent-token table. A stored request in Control binds the exact action.
- **A standing pre-approval** ("this agent may deploy prod for four hours"). Rejected: it defeats protection.
- **A link to a prefilled console form for grants and keys.** Rejected: the person would type the change again, and
  the agent would learn the outcome only from the person.
- **Let an agent decide a pending item under the permissive preset.** Rejected: under strict it would void the
  approval, and under permissive nothing waits.
- **An installation level of defaults and floors.** Deferred: the environment level answers today's needs; it adds a
  one-row table and a floor in `gate()` later without changing the environment level.
- **Gate membership assignments and invitations.** Rejected: they are the application's own behaviour, decided by
  its contract's `assignableBy`, and a prompt per invitation would stop the application.
