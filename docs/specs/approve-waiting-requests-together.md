# Approve waiting requests together

**Summary.** A person opens one page for an application environment, reads every secret and variable that waits there,
ticks the ones they agree with and approves them with one press. The deploy that needs them stays on its own page, linked
at the end. Each item is still decided on its own: its own digest, its own conditional write, its own audit record, its
own outcome.

**Size.** Step 1 M, step 2 S to M, step 3 L and only on demand.

**Depends on.** Nothing. **Changes when it ships.** [ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md)
§5 and §8.

## Problem

On a protected environment every write of a secret or a variable by an agent, and every deploy it asks for, is an item
with a page of its own ([ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md) §8). Two secrets
and the deploy that needs them are three links, three pages and three approvals. A person who approves one release in
many small pieces starts to press Approve without reading, which is the fatigue ADR-0050 set out to avoid.

With step 1 it is two confirmations, however many secrets and variables there are: one for the values, one for the deploy.

## What the code does today

- A request's decision posts its id and input digest (`approvals.requests.decide`,
  `packages/control/src/approval/requests/api.ts`). It is one conditional write and one audit record.
- An approved request executes in the same call, under the environment's lease. Before it acts, Control reads the
  before-state again and closes the request `stale` when it moved (`requests/execute.ts`). That call **succeeds** and
  answers the request in the state it reached: `executed`, but also `stale`, `failed` or `unknown`, or `pending` still
  when it recorded the first of two approvals. A caller must read the state, not only the absence of an error.
- A secret or a variable request binds the environment's `generation` and the stored value or its version. Writing a
  secret or a variable does not advance `generation`, so approving one leaves the others valid. A publication, an
  `apps.environments.put` and a protection change do advance it, so each puts every waiting secret and variable request
  of the environment out of date, those of the all-environments layer (`*`) included.
- Two requests for the same secret both bind the value stored now. Approving either puts the other out of date.
- `approvals.requests.list` answers each request in full, fingerprint included, to a reader who may carry it out. To a
  reader with `access.approve` alone it hides the value and the fingerprint, and approving answers 403.
- `approvals.requests.list` answers only what the caller may decide. A request of `*` takes `access.approve` at every
  protected environment, so an approver of one environment does not see it.

### Do waiting deploys collapse into the newest?

Partly, and only at the decision. While several deploys of one environment wait, **all of them stay in the list**.
Approving one fails every older one in the same write, with `superseded_by` (`packages/control/src/db/runs.ts`); a
success does the same. Refusing one, or giving the first of two approvals, retires nothing. This is right and stays:
if a newer deploy retired the older ones just by waiting, refusing it would leave nothing to approve.

The newest deploy's page holds the whole change, because each deploy is compared with what the environment publishes,
not with the deploy before it. So approving the newest alone is enough, and step 1 links only to that one.

## Design

### Step 1: secrets and variables of one environment on one page

`/approvals/environments/:app/:env` in the console. The Approvals page links to it wherever a secret or a variable waits
together with something else, and a secret or variable request's own page links to it too, since that is the link an agent
hands over. Requests of the all-environments layer have a page of their own (`*`), since they reach other environments.

**What may be ticked.** Chosen by the request's `kind`, never by its category: `apps.secrets.put`, `vault.set`,
`vault.rotate` and `apps.variables.put`. The category would not do: rotating the token signing key has the category
`secrets` too. A kind this list does not name can never be ticked, so a kind added later stays on its own page until
somebody adds it here. Even one of these four has no checkbox when:

- **the person does not see all of it.** Approving a secret takes `secret.manage` at the application and a variable
  `app.manage`; without it the value is hidden and Control refuses the approval. When the console could not read what the
  person may use, it offers no checkbox either;
- **a newer request for the same secret or variable waits**, a delete included. The older one would write the older value
  and put the newer one out of date;
- **it takes a passkey**: an assertion is bound to one decision (ADR-0050 §5). Step 3 is about these;
- **this person may not approve it**: they asked and may not approve their own, nobody may (a service key asked), or they
  gave the first of two approvals;
- **Control cannot describe it**, or its deadline has passed.

The page says which of these it is and links to the request's own page.

**What the request names.** A request gains one optional field, `target: { type, name }`, which its kind sets: the secret
or the variable it writes or deletes. Today the name stands only in the description, which is text for people, partly the
agent's own. Matching the label of a fact would tie a safety rule to wording: one reworded label and two requests for one
secret would both look like the newest. With a field, a request without it cannot be ticked.

**What is shown.** Every request that can be ticked stands open, in the same component as its own page: who asked and
through what, the name, the value's length and fingerprint (or before → after for a variable), its warnings and its
deadline. **Nothing on the page is folded.** What cannot be ticked is one line each: its one-sentence summary, why it has
no checkbox, and a link to its page. The deploy's changes are not on this page, neither folded nor summed up.

Nothing is ticked when the page opens, whatever link led there, and there is no "select all". A request that arrives later
appears unticked. One that can no longer be ticked loses its tick for good. One that takes two approvals loses its tick
when another person gives the first, because the press would now carry it out; it holds the deploy back until the person
ticks it again or refuses it. The button says what it does: "Approve 3: 2 secrets, 1 variable".

**What one press does.** The page posts the existing decision of each ticked request, one after another, each with the
digest it showed. They do not depend on each other, so one that fails does not stop the rest. When an answer does not
arrive, the page stops sending, reads that request again, and says of the rest that they were not sent.

**What the person reads afterwards.** Each request shows its own result in place, read from its state: done; first
approval recorded, a second person decides; still waiting, with Control's reason; out of date, failed, or the outcome not
known yet; or not sent. Those that still wait keep their tick, so pressing Approve again is the retry. One that ended out
of date or failed is closed for good: the agent has to ask again, and the page says so.

**The deploy.** The last section links to the newest waiting deploy's own page. The link stands there only while no tick is
outstanding and **every request approved on this page came back `executed`**. A deploy that publishes puts what still waits
out of date, so before that the section says what holds it back and what to do: retry, wait for the second person, or have
the agent ask again. A later request for the same secret that was executed takes the place of one that failed. The page
remembers this while it is open. Opened again, it knows only what still waits, and the warning below covers that. The
deploy stays on the Approvals page throughout: the page guides the order and does not enforce it.

**What was not ticked.** Before the link, the page names every request that still waits at this environment and in the
all-environments layer, but not one a newer request replaces, and says that a deploy that publishes puts waiting secrets
and variables out of date. This is a
warning: the person may mean to leave them. The page of `*` ends with links to the environments where something waits.

**Refusing** stays per request, with its confirmation. There is no "refuse all ticked".

Step 1 adds no procedure, no column and no permission: one optional field in an answer, and a page.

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
default settings. A team that sets `stepUp: webauthn` on `secrets` or `variables` keeps one confirmation per item. To
change that, Control needs a call that takes the whole list: it issues one challenge bound to the digest of the exact list
(kind, id, decision and digest of each item), verifies it once, and then decides each item as today. This is a new way to
decide, so it needs its own security review.

### Later, if two confirmations are still too many

The newest deploy could be ticked on the same page, decided last. Its whole change would then have to stand open there,
every closer-review line with its reason, and the page would have to read it with `approvals.get`.

An older deploy's own page could say that a newer one waits: today only the newer one's page says that it drops the older.

## Security

- **Every item in full.** A request that can be ticked stands open, in the component of its own page.
- **Nobody ticks what they cannot see whole.** The page asks what Control asks, and Control asks again.
- **An audit record per item.** Each decision is the existing call, which writes its own records under the person.
- **The approval binds what was shown.** Each call posts the digest shown. Control compares it, and compares the
  before-state again before anything changes.
- **One failure stays alone.** There is no shared transaction; each request answers its own state.
- **No new power for a key or a device grant.** The decision call refuses anything but a person in the console, and it does
  not change.
- **No standing or future approval.** Only ids and digests on the page can be sent; a later request is never ticked.
- **Closer-review lines** are a deploy's, and a deploy is decided on its own page, which does not change.

The new risk is attention: one press now approves several things. Hence nothing starts ticked, there is no "select all",
the page holds one environment, and everything but values keeps its own page. An agent can still place a request among
others the person expects. The page names who asked for each one and marks the agent's text.

## Rollout

No migration, environment variable, generated file or provider state changes. An existing installation gets the page and
the field with its upgrade. The field is read from the stored input, so requests that already wait have it too.

## Tests

- **Which requests can be ticked**, a table over the kinds and reasons above, with an unknown kind, a token key rotation, a
  delete and a request without `target` never tickable.
- **The press**, against a fake Control: only what is ticked is sent, with the digest shown; a `stale` answer is not done
  though the call succeeded; a refusal does not stop the rest; a lost answer does.
- **The deploy's link**: withheld for each state but `executed`, and the warning about what was not ticked, `*` included.
- **Control**, on both databases: every kind names its target the same way; two secrets approved in a row both execute; a
  secret changed between asking and approving goes `stale` alone.
- **Command line** (step 2): a refused object sends nothing; a partial failure names both halves; an older Control's answer.

## Decided

1. **A deploy waits for the secrets ticked before it.** In the wide sense: "not done" is every state but `executed`.
2. **Registry writes, data operations and deletes are left out** of what can be ticked. Add a kind when it turns out to
   wait together with others often.
3. **Whether a secret or variable request should survive a publication is decided separately.** Today `generation` puts it
   out of date, though neither the value nor the protection changed. Binding the protection revision alone is too weak:
   `generation` also covers the environment's provider and its target, so an approved secret could go elsewhere. Whatever
   replaces it has to bind the target.

## Alternatives considered

- **One Control call that decides a list.** Not for step 1: the writes reach a provider, so the list could not be atomic
  anyway, and the call would be a second way to decide. Step 3 is the reason to add it.
- **Tick rows in the Approvals list.** Rejected: a row shows one sentence, so a person would approve without the
  fingerprint in view.
- **Approve everything one agent asks for in the next hour.** Rejected in ADR-0083 already: it approves what nobody has
  seen.
- **Retire an older deploy as soon as a newer one waits.** Rejected: see above, a refusal of the newer one would leave
  nothing.
