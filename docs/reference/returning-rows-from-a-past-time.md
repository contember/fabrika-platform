# Returning rows from a past time on Cloudflare

The operator's procedure that gets back rows an application environment on Cloudflare lost (deleted or overwritten
by mistake) while the environment keeps serving what was written since: a side restore to the time before the loss,
a download of the restore's rewound backup as a SQLite file, a query that finds the rows, and the application's own
code that writes them back. The restore is
[ADR-0070 §9](../decisions/0070-data-protection-of-an-application-environment-on-cloudflare.md); the commands are
`fabrika env` ([`data.ts`](../../packages/cli/src/data.ts)) and `fabrika control dump`
([`dump.ts`](../../packages/cli/src/dump.ts)).

## What a side restore leaves

`fabrika env restore` does not put the serving environment back to the past time. When it succeeds:

| Object                    | Holds                                              | Serves                                   |
| ------------------------- | -------------------------------------------------- | ---------------------------------------- |
| the clone                 | the data as it was when the restore froze the env  | all ordinary traffic, from then on       |
| the original              | the data as it was at `--at`                       | nothing; kept in `inspect`               |
| the restore's two backups | the data at the freeze, and the original at `--at` | nothing; listed by `fabrika env backups` |

So the application keeps today's data, and the rows at `--at` are in the backup whose `origin` is `rewound`. Nothing
merges them back by itself: which of the lost rows should return, and how they meet the rows written since, is the
application's decision. `fabrika env import` does not do it either: it replaces only an environment nobody used yet
(`holds_rows`).

## Before you start

- The time must be within the last 30 days and before the loss. The restore may land up to about a minute earlier
  than asked ([Cloudflare facts](cloudflare-platform.md#a-durable-objects-sqlite)): ask for a time at least a minute after the
  last write you need and before the first wrong one.
- The restore freezes the environment read-only from its start until the clone serves: a writing endpoint answers 503
  with `Retry-After` meanwhile, reads are served. Plan it for a quiet moment.
- The restore needs `data.manage` at the environment. The download needs `data.dump` granted globally, which no
  `auth device` preset carries: issue a key holding only it and pass it as `FABRIKA_CONTROL_KEY`
  (`fabrika control key issue --label=<name> --permissions=data.dump --expires-in=<seconds>`).
- The downloaded file holds the environment's data, personal data included. Keep it on an encrypted disk and delete
  it when you are done.

## 1. Restore to the time before the loss

```bash
fabrika env restore <app> <env> --at=2026-12-18T09:40:00+01:00 --wait
```

It prints the data operation; `fabrika env operations <app> <env>` follows it. Note its id. A restore that stops
names its error code; `fabrika env recover` acts on it.

## 2. Find the restore's backups

```bash
fabrika env backups <app> <env> --json \
  | jq -r '.items[] | select(.operationId == "<restore operation id>") | [.id, .rewound, .state] | @tsv'
```

The restore records two backups: `rewound: true` holds the rows at `--at`; the other holds the data when the restore
froze the environment, which is what the clone serves from. Both must be `succeeded`.

## 3. Download them as SQLite files

```bash
fabrika control dump --app=<app> --env=<env> --backup=<rewound backup id> --out=at-time.sqlite
fabrika control dump --app=<app> --env=<env> --backup=<freeze backup id> --out=at-freeze.sqlite
```

Each writes a new `0600` file and refuses an existing path. It checks every part's digest, every table's row count
and hash, and the foreign keys against the backup's manifest, and leaves no file when any check fails. The links
Control hands out live 10 minutes and are never printed. The file holds the application's tables and the framework's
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

-- rows that changed since: their values at the time
SELECT * FROM main.deals
EXCEPT
SELECT * FROM now.deals;
```

A row deleted or changed after the freeze is not in `at-freeze.sqlite`; compare with a newer backup
(`fabrika env backups` lists the clone's daily ones) when the gap matters. Write the chosen rows out as JSON:

```bash
sqlite3 -json at-time.sqlite "SELECT * FROM deals WHERE id IN (...)" > rows.json
```

## 5. Write them back through the application

Only the application writes its data while it serves: the platform has no verb that writes rows into a serving
environment, and an `inspect` object refuses writes. Add a procedure to the application that takes the rows and
writes them in one `ctx.transaction`, under an action only the operator holds
([Application runtime](application-runtime.md#contracts)), keyed by each row's primary key so that a repeated call
changes nothing. Deploy it, call it with `rows.json`, check the result, then remove the procedure and its action in
the next deploy.

Not a migration: a migration file carries the rows into git and inserts them in every environment that deploys the
commit. Not a cron job: it takes no input, so the rows would have to be in the code.

A row that references a stored file whose file record was deleted after the time cannot return this way: the file's
record is gone, though its bytes stay in the bucket for 30 days after the deletion
([Stored files](application-runtime.md#stored-files)).

## Clean up

- Delete `at-time.sqlite`, `at-freeze.sqlite` and `rows.json`.
- The original object stays in `inspect`, serving nothing. The two backups expire after 30 days like any other.
