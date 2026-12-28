# Returning rows from a past time on Cloudflare

The operator's procedure that gets back rows an application environment on Cloudflare lost (deleted or overwritten
by mistake) while the environment keeps serving what was written since: a side restore to the time before the loss,
a download of the restore's rewound backup as a SQLite file, a query that finds the rows, and the application's own
code that writes them back. The restore is
[ADR-0070 §9](../decisions/0070-data-protection-of-an-application-environment-on-cloudflare.md); the commands are
`fabrika env` ([`data.ts`](../../packages/cli/src/data.ts)) and `fabrika control dump`
([`dump.ts`](../../packages/cli/src/dump.ts)).

## What a side restore leaves

`fabrika env restore --at` does not put the serving environment back to the past time (`--backup` does:
[Put the whole environment back to the time](#put-the-whole-environment-back-to-the-time)). When it succeeds:

| Object                    | Holds                                              | Serves                                   |
| ------------------------- | -------------------------------------------------- | ---------------------------------------- |
| the clone                 | the data as it was when the restore froze the env  | all ordinary traffic, from then on       |
| the original              | the data as it was at `--at`                       | nothing; kept in `inspect`               |
| the restore's two backups | the data at the freeze, and the original at `--at` | nothing; listed by `fabrika env backups` |

So the application keeps today's data, and the rows at `--at` are in the backup whose `origin` is `rewound`. Nothing
merges them back by itself: which of the lost rows should return, and how they meet the rows written since, is the
application's decision. `fabrika env import` does not do it either: it replaces only an environment nobody used yet
(`holds_rows`). It does make a separate environment that holds the data as it was at `--at`, stored files included
([Copy the environment as it was at the time](#copy-the-environment-as-it-was-at-the-time)).

## Before you start

- The time must be within the last 30 days and before the loss. The restore may land up to about a minute earlier
  than asked ([Cloudflare facts](cloudflare-platform.md#a-durable-objects-sqlite)): ask for a time at least a minute after the
  last write you need and before the first wrong one.
- Once the clone is listed, the restore freezes the environment read-only: a writing endpoint answers 503 with
  `Retry-After`, reads are served. From when the original turns `inspect` until the deploy that points traffic at the
  clone completes (about a minute), every request answers 503. Plan it for a quiet moment.
- Each restore lists one more object for the environment; an environment lists at most 16, and nothing removes one, so
  a restore past that is refused.
- The restore needs `data.manage` at the environment. The download needs `data.dump` granted globally, which no
  `auth device` preset carries: issue a key holding only it and pass it as `FABRIKA_CONTROL_KEY`
  (`fabrika control key issue --label=<name> --permissions=data.dump --expires-in=<seconds>`).
- The downloaded file holds the environment's data, personal data included. Keep it on an encrypted disk and delete
  it when you are done.

## 1. Restore to the time before the loss

```bash
fabrika env restore <app> <env> --at=2026-12-18T09:40:00+01:00 --wait
```

It prints the data operation; `fabrika env operations <app> <env>` follows it. Note its id. `--wait` waits only for a
person's approval on a protected environment, not for the restore itself. A restore that stops names its error code;
`fabrika env recover` acts on it.

A restore that records no progress for about an hour while the environment is read-only is stopped by the platform with
`no_progress`: a recovery by `schedule` opens the original, with its data as it was, and the clone stays listed. The usual
cause is an application on a framework before `0.9.0-dev.114`, whose verification of large rows does not fit a request's
CPU time. Raise the framework, deploy, and start the restore again. To stop one sooner, run
`fabrika env recover <app> <env> <operationId> open`; while a maintenance pass drives the restore Control answers it as
busy, so repeat it.

## 2. Find the restore's backups

```bash
fabrika env backups <app> <env> --json \
  | jq -r '.items[] | select(.operationId == "<restore operation id>") | [.id, .rewound, .state] | @tsv'
```

The restore records two backups: `rewound: true` holds the rows at `--at`; the other holds the data when the restore
froze the environment, which is what the clone serves from. A backup whose rehearsal failed can still be downloaded
once its upload completed: the download checks the data itself. After `export_failed` it can be
downloaded only when just its rehearsal failed; otherwise there is none, and no command takes one later. A rewound
backup that records no progress for about an hour ends so too (its code is `no_progress`, and it is not listed at all
when the original never answered): until then the environment serves but refuses every deploy.

## 3. Download them as SQLite files

```bash
fabrika control dump --app=<app> --env=<env> --backup=<rewound backup id> --out=at-time.sqlite
fabrika control dump --app=<app> --env=<env> --backup=<freeze backup id> --out=at-freeze.sqlite
```

Each writes a new `0600` file and refuses an existing path. It checks every part's digest, every table's row count
and hash, and the foreign keys against the backup's manifest, and leaves no file when any check fails. The links
Control hands out live 10 minutes and are never printed. A killed download leaves its staging directory,
`.<file>.<random>`, holding the backup's data. The file holds the application's tables and the framework's
own (`fabrika_*`, the migration ledger among them); only the application's tables matter here.

## 4. Find the rows

Open both in one SQLite session and compare by primary key (`deals` and `id` stand for the application's table and
key):

```sql
-- sqlite3 at-time.sqlite
ATTACH 'at-freeze.sqlite' AS now;

-- rows that existed at the time and were deleted since
SELECT t.* FROM main.deals AS t
WHERE NOT EXISTS (SELECT 1 FROM now.deals AS n WHERE n.id = t.id);

-- rows that still exist but changed since: their values at the time
SELECT t.* FROM main.deals AS t
WHERE EXISTS (SELECT 1 FROM now.deals AS n WHERE n.id = t.id)
EXCEPT
SELECT * FROM now.deals;
```

`EXCEPT` needs the same columns on both sides: when a migration changed the table between the time and the freeze,
list the columns both have instead of `*`. A deletion or change after the freeze is not reflected in
`at-freeze.sqlite`; compare with a newer backup (`fabrika env backups` lists the clone's daily ones) when the gap
matters. Write the chosen rows out as JSON:

```bash
sqlite3 -json at-time.sqlite "SELECT * FROM deals WHERE id IN (...)" > rows.json
```

## 5. Write them back through the application

Only the application writes its data while it serves: the platform has no verb that writes rows into a serving
environment, and an `inspect` object refuses writes. Add a mutation to the application that takes the rows and writes
them, under an action only the operator holds ([Application runtime](application-runtime.md#contracts)), keyed by
each row's primary key so that a repeated call changes nothing. A request is one transaction within the procedure's
time limit (on Cloudflare at most 25 s), so send a large set in batches. Deploy it, call it with `rows.json`, check the
result, then remove the procedure and its action in the next deploy. A migration would carry the rows into git and
into every environment that deploys the commit.

A row that references a stored file whose file record was deleted after the time cannot return this way: the file's
record is gone, though its bytes stay in the bucket for the installation's file retention after the deletion
(`FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS`, 60 days by default; [Stored files](application-runtime.md#stored-files)). A
backup is kept 30 days, so by default the files a rewound backup's rows reference outlive the backup.

## Copy the environment as it was at the time

Instead of writing rows back, make a new environment of the same application that holds the data as it was at `--at`,
the stored files its rows reference included. The original environment keeps serving; nothing of it changes.

1. Restore and find the rewound backup ([1](#1-restore-to-the-time-before-the-loss),
   [2](#2-find-the-restores-backups)), then download it:

   ```bash
   fabrika control dump --app=<app> --env=<env> --backup=<rewound backup id> --out=at-time.sqlite
   ```

2. Create a new environment of the application and deploy it. The import needs a succeeded deploy, and the file must
   hold exactly the migrations the new environment applied: deploy a commit whose migrations are those the original
   had applied at `--at` (`fabrika control dump` writes the ledger as `fabrika_migrations`).

   ```bash
   fabrika control apps environments put --provider=cloudflare --app=<app> --env=<copy> --manifest=<path> --domain=<host>
   fabrika control deploy --app=<app> --env=<copy> --ref=<commit> --wait
   ```

3. Import the file into it, copying the stored files from the environment that was restored:

   ```bash
   fabrika env import <app> <copy> at-time.sqlite --files-from=<env> --wait
   ```

   The CLI uploads the object keys the file's `fabrika_files` rows name beside the dump, read in the same snapshot as
   the rows (at most 4 MiB of keys, about 100,000 stored files). Once a person approved it and the upload links
   expired, the import copies each object from `<env>`'s files bucket into `<copy>`'s, before it freezes `<copy>`, then
   imports the rows. `fabrika env operations <app> <copy> --json` shows the copy's progress in `filesFrom`: the source,
   the SHA-256 of the keys file and the number of its keys, how many were copied and how many were missing. The keys
   themselves are in the uploaded file only, never in the operation, a log or the audit.

Who may ask for it, and who runs it:

- **Asking.** `fabrika env import` signs in with a key or a device login, so it only asks: the import waits for a
  person's approval. Asking needs `data.manage` at `<copy>` and `data.read` at `<env>`, and no content grant. Without
  `data.read` at `<env>` the request answers as if `<env>` did not exist. A person whose console session calls
  `data.start` itself starts the import at once, and needs what an approver needs.
- **Approving and running.** The person who approves it needs `access.approve` at `<copy>` to decide it, and runs it
  as themselves, so also needs `data.manage` at `<copy>`, `data.read` at `<env>`, and both `data.content.write` and
  `data.content.read` granted globally, because it moves `<env>`'s content.

It is refused on a protected `<copy>`, on one whose object holds rows its migrations did not write, and when `<env>` was
never deployed (`files_source_not_deployed`) or has no files bucket (`no_source_files`).

If the import fails after the copy began, the objects it copied stay in `<copy>`'s files bucket: the failed operation's
`filesFrom.copied` says how many, and no row names them. Run the import again with the same file: each object already
there with the source's bytes counts as copied without a second write. An object under one of the keys with other
bytes, or under a key whose file `<env>` no longer holds, fails the import with `files_target_exists` and is left as it
is. Recreating `<copy>` under the same name does not help: the same application and environment name the same files
bucket, which still holds the object. Create an environment of a fresh name and import into that.

`--files-from` cannot bring back a file whose bytes the source's sweep already deleted: one whose record was removed
from `<env>` longer ago than the file retention (60 days by default). Its key is counted missing, the import goes on,
and the row in `<copy>` names a file that is absent. A file removed after `--at` and within the retention is copied.

## Put the whole environment back to the time

When the environment should serve the data as it was at `--at` again, and what was written since may stop serving,
serve the restore's `rewound` backup:

1. Reconcile the application's work first. Jobs that were pending at `--at` are pending again in the served data, and
   the scheduler runs them, also the ones that completed after `--at`: their external effects (emails, payments,
   calls to other services) already happened and would happen again. Find them through the application and settle
   them before step 3.
2. Restore to the time and find the rewound backup ([1](#1-restore-to-the-time-before-the-loss),
   [2](#2-find-the-restores-backups)).
3. Serve it:

   ```bash
   fabrika env restore <app> <env> --backup=<rewound backup id> --wait
   ```

   This is a second side restore, and costs what the first did: the environment freezes read-only, the object serving
   it (the first restore's clone) is backed up, the rewound backup, not that freeze backup, is imported into a new
   clone, and traffic moves to it. Nothing is rewound. `fabrika env operations <app> <env> --json` names the backup in
   the operation's `restoreBackup`, and a stopped one is recovered as any restore is.

What leaves the serving data is everything written after `--at`, up to the second restore's freeze. It is kept in the
object that served until then, now `inspect`, and in the second restore's freeze backup, which
`fabrika control dump --backup` downloads ([3](#3-download-them-as-sqlite-files)); bringing any of it back is the
application's, as in [5](#5-write-them-back-through-the-application). Any other backup that `fabrika env backups` lists
as `succeeded` and not `expired` is served the same way, a daily one included.

The backup must hold the migrations the serving object applied, no more and no fewer; otherwise the start is refused
(`ledger_mismatch`). That is the mismatch the start can see. When the deployed code is older than the database, its
bundle may lack a migration the ledger names; that surfaces only at the import, after the freeze, as for `--at`: the
import fails and the environment opens again as it was. Deploying older code does not help: the serving object keeps the migrations it applied, since the
runner tolerates a database ahead of the code. So a backup taken before a migration the environment applied since is
not served this way; read its rows from a copy ([Copy the environment as it was at the time](#copy-the-environment-as-it-was-at-the-time)).
It needs `data.manage` at the environment, as `--at` does; on a protected environment a key's start waits for a person,
whose approval page shows when the backup was taken and that every write since stops serving. The application must pin
a framework release from 0.9.0-dev.96 on, whose importer holds every step to the manifest Control verified; an older one
is refused (`framework_too_old`). A backup that expires, or whose manifest changes, between the start and the import
fails the import, and the environment opens again as it was.

The backup's rows name stored files in the environment's own bucket. A file removed after `--at` keeps its bytes for
the file retention after its removal: with the default 60 days that outlasts the rewound backup's 30 days, but a
shorter `FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS` can leave a served row naming a file whose bytes are gone. Files
stored after `--at` stay in the bucket, named by no row that serves.

Going back the other way does not keep the files of the state it leaves. Serving the second restore's freeze backup to
undo this serves its history's removals again, and the new clone sweeps a removed file once the file retention after its
removal has passed, which may be soon. The state it leaves, kept `inspect`, then names files whose bytes are gone: its
rows are kept, its files only for the retention after the other history removed them
([backlog 325](../backlog/325-switching-histories-sweeps-files-a-kept-state-names.md)).

## Clean up

- Delete `at-time.sqlite`, `at-freeze.sqlite`, `rows.json` and any `.<file>.<random>` directory a killed download left.
- The original object stays in `inspect`, serving nothing.
- After 30 days Control marks the backups `expired` and serves none of them again, but nothing deletes them from
  the files bucket yet ([backlog 237](../backlog/237-application-object-waves-4-7-follow-ups.md)), and
  `fabrika control dump --backup` still downloads one while its bytes remain.
