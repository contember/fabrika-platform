---
id: 0113
title: An installation holds every application to its data jurisdiction
status: accepted
date: 2026-12-26
---

# 0113: An installation holds every application to its data jurisdiction

## Context

An operator who promises that data stays in the EU has nothing in Fabrika to lean on today. On Cloudflare the platform
creates every resource without a jurisdiction. The only related setting, `FABRIKA_CLOUDFLARE_LOCATION_HINT`, is a
_location hint_: Cloudflare calls it best effort, and it says where a thing is created, not where it must stay.

Cloudflare has a real mechanism, the **jurisdiction** (`eu`, `us`, `fedramp`), and four of its properties shape this
decision:

- **It is chosen at creation and never changes.** So an existing resource is replaced, not converted
  ([D1](https://developers.cloudflare.com/d1/configuration/data-location/),
  [R2](https://developers.cloudflare.com/r2/reference/data-location/),
  [Queues](https://developers.cloudflare.com/queues/configuration/data-location/),
  [Workflows](https://developers.cloudflare.com/workflows/reference/data-location/)).
- **A Durable Object's jurisdiction is part of its id.** The same name in the `eu` subnamespace is a _different_
  object ([data location](https://developers.cloudflare.com/durable-objects/reference/data-location/)). Switching a
  running application to `eu` without a move gives it a new, empty database.
- **A Durable Object's jurisdiction is chosen in code**, by `env.NAMESPACE.jurisdiction('eu')`. A Worker's
  configuration has no field for it, so a check of the generated configuration cannot see it.
- **It covers the store, not the path to it.** Workers may reach a restricted resource from anywhere, and logs, KV and
  code are outside it.

Statements about a provider below link its documentation, read on 2026-12-26. What the documentation does not say is
listed under [Assumptions](#assumptions-to-check-before-the-implementation-relies-on-them).

## Decision

**An installation may state one data jurisdiction. While it does, the platform creates and binds storage only inside
it, and refuses the deploy that would do otherwise. The only way around is an exception a person wrote down.** The
first version knows one value, `eu`.

Three choices shape the rest:

- **The scope is storage and where the database runs.** An operator may then promise "data is stored in the EU". It may
  not promise "everything is processed only in the EU": section 2 lists what stays outside.
- **Existing storage outside needs an exception with a reason and an end date.** After that date the deploy is refused.
- **The first delivery holds what is new and lists what is old.** It moves nothing. Section 5 describes the move of an
  application environment, delivered after it.

### 1. The setting

The installation's own repository, the one `fabrika platform init` generates, gets one file:

```json
{
	"jurisdiction": "eu",
	"exceptions": [
		{
			"resource": "r2_bucket:prod-notes-files",
			"reason": "Created before the setting; moves in the January window",
			"by": "the operator's name",
			"until": "2027-01-31"
		}
	]
}
```

- `data-jurisdiction.json` is a file and not a variable, because a file has a history: who allowed what, when, and who
  reviewed it.
- **A new installation on Cloudflare states `eu`.** `init` writes the file for an installation whose GitHub
  Environment holds nothing yet, unless `--data-jurisdiction=none` declines it. Moving data in later costs a move for each store; leaving `eu` costs one line.
  An existing installation is never given the file unasked, because its stores lie outside and every deploy would be
  refused. There `--data-jurisdiction=eu` writes it.
- **`init` proposes two exceptions with it,** each with a reason and an end a year away: `workers-logs`, and
  `email:<provider>` when mail is configured. Without the first the logs would be off, and faults hard to find. It says
  plainly that these logs may lie outside the EU, and shows both before anything is pushed.
- An application cannot write it, and neither can an agent that works in an application's repository or the console.
- Every stage of the installation's workflow reads it. Control's stage bakes it into Control's bundle, as the proxy's
  manifest is, because a Worker variable holds only
  [5 KB](https://developers.cloudflare.com/workers/platform/limits/). Control hands it to every application deploy.
- **It fails closed.** An unknown value, an unknown field, or an exception that names nothing the platform knows fails
  the stage or the deploy that meets it.
- **An exception carries a reason, an author and an end date.** All three are required. From 30 days before the date
  every deploy that needs it and the console warn. After it, the deploy is refused. Extending it is one reviewed commit, so an urgent
  fix is not stuck behind a move.
- **The end of `workers-logs` only warns.** After its date every deploy and the console go on warning, nothing is refused
  and the logs stay on. Every deploy needs this exception, so a refusal could hold up an urgent fix a year later, just
  when logs are needed. The price is that logs may lie outside past the date, for as long as nobody acts on the warning.
  Only a commit that deletes the exception turns them off, at each Worker's next deploy. Files, databases, mail and every
  other kind stay refused.
- **It cannot disappear silently.** Each platform Worker (IAM, Operations, the runner, Control) carries the value as
  `FABRIKA_DATA_JURISDICTION`. A stage reads it from the Worker it is about to replace, and refuses to deploy without
  the file when that Worker has one. Ending it takes an explicit `"jurisdiction": null`. The file then stays and the
  Workers carry `none`, because the stores inside have to be found there afterwards.
- **It may change later.** Turning it on moves nothing: what lies outside is then a violation, which needs a move or an
  exception. Turning it off moves nothing either.
- While it is set it replaces the location hint for new resources. A hint cannot widen it.

**It is shown** in the console's settings and by `fabrika platform jurisdiction`: the value, each exception with its
reason, author and end, and every resource with where Cloudflare says it is. An environment that relies on an exception
says so on its own page.

### 2. What each kind of storage is held to on Cloudflare

"Held" means created with the jurisdiction, checked on every deploy, and refused otherwise.

| Kind                                                                                                                 | What Cloudflare offers                                                                                                                                                                                                                                                                                                                                                                                        | With `eu` stated                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Durable Object and its SQLite: the application's data, jobs, cache, realtime                                         | Jurisdiction. The object [runs and stores](https://developers.cloudflare.com/durable-objects/reference/data-location/) only inside                                                                                                                                                                                                                                                                            | **Held**                                                                                                                                 |
| D1: Control, IAM, Operations, an application's own                                                                   | Jurisdiction, [read replicas included](https://developers.cloudflare.com/d1/configuration/data-location/)                                                                                                                                                                                                                                                                                                     | **Held**                                                                                                                                 |
| R2: files, backups, exports, run logs, mail content, payloads                                                        | Jurisdiction for [stored objects](https://developers.cloudflare.com/r2/reference/data-location/). The binding, the REST header and the S3 host each name it                                                                                                                                                                                                                                                   | **Held**                                                                                                                                 |
| Queues, with their dead-letter queues                                                                                | Jurisdiction for [messages](https://developers.cloudflare.com/queues/configuration/data-location/). A dead-letter queue must share it. Consumers may run anywhere                                                                                                                                                                                                                                             | **Held**                                                                                                                                 |
| Workflows                                                                                                            | [Jurisdiction](https://developers.cloudflare.com/workflows/reference/data-location/). Their settings are stored outside                                                                                                                                                                                                                                                                                       | **Held** where a release still allows them. The generated entry refuses them already                                                     |
| Containers: the runner (checkout, database exports on its disk), a private service                                   | A [placement constraint](https://developers.cloudflare.com/containers/concepts/placement/#jurisdictional-constraints) `eu` on the container application, under the `default` scheduling policy both use today. It means the regions EEUR and WEUR. Images and snapshots are not covered                                                                                                                       | **Held**: the platform writes the constraint, and the object that starts the container is in `eu`. Images hold code, so they are allowed |
| KV                                                                                                                   | [None](https://developers.cloudflare.com/data-localization/compatibility/). Stored centrally, [cached worldwide](https://developers.cloudflare.com/kv/concepts/how-kv-works/)                                                                                                                                                                                                                                 | **Refused** for an application without an exception. The platform's deploy state stays: it holds resource names and ids                  |
| Data center's cache (Cache API): copies of a run's snapshot and classification, and of a pull request check's result | None                                                                                                                                                                                                                                                                                                                                                                                                          | **Off**: Control keeps those copies in its isolate's memory only                                                                         |
| Workers Logs and traces                                                                                              | Only the account-wide [Customer Metadata Boundary](https://developers.cloudflare.com/data-localization/metadata-boundary/), an [Enterprise add-on](https://developers.cloudflare.com/data-localization/). Without it [logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) and [traces](https://developers.cloudflare.com/workers/observability/traces/) may be stored worldwide | Logs: **exception** `workers-logs`, without which the platform turns them off. Traces: **off**, with no exception                        |
| E-mail                                                                                                               | No statement found for [Cloudflare's Email Service](https://developers.cloudflare.com/email-service/). Another provider's location is that provider's                                                                                                                                                                                                                                                         | **Exception** `email:<provider>`, without which a configured mail transport is refused. The copy the platform stores is R2, so held      |
| Workers AI, AI Gateway, Vectorize, Analytics Engine                                                                  | [Not supported or not guaranteed](https://developers.cloudflare.com/data-localization/compatibility/)                                                                                                                                                                                                                                                                                                         | **Refused**. The configuration allowlist (`CONFIG_KEYS`) admits none of them today, and a later one arrives refused                      |
| Postgres through Hyperdrive                                                                                          | The pool sits [near the database](https://developers.cloudflare.com/hyperdrive/concepts/how-hyperdrive-works/), and no jurisdiction is documented. The database is the operator's                                                                                                                                                                                                                             | **Exception** `postgres:<app>@<env>`, whose reason names the database's region. Fabrika cannot verify it                                 |

Traces have no exception because a trace stores the bound values of the object's SQL statements, which is the data itself.

**The platform is held first.** Control, IAM, Operations and the runner obey the same file through the same check. An
application inside the boundary whose backups or mail lie outside it would be a false promise.

**What `eu` does not promise.** The console and the operator's documentation say this in the same words:

- **Processing at the edge.** TLS ends, and the proxy and application Worker run, in the data centre nearest the
  visitor. Keeping that inside takes
  [Regional Services](https://developers.cloudflare.com/data-localization/regional-services/), also Enterprise.
- **Object ids and metadata.** An object's id is
  [logged outside](https://developers.cloudflare.com/durable-objects/reference/data-location/) for billing and
  debugging.
- **Code, secrets and static files** are
  [deployed worldwide](https://developers.cloudflare.com/data-localization/how-to/workers/).
- **What an application sends elsewhere itself**, such as a call to an outside API.
- **Who may be compelled to hand data over.** A jurisdiction is about place, not about the provider's owner.

### 3. Where it is enforced

Three places. An application cannot ask for a jurisdiction, and one written in its configuration is refused.

1. **The generated configuration.** The deployer writes the jurisdiction into every resource it creates, and into the
   configuration entries that have a field for it: R2, workflows and containers. A queue's entry has none, and D1's
   matters only when wrangler creates the database, so those two are held by the resource and by place 2.
   `assertGeneration` and `assertGeneratedConfigs` (`bounds.ts`) refuse a resource or entry without it, and a kind that
   has none. `resourceOptions` (`isolated-deploy.ts`) keeps refusing it as an authored option.
2. **What already exists.** A new check in `provision-resources`, before any resource or migration, asks Cloudflare for
   the jurisdiction of **every** resource the run binds. `assertResourcesOwned` (`resource-ownership.ts`) is not
   enough: it skips what oblaka's state records and the platform's files bucket, which is exactly where old resources
   are. A resource outside and without an exception refuses the deploy. A read that fails refuses it too.
3. **Where the object is asked for.** Control records the jurisdiction of the environment's objects beside its
   object pointer and sends it with the deploy. It is one for the whole environment: only a move would need one per object. The framework asks for the object through `jurisdiction('eu')`, an unknown value throws,
   and the object refuses to start when its own
   [`ctx.id.jurisdiction`](https://developers.cloudflare.com/durable-objects/api/id/) is not the expected one. This
   covers `FabrikaApplication`, `FabrikaService`, `FabrikaLiveObject`, the jobs object of a Postgres application and the
   runner's own object.

One exception for the environment's objects (`durable_object:<app>@<env>`) covers all of them, the rehearsal's and the
originals of earlier side restores included.

**What this leaves open.** The first two places are the platform's own. The third is the framework's code, and it runs
inside the application's bundle. An application whose bundle goes around that code, or changes it, can open an object
outside, and the platform does not notice. The report says what the application's Worker is bound with, not where each
of its objects lies. So for Durable Objects the refusal guards against a mistake, an old framework and a wrong setting,
not against an application that means to avoid it. An operator who has to exclude that reviews the application's code.

A check from outside would close it: a Worker of the platform's reads the jurisdiction from the id of every object
Cloudflare lists. It is not part of the first delivery, for two reasons a trial showed (below). Only a Worker bound to the
application's own namespace can read the ids. The proxy would need that binding, and with it could reach the
application's data. And the list lags behind the writes, so a check right after a deploy could miss a new object.

**Older parts of the system:**

- **An older framework** ignores place 3 and asks for the object without a jurisdiction. A release gate read with
  `releaseFrom` refuses its deploy in two cases, naming the release to upgrade to:
  - The setting is on and the environment's object has no exception. The data would land outside. What runs keeps
    running. This is ADR-0062 rule 8: the operator turned the setting on, not an upgrade.
  - Control's record says the object **is** in a jurisdiction. This holds whatever the setting and the exceptions say,
    and for a rollback too: the older release would open a different, empty database.
- **The recorded jurisdiction is always sent**, also after the setting was turned off, because the object stays where it
  is.
- **An older platform** sends nothing, and the framework reads that as no jurisdiction. It cannot refuse to start,
  because that would stop an application which upgraded before its platform, on an installation that never heard of the
  setting. So **the platform of an installation in `eu` never goes back below 0.9.0-dev.114**, the first release that
  knows the setting. The installation's workflow refuses such a pin when the file is there. A
  workflow generated before that check does not, until `init` refreshes it, and the older release cannot be changed:
  - Its stages pass. The release ignores the file, binds the platform's buckets without the jurisdiction, and `wrangler deploy`
    creates each missing one: new, empty and outside. In the trial that made three, for run logs, copies of mail and
    Operations payloads, and the runner's container lost its constraint. The databases stay the ones in `eu`.
  - An application last deployed under `eu` is stopped only by accident: Control reads the access document of the last
    succeeded run and does not find it in the new bucket. The trial saw this, and no new version ran. Where the run log
    bucket lies outside under an exception, not even that stops it. An environment without such a run, a new one for
    example, gets through. All its data then lies outside. Had it an object in `eu`, the framework would be told of no
    jurisdiction and open a new, empty one. This part follows from the code and was not tried.
  - The way forward, also read from the code only, is, while the setting is in force, refused at each bucket the older
    release created, since one outside may hold data. It does: the databases in `eu` name objects in it by now. So its
    content moves into the bucket in `eu` before a person deletes it. An exception does not help, because the deploy
    state records the bucket in `eu`. An application that got through although its objects are recorded in `eu` is
    refused, and no supported step brings it back.
- **An older runner** drops job fields it does not know. The jurisdiction therefore travels in the approved access,
  which is parsed strictly, so an older runner refuses the job. `isolatedBuild` travels there for the same reason.
- **Local development** has no jurisdictions: workerd answers "Jurisdiction restrictions are not implemented" (tried
  with 1.20261129.1). A run on the developer's machine therefore sets nothing, and the framework never calls
  `jurisdiction()`. Tests use a double, and the proof is a deploy to a real test installation.

### 4. Other providers

The meaning is the same everywhere: **storage the platform creates, and its backups, lie inside the EU.** A provider
without a check refuses the file. It never ignores it.

| Provider     | Smallest check                                                                                                                                                                                                                                    | Refused in its first version                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Zerops       | The region is on a list of EU regions, for the project **and** for each Object Storage service, whose region [can differ](https://docs.zerops.io/llms-full.txt). The documentation names Prague (`prg1`), New York and Seattle                    | Any region but `prg1`. Where backups are kept is not documented, so they need an exception |
| AWS          | The region and both backup copy regions are on the list. [S3 objects do not leave their region](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html) by themselves                                                                 | A region or a backup copy outside                                                          |
| Azure        | The location is on the list. Storage and database backups are not [replicated to a paired region](https://learn.microsoft.com/en-us/azure/storage/common/storage-redundancy) outside                                                              | A location outside, and geo-redundancy whose pair is outside                               |
| Google Cloud | The region is on the list, and Cloud SQL's backup location is written explicitly. Fabrika's module sets none today, and the default is the [closest multi-region](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/backup-options) | A region outside, London and Zürich included                                               |
| Kubernetes   | None of its own. `@fabrika/kubernetes` creates no storage, so the cluster's provider decides                                                                                                                                                      | Nothing separate                                                                           |

Zerops comes second, because it is the other provider in use. AWS, Azure and Google Cloud refuse the file until each
gets its check, before its first production installation. Logs and e-mail need the same exceptions everywhere.

### 5. Moving what exists

Nothing moves by itself, and an upgrade never moves data. An application environment moves by one operation a person
starts, described first. The rest of the table records how the platform's own stores would move; no command does that.

**`fabrika env move-into-jurisdiction <app> <env>`** moves the environment's files bucket and its object together:

1. While the environment is open: create `<env>-<app>-files-eu` in the jurisdiction, look for an object that cannot be
   copied, and copy one for real.
2. Freeze the environment `read-only`, dump its object and rehearse the dump, copy every file and compare the copies.
3. Write `inspect` for the serving name into the new bucket, then deploy what runs now, bound to the new bucket and to
   objects in the jurisdiction. The order matters: an object with no published mode is open, and the object of the serving
   name in the jurisdiction is empty. No mode is published until the replaced version is surely gone, because either
   version could receive it.
4. Check that the object now reached holds no migration, load the dump into a new object there and compare it.
5. Deploy again with ordinary traffic going to that object, check that it does, and seal the old bucket.

- **The way back.** A move that stops before the deploy of step 5 is accepted deploys the environment back to its old
  object and bucket, which it only read. From that deploy on the new object may hold writes, so nothing goes back by itself
  and a recovery goes forward. Before that line a move with no progress for about an hour (twelve passes) goes back too;
  past it, it waits for the object to answer.
- **A deploy back that ended before it changed anything** is tried again by the move's next passes, twelve at most: the
  runner may have had no container for it, and the environment is closed meanwhile.
- **A deploy back that fails** leaves traffic on the empty object, which stays shut: until the move is recovered,
  maintenance may close the environment and may not open it, not even for reads.
- **The exceptions stay until the move is done**: a move starts only while exceptions let both the object and the old
  bucket lie outside, because the deploy back needs them. It asks for a day more than now, and again before the switch.
- **The bytes of the files go through Control's Worker**, whose place of processing the setting does not promise. A large
  object crosses in recorded steps of 64 MiB, so no pass has to carry it whole.
- A bucket left by a move that failed is deleted by a person before the next try.

| What                                | How                                                                                                                                                                       | Outage                                                                                   | Way back                                                      | What stays behind                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| Application's files bucket          | The operation above. A copy inside R2 cannot be used, because the [`eu` S3 host reaches only `eu` buckets](https://developers.cloudflare.com/r2/reference/data-location/) | Read-only for the copy and its check, closed from the switch until the new object serves | By itself, until the new object may hold writes               | The old bucket, sealed, until the erasure below      |
| Application's object                | The operation above, in the same window                                                                                                                                   | The same                                                                                 | The same                                                      | The old object in `inspect`, until the erasure below |
| Control's, IAM's and Operations' D1 | Export, import into a new database, compare, bind it                                                                                                                      | That plane is down. Without Control no deploys, without IAM no new sign-ins              | Bind the old database again. Writes since the switch are lost | The old database until a person deletes it           |
| Run logs, mail content, payloads    | A new bucket for new writes, a copy of the old one, reads from both until it is done                                                                                      | None                                                                                     | Bind the old bucket                                           | The old bucket until a person deletes it             |
| Queues                              | A new queue for producers. The old consumer stays until the old queue is empty                                                                                            | None                                                                                     | Point the producers back                                      | Nothing once it is empty                             |
| Runner's objects and containers     | Each run has its own object, so new runs start in `eu`. The constraint goes on the container application                                                                  | None                                                                                     | Remove the constraint                                         | Old objects hold a run's status only                 |

- **The files bucket and the object move in one window**, the bucket first, because the bucket holds the
  object's maintenance state and its dumps.
- **The old copy is still a copy outside.** An environment counts as moved only once the old object, bucket and
  database are gone. Until then the console shows what remains. Deleting is a separate, confirmed step, below. A side
  restore inside the jurisdiction still leaves its original in `inspect` for ever.
- A D1 database can be restored to any point of the past
  [30 days on the paid plan](https://developers.cloudflare.com/d1/reference/time-travel/). A deleted one can be
  [restored for 7 days](https://developers.cloudflare.com/api/d1/methods/undelete/).
- Cloudflare can restore an object to any point of the past
  [30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api).
  Whether that history survives emptying the object is not documented and was not tried, so a move counts as finished
  30 days after the last deletion.

**`fabrika env erase-originals <app> <env>`** deletes for good what a move left outside: every object the move found
there, emptied (`deleteAlarm`, then `deleteAll`, which is atomic), then the old bucket with every file and unfinished
upload, the old backups included. Alone it is a dry run; `--confirm=<digest>` starts the erasure of exactly what it showed.

- **What can never be undone.** Fabrika has no way to bring back an emptied object or a deleted bucket: R2 has no
  undelete. The move's own way back ended earlier, when the new object could hold writes; the erasure takes the old copy
  itself. What stays is the moved copy, its backups since the move, and the backups from before it, which the move copied
  into the new bucket, until they expire.
- **A person approves it with a passkey, always.** Nothing brings the deleted data back, so a session alone is not
  enough (what a passkey does not close: ADR-0050 §5). Nobody erases directly: a key, an agent and a person signed in to the console all get an approval request, on
  every environment, protected or not (`everyoneAsks`), and deciding it takes a passkey (`alwaysPasskey`, ADR-0083 §8).
  Under `data: refuse` a key's and an agent's request is refused like any other, the command's too. The digest covers the move, each object's ledger, tables, row counts and number of entries beside
  them, the key, size and etag of every object in the bucket, and which files the new bucket does not hold; anything
  that changed since starts nothing. An object's size in bytes is shown and not covered, since SQLite changes it alone.
- **One administrator can erase alone, unless the environment says otherwise.** By default the person who asked may
  approve, so one administrator with a passkey is enough. Where the environment wants two approvers for `data`, or someone
  other than the requester's person (`requesterMayApprove: false`), the erasure keeps that rule and one administrator alone
  cannot start it. Either a second person with `access.approve`, `data.manage` and a passkey decides, or the
  administrator first changes that setting, which is audited; the waiting request is judged by the settings at the
  decision. The erasure makes no exception of its own, which would let one person pass a rule that somebody set on
  purpose.
- **Proof before every pass, not only at the start.** The environment is open and no data operation holds it; the move
  settled and Control's record names the jurisdiction for both the object and the bucket; the running version binds the
  bucket the move filled; the serving object answers `open`; and a backup of that object succeeded after the move and has
  not expired. The plan also compares the old object with the move's own record: its ledger lies within the serving
  object's, and each table holds the count of rows the move's dump recorded. It compares counts and no content: the move
  compared every table's hash when it loaded that dump, and the old object is in `inspect` since. A check that fails
  deletes nothing: the erasure waits, says why, and goes on once it holds.
- **Both buckets are compared before every pass**, before the rows are touched too: each file by key and size, not by
  content, which the move compared by hash. The approval covers by name which files the new bucket lacks: the dry run
  lists all of them, the page the first 50. Any other one that it lacks later ends the erasure (`files_missing`), because
  the old file may be the last copy. The application
  deleting a file of its own ends it the same way, since Control cannot tell the two apart; a new plan then asks again.
  The platform's own objects (`__fabrika/`, the backups among them) are not compared. The pass deletes exactly the files
  it just listed. A file put into the old bucket after the approval ends the erasure (`bucket_changed`) and stays.
- **The current store cannot be reached.** The object step is answered only by an object whose own id lies outside the
  environment's jurisdiction; the ops channel of ordinary traffic refuses it. The bucket step takes only a name this
  environment's files bucket can have outside, never the one the application binds, and speaks only to the host of
  buckets in no jurisdiction, which does not serve one in `eu`.
- **It can stop in the middle.** The maintenance pass deletes in bounded steps and records each; Control dying or an
  answer lost leads to the same step again, and an emptied object or a deleted file reads as done. `--stop` ends it before
  the next step: the one under way, an object or up to 100 files, still finishes. An erasure that failed or was stopped is followed by a new one of what is left, with its own approval.
- **Shown, not refused:** an object the move never copied, because an earlier restore, import or rehearsal left it; files
  the new bucket does not hold, because the application deleted or replaced them since; and a newest backup of the moved
  copy with fewer rows than the old object. All are in the approval's warnings.
- **It belongs to its environment.** Deleting the environment deletes the erasure's record, so an approval never reaches a
  later environment of the same name.
- **Not covered:** the clone and the bucket of a move that failed, a bucket an earlier relocation to a location hint left,
  an environment that is no longer registered or was registered again since the move, a bucket of more than 50,000
  files (`too_many_files`), one with more files missing in the new bucket than a record can name, 1.5 MB of keys
  (`too_many_missing`), and the old objects of the platform's own classes: the live hub's may hold
  fingerprints of topics and ids of people, the private service's a time; neither holds a row of the application.
- It needs the application's framework to serve the operation `erase`: an older one answers the channel's uniform
  refusal, and the plan says to raise the pin. On a real account nothing of it has been tried yet.

### 6. The first delivery

Sections 1 to 3 on Cloudflare: the file, the refusal, the platform's own storage under the same file, the exceptions,
and the list of every resource with where it lies. An installation without the file deploys exactly as before.

Not in it: any move and any erasure (section 5 came later), the check of objects from outside the application (section 3), and the checks of the other
providers, which refuse the file until they have one. Everything old therefore stays where it is, under an exception, and so do the limits listed under "What `eu` does not promise".

## Consequences

- An operator can state one sentence about where data lies, and the platform either keeps it or names each exception.
- A deploy gets a few more reads, one per bound resource, and refuses when Cloudflare does not answer them.
- **oblaka-iac needs a `jurisdiction`** on D1, R2, queues and workflows: the creation request, the lookup of an
  existing bucket (an `eu` bucket is not in the default listing) and the generated entry. The pin rises everywhere at
  once.
- **Every direct R2 call needs the jurisdiction**: `files-relocation.ts`, `dump-bucket.ts`, `dump-uploads.ts`,
  `environment-remains.ts` and `resource-ownership.ts`. The dangerous one is `environment-remains.ts`: it would not see
  an `eu` bucket, answer that nothing remains, and let a first deploy change stored data without a restore point.
  `database-export.ts` asks with `jurisdiction=none` and would answer 404 for an object in `eu`.
- An `eu` installation cannot use a Cloudflare feature until that feature has a jurisdiction or an exception.
- **An existing Cloudflare installation** upgrades by raising `fabrika.ref`, and nothing changes for it, because it has
  no file, and re-running `init` adds none. To turn the setting on, the operator re-runs `init --data-jurisdiction=eu`. That writes the file and a
  workflow that also runs when only the file changes. Under an older workflow a file added by hand is read by the next run,
  but its push starts none. The console shows the setting only once Control has it. The report lists what lies outside, the
  operator writes the exceptions, and only then does the next deploy pass. The runner deploys before Control, as in
  every platform deploy.
- **The containers' `default` scheduling policy is
  [deprecated](https://developers.cloudflare.com/containers/configuration/scheduling-policy/).** Its successor `durable_object` follows the object's
  jurisdiction by itself, but an existing application
  [cannot switch](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-scheduling-policy/): it
  takes a new class and a new container application. That is separate work, and this decision does not wait for it.

### Assumptions to check before the implementation relies on them

- The point-in-time history of an object or a D1 database in `eu` is itself kept in `eu`. Not stated separately.
- A constraint added to an existing container application takes effect on its next start, and `eu` there (EEUR and WEUR)
  means EU member states only. The page calls it EU data residency and lists only the regions.
- R2's `CopyObject` cannot cross jurisdictions. Inferred from the S3 host's rule.
- A D1 export's temporary file: where it is kept is not documented.
- D1's jurisdiction together with the Customer Metadata Boundary: the
  [compatibility page](https://developers.cloudflare.com/data-localization/compatibility/) calls it unsupported, and
  D1's own page does not mention a limit.
- The hints `weur` and `eeur` are not documented as EU only. This decision treats them as outside.

### Settled by a trial on a real account

Throwaway Workers, databases and queues, 2026-12-26, since deleted:

- An object reads its own `ctx.id.jurisdiction` in the constructor and in a method: `eu`, or nothing without one.
- `idFromString(id).jurisdiction` works only through a binding to the id's own namespace. Through another namespace every
  id throws. So Control cannot read ids itself; only a Worker bound to the application's namespace can.
- A new object was not in the namespace's list two minutes after its first write. When it appears was not found out.
- Cloudflare reports the jurisdiction of a D1 database and of a queue, in the list too, and refuses a second D1
  database of one name whatever its jurisdiction.
- The export endpoint finds an object in `eu` by its name and jurisdiction. An export without a bookmark, taken within
  about a minute of the first write, was an empty database and not an error.

A throwaway installation of 0.9.0-dev.114 with `eu`, and two applications on it, the same day, since deleted:

- All of the platform's D1 databases, buckets and queues, an application's object with its files bucket and backups, and
  the object a restore created lay in `eu`, as Cloudflare itself reported. Workers logs and traces were off.
- Refused: a platform deploy without the file, an ended exception, an application on an older framework without an
  exception or with one for its object only, and an older framework over an object in `eu`.
- After `"jurisdiction": null` an application's next deploy kept its object and bucket in `eu`, and stating `eu` again
  needed no exception for the platform's own stores.
- Two buckets of one name can exist, one in `eu` and one in no jurisdiction: the older platform release above made them.
- Not tried: an application's own D1 database, queue, workflow or container, Postgres, sending mail, and a backup of the
  platform's own databases.

## Alternatives considered

- **Use the location hint.** Rejected: best effort, decided once, and no promise about staying.
- **A GitHub Environment variable, as the hint is.** Simpler to plumb. Rejected: it has no history, and an exception
  needs a reason, an author and an end.
- **Exceptions in the console.** Faster to write. Rejected: IAM and Operations deploy before Control can answer, and
  whoever deploys an application could then also excuse it.
- **Only warn.** Rejected: a warning nobody must act on is a hint. The end of `workers-logs` is the one exception, for the
  reason in section 1.
- **Refuse every old resource at once, without exceptions.** Rejected: turning the setting on would block every deploy
  of an existing installation, security fixes included, until everything moved.
- **Let each application state it.** Rejected: the operator makes the promise, and an application could forget it.
- **Wrap the object binding of older frameworks in a Worker of the platform's.** It would hold old releases without an
  upgrade. Rejected: the deploy uploads the application's bundle as it was built, and a second entry around it is one
  more thing that must never be wrong.
- **Require Regional Services and the Customer Metadata Boundary.** They close most of the remaining gaps. Rejected as a
  condition: both are Enterprise add-ons. An installation that has them can say so in the exception's reason.
