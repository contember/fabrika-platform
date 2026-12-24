# Large transactions on Cloudflare

One transaction that writes more than 64 MiB can leave an environment on Cloudflare without a new backup for days or
weeks. This page says how an author avoids it, how it shows, and how a person ends it by hand. Why the backup works this
way is [ADR-0070 §2 and §8](../decisions/0070-data-protection-of-an-application-environment-on-cloudflare.md).

## The limit

A daily backup is made from Cloudflare's export of the environment's Durable Object. Cloudflare documents that a
transaction with more than 64 MiB of write-ahead log stops the export at the commit before it and marks it incomplete
([Export a SQLite database](https://developers.cloudflare.com/durable-objects/observability/export-database/)). The log
holds every database page the transaction changed, so a table's indexes count too, and an `UPDATE` of one small column
writes the whole page of each row.

Measured on synthetic objects that already held data (2026-12-24):

| One transaction       | Export     |
| --------------------- | ---------- |
| 66 and 68 MB          | complete   |
| 75, 80, 85 and 90 MB  | incomplete |
| 90 MB as two of 45 MB | complete   |

An empty object is not a test: there even 90 MB in one transaction exported whole.

## The rule for authors

Keep every transaction well below 64 MiB of log. About 20 MB of rows leaves room for their indexes.

- **All pending migrations of one deploy run in one transaction.** Splitting a change into more migration files changes
  nothing while they are deployed together; they must go out in separate deploys.
- **Move the rows of a large table in batches, with a job.** For a change SQLite makes only by rebuilding the table (a
  changed `CHECK`, a dropped constraint):
  1. The first deploy's migration creates the new table, and the application writes to both tables.
  2. A cron job copies the old rows, each batch in a `ctx.transaction` of its own, and resumes after the last copied key.
  3. When the job has nothing left to copy, a second deploy reads the new table only.
  4. A later deploy drops the old table.
- **The same holds outside migrations**: a job or an endpoint that updates or deletes a large part of a table does it in
  batches too.
- A side restore and `fabrika env import` need no care: they write at most 16 MiB in a transaction.

## How it shows

- `fabrika env backups <app> <env>` lists `failed` backups with the error code `export_incomplete`. The console shows the
  same. An incomplete export is never recorded as a good backup.
- The schedule tries again every hour. From 36 hours after the last good backup, the environment's Operations report
  `BackupFailing`.
- The application keeps serving and writing. The last good backup stays, and Cloudflare's point-in-time recovery of the
  last 30 days also covers the state after the large transaction: a synthetic object with an incomplete export was
  recovered to a moment after it, exact.

## When it ends

**Undocumented behaviour of Cloudflare, observed on 2026-12-24.** Time alone does not end it. The export was complete
again once the writes since Cloudflare's last base copy of the database, the large transaction included, came to about
the size of the database:

| Database after the transaction of 90 MB | Still incomplete after | Complete after |
| --------------------------------------- | ---------------------- | -------------- |
| 92 MB                                   | 0 MB                   | 20 MB          |
| 131 MB                                  | 35 MB                  | 50 MB          |
| 193 MB                                  | 40 MB                  | 90 MB          |

The writes needed are therefore about the size of the database less the size of the transaction. An application that
writes a lot gets there by itself. One of several gigabytes that writes little does not for a long time.

## Ending it by hand

A person rewrites a helper table in small transactions until the next backup is good. The application keeps running.

Tried on 2026-12-24 on a synthetic object of 131 MB (40 MB of data, then 90 MB in one transaction) whose export was
incomplete, with the request Data Studio itself sends, not by clicking in the dashboard. The helper's 20 rows and three
runs of the statement below wrote 80 MB. After the drop the export was complete and every row of the object was
unchanged. One run took about a second. A writer beside 15 runs had no refused write; its commits took 8 ms at the
median and 112 ms at the 99th percentile, against 13 and 18 ms measured alone earlier that day. Not tried on a database
above 263 MB or on a real application.

**Drop the helper table.** A backup taken while it exists cannot be restored: the importer refuses a table no migration
created (`schema_mismatch`). That is why the last step takes a new backup after the drop.

Data Studio bypasses the platform's maintenance fences. Do not start while a restore, an import, a migrating deploy or
another data operation of the environment runs.

You need `Editor` on the application's Worker in the Cloudflare account, and `data.manage` at the environment.

1. Read the database's size in `fabrika env inspect <app> <env>` and the serving object's name in the `<object>` column of
   `fabrika env backups <app> <env>`.
2. In the Cloudflare dashboard open Durable Objects, the namespace of the application's Worker (`<env>-<app>`, class
   `FabrikaApplication`), then Data Studio with that object's name.
3. Create the helper, 20 rows of 1 MB:

   ```sql
   CREATE TABLE backup_helper (id INTEGER PRIMARY KEY, filler BLOB NOT NULL);
   WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20)
   INSERT INTO backup_helper SELECT i, randomblob(1000000) FROM n;
   ```

4. Paste this statement as many times as it takes and run them all. Each run writes 20 MB in a transaction of its own,
   because Data Studio sends every statement as a separate request. One run per 20 MB of the database's size always
   covers the rule above; the size less the large transaction is usually enough.

   ```sql
   UPDATE backup_helper SET filler = randomblob(1000000);
   ```

   The content must be new each time: SQLite writes nothing for a value that did not change.
5. Drop the helper:

   ```sql
   DROP TABLE backup_helper;
   ```

6. In the console choose "Back up now", and wait until the backup reads `succeeded`. If it fails with
   `export_incomplete` again, repeat from step 3 with more runs.
