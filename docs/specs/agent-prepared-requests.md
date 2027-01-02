# An agent prepares, a person confirms once

**Summary.** An agent prepares a whole job (register an application with a protected environment, set its secrets, give
its first access, deploy it) as one approval request. A person reads one page and confirms once. The actions that still
need a form in the console become requests too, except the few that must stay a person's own act.

**Status.** Accepted; the decisions are at the end. Built in the pull requests listed below.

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

| Action                                                                           | Today                                                                                                                                                                                           | Proposed                                                   |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `register` with an environment that starts protected                             | a person, when it names a domain, trigger ref or public origin; **a key holding global `app.manage` otherwise registers it at once**                                                            | a request, always                                          |
| Registration, secrets, variables, grants and first deploy of one new application | separate pages                                                                                                                                                                                  | one request with steps                                     |
| `apps.environments.delete`, `apps.delete` with a protected environment           | a person, or the requests `apps.environments.delete` and `apps.delete`                                                                                                                          | a request of its own, never a step, always with a passkey  |
| `apps.environments.setMcp`                                                       | a person with global `access.approve`, or the request `apps.environments.setMcp` they confirm                                                                                                   | a request of its own, approved by the same person as today |
| `namespaces.create`, `adopt`, `update`                                           | global `namespace.manage`, in no preset; or the request of the same name, which one who holds it confirms                                                                                       | a request ("Deployment namespaces")                        |
| `mail.rules.set` and `remove`, `mail.messages.release` and `requeue`             | global `mail.manage`, in no preset; or the request of the same name, which one who holds it confirms                                                                                            | a request ("The mail gate")                                |
| Operations: alert rules and the spike threshold, webhooks, health checks         | `operations.manage`, in no preset; or the requests `operations.alerts.set`, `operations.channels.set` and `remove`, `operations.healthChecks.set` and `remove`, which one who holds it confirms | a request ("Alerts and health checks")                     |

### Administration without a request

No person rule stops these, or only for some callers. An agent holds them only through a broad machine right, which then
applies at once. Nobody can prepare them for a confirmation.

| Action                                                                                           | Today                                              | Proposed                                                  |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------- |
| A grant to another person, edit or removal of a grant, `appPeople.*`                             | console session, or `iam.admin`                    | a request; for a grant without an expiry the page says so |
| Invite, enable or promote a person, links by mail                                                | `iam.admin`; partly a user administrator's session | a request, later                                          |
| Named policies, return origins, external applications, terminal profiles, brand, password policy | `iam.admin`                                        | a request, later                                          |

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

A new kind, `setup`, in the existing `approval_requests` table. Its input names one new application and what it needs to
run: `application` (the input of `register`), `variables`, `secrets` and `deploy`. It has one link, one digest, one
deadline, one decision.

- **What may be a step is fixed by the input's shape**: the registration, the variables, the secrets, the deploy of one
  commit, in that order, all of the one environment the registration creates. Nothing else can be written in it: nothing
  destructive, no approval configuration, no key. A list of arbitrary steps was left out, because this case is the only
  one where a later step cannot be asked before an earlier one is done. A later need gets its own kind.
- **At least one thing beside the application.** A registration alone is the `register` request.
- **Sealed values.** A secret's value is sealed when the request is stored, as today, and the digest covers its
  fingerprint. The page shows the name, the length and the fingerprint.
- **The digest covers every step and every before-state.** Changing anything means a new request. An approval posts the
  digest the page showed.
- **The strictest rule of all steps decides**: two approvers if any step takes two, no self-approval if any step forbids
  it, a passkey if any step asks for one. `refuse` on any step's category refuses the request when it is asked.
- **The approver must hold the right to every step**, or the page offers no Approve and says which right is missing.
- **It always waits.** A mode `off` lets a key's single write through today; it never lets a setup through. There is no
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
  Publication compares them (`approves`, `approval/publish.ts`). If they differ, the run parks on a protected environment whatever its modes:
  the person is asked again, and nothing unseen is published. If the registration, the protection or the published access changed since, the
  run fails there, and the commit is deployed again as any other. An unprotected environment deploys without an approval, as it does for any deploy, and the page
  says so.
- So a run that waits has the registration and the protection the request was approved with. Once either changes, it can
  only be refused. Variables and secrets changed meanwhile pass their own categories, as before any other deploy.
- The commit must be reachable from the trigger ref or the default branch, checked when asked and again by the run, on an
  unprotected environment too.
- The run builds with the registered manifest: the request's own, or the run of a protected environment fails. A commit whose build descriptor is another one fails the run;
  it is not registered on the way as an ordinary deploy does (ADR-0043).
- **Declared secrets must be in the request or already set.** A provider whose artifact declares them fails the deploy
  when one is missing (`assertDeclaredSecretsSet`), so the request is refused when asked and names them. Where the
  provider checks them only at deploy, the page cannot promise this and says so.

### First access as a step

IAM refuses a grant at an application or of a role it does not know, and learns both from the schema, which Control
writes only when a run's version is live (`applyApprovedSchema`). For an environment this request creates, the approved
snapshot's schema is written to IAM before the grants, then each grant is made with the approver's own console token.
Nothing stores the approver's authority for later.

The roles and grants then exist before the application runs. If the deploy fails, they remain and reach nothing until a
deploy succeeds. The page says this. What IAM does with them, pinned by tests (`schema-before-deploy.test.ts` in IAM,
`iam-narrowing.test.ts` in Control):

- Writing the schema of an application IAM does not know, and then granting, works. The grant survives the same schema
  written again by the deploy.
- A later commit that drops the role leaves the grant giving nothing. It works again if the role comes back.
- A later commit that turns the granted role into a membership role is refused by IAM, which names the grant.
- Before the first successful deploy Control has no running schema to compare a narrower commit with. So once IAM has
  the roles of this request, and while no version may have served, each deploy writes its whole schema before it
  publishes, since nothing runs yet that the write could reach early. After a first deploy that failed once the
  provider had it, IAM takes the schema once the next version is live, as today: until then people may hold more than
  that version gives their role.
- A grant an earlier application of the same name left takes effect again when its role comes back, as with any deploy.
  So does a grant of a named policy IAM kept. The page names who holds it, the request binds them, and only who administers the application in IAM approves it. IAM
  reads at most 500 such grants, one of several places counted for each; with more, the request fails before its first
  step.
- Where grants of the environment wait for approval (its `grants` mode, kept from an earlier life), the approver's own
  grant would become a second request that they may not approve. Such a request is refused when asked, naming the mode.

A person is named by their address, since IAM's ids are not the requester's to know. Whether IAM knows the address is
told only to a person who administers the application in IAM and may carry the request out, on the page; approving such a request fails before its first step,
with nothing done. The requester never reads the reason. That the access step failed, or that it was done, they do read,
as of every step: it takes a person's approval each time. A role the commit's contract does not declare is refused when
asked, in the same sentence as a commit that cannot be read.

### People and roles

A kind of its own, `people`, for an environment that exists: lists of invitations, account changes, roles given, changed
and removed, and links mailed, in that order, each entry one person by their address. It always waits. Limits, each on purpose:

- One request carries at most 8 entries, or 5 removals of one role. On Cloudflare one request runs at most 32 Workers, and
  every call from Control to IAM is one: an entry takes a read and a write, a removal one more read. A setup sets at most
  10 variables, secrets and roles together for the same reason. A list that is longer is refused when it is asked, never
  cut off in the middle.
- A removal of everything a person holds takes a write for each role, so alone in a request it reaches 7. How many they
  hold is IAM's to know: the requester is not told that there are more, the page warns the approver, and approved as it
  is it does nothing.
- Only a person who administers the application in IAM decides it, and an application's own people administrators do not.
- An approver gives only what they hold in that place. Only an installation administrator changes an account, since it
  reaches every application. An end of the approver's own role is not compared. Both are checked before the
  approval is recorded and again before each write.
- A grant of several places changes only whole, in the console, or goes with everything the person holds.
- A role that gives something else in IAM than the approved contract says, or lets its holder give other roles, as after a
  deploy IAM refused, is not given.
- Keys and share links a person issued for others hold no more than the person does, so they gain when the person does.
  The page says where they are, not what each holds. An open invitation a person sent can be accepted only while they
  could give its role, so the page names each that becomes acceptable, with its role and address, and those an invited or
  enabled person may accept. More than 100 in one direction refuses the request.
- Before each write that gives something, IAM is read again. Anything about the person that the page did not show, and
  this request did not do, stops it.
- What an approver must hold is the role's actions. The page also names the roles that its holder may give others without
  an approval, and what each of those may do, those of a place the holder creates included. It counts the role alone:
  with another role of the person's it can reach further, so a membership role is named once the role may assign it,
  though its holder may lack an action IAM asks for too. An account that counts again says the same of its roles here. Of an account's roles at other applications and of an open invitation it says only what they may do.
- An environment whose grants wait for a second administrator refuses it.
- Erasing a person stays a person's act.

The last list, `mail`, sends a person a link to set a first password or to sign in with, so one confirmation invites
them, gives them a role and lets them in:

- The link goes to the address IAM holds and is told to nobody: not to the requester, the approver, the result or a
  record. Without a mailer IAM makes none for a request, where the console would show it to the administrator.
- The person must hold a role at the environment once the steps before are done, and IAM must know the application's
  address, which its first deploy registers.
- A link to set a password is for one who has none, and the page says when it turns signing in with a password on for
  them. A link to sign in with is for one who may already sign in so: asking gives nobody that permission but a person
  the same request invites. A reset is not asked for, since a person asks for their own where they sign in.
- An approver who does not administer the installation mails only a person who holds nothing beyond the applications
  they administer, as IAM has it.
- A mail leaves nothing to read back. One that IAM does not confirm, or that an interruption cut off, is reported as
  one that may have arrived or not, and is never sent again by itself. After a link to set a password, that way of signing in may stay on for the person. A second request does no harm: the newer link ends
  the older one.

Each finished entry is recorded before the next one starts. An interrupted execution is settled by that record and one
look at the entry after it, so a later change of another person's is never read as its failure, and the requester never
reads of an entry that was not reached. Of the one entry it looks at, the outcome can say that it was so already.

### Named policies

A kind of its own, `policy`, sets one named policy of an environment: its name, its description and every action it
allows. Asking does not say whether one of that key is there; the page does, with what it gains and loses, everyone who
holds it, and what each of them may newly give others with everything else they hold there, since an action gained can be
the one another role of theirs lacked. A role they may give already is named when they keep that for longer. A key gives
nobody anything, so only people are judged. What the policy gives others by itself, given application-wide, is said apart.

- Only an installation administrator decides it, as in IAM. Anyone else is not shown the request.
- It names exact actions of the approved contract, no wildcard.
- A change of the policy, of who holds it, of what they may newly give, or a contract that stops declaring an action of it,
  before the approval closes the request `stale`. IAM writes only over the policy the page showed. A grant left from a policy
  or role of the same key that is gone counts at once, so the page names it. A holder whose grant ends before the approval
  does not close the request by itself: fewer hold the policy than the page said. It does when the page names a role that
  holder may newly give.
- A share link that an action gained counts towards is named with what it gives anybody who has it.
- A key that is a role's is never taken. More grants at the application than IAM answers at once refuse the approval.
- Deleting a policy is a request of its own (`policy.delete`), which takes a passkey. The page names what it allows and who
  loses it; a change of either before the approval closes the request `stale`.

### Deletions

Deleting an environment, an application or a named policy is each a request of its own, never a step of another, and
deciding it takes a passkey whatever the environment says, on an unprotected one too. An environment's and an
application's executes as the console's delete does, as the approver, who needs `app.manage`:

- The page names, for each environment, whether it stops being served, the resource names that are freed and what stays at the
  provider, and that the grants in IAM stay and count again under the same name. An environment's secrets and variables stay
  in Control, and one added again under the name starts with them; an application's all go, those of environments it no
  longer has included.
- Whoever may only ask reads the request's state, and not the result, the application's environments or why it failed.
- It warns that nothing in Fabrika restores a backup afterwards, and that the originals a move into a data jurisdiction
  left outside can no longer be erased by any command once the environment is gone.
- A claimed resource that still exists, a deploy run that has not ended while any of the environments holds claims, a Worker of a
  Cloudflare environment on Postgres, a dev sandbox and an exclusive namespace refuse the request when it is asked, and
  again when it executes. A Worker without Postgres is not looked for: the page says it keeps running.
- Only the application and the environments the page showed go. One that changed, or that the application got since, closes the request `stale`. Nothing registered
  in the last 10 seconds can be asked for: a creation time then tells it from whatever takes its name later.
- The leases of the environments are held through the delete, and the outcome is recorded under them. A deletion cut off is
  settled by whether the same environment is still registered.

### Deployment namespaces

`namespaces.create` and `namespaces.adopt` carry what `namespaces.plan` takes: the id, the preset, the provider's options
and, for a takeover, the provider's id of what exists. Never a target: one could name another proxy source, and the
proxy is the only enforcement point. Control plans the target when it is asked and again at execution, and a different
plan closes the request. Both are asked for an application and its environment, which need not exist yet, so an agent
prepares the place first and the registration after it. The page says what the provider creates and charges for, that the
id of a removed namespace takes over what it left, and, of a takeover, what it does to what the resource holds (on Zerops
the running `proxy` is replaced) and that Control looked at nothing in it. A resource a namespace or an environment here
already lives in is refused.

`namespaces.update` carries only the fields that change, and is asked by an application that has its environment in the
namespace. Everyone there is reached, so the page names every application and the strictest settings among them decide.
An unconfirmed earlier update is finished by a person first.

### The mail gate

A rule is asked for one environment and one recipient domain, or any. The rule of every application reaches them all, so
asking for it takes a global `access.request` or `mail.manage`, and the strictest settings of every environment decide, a deleted protected
one's included. The page lists the narrower rules, which decide first, and the wider ones, which decide where this one is
not, and says so where the installation has no mail transport and every message waits for a person. The write holds only
over the rules the person saw: every change of a rule, a direct one too, runs under one lease. Without a mail relay a
rule decides nothing, so the request is refused.

Releasing a held message and sending again a failed one, or one whose outcome is unknown over a transport that recognises
a repeat, name one message the environment itself sent; another's answers as an absent one. Without a transport both are
refused, since nothing would send it. The approver holds `mail.read` at the application too. The page shows its domain, time and state and never the recipient, the subject or the text, which
`mail.content.read` guards. Dropping a message and the mail of an installation service stay a person's direct act.

### Alerts and health checks

Operations keeps these, so the person's own right there makes the change: the approver holds `operations.manage` beside
`access.approve`, and Control, which only reads, gains no way to write. Five requests cover one environment: an alert switched or the spike
threshold set, a webhook added or changed, one removed, a health check added or changed, one removed. What a change does not name
stays as it is, and the page shows the whole setting it leaves.

- A webhook's address is a secret of the request. The page shows its host, its length and its fingerprint, says what a message
  holds, and that nobody checked whose host it is. One webhook serves one alert.
- Where a change or a removal leaves nobody told of an alert, or a path uncalled, the page says so first.
- A webhook a message was queued for cannot be removed, since the delivery history names it. The request is refused and says to
  turn it off.
- A webhook whose address or alert changes drops what still waits for it. One turned off keeps it, and sends it when turned on
  again. An alert turned off still sends what waits. The page says which.
- The requester reads back the id and what it named, never another setting. A refusal that the setting "is so already"
  confirms a value it guessed.
- Operations makes the change only while the setting is as the page showed it. Otherwise nothing changes and the agent
  asks again.
- An Operations that does not answer, or is older than these requests, refuses them when they are asked.
- The sign-in alerts of the installation stay a person's direct act.

### Execution and its outcome

Steps run in order, in the decision's call, as the approver, each with its kind's own checks and the before-state read
again. The first failure stops the rest. Nothing is rolled back: the result lists each step as done, failed or not
started, and the agent asks for the rest in a new request. The deploy step ends when the run is queued; the run has its
own page, and `--wait` follows it.

A Control that stops in the middle leaves the request `unknown`. What was done is read from the recorded steps, and a
step is recorded before the next one starts. No step is ever run a second time.

### Who may ask

The right to ask stays separate from the right to do. Asking for a setup takes `access.request` at the application's
id, which a grant can name before the application exists (`request:<app>`). The agent then needs neither the global
`create` preset, which can delete every application its person may, nor `deploy` and `operate`.

Asking makes Control read a repository. So the requester gets back what it sent itself, with the request's id, link,
state and the outcome of each step, and refusals that name only what it sent: never the contract, the access lines, what
else the installation holds, or why a repository could not be read. One requester keeps at most 100 requests open. A registration asked with only this right is a request
also where the environment starts unprotected, since the requester may not register anything itself.

### What an approver may approve

Approving carries the change out as the approver, so nobody can approve more than they could do themselves. Each step's
right is checked before the decision is recorded: global `app.manage` for a registration, administration of the
application for its grants. For a change of people, roles or policies, the approver must hold every action the change
gives, in the place it gives it, unless they administer the installation. A request that gives more offers them no
Approve and names what they do not hold.

### The page

First one sentence in the platform's words: what will exist afterwards. Then who asked and through what, the steps in
order with their real effect, the access of the first version, and warnings. The agent's own text is marked as the
agent's. Nothing that widens access is folded. Where a request gives
access, the page lists **who gains which access**: each person or service, the role, the actions it holds now, where, and
until when. The raw target and manifest are behind a link, as for a new environment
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

The kind needs no column: `kind`, `input_json`, `before_json` and `result_json` hold it. `category` holds
`registry`, for lists only; the rules are computed from the steps and from every access line the deploy publishes. A rolled-back Control does not know the kind,
shows it as unknown and cannot execute it.

A key that registers a protected environment today without a domain gets the request answer (409 `approval_requested`,
exit 75) after the upgrade. Installations whose automation does this must wait for the approval; the release notes say so.

## Tests

Refusals first, on both databases, through the real router:

- a key, a device grant and the requester's own grant cannot approve; nor can a person who lacks one step's right;
- a changed digest, an expired request, an application or domain that appeared meanwhile and a changed starting
  protection each execute nothing;
- a commit whose access differs at publication parks; an unreachable commit is refused;
- a category of any step under `refuse` is refused when asked;
- `off` on every category still waits;
- a failure in the middle runs nothing after it, and a second approval runs nothing again;
- the requester's answer holds nothing read from the repository.

Then the whole case on a test installation: one link, one confirmation, a running application.

## Pull requests

1. Registration as a request of its own, with the direct `register` becoming it, and a bound on open requests.
2. The `setup` request: registration, variables, secrets and the first deploy, with its page.
3. First access as a step.
4. People and roles: grants to people, their edit and removal, invitations, enabling and promoting. Started right after
   3, without waiting for its trial. Named policies follow in one of their own, and the links by mail after them, as a
   step of `people`.
5. Deleting an environment, an application or a named policy. The MCP audience follows in one of its own.
6. Namespaces, mail rules, Operations alerts and checks, and the rest of IAM's administration, one plane per pull request.

Each gets an independent security review.

## Decisions

1. **Scope: everything in the two tables of proposed requests**, people, roles, invitations, namespaces, mail rules and
   alerts included. The case of a new application comes first.
2. **Secrets may be steps.** The page shows the name, the length and the fingerprint.
3. **Passkey.** A setup follows its strictest step. A deletion always takes one.
4. **Who may ask.** The existing `request:<app>` preset. Grants of it a person approved earlier cover the new requests too.
5. **The approval settings stay a person's direct act.**
6. **The page shows who gains which access, and an approver cannot approve more than they hold.**

## Alternatives considered

- **One press over several separate requests**, as the page for waiting secrets and variables does. Kept for what it
  serves. It does not fit here: each later step needs the earlier one's result, so it could not be asked before it.
- **Let an agent register directly and approve only the deploy.** Rejected: a domain, a trigger ref and a public origin
  decide where sessions go and what runs later, without a deploy.
- **Apply grants after the deploy with the platform's provisioning key.** Rejected: nobody's own authority would stand
  behind the grant when it is written.
