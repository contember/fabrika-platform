# Moving the platform's own stores into the data jurisdiction

**Status of the idea.** A design, not decided and not built. [ADR-0113](../decisions/0113-an-installation-holds-every-application-to-its-data-jurisdiction.md)
§5 moves an application's data and only sketches the platform's own. This works the sketch out and changes it in two
places. When it is decided, that section states the outcome and this file goes.

Words used below: **checked** was run locally or read in the code or in Cloudflare's documentation. **Estimate** was
measured nowhere. Nothing here was tried on a Cloudflare account.

## Recommendation

Move one plane at a time: Operations, then Control, then IAM. Copy every bucket while everything runs. Stop only the
writes, and only while that plane's database is copied, compared and switched. Estimate: one to three minutes per plane.
Reads go on the whole time.

There is no variant without any stop that is worth its price: D1 has no change feed, so it takes double writes in three
services to save those minutes ([below](#alternatives)).

## The stores

| Store                                         | Size class                      | What stops while it moves                                                                                                        | Way back                                            |
| --------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Operations' database                          | Megabytes                       | Error reports are refused with a 503 and most are lost; triage in the console                                                    | Until the switch. After it only forward             |
| Operations' payloads (bucket)                 | Kilobytes                       | Nothing of its own                                                                                                               | The old bucket stays as it was                      |
| Operations' ingest queue and its dead letters | Empty, or minutes of reports    | Nothing. Messages wait                                                                                                           | Point the producer back                             |
| Control's database                            | Megabytes                       | Deploys, backups, moves, changes in the console, GitHub webhooks (GitHub does not repeat them; the head check finds a lost push) | Until the switch. After it only forward             |
| Run logs (bucket, Control and the runner)     | Megabytes, hundreds of objects  | Nothing beyond Control's stop                                                                                                    | The old bucket stays as it was                      |
| Mail content (bucket)                         | One object per message not sent | Nothing beyond Control's stop                                                                                                    | The old bucket stays as it was                      |
| Deploy queue and mail queue                   | Empty, or minutes of messages   | Nothing. Messages wait                                                                                                           | Point the producer back                             |
| IAM's database                                | Megabytes                       | New sign-ins, sign-outs, every change of access, **taking access away included**. Signed-in people and service keys go on        | Until the switch. After it only forward             |
| The platform's backups                        | Do not exist as a store         | They are D1's own 30 days of history. The new database starts its own; the old history stays with the old database               | The old history, as long as the old database exists |
| The runner's objects and containers           | One per run                     | Nothing: each new run opens inside already                                                                                       | Not needed                                          |
| The deploy state (KV)                         | Kilobytes, names and ids only   | Stays outside: KV has no jurisdiction, and ADR-0113 accepts it                                                                   | Not needed                                          |

- **Run logs are not only logs.** They hold the access document of each run, which the next deploy reads. A lost one
  stops deploys, so the copy is compared object by object.
- **Signed-in people during IAM's stop** is read from the code: a token is issued first, and the records of the visit and
  of the issue are written afterwards, where a failure is not an error for the caller. Those records are lost.

## How one plane moves

**Before, while everything runs.** No run and no data operation may be under way, or the move does not start.

1. Create the new stores inside, under new names. Cloudflare refuses a second D1 of one name, and a bucket of the old name
   would be hidden behind the old one. The name gets `eu-` **in front**: `<env>-eu-<name>`. An ending would break two
   things: Control and Operations tell their queues apart by how the name ends, and the rule that no application may bind
   a platform store compares endings too (both checked).
2. Write the old database's own schema into the new one, without its triggers. Not the migrations: they insert rows too.
3. Copy the buckets and compare size and checksum. This is where the time goes, and nothing waits for it.
4. Give the new queues their consumer. Pause delivery of the old ones: they still accept and keep messages.

**The stop.** Each step has to happen while nothing is written, for the reason beside it:

| Step                                                                   | Why it cannot run before                                                                                                                                               |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Three triggers on every table refuse each insert, update and delete | It is the stop. In the database it holds every writer: both Workers' versions, the schedules, the queues and a deploy. A switch in the code would miss the old version |
| 2. Copy the rows, a table after the tables it refers to                | D1 tells nobody what changed since a copy. Rows copied earlier could be old                                                                                            |
| 3. Compare each table's row count and the hash of its rows             | It compares two stores that must not move. After the switch it is too late to find a difference                                                                        |
| 4. Copy what the buckets got since step 3 of the preparation           | Without the database no run goes on, so nothing is added any more                                                                                                      |
| 5. Create the database's own triggers (Control has two)                | Earlier they would judge the copied rows                                                                                                                               |
| 6. Switch the Worker's database, buckets and queues in one change      | It ends the stop. One change, so no version has the new database and the old bucket                                                                                    |

**After.** Let the old queues deliver what they hold, then remove their consumer. Run an ordinary platform deploy, which
finds the same stores. Take the moved stores' exceptions out of `data-jurisdiction.json`. The old database keeps its
refusing triggers: whatever still reaches it cannot write there.

Control's run logs are bound by the runner too. No run is under way, so the runner is switched right before Control.

**What was checked locally** on the three schemas (54, 62 and 26 tables): 426 triggers are created in milliseconds and refuse a
write to every table; the schema rebuilt from the database alone is identical; no table cycle stands in the way of an
order; no column is binary.

**The obvious copy would fail.** `wrangler d1 export` and its import write each value into the SQL text, and
[a statement may have 100 KB](https://developers.cloudflare.com/d1/platform/limits/). Control keeps an application's approved
contract in one value of up to 1.5 MB. An [export also blocks the database](https://developers.cloudflare.com/d1/best-practices/import-export-data/),
which would stop reads too. So the rows go through D1's HTTP API as bound values, as `packages/control/src/bun/d1-http.ts`
already talks to it. Integers are read as text, because JSON rounds large ones.

**The switch is a change of the Worker's settings, not a deploy.** A platform deploy takes minutes, most of them before
it replaces the Worker. `packages/provider-cloudflare/src/worker-secrets.ts` already writes new secrets this way and keeps every other
binding. That the same call changes a database, a bucket and a queue is an assumption to try first. If it does not, the
switch is a platform deploy and the stop grows to about 10 minutes (estimate).

## Who starts it and what stops it

- **One commit per plane.** `data-jurisdiction.json` gets a list of planes whose stores lie under the new names. The
  workflow of the installation's repository sees a plane that is listed and not moved yet, and moves it before it deploys. Approval is the
  review of that commit and the reviewers of the GitHub Environment.
- **A dry run first**: what would move, how large it is, what blocks it. It writes nothing.
- **It can break off at any point.** What is done is read from the stores themselves. Before the switch a failure removes
  the triggers and lets the queues go on, and the next run empties the new database and copies again. A killed job leaves the plane
  read-only until the workflow runs again or the operator releases it, so the release is a command of its own.
- **A deploy whose file and Worker disagree is refused**: the plane is not listed, but its Worker uses the new stores.
  Otherwise a reverted commit would bind the old database. An older release refuses the file, because it does not know
  the list. So after the first plane the platform does not go back below the release that brings this.

## The way back

- **Before the switch** nothing was lost: remove the triggers, let the queues go on, delete the new stores.
- **After the switch** the new database takes writes. Binding the old one again loses them, so the way is forward.
- **The old stores stay until a person deletes them.** Keep them about a week. A deleted database can be brought back for
  7 days; a deleted bucket never.
- **Only then is everything inside.** Until the old stores are deleted, a copy of people's names and e-mail addresses lies
  outside. The list of stores shows them as left behind.

## When nothing is done

An exception holds to the end of its last day, UTC. The next day:

- **Everything that runs goes on**: applications, sign-in, the console, backups. The file is read by a deploy only.
- **Every platform deploy is refused**, at its first stage and before it changes anything. A security fix of the platform does not
  get out either.
- **Application deploys go on** where the application itself needs no exception: a deploy gets only its own.
  One whose object, bucket or mail still needs an ended exception is refused.
- **Workers logs only warn.**
- **The way out is one commit**: a later day, or `"jurisdiction": null`, which gives the promise up.

## Alternatives

| Variant                                                                         | Outage                                    | Work                                                                    | Judgement                                                                                |
| ------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Extend the exceptions** (the cheapest)                                        | None                                      | One commit                                                              | The data stays outside. Right as a reserve when the move is not ready, not as the answer |
| One planned outage, export and import by hand                                   | 10 to 15 minutes per plane (estimate)     | The new names are code all the same                                     | Fails on Control's large values. Saves the smaller half of the work                      |
| **Stop writes, copy, switch** (recommended)                                     | One to three minutes per plane (estimate) | One command and the new names                                           | The time depends on the size, which is small                                             |
| No stop: write to both databases, or record changes by triggers and replay them | Seconds, for the switch                   | Code in three services, or a replay that has to be right in every table | Saves about two minutes once. A mistake in it loses data silently                        |
| Install the platform again in the jurisdiction                                  | Hours                                     | No code                                                                 | Loses registrations, people, history and the vault. Only for an installation nobody uses |

**Two changes against ADR-0113's sketch:** buckets need no code that reads from both places, because the copy is finished
before the switch and no run is under way. And the database is not replaced by a deploy.

## Open

- **Where the copying runs.** The rows pass through the memory of the machine that runs the workflow, and GitHub's own
  runners may stand outside the EU. Nothing is stored there. ADR-0113 promises where data is stored, not where it is
  processed, so this fits it, but an operator who promised more needs a runner inside.
- **To try on a test installation before building the rest:** the change of a database binding through the settings; how
  long the copy takes through the HTTP API; whether a platform deploy leaves the old queue's consumer alone.
- **Order of delivery:** the new names and the dry run, then Operations, the plane that is missed least. Control and IAM follow
  once its stop was measured.
