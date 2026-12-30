# Approve waiting requests together

**Summary.** A person opens one page for an application environment, reads every secret, variable and deploy that waits
there, ticks the ones they agree with and approves them with one press. Each item is still decided on its own: its own
digest, its own conditional write, its own audit record, its own outcome.

**Size.** Step 1 M (one PR, dashboard only), step 2 S to M (one PR), step 3 L and only on demand.

**Depends on.** Nothing. **Changes when it ships.** [ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md)
§5 and §8, and [ADR-0050](../decisions/0050-approved-access.md) §7.

## Problem

On a protected environment every write of a secret or a variable by an agent, and every deploy it asks for, is an item
with a page of its own ([ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md) §8). Two secrets
and the deploy that needs them are three links, three pages and three approvals. A person who approves one release in
many small pieces starts to press Approve without reading, which is the fatigue ADR-0050 set out to avoid.

## What the code does today

- A request's decision posts its id and input digest (`approvals.requests.decide`,
  `packages/control/src/approval/requests/api.ts:360`). A deploy's posts the candidate and the baseline digest
  (`approvals.complete`, `packages/control/src/approval/api.ts:181`). Each is one conditional write and one audit record.
- An approved request executes in the same call, under the environment's lease. Before it acts, Control reads the
  before-state again and closes the request `stale` when it moved (`requests/execute.ts:106`). That call **succeeds**
  and answers the request in state `stale`, so a caller must read the state, not only the absence of an error.
- A secret or a variable request binds the environment's `generation` and the stored value or its version. Writing a
  secret or a variable does not advance `generation`, so approving one leaves the others valid. A publication, an
  `apps.environments.put` and a protection change do advance it, so each puts every waiting secret and variable request
  of the environment out of date.
- An approved deploy is only queued. When it starts it takes the environment's lease, and a request decided meanwhile is
  refused (409) and keeps waiting.
- `approvals.requests.list` already answers each request in full, fingerprint included, to a reader who may carry it
  out. `approvals.list` leaves out a deploy's endpoints, access map, plan coverage and cross-origin list; only
  `approvals.get` has them.

### Do waiting deploys collapse into the newest?

Partly, and only at the decision. While several deploys of one environment wait, **all of them stay in the list**.
Approving one fails every older one in the same write, with `superseded_by` (`packages/control/src/db/runs.ts:496`); a
success does the same. Refusing one, or giving the first of two approvals, retires nothing. This is right and stays:
if a newer deploy retired the older ones just by waiting, refusing it would leave nothing to approve.

The newest deploy's page holds the whole change, because each deploy is compared with what the environment publishes,
not with the deploy before it. So approving the newest alone is enough. The page says that older waiting deploys will
be dropped (`packages/dashboard/src/routes/approvals/detail.tsx:914`). A retired one reads "Superseded: a newer run was
approved or published first, so this one did not deploy".

What is missing is the other direction: **the page of an older deploy does not say that a newer one waits**. A person
who goes through the list from the oldest may pay for it. When the older one publishes a different access, the baseline
moves, and an approval of the newer one on the old baseline no longer counts (`approves`,
`packages/control/src/approval/publish.ts:663`): a deploy an agent asked for parks again and needs another approval.

## Design

### Step 1: one page per environment

`/approvals/environments/:app/:env` in the console lists what waits at exactly those coordinates. The Approvals page
links to it wherever an environment has two or more waiting items. Requests for the all-environments layer have a page
of their own (`*`), since they reach other environments too.

**What may be ticked.** Writes of secrets and variables, and the newest waiting deploy. Everything else that waits there
is listed with a link to its own page and no checkbox:

- **A registry write, a data operation, a token key rotation, a grant or a key.** A registry write puts the other items
  out of date, a data operation may hold the environment for long, and a grant or a key is decided by other people.
- **An older deploy.** It stands under the newest one: "approving the deploy above drops this one".
- **An item that takes a passkey.** An assertion is bound to one decision (ADR-0050 §5). Step 3 is about these.
- **An item this person may not approve**: they asked and may not approve their own, they gave the first of two
  approvals, or this Control cannot describe it. The page says which.
- **A second request for the same secret or variable.** Only the newest can be ticked, since approving it puts the other
  out of date.

**What is shown.** Each item stands open, in the same components as its own page, never as a summary with "show more":

- a request: who asked, through what, the name, the value's length and fingerprint, or before → after for a variable,
  its warnings and its deadline;
- the deploy: who asked, the commit and the compare link, the change summary with **every closer-review line and its
  reason**, and the groups below it, as its own page shows them (read with `approvals.get`). One difference: the deploy's
  own page folds the lines an approved plan already covers, while here those that need closer review stand open too.

Nothing is ticked when the page opens, whatever link led there, and there is no "select all". An item that arrives later
appears unticked. An item whose digest changed loses its tick. The button says what it will do: "Approve 3: 2 secrets
and 1 deploy with 2 lines for closer review".

**What one press does.** The page posts the existing decision of each ticked item, one after another, each with the
digests it showed: secrets and variables first, oldest first, the deploy last. That order keeps the deploy's lease and
its publication from getting in the way of the writes, and lets the deploy start with the values just approved.

**What the person reads afterwards.** Every item shows its own result in place: done; first approval recorded, a second
person decides; not done, with Control's reason (out of date, expired, decided by somebody else, the environment is
deploying); or not sent. An item that fails does not stop the others. When an answer does not arrive, the page stops
sending, reads that item again, and marks the rest as not sent; they still wait.

**Refusing** stays per item, with its confirmation. There is no "refuse all ticked".

An older deploy's own page gains one line: "A newer deploy of this environment waits. Approving that one drops this one."

Step 1 adds no Control procedure, no column and no permission.

### Step 2: the command line asks for several values at once

```bash
fabrika control apps secrets put --app=<id> --env=<name> --from-json < values.json
fabrika control apps variables put --app=<id> --env=<name> --from-json < values.json
```

stdin holds one JSON object, `{ "NAME": "value" }`. The command checks the whole object before it sends anything, then
makes one write per entry, exactly as today. On a protected environment that is one approval request per value. The
person gets **one link**, to the environment's page; the agent prints it once, with each name and fingerprint.

So it is one ask and one page, but not one row. One row with many values would have one digest, one state and one audit
record: a value that changed meanwhile would sink the others, and refusing one would refuse all. Where the provider
keeps the secrets, each is a separate write there, so one state could not say that three of five landed.

- **The link.** The create answer and the `approval_requested` error gain one optional field, `environmentUrl`. The
  command line reads that error's data past keys it does not know. An older Control does not send the field, and a newer
  command line then prints each request's own link.
- **Exit codes.** 75 when at least one value waits and none failed, as for a single write. When one fails, the command
  prints which were asked for and which were not, and fails.
- **`--wait`** follows every request and succeeds only when all executed.
- **`--not-secret`** is refused with `--from-json`: it vouches for one value the caller checked.

### Step 3, only on demand: one passkey for several items

By default only `credentials` (and `agent-write`, which has no waiting item) takes a passkey, so steps 1 and 2 cover the
default settings. A team that sets `stepUp: webauthn` on `secrets`, `variables` or `deploy-request` keeps one
confirmation per item. To change that, Control needs a call that takes the whole list: it issues one challenge bound to
the digest of the exact list (kind, id, decision and digests of each item), verifies it once, and then decides each item
as today. This is a new way to decide, so it needs its own security review.

## Security

- **Every item in full.** The page renders each item open, with the components of its own page.
- **Closer-review lines are never hidden.** They stand open in the deploy's block, and the button counts them.
- **An audit record per item.** Each decision is the existing call, which writes its own records under the person.
- **The approval binds what was shown.** Each call posts the digests shown. Control compares them, and compares a
  request's before-state and a deploy's classification again before anything changes.
- **One failure stays alone.** There is no shared transaction; each item answers its own state.
- **No new power for a key or a device grant.** Both decision calls refuse anything but a person in the console, and
  they do not change.
- **No standing or future approval.** Only ids and digests on the page can be sent; a later item is never ticked.

The new risk is attention: one press now approves several things. Hence nothing starts ticked, there is no "select all",
the page holds one environment, and the kinds with the widest effect keep their own page. An agent can still place a
request among others the person expects. The page names who asked for each item and marks the agent's text.

## Rollout

No migration, environment variable, generated file or provider state changes. An existing installation gets the page and
the new field with its upgrade, and requests that already wait appear on the page.

## Tests

- **Which items can be ticked**, a table over every kind and state above, with an unknown kind not tickable.
- **The press**, against a fake Control: order; a `stale` answer reported as not done though the call succeeded; a 409,
  a 410 and a lost answer; a changed digest clears the tick; an item that arrives later is not sent.
- **Control**, on both databases: two secrets of one environment approved in a row both execute; a secret changed between
  asking and approving goes `stale` alone; each approval leaves its own audit records.
- **Rendering**: every closer-review line of a deploy is visible with nothing expanded.
- **Browser** (`tests/browser/`): two secrets and a deploy approved with one press, at phone and desktop width.
- **Command line**: a refused object sends nothing; a partial failure names both halves; an older Control's answer.

## Order

1. **Step 1.** The smallest useful step: it turns the three approvals into one for whatever already waits, whoever asked
   and with whatever client, and Control does not change. It includes the line on an older deploy's page.
2. **Step 2.** Its link needs the page of step 1. Alone it would only save typing.
3. **Step 3** when a team that asks for a passkey on these categories needs it.

Collapsing deploys needs no step of its own.

## Open questions

1. **Should the deploy go ahead when a ticked secret before it was not done?** Recommended: no. The page does not send
   the deploy, says why, and it keeps waiting; the person can approve it alone. Secrets and variables never hold each
   other back.
2. **Is it right to leave registry writes and data operations out?** Recommended: yes for step 1. Add a kind later
   when it turns out to wait together with others often.
3. **Should a secret or variable request survive a publication?** Today a deploy that publishes while the request waits
   puts it out of date through `generation`, and the agent asks again, though neither the value nor the protection
   changed. Binding the protection revision instead would avoid that. Recommended: decide it separately, since it changes
   what an approval binds.

## Alternatives considered

- **One Control call that decides a list.** Not for step 1: the writes reach a provider, so the list could not be atomic
  anyway, and the call would be a second way to decide beside the two that exist. Step 3 is the reason to add it.
- **Tick rows in the Approvals list.** Rejected: a row shows one sentence, so a person would approve without the
  fingerprint or the closer-review lines in view.
- **Approve everything one agent asks for in the next hour.** Rejected in ADR-0083 already: it approves what nobody has
  seen.
- **Retire an older deploy as soon as a newer one waits.** Rejected: see above, a refusal of the newer one would leave
  nothing.
