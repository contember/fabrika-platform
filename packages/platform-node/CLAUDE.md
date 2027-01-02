# @fabrika/platform-node

`@fabrika/platform`'s ports implemented for a long-running Bun process: Postgres, S3/MinIO, a jobs
table, a filesystem asset server, supervised background tasks. Assumes the root CLAUDE.md and the
port contracts in `@fabrika/platform`.

Built on Bun's own clients (`Bun.SQL`, `Bun.S3Client`) — no `pg`/`postgres`/`@aws-sdk` dependency.
The runtime is Bun by construction (ADR-0003), so they are available.

## Where Postgres diverges from D1

Read this before moving a service onto this driver.

- **BIGINT and NUMERIC come back as STRINGS.** Bun decodes by column type, not by value: `int8` and
  `numeric` are `string`, never `number`, even for a value of 5. **A column a row shape types
  `number` must be `INTEGER` (int4) in the Postgres migration.** int4 tops out at 2147483647 — fine
  for unix SECONDS, not for unix millis.
- **`meta.changes`** is mapped from Bun's `count` only for INSERT/UPDATE/DELETE/MERGE, and reports 0
  otherwise, because for a SELECT `count` is the row count while D1 reports 0. The guarded-UPDATE
  idiom (`changes === 0` means the guard did not match) is therefore accurate on both.
- **Parameter types are checked.** `WHERE text_col = $1` bound with a number fails loudly; SQLite
  would have compared them happily and returned no rows.
- **`undefined` binds as NULL** (D1 throws). Deliberate — it matches the existing `bun:sqlite` test
  harnesses.
- Placeholders are rewritten `?` → `$n` mechanically.

## Invariants

- **Every statement and every batch runs on a connection reserved from the pool** (`onReservedConnection` in
  `sql-postgres.ts`), and a batch sends its own `BEGIN`/`COMMIT` there. Bun 1.3.14's pool sends an unreserved query
  onto a connection that holds another caller's transaction, so under a burst of batches larger than the pool the
  process hangs; its `begin()` on a reserved connection rejects a failed statement twice, once unhandled; and a
  reservation's `release()` rejects once the pool has closed its connection. `sql-postgres.test.ts` pins the first two
  (the plain query that must not wait, the atomic batch), control's `zerops-server-shutdown.test.ts` the third. Never
  call the pool's `unsafe` or `begin` directly.

- **The job queue's delivery model is VISIBILITY, not locking.** Claiming pushes `visible_at` forward
  and bumps `attempts`; `ack()` deletes the row; a crash lets the timeout lapse and the job is
  claimable again. That is the only reason a consumer dying mid-job does not strand it, so
  `visibilityTimeoutMs` must exceed the slowest handler.
- **The claim is a SINGLE statement** — `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)
  RETURNING …` — so it runs through the `SqlDatabase` port with no explicit transaction. `SKIP
  LOCKED` is what lets N consumers drain one queue without blocking or double-delivery. It is the one
  Postgres-specific statement here; the DDL stays in the common subset.
- **`WaitUntil` must swallow rejections.** An unhandled rejection from a background promise
  terminates the process by default, which would turn a failed log flush into an outage. Log a short
  message and drop it. `drain()` exists for shutdown and for tests that assert on background work
  without sleeping.
- **Bundle names, filenames, ledger tables, and advisory lock ids are migration identity**
  (ADR-0017). `definePostgresServiceMigrations` keeps service identity and dependency order explicit
  inputs — do not rename them, and do not introduce a shared ledger. There is no adoption of an older
  ledger: an empty service ledger means a fresh schema.
- **An application's migration identity is derived, never configured** (ADR-0017,
  `application-postgres-migrations.ts`): schema `app_<id>`, ledger `app_<id>.fabrika_migrations` with a
  checksum column, bundle `app`, lock key from SHA-256(`fabrika-db:<appId>`). Changing a derivation
  orphans every deployed ledger or lets two containers migrate at once; the tests pin each one. Only an
  application plan (`plan.application`) records checksums, sets `lock_timeout`/`statement_timeout` and
  may name a schema-qualified ledger; service ledgers keep `(bundle, name, applied_at)`. The optional
  `framework` bundle (the framework's `fabrika_*` tables, which the CLI passes from `@fabrika/db/migrations`)
  runs before `app` in the same ledger and under the same checksum rule.
- **The runner owns each migration's transaction and settings.** `migration-sql.ts` refuses a file with
  a top-level transaction-control or setting statement before any SQL runs (`validateBundle`, every
  plan); `guardCheck` then fails the transaction when the file ended it or loosened `lock_timeout`,
  `statement_timeout` or `search_path` (`set_config()` included). Keep both: the tokenizer cannot see
  procedural calls, and the guard cannot undo a `COMMIT`.
- **An application migration names only its own schema**, read by role (`nameReferences`): a qualified
  relation, call, type or `OPERATOR(…)` of another schema is refused, `pg_catalog` relations included,
  while an alias or `NEW.x` is a column. The runner refuses it for a pending file before any SQL runs;
  the wrapper's `plan()` keeps no qualifier scan of its own, so an applied, checksum-locked file is never
  re-judged. The test kit's throwaway schema depends on this: a migration that reached `public` would
  change live rows on every run.
- **An application migration may not escape; its database code is a deviation** (ADR-0017), checked
  twice for every application plan, the framework bundle included. Before any SQL runs,
  `classifyMigrations` (`migration-classify.ts`) sorts every statement into paved, deviation (`{ kind,
  object, file, line }`, keyed by `kind` + `object`, never the line) or refused, and the runner refuses a
  file the ledger has not recorded that holds a refusal. An allowlist at every level, never a blocklist:
  a statement form, an `ALTER TABLE` clause, a body statement and a function call it does not name are
  refused, so a form a later Postgres adds is refused instead of executed. The grammar is Postgres'; the SQLite
  dialect (`ClassifyMigrationsOptions.dialect`, a Cloudflare application's, ADR-0065) adds only SQLite's table options
  after a `CREATE TABLE` column list (`STRICT`, `WITHOUT ROWID`), and reads the file with SQLite's lexical rules
  (`lexSqlite`): a comment or a quote ends where SQLite ends it, and a parameter (`SQLITE_PARAMETER_STARTS`), after
  which SQLite may read the text otherwise, refuses the file, so every statement SQLite runs is one the classifier reads. Bodies are parsed with the
  same lexer; a qualified name is a schema only where it names a relation, a call or a type
  (`nameReferences`, `sql-names.ts`), so `NEW.x` and `alias.col` stay columns. Inside the migration's
  transaction, before its commit, `databaseCodeCheck` (`database-code.ts`) fails it on an integrity
  escape or on any database object the manifest folded through that file, and through every file applied before, does not
  name. The classifier
  feeds the approval (Control cannot reach the database); the catalog check is its runtime witness. Every application
  run also checks the whole manifest once more after the files, with nothing to apply too (`checkDatabaseCode`), so an
  object created outside a migration fails `fabrika db migrate`, the init command, before a version activates.
  `@fabrika/db`'s codegen runs the same `databaseCodeQuery` against the whole manifest.
- **The live triggers are the one database code that no migration declares** (ADR-0106, `live-triggers.ts`).
  `installLiveTriggers` runs last, after the runtime role's grants (the version still serving writes through a trigger as
  soon as it stands, with its own rights), brings the triggers and trigger functions under
  `fabrika_live_` to what the contract asks for and touches only a table that differs. **Whatever else has that name it
  never drops**: it fails with `live_triggers_foreign` before it changes anything, and in a database ahead of the release
  leaves it and logs it. `databaseCodeQuery` leaves that
  prefix to it, except code that escapes integrity; the functions' fixed `search_path` (`LIVE_SEARCH_PATH`) is the one
  `SET` clause it passes, so that they find every operator, function and type in `pg_catalog`. `liveTriggers` of the application's migrations carries the functions:
  `undefined` leaves what stands (a contract that cannot be read), `functions: null` refuses a
  database that has any (the same in a release), `functions: []` removes all. A migration's
  transaction writes no topic (`fabrika.live_off`), ends everybody's access once (`endLiveStanding`: it may have taken some
  away, and the version still serving tells nothing until `installLiveTriggers` wrote down whose triggers stand; until then the row says `LIVE_NONE_STAND`) and ends by running the live function of each table whose
  columns it wrote over an empty copy of the table and dropping the triggers of one that fails (`dropBrokenLiveTriggers`): a
  column it reads is gone, or of another type. It does not run the others, as a session keeps the plans of every trigger it
  ever ran and goes through them at each DDL. So a write of the version still serving never fails. A run that would then leave a live table without triggers fails with
  `live_triggers_missing` or, where the new function does not run on such a copy, `live_triggers_unfit`; only where the
  ledger holds a file this release lacks, after a rollback, does it log the table and go on.
- **No stored code writes an access table.** Access tables are written only by the platform: given
  `ClassifyMigrationsOptions.accessTables` (`accessTables` of `@fabrika/db/tables`, lowercased), the classifier
  refuses a function or procedure body or a rule action whose `INSERT INTO`, `MERGE INTO`, `UPDATE` or
  `DELETE FROM` target is one, or a view the set declares over one (`accessViews`, through views and renames: a rule
  action writes with its owner's privileges), a `BEFORE` or `INSTEAD OF` trigger or any rule on either, which
  decide what such a table stores without a write, and a rename of another relation to either's name, which would
  bind that relation's code to it. An `AFTER` trigger can only refuse a statement and stays a deviation; so does a
  default or generated expression on an access table that calls a declared function. A `DO` block and a backfill
  run once inside the migration and stay paved. Only migrations an environment has not applied are classified, so
  stored code an applied migration declared keeps running when its table becomes an access table later. Control's snapshot read and `fabrika-check` pass the set; the boot runner has no policies and passes none.
  A rule with several actions is refused: the statement splitter would cut its action list.
- **No framework name in an application migration.** The framework's tables (`fabrika_*`) share the
  schema and hold webhook secrets, deliveries and job leases; `isFrameworkName` refuses every reference,
  case-insensitive, quoted or not, in bodies too. Only the bundle the plan marks `frameworkBundle` (the
  first of several) is exempt, and a file collection's own `fabrika_files_<name>` table, its `_status` check and its
  indexes, and the exact `ALTER TABLE` an older release's `fileScanSql` wrote (`fileScanAlterTable` in
  `file-table-ddl.ts`, which also holds those DDL fragments and `fileTableScanReady`, the checker's question); no other
  `ALTER` of one. An adoption migration may also reference `fabrika_files` as a file column's foreign key, read a
  collection table in an `INSERT … SELECT`, and call `SELECT fabrika_files_copy_legacy('<collection>');` and
  `SELECT fabrika_files_release('<collection>');`, each as a statement of its own. The classifier reports each adoption
  (`INSERT … SELECT` from a collection table) and each release as the file's `adoptions`, which Control's approval shows.
- **Function calls are an allowlist** (`functionUse`, `refusedCall`): a paved or reviewed
  `pg_catalog` built-in, or a function the migration set declares. A declaration may not take a
  `pg_catalog` function name or a keyword (`pg-catalog-names.ts`, the union over every supported major — 17
  and 18, CI's `test` matrix — generated by `src/__tests__/helpers/generate-pg-catalog-names.ts`, whose header
  says how, and pinned by `pg-catalog-names.test.ts`): overload resolution would otherwise let it admit the
  built-in. A major added to CI is added to the generator's run in the same change, or its test fails. A
  routine has one signature (a second create with another argument list is refused), so the manifest and
  the catalog name it by its name alone.
- **The classifier is a coarse, fail-closed defense in depth, not a Postgres grammar**; the
  application's role family (below) is the privilege boundary. Where a form is hard to read, refuse the
  form (`parenthesizedTarget`, a field-selection call, `serial` and `CREATE SEQUENCE`, an unqualified
  `pg_…` name in DDL) rather than emulate the grammar. Never admit a built-in that runs SQL
  from a string or reaches past the schema (`query_to_xml`, `dblink`, `lo_*`, `pg_read_file`,
  `pg_advisory_*`, `set_config`): these are name rules, and the role family bounds what they miss.
- **An application's SQL runs only as its own roles** (ADR-0017, `application-postgres-roles.ts`). The migration
  role `app_<id>` owns the schema and everything in it; the runtime role `run_<id>` has USAGE, SELECT on every relation, and DML on
  every table but the ledger, never on a view (`grantRuntimeRole`, reset after every run under the lock), never DDL. `migrate(provisioningUrl)` uses
  the provisioning credential only to create, re-password and check the family (`provisionPostgresRoles`: attributes,
  memberships, `CREATE`, any grant or ownership outside the schema, callable `SECURITY DEFINER` routines), then applies
  the plan as the migration role; `application-postgres-grants.ts` clears PUBLIC from the migration role's default
  privileges before the plan, resets PUBLIC's and the runtime role's privileges after it, and verifies the runtime
  role's effective ones. The migration lock wait is bounded (`advisoryLockTimeoutMs`): any role may take it. Never
  apply an application's plan as the provisioning credential and never fall back to it: a credential that cannot
  create roles, a schema the migration role does not own, and a widened role are refused. Passwords are HMAC-derived from the provisioning
  password and sent only as SCRAM verifiers; never put a derived password in SQL text. The derivation (`postgresRoleUrl`,
  `applicationRuntimeUrl`, `applicationRuntimeCredential`) is platform protocol: the Cloudflare deployer hands the
  runtime role's derived password to Hyperdrive, so changing it breaks every installed application's connection. Each
  migrate resets both roles' session defaults, the role-wide ones and those for this database (which override them),
  and gives the runtime role exactly one, `search_path` = its schema, in the same transaction as the reset: through
  Hyperdrive, which documents no startup parameters, the role's default is the only `search_path` the data layer gets.
  `apply(db)` grants nothing and exists for the runner's own tests. `dropApplicationDatabase` is for throwaway test databases.
- **The environment marker** (`PostgresRoleProvisioningOptions.environment`, `environmentMarker`): the schema is per
  application, so two environments on one database would share it. A caller that names its environment
  gets `<installation>/<app>@<environment>` as the schema's comment, written by the owner in the transaction that creates
  the schema and compared on every later provisioning, before either role is touched: a different comment is refused,
  and so is an unmarked existing schema when `first` is set. A caller without one (Zerops today) neither checks nor
  writes it. `provisionApplicationDatabase` (`application-postgres-provisioning.ts`) is the deployer's entry point: it
  reads the bundle's `*.sql` as data (no link followed, regular files only), always passes the marker, and with
  `runtimePassword: 'keep'` never changes the password of a runtime slot that may log in. In `keep` mode it reads
  everything that may refuse first (marker, roles used elsewhere, the provisioning role's ADMIN on them, which slot logs
  in with the derived password) and answers the slot to hand the pooler: the current one, or on a rotated credential
  the other slot, set to the new derived password before the migration role is reset; a password changed in the
  database, a disabled login or an unfinished or overtaken rotation is `refused`, having applied and changed nothing.
  `pooledRole` is the slot the pooler itself says it holds: never taken for the free one, and refused while it is
  `NOLOGIN`. Without it the role comments decide, which miss a move no deploy recorded. A slot the pooler is about to
  move to carries `fabrika-prepared` until the move is recorded. `runtimeRole` in the answer is the slot's name in the
  database; name a role by it, never by `runtime.user`, which is what a client logs in as.
  `retireApplicationStandby` ends the other slot's login (`NOLOGIN`, no password) only in a later deploy than the one
  that moved the pooler: it records the move as `fabrika-pooler-since:<ms>` on the active slot's comment and retires once
  that record is `RETIRE_STANDBY_AFTER_MS` old and no session of the other slot started after it. The ADMIN check runs
  on Postgres 16 and later only (before 16 a CREATEROLE role alters any role that is not a superuser).
- **An environment's roles** (`environmentDatabaseRoles(appId, roleScope)`, `PostgresApplicationMigrationsConfig.roleScope`):
  roles belong to the cluster, so the deployer's entry point names them after the environment, `mig_<id>_<hash>` and
  two runtime slots `dml_<id>_<hash>`/`dm2_<id>_<hash>` (`ApplicationDatabaseRoles.standby`, granted alike; hash over the application id and the scope, the Cloudflare `<prefix><env>`), never the
  application's `app_`/`run_` family; the schema stays `app_<id>`. With a marker, `inspectSchemaAndRoles` refuses a role
  that owns objects or holds privileges in another database (`pg_shdepend`) before either role changes. Zerops passes no
  scope and keeps its family.
- **`@fabrika/platform-node/sql` is runtime-neutral.** `sql.ts` reaches only `migration-sql.ts`, `sqlite-sql.ts` (`lexSqlite`, SQLite's lexical rules for
  `ctx.sql` and the checker),
  `sql-names.ts`, `pg-catalog-names.ts`, `migration-classify.ts`, `application-schema.ts` (`applicationDatabaseSchema`,
  so Control classifies against the runner's schema name) and `postgres-migration-error.ts`, which import
  nothing outside themselves: Control loads it in
  a Worker. `sql-subpath.test.ts` pins the import graph; never import Bun, Node or a driver there.
- **Neither check may depend on the session.** `sqlTokens` follows Postgres' lexer (whitespace is
  `[ \t\n\r\f\v]`; every character from U+0080 up belongs to a name; unquoted names fold ASCII only and
  truncate at 63 bytes), the catalog query has no backslash and carries the manifest as hex text, and
  every place that runs it pins `search_path` to `pg_catalog` and `standard_conforming_strings` on.
  The guard qualifies every function, operator and type with `pg_catalog`, because a migration runs with
  its own schema first on the path. Service plans are not checked: a service is trusted platform code.
- **Checksums are verified before anything is applied.** An applied file that changed fails the run with
  nothing applied; a ledger row with no file (a rollback) is tolerated.
- **Only a refused connection is waited out** (`connection-capacity.ts`): `withConnectionCapacity` retries on
  SQLSTATE 53300 alone, with jittered exponential backoff, and throws `ConnectionCapacityError`
  (`CONNECTION_CAPACITY_MESSAGE`) once its wait ran out. Its attempt releases what it opened before it throws, so a
  waiting caller holds no slot another needs.
- **Nothing logs credentials, an endpoint, or an error object that might quote a signed URL.**

## Patterns

- One S3 implementation covers both R2 and Zerops object storage (MinIO); only endpoint and
  credentials differ. Note `get()` costs an extra HEAD on a hit, which the R2 binding does not.
  `S3BlobStore` also implements `FileObjectStore`: `write` counts the bytes in a transform that errors past
  `maxBytes`, which cancels the body and fails the upload, then deletes the key; `read` is one HEAD (`stat`)
  for the size and type, then the stream.
- **A ranged read proves its answer** (`object-range.ts`, all three HTTP stores): a 206 whose `Content-Range` is exactly the
  range asked for. A 200 is a store that ignored the range, a 416 or a cut range an object that does not hold it: each
  is `ObjectRangeError`. The object's size comes from `Content-Range`, never from `Content-Length`.
- **One parser of a storage connection** (`storage-connection.ts`): `parseStorageConnection(variables, prefix, …)`
  reads `<prefix>_BUCKET`, `_ENDPOINT`, `_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_ADDRESSING` and
  `_CREDENTIALS` for the application's files, Control's run logs and Operations' payloads; `S3BlobStore.open` builds
  the store. `container` credentials come from the ECS container credentials endpoint, one fetch at a time, with
  `redirect: 'manual'` and the answer read only up to 16 KiB: a valid held set answers at once while one refresh runs
  in the background near its expiry, a failed or fruitless refresh waits `CREDENTIAL_RETRY_MS`, and a set that is
  expired or no longer than the held one never replaces it. The store builds a new client only when the set changes
  (`storageClients`). Its messages name variables, never values; callers in another package read its error through
  `storageConnectionProblems`, not `instanceof`.
- **`openBlobStore(source, prefix)`** (`blob-store.ts`) opens a platform service's store: Blob Storage when
  `<prefix>_CREDENTIALS` is `managed-identity`, Cloud Storage when it is `workload-identity`, S3 otherwise, `undefined`
  without a connection. Control's run logs and Operations' payloads go through it. `openFileObjectStore` opens an
  application's files' store by the same choice.
- **`AzureBlobStore`** (`blob-azure.ts`) is both a `BlobStore` and a `FileObjectStore`, over the REST API without an SDK
  (ADR-0096). Its bearer goes to `https://<account>.blob.core.windows.net` alone, no redirect is followed, and
  `AzureBlobError` holds no URL, key, token or answer text. Only `BlobNotFound` is an absent object; a missing container
  throws. `write` relies on `If-None-Match: *`, never on a check before it, and tells its own object from another's by
  its metadata when an answer was lost.
- **`azure-identity.ts`** (`@fabrika/platform-node/azure-identity`): `managedIdentityTokens(options)`: the bearer tokens
  of the managed identity the container runs as, for one resource. One `GET` to `IDENTITY_ENDPOINT` with
  `IDENTITY_HEADER`, both read from the environment at each fetch; `http:` only to the loopback or a link-local address
  (`isIdentityEndpoint`). A token is held until five minutes before it expires, then replaced in the background; a
  failed refresh keeps the held one. No error or log line holds a token, the header or the endpoint. It imports
  only `bounded-text.ts`, so the Azure provider takes it without the rest of this package.
- **`GoogleBlobStore`** (`blob-google.ts`) is both stores too, over Cloud Storage's XML API without an SDK (ADR-0101).
  Its bearer goes to `https://storage.googleapis.com` alone and never to an upload session, whose URL is a credential; no
  redirect is followed, and `GoogleBlobError` holds no URL, key, token or answer text. Only `NoSuchKey` is an absent
  object. `write` relies on `x-goog-if-generation-match: 0` and marks its object as Azure's does; a version is the
  object's generation. No live test covers it yet.
- **`google-identity.ts`** (`@fabrika/platform-node/google-identity`): `metadataTokens`: the access tokens of the service
  account a GKE pod runs as, from the metadata server's fixed address, held until shortly before they expire. The Google
  Cloud provider takes it from here.
- **`database-setup.ts`** (`@fabrika/platform-node/database-setup`): the setup of an installation's shared PostgreSQL
  server on a cloud: a user and a database for each platform service, closed to the others, run by the server's
  administrator on install and on every upgrade. The AWS and Azure providers each have an entry over it
  (`database-setup-main.ts`) that reads its own variables and builds its own URL. No error holds a password or a
  statement.
- Real Postgres and S3 tests skip unless `FABRIKA_TEST_POSTGRES_URL` / `FABRIKA_TEST_S3_*` are set, and the Blob Storage
  one unless `FABRIKA_TEST_AZURITE_URL` + `FABRIKA_TEST_AZURITE_CA` are (`blob-azure.live.test.ts` says how to start
  the emulator).
