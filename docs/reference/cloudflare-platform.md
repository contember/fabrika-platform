# Cloudflare — the platform facts fabrika depends on

The subset of Cloudflare behaviour that [ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)
and the Cloudflare provider rest on. Every claim carries a source: a probe on a live account (throwaway Workers,
deleted after), a probe on a local workerd (`wrangler dev` 4.74.0, workerd 1.20260312.1, no account), the workerd
source, or Cloudflare's documentation. A claim marked _not verified live_ is not probed on an account; do not promote
it to fact without a probe.

## Worker variables

- **A variable holds at most 5,120 bytes.** Probed live (2026-10): a plain-text variable of 5,120 bytes deploys;
  5,121 bytes is refused with API error code 10054. The proxy manifest therefore travels in the proxy Worker's bundle
  (wrangler `define`), not in a variable; an application's manifest is 13 KB and more.
- **`wrangler deploy --secrets-file <file>`** uploads secrets with the version, from wrangler 4.74.0; secrets of
  earlier deployments are kept unless `--keep-secrets` says otherwise (`wrangler deploy --help`). From 4.153 a dotenv secrets
  file expands `$VAR` references and a process variable overrides a file value of its name; a JSON file is read as it is
  (wrangler 4.170.0 source: JSON is parsed first, and only a file that is not JSON goes to the dotenv parser). The
  platform writes JSON. A plain variable not
  in the new config is dropped by the deploy.
- **One deploy turns a plain variable into a secret of the same name.** Probed live (2026-11-20), through a Control
  deploy of an application Worker: a version whose config no longer declares the plain `EXAMPLE_TOKEN` and whose
  secrets file carries it leaves the Worker with `EXAMPLE_TOKEN` as `secret_text`, in one deploy.

## D1

- **No interactive transaction.** D1 runs single statements and atomic `batch()` calls; `BEGIN` is not accepted. The
  platform's own services (IAM, Control, Operations) are written for that ([portability surface](portability-surface.md)).
- **A migration file is applied whole or not at all.** A failing one "will be rolled back, and the previous successful
  migration will remain applied" (Cloudflare's documentation of `wrangler d1 migrations apply`). Probed on a local D1
  (wrangler 4.170.0, 2026-12): IAM's `0059_sessions_method.sql` with a failing statement near its end left every row,
  index and the migration ledger as they were, and the unbroken file then applied. _Not verified live._
- **A compound `SELECT` holds few terms.** Probed on the same local D1: five `SELECT`s joined by `UNION ALL` run and six are refused, so
  a comparison over several tables runs one query per table.

### Rehearse a table rebuild on a copy of IAM's D1

SQLite cannot change a constraint, so a migration that needs one changed rebuilds the table, and every table that
references it (`0023_terminals.sql`, `0059_sessions_method.sql`). The tests compare every row over invented data. On an
installation with data worth keeping, run the file on a copy of the real one before the release that brings it:

1. Outside working hours, `wrangler d1 export <iam database> --remote --output <file>`. The file holds people's addresses
   and token hashes: keep it in an encrypted folder and delete it, and the copy, when the rehearsal is over.
   Until the export ends IAM signs nobody in and issues no token, because a running export blocks every other request of
   its database ([Cloudflare documentation](https://developers.cloudflare.com/d1/best-practices/import-export-data/)).
2. `wrangler d1 create iam-rehearsal`, then `wrangler d1 execute iam-rehearsal --remote --file <file>`.
3. Write down the row count and a hash of the ordered rows of each table the file drops, one query per table, and the
   indexes (`SELECT name, sql FROM sqlite_master WHERE type = 'index'`).
4. In a configuration of its own that names `iam-rehearsal` and the release's `packages/iam/migrations`, break the copied
   file with a failing statement in its middle and run `wrangler d1 migrations apply iam-rehearsal --remote`. The counts and
   hashes must be those of step 3.
5. Run it again with the file as released. The rows must match in every column the table had before, every index of step 3
   must be there with the same `sql` (the release's files may add others), and `PRAGMA foreign_key_check` must be empty.
6. Before the real run, note the bookmark from `wrangler d1 time-travel info <iam database>` and the time. Upgrade outside
   working hours. Then `PRAGMA foreign_key_check` must be empty, every index of step 3 there, and no table whose name ends in
   `_kept` or `_rebuilt` left. A browser that was signed in before must still be, and a new sign-in with each method the
   installation enables must work. The totals move with every sign-in, so compare only the rows from before the run
   (`created_at` before the noted time). A sign-in opened while the file ran may be lost.
7. **Missing rows are no reason to restore the database.** These tables hold sign-ins: whoever lost one signs in again, and
   approves their command line or agent again. `wrangler d1 time-travel restore <iam database> --bookmark=<bookmark>` takes
   back everything written since the bookmark, revocations included: a session that signed out works again, a person
   disabled since is enabled, a withdrawn permission and a revoked key are back. It is for a database IAM cannot run on.
   Before it, export `audit_events`, because the restore takes the record back too. Right after it, end every sign-in
   (`UPDATE sessions SET revoked_at = unixepoch() WHERE revoked_at IS NULL`, and the same for `oauth_grants`) and repeat
   every change of access that export shows since the bookmark.

## A Durable Object's SQLite

- **`sql.exec` refuses transaction statements.** Probed live: `BEGIN` in `sql.exec` throws. A transaction runs
  through `ctx.storage.transaction(async)` or `transactionSync`.
- **`storage.transaction(async)` is an interactive transaction.** Probed live: two inserts with an awaited `fetch`
  between them, then a throw, leave no row; the same without `transaction` leaves both (each write commits at its
  await).
- **While it is open, the object takes no other event.** workerd runs the callback under `blockConcurrencyWhile`
  (`src/workerd/api/actor-state.c++`, `DurableObjectStorage::transaction`). Probed live: a read sent 300 ms into a
  1.5 s transaction is answered when the transaction ends; without one, the same read sees the first write at once.
  The object's own outgoing I/O started outside the callback is not even sent until the transaction ends, so a
  writing handler that awaits I/O must run inside it — the reason `InvocationTransaction.enclose` encloses a writing
  invocation (a read-only one holds no transaction across an await, only a `transactionSync` per statement). Probed
  on local workerd: with a 1.5 s transaction open, a `fetch` started outside the callback reaches its target at 1,504 ms; the
  same `fetch` inside the callback completes in 201 ms against a 200 ms target, with no deadlock.
- **A transaction started inside the callback nests in a savepoint** (`ActorSqlite::ExplicitTxn`,
  `src/workerd/io/actor-sqlite.c++`, `SAVEPOINT _cf_savepoint_<depth>`), and a nested one that throws rolls back only
  itself. Probed on local workerd, for an async and a `transactionSync` inner transaction. Lopata 0.30 and
  `bunSqliteStorage` nest the same way.
- **A long transaction resets the object.** Probed live: a 10 s transaction commits; a 40 s one fails with
  "blockConcurrencyWhile() waited for too long" and the object is reset. Probed live (2026-11-26): a `transactionSync`
  of 33 s and of 47 s inside `blockConcurrencyWhile` is not cut short. It commits, then the object resets ("Durable
  Object storage operation exceeded timeout which caused object to be reset"), and the next instance reads the
  committed rows. A 19 s one commits and answers.
- **A migration's cost.** Probed live (2026-11-26) on 1,000,000 rows of about 70 bytes, each in one `transactionSync`:
  adding a column and filling it takes about 1.2 s, an `UPDATE` of every row 1.0 s, a table rebuild 2.5 s; at 100,000
  rows each takes under 0.25 s. The isolate's clock does not advance in synchronous code, so the times are the
  client's, less the round trip.
- **Throughput.** Probed live: 1,000 concurrent small transactions (a read, two writes, a read) finish in 945 ms on
  one object.
- **Latency from a Worker to its object.** Probed live from a Worker in Vienna to an object in Frankfurt: 15 ms p50;
  with `locationHint` `eeur` 17 ms, `weur` 34 ms, `enam` 121 ms, `wnam` 167 ms, `apac` 241 ms.
- **An object does not move**, and placement (`placement.mode = "smart"`, region, host) moves a Worker towards a
  backend it calls over the network, never towards a Durable Object, and does not change a call to one
  ([placement](https://developers.cloudflare.com/workers/configuration/placement/)).
- **Limits.** 10 GB per object; one thread; about 1,000 requests a second per object; 128 MB of memory; point-in-time
  recovery for 30 days; no bulk export (read through the dashboard's Data Studio)
  ([Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)).
- **Foreign keys are enforced** in an object's SQLite, and `PRAGMA foreign_keys = OFF` does not turn them off. Probed
  on local workerd: a violating insert throws `FOREIGN KEY constraint failed: SQLITE_CONSTRAINT`.
- **`sql.exec` binds `?` parameters**, as Kysely's SQLite compiler emits them. Probed on local workerd through the
  application's own statements.
- **The provider's migration applies to an existing Worker.** Probed live (2026-11-20): a deploy that adds the
  provider's `new_sqlite_classes` step (tag `v0001`) to an application Worker deployed without a Durable Object leaves
  it with migration tag `v0001` and a SQLite-backed namespace. _Not verified live:_ a Worker whose own config already
  used that tag (backlog 216 item 3).
- **A code update reaches an active object deferred.** Documented: the default `code_update_strategy` is `deferred`
  with a `max_delay` of 300 s, and an active object keeps running and accepting requests on its old code until it
  hibernates or the delay passes, then resets onto the new code
  ([code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)). An
  event still running on a replaced instance gets an exception when it reads or writes storage, so two versions never
  write one object ([known issues](https://developers.cloudflare.com/durable-objects/platform/known-issues/)). Probed
  live (2026-11-26): an object asked about once a second answered from its old instance on the old code until 298 s
  after the deploy finished, then from a new instance on the new code, with no failed request between; an object idle
  for 40 s answered on the new code 30 s after the deploy; a request in flight for 200 s across the deploy finished on
  the old code, and its write succeeded. Probed live, throwaway Worker (2026-12-03): an event still running when its
  instance is replaced keeps running on the old code, even after an `immediate` update. A 200 s request finished on the
  old code 127 s after the reset; only its Durable Object storage access failed ("Durable Object reset because its
  code was updated"). Not measured: its outbound requests after the reset.
- **A deployment can update an active object's code at once.** Probed live, throwaway Worker (2026-12-03): a deployment
  created with `code_update_strategy: { mode: 'immediate' }` (the deployments API, or wrangler's
  `--durable-objects-code-update-mode` from 4.141) reset an active object onto the version it deploys after about 1 s,
  in three runs, without waiting for it to hibernate.
  The strategy belongs to that deployment alone; a later deployment without it is deferred again. A rollback deploy
  uses it (ADR-0069 §3).
- **A deployment can name its deferred delay.** Documented: a
  deployment's `code_update_strategy` is `deferred` with a `max_delay` from 0 to 86,400 s, or `immediate`; it is per
  Worker, covers every Durable Object class the Worker exports, and does not carry over to the next deployment. The
  default became deferred 300 s on 2026-10-30. Wrangler sends it from 4.141 (`--durable-objects-code-update-mode
  deferred 300s` on `deploy`; the flag wins over the config's `durable_objects.code_update_strategy` and takes no
  `max_delay` from it); without the flag or the config key, wrangler 4.170 sends its own default, deferred 300 s
  (`DEFAULT_DURABLE_OBJECTS_CODE_UPDATE_STRATEGY` in its source). Probed locally (2026-12-02): wrangler 4.170.0 accepts `deferred 300s` and `deferred 1200s` on
  `deploy --no-bundle --dry-run` of a Worker with a SQLite-backed class; wrangler 4.74.0 refuses the flag and exits 1.
  Probed live, throwaway Worker (2026-12-03): the Create deployment API accepts `code_update_strategy` and returns it
  nowhere (write-only). An object kept active switched to the new code 300.2 s after a deployment that named none,
  62.5 s after `{ deferred, 60 }`, and about 1 s after `{ immediate }` (three runs each).
  **A later deployment replaces the delay:** a secret written 20 s after a deploy pinned at `{ deferred, 600 }` created
  a deployment of its own (`triggered_by: secret`), and the object switched 300.75 s after that write, at Cloudflare's
  default. So every application deploy names deferred 300 s (`APPLICATION_CODE_UPDATE_DELAY_S`) and the runner Worker's
  deploy deferred 1200 s, its container's rollout grace (ADR-0069 §3), and nothing that deploy runs creates a
  deployment after it: `pipeline.secrets` ride in the version upload with the managed secrets (`--secrets-file`), and a
  stale managed secret's `wrangler secret delete` is followed by one more pinned `wrangler deploy`, because
  `wrangler deploy` keeps every secret its file does not name (4.170 always sends `keep_bindings` for secrets).
  Control's settings `PATCH` (a workload key write) is a deployment of its own between deploys and takes the default.
- **Every upload is a new Worker version.** Documented: a deploy, and also a secret or settings change
  (`wrangler secret put`, the settings `PATCH` Control's key write sends), creates a new version with its own id, which
  the version metadata binding (`version_metadata`) exposes to the Worker. Probed live for a secret write (2026-12-03):
  it created a deployment of its own (`triggered_by: secret`, above). `wrangler deploy` deploys the new
  version at 100%; that the settings `PATCH` does too is assumed. An earlier version id runs again only through a
  deployment that names it: a rollback, `wrangler versions deploy`, or a gradual deployment, under which each Durable
  Object runs one of the versions at a time and may move between them as the split changes
  ([gradual deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/)).
  Not probed: the binding inside a Durable Object on a live account (ADR-0069 §3 relies on it).
- **Point-in-time recovery covers SQL and KV.** Documented: it restores both the SQLite data and the KV data of the
  object, to any point in the last 30 days; `getCurrentBookmark()` names the current point. Probed live (2026-11-26): a
  bookmark taken before `deleteAll()` restores the tables and the KV value it deleted.
- **Point-in-time recovery rewinds an object and resets it.** Probed live (2026-11-20), through a side restore
  (ADR-0070 §9): `getBookmarkForTime` answers a bookmark for a time seven minutes back, `onNextSessionRestoreBookmark`
  then an abort restores the object at its next session, and a KV sentinel written after that time is gone. A bookmark
  reads like `00000000-000000ca-00005129-<32 hex>`. Probed live (2026-11-26), in place: an abort before `arm` answers
  still restores, so only the object can tell; an object armed and not aborted keeps writing, and its next reset
  restores and discards those writes; the undo bookmark restores the state the restore replaced; another object's
  bookmark is refused ("Bookmark is not valid for this object."); an object of 1,000,000 rows (about 70 MB) answered
  restored 1.2 s after the arm. Not probed: an abort before the undo bookmark persists, restore time at 1 GB (backlog
  293).
- **`getBookmarkForTime` can resolve a time up to about a minute early.** Probed live (2026-12-07), through side
  restores: an object idle for hours took writes at T−45 s to T−43 s, and the restore to T lacked all of them. With the
  writes 5.5 min before T and the object idle across T, the restore to T held exactly the rows of T. A T too soon after the
  object was created has no bookmark: 28 s after it, the restore was refused as `bookmark_unavailable` and nothing changed.

## Hyperdrive

An application may keep its data in Postgres through Hyperdrive instead of its object's SQLite
([ADR-0065](../decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) §10). A claim
below that names no live run is _not verified live_. `hyperdrive.live.test.ts` of `packages/provider-cloudflare` probes
them on an account and prints what it found; "the live run" below is its run of 2026-12-24, against a managed
PostgreSQL 18 cluster with 25 connection slots.

**What the operator supplies, per environment:**

- **A Postgres database of its own.** At least one database per application environment: the schema `app_<id>`
  carries the marker `<installation>/<app>@<env>`, and a deploy refuses a schema another environment or installation
  marked, or an unmarked one on a first deploy.
- **The provisioning URL**, in the application secret (never a variable) that `database.provisioningSecret` names,
  set in Control for the environment. It is the direct connection, not a pooler's (PgBouncer, a provider's "pooled"
  endpoint), of a role with `CREATEROLE` or a superuser. Only the runner's own code connects with it: it creates the
  environment's migration and runtime roles, applies the migrations, and derives each role's password from it. Control
  refuses a run of an environment that also has a variable of that name, and the runner refuses such a job, or one with
  a variable that holds the URL or its password under another name, before the build: variables reach the build sandbox.
  An environment's first preview has no published config, so no secret is named yet: there the runner compares the
  variables with every secret that is a Postgres URL with a password a deploy accepts, and a variable that holds
  the URL while no secret does is not found. A value that is no `postgres://` URL, or whose password holds a `%` that
  starts no escape, is refused as unreadable. Two more rules on its value, each refused before the database is reached, by
  the secret's name and never its value:
  - **TLS.** Its `sslmode` is `require`, `verify-ca` or `verify-full` (with `sslrootcert` naming the CA for the last
    two). An absent `sslmode`, `disable`, `allow` or `prefer` is refused, since the last two fall back to plain text.
    Every connection of the provisioning (the provisioning role's, the migration role's, the runtime role's login
    check) passes that mode to Bun.SQL as its `tls` option, which overrides any other TLS parameter of the URL and
    still reads `sslrootcert` (`provisioningConnector`, `packages/platform-node`). Only a loopback host (`localhost`,
    `127.0.0.0/8`, `::1`), as the test and local stacks use, may go without; it then connects as its URL says.
  - **Password length.** Its password is at least 20 characters. Each role's password is `HMAC-SHA-256(password,
    "fabrika-db-role:<role>")`, and the runtime role's reaches Hyperdrive, so a weak provisioning password could be
    guessed offline from any one derived password; below 16 characters the check that keeps it out of the Worker's
    variables (`holdsProvisioningCredential`) would not catch it inside a longer value either. Give the provisioning
    role a long random password. Zerops generates its own and checks none.

  **PlanetScale** routes a connection by its login, `<role>.<branch id>`: the provisioning URL is the branch's direct
  connection (port 5432, not the pooler's 6432) with the login its console shows, and each derived role logs in with the
  same suffix (`loginSuffix`, `packages/platform-node/src/managed-postgres.ts`), as does the user of the Hyperdrive
  config. SQL, `pg_roles` and the statements a deploy prints for the operator use the role's bare name. A URL of the
  pooler's port, of a replica or without the branch id is refused before Cloudflare or the database is reached.
  `sslmode=verify-full&sslrootcert=system`, as the console writes it, checks the server against the system's CAs. Its proxy
  ends TLS, so `pg_stat_ssl` reads false there though the connection is encrypted; it refuses one that is not.
- **Connection slots** on the server: at least 15 for Hyperdrive per environment, and some for the deploy. Set the
  config's limit after the first deploy (Hyperdrive's origin connection limit, under "Hyperdrive" below).
- **The account token** the installation deploys with needs the permission **Hyperdrive Edit** beside its Workers and
  R2 permissions. A token without it answers 403 on the configs' list.

**What environments may share.** Postgres roles belong to the cluster, a schema to one database, so the roles are each
environment's own: `mig_<id>_<hash>` owns the schema and runs the migrations, and the runtime role has two slots,
`dml_<id>_<hash>` and `dm2_<id>_<hash>`, granted alike, of which the one the Hyperdrive config holds may log in (the
second exists for credential rotation, below). The hash is over the application id and the remote environment
`<prefix><env>`, the name every other resource of the environment carries (`environmentDatabaseRoles`,
`packages/platform-node`). So:

- **Environments of one application in separate databases of one cluster** have separate roles and passwords; a deploy
  of one changes nothing of the other. They may use the same provisioning credential.
- **Two environments in one database** are refused: they would share the schema `app_<id>`, and the marker says whose
  it is.
- **The same remote environment in two databases** (two installations with the same name prefix, or one environment
  moved to another database) would share roles. A deploy refuses, before it changes either role, a role of the
  environment that owns objects or holds privileges in another database of the cluster (`pg_shdepend`). An
  environment that moves databases drops its schema and roles in the old one first.
- **Different applications** never share a schema or a role.

**When the marker no longer matches.** The marker's installation is the host of the installation's IAM issuer
(`FABRIKA_IAM_ISSUER`); no other stable installation id reaches the deploy. Two cases change it, and the deploy then
refuses the schema as another environment's:

- **The installation's IAM domain changed.** After checking that the schema is this environment's, the operator
  rewrites the marker with the provisioning credential, `COMMENT ON SCHEMA app_<id> IS '<new IAM host>/<app>@<env>'`,
  and deploys again. The roles are named after the remote environment, not the marker, so they stay.
- **The environment was first deployed locally** (`fabrika deploy` without an installation, marker `<app>@<env>`). The
  operator writes the installation's marker the same way before the environment's first deploy through Control. A
  local deploy without the issuer writes `<app>@<env>` again, so deploy one environment from one place. This holds
  when the installation has no name prefix: with one, every resource of the environment, its roles included, gets a
  new name, so the environment starts over there; drop the local schema and roles first.

**What the build checks.** The check step of the build migrates a throwaway PostgreSQL 18 from scratch with the
application's `fabrika db migrate` (the framework's tables, then `db/migrations`), then runs `fabrika db codegen
--verify` on it (`withThrowawayPostgres`, `packages/provider-cloudflare`). A migration that fails there fails the build
as `check failed: fabrika db migrate`, naming the file and the server's error; stale schema types fail it as on SQLite, after
the regenerated file was printed. A contract without a table has its migrations checked the same way, and stale types
then only print. The cluster has a random password and listens on a unix socket alone, in a private directory under the
build's `TMPDIR` (or under `/tmp`, when that path is too long for a socket), and is stopped and removed at the end, after
a failure or an abort too. It is empty, so a migration that only fails on the environment's rows still passes the build.
It holds the extensions PostgreSQL itself installs and no other, and a migration may not create one, so an application
whose migrations use an extension the operator created in the environment's database fails the check.
The runner image holds the server binaries (`/usr/lib/postgresql/18/bin`, from apt.postgresql.org). A build outside that
image looks for `initdb` and `pg_ctl` of PostgreSQL 18 where apt.postgresql.org, its RPM packages and Homebrew put them, then on
`PATH`, and without them fails with what to install. `initdb` refuses to run as root.

**Where the framework's migrations come from.** The build copies the framework's migrations (`fabrika_*`, the bundle
`fabrika`) from the `@fabrika/db` that the application's own `@fabrika/app` resolves in the checkout's `node_modules`,
at the application's pinned release, as Zerops runs them from the application's `fabrika db migrate`. The deploy
checks them as data (names, size, no link) and applies them before the application's, but Control's approval
classifies only `db/migrations/` of the commit: a checkout that ships altered framework migrations is not shown to the
approver as a data change. Backlog 330 verifies them against the release's known checksums.

**When the deploy fails after the migrations.** `provision-database` applies the migrations before `deploy-worker`
uploads the new Worker, and nothing rolls them back. A run that fails later, at `deploy-worker` or after it, leaves the
previous Worker serving on the migrated schema until a deploy succeeds. So an application's migrations stay compatible
with the release that is running, as on Zerops, whose init command migrates before the new containers serve: add before
use, drop after the last release that reads it.

**When a migration fails.** The run names the file, the server's message and its SQLSTATE (`Postgres migration
app/<file> failed: column "email" of relation "notes" contains null values (SQLSTATE 23502)`), as `fabrika db migrate`
does (`postgresFailureText`, `packages/platform-node`). It leaves out what quotes a row: the server's `DETAIL`
(`Key (email)=(…) is duplicated.`), and what the message itself puts in quotes (`invalid input syntax for type
integer: "…"`, or `relation "…" does not exist` where a migration casts a value to `regclass`). A quoted name stays when
the migration's own text holds it, or when the server reports it as the constraint, column or table of the error. Look the rest up in the database. What a
migration raises itself (`RAISE`) is reported in its own words, less what it quotes: put no value into them. An error of the driver itself, such as a refused connection, is withheld,
because it may contain the provisioning URL. The failed file is rolled back whole; the files before it stay applied.

**When a run is cancelled during the migrations.** The file that is running finishes and is recorded, no further one
starts, and the Hyperdrive config is not written. The next deploy goes on with the rest. As after a failed file, the
runtime role gets its grants on what the finished files created from that deploy. Under Control a cancel stops the runner's
container, so there the running file is rolled back instead.

**Rotating the provisioning credential.** Change the secret `database.provisioningSecret` names (a new password for the
provisioning role, or another role) and deploy, then deploy again at least 15 minutes later. Every role's password
derives from the credential, and Hyperdrive holds the runtime role's, so the first deploy moves the config from one
runtime slot to the other and the running Worker never holds a password its role lacks; a later deploy ends the old
slot's login once the database shows the move has taken:

1. `provision-database` reads from the config's `origin.user` which slot it holds, and never takes that slot for the
   free one. It finds that no slot that may log in does so with the password the new credential derives, while
   the migration role does not either (it still has the old credential's). That is a rotation. It sets the other slot
   to the new derived password, `LOGIN` and the environment's `search_path`, before it resets the migration role and
   applies the migrations; the migrations' grants reach both slots alike.
2. It `PUT`s the config over the new slot. From here Hyperdrive connects as the new slot as each of its edges takes
   the change; the old slot, untouched, still logs in for an edge that has not, and for any connection opened before.
3. `retire-database-role`, the next step, retires nothing in the deploy that moved the config: it records the move on
   the new slot (its role comment, `fabrika-pooler-since:<ms>`, by the database's clock). `deploy-worker` follows.
4. A later deploy finds the config still on the new slot and the record of the move. Once the record is 15 minutes
   old (`RETIRE_STANDBY_AFTER_MS`), and no session of the old slot is busy or was active in the last 15 minutes
   (`RETIRE_ACTIVITY_WINDOW_MS`), it sets the old slot `NOLOGIN` with no password and clears both records, so
   the old credential's derived password opens nothing and a later `LOGIN` alone would not revive it. It does so in
   `provision-database`, before the migrations, so a migration that fails does not hold it back, and logs it at once, so
   the run's log keeps it when a migration then fails; `retire-database-role` does it otherwise. Before that it logs why it waits and retires nothing. Sessions the old slot already holds run on
   until Hyperdrive closes them.

**The run says when the rotation is not finished.** Until the old slot is retired, every deploy's run ends with a
"Needs attention" block (the executor prints it on stderr after the step list, so it closes the run's log in the
console and in `fabrika control runs log`): `rotation pending`, the time by the database's clock from which a deploy
retires the old slot, and the statement that retires it by hand. A retirement that failed ends the run the same way,
as a `warning:`. Nothing deploys on its own to finish a rotation: someone deploys again, or retires by hand.

**After a leak, retire the old slot by hand at once.** The automatic retirement waits for evidence that no edge of
Hyperdrive still uses the old slot, so for at least 15 minutes after the deploy that moved the config the leaked
credential's derived password still logs in. Once that deploy has succeeded, with the provisioning credential:

```sql
ALTER ROLE dml_<id>_<hash> NOLOGIN PASSWORD NULL;  -- the slot the config left (dm2_… when the config moved to dml_…)
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'dml_<id>_<hash>';
```

The config's user (the role the Hyperdrive config `<prefix><env>-<app>-database` names) is the slot to keep; the run's
"Needs attention" line names the other one. An edge that still held the old config fails to connect until it takes
the new one. The next deploy finds the old slot retired and goes on as after an automatic retirement.

A session's start (`backend_start`) of another role is visible only to a superuser, a member with that role's
privileges, or `pg_read_all_stats`. A provisioning role that is none of these sees no start, so for it the 15 minutes
alone decide; Cloudflare documents no bound on how long an edge keeps a config. In the live run Hyperdrive connected as
the new slot within 182 ms of the `PUT`, 20 s after it the old slot held no session, and none of 378 requests from the
`PUT` to the retirement 15 minutes later failed: one account, requests from one place, so no bound either. Every session of the old slot counts, whenever it started, as long as it is not
idle (a query runs or a transaction is open, however long ago it began) or it started or went idle within the last 15 minutes (its
`backend_start` or `state_change`): an edge that still holds the old config serves through pooled connections it may
have opened before the move, and each query it runs moves `state_change` into the window. A connection left idle for
longer carries no traffic, and would keep working after the retirement anyway, so it does not hold the retirement back
for good. One that keeps running queries does; the run names it with the statement that ends it (`SELECT
pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '<old slot>'`), after which the next deploy retires.

So whoever holds the old credential can hold the automatic retirement off for as long as they keep one session busy,
and while they do, a further rotation is refused `retirement-pending`. That is why a leak is never left to the
automatic retirement: retire the old slot by hand with the two statements above (`ALTER ROLE … NOLOGIN PASSWORD NULL`,
then `pg_terminate_backend` for its sessions).

`retire-database-role` never fails the deploy and does not wait on the Worker's: what it cannot do now (the migration
lock held for more than 10 s by another environment's migration, a dropped connection) is a warning in the run's log,
and the next deploy tries again. The deploy writes the moved slot before the migration role, so a run that fails at any
step is retried by deploying again: the moved slot already logs in with the new credential, so the retry chooses it and
goes on. When the config's write is what failed, the config still names the slot it held, so the retry knows it moves the
config and records the move as step 3 does. A run that fails before its retirement step leaves no record, so the first later deploy that finds both slots
logging in records the move, and one after it retires. Every deploy runs `retire-database-role`, which changes nothing
when only one slot may log in (and removes the password of a slot set `NOLOGIN` by hand that kept one). Rotating back
moves to the first slot again the same way.

**Changing the credential again before the earlier rotation is retired** (it leaked again): both slots log in and
neither with the new credential, and the record the earlier rotation's deploy wrote names the slot the config holds.
When that record already qualifies for the retirement, the deploy retires the slot the earlier rotation left and
rotates onto it, all before its migrations. Otherwise it is refused before it writes anything (`retirement-pending`),
naming the slot the config holds, the slot still to retire, and either the time from which a deploy retires it (deploy
again then, with the new credential left in place) or the sessions that hold it back with the statement that ends
them, and the statement that retires it now by hand (`ALTER ROLE <old slot> NOLOGIN PASSWORD NULL`), after which a
deploy rotates. Without a record on the slot the config holds (the earlier rotation's deploy failed before or after its
write and no deploy since recorded the move), nothing says since when the config has held it, and the deploy is refused
as an overtaken rotation (below).

While both slots log in, a job attempt's transaction can run as the old slot while the fence's `pg_cancel_backend` (the
end of an attempt, `packages/db/src/job-leases.ts`) goes out over a connection of the new one. Postgres lets a role
cancel only the backends of a role whose privileges it has, and shows it another role's `xact_start` as null, so that
cancel matches no row and does nothing, without an error (checked on Postgres 18). The miss is bounded and changes no
data: the fence set the transaction's `statement_timeout` and `idle_in_transaction_session_timeout` to the attempt's
remaining time, so its statement ends at the attempt's deadline at the latest, and the client has already abandoned
the transaction, whose `ROLLBACK` waits behind that statement, so nothing it wrote commits. The slots are not made members of each other for it: a membership runs
one way (Postgres refuses a cycle), would have to flip with every rotation, and would widen what `verifyRoles` holds the
family to.

**Rotating to another role** needs that role to administer the environment's roles. Postgres 16 and later let a
`CREATEROLE` role alter only the roles it holds `ADMIN` on, which it gets for the roles it creates. The deploy checks it
before it writes anything and names the grant; run it with the old credential or as a superuser before the rotation:
`GRANT mig_<id>_<hash>, dml_<id>_<hash>, dm2_<id>_<hash> TO <new role> WITH ADMIN OPTION`. A superuser needs nothing.
Postgres 15 lets a `CREATEROLE` role alter every role that is not a superuser and grants it `ADMIN` on none it creates,
so there the check does not run and no grant is needed. The provisioning needs Postgres 15 or later (its checks read
`pg_parameter_acl`) and refuses an older server before it writes anything. CI runs every suite on Postgres 18 (and 17
nightly); the role-family and provisioning suites (`application-postgres-roles.test.ts`,
`provision-database.postgres.test.ts`) were run by hand on 15 when this path changed, and no CI job runs 15.

**When no runtime slot logs in with its derived password.** A later deploy reads, before it writes anything, which slot
may log in and whether it does so with the password the current credential derives. Four cases are not a rotation, and
each is refused before any migration or password change, while the running config keeps working with whatever password
it holds:

- **The live slot's password was changed in the database**, by an operator or by application code: in Postgres a role
  may always change its own password (`ALTER ROLE CURRENT_USER PASSWORD …`), and nothing the platform grants or revokes
  prevents it. The deploy tells it from a rotation because the migration role still logs in with the current
  credential's derived password, which no deploy changed. The running Worker fails to connect as well, since Hyperdrive
  still holds the derived one.
- **Both slots are `NOLOGIN`, or the slot the config holds is**: someone disabled the environment's login in the
  database, for example to cut a suspended environment off its data (see "Taking it offline"). While a rotation is
  pending, the slot the config holds is the one it names as its user, whether or not the move was recorded; with only
  that one disabled the deploy refuses the same way, with this credential or any other, rather than hand the config the
  other slot or give the disabled one a new password and its login back. `ALTER ROLE <slot> LOGIN` on the slot the
  refusal names, which kept its password, then deploy.
- **A rotation prepared a slot, and that slot was disabled before the config moved to it** (`rotation-unfinished`): the
  config's write failed, both slots were disabled to cut the environment off, and only the one the config holds was
  enabled again. The config works: its slot has the password of the credential before the rotation. The deploy tells
  the prepared slot by the comment the rotation left on it (`fabrika-prepared`, gone once the move is recorded).
  `ALTER ROLE <prepared slot> LOGIN`, then deploy, which moves the config to it. Nothing is to be deleted. If the
  prepared slot logs in but not with the password it was given, set that password back first (the command below).
- **A rotation was overtaken by another credential**: both slots may log in, neither with the current credential, and
  the slot the config holds carries no record of the earlier rotation. Put the credential of the unfinished rotation
  back, deploy, then change it. Or, once no session of the other slot is active, retire that slot by hand (`ALTER ROLE
  <the slot the config does not name> NOLOGIN PASSWORD NULL`), after which a deploy rotates onto it. With a record, the
  deploy waits for the earlier rotation's retirement instead (above).

Should Cloudflare ever answer a config without its origin's user, or with one that is no slot of the environment (a
config edited by hand), the deploy says so in its log and goes by the records in the database alone. They miss a
config's write whose deploy ended before `retire-database-role` recorded it: until a later deploy records the move,
disable both slots to cut the environment off.

For a changed password, set it back; delete the config only when the Worker cannot reach the database any more:

- **Set the role's password back to the derived one.** With the provisioning credential, `ALTER ROLE <slot>
  PASSWORD '<derived>'`, where `<slot>` is the slot the config holds (the one that may log in) and `<derived>` is the
  base64url (unpadded) HMAC-SHA-256 under the provisioning password of `fabrika-db-role:<slot>`, for example `P=… R=dml_…
  bun -e 'console.log(require("node:crypto").createHmac("sha256", process.env.P).update("fabrika-db-role:" +
  process.env.R).digest("base64url"))'` with `P` read without echo. The next deploy passes the check. This keeps the
  running config and needs the credential the config was written with.
- **Delete the Hyperdrive config `<prefix><env>-<app>-database`** with Cloudflare's own tools, then deploy. With no
  config of that name the deploy is the environment's first provisioning: the schema's marker is this environment's,
  so it is kept, the first slot's and the migration role's passwords are reset to the values the current credential
  derives, and a new config is created over the first slot. That is a move, so a later deploy's `retire-database-role`
  ends the other slot's login, as after a rotation. The application cannot reach the database from the deletion until
  that deploy's Worker is live.

**What the platform does not do:** it takes no backups of the database and restores none, offers no Data Studio,
export or import for the environment, and runs no maintenance barrier; the cluster's own tools do that.

**Removing a Postgres environment** (deleting it, or its application) deletes its Hyperdrive config
`<prefix><env>-<app>-database` (`removeEnvironment`, `src/environment-removal.ts`), which carries the runtime slot's
password and which a later environment of the same name would otherwise adopt. Control asks before the registry delete,
under the environment's run lease and with no run of it still running, so no deploy starts during the call and binds the
config it deletes, and it holds the lease until the registry delete has committed (the delete takes the lease over), so
no deploy starts between the two and recreates Workers and a config for an environment Control no longer knows. The config goes only once neither the application Worker
`<prefix><env>-<app>` nor its proxy `<prefix><env>-<app>-proxy` exists, nor any other Worker of the same env that binds
the config: an application with its own `resources` names its Worker itself (`<app>` or `<app>-…`), and the delete finds it by its Durable
Object namespace, as `environmentRemains` does, and by its binding of this config. While one exists, the delete is refused with 409,
nothing is deleted, and the message names each Worker that exists with its `wrangler delete --name …`. Delete them, then
delete the environment again. This is the order every environment's removal follows (the resources at the provider
first, then the environment: [deployment-namespaces.md](./deployment-namespaces.md#releasing-a-claim)); the platform
deletes no Worker. An environment on SQLite is not held to it, because nothing of it carries a credential: its delete
goes through while its Workers run, and they keep serving until the operator deletes them; nor does it wait for a run
still marked running whose holder went (the provider answers `none`), only for a live run lease, as before. A Postgres environment's
registration is not deleted first, because the config would then outlive the only record through which Control finds
and deletes it, still carrying the runtime role's password, and a later environment of the same name would adopt it.
A config already gone is no error, so a retried delete converges. Cloudflare itself guards nothing here: in the live run it
deleted a config a running Worker bound, and the Worker's next request failed. A token without
Hyperdrive Edit deletes nothing and blocks nothing: the answer names the config among what stays, for Cloudflare's own
tools. A failure of any other kind is 502, and the environment stays registered for a retry; a lease lost during the
call (its renewal failed) is 409, retry. Deleting an application asks each of its environments first whether a Worker
still holds the config, deleting nothing, so one that does refuses the delete before any config is deleted; should one
still refuse after another's config went (a Worker deployed in between), the message names what was already removed.
An environment on SQLite is asked nothing of Hyperdrive (what a failed Postgres deploy may have left it: "Changing the
database", below).

The operator's database is never touched. The answer (`kept`, printed by `fabrika control apps environments delete`)
names what stays: the schema `app_<id>` with its data and the roles `mig_<id>_<hash>`, `dml_<id>_<hash>` and
`dm2_<id>_<hash>`, with the statements that drop them, run with the provisioning credential: `SET ROLE mig_…; DROP
SCHEMA app_<id> CASCADE; DROP OWNED BY mig_…; RESET ROLE; DROP ROLE dm2_…, dml_…, mig_…;`. A new environment of the
same name in the same database finds the schema's marker its own and adopts the data; drop it first to start empty.

**Changing the database.** Control refuses a commit that names another database once a run of the environment may have
served, because the application would start on an empty one. A run counts when its provider deploy succeeded, also when a
later step (the IAM schema) failed it, and when it failed without reporting that it changed nothing: `deploy-worker` may
have uploaded a version before the failure, and that version may hold rows. A run that failed in the build, the check or
`provision-resources` reports `untouched` and does not count, so a first deploy on a platform that could not read the
commit's `database` strands nothing: the environment takes the database of its next commit, in either direction. After
any other failure, delete the environment and create it again, or deploy the change to a new one. A suspended environment
keeps its database too, because each database is taken offline its own way: resume it first.

**Its Worker's name.** A config that writes its own `resources` names the application Worker `<app>` or `<app>-…`, in
lower-case letters, digits and `-`, at most 63 characters with the environment before it; a deploy refuses any other
name on Postgres. Control finds the Worker to switch off through the proxy and writes only to a
name of the application's own, so an environment under another name could not be taken offline, nor brought back.

**Taking it offline.** "Take offline" (`apps.environments.suspend`) cannot close the environment's object, which runs
only the jobs, so Control switches the Worker instead (`packages/provider-cloudflare/src/suspension.ts`). Under the
environment's deploy lease, with no run still running, it records the suspension, then writes `FABRIKA_SUSPENDED=1` as a
plain-text binding of a new version of the application Worker the proxy binds as `APP` (the settings PATCH that writes
workload keys, every other binding inherited by its type and name), deploys that version again with an immediate
Durable Object code update, and reports the environment offline only once the deployments list serves that version
alone at 100% and its settings hold the binding. A switch it cannot confirm answers 502 with the suspension recorded;
repeating `suspend` or `resume` is the retry. While the Worker holds the binding it serves its static files and answers
every other request 503 with `Retry-After` (as the SQLite object does in maintenance `closed`), opens no connection and
forwards no repair tick; the job object's alarm, wake notice and repair tick run nothing and arm nothing. A request in
flight at the switch finishes on the version that admitted it, and the code update cuts off a job run in flight, which
the scheduler reaps as crashed after `resume`. A deploy of the suspended environment writes the binding again (Control
hands it as a managed variable), so it stays offline; a runner older than the name refuses that job. `resume` removes
the binding the same way and clears the record once Cloudflare confirms it. Without a record it reads the binding on the
Worker first: one that is there is removed, and only when there is none `resume` answers 409 "not suspended". So it also
brings back an environment whose record a rolled-back Control cleared
([Rolling a release out](release-process.md#postgres-through-hyperdrive)). The first request of the new version starts
the scheduler again.

The suspension stops the application and touches no role: the runtime slot the Hyperdrive config holds can still log
in. To cut the data off as well, disable in the cluster the login of the slot the config `<prefix><env>-<app>-database`
names as its user (`ALTER ROLE dml_<id>_<hash> NOLOGIN`, or `dm2_…`; after a rotation and before the later deploy that
retires the old slot, both slots log in, so disable both) and end its sessions (`pg_terminate_backend` over that
role's `pg_stat_activity` rows).
While no slot may log in, or the slot the config holds may not, a deploy of the environment is refused before it writes
anything (`login-disabled`, below), so the environment stays as it is. To bring it back, first `ALTER ROLE <the slot the config names> LOGIN` with the
provisioning credential (it kept its password), then `resume` or deploy. The other slot has no password: since its
retirement, or, if it was disabled here before it was retired, since the first deploy after this one, which removes
the password of a slot that may not log in.
A rotation needs the same: it cannot start while no slot logs in.

**The facts the deploy and the runtime rely on:**

- **The REST API.** `GET /accounts/{id}/hyperdrive/configs` is paged with `result_info`; `POST` creates a config from
  `{ name, origin: { scheme, host, port, database, user, password }, caching }` and `PUT …/configs/{id}` replaces it
  whole. `caching: { disabled: true }` is sent on every write, because a `PUT` without `caching` resets it to the
  default, which caches reads; the deploy reads the config back and refuses one that does not say caching is disabled.
  A read answers no origin password: `GET …/configs/{id}` answers an `origin` of exactly `host`, `port`, `database`,
  `scheme` and `user`, the user as it was written (verified on an account, 2026-12-24), which is how a deploy knows the
  runtime slot the config holds. A `POST` connects to the origin first: a wrong password answers 400 with code 2013, a
  login name the server refuses 400 with code 2015 (verified the same day). The deploy's errors carry the HTTP status and Cloudflare's error codes only,
  because an error body may echo the origin.
- **Hyperdrive's leg to the origin: TLS, the certificate not checked.** The deploy sends no origin TLS setting, so the
  config runs with Cloudflare's default and reads back with `mtls: {}`. In the live run that default connected to a
  server that refuses a connection without TLS, so it encrypts. That it verifies the server's certificate only against a
  CA uploaded to the account is not verified. Whoever can answer for the database's host on that path could take the
  runtime role's password. Backlog 332 uploads the database's CA and writes `verify-full`.
- **The binding hands the Worker Hyperdrive's credential, not the origin's.** The live suite compares, inside the
  Worker and by SHA-256, the binding's `connectionString` (its password raw and decoded), `user`, `password`, `host`
  and `database` with the derived runtime password; the live run found no match.
- **Pooling is per transaction.** A connection keeps no session state between transactions, so the runtime sends no
  startup parameter and no session `SET`: the schema is the runtime role's default `search_path`, which provisioning
  sets, and a statement-level setting is `set_config(…, true)`. Statements are unprepared. Inside one transaction,
  `pg_backend_pid()` and `xact_start` name one server backend, so the lease fence's cancel
  (`pg_cancel_backend`, matched by both, from another connection of the same role) reaches it. Probed locally
  (2026-12-23) under `wrangler dev` 4.170.0 with local Hyperdrive over PostgreSQL 18, and through PgBouncer 1.26.2 in
  transaction mode in CI (`bun run test:pooler`), and through Hyperdrive's own pool in the live run.
- **A Worker invocation opens at most six connections at once**, shared with its other outbound calls, and a
  postgres.js socket stays open until its client ends. An event takes at most three Hyperdrive connections
  (`HYPERDRIVE_CLIENT_MAX`) and leaves three to the application's `fetch`es and bindings. A request takes them on one
  client: its invocation, and each relay step, is one transaction on one connection. The job object's alarm takes one
  for the take, the lease renewals, the cancel of a timed-out attempt and the finish, and starts one job run, whose
  attempts get a client of two: a job's `ctx.db` read inside its `ctx.transaction` is a statement of its own beside the
  transaction, so an attempt that shared connections with another could wait on it forever. Other due jobs stay due;
  the alarm arms at once and the next alarm, an invocation of its own, takes the next. 1 + 1 × 2 = 3
  (`JOB_*_CONNECTIONS`, `JOB_ATTEMPTS_PER_ALARM`, `packages/app/src/cloudflare/postgres-runtime.ts`).
- **Hyperdrive's origin connection limit: at least 15 per environment, and all of them together below the server's
  slots.** A config the deploy creates has Cloudflare's default `origin_connection_limit`, 60 on the account of the live
  run. A deploy never sends the limit, and its `PUT` left a lowered one as it was (verified 2026-12-24).
  - _Too high for the server._ One with 25 slots, 6 of them reserved or the service's own, ran out under two environments
    and the sessions of a deleted config: the deploy fails or warns with SQLSTATE 53300, and so do requests that need
    another connection.
  - _Too low for a job._ An event that holds a transaction and asks for a second connection can wait on itself: after 15 s
    Hyperdrive refuses it with SQLSTATE 58000, "Timed out while waiting for an open slot in the pool". Measured with
    postgres.js alone, one caller at a time, a transaction and one statement beside it: at a limit of 5 to 8, 24
    of 169 calls stalled; at 10 to 20, none of 907. At 10, 8 of 91 stalled with eight callers at once. `prepare: true` and
    `prepare: false` stalled alike. It behaves as if the limit were split into five pools and a connection waited in its
    own (an inference; Cloudflare documents a soft limit and no split). A job run uses up to three connections at once
    (above), hence 15. A run that stalls loses nothing: its lease expires and the job runs again.
  - _Requests_ hold one connection each and only queue: at 5, 50 callers at once for 40 s got no error from the pool, and
    the slowest answer took 7.3 s.

  Set it once per config: `wrangler hyperdrive update <id> --origin-connection-limit <n>`. Backlog 335 has the deploy do it.
- **Hyperdrive keeps the sessions of a deleted config for a while.** In the live runs they stayed open for up to 20
  minutes after the config and its Worker were deleted, and held their slots until then. End them with
  `pg_terminate_backend` before the runtime role is dropped: afterwards `pg_stat_activity` names no user for them.
- **wrangler 4.170.0 accepts `hyperdrive: [{ binding, id }]` and `placement: { mode: 'smart' }`** in a generated
  `wrangler.jsonc` and bundles the `cloudflare-postgres` entry with postgres.js under the `workerd` condition. The live
  run deployed such a Worker, and its `/healthz` answered 200.
- **Client latency.** Probed locally (2026-12-23, `wrangler dev`, local Hyperdrive, Postgres on the same host): a new
  client's connection and first statement took 5–17 ms, the next statement on it 0–3 ms. Through
  Hyperdrive and Smart Placement, in the live run (36 samples): connection and first statement 38 ms median, 69 ms p95;
  the next statement 16 ms median, 17 ms p95.
- **Every new connection sends one catalog query first.** postgres.js's `fetch_types` stays on, because postgres.js
  3.4.11 never resolves `reserve()` on a fresh pool with it off (porsager/postgres#1219), and `reserve()` resolves only
  after the query answered: `select b.oid, b.typarray from pg_catalog.pg_type a left join pg_catalog.pg_type b on b.oid
  = a.typelem where a.typcategory = 'A' group by b.oid, b.typarray order by b.oid`. Each event opens its own client, so
  each pays it once per connection it opens; Hyperdrive does not cache its answer for the next event. Probed locally
  (same setup): 1–3 ms of a fresh connection's 5–11 ms reservation. In the live run it took 17 ms median and
  32 ms p95 on an open connection, of a reservation's 22 ms and 54 ms. Backlog 331 drops
  it once upstream allows.
- **What the live suite runs in workerd through real Hyperdrive** (`hyperdrive.live.test.ts`), on postgres.js's `cf`
  build rather than the Node build the local suites use: a relay request whose step writes and reads; a due job the
  alarm runs to its end, its workload token minted by a stand-in IAM in the Worker; and a job attempt held on a lock
  past its 5 s limit, whose cancel stops the backend Hyperdrive gave its transaction while the lock still holds, so the
  lease finishes `failed`. All three passed in the live run; the alarm ran the due job, whose wake the suite
  wrote behind the framework's back, 20 to 63 s later, at its next 60 s refresh.
- **An application under traffic.** Run on 2026-12-24 with an application of four tables, a queue job and a cron, deployed
  with `fabrika app deploy`, while three callers listed, read and wrote without a pause:
  - a deploy with a migration that adds a column and an index: 462 calls, none failed;
  - a deploy after the provisioning secret changed, which moves the config to the other slot: 408 calls, none failed;
  - a deploy whose migration fails on the environment's rows: the run names the file, the server's message and SQLSTATE
    23502, the Worker is not deployed, and the running version keeps answering;
  - every session of the runtime role ended four times a second for 15 s, with six callers: calls failed at once with 500
    or 503, none hung, the slowest answered one took 1.2 s, and the application answered again when it stopped. The job run cut off
    in its middle held its lease until it expired (`limits.timeoutMs` and one minute, 15 minutes by default); the job then
    ran again by itself and finished what was left.
- **The suspension switch.** What "Take offline" relies on of Cloudflare's API, which held in the live run: the settings
  GET lists a `plain_text` binding by its type and name; a settings
  PATCH that names an existing binding by `{ type, name }` alone keeps it as it was (the workload key write relies on
  the same, for the other binding types); the version that PATCH creates is the first deployment's single version at
  100%; and a request after the immediate code update reaches the new version. The Worker then
  answered 503, a wake due while it was offline was not taken for 75 s, and it ran after `resume`. The
  runtime's half is covered locally (`cloudflare-postgres-adapter.test.ts`, "a suspended environment").

## R2

- **A 40 MB upload streams into a multipart object.** Probed live (2026-11-20): an application file of 40,000,000
  bytes, sent as one multipart form request through the proxy, reads back with an equal SHA-256; the request took
  23.6 s. The framework writes a file from `R2_PART_BYTES` (8 MiB) up as an R2 multipart upload
  (`packages/app/src/cloudflare/r2-files.ts`); uploads of 9, 17, 25 and 33 MB (multipart) and of 1 and 7 MB (one
  conditional `put`) also read back intact.
- **A conditional put refuses an existing key.** Probed on local workerd: `put(key, body, { onlyIf: { etagDoesNotMatch:
  '*' } })` on an existing key answers `null` and keeps the object. An etag passed to `onlyIf` is unquoted; R2 refuses
  a quoted one.

## Workers runtime

- **No `Bun` global.** Code a Worker bundles must not call `Bun.*` (a test bundles the Cloudflare fixture and refuses
  it, `packages/app/src/__tests__/cloudflare-bundle.test.ts`).
- **An RPC stub answers every name.** `'x' in env.BINDING` is `true` and `typeof env.BINDING.x` is `'function'` for any
  `x` on a service binding to a `WorkerEntrypoint`; calling a method the entrypoint lacks throws `The RPC receiver
  does not implement the method`. Probed on local workerd.
- **A large `define`.** Probed locally: a 233,280-character manifest string builds (`wrangler deploy --dry-run`,
  291 KiB) and the Worker reads it back intact. Probed live (2026-11-20): the account accepts a proxy Worker of
  545,747 bytes whose `define` bakes a 219,931-byte manifest of 700 endpoints, and the proxy serves.

## WebSockets and hibernation

[ADR-0105](../decisions/0105-an-open-page-learns-of-a-change-over-a-live-connection.md) rests on these facts. Probed live
in December 2026 with two throwaway Workers and an object, wrangler 4.170.0 and 100 clients from one machine: a public
Worker, a service binding, a Worker without a route, and a Durable Object that called `acceptWebSocket`.

- **A `101` crosses a service binding with its socket**, when the Worker in front passes `webSocket` on. An answer
  rebuilt from its body and headers alone reaches the client as a 502.
- **An object sleeps with its sockets open.** 59 messages, each after a minute without one, were all sent by a new
  instance, and none of the 100 connections dropped. Waking added about 35 ms. The attachment of a socket and the
  object's storage survive, its memory does not.
- **A ping answered by `setWebSocketAutoResponse` wakes nothing.** 100 clients pinged every 20 s meanwhile.
- **A deferred deploy keeps the sockets, an immediate one drops them.** After a deploy with `deferred 300s` all 100 stayed
  connected and the object ran the new code within 22 s. After an `immediate` one all 100 closed with 1006 and were back
  within 3.1 s, most of which was their own random delay. A deploy of the Worker in front dropped none in 5 minutes.
- **The object answers a page's close itself** below compatibility date 2026-04-07: until `webSocketClose` calls
  `ws.close`, the page's socket stays closing. A code that came with no close frame (1005) may not be sent back.
- **Probed on local workerd only (1.20260312.1 and 1.20261129.1): a close from the object may arrive late.** On a socket over which the
  page has sent nothing yet, the page hears of `ws.close` only once the object leaves memory, about 10 s later. After
  one message from the page it hears at once. So a page sends a ping as soon as its socket opens. _Not verified live._
- **Billing.** Documented: an object is billed for duration while it runs or cannot hibernate; one that waits for an
  alarm with hibernating sockets can. An incoming WebSocket message counts as a twentieth of a request, an automatic
  answer as none, and a `setAlarm` as one row written
  ([Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)). _Not verified
  against an invoice._

## Containers

Probed live on 2026-12-10, with wrangler 4.170.0 (the runner's pin), on an account shared with other Workers,
using two throwaway Workers that were deleted afterwards. The container ran `python:3.12-alpine` from Docker Hub,
pinned by its index digest, under the default scheduling policy.
[ADR-0097](../decisions/0097-an-application-calls-a-private-service-container-the-platform-owns.md) rests on these
facts.

- **Reach.** A container belongs to a Durable Object class of the same Worker and is reached only through that
  class. Its container application record carries no ingress; its only network field is `bandwidth_limit_mbps`.
- **Image.** A registry reference pinned by digest deploys with no Docker engine on the deploying machine. Only a
  Dockerfile `image` needs one, because wrangler builds it locally (Cloudflare's image documentation).
- **Egress with `enableInternet: false`.**
  - An undeclared host does not resolve. Whether a DNS query still leaves the container was not observed.
  - A TCP connection to a raw IP is accepted locally, then reset unless its TLS server name or HTTP `Host` matches an
    intercept. No answer from the target came back.
  - A host intercepted to a `WorkerEntrypoint` of the same Worker (`ctx.exports`) is forwarded over HTTP and HTTPS.
    HTTPS works when the container trusts `/etc/cloudflare/certs/cloudflare-containers-ca.crt`.
  - The intercept matches HTTPS by the TLS server name, but the request the entrypoint receives names the `Host` the
    container sent. A forged `Host` behind a declared server name reached the entrypoint.
- **Egress with `enableInternet: true`.** Names resolve, and TCP to any IP on any port connects (port 53 and TLS to
  443 were probed).
- **`ctx.exports`** works with compatibility date 2025-05-25 plus the `enable_ctx_exports` flag. Otherwise it needs a
  date of 2025-11-17 or later (Cloudflare's documentation).
  - It also exposes a plain-object named export (`export const Gate = { fetch }`): a Durable Object's
    `this.ctx.exports.Gate.fetch(…)` reached it in local workerd 1.20261129.1 with the flag and date 2025-10-01.
    `FabrikaServiceEgress` is such an export. On a live account (December 2026, date 2025-10-01 with the flag) an
    `interceptOutboundHttp` to it carried the container's request to the gate and the gate's answer back.
- **Environment.** The container sees Cloudflare's own variables (`CLOUDFLARE_APPLICATION_ID`,
  `CLOUDFLARE_DURABLE_OBJECT_ID`, location and region), the image's, and what `start({ env })` passes. It sees no
  Worker variable or secret.
- **Names.** A container application name is account-wide.
  - wrangler refuses a name that another Durable Object namespace holds ("associated with a different durable object
    namespace"), but only after it has uploaded the Worker's code.
  - The account API (`GET /accounts/{id}/containers/applications`) lists each application with
    `durable_objects.namespace_id`.
- **Foreign binding.** Another Worker on the account can bind the class with `script_name`, call it, and so make it
  start its container. Calling a new name creates that Durable Object, which the containers API then lists with no
  instance placed.
- **Lifecycle.**
  - Redeploying without the `containers` entry leaves the container application in place, and the class still starts
    containers.
  - Deleting the Worker leaves the container application too, until it is deleted through the API.
  - Adding the entry back is "no changes".
- **A chunked answer through the intercept.** A container image's fast HTTP client (fortio's) read a chunked answer that the
  intercept's Worker streamed as an empty body on seven calls of eight; the same answer with `Content-Length` arrived
  whole every time, and the image's Go standard client read the streamed chunked answer whole (live, December 2026).
- **Idle stop.** The platform stops an instance (SIGTERM, exit 143) about 27 s after its Durable Object's last request
  ended, although `setInactivityTimeout(600000)` was set (live, December 2026). Cloudflare's own Containers class
  keeps its object alive with an alarm handler that waits until its `sleepAfter` (`@cloudflare/containers`, source
  read at 0.0.25).
- **Restart in a pool of one.** A `start()` while the stopped instance is still being released fails: the awaited
  `setInactivityTimeout` rejects with "There is no container instance that can be provided to this Durable Object, try
  again later", and the replacement VM is placed and started within about 8 s.
- **`running`.** workerd sets `running` on `start()` and clears it only when a `monitor()` promise settles, so an
  object that never calls `monitor()` reads a stopped instance as running (`api/container.c++`, source read).
- **Capacity.** At `max_instances`, `start()` does not throw; the container never comes up, and the next call to the
  Worker answers 1101.
- **Cold start.** The time to the first answer of a fresh instance was:
  - 6.0–6.9 s on a node without the image (11.8 s once);
  - about 1.1 s on a node that already held it.

  Cloudflare does not cache images pulled from Docker Hub, ECR or Google Artifact Registry (Cloudflare's
  documentation).
- **`enable_ctx_exports` from 2025-11-17.** workerd turns `ctx.exports` on by date from 2025-11-17 and refuses the
  enable flag on such a date ("became the default … does not need to be specified"; `compatibility-date.c++`, source
  read).
- **Local.** Lopata (source read at 0.24.0) starts a container in Docker and honours `enableInternet: false` for a
  `ContainerBase` subclass; its low-level `ctx.container.start()` ignores the option and starts with network (its
  runtime's default), and has no `setInactivityTimeout` (source read at 0.35.0). It implements no
  outbound intercepts (`lopata/src/bindings/container*.ts`). _Not verified live._
