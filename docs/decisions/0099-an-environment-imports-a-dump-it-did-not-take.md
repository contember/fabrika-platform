---
id: 0099
title: An environment imports a dump it did not take
status: accepted
date: 2026-12-12
---

# 0099: An environment imports a dump it did not take

## Context

An application's demonstration or staging environment needs a prepared data set: rows that refer to each other by
fixed keys, written on a developer's machine. There is no way to load one on a Cloudflare installation:

- **The data layer stamps every key.** `@fabrika/db` gives each inserted row a fresh UUIDv7 key, so an application
  procedure that writes the rows loses their identity, and with it every reference between them. A procedure would also
  have to pass every table's policy and would sit in the contract of every installation, real ones included.
- **The importer loads only the environment's own backups.** The importer of
  [ADR-0070](0070-data-protection-of-an-application-environment-on-cloudflare.md) §6 loads a consistent dump that
  Control took into the environment's bucket, keys kept, each table's row count and hash checked. Nothing else can
  put a dump there.
- **Nobody reaches the object's database from outside.** A local run's SQLite file can be read, but a Durable Object's
  database is reached only through the ops channel ([ADR-0069](0069-control-reaches-an-application-environments-object.md)).

Replacing an environment's data is the most destructive data operation there is. It must not reach a production
environment, it must not erase what people wrote, and an agent must not be able to run it alone.

## Decision

We will import a dump that the environment did not take, as a side restore whose source is an uploaded dump.

1. **The dump.** `dumpSqliteFile(path, contractDigest)` (`@fabrika/app/dump`) runs the export's own steps
   (ADR-0070 §2) over a SQLite file opened read-only, inside one read transaction, and collects the parts in memory.
   The result is the ADR-0070 format, consistent, under the object `import` (`OPS_IMPORT_OBJECT`). The bookmark is
   `file`. The contract digest is recorded, not checked; the migration ledger is checked (rule 4).
2. **The upload.** `data.imports.upload` (`data.manage` at the coordinates, refused on a protected environment)
   assigns a dump id (UUIDv7) and answers two presigned `PUT` links into the environment's files bucket, at
   `__fabrika/backups/import/<dump>/data.ndjson.gz` and `manifest.json`. The links are valid until 10 minutes after the
   id's time (`IMPORT_UPLOAD_WINDOW_MS`). The provider issues them (`ProviderDumpUploads`, Cloudflare only). The links
   are credentials: Control hands them to the caller and puts them nowhere else, and the CLI prints neither. The
   upload is not an approval-gated write, because the environment reads nothing from it until an import is approved.
3. **The approval.** `data.start` kind `import` names the dump and its digest: `opsImportDigest`, the SHA-256 of the
   parsed manifest with `object` and `dump` blanked. The manifest holds each table's count and hash and each part's
   size and SHA-256, so the digest binds the rows. From any caller but a person in the console, the start is always an
   approval request (`gateDirectWrite`'s `alwaysWaits`), whatever the environment's policy. The person who starts or
   approves it needs `data.content.write` granted globally. No device preset carries it.
4. **The guards, all in Control.**
   - A protected environment is refused, at the upload and at the start (`protected`).
   - The application must pin a framework release at or after `DATA_IMPORT_SINCE` (`0.9.0-dev.96`), whose importer
     takes the keys below. An older importer refuses an unknown key with the uniform refusal, which Control reads as an
     object that does not answer, so the operation would stay running with the environment frozen. The start refuses
     such an application (`framework_too_old`). It reads the release from the stored snapshot of the run the clone
     redeploys, the environment's newest succeeded run, never from the publication: a deploy that raised the pin and
     failed still published its snapshot.
   - The manifest is read and checked at the start, and again once the upload window has closed. The `list` step
     waits for that. Each check requires: the manifest is there and parses; it names `import` and this dump; it is
     consistent; its digest is the approved one; its ledger equals the serving object's (`inspect`). A mismatch fails
     the operation `import_mismatch`.
   - Every importer step but `discard` names the approved digest (`digest`), and the importer refuses one whose
     manifest, which it reads from the bucket at each step, has another (`digest_mismatch`). A presigned link may
     outlive the window by a little, so the window alone does not keep the manifest from changing after the check; the
     digest does, and each part is checked against the manifest's SHA-256. A refusal discards the clone, reopens the
     original and fails `import_mismatch`.
   - An object that holds rows beyond its migrations' own is refused (`holds_rows`). The importer's `begin`, asked
     with `seeded: true`, migrates the fresh clone to the manifest's ledger and, before it changes any row, answers
     each table's row count, hash and stable hash, computed as an export computes them: the rows the migrations alone
     write. Control compares them with the counts and hashes in the manifest of the original's backup, taken in the
     same operation and read from the bucket, and the stable hashes its recorded part answers stated (ADR-0070 §3).
     Any difference fails the import, fewer rows and edited rows included. The hashes compared are the stable ones
     when both sides state one, so a column whose declared `DEFAULT` reads the clock or a random value, which a seed
     row takes anew on every run of the same migrations, does not count, an edit of it included; otherwise, against an
     export or an importer of an older release, the full ones. A migration or a trigger that writes such a value
     itself still refuses every import. The migration ledger is compared by count only, since each row
     records when it was applied. The framework's own
     scheduling and admission tables are left out (`OPS_IMPORT_BOOKKEEPING_TABLES`). A `begin` that answers no
     `seeded`, or a backup whose manifest is not its own, fails the import.
5. **The operation.** It is a `restore` data operation that records `import_dump` and `import_digest` (migration
   `0061`). Its DTO reads as kind `import`. Its steps are the side restore's (ADR-0070 §9) up to `serve`: `list`,
   `restrict`, `backup`, `verify`, `import` (from the uploaded dump, with the guard), `promote`, `point`, `serve`. It
   succeeds once the clone boots. The original stays in `inspect` with its rows, and there is no rewind or check. A
   refused import discards the clone and reopens the original. The refusal code and the table it named are recorded
   on the operation (`import_refusal`, `import_refusal_table`, migration `0063`; the DTO's `importRefusal`), for an
   upload's import and a restore's alike: the clone's, or the guard's `holds_rows` with the first table, by name, that
   differs. Recovery is the restore's.

**Invariant:** an import never runs on a protected environment, never replaces rows its object's migrations did not
write, never loads a manifest other than the approved one, and never starts without a person who holds
`data.content.write`.

## Consequences

- An application with a fixture can bring it to a non-protected environment that nobody has used: run the application
  locally at the commit the environment runs, then `fabrika env import <app> <env> <file.sqlite>`. Every key and
  reference is kept, and each table's count and hash are checked as for a backup.
- The application must pin `0.9.0-dev.96` or later; on an older release the start is refused.
- A migration or a trigger that writes a random value or the time itself makes every import fail `holds_rows`, since
  the clone's rows never equal the original's. Such seed data belongs in the dump instead. A column that takes such a
  value only through its declared `DEFAULT` does not count.
- Only rows are imported. Stored file objects are not copied, so a row that names a file names one that is absent.
- An environment that was used cannot take an import. Its operator deletes and recreates it first.
- The original object is kept in `inspect`, as after a restore. Nothing deletes it.
- Protection is read when the import starts. Protecting the environment while an import runs does not stop it.
- Zerops and AWS have no `dumpUploads`; the upload answers that the provider does not offer it.
- **Rollout.** Migration `0061` adds two nullable columns to `app_env_data_operations`; an existing installation gets
  them with its Control upgrade. The generated console schema of the Zerops and AWS installations lists
  `data.content.write`, which `fabrika platform upgrade` sends to IAM; until then no one holds it, so every import is
  refused. No environment variable or provider state changes. A Control rolled back below this release drives a running
  import as a restore to the time it started, from the backup it took, which changes no rows.

## Alternatives considered

- **A seed procedure in the application, admitted only on the demonstration environment.** It would need a write
  action on every table in every installation's contract, and the data layer stamps every key, so the rows lose their
  identity. Rejected.
- **Let the data layer accept a caller's key.** That breaks the layer's guarantee that it alone mints keys, for every
  application. Rejected.
- **Send the dump through Control's RPC.** It is bounded by the request size, and Control would hold and stream the
  data. The presigned links keep the bytes between the caller and the bucket. Rejected.
- **Import into the serving object in place.** There is no way back if the dump is wrong. The side restore keeps the
  original, and the clone serves only after its counts and hashes passed. Rejected.
- **Let an agent's grant run it.** Replacing the data is content, which no preset writes. A person approves every
  import.
