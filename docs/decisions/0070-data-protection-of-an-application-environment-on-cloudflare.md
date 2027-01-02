---
id: 0070
title: Data protection of an application environment on Cloudflare
status: accepted
date: 2026-10-25
---

# 0070 — Data protection of an application environment on Cloudflare

## Context

On Cloudflare an application environment's data is one Durable Object's SQLite
([ADR-0065](0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)). Control reaches the
object over the ops channel and freezes it by generations it allocates
([ADR-0069](0069-control-reaches-an-application-environments-object.md)). Nothing yet copies the data out. The only
recovery is Cloudflare's point-in-time recovery of the object, which rewinds every write since the target time, the
ones that were right included.

The constraints:

- **workerd reads a SQLite integer into a JavaScript double** (`src/workerd/api/sql.c++`), so an integer above 2^53
  rounds. Binding a bigint throws, and `cast(real as text)` keeps 15 significant digits (probe 8, dry run on local
  workerd, sprint run log). Text read into a JavaScript string loses the bytes that are not valid UTF-8:
  `CAST(x'80' AS TEXT)` and `CAST(x'81' AS TEXT)` read as the same string.
- **A statement is at most 100 KB; a row can be 2 MB.** A dump of SQL text cannot carry a large row in one `INSERT`.
- **R2 refuses a multipart upload whose parts differ in size** (probe 9 dry run, error 10048). A part is at least
  5 MiB, except the last, and an upload has at most 10 000 parts.
- **A request has bounded CPU and memory; a database can hold gigabytes.** Every phase runs in bounded steps.
  Point-in-time recovery rewinds SQLite and KV, and an eviction drops memory, so the state between steps lives in
  Control's operation record, which ADR-0069 makes the authority.
- **`defer_foreign_keys` ends with the request.** `transactionSync` is a savepoint inside the request's implicit
  transaction, so a deferred violation fails only when the request ends, and it resets the object (probe 8 dry run).
- **Point-in-time recovery rewinds the object it is applied to,** up to 30 days back, through
  `onNextSessionRestoreBookmark` and a reset. Applied to the object that serves, it discards every write since then.
- **Files are bytes outside the database.** A row holds the key of its file in the environment's bucket
  ([ADR-0061](0061-a-file-is-a-value-in-a-table-column.md)), and the sweep deletes the bytes of a removed row.
- **Rows are every tenant's data** (ADR-0069 §2). A dump is content; nothing Control logs may carry a value.
- **An installation upgrade changes no application**
  ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md) rule 5).

## Decision

**Control protects an environment's data with consistent backups that it takes, verifies by importing them, and keeps
in the environment's bucket. Framework code writes and loads every dump over the ops channel in bounded steps that
Control drives. A migrating deploy takes no backup: its restore point is the point-in-time-recovery bookmark the
migrating boot records. The recovery flow for old data is a side restore: the data moves into a clone that takes over
serving, and point-in-time recovery is applied only to the frozen original. The one rewind of the serving object is
that of a migration that committed and never booted.**

### 1. Two kinds of dump

| Kind              | Taken                                                                                                                        | Restorable                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Consistent backup | under `read-only` after the acknowledged drain, or from an `inspect` object; `closed` qualifies too, since it writes nothing | yes                         |
| Consistent backup | from Cloudflare's export of the object at one bookmark, while the object serves and writes (§2, the second producer)         | yes                         |
| Diagnostic export | while the object is `open`; each step reads what is committed then, so the dump mixes states. It is labelled fuzzy           | no: the importer refuses it |

A consistent step carries the operation's generation. The object refuses it with ADR-0069's stale refusal when that is
not the published generation, and as `wrong_mode` while the object is `open`. A diagnostic step carries no generation.
The manifest records which kind a dump is (`consistent`). A diagnostic export is for an operator to read, never to
restore.

### 2. The producers

`POST /__fabrika/ops/export` runs one step per request, before boot:

1. **`begin`** describes the tables of `sqlite_schema` with the PRAGMAs, applies the schema rule below, refuses a
   schema it cannot dump, starts the multipart upload of the data object, and answers the upload id and the object's
   bookmark (`getCurrentBookmark()`).
2. **`part`** _n_ starts at a cursor and reads keyset pages of at most 1 000 rows, table after table in load order. It
   writes each row as one line, compresses the lines into one gzip member, and uploads it as part _n_. workerd's
   SQLite answers at most 100 result columns and each column reads as two, so a page of a table wider than 49 columns
   reads in several statements over the same rows, in one synchronous turn (`readOpsDumpPage`, which the importer's
   verification reads with too); a row loads with its rowid inline, so a table at 100 columns binds no more than 100
   parameters. A retried step
   replaces its part. It answers the part's size, SHA-256 and ETag, every table it finished with its row count, hash
   and stable hash, and the cursor where the next part starts. An answer with a next cursor whose part is not exactly
   8 MiB does not parse. The stable hash is the same fold over each row without the columns whose declared `DEFAULT`
   reads the clock or a random value (`opsVolatileDefault`: a `CURRENT_*` keyword, `random`/`randomblob`, or a date
   and time function whose time value is absent or the literal `'now'`, `'subsec'` or `'subsecond'` alone; a time
   value an expression computes stays compared). It equals the hash for a table without one; an import's guard
   compares it (ADR-0099). It is optional: an answer of a release before it states none, and a cursor without one
   leaves its table without one.
3. **`complete`** completes the upload with the parts Control recorded, writes the manifest beside the data, and
   answers the manifest.

Control's operation record holds the upload id, the cursor, the parts and the finished tables. The object keeps nothing
between steps but one record per dump. The first `begin` writes `begun` beside the dump, once (a conditional create):
the digest of the object's state, the upload id and the bookmark it answered. A retried `begin` at the same state
replays that answer and opens no second upload; at another state it is refused as `ledger_mismatch`. Every later
`part` and `complete` must carry the recorded upload id (and `complete` the recorded bookmark) at the recorded state,
or it is refused as `ledger_mismatch`.

**The state** is the digest of the stretch, the DDL and both ledger tables. The **stretch** is the generation at which
the object entered its current uninterrupted run of `read-only`, `closed` and `inspect` (ADR-0069 §3): a transition
between those modes keeps it, `open` ends it, and a data step that writes while the object is restricted, which is
every import step but `verify` and a restore's `arm`, starts it again at the current generation before it writes. A
migration writes inside a stretch, but each of its writes lands in the ledger or the DDL. A dump therefore spans the
generations of one stretch, as Control's maintenance passes publish `read-only` again, and never yields a consistent
manifest across an `open`, a data step or a migration. The barrier keeps the stretch in R2 beside its state, at
`__fabrika/ops/<object>.frozen.json` with the generation it was written at, never in the state object, which an older
release parses strictly, and never in KV, which point-in-time recovery rewinds. A cold start resumes it only from a
record written at the published generation; otherwise the stretch starts at the published generation, which costs at
most one restarted dump. An object that holds an import marker is refused as `wrong_mode`. Each step of a consistent
dump runs in the barrier's turn (ADR-0069 §3), so no transition is acknowledged while a step reads. A cursor names a table, the last rowid read (as decimal text) and the count, the hash and the stable hash (§3) folded
so far: a digest, never a value. The step code reads `sqlite_schema` and the tables directly. It needs neither the application's
boot nor the framework's tables, so it also dumps a database that cannot boot, or one restored to a time before those
tables existed. R2's lifecycle aborts an upload that never completes.

**Parts of one size.** Every part but the last is exactly one gzip member (RFC 1952) of exactly 8 MiB; the last is at
most that. The producer adds whole rows while all three bounds hold: the compressed member fits 8 MiB, its
uncompressed lines with their newlines stay within 16 MiB, and it holds at most 50 000 rows. It starts the next part
with the row that would break one, and pads the member to 8 MiB with spaces in its header's comment field (`FCOMMENT`).
A row that breaks a bound alone, in an empty part, is refused as `row_too_large`, naming the table. A row never spans
two parts, so the importer reads, checks and loads any part alone, by its byte range. The data object as a whole is a
multi-member gzip file that any gzip reader decompresses.

- **8 MiB** is above R2's minimum part and holds the largest row, its text and blobs as hex, uncompressed. 10 000 parts
  bound a dump at about 80 GB compressed, above the 10 GB an object holds.
- **16 MiB uncompressed** bounds an import step's memory. The compressed size alone does not: a thousand rows of
  repeated text compress far below 8 MiB and expand past a gigabyte. A naive step that holds every form of a part at
  once (compressed, decompressed, split into lines, parsed into values and bound as bytes) peaks near 90 MB, inside a
  Durable Object's 128 MB isolate. A 2 MB row is about 4 MB as hex, so the bound leaves room for the largest row.
- **50 000 rows** bounds an import step's CPU: one insert per row and one link update per deferred row. At tens of
  microseconds a row that is about a second, far below a request's CPU limit. 10 000 parts hold 500 million rows.
- The cost is padding: a part of small, compressible rows stops at the raw or the row bound with little compressed
  data, and is padded to 8 MiB.

**What a dump holds.** Every table of `sqlite_schema` but SQLite's internal ones and Cloudflare's `_cf_` tables. It
includes `sqlite_sequence`, so `AUTOINCREMENT` keeps its counter, and the migration ledger's two tables. A row is its
rowid, then every column that is not generated, in declaration order. A table is read in rowid order, which is its
keyset order.

**The keyset** is the name a step reads and writes the rowid by. It is the table's `INTEGER PRIMARY KEY` column when
it has one, which is the rowid itself: a rowid table whose primary key is one column of declared type `INTEGER` with no
automatic index (`PRAGMA index_list` origin `pk`; `INTEGER PRIMARY KEY DESC` gets one, and is no alias). Otherwise it
is the first of `rowid`, `_rowid_` and `oid` that no column takes, compared as SQLite compares identifiers. A table
with neither is refused: a column of that name may hold anything, duplicates included. An `INTEGER PRIMARY KEY` column
repeats the rowid in the row, and the importer writes it once.

**One schema rule.** `planOpsDump`, in the ops wire, takes the description the PRAGMAs give (`table_list`,
`table_xinfo`, `index_list`, `index_xinfo` and `foreign_key_list`, plus whether the table's SQL declares a `CHECK` or
an `INITIALLY DEFERRED` key, which no PRAGMA reports) and answers the plan or the refusal. The producer applies it at
export `begin` and the importer at import `begin`, so the two never disagree on the keyset, the load order or the
deferred columns.

**Load order.** Two tables share a **cycle** when each reaches the other through foreign-key parents; a table whose key
references itself is in a cycle of its own. The producer writes tables parents first: it repeatedly places the first
table by name all of whose parents outside its own cycle are placed. A foreign key whose parent lies in the child's own
cycle is **deferred** (§6): its columns are loaded `NULL` and set by the link pass. Every other key's parent rows are
loaded before its child's. The manifest lists the tables in this order, and the importer checks it against its own
plan; it never orders anything itself.

**Refused schemas.** `begin` refuses, as `unsupported_schema` naming the table (no table for a name the refusal may not
carry):

- a `WITHOUT ROWID` table, whose keyset would put key values, which are content, into Control's record; no primary key
  is accepted as its keyset;
- a virtual table, which the data layer does not read either;
- a table whose name breaks the data layer's identifier rule;
- a table without a keyset;
- a foreign key to a table outside the dump, one that names its parent's primary key implicitly when the parent has
  none, and one whose column counts differ;
- a foreign key that is `DEFERRABLE INITIALLY DEFERRED`: SQLite checks it at commit, which is the end of the request,
  so a violation would reset the object instead of failing its step (§6);
- a deferred column that cannot hold a temporary `NULL`: one that is `NOT NULL`, part of the primary key, referenced
  by any foreign key as its parent key (two unique keys `a.k` and `b.k` referencing each other), or named by a `CHECK`;
  or one in a table with a `NOT NULL` generated column, a generated column a `CHECK` names, or a partial, expression or
  generated-column unique index, any of which a temporary `NULL` may violate. A composite key in a cycle is therefore
  accepted only when every column of it is nullable and none is a referenced key.

A `CHECK` fails only when its expression reads false, and an expression that does not read a column answers the same
whatever that column holds, so a `CHECK` that names no deferred column (and no generated column, which may read one) is
no reason to refuse. The reader (`checkNamesOf`) lists every word and quoted identifier inside each `CHECK` of the
table's SQL, keywords and numbers included, which over-approximates the columns it reads; text it cannot scan counts as
naming every column. Until 0.9.0-dev.7 any `CHECK` refused the table, which refused a self-reference added to a table
whose `CHECK`s constrain other columns.

`fabrika-check` runs the same rule over the schema an application's migrations build in memory (rule `backup-schema`),
with the same reader (`describeOpsDumpSchema`), so a schema the backup refuses is found before the migration that makes
it deploys: once deployed, every later backup is refused at `begin`, one a person starts and the pre-migration one of the
read-only migration phase alike.

An acyclic graph is always accepted, and so is a cycle of one table or several whose deferred columns are nullable,
named by no `CHECK` and unreferenced.

**The second producer: Cloudflare's export of an object at a bookmark.** The object is not asked and keeps writing.
Cloudflare rebuilds its database from its own history of the object, as it was at a bookmark, and a container of the
runner Worker turns the file into the dump of this section (`startExport` of the runner Worker,
`packages/runner-container/src/export-job.ts`). It holds no checkout and runs no application code. Four steps, each of
which fails the job:

1. **Download** (`GET …/durable_objects/namespaces/<id>/export`) straight to the disk. 409 means the bookmark is not in
   Cloudflare's storage yet, 429 and 503 that the account exports too much: they are asked again for 15 minutes.
   **An export can end short behind a 200 and a clean end of the body**, so only the archive's own directory, sizes and
   checksums prove it whole; a cut one is downloaded again, three times in all. A whole one still counts only with
   `BOOKMARK.txt` naming the bookmark asked for and no `INCOMPLETE.txt`.
2. **Check**: SQLite's `integrity_check` and `foreign_key_check`.
3. **Dump**: `dumpSqliteFileTo` (`@fabrika/app/dump`) runs the exporter's own steps over the file inside one read
   transaction, which stands for the barrier an object needs, and uploads each part before it reads the next. The
   manifest names the object and the bookmark, and nothing downstream tells the two producers apart.
4. **Parts**: each part's answer goes to `parts.json` beside the manifest, for Control's record.

The database and its log are read together and never merged: merging would take the database's size on the disk once
more. The container refuses a database its free disk does not hold one and a half times. The job has its own limit of two hours,
not a deploy's 18 minutes, and its Durable Object ends it when the container hangs or is replaced.

Measured on a synthetic object of 3.1 GB that kept writing (2026-12-24): three exports in a row were whole and exact at
their bookmarks, downloaded into the runner's container in 32 to 78 seconds as 3.6 GB of database and log; a read over
a slow line of 1 to 2 MB/s was cut both times. A fresh bookmark answered 409 for up to 82 seconds. No write was refused,
and the longest pause between two commits was the same with and without an export.

### 3. Lossless values

Each column is projected in SQL as `(typeof(c), value)`:

| `typeof(c)` | Projected value        | Encoded as                                                                                 |
| ----------- | ---------------------- | ------------------------------------------------------------------------------------------ |
| `integer`   | `cast(c as text)`      | `i:<decimal>`                                                                              |
| `real`      | `c`                    | `r:` and ECMAScript's shortest round-trip text of the double, keeping `-0` and `±Infinity` |
| `text`      | `hex(cast(c as blob))` | `t:<HEX>`, the bytes of the text in the database's encoding, UTF-8                         |
| `blob`      | `hex(c)`               | `b:<HEX>`                                                                                  |
| `null`      | `NULL`                 | `null`                                                                                     |

`opsDumpColumnProjection` writes this projection, and `readOpsDumpValue` reads it.

**A real crosses as the double itself.** workerd loses precision on int64 only; a double reaches JavaScript exactly,
and `Number.prototype.toString` writes the shortest text that reads back as the same double. `cast(real as text)` keeps
15 digits, and `printf` depends on how SQLite converts. SQLite never stores NaN.

**Text crosses as its bytes.** A JavaScript string cannot hold text that is not valid UTF-8, so text is read as the hex
of its bytes and tagged `t:`, apart from a blob's `b:`. The hash is computed over that form, so two texts that differ
in one byte hash differently.

**Values are written back in SQL, never through a JavaScript value that could change them** (`opsDumpValueBinding`):

| Value   | Bound as         | Written as           |
| ------- | ---------------- | -------------------- |
| integer | its decimal text | `CAST(? AS INTEGER)` |
| real    | the double       | `CAST(? AS REAL)`    |
| text    | its bytes        | `CAST(? AS TEXT)`    |
| blob    | its bytes        | `?`                  |
| null    | `null`           | `?`                  |

A rowid is an integer and is written the same way. The cast keeps the storage class in every column: decimal text bound
bare stays text in a column without affinity or a `STRICT` `ANY` one, and a binder may bind an integral double as an
integer. The column's affinity then applies exactly as it did when the source row was written.

**The canonical row encoding** is the `JSON.stringify` of the array of encoded values: no whitespace, NUL escaped,
characters outside the BMP written as they are. ECMAScript specifies `JSON.stringify`, so every runtime writes the same
text. A **line** of the dump is `{"table":"<name>","row":<row encoding>}`, and the data object is gzip-compressed
NDJSON.

**A table hash** starts as the SHA-256 of the empty string. Each row, in keyset order, replaces it with the SHA-256 of
the hash's hex, a newline and the row's encoding. The hash folds page after page and step after step, so the cursor
carries it, and the importer computes it again by reading the loaded table back. A part is checked by the plain SHA-256
of its bytes.

The value and row encodings, the line, the hash fold, the manifest and its parser are defined once, in the ops wire of
`@fabrika/auth-core`; the producer, the importer, Control and the CLI all use them. They are format 1, and a reader
refuses another format.

### 4. The manifest

`manifest.json` is written beside the data at `complete`, and a reader refuses one above 4 MiB. It holds:

- the format, the dump id, the source object's name, `consistent`, and the time the dump was written;
- the bookmark the object answered at `begin`;
- the framework release and the contract digest;
- the DDL: every `sqlite_schema` entry that has SQL, with its type, name and table;
- the migration ledger of both bundles, the framework's and the application's, with checksums and times;
- every table in load order, with its exact row count and its hash. The stable hashes the parts answered stay in
  Control's record of the parts: an importer of an older release refuses a manifest table with a key it does not
  know, and a backup may be restored by one after a deploy back to it;
- every part with its size and SHA-256.

### 5. Where dumps live, and for how long

- **Keys.** A consistent backup lies at `__fabrika/backups/<object>/<dump>/data.ndjson.gz`, `manifest.json` and
  `begun` in the environment's bucket, a diagnostic export under `__fabrika/exports/<object>/<dump>/`. The dump id is a UUIDv7 that
  Control generates. `__fabrika/` is reserved in the bucket, and the build refuses a file kind of that name (ADR-0069).
- **Retention.** A dump is kept 30 days. An R2 lifecycle rule on both prefixes, which the environment's deploy writes,
  expires it. Control lists only the backups its record holds, and never offers one older than 30 days for a restore.
  The deploy does not write the rule yet: oblaka's bucket resource has no lifecycle option, so until it has, a dump
  outlives its retention in the bucket (backlog 237).
- **A removed file's bytes outlive its row by the installation's file retention,** `FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS`:
  60 days by default, 30 at least, 365 at most. Removing a file queues its key (a tombstone), and the sweep deletes the
  bytes only once the key is past the window. The sweep runs only in the object that serves, in `open`, and that
  object's file rows and tombstones always come from one consistent point: its own history, an in-place rewind, or the
  import of a consistent dump, which carries both tables. So the sweep never deletes a file its own rows reference, and
  a restored row keeps its file's original key. The window protects the states that do not serve. A backup's files
  outlive the backup: a file deleted after the backup was taken stays at least 30 days, which is as long as a backup is kept.
  A side restore to T (§9) leaves the rewound original and its `rewound` backup with rows that reference files the
  clone deleted after T, and the clone tombstones and sweeps those, so their bytes stay until the retention after their
  deletion. T is at most 30 days back and the backup is kept 30 days after the restore, so the default 60 covers the
  backup's whole retention; a shorter one loses such files before the backup expires, once the shorter window from
  their deletion has passed. The floor is the point-in-time recovery window: an in-place rewind reaches 30 days back
  and must find every file its rows reference.
- **Access** follows ADR-0069 §2: `data.read` lists backups. Downloading a backup's dump is `data.dump` naming the
  backup (a global grant only, in no device preset, audited before the links leave, as for a provider's backup):
  Control hands two short-lived presigned links, the data and the manifest, and `fabrika control dump --backup`
  writes the dump into a new SQLite file, each part and table checked against the manifest. A `rewound` backup is the
  one way to read the rows a side restore put back to its time.

### 6. The importer

`POST /__fabrika/ops/import` loads a consistent backup into a fresh object, before boot. Control first publishes the
target `inspect` under the import operation's generation, and every step carries it. Every step runs in the barrier's
turn, holding it across its R2 reads, and is refused as `serving_object` on the object of ordinary traffic before it
reads anything.

1. **`begin`** reads the manifest and refuses it as `invalid_manifest` when it does not parse or is too large, and as
   `fuzzy_dump` when it is not consistent. It refuses a target that holds any table as `not_fresh`. It writes an import
   marker that names the backup into the target's KV storage, then applies the migrations up to the manifest's ledger:
   each bundle of the release must begin with exactly the manifest's files and checksums, files after them are not
   applied, and any difference is refused as `ledger_mismatch`. The resulting `sqlite_schema` must equal the manifest's
   DDL, each statement compared in its layout-free form (`layoutFreeSqlite`: comments and runs of space between tokens
   as one space, strings and quoted names byte for byte), because SQLite keeps a statement's text as the runtime handed
   it over and runtimes differ in the comments they keep (workerd keeps them; Lopata writes each as a space). The
   schema rule's plan of it must list the manifest's tables in the manifest's order (`schema_mismatch`).
   It then clears the target, in one `transactionSync` that also records in the marker that `begin` is done:
   - it drops the triggers, so that no trigger fires on a removed or a loaded row;
   - it sets every deferred column of every table the manifest lists to `NULL`, which the schema rule guarantees each
     can hold;
   - it deletes every row of those tables in reverse load order, children before parents, so no foreign key is
     violated and no `ON DELETE` action reaches a row still there. The migrations' seed rows go, and so do
     `sqlite_sequence`'s, so a loaded row never collides with a seed, a seed the source deleted never survives, and an
     `AUTOINCREMENT` counter is the source's.

   The rows it deletes are the ones this release's migrations wrote into an empty database in the same step, so
   clearing costs no more than migrating did. It answers the number of parts. A `begin` retried on a target whose
   marker names the same backup resumes after what its marker records: it applies the migrations still missing and
   clears, or, once `begin` is done, answers again.
2. **`part`** _n_ reads the part by its byte range and refuses it as `part_mismatch` unless its size and SHA-256 match
   the manifest, and when it decompresses to more than 16 MiB or holds more than 50 000 rows; it stops decompressing
   at the bound. It inserts the rows with their rowids, by the keyset, in one `transactionSync`, which re-reads the marker
   and records the part's receipt in it, so a retried or overlapping part loads nothing twice. It writes every value through §3's bindings, and the
   columns of a deferred foreign key as `NULL`. The ledger's tables load like any other, so the restored ledger keeps
   its original times. It answers the rows it loaded and how many have a deferred key to set.
3. **`link`** _n_, once every part is loaded, sets the deferred keys of part _n_'s rows by their keyset, in one
   `transactionSync` that records its receipt. Control calls it only for the parts that reported deferred rows.
4. **`verify`** reads the tables back from a cursor with the producer's projection and fold, and compares each
   finished table's count and hash with the manifest (`verify_mismatch`, naming the table). A step reads at most 50 000
   rows and about 128 MiB of lines, in pages of at most 1 000 rows and 16 MiB. The rows alone do not bound it: 50 000
   rows of 20 kB took a Durable Object 28 to 32 seconds of CPU, and a request gets 30. An application on a framework
   release before this bound has the rows' alone, so a restore's deploy whose version verifies raises that version's CPU
   limit to 120 seconds, as long as Control waits (§9). No other deploy names a limit, so the next one returns the
   Worker to the default. The step records in the marker
   the cursor it handed out, and the last step's cursor with its answer, so a step retried after a lost answer answers
   the same. Any other cursor, or a mismatch, clears that progress, and so does any later part or link.
5. **`complete`** refuses as `part_mismatch` unless every part and every needed link has its receipt, and as
   `verify_mismatch` unless a verification ran to its end since the last write. It recreates the triggers from the
   manifest's DDL, compares the whole schema again, clears the marker and keeps a completion receipt that names the
   backup, so a retried `complete` answers the same. Control may then publish the object `open`.

**`discard`** wipes a target with `deleteAll()`. The object accepts it only in `inspect`, holding an import marker, and
when it is not the object of ordinary traffic.

**Invariant: an object that holds an import marker never boots and never leaves `inspect`.** The barrier refuses a
transition out of `inspect` as `wrong_mode` while the marker exists, checked in its turn, and the object refuses
ordinary traffic, a boot and a migration while it holds one. A half-loaded clone can therefore never serve.

**Foreign keys are checked immediately.** A key the load order satisfies is checked as each row goes in. A deferred key
is written `NULL` and set by the link pass once every row is in, and that update is checked at once too: its parent row
is loaded, and the parent's key column is never deferred, so it holds its final value. A violation throws inside its
step's `transactionSync` and rolls back that step alone, so no violation can reach the end of a request and reset the
object. The schema rule refuses an `INITIALLY DEFERRED` key, the one kind SQLite checks only at commit.

### 7. Rehearsal

**A backup is verified by importing it.** Every backup is imported into the scratch object `rehearsal`
(`begin`, the parts, the links, `verify` to its end) and then wiped with `discard`; it sends no `complete`, which would
clear the marker `discard` requires. Control fences `rehearsal` in `inspect` at the backup operation's generation first. Every deploy at a gated release lists `rehearsal` in
`FABRIKA_APPLICATION_OBJECTS`, so the ops channel reaches it; ordinary traffic never does. A rehearsal that finds the
object not fresh, after an earlier one died, discards it first. A backup whose rehearsal fails is recorded as failed.
The read-only migration phase (ADR-0069 §3) verifies its backup with this rehearsal.

**A daily backup, or one a person starts, relies on the last rehearsal instead, for at most 30 days.** A rehearsal re-imports every row, and a
Durable Object bills each row it writes, so each rehearsal writes the whole database again. Such a
backup taken while the environment's newest passed rehearsal, with no failed or abandoned rehearsal after it, passed
less than 30 days ago is recorded succeeded with no rehearsal of its own, naming that backup and when its rehearsal
passed; the CLI and the console read it as `skipped`. Nothing in the dump decides it: changed rows, a changed schema or
ledger, a new release or contract are rehearsed by the first backup after the interval, and a failed rehearsal is
retried by the next backup. A migration's backup in the read-only phase
(ADR-0069 §3) and a restore's backups are always rehearsed, so the schema a migration starts from is rehearsed before it
applies; the migrated schema waits for the next interval. The backup list shows when the rehearsal a dump relies on
passed and flags one older than 30 days.

### 8. Schedule

- **Every day, while the application writes.** Control's existing `*/5` cron starts a backup for each environment that
  has a domain, a gated release, no opt-out, and no succeeded backup from the last day. It uses the second producer
  (§2): the operation starts at its `backup` step with the object `open`, sends the object one request, a diagnostic
  `begin` for the bookmark, and hands the job to the provider (`ProviderDatabaseExports`). Each pass asks how the job
  stands and leaves; the one that finds it done checks the manifest, records the parts and rehearses (§7). One export
  runs at a time in an installation, since Cloudflare serves two per account. A provider without such exports gets no
  schedule: a platform must not stop an application's writes by itself every day.
- **It gives way.** Control's record reads `open` during such a backup, so no deploy, suspension or person waits for it.
  A migrating deploy, or any other data operation, ends it: the backup fails as `superseded`, its job is stopped, and
  the schedule tries again an hour later. It ends after twelve hours without an answer, and after fifteen minutes when
  the job could not be started, since it holds the installation's only turn. It is never recovered: a recovery closes
  the object. A pass that carries on its rehearsal publishes nothing to the serving object, where a new generation
  would refuse the writes already admitted.
- **A failed backup never falls back to `read-only`.** It is tried again an hour after it ended, at a new bookmark. From
  twelve hours after the first failure since the last good backup, which is then at least 36 hours old, each further
  attempt reports to the environment's own Operations as one issue (`BackupFailing`). A backup that cannot even start
  leaves no record; it is reported at most hourly once the last good one is 36 hours old, unless a person closed the
  environment. While a restore, a relocation or a migration runs, every second pass begins with the backups, and the
  environments take turns, so neither holds up the other. Until a backup succeeds, the 30-day
  point-in-time recovery Cloudflare keeps (§9) and the earlier backups cover the data. That history belongs to one
  object, so it starts again with the clone of each restore or import; the frozen original keeps what came before.
- **By a person.** `data.start` with kind `backup` (`data.manage`, the console's "Back up now") records the same
  operation, and the cron drives it.
- **Under `read-only`.** A backup of an object that must stop writing anyway, which a restore's and the read-only
  migration phase's are, and any backup of a provider without exports, uses the object's own export: the operation
  publishes `read-only`, waits for the acknowledgement, takes the consistent backup, opens the object at a new
  generation, and then rehearses. The rehearsal reads the stored backup, so it runs after the object reopened. A pass is
  bounded in time and in the backups it continues, and a backup that does not finish continues in the next pass, with
  the object `read-only` in between. The exporter binds a dump to the stretch of modes that write nothing its `begin`
  ran in (§2), which a pass that publishes `read-only` again at a new generation does not end, so the next pass continues
  the dump. A dump whose stretch ended starts again under a new dump id; the old upload is never completed, and the
  bucket's lifecycle expires it. Control records a backup's outcome in the same write as its operation's next step. A
  backup starts only while Control's record leaves the object `open`.
- **Before a migration.** A deploy that brings a pending application migration to an environment at a gated release
  runs as one `migrate` operation under the deploy lease. When the candidate's release records the migration bookmark
  (ADR-0069 §3), the operation takes no backup and restricts nothing: the old version serves until the new one has
  migrated, and the restore point is the bookmark its record holds. This holds for a `dataLoss` migration too: it gets
  no dump and no window. The operation's deploy, the version check of the `migrate` answer, and the automatic recovery
  are ADR-0069 §3's. A candidate before that release gets the read-only migration phase: `read-only`, the backup, its
  rehearsal, the operation's own deploy, the migration request, then `open` at a new generation; a failed backup or
  rehearsal reopens the object and does not deploy. A migration is pending when one of the candidate's application
  migration files is missing from the object's ledger, which Control reads with `inspect`; the published snapshot
  proves nothing, because a published file has not run while its version never booted. The rule applies once the
  version running installed the ops channel, which Control knows from the last succeeded deploy, not from the latest
  publication: a publication precedes the provider, and a run that failed after it changed nothing that runs. A
  version without the channel (an older release, or a gated one deployed without a domain) gets a plain deploy, and
  the object migrates on its cold start. An object whose installed channel does not answer gets no deploy. A migration
  that may change stored data (any `dataLoss` statement) gets no plain deploy: without an installed barrier Control
  refuses the run ([ADR-0050](0050-approved-access.md)). The operation's deploy is the run's own. In the read-only
  phase, a deploy or a migration that fails leaves the object restricted, for a recovery, except a deploy that no
  provider accepted or whose provider reports it failed before its first migration or deploy (`untouched`: a failed
  build, check or provisioning): nothing that runs changed, so Control opens the object again.
- **Opting out** concerns the daily backup only. A migrating deploy's bookmark, and the read-only phase's backup, belong
  to the migration and always run.
- An environment on an older release gets no backups, and the console says so.

### 9. Side restore

The one flow built for "the data as it was at time T". Everything runs as one Control operation `<op>`, under the
environment's deploy lease and `data.manage`. Starting it only records it, with its target time and original, in one
write; Control's maintenance pass owns it and drives it a bounded stretch at a time, so no request's lifetime bounds it.

1. **List the clone.** The operation's own deploy adds `application-<op>` to `FABRIKA_APPLICATION_OBJECTS` and leaves
   `FABRIKA_APPLICATION_OBJECT` as it is. The ops channel reaches only a listed object (ADR-0069 §1), and listing it
   before the freeze keeps a deploy out of the read-only window. The operation is refused when the list already holds
   16 names. Control then inspects the clone: an answer proves the deployed version lists it, and a refusal, from a
   runner that does not forward the pointer, fails the operation before anything is frozen.
2. **Freeze** the serving object: `read-only`, then the acknowledged drain.
3. **Back up** consistently, and rehearse the backup.
4. **Import** the backup into `application-<op>`, published `inspect`, and verify it. Control records each step the
   clone answered, so an import that takes several maintenance passes, or whose step was cut, goes on from there: it
   loads no part twice and verifies from the last recorded cursor, however long the whole verification takes.
5. **Make the clone authoritative.** Publish the clone `open` and the original `inspect`, so the original never boots
   again. The operation's pointer deploy then writes `FABRIKA_APPLICATION_OBJECT=application-<op>` and keeps both names
   in `FABRIKA_APPLICATION_OBJECTS`. The clone boots, finds an equal ledger, repairs its scheduler and serves. Before
   anything is rewound Control confirms it. First `prepare` on the original: it is refused as `serving_object` while
   the deployed version still sends traffic there. The original's running instance keeps the replaced version, which
   still names it the serving object, until Cloudflare's deferred code update reaches it, so Control asks again every
   10 s until the pointer deploy's end plus `NEW_VERSION_DEADLINE_S`. Only a refusal past that deadline points traffic
   back, which loses nothing, since the clone served no ordinary request. Then `migrate` on the clone, which answers
   only once it booted, and only while it is published in a mode other than `inspect`. A view without a boot failure proves nothing, since `inspect`
   never boots. Nor does a view with one, or a lost answer: the failure lives in one instance's memory, and an earlier
   instance may have booted and served writes. So once traffic moved, nothing points it back, and the operation waits
   for the clone's boot.
6. **Rewind the original**, once the clone serves. `POST /__fabrika/ops/restore` runs three steps:
   - **`prepare`** writes the sentinel, the operation's id, into the original's KV storage, and answers the current
     bookmark and the bookmark of T (`getBookmarkForTime`). When the operation restores to a migration's record, it
     names the record's bookmark instead of a time, and `prepare` answers it as the target: `getBookmarkForTime` is
     approximate, and the record's bookmark is the exact point before the migration's transaction. It can resolve T
     to a bookmark up to about a minute early, so a restore to T may lack rows written within about a minute before
     it ([measured](../reference/cloudflare-platform.md#a-durable-objects-sqlite)). Control persists the target
     bookmark, the pre-restore bookmark and the sentinel before it arms anything.
   - **`arm`** calls `onNextSessionRestoreBookmark(target)`, answers the undo bookmark, and then aborts the object, so
     its next session starts restored. The answer may be lost to the reset.
   - **`verify`**, after the reset, answers whether the sentinel is still there. Absent means restored. Present means
     the restore did not happen, and the operation arms again. Control then checks the expected schema through the
     view before anything is exported. A retry reconciles against the recorded state and never arms blindly.
7. **Recover the rows.** Once the rewind is checked, the operation backs the original up, still `inspect`, as a
   consistent backup (§2) under `__fabrika/backups/`, and rehearses it (§7). That backup, marked `rewound` in the
   environment's backups with each table's row count, holds the rows at T. A failed export or rehearsal fails the
   operation `export_failed` with the clone serving and the original `inspect`, holding the rows at T; no verb takes
   that backup again yet (backlog 318). An author-written job or migration applies what is needed to the clone; that step is
   application-specific.
8. **The clone stays authoritative.** Going back is a new side restore in the other direction, never a pointer flip:
   `fabrika env restore <app> <env> --backup=<id>` serves a recorded backup again, the `rewound` one included (below).
   The original is deleted after the retention period.

**Serving a recorded backup again.** A restore names `backup`, one of the environment's recorded backups, instead of
`at`; exactly one of the two. Steps 1 to 5 run as above, except the import source of step 4: the clone loads the chosen
backup's dump, not the freeze backup. The start holds the backup's manifest to what Control recorded of the export
(`describes`: the dump, the object, the bookmark, each part's size and SHA-256, each table's count and hash) and records
its digest (`opsImportDigest`, ADR-0099), which also covers the ledger and the DDL. Right before step 4 loads, Control
checks the backup's expiry again (`backup_expired`) and reads the manifest again, which must still describe the backup
and have that digest (`import_mismatch`); every importer step, retries included, names the digest, and the importer
holds the manifest it reads itself to it, so a manifest and parts replaced after Control's read load nothing
(`digest_mismatch`, recorded as `import_mismatch`). Each of these fails the import, as a refused load does. Steps 6 and 7
do not run: the operation ends once the clone serves. Step 5's `prepare` still goes out, since it is what proves the
pointer moved; the object answers `bookmark_unavailable` only past its `serving_object` check, so that refusal proves it
as well, and the operation goes on to the clone's boot, as an import's does. Nothing is armed and no `rewound` backup
is taken. The original stays `inspect` with the data as it was frozen, which the freeze backup holds too: what was
written since the chosen backup no longer serves, and is kept there for an operator to read, as the rows at T are after
a restore to T. The operation records the backup (`restoreBackup`) and the digest, and a recovery treats it as a restore
to T up to step 5.

The start, directly and when an approved request executes, refuses a backup that is not the environment's (answered as
an absent one), not `succeeded`, expired, or whose manifest is gone or no longer describes it; an environment whose
deployed framework release is before the importer that holds every step to a digest (`framework_too_old`, the floor an
import has); and a backup whose migration ledger is not the serving object's (`ledger_mismatch`): the clone runs the
deployed version, whose importer applies exactly the manifest's ledger. That is the mismatch the start can see. One the
deployed code hides, a version older than the database whose bundle lacks a migration the ledger names, surfaces only
at the import, after the freeze, as for a restore to T: the import fails and the original opens again. Deploying older
code does not change the serving object's ledger, since the runner tolerates a database ahead of the code, so a backup
taken before a migration the object applied since is not served this way. It is a `data` operation under
`data.manage`, as a restore to T is, and on a protected environment a key's start waits for a person in the same way;
the request's page shows when and by what the backup was taken and of which object, and that every write since stops
serving. It takes no grant of its own: the rows are the environment's own, and no row is lost, since the writes since
stay in the freeze backup and the original. The start is audited as `data.start` with the backup's id.

Serving older rows runs the application's work again. A job that was pending in the backup is pending in the clone, and
the clone's scheduler repair (ADR-0065 §5) runs it, also when it completed after the backup was taken: its external
effects (an email, a payment, a call to another service) already happened and happen again. Nothing in the platform
knows which; the operator reconciles them before restoring, through the application.

The chosen backup's rows name keys in the environment's own files bucket. A file removed after those rows were current
keeps its bytes for the file retention after its removal (§5). With the default 60 days that outlasts the backup's
30-day retention, also for a `rewound` backup, whose rows are up to 30 days older than the backup; a shorter retention
can leave such a row naming a file whose bytes the sweep already deleted. The clone's file rows and tombstones come from
the backup, so its own sweep never deletes a file its rows name. A file stored after the backup is named by no row of
the clone and swept by no object, so its bytes stay with the writes since.

That protects the state that serves, not the one kept. Going back and forth between two histories, such as serving the
freeze backup of a `--backup` restore again to undo it, serves the other history's tombstones: the files that history
removed after the first backup was taken, which the state now kept `inspect` still names. The serving clone sweeps them
once the file retention after their removal has passed, which may be soon after the restore. So a kept state's stored
files are kept for the file retention after the served history removed them, not as long as the state is kept; its rows
are kept in full (backlog 325).

**The pointer lives in Control.** Control records each environment's serving object and object list
(`app_env_application_objects`), and every deploy of a release that serves the ops channel writes them as
`FABRIKA_APPLICATION_OBJECT(S)`, so an ordinary deploy after a restore keeps traffic on the clone. Only a restore's own
deploys move the record, in the same write as the operation's next step. An environment without one gets the defaults,
`application` and `application,rehearsal`. A recovery that opens past a restore, also through a recovery of an
interrupted recovery, keeps the object that may hold writes, and only where traffic goes. The clone, once a provider
accepted the pointer deploy, nothing showed the clone served no request, and `prepare` proves the pointer moved off the
original (or `serve` recorded that it did). It does not wait for the clone's boot: once the clone is `open` and the
original `inspect`, the environment is open on a broken deploy, which an ordinary deploy of a fixed version repairs.
Only the rewind needs the boot answer. Otherwise the original, pointed back first; a recovery after a failed deploy back
starts a new one. While a restore's deploy has no
outcome, or an answer is unclear, the recovery waits.

**Invariant: point-in-time recovery never touches the object of ordinary traffic, except to rewind a migration that
committed and never booted.** The object refuses `prepare` and `arm` as `serving_object` while it is
`FABRIKA_APPLICATION_OBJECT`, and as `wrong_mode` unless it is `inspect`. The one exception is below.

| Failure                                          | Outcome                                                                                                                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control dies mid-operation                       | The next maintenance pass fences each object at its step's mode and resumes from the recorded step                                                                           |
| The listing deploy fails                         | Nothing is frozen; the operation fails and the environment is as before                                                                                                      |
| The backup or its rehearsal fails                | The original reopens at a new generation; the operation fails                                                                                                                |
| The import into the clone fails                  | The clone is discarded and the original reopens; the operation fails: a retry of that backup would too                                                                       |
| The frozen restore records no progress           | After 12 passes that began at the same record, about an hour, the pass opens past it as an `open` recovery does (`no_progress`); the clone stays listed                      |
| The rewound original's backup records none       | After the same 12 passes the restore ends `export_failed`, the backup `no_progress`: the clone, asked once more to be `open`, serves on, and the original stays `inspect`    |
| A chosen backup no longer describes its parts    | Refused at the start; found at step 4, it fails the import as above                                                                                                          |
| A chosen backup's manifest is replaced           | Found by Control at step 4 (another digest), or by the importer at its own read (`digest_mismatch`): it fails the import as above                                            |
| A chosen backup expires before step 4            | Found at step 4 before anything loads (`backup_expired`): it fails the import as above                                                                                       |
| The pointer deploy fails                         | Not accepted, or reported as changing nothing: the original opens again, the clone `inspect`. Else the confirmation decides                                                  |
| The clone does not boot after the pointer deploy | Traffic stays, nothing is rewound; an `open` recovery settles on the clone, a fixed deploy repairs it                                                                        |
| Traffic did not move after the pointer deploy    | `prepare` is refused as `serving_object` past the deadline, the original `inspect` until then; the same deploy back, and the original opens                                  |
| T lies outside the recovery window               | `prepare` is refused as `bookmark_unavailable`; the clone keeps serving; nothing is lost. A restore of a backup or an import names now as T, and goes on to the clone's boot |
| The answer to `arm` is lost                      | `verify` decides: an absent sentinel is a restore; a present one arms again. A restore of a backup arms nothing                                                              |
| The object did not reset after `arm`             | `verify` finds the sentinel; the operation arms again, three times at most, then fails; the clone serves                                                                     |
| The rewound original shows an unexpected schema  | It stays `inspect`; the clone keeps serving; an operator investigates. A restore of a backup rewinds nothing                                                                 |
| A write arrives during the window                | Fenced by generation (ADR-0069 §3); a webhook gets 503 and retries                                                                                                           |
| Two objects in one isolate                       | Per-object runtime state keeps them apart; the original is `inspect` and never boots                                                                                         |
| The files bucket is shared                       | The original runs no sweep; the tombstones keep the bytes its rows at T reference, for the window                                                                            |
| The original keeps billing storage               | Until it is deleted                                                                                                                                                          |

**The in-place rewind of a failed migration.** A migration that committed but whose version never booted
(ADR-0069 §3) is rewound on the object that serves, to the bookmark its migration record holds, by the same three
steps. The object accepts `prepare` and `arm` on itself only when all of these hold, checked in the barrier's turn:

- it is published `inspect` under the operation's generation, so nothing boots or writes;
- its migration record says `committed` and has no `booted`, so no ordinary event ran since the commit, and the rewind
  loses no write;
- the object runs a gated release. Every boot of one writes `booted` into a record that lacks it before its first
  ordinary event, so no gated version served since the commit. A release before the gate has no such exception, and
  refuses the rewind as it refuses any rewind of the serving object;
- the target is the record's bookmark before the migration, and nothing else;
- the object runs the Worker version the record names (ADR-0069 §3). Every upload after the migration, a deploy or a
  secret or variable change, makes another version, so a record that a release before the gate may have served over
  since, or that an earlier operation left, cannot be rewound.

Control asks for the rewind only within the operation whose `migrate` answered the record, before that operation's own
redeploy, and never returns to it after. The version guard holds because the platform deploys only new versions,
never an earlier one or a split (ADR-0069 §3). A refused rewind fails safe: nothing is rewound, and the operation takes
ADR-0069 §3's branch for a record it cannot rewind. A `verify` that finds the sentinel gone records `rewound` in the
record, so a later boot never marks a rewound migration `booted`, and the record is never rewound again.

Control then redeploys the last succeeded run's commit and, once the failed version's instance is gone (ADR-0069 §3),
opens the object at a new generation. The undo bookmark `arm`
answers is recorded like a side restore's. If `verify` finds the sentinel three times, the object stays `inspect` for an
operator, and nothing was lost. Probe 7 exercised the in-place restore's failure boundaries on a live account
(2026-11-26): an `arm` whose answer the abort loses still restores, so `verify` decides; an armed object that is not
reset keeps its writes only until its next reset, which restores and discards them, so `arm` runs only in `inspect`; and
the undo bookmark brings the rewound writes back. So a rewind that fails once an `arm` went out leaves the object
`inspect` too: a refusal before the first `arm` alone rewound nothing for certain. Nothing opens the object while an
`arm` is outstanding. Control first publishes a transition, which the object acknowledges only after the `arm`'s reset,
since the `arm` holds the barrier's turn until it and `verify` takes none; then it `verify`s. A present sentinel spends
the `arm`; an absent one is a rewound object, which opens, by any path, only once its rollback deploy succeeded and the
wait after it passed, as the automatic path requires, or as a recovery that rolls back and opens requires
(ADR-0069 §3), which is the way out of a stopped rewind. No usable answer keeps it shut.

**Not built: an in-place restore of an object that served.** Rewinding an object that served writes discards them,
and restoring forward rests on the forward restore succeeding, which is unprobed. The whole environment goes back as a
side restore of a recorded backup instead (above).

### 10. The timers view

`POST /__fabrika/ops/timers` reads the pending-work tracker (ADR-0069 §2): every live timer and `waitUntil` promise of
the isolate, with the stack that registered it, oldest first, at most 500 and the count of the rest. `track` switches
the tracker on or off first. Its scope is the isolate, not the object named: global timers belong to no object, so
every object the isolate hosts shares the switch and the records, and a request naming one object reads and switches
them for all. It lives in memory, and only the isolate's eviction resets it; the next isolate's tracker is off. Each
stack is scrubbed of credential shapes and bounded in frames and bytes. It is diagnostics: it writes nothing and
carries no generation. It holds no row, but a stack may name the application's code paths, so it is
`data.content.read` only.

### 11. The wire

| Operation | Steps                                                    | Generation                                                              |
| --------- | -------------------------------------------------------- | ----------------------------------------------------------------------- |
| `export`  | `begin`, `part`, `complete`                              | the published one for a consistent backup; none for a diagnostic export |
| `import`  | `begin`, `part`, `link`, `verify`, `complete`, `discard` | every step                                                              |
| `restore` | `prepare`, `arm`, `verify`                               | `prepare` and `arm`                                                     |
| `timers`  | one                                                      | none                                                                    |
| `erase`   | `look`, `erase`                                          | none; only an object outside the jurisdiction serves it (ADR-0113 §5)   |

Every request names its `object`, as ADR-0069's do. Inside the prefix the uniform refusal and the stale refusal stay as
ADR-0069 has them. A step the object refuses after authentication gets 422 with a reason and, where one is at fault,
the table's name. Every answer is parsed by the wire's strict parser. Every reader of a manifest, a complete answer
included, refuses one whose `JSON.stringify` exceeds 4 MiB in UTF-8.

### 12. Moving the files bucket

R2 cannot change a bucket's location, and oblaka adopts an existing bucket by its name wherever it is, so an
environment created before the installation set `FABRIKA_CLOUDFLARE_LOCATION_HINT` keeps a bucket that may sit on
another continent than its object, which reads its maintenance state from it at every cold start. Measured with Workers
traces on a production installation: the object in EEUR, the bucket in WNAM, 185–314 ms for each of the two ops records
a boot reads. A move is a new bucket and a copy, and the bucket holds what this ADR and ADR-0069 keep out of SQLite
and KV: the state, the migration record, the frozen records and the dumps. Losing or rewinding any of it is data loss.

**Everything runs as one Control operation `relocate`,** started by a person with `data.manage`
(`fabrika env relocate-files <app> <env>`), never by `platform upgrade`. Like a restore, starting it only records it,
and the maintenance pass drives it a bounded stretch at a time under the environment's deploy lease.

**The pointer lives in Control,** beside the object pointer: `files_location` on `app_env_application_objects`, null
for the bucket the environment was created with (`<env>-<app>-files`), a location hint `h` for `<env>-<app>-files-<h>`.
Every deploy sends it, and the deployer binds that bucket. Only a relocation's `confirm` and a recovery past its deploy
move it, each to the bucket the application Worker is found to bind.

1. **Start** refuses an environment that does not serve the data operations, has a running operation, is not open, has
   no succeeded deploy to redeploy, an installation without a location hint, a bucket already at the hint, and a target
   name that is not a valid bucket name or already exists.
2. **Create** the target near the hint. A reported location other than the hint fails the operation
   (`relocation_location_mismatch`); nothing is frozen.
3. **Scan** the source. An object larger than one copy request takes (below, `object_too_large`), or a key the provider
   cannot name in a signed request (`object_key_unaddressable`), fails the operation; nothing is frozen. Then one real
   copy: the source's first object is copied into the target and read back, so a copy the storage refuses (a permission
   the token lacks, a bucket it cannot reach) fails here, with the environment still open.
4. **Freeze**: `closed` on the serving object and `inspect` on every other listed one, each acknowledged. Neither mode
   boots the application, so nothing but Control's own transitions writes the bucket until it opens; an object that
   holds a half-loaded import refuses to leave `inspect`, so it is not moved out of it.
5. **Copy** every key with R2's S3 `CopyObject` and the metadata directive `COPY`, inside R2, the cursor recorded after
   each object and the pass's time checked before each, so a pass that stops mid-page copies no recorded object again.
   Control derives the S3 credentials from the account token it holds, as Cloudflare documents.
6. **Verify**: the same keys in both listings; per key the size, the etag where the source was uploaded in one part
   (its MD5), every HTTP and custom metadata field, and for an object uploaded in parts the SHA-256 of both copies over
   consecutive 64 MiB ranges, the cursor recorded after each key and each range. A key that differs is copied once more,
   the key recorded so a later
   pass does not copy it a third time; a second difference, or a key only the target holds, fails the operation
   (`copy_mismatch`) and opens the source again.
7. **Point**: the operation's own deploy redeploys what runs with the target as the files bucket and replaces the
   running version at once, as a rollback deploy does (ADR-0069 §3). One no provider accepted opens the source again
   and fails with the side restore's `point_failed`.
8. **Confirm** reads which bucket the application Worker binds. The target: the pointer moves in the same write as the
   step, and the operation waits, across passes, until no instance of the old version can run: the deadlines a
   migration's deploy uses, 30 s once Cloudflare confirmed the immediate update, otherwise 360 s (the pinned 300 s
   `max_delay` and a margin; `confirm` runs in a later step than the deploy, so it holds no reported delay). The source: the runner dropped the field it does not know, and the operation fails (`bucket_not_bound`) and
   opens the source, the pointer unmoved. Anything else fails `unexpected_bucket`, the environment `closed` for an
   operator.
9. **Seal** the source: Control writes `inspect` at a fresh generation into each listed object's state in the old
   bucket, so a version that binds it again (a downgrade, a runner older than Control) serves nothing instead of
   writing beside the moved data.
10. **Open** at a new generation, once the application Worker is read to bind the bucket the pointer names; any other
    binding fails `unexpected_bucket` with the environment closed. The old bucket stays until a person deletes it.

**A refusal for good.** A files request R2 answers with a 4xx other than 408 and 429, through its S3 or its REST API (a
bucket's creation or location, the Worker's binding), does not change on a retry, so it is not left to the next pass;
`create`'s 409 (the bucket exists) and `location`'s 404 (it does not) stay answers. Before the freeze it fails the operation, the environment open
(`files_refused`); once frozen and before the pointer moved, the environment opens on the source first; at the confirm,
when the deployed version may bind the target, it stays closed for an operator (`files_refused_closed`, as does a
recovery's binding read); a refused seal, after the pointer moved, opens on the target with the source unsealed
(`seal_refused`), for a person to delete, in the relocation and in its recovery alike. A pass that resumes a relocation,
or its recovery, at `open` checks the binding before its fence, which publishes `open` too. The status and the storage's error code are recorded on the operation (`filesRefusal`), never a
message or a body. Any other error leaves the step to the next pass.

**What "the same" means.** The verify proves each key equal at the moment it compares it. The application does not
write the source once frozen, but a successor's fence writes the serving object's state record there, so a fence after
the verify compared that key leaves the target an older `closed` record than the source's. Nothing reads it as current:
every later publish writes a higher generation.

Stored etags do not move with the objects, and nothing needs them to: a file's recorded version is read only for a
kind that scans, which Cloudflare refuses; the state and the migration record condition their puts on an etag the
instance read at its cold start, which the new version takes from the new bucket; and a dump's part etags live in
Control's record only while an export runs, which the deploy lease excludes.

**Verified against R2** (`files-relocation.live.test.ts`, 2026-12-02, a WNAM source and an EEUR target): S3 credentials
derived from an account API token with R2 write list both buckets; the bucket location reads `wnam` and `eeur`; creating
an existing bucket leaves it as it is; `CopyObject` copies across locations, keeping a single-part object's etag and its
HTTP and custom metadata; a multipart source (`…-2`) gets another etag in the copy, a plain MD5-shaped value, so only
the SHA-256 of its bytes proves it equal, and those matched.

**The copy limit.** Cloudflare documents 5 GiB less 5 MiB as the most one upload request, or one copy into a part,
takes; `CopyObject`'s own limit is not documented, and the live probe did not reach it. The operation refuses an object
above that size at the scan, before anything is frozen.

| Failure                                                 | Outcome                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Control dies mid-operation                              | The next pass fences at the step's mode and resumes from the recorded cursor                                              |
| The target lands elsewhere than the hint                | Fails before the freeze; the empty target is left for a person                                                            |
| An object above the copy limit                          | Fails at the scan, or at the copy for one written since, opening the source                                               |
| A key differs twice                                     | Fails and opens the source; the target is left for a person                                                               |
| The point deploy is not accepted                        | Opens the source; the pointer never moved                                                                                 |
| The deployed version binds the source (an older runner) | Opens the source; the pointer never moved                                                                                 |
| The binding cannot be read                              | Interrupted; the environment stays `closed`; the next pass reads it again                                                 |
| A recovery opens past the deploy                        | Waits out the old version; with the target bound, seals the source and moves the pointer; opens                           |
| A files request refused for good                        | Fails before the freeze; after it, opens on the source first; at the confirm, stays closed                                |
| A later deploy binds the old bucket                     | Its objects serve nothing until an operation opens them; a relocation's `open` and its recovery's check the binding first |

## Consequences

- Recovering old data never rewinds the data that serves.
- A daily backup refuses no write. Measured live (2026-12-24) on a synthetic object of 3.1 GB that kept writing: three
  exports in a row, 32 to 78 s each, exact at the bookmark, no refused write, and a commit's 99th percentile at 14 to
  17 ms. The object's own export kept a 2.6 GB database `read-only` for 28 minutes (2026-12-23); a restore still pays
  that for its freeze backup.
- **One large transaction can leave an environment without a new backup, for as long as it writes little.** Cloudflare
  documents that a transaction with more than 64 MiB of log stops the export's replay and marks it incomplete. Measured
  (2026-12-24) on objects that held 2 MB: 68 MB in one transaction exported whole, 75 to 90 MB did not, and 90 MB split
  into two transactions did. Time alone does not end it. In every case measured, on databases of 90 to 190 MB, it
  ended once the writes since Cloudflare's last base copy, the large transaction included, came to about the size of the
  database, which is when a new base seems to be taken. That is an observation, not a documented rule. It follows
  that a migration which rewrites the whole database exports at once (measured on 100 MB), and that one of 100 MB in a
  database of several gigabytes may block the backup until gigabytes more are written. Such a backup fails, is never recorded as good, and is retried and
  reported (§8). The point-in-time recovery still covers the state after the transaction: an object was recovered to a
  moment after it, exact. An older bookmark would only give the state before the transaction, which the previous backup
  already holds. An import writes at most 16 MiB a transaction (§6). A booting object applies every pending migration
  in one transaction (ADR-0069 §3), so what reaches the size is an application's own transaction or a deploy whose
  migrations rewrite a large table; splitting them into more files of one deploy changes nothing.
- The daily backup depends on an endpoint Cloudflare released in December 2026. If it stops working, the report above
  says so, and the recovery of the last 30 days and the backups under `read-only` do not use it.
- A backup is a copy apart from the object, in the same account. The export needs `Editor` on the application's Worker,
  which Control's token holds because it deploys it.
- The export container's disk must hold the database and its log one and a half times; a larger database is refused
  before the download (`export_too_large`).
- A migrating deploy at a release that records the bookmark is never read-only. The price: reading the rows from
  before a migration takes a side restore (6.5 min live, with its own read-only backup), or a backup taken before it. A bookmark is kept 30 days, as a dump is. It is gone with a deleted class or namespace, and nobody has
  checked whether it survives `deleteAll()`. Neither a bookmark nor a dump is a copy outside the account.
- An environment's bucket holds the backups of the last 30 days, and the pre-migration ones of the read-only phase. Every part but the last takes 8 MiB, so a
  dump of small, compressible rows is mostly padding.
- A schema the rule refuses (§2) cannot be backed up: a `WITHOUT ROWID` or virtual table, a table whose rowid no name
  reads, an `INITIALLY DEFERRED` foreign key, or a cycle of foreign keys whose columns cannot be `NULL` for a while.
  `begin` names the table, and the console shows it.
- Text survives byte for byte, valid UTF-8 or not; as hex it doubles in size before compression.
- No trigger fires while a backup loads; the importer drops the triggers and recreates them from the manifest.
- A side restore makes the service unavailable from the moment the original turns `inspect` until the pointer deploy
  completes; live (2026-11-20) that deploy took 72 s, and the whole restore 6.5 min, 2.5 of them waiting for the
  maintenance pass. It adds one name to `FABRIKA_APPLICATION_OBJECTS` until the original is deleted, and the list holds 16.
- The dump format is versioned, and a reader refuses a format it does not know. A change to the encoding or the hash is
  a new format.
- A side restore ran on a live account (2026-11-20): point-in-time recovery, its reset and the bookmark format hold on
  the happy path (the sentinel was gone and the ledger matched; the rows at T were not read then, since Control did not
  yet back the rewound original up, §9 step 7). Still built against the probes' dry runs and unconfirmed: its failure
  boundaries, R2's multipart limits for a dump of more than one part, and workerd decompressing a member with a large
  header comment (backlog 293).
- Serving a recorded backup again (§9) takes everything written since that backup off the serving data. It stays in
  the freeze backup and the original, which only an operator reads, so bringing any of it back is the application's
  work, as with rows at T. The restore lists one more object and has the restore's downtime, and the files stored after
  the backup stay in the bucket, billed, named by no row that serves. Jobs pending in the backup run again, also ones
  whose effects already happened after it, and the operator reconciles those first. Switching back and forth between two
  histories keeps the kept state's stored files only for the file retention after the served history removed them
  (backlog 325).
- Moving a files bucket (§12) closes the environment for the copy, the verification, the deploy and up to six
  minutes after it, and leaves the old bucket, billed, until a person deletes it.
- A removed file's bytes are billed for the file retention after its removal: 60 days by default, at least 30 (§5).
- On Zerops an application has no object, and nothing changes.
- **Rollout.** Backups, the migration phase and the side restore ship in framework 0.9.0, gated by
  `servesDataOperations`, which holds from `0.9.0-dev.5`: the 0.9.0 prereleases published before it serve the channel's
  `inspect` but not `state` or `migrate`, so their environments keep plain deploys and get no backup (ADR-0062). A
  migrating deploy without a backup, and the in-place rewind, follow ADR-0069's `recordsMigrationBookmark` gate on the
  candidate's release; a candidate before it keeps the read-only phase.
  - **Generated files.** The sidecar's `platform.yml` passes `FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS`; an existing
    installation gets that line when `init` is re-run, and until then Control reads it unset, the default 60. The
    environment's next deploy at a gated release writes the R2 lifecycle rule and lists `rehearsal`; `platform upgrade`
    alone changes no application.
  - **Environment variables.** That deploy writes `FABRIKA_APPLICATION_OBJECTS` with `rehearsal`; a side restore's
    deploys add the clone. An environment on an older pin gets neither. Every deploy of an object release after the
    Control stage writes `FABRIKA_FILE_RETENTION_DAYS`, Control's value, 60 by default, 30 at least; an object that
    finds none reads 60, and one that cannot read it does not boot. An application pinned to a framework that does not
    read it ignores it and keeps 30 days.
  - **Provider state.** An existing environment gets its first backup once that deploy ran, and its
    bucket gets the lifecycle rule on the same deploy. Control's schedule state arrives through its own migrations on
    upgrade and starts empty. `platform upgrade` deploys the runner Worker, its image and Control, which start the daily
    backups again, the applications unchanged. An opt-out stored before holds, so an environment switched off takes none
    until a person switches it on. A backup still running under `read-only` during the upgrade ends as it began. The relocation's record and the files pointer (§12) arrive the same way; the pointer is
    null for every existing environment, which keeps binding the bucket it was created with, and nothing moves until a
    person runs the operation. A CLI older than the operation reads only the kinds and steps it knows, so its
    `env operations` refuses an environment's list while a relocation is among its newest 100 operations; every other
    command reads as before. The CLI reads a kind or step it does not know as a word since, so the next one does not.
    The operation's `filesRefusal` is a field an older CLI drops. A restore of a recorded backup records its backup and
    its manifest's digest in two nullable columns (`0066_restore_backup.sql`), which arrive through Control's migrations
    as well and are null for every existing operation. An older CLI drops `restoreBackup` and never sends `backup`; a newer one against an older
    Control, whose strict start schema refuses `backup`, says that release does not offer `--backup`. A Control rolled
    back below that release reads no such column, so a restore of a backup still running would load the freeze backup
    and rewind the original: before the rollback an operator lets every operation whose `restoreBackup` is set end. A
    pending `data.start` request naming `backup` does not parse there, so it is never executed.
  - **Floating pins.** None.

## Alternatives considered

- **SQL text dumps.** Readable, and replayed by any SQLite. Rejected: a statement is at most 100 KB while a row can be
  2 MB, and SQL text has no exact form for an integer workerd reads as a double. `fabrika data dump --sql` renders SQL
  from a dump on the client instead.
- **One R2 object per part.** It needs no fixed size. Rejected: a dump would be thousands of objects, which a download,
  a lifecycle rule and a gzip reader see one by one. A multipart upload is one object.
- **One gzip stream across parts, carrying the remainder to the next step.** It wastes no padding. Rejected: a part
  would start in the middle of a member, so no importer step could read one part alone, and the remainder would need a
  store between steps.
- **`cast(real as text)` or `printf` for reals.** Rejected: the first keeps 15 digits, the second depends on how
  SQLite converts. The double itself crosses exactly.
- **Text as a JavaScript string.** Half the size of hex. Rejected: text that is not valid UTF-8 reads as replacement
  characters, two different values become one, and the hash cannot see it.
- **Bounding a part by its compressed size alone.** Fewer, fuller parts. Rejected: compressible rows expand without
  bound in the step that loads them.
- **`defer_foreign_keys` for self-referencing keys.** Rejected: deferral ends with the request, and a table spans many
  steps, so a row whose parent lies in a later part fails at the request's end and resets the object. The link pass
  sets such keys once every row is in.
- **A keyset over the primary key**, so that `WITHOUT ROWID` tables could be dumped. Rejected: the cursor in Control's
  record would hold key values, which are content.
- **Moving deleted files to a prefix.** Rejected: a restored row keeps its file's original key, which would no longer
  hold the bytes. Deletions are tombstoned for the retention window instead.
- **In-place point-in-time recovery.** One object and no pointer deploy. Rejected for an object that served: it rewinds
  the writes that were right along with the wrong ones, and restoring forward is unprobed (§9). Accepted only for a
  migration that never booted, where nothing was written to lose.
- **A consistent backup before every migration**, under `read-only`. It gives a copy of the old rows that can be read
  without touching the serving object. Rejected for a release that records the bookmark: the window grows with the
  database, and the bookmark names the same point without one. Reading old rows on the rare recovery costs a side
  restore instead.
- **A dump only for a `dataLoss` migration**, consistent or fuzzy. Rejected: the bookmark is already the exact restore
  point, and keeping a second path for some migrations costs more than the side restore it would save.
