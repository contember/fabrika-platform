---
id: 0069
title: Control reaches an application environment's object
status: proposed
date: 2026-10-24
---

# 0069 — Control reaches an application environment's object

## Context

On Cloudflare an application environment runs in one Durable Object, which owns its SQLite database
([ADR-0065](0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)). Nothing outside the
object can read that database. Control deploys the environment but cannot see its size, its migration ledger, its
scheduler or its queues, cannot tell why a boot failed, and cannot stop writes while it takes a backup or restores one.
Backups, exports and recovery to an earlier time all need the same two things first: a way for Control to call the
object, and a way to stop the object writing and to know that it stopped.

The constraints:

- **The proxy is the only enforcement point and the only public route** ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md)).
  The application Worker has no route, and only its proxy Worker binds it
  ([ADR-0048](0048-bind-cloudflare-delivery-to-the-recorded-commit.md)). A new channel must enter through the proxy
  and must not add a second decision.
- **An application cannot declare a platform path.** The contract build refuses an authored path under `/__fabrika`.
  A channel for Control must be composed by the platform, not declared by the application.
- **The channel must work when the application does not.** Diagnosing a failed boot, or freezing a database before a
  repair, cannot depend on the application booting.
- **Point-in-time recovery rewinds the object's SQLite and its KV storage.** A maintenance state kept there would be
  rewound with the data it protects.
- **Control runs more than one instance, and a request it sent cannot be recalled.** Losing a lease stops a holder's
  next step, not a request already in flight.
- **Rows are tenant data.** An export or a row view of an environment shows every tenant's rows at once.
- **An installation upgrade changes no application** ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)
  rule 5). The channel is protocol between the platform and the application, so it must be additive and gated by the
  application's framework release.

## Decision

**Control reaches an environment's object over one platform-composed `/__fabrika/ops/*` row on the environment's own
domain. The object authenticates Control with an ops key before it boots, serves a metadata view of its state, and
holds a maintenance barrier that Control drives by generations it allocates.**

### 1. The channel

- **The row.** Platform composition adds one canonical `protocol` row to the application's manifest entry: a fixed
  id, the path `/__fabrika/ops/*`, the method `POST`, no callers, no requirement, no delegation, `application/json`
  admission, and the digest those fix. The constants live in `@fabrika/auth-core`. The application cannot declare it,
  and ADR-0022 rule 3 ("The ops row") admits exactly this row on an application table and no other `protocol` row.
- **The transport.** Control calls `https://<environment domain>/__fabrika/ops/...`. The proxy Worker serves that
  domain as a Cloudflare Custom Domain (`custom_domain: true`), and a Worker may fetch a Custom Domain on its own zone;
  it may not fetch an ordinary route there. The channel relies on the Custom Domain and never on a route.
- **No domain, no channel.** An environment without a domain has no ops channel, and so no inspection, maintenance or
  backups. It serves no one else either.
- **The ops key.** Each environment gets its own ops key, handled as ADR-0064 handles a transport key: Control issues
  it, seals it in its vault and keeps only its digest. The object holds digests only, in `FABRIKA_OPS_KEY_DIGESTS`, and
  only its own environment's. Control sends the key in `Authorization`, which a `protocol` row forwards, and only on
  the ops row.
- **Rotation.** A deploy at a gated release rotates the key once it is at least 15 days old. It writes both digests,
  the old and the new, and Control keeps calling with the old key until that deploy has reconciled; the next deploy
  drops the old digest. A digest has no clock expiry, so a failed deploy leaves the running version and the key
  Control holds for it usable.
- **Before boot.** After the hop secret that every forwarded request carries (ADR-0065 §4), the ops handler checks
  `X-Fabrika-Endpoint` against the row's fixed id and digest and the key against the digests. It compares the header
  directly and runs no planner over the contract. All of it is framework code that runs before the application boots.
- **Uniform answers inside the prefix.** A missing or wrong key, a wrong endpoint header, an unknown operation and a
  refused object name all get one answer: the same status, body and headers. Authentication runs before anything that
  depends on the request's detail. Outside the prefix the proxy answers as before, so the prefix itself is visible; only
  what lies inside it is not.
- **Object selection.** Ordinary traffic goes only to the object named by `FABRIKA_APPLICATION_OBJECT`. Every ops
  request names its target in the body field `object`, and the Worker accepts only a name listed in the comma-separated
  `FABRIKA_APPLICATION_OBJECTS` (1–16 names, the default among them), resolved in its own environment's namespace; a
  caller never names an object of another environment. A name matches `^[a-z][a-z0-9-]{0,62}$`, so it is safe in the
  state object's R2 key. Without either variable the object
  is named `application`, as today. A side restore, decided when it is built, moves `FABRIKA_APPLICATION_OBJECT` to a
  clone and lists both names.
- **The wire.** The prefix, the row's constants, the request and answer shapes and the variable names live in
  `@fabrika/auth-core`, which already owns the application-to-platform wire.

**Why this is not a second enforcement decision.** The proxy decides an ops request with its one decision: it selects
the composed row like any other, with no fall-through, and a `protocol` row reads no credential, mints no token and
forwards the request. The object's key check is a receiver authenticating its caller on a `protocol` row, as IAM
authenticates its `/admin/*` bearer and as a platform receiver verifies its transport key
([ADR-0064](0064-applications-reach-the-platform-over-a-receiver-verified-transport-key.md)). It resolves no principal
and reads no policy. Control's own check of the caller's grant (§2) is **authorization**. Control is not a principal of
the application: no grant of the application reaches every tenant's rows, and the read must work before the
application can boot.

**Invariant: an ops request reaches only framework code, and ordinary dispatch never receives the ops key.** The ops
handler never dispatches to the contract, and Control sends the key on no other row.

### 2. The view

Inspection is pulled live over the channel; nothing is ingested. It reads the object's storage without booting the
application, so an environment whose boot fails can still be inspected and put into maintenance. It covers:

- the database size and row counts per table, each capped at 100 000 (a full count bills every row read);
- the migration ledger and the framework release;
- the scheduler: its wakes, the current alarm, the last alarm's lag;
- job leases: the last runs and their outcomes;
- queue tables: waiting, due-now and dead counts;
- file states and webhook claims, as counts per state;
- the current bookmark and the oldest restorable time;
- the maintenance mode and generation, the last boot failure, and the backups.

**The view is an allowlisted projection:** counts, sizes, timestamps, identifiers the platform or the contract names
(tables, jobs, webhooks, file kinds, objects, operations, backups) and status codes. Filenames, payloads, row values and
application error text (a boot failure's message and stack, a job's error) are content, returned only to a caller that
holds `data.content.read`. The ops wire's answer shapes, Control's RPC results and backup downloads keep the same
boundary: `data.read` lists backups, and only `data.content.read` downloads one.

A pending-work tracker for staging, which lists what keeps an object awake, is switched on per object over the same
channel, in memory, and is off again after an eviction. It needs no variable.

Control authorizes three actions, each scoped by application and environment unless stated:

| Action              | Allows                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `data.read`         | the projection: sizes, counts, state, the backup list; the names of the environments it is held at |
| `data.content.read` | row contents, exports and backup downloads of every tenant, content fields. Global grant only      |
| `data.manage`       | maintenance transitions, backups, restores, and recovery of an interrupted operation               |

**Invariant: content is for the installation's operators.** `data.content.read` is checked as a global grant, like
`mail.content.read`, so an application owner's grant scoped to the application never carries it.

Each operation is a row in Control's `app_env_data_operations`, beside `runs`: its id, environment, kind, the
generations it reserved, step, target, bookmarks, actor and timestamps. Each is audited and runs under the
environment's deploy lock.

### 3. The maintenance barrier

The modes:

| Mode        | The object admits                                                                                               |
| ----------- | --------------------------------------------------------------------------------------------------------------- |
| `open`      | everything                                                                                                      |
| `read-only` | reads and ops requests; a writing endpoint answers 503 with `Retry-After`; no job, kick, alarm or repair writes |
| `closed`    | ops requests only; no job, kick, alarm or repair writes (the Worker still serves static requests, below)        |
| `inspect`   | ops requests only, and the application never boots: no migrations, no alarm, no jobs (statics as in `closed`)   |

**Static requests are served in every mode.** On Cloudflare the Worker answers the SPA and link mounts' files, browser
config, caller document and install files itself
([ADR-0065](0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) §9), without asking the
object for its mode: they read no data, write nothing, and neither wake nor boot the object, so no mode has anything
of theirs to hold back, and on Bun, which has no barrier, they are served in every mode too. The barrier still guards
every invocation: in `closed` and `inspect`, and while a boot fails, a person sees the application's shell and each of
its calls answers 503 with `Retry-After`. That includes an environment without `FABRIKA_PROXY_SECRET`, whose object
admits nothing: its statics are still served, which exposes nothing, because only the proxy's service binding reaches
the Worker (ADR-0022 rule 1). A static request the Worker does not serve itself, because one of its checks
refused it, reaches the object, which in those modes answers 503 instead of the refusal (a missing token answers 503,
not 401).

In `read-only` and `closed` an alarm that fires runs no work and writes nothing; scheduler repair runs when the object
opens. `inspect` is for an object that must stay frozen: the original after a side restore, which must never boot
again.

**Generations.** Control allocates every generation from a counter per environment in its own database, atomically,
and records it on the operation before it sends the request. A generation never comes from the application's database,
which a restore can rewind. Every mutating ops request carries the generation it acts under, and the object refuses
one that is not its current published generation.

**Authority and copies.** Control's operation record is the authority. The object's durable copy is an R2 object per
object name, `__fabrika/ops/<object>.json`, in the environment's bucket. It is never in SQLite or KV, because
point-in-time recovery rewinds both. The object keeps its mode, its generation and whether R2 holds them: **pending**
until a put succeeds, **published** after.

**A transition** is `POST /__fabrika/ops/state { mode, generation }`. The object runs one transition at a time; the
next waits for it.

1. A generation below the current one is refused, and so is an equal generation with another mode: after
   authentication the answer is 409 naming the published generation and mode, so Control can reconcile. An equal
   generation with the same mode is a retry: a pending state repeats the put of step 3, then the drain runs again.
2. A restricting transition switches the in-memory mode before any await, as pending. From that instant the object
   admits no new invocation of a class the mode forbids. An opening transition leaves memory as it is.
3. The object writes R2 by a put conditioned on the version it last read or wrote. On success the state is published,
   and an opening transition now switches memory. On failure the call fails and memory keeps the more restrictive
   mode. On a conflict the object reads R2 again: a higher generation there is adopted as published and the request
   is refused as stale; otherwise it puts again against the version it read.
4. **The drain.** The object counts its in-flight invocations per class: requests (including those still authorizing
   or uploading), webhooks, kicks, job runs and framework jobs. It awaits their settlement, not only the end of their
   frames, within a bound: 25 s for handlers, plus the job abort grace. The stop controller covers every run.
5. **The acknowledgement** comes only once the state is published and the drain is over, with the count of anything
   still running past the bound. Control records the transition as complete only on this acknowledgement.

**The write fence.** Every invocation captures the generation when it is admitted. The enclosure's commit and every
framework write path (admission rows, the webhook claim, an upload's pending row, job leases and fenced transactions,
claims) check the mode and the generation inside their own transaction, and roll back on a mismatch. The object runs
one transaction at a time, so no write slips in between the check and its commit.

**Invariant: no write admitted under an older generation commits after a restrictive transition.** The fence covers
the database. Effects outside it can outlive the drain: bytes an upload already wrote to R2, and calls a handler or a
job made to another system. The acknowledgement reports what still ran; it never claims those effects were undone.

**Upload bytes after a rollback.** A request's multipart files are staged before the handler's transaction opens, so
each pending row commits on its own before the first byte and is the upload's cleanup intent: the fence that rolls back
the handler does not roll it back, and the sweep removes the bytes later, while the object is open, sparing every key a
row references or a backup within its retention may restore. A commit the fence refuses releases the files the
request staged at once. A `ctx.files.put` inside a writing handler has no such intent on Cloudflare: everything the
object writes while the handler's transaction is open joins that transaction, so its pending row rolls back with it.
Its bytes get the best-effort release only, and an eviction in the middle of the handler leaves them unreferenced in
the bucket, costing storage and exposing nothing ([backlog 236](../backlog/236-an-in-handler-upload-leaves-bytes-after-an-eviction.md)).

**Cold starts.** A cold instance reads its R2 state. An absent object, a definite not-found, means `open`. Any other
failure is never read as absence: the instance answers 503 to every request, ops requests included, and the next
request retries the read without waiting for an eviction. Pending migrations then depend on the mode:

| Mode                  | A cold start with a pending migration                                                                |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `open`                | records the bookmark, migrates in one transaction, then boots (the migrating boot below)             |
| `read-only`, `closed` | neither migrates nor boots; ordinary requests answer 503 with `Retry-After`; ops requests are served |
| `inspect`             | never migrates and never boots                                                                       |

A cold start's ordinary event or alarm reads more beside the state, so it waits for the slowest read rather than the sum
of them: the migration record (below) and, for an ordinary event, IAM's key set for its first token verification (an
alarm's first verification, of a job's workload token, comes after the boot and fetches it then). Both are reads only,
and nothing uses them before the state allowed the boot; an event the state refuses uses neither. A read that failed is
no answer: the boot reads the record again and the verification calls IAM again, so neither turns into a refusal or an
admission of its own. The record read stands for the boot's own read only when that boot is the first the instance
starts after it, no ops request was under way when it started, and none started in between. Only the object writes its
record, in a boot or in an ops request (`migrate`, a restore's verify), so such a read holds what the boot would have
read. The boot takes that read only when it has answered by the time the boot enters `blockConcurrencyWhile`, and reads
again otherwise: workerd delivers the answer of an I/O started outside a critical section only after the section ends,
so a boot that awaited it inside would hold the object until workerd resets it after 30 s. Nor does the boot wait for
the read before it enters: a restricting transition could then be acknowledged before a boot that the state allowed in
`open` migrates. A key set read ahead serves only the first verification within 10 s; the verifier's own cache and
rotation rules then apply to it as to any other. The instance's concurrent verifications share its call under way, and
only its own: in workerd a call another instance's event started may never settle in this one.

**The migrating boot.** A cold start in `open` that finds a pending migration, at a release that records the
migration bookmark, does all of it inside the `blockConcurrencyWhile` that holds every other event back:

1. It runs every boot check that does not read the migrated schema: the module, the contract digest, the variables,
   the bindings, the handlers.
2. It reads `getCurrentBookmark()` and writes the **migration record**, `__fabrika/ops/<object>.migration.json` in the
   environment's bucket, by a put conditioned on the version it read: a new record id (UUIDv7), the id of the Worker
   version that writes it (Cloudflare's version metadata; `null` where the binding is absent, as in a local run, and
   such a record is never rewound), the bookmark, the ledger digest it starts from, the pending files of both bundles
   as `(bundle, file, checksum)`, and the time. A failed put migrates nothing: the event answers 503, `migrate` answers
   `migration_failed` with `record_unwritable`, and the next event tries again. This is the only put that
   `record_unwritable` names.
3. It applies every pending file of both bundles, the framework's then the application's, with their ledger rows, in
   one `transactionSync` that ends with `PRAGMA foreign_key_check`; a row it returns rolls the whole set back. A
   failure leaves the ledger the boot started from. A transaction past the 30 s bound is not cut short: it commits,
   and the object resets before step 4.
4. It records the outcome in the record: `committed` with the bookmark after the commit, or `rolled_back`.
5. It boots, and records `booted` before it admits its first ordinary event.

A put after step 3 (the outcome, a reconciled outcome, `booted`) never reports `record_unwritable` and never migrates
again: the ledger already holds the outcome. When it fails, the instance admits no ordinary event, answers 503, and
the next event repeats the put. Every put after step 2 names the record id and is conditioned on the version it read;
on a conflict the instance reads the record again, and when the id is another, it drops its update and starts the boot
over.

Every boot at a gated release does step 5, migrating or not: one that finds a record without `booted`, and not
`rewound` (ADR-0070 §9), writes it before its first ordinary event. So a record without `booted` proves that no gated
version served since the migration committed, and a release before the gate cannot rewind the object (ADR-0070 §9).

**A record without an outcome** is reconciled before anything else, before a boot plans a migration or replaces the
record. The boot looks in the ledger for the record's own `(bundle, file, checksum)` rows only, not for the files its
own code bundles, and ignores rows the record does not name. The transaction is atomic, so:

- none of them: `rolled_back`;
- every one, with its checksum: `committed`, with the current bookmark. That bookmark is the one at reconciliation,
  not proof that nothing wrote since the commit; the rewind target stays the record's bookmark from before the
  transaction;
- some of them, or one with another checksum: `diverged`. Only a release before the gate, which commits each file on
  its own, leaves that. A `diverged` record is never rewound, and the boot goes on by the ledger's ordinary rules.

A record is replaced, by a later migrating boot under a new id, only once it has an outcome.

The record lives in R2 for the reason the mode does: point-in-time recovery rewinds SQLite and KV. Nothing writes
between the bookmark and the transaction, because no other event runs, so a rewind to that bookmark loses no write the
old version committed. A migrating boot must fit the 30 s that `blockConcurrencyWhile` allows. One that does not still
commits, but its reset fails every event it held back, so a data change that does not fit is a schema migration plus a
backfill job, over two deploys.

**The record names the Worker version that wrote it**, and only that version may rewind to it (ADR-0070 §9). Every
upload makes a new version: a deploy of any commit or release, and also a secret or variable change, such as
`wrangler secret put` or Control's write of a re-issued workload key. So once anything uploads after the migration,
the record cannot be rewound. That fails safe: the object refuses the rewind, and the operation takes the branch for a
record it cannot rewind (below).

**No deployment of an earlier version, and no gradual deployment.** The guard compares version ids, so it cannot tell
an object that ran the record's version all along from one that ran another version and came back to it. An object
comes back to an earlier version id through any deployment that names one: a rollback (`wrangler rollback`, the
dashboard), `wrangler versions deploy <id>`, or the steps of a gradual deployment, which assigns each object one of
its versions and may move it between them as the split changes. A version before the gate could serve writes in
between without writing `booted`. The rule therefore rests on the platform's own deploys: every one uploads a new
version and deploys it alone (`wrangler deploy`), and the platform never deploys an earlier version or a split. The one
deployment of an existing version is a rollback deploy's immediate code update (below): it deploys again, alone, the
version that deploy uploaded, which already serves all traffic, before anything else may deploy the environment (the
lease, or an unsettled run, excludes every other deploy and key write). No object returns to an earlier version
through it. An application Worker is never deployed gradually. A deployment made outside the platform while an operation runs is
outside this guarantee.

**The migrating deploy.** A deploy that brings a pending migration to a candidate that records the bookmark runs as a
`migrate` operation under the deploy lease and restricts nothing: the old version serves, writes included, until the
new one has migrated. The operation runs its own deploy, then sends `POST /__fabrika/ops/migrate { generation }` at
the published generation. In `open` that request starts the boot or awaits the one under way, and the object answers
the ledger and the migration record. Workload key rotation takes the same lease, so it uploads no version while the
operation runs.

**Which version answers.** Cloudflare updates an active object's code deferred: the old instance keeps accepting
requests, ops requests included, until it hibernates or `max_delay` passes. Cloudflare's default is 300 s and has
changed before, so every application deploy names its own: deferred at `APPLICATION_CODE_UPDATE_DELAY_S` (300 s), and
the runner reports the delay it deployed with (`codeUpdateDelaySeconds`). Control waits from the reported delay; a run
that reports none (an older runner, or a run another invocation settled) is waited for as 300 s. An answer from
an object that booted and whose ledger lacks the candidate's files therefore comes from the old version still running.
It is never a rollback. Control asks again until an answer holds every candidate file with its checksum, or until
`max_delay` plus a margin has passed. Only the new version answers `migration_failed` (422), with its record's outcome
(`rolled_back`, or `committed` without `booted`) or `record_unwritable`, and only that answer is a failure.
Past the deadline with no answer from the new version, the run fails as `migration_unconfirmed`, with nothing
restricted, and the console says to read the view. A rollback deploy (below) is not left to the deferred update: the
failed version's instance answers every request with an error until it is replaced, so Control marks the deploy as a
rollback (`ProviderDeployInput.rollback`) and, once the runner succeeded, deploys the version the application Worker
serves again with `code_update_strategy: immediate`, which resets its objects onto it at once; a successor that
settles the rollback's run makes the same call. That call is best effort and bounded at 30 s; when it fails, times out
or is never made (a run settled with no provider answer), the deferred update still arrives within `max_delay`. Either way Control waits, to the same
deadline, for an `ok` answer from another Worker version than the failing one. Both `migrate` answers name
the version that answers (`version`, optional on the wire), because the failing version retries its boot and may still
succeed, a `record_unwritable` once the bucket recovers. An `ok` from the failing version itself means it served after
all while the redeploy ran: Control publishes `closed` for an operator. Without a known version it waits to the
deadline and does the same. The run's status is the migration's: it succeeds only when the new version answered.

**When it fails**, the operation recovers on its own, under the same lease:

- **`rolled_back`, or `record_unwritable`.** Nothing migrated. Control redeploys the last succeeded run's commit, which
  boots over the schema it knows. The failed version retries its boot until it is replaced, and a retry may commit
  while the object is open, its `ok` lost. So once the redeployed commit answers, Control publishes the object `inspect`,
  which stops every later migrating boot, and reads its ledger: only when it holds none of the files the failed run
  brought does Control open the object again. A file found is the failed version recovering, and closes the object for
  an operator; a ledger that does not answer proves nothing, and the object waits in `inspect` for the next pass to read
  it again.
- **`committed`, never `booted`.** Control publishes the object `inspect` and rewinds it in place to the record's
  bookmark (ADR-0070 §9), so the old code meets exactly its own schema. It then redeploys the last succeeded run's
  commit, keeps the object `inspect` to the deadline counted from that deploy, since the failed version's instance
  would migrate again on its next boot, reads the ledger there as above, and opens the object at a new generation. That deadline is the reported
  `max_delay` plus a margin, or only `REPLACED_VERSION_DEADLINE_S` (30 s) when the deploy's provider confirmed that nothing runs the
  failed version any more (`replacedRunning`: Cloudflare accepted the immediate code update). Only the invocation that
  made the deploy can confirm it; a successor that finds the rollback settled, a run settled by `reconcile`, and a
  failed or timed-out code update all wait the full deadline. The rewind is a step before the redeploy, and an operation never
  returns to it once the redeploy has started. Control asks for it only within the operation whose `migrate` answered
  the record; the object's guards decide whether it may.
- **A record it cannot rewind.** The object refuses the rewind before anything is armed (another version runs, or the
  record has no version), or the record names no version or bookmark, so Control does not ask. A `committed`, never-`booted` migration without a `dataLoss` line then gets the redeploy
  alone: the runner tolerates a ledger ahead of the code. With a `dataLoss` line, or when the redeployed commit does
  not answer `ok` by the deadline, Control publishes the object `closed`, and the run fails as `migration_failed` for
  an operator to fix forward. Nothing is rewound, so no write is lost.
- **`committed` and `booted` before any recovery started.** There is nothing to recover: the run succeeded. A version
  that boots only once a rollback deploy started is the failed version recovering, which `check` closes for an operator
  (above). A migration found wrong later is undone by a side restore to the record's bookmark (ADR-0070 §9).

An operation that stops before it opened the object, at a rewind left unconfirmed, a rollback deploy that failed or a
rollback that did not answer, leaves it `inspect` or `closed` for an operator. Every such state has a way out through a
recovery (below): roll back and open when the data holds nothing of the migration, otherwise open, after which a deploy
fixes forward.

**The read-only migration phase.** A candidate whose release serves the barrier but does not record the bookmark keeps
the earlier phase: `read-only`, a consistent backup and its rehearsal, the operation's own deploy, `migrate` under that
generation (the only writes the fence admits in a restricted mode), then `open` at a new generation. Its `migrate`
answer is read by the same version rule. A backup or a rehearsal that records no progress over 12 maintenance passes,
about an hour, is opened past as an `open` recovery does (`no_progress`): the deploy it belonged to has already failed.

**Leases.** An operation holds the environment's deploy lease. Each step it records and each deploy it starts checks
first that the lease is still its own; a lost lease stops the operation at its next check. Control refuses a deploy of
an environment whose mode is not `open`, except the deploy that the operation holding the lease runs itself. A deploy
that finds a backup still running waits for it instead, pending, for at most 20 minutes: a backup spans maintenance
passes and leaves the lease free between them, and a push that arrives then would otherwise be lost. The maintenance
pass drives a backup to its end without a person. A running restore, recovery or migration may wait for a person's
recovery, so a deploy that finds one is refused at once, as is one after an operation that failed or left the
environment `read-only` or `closed`.

**A successor fences its predecessor.** An operation resumed after its holder died, and the recovery operation below,
first reserve a generation above every generation reserved for the environment, publish it in the mode the record
requires, and wait for its acknowledgement. Only then do they continue. A request the predecessor sent earlier and
that arrives later carries a lower generation and is refused.

**Recovery.** An operator with `data.manage` starts a recovery operation for an environment whose operation is stuck.
It takes a fresh lease, reads the record and the object's published state, publishes a fresh generation in `closed`,
and then, as the operator chooses, resumes the interrupted operation from its recorded step or opens the object at a
new generation. Only a running operation resumes; a failed one is opened past. The request that asks drives the
recovery, except one that resumes a restore or a relocation: their deploys and dumps outlast a request, so that one is
only recorded, and the maintenance pass drives it, as it drives the operation itself. The pass also carries on a
recovery whose request ended before it did, from its recorded step, under the lease it acquires; nothing else would,
since the operation under it is no longer the environment's newest.

**Roll back and open** is the third choice, and the one way out of a failed bookmark migration whose data holds
nothing of it: the object is rewound, its migration rolled back in its own transaction or never wrote its record, or
its run never deployed; and never once the failed version answered `ok` after all, since it then migrated. It recovers the migration under any recoveries that stopped on it, and only the environment's
newest one. The recovery publishes `inspect` at its fresh generation instead of `closed`. An `arm` still outstanding is
settled there first, as before any open (ADR-0070 §9); when `verify` finds the sentinel, the object still holds the
migration, and the recovery fails for an `open` recovery instead. It then makes a fresh rollback deploy of the last
succeeded run, never resuming one that failed, under the same deploy-request and approval exception as the
operation's own rollback; keeps the object `inspect` to the deadline counted from that deploy's success (30 s when
the provider confirmed the replacement, as above); reads the ledger under that fence, as above, and fails for an `open`
recovery when it holds a file of the migration, which then has no roll back and open any more (a ledger that does not
answer leaves it to the next pass, still `inspect`; a successor finding it recorded at `open` by an older release reads
the ledger under `inspect` before it opens); and
opens it at a new generation. It never sends an `arm`. Its settled rollback lets a rewound object open, by any path, as the
operation's own does. A committed migration that is not rewound, and a failed version that answered `ok` after all or whose migration was
found in the ledger, have no such recovery:
the object stays `closed` until an operator opens it with a recovery and deploys a fix, which the open environment then
accepts.

**The fault matrix.** What each fault must lead to:

| Fault                                                                  | Required outcome                                                                                      |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| The answer to a transition is lost                                     | Control retries the same generation and mode; the object, already published, drains again and answers |
| The R2 put fails, then Control retries the same generation             | The state is still pending; the retry puts again and acknowledges only after the put succeeds         |
| The R2 put fails, and the instance is evicted before the retry         | The next instance reads the older mode from R2; the retry is a full transition for it                 |
| The conditional put conflicts                                          | The object reads R2; it adopts a higher generation and refuses, or puts again against the new version |
| The R2 put fails while opening                                         | Memory stays restrictive; the call fails; Control retries                                             |
| A transition with a lower generation, or equal with another mode       | Refused; the current state stays                                                                      |
| R2 is unreadable at a cold start                                       | 503 to every request, ops included; the next request retries the read                                 |
| A write admitted before the switch tries to commit after it            | The fence sees another generation and rolls the transaction back                                      |
| An upload is in flight at the switch                                   | It counts in the drain; its staged row is the cleanup intent the sweep removes the bytes by           |
| A handler's `ctx.files.put` is rolled back by the fence                | Its files are released at once; an eviction before that leaves the bytes unreferenced (backlog 236)   |
| A handler or job runs past the drain bound                             | The acknowledgement counts it; its writes are fenced; its external effects are reported, not undone   |
| An alarm fires in `read-only` or `closed`                              | It runs nothing and writes nothing                                                                    |
| A webhook arrives while not `open`                                     | 503; the sender retries                                                                               |
| A restricted cold start finds a pending migration                      | The application does not boot until the operation's migrate request                                   |
| The migration record cannot be written                                 | Nothing migrates; `migrate` answers `record_unwritable`; Control redeploys the last succeeded commit  |
| The `migrate` answer comes from the old version                        | Its ledger lacks the candidate's files; Control asks again until the new version answers              |
| The migration rolls back                                               | The ledger is unchanged; Control redeploys the last succeeded commit                                  |
| The migration runs past 30 s                                           | It commits and the object resets; the next boot records `committed` from the ledger                   |
| A reconciled ledger holds some of the record's rows                    | `diverged`: the record is never rewound; the boot goes on by the ledger's rules                       |
| The put of the outcome or of `booted` fails                            | Nothing is admitted; 503; the next event repeats the put and migrates nothing again                   |
| A put after step 2 conflicts with a record of another id               | The instance drops its update and starts the boot over                                                |
| The migration commits and the new version does not boot                | The in-place rewind, then the redeploy                                                                |
| A version was uploaded after the migration (a deploy, a secret)        | The rewind is refused; "A record it cannot rewind" above                                              |
| A deployment outside the platform brings back an earlier version       | Outside the guarantee: the platform deploys only new versions, never a split                          |
| The redeployed commit does not answer `ok` by the deadline             | Control publishes `closed`; the run fails as `migration_failed`, for an operator                      |
| A migrate request carries a generation that is not the published one   | Refused                                                                                               |
| Control dies mid-operation                                             | The environment stays in its published mode; a successor fences and resumes from the recorded step    |
| Two Control instances drive one environment                            | Only the lease holder records progress; at the object the higher published generation wins            |
| A request from a former lease holder arrives after the successor's ack | Refused: its generation is below the published one                                                    |
| The operation loses its lease                                          | It stops at its next check; the environment stays published until a successor or recovery fences it   |
| A deploy is requested while not `open`                                 | Refused, unless it is the deploy of the operation that holds the lease                                |
| A deploy is requested while a backup runs                              | It waits, pending, until the backup ends (at most 20 minutes), then deploys or is refused as above    |
| A backup's object stops answering while a deploy waits                 | The deploy stays pending for the full 20 minutes, with no run log yet, then is refused naming it      |
| The application fails to boot                                          | Ops requests are still served: the view is read, a transition is accepted                             |
| An `inspect` object receives ordinary traffic                          | Refused; the application does not boot                                                                |
| A static request arrives while not `open`                              | The Worker serves it; the object is neither reached nor booted                                        |
| A wrong key or header, an unknown operation, a refused object name     | One answer for all, inside the prefix                                                                 |

## Consequences

- Control can inspect an environment, freeze it and know that it is frozen. Backups, exports, an importer and a side
  restore build on this channel and this barrier; each is decided where it is built.
- Every framework write path carries a fence check, and every invocation is counted. A new write path that skips the
  fence breaks the barrier's invariant. An application migration runs only at a cold start in `open`, or in the
  read-only migration phase of a release that does not record the bookmark.
- A migrating deploy restricts nothing. Ordinary events wait for the migration, at most about 30 s, instead of getting
  503 for the length of a backup. Control's run may wait up to `max_delay` for the new version to take over; its own
  requests keep the old instance awake, so the switch can take the whole 300 s the platform pins.
- Upload quiescence covers a request's staged files; a put inside a writing handler relies on the best-effort
  release, so an eviction mid-handler can leave unreferenced bytes until backlog 236 lands.
- Maintenance depends on R2's availability at a cold start: an environment whose bucket cannot be read answers 503,
  even to Control, until it can.
- An environment without a domain cannot be inspected, frozen or backed up.
- An application owner sees the projection but never content. An installation operator holds `data.content.read`
  globally, which covers every environment of every application.
- `/__fabrika/ops/` joins the reserved paths on every application host; an application route there never runs.
  `__fabrika/` is reserved in the environment's bucket, and the build refuses a file kind of that name.
- The transport is proven only on a live account: a deployed smoke test calls from Control through the Custom Domain,
  the proxy Worker's `APP` binding and the Worker to the object.
- The channel and the barrier are Cloudflare-only: on Zerops an application has no object, and nothing changes.
- **Rollout.** The channel ships in framework 0.9.0, gated by `servesOps`, which equals `runsInObject`. The barrier
  (`state`, `migrate`) is gated apart, by `servesDataOperations` from `0.9.0-dev.5`: the prereleases published before it
  answer both 501, and a deploy of one never needs them. The migrating boot and its record are gated by
  `recordsMigrationBookmark`, which holds from the framework release that ships them; the gate is the candidate's
  release, because the new version is the one that takes the bookmark. A candidate before it gets the read-only phase.
  The release step asserts the gate: `release:validate` refuses a release at or above the gate whose framework source
  lacks the migrating boot, and a gate that names a release already tagged without it, so the gate never names a
  release that shipped without the boot.
  - **Generated files.** No installation file changes. The application Worker's config, with the variables and the
    handler, and its proxy Worker, with the row, are generated by the environment's next deploy at a gated release.
    From `recordsMigrationBookmark` the application Worker's config also binds Cloudflare's version metadata, which
    the record names.
    `platform upgrade` alone changes no application (ADR-0062 rule 5), and the console says to redeploy to enable it.
  - **Environment variables.** That deploy writes `FABRIKA_OPS_KEY_DIGESTS`, `FABRIKA_APPLICATION_OBJECT` and
    `FABRIKA_APPLICATION_OBJECTS`. An environment on an older pin gets neither the row nor the variables, also on its
    next unchanged deploy, and a deploy after a downgrade removes them (`deleteStaleSecrets`).
  - **Provider state.** An existing object has no R2 state object and reads as `open`. It has no migration record
    until its first migrating boot at a gated release, which writes one. Without the object variables
    it keeps the name `application`. Control's `app_env_data_operations` table and its generation counter arrive
    through Control's own migrations on upgrade and start empty.
  - **Floating pins.** None.

## Alternatives considered

- **A platform route for every environment.** An environment without a domain would still get a channel, and backups.
  Rejected: such an environment serves no one, and a second public address per environment would sit beside the one
  route ADR-0022 gives the proxy. An environment that needs backups gets a domain.
- **Application owners read row contents.** It would let an owner debug their own data without an operator.
  Rejected: an environment's rows are every tenant's rows, and an export shows all of them at once. Owners get the
  metadata projection.
- **The maintenance state in the object's own SQLite.** One store, no R2 dependency at a cold start. Rejected:
  point-in-time recovery rewinds SQLite and KV, so a restore would rewind the mode that protects it, and could reopen a
  database that must stay frozen. R2 is not rewound; the price is failing closed when it cannot be read.
- **Control calls the object over a service binding.** No public request, no domain needed. Rejected: the application
  Worker is reachable only through its proxy's binding, and a second binding would be a second way in beside the proxy
  ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md) rule 1,
  [ADR-0048](0048-bind-cloudflare-delivery-to-the-recorded-commit.md)). Control's bindings are also static in its
  committed `wrangler.jsonc`, so each new environment would need a Control redeploy.
- **Fencing by the lease alone.** Simpler: the lease already excludes a second deploy. Rejected: a lease stops its
  holder's next step, not a request already sent, so only a generation the object compares can refuse a late request.
- **A read-only window before every migration**, for a consistent backup, as the earlier phase did. Rejected for a
  release that records the bookmark: the window protected only the dump's consistency, which grows with the database,
  while old and new code never touch one object together and the cold start migrates before the new code serves. The
  bookmark names the same point without a freeze, and one transaction removes the partial ledger that a failure left
  when each file committed on its own.
- **The old version applies the new migrations before the deploy**, sent over the ops channel. The old version would
  serve while the schema changes. Rejected: every migration would have to suit the old code, which a `dataLoss`
  migration never does, and the protocol would be new.
- **`code_update_strategy: immediate` on every deploy**, so the new version takes over at once and Control waits for
  nothing. Rejected: it resets an active object with requests in flight; the deferred default gives them time to
  finish, and the wait is bounded. A rollback deploy takes it: the failed version it replaces serves no request, so
  the reset interrupts nothing that would succeed, and the deferred wait is minutes of errors.
