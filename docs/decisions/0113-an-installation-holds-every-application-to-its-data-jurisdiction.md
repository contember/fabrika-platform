---
id: 0113
title: An installation holds every application to its data jurisdiction
status: proposed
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
  reviewed it. `init --data-jurisdiction=eu` writes it.
- An application cannot write it, and neither can an agent that works in an application's repository or the console.
- Every stage of the installation's workflow reads it. Control's stage puts it on Control's Worker as
  `FABRIKA_DATA_JURISDICTION`, and Control hands it to every application deploy. A Worker variable holds
  [5 KB](https://developers.cloudflare.com/workers/platform/limits/), so a larger file fails the stage.
- **It fails closed.** An unknown value, an unknown field, an exception that names nothing the platform knows, or an
  exception past its `until` fails the stage or the deploy that meets it.
- **It cannot disappear silently.** A stage whose component already runs with a jurisdiction refuses to deploy without
  the file. Ending it takes an explicit `"jurisdiction": null`.
- **It may change later.** Turning it on moves nothing: what lies outside is then a violation, which needs a move or an
  exception. Turning it off moves nothing either.
- While it is set it replaces the location hint for new resources. A hint cannot widen it.

**It is shown** in the console's settings and by `fabrika platform jurisdiction`: the value, each exception with its
reason, author and end, and every resource with where Cloudflare says it is. An environment that relies on an exception
says so on its own page.

### 2. What each kind of storage is held to on Cloudflare

"Held" means created with the jurisdiction, checked on every deploy, and refused otherwise.

| Kind                                                                               | What Cloudflare offers                                                                                                                                                                                                                                                                                                          | With `eu` stated                                                                                                    |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Durable Object and its SQLite: the application's data, jobs, cache, realtime       | Jurisdiction. The object [runs and stores](https://developers.cloudflare.com/durable-objects/reference/data-location/) only inside                                                                                                                                                                                              | **Held**                                                                                                            |
| D1: Control, IAM, Operations, an application's own                                 | Jurisdiction, [read replicas included](https://developers.cloudflare.com/d1/configuration/data-location/)                                                                                                                                                                                                                       | **Held**                                                                                                            |
| R2: files, backups, exports, run logs, mail content, payloads                      | Jurisdiction for [stored objects](https://developers.cloudflare.com/r2/reference/data-location/). The binding, the REST header and the S3 host each name it                                                                                                                                                                     | **Held**                                                                                                            |
| Queues, with their dead-letter queues                                              | Jurisdiction for [messages](https://developers.cloudflare.com/queues/configuration/data-location/). A dead-letter queue must share it. Consumers may run anywhere                                                                                                                                                               | **Held**                                                                                                            |
| Workflows                                                                          | [Jurisdiction](https://developers.cloudflare.com/workflows/reference/data-location/). Their settings are stored outside                                                                                                                                                                                                         | **Held** where a release still allows them. The generated entry refuses them already                                |
| Containers: the runner (checkout, database exports on its disk), a private service | Placement [follows the object's jurisdiction](https://developers.cloudflare.com/containers/concepts/placement/) under the `durable_object` scheduling policy. Images and snapshots are not covered                                                                                                                              | **Held**: the object is in `eu` and the platform writes the policy. Images hold code, so they are allowed           |
| KV                                                                                 | [None](https://developers.cloudflare.com/data-localization/compatibility/). Stored centrally, [cached worldwide](https://developers.cloudflare.com/kv/concepts/how-kv-works/)                                                                                                                                                   | **Refused** for an application. The platform's deploy state stays: it holds resource names and ids                  |
| Workers Logs and traces                                                            | Only the account-wide [Customer Metadata Boundary](https://developers.cloudflare.com/data-localization/metadata-boundary/), an [Enterprise add-on](https://developers.cloudflare.com/data-localization/). Without it they [may be stored worldwide](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) | **Exception** `workers-logs`, and `traces` separately. Without them the platform turns them off                     |
| E-mail                                                                             | No statement found for [Cloudflare's Email Service](https://developers.cloudflare.com/email-service/). Another provider's location is that provider's                                                                                                                                                                           | **Exception** `email:<provider>`. Stored mail content is R2, so held                                                |
| Workers AI, AI Gateway, Vectorize, Analytics Engine                                | [Not supported or not guaranteed](https://developers.cloudflare.com/data-localization/compatibility/)                                                                                                                                                                                                                           | **Refused**. The configuration allowlist (`CONFIG_KEYS`) admits none of them today, and a later one arrives refused |
| Postgres through Hyperdrive                                                        | The pool sits [near the database](https://developers.cloudflare.com/hyperdrive/concepts/how-hyperdrive-works/), and no jurisdiction is documented. The database is the operator's                                                                                                                                               | **Exception** `postgres:<app>@<env>`, whose reason names the database's region. Fabrika cannot verify it            |

A traces exception deserves thought: a trace stores the bound values of the object's SQL statements.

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

Four places, all of them the platform's. An application cannot ask for a jurisdiction, and one written in its
configuration is refused.

1. **The generated configuration.** The deployer writes the jurisdiction into every D1, R2, queue and workflow entry.
   `assertGeneration` and `assertGeneratedConfigs` (`bounds.ts`) refuse an entry without it and a kind that has none.
   `resourceOptions` (`isolated-deploy.ts`) keeps refusing it as an authored option.
2. **What already exists.** A new check in `provision-resources`, before any resource or migration, asks Cloudflare for
   the jurisdiction of **every** resource the run binds. `assertResourcesOwned` (`resource-ownership.ts`) is not
   enough: it skips what oblaka's state records and the platform's files bucket, which is exactly where old resources
   are. A resource outside and without an exception refuses the deploy. A read that fails refuses it too.
3. **Where the object is asked for.** Control records the jurisdiction of each object beside its object pointer and
   sends it with the deploy. The framework asks for the object through `jurisdiction('eu')`, an unknown value throws,
   and the object refuses to start when its own
   [`ctx.id.jurisdiction`](https://developers.cloudflare.com/durable-objects/api/id/) is not the expected one. This
   covers `FabrikaApplication`, `FabrikaService`, the jobs object of a Postgres application and the runner's own object.
4. **After the deploy, from outside the application.** Place 3 runs in the application's bundle, so Control does not
   take its word. For each listed object it calls the
   [export endpoint](https://developers.cloudflare.com/durable-objects/observability/export-database/) with
   `jurisdiction=none`. It must answer 404: no data under that name outside. Any other answer marks the environment as
   violating and refuses its next deploy. The call starts an export only when there is a violation, and that export is
   dropped unread.

The first three stop a mistake before it happens. The fourth only reports one, and only under the names Control knows.
Code that asks for an object of another name in its own namespace is not refused. The namespace's object list shows
that such an object holds data, but the documentation gives no way to read a jurisdiction from a listed id, so the
report shows it as unknown.

**Older parts of the system:**

- **An older framework** ignores place 3, so its data would land outside. A release gate read with `releaseFrom`
  refuses its deploy while the setting is on, naming the release to upgrade to, unless the environment's object has an
  exception. What runs keeps running. This is ADR-0062 rule 8: the operator turned the setting on, not an upgrade.
- **An older runner** drops job fields it does not know. The jurisdiction therefore travels in the approved access,
  which is parsed strictly, so an older runner refuses the job. `isolatedBuild` travels there for the same reason.
- **Local development** has no jurisdictions: workerd answers "Jurisdiction restrictions are not implemented" (tried
  with 1.20261129.1). The local composition never sets it, tests use a double, and the proof is a deploy to a real test
  installation.

### 4. Other providers

The meaning is the same everywhere: **storage the platform creates, and its backups, lie inside the EU.** A provider
without a check refuses the file. It never ignores it.

| Provider     | Smallest check                                                                                                                                                                                                                                    | Refused in its first version                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Zerops       | The region is on a list of EU regions. Its [documentation](https://docs.zerops.io/llms-full.txt) names Prague (`prg1`), New York and Seattle                                                                                                      | Any region but `prg1`. Where backups are kept is not documented, so they need an exception |
| AWS          | The region and both backup copy regions are on the list. [S3 objects do not leave their region](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html) by themselves                                                                 | A region or a backup copy outside                                                          |
| Azure        | The location is on the list. Storage and database backups are not [replicated to a paired region](https://learn.microsoft.com/en-us/azure/storage/common/storage-redundancy) outside                                                              | A location outside, and geo-redundancy whose pair is outside                               |
| Google Cloud | The region is on the list, and Cloud SQL's backup location is written explicitly. Fabrika's module sets none today, and the default is the [closest multi-region](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/backup-options) | A region outside, London and Zürich included                                               |
| Kubernetes   | None of its own. `@fabrika/kubernetes` creates no storage, so the cluster's provider decides                                                                                                                                                      | Nothing separate                                                                           |

Zerops comes second, because it is the other provider in use. AWS, Azure and Google Cloud refuse the file until each
gets its check, before its first production installation. Logs and e-mail need the same exceptions everywhere.

### 5. Moving what exists

Nothing moves by itself. `platform upgrade` never moves data, and each move is one operation a person starts.

| What                                | How                                                                                                                                                                                                                                                                        | Outage                                                                                     | Way back                                                                           | What stays behind                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Application's files bucket          | `relocate-files` (ADR-0070 §12) into a bucket created in `eu`. Its copy inside R2 cannot be used, because the [`eu` S3 host reaches only `eu` buckets](https://developers.cloudflare.com/r2/reference/data-location/). The bytes go through the runner's container in `eu` | Closed for the copy and its check. Copying ahead and closing only for the rest shortens it | Before the pointer moves: open on the source. After: a move in the other direction | The old bucket, sealed, until a person deletes it          |
| Application's object                | A side restore (ADR-0070 §9) whose clone is in `eu`: freeze, back up, rehearse, import, point                                                                                                                                                                              | Read-only from the freeze to the switch, then the wait for old instances (30 to 360 s)     | A side restore back                                                                | The old object in `inspect`. Backups in the old bucket too |
| Control's, IAM's and Operations' D1 | Export, import into a new database, compare, bind it                                                                                                                                                                                                                       | That plane is down. Without Control no deploys, without IAM no new sign-ins                | Bind the old database again. Writes since the switch are lost                      | The old database until a person deletes it                 |
| Run logs, mail content, payloads    | A new bucket for new writes, a copy of the old one, reads from both until it is done                                                                                                                                                                                       | None                                                                                       | Bind the old bucket                                                                | The old bucket until a person deletes it                   |
| Queues                              | A new queue for producers. The old consumer stays until the old queue is empty                                                                                                                                                                                             | None                                                                                       | Point the producers back                                                           | Nothing once it is empty                                   |
| Runner's objects                    | Each run has its own, so new runs simply start in `eu`                                                                                                                                                                                                                     | None                                                                                       | None needed                                                                        | Old objects hold a run's status only                       |

- **The files bucket and the object move in one closed window**, the bucket first, because the bucket holds the
  object's maintenance state and its dumps.
- **The old copy is still a copy outside.** An environment counts as moved only once the old object, bucket and
  database are gone. Until then the console shows what remains. Deleting is a separate, confirmed step. Emptying an old
  object for good is new work: today a side restore leaves the original in `inspect` for ever.
- Cloudflare can restore an object to any point of the past
  [30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api).
  Whether that history survives emptying the object is not documented and was not tried, so a move counts as finished
  30 days after the deletion.

### 6. The order of the work

1. **Report.** Read-only: the file, and the list of every resource with where it lies. It stops nothing.
2. **Hold what is new.** Everything in sections 1 to 3. New environments and new installations are created inside.
   Old resources need an exception with an end date. This is the smallest step that keeps the promise from growing
   weaker, and the recommended first delivery, with the report inside it.
3. **Move applications**, then **the platform's own storage**.
4. **The Zerops check**, then the other providers with their first installation.

After step 2 the following stays open: everything old stays where it is, under an exception, and the limits listed
under "What `eu` does not promise" stay as they are.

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
- **An existing installation on `platform upgrade`:** nothing changes, because it has no file. To turn the setting on,
  the operator re-runs `init --data-jurisdiction=eu`, which writes the file and the workflow that reads it. An upgrade
  alone does not rewrite the workflow, so a file added by hand would be ignored. The console therefore shows "states no
  jurisdiction" until Control really has one. The report lists what lies outside, the operator writes the exceptions,
  and only then does the next deploy pass. The runner deploys before Control, as in every platform deploy.

### Assumptions to check before the implementation relies on them

- The point-in-time history of an object or a D1 database in `eu` is itself kept in `eu`. Not stated separately.
- R2's `CopyObject` cannot cross jurisdictions. Inferred from the S3 host's rule.
- A D1 export's temporary file: where it is kept is not documented.
- Whether two buckets of one name may exist in two jurisdictions. The move uses a new name, so it does not matter.
- D1's jurisdiction together with the Customer Metadata Boundary: the
  [compatibility page](https://developers.cloudflare.com/data-localization/compatibility/) calls it unsupported, and
  D1's own page does not mention a limit.
- The hints `weur` and `eeur` are not documented as EU only. This decision treats them as outside.

## Alternatives considered

- **Use the location hint.** Rejected: best effort, decided once, and no promise about staying.
- **A GitHub Environment variable, as the hint is.** Simpler to plumb. Rejected: it has no history, and an exception
  needs a reason, an author and an end.
- **Exceptions in the console.** Faster to write. Rejected: IAM and Operations deploy before Control can answer, and
  whoever deploys an application could then also excuse it.
- **Only warn.** Rejected as the end state: a warning nobody must act on is a hint. It is step 1 of the order above.
- **Refuse every old resource at once, without exceptions.** Rejected: turning the setting on would block every deploy
  of an existing installation, security fixes included, until everything moved.
- **Let each application state it.** Rejected: the operator makes the promise, and an application could forget it.
- **Wrap the object binding of older frameworks in a Worker of the platform's.** It would hold old releases without an
  upgrade. Rejected: the deploy uploads the application's bundle as it was built, and a second entry around it is one
  more thing that must never be wrong.
- **Require Regional Services and the Customer Metadata Boundary.** They close most of the remaining gaps. Rejected as a
  condition: both are Enterprise add-ons. An installation that has them can say so in the exception's reason.
