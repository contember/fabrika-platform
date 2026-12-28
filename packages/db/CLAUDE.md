# @fabrika/db

The scoped data layer for applications, on Postgres (Bun, Zerops) or on SQLite (a Cloudflare Durable Object): handlers
reach rows only through a capability (`Ref` or `Within`) and only for the operation its action allows. It runs inside
the application process, so it stops honest mistakes and makes a bypass conspicuous; it is not a hard boundary against
code in the same process. Design: [ADR-0012](../../docs/decisions/0012-fabrika-app-runtime.md),
[ADR-0017](../../docs/decisions/0017-service-owned-postgres-migrations.md) for its migrations,
[ADR-0065](../../docs/decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) for
SQLite, and [application runtime](../../docs/reference/application-runtime.md) for how `serve` and `boot` bind it.
Assumes the root CLAUDE.md.

Published (`publishConfig.access: public`): applications depend on it.

```bash
bun run typecheck
bun test    # policy · derived-tables · tables · store · guard · hardening · type-attacks · codegen · testing · postgres, orm, data-ergonomics, testing-connections, hyperdrive (need FABRIKA_TEST_POSTGRES_URL)
FABRIKA_TEST_POSTGRES_DRIVER=postgres-js bun test   # the same suites over postgres.js through openHyperdrive (root: test:postgres-js)
            # sqlite-engine · sqlite-migrate · codegen-sqlite · testing-sqlite · *-sqlite (bun:sqlite, no backend: they never skip)
```

| Module                  | What it owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtins.ts`           | The built-ins captured at load, `NameSet`, and `parseList`, the one way a caller's array is read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `capability.ts`         | `Ref` / `Within` (opaque, type-only member), `CapabilityAuthority`, `MAX_WITHIN_VALUES`; no Bun.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `policy.ts`             | `defineTables` / `readTables`: the table policies, containment derived from the vocabulary, checked against the column list; row types.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `orm-types.ts`          | The mini-ORM's handle types and `DbIndex`, which `@fabrika/app`'s kit builds once; types only, exported by `@fabrika/db/tables` too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `orm.ts`                | The mini-ORM at runtime: the `ctx.db` handles of one site, own-target read, `getForUpdate`, keyset lists, `all` (`MAX_ALL_ROWS`), `unscoped`, queue claims, `rowsNaming`; `dataAccess`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `vocabulary-tables.ts`  | The vocabulary form of the policies (authoring and normalized types), `TypedColumnList`; types only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tables.ts`             | `@fabrika/db/tables`, browser-safe: the policies as data (`tablePolicies`), `readTables`, `isTables`, `applicationRowsPlan`, `applicationRowRefusalText` and `accessTables`, which `ctx.sql` and the migration classifier keep from writing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `application-rows.ts`   | `planApplicationRows`: the rule of the `appRows` an endpoint access case seeds (tables, columns, values, links, order), which `@fabrika/check` reports and the test kits throw.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `temporal.ts`           | Days and timestamps at the boundary: a read's `YYYY-MM-DD` (`answerDays`), a write's strict day and ISO 8601 text (`dayInput`, `timestampInput`); on SQLite a timestamp's stored text (`storedTimestamp`) and a read's `Date` and boolean (`answerRows`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `json.ts`               | JSON columns at the boundary: a write's JSON value checked and serialized to the text it binds (`jsonInput`), SQLite's stored text parsed on read (`sqliteJson`), a declared schema's parse of a write (`schemaInput`) and of a read (`schemaOutput`); `JsonValue`, `JsonColumnValue`, `JsonSchema`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `description.ts`        | `ScopedSelect`: the frozen, non-executable query description a store callback receives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `nodes.ts`              | Kysely operation nodes built from a description and a scope predicate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `guard.ts`              | The allowlist over the final operation tree, run immediately before compiling.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `authority.ts`          | What a capability admits beyond its containment: the relations it is held through and its action's condition; `refScope`, `viewScope`, `relationTerms`, `memberTerms`, `conditioned`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `conditions.ts`         | The structured row conditions of `when`, `confers`, `reveals` and `memberReveals`: the one parse, and a condition's value on an insert's own row; browser-safe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `condition-nodes.ts`    | The predicate of a condition and the one subquery shape a scope predicate holds (Kysely nodes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `database.ts`           | `Database` over a `DatabaseEngine` of its dialect (`fromEngine`, `fromDialect`; no public query method), `Session` (the only path to it), `InvocationTransaction` (`enclose`), `runFixedStatement`, `applicationSchema`, `openFirstConnection`; no Bun.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `postgres.ts`           | `@fabrika/db/postgres`: `openPostgres`, the Postgres engine over Bun.SQL (`prepare: false`, the schema as `search_path`), and `openPostgresChannel`, `LISTEN` and `NOTIFY` between the processes on one database (ADR-0105); the only runtime module that imports `bun`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `hyperdrive.ts`         | `@fabrika/db/hyperdrive`: `openHyperdrive`, the Postgres engine over postgres.js as a Worker reaches Hyperdrive (unprepared, the schema the runtime role's default `search_path`, checked until one check passes), `HYPERDRIVE_CLIENT_OPTIONS`, `HYPERDRIVE_CLIENT_MAX`, the array decoding; imports neither `bun` nor `postgres`. `hyperdrive-connections.ts` beside it knows which connection closed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `sqlite.ts`             | `@fabrika/db/sqlite`: `openSqlite(storage)`, the engine over a Durable Object's `ctx.storage`; its frozen `SqliteCompiler`, the constraint errors as SQLSTATEs; Worker-safe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sqlite-bun.ts`         | `bunSqliteStorage`: a `bun:sqlite` database shaped like a Durable Object's storage (foreign keys on, `sql.exec` refusing transaction statements and, as workerd, more than 100 result columns or parameters and a LIKE or GLOB pattern over 50 bytes, nested savepoints), for the tests and the SQLite kit; not a subpath. `execStatements` runs each statement of a text and answers the last one's rows, as `sql.exec` does; codegen applies migrations through it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sqlite-migrate.ts`     | `@fabrika/db/sqlite-migrate`: `migrateSqlite`, and `planSqliteMigrations` (every pending file of every bundle in one transaction ending in `PRAGMA foreign_key_check`), the bundles applied in the object's own database, ledger `fabrika_migrations`, ADR-0017's identity and checksum, and the contract's live triggers beside them (ADR-0106); Worker-safe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `migrations-sqlite.ts`  | `@fabrika/db/migrations-sqlite`: `SQLITE_FRAMEWORK_MIGRATIONS`, the framework's tables in SQLite (bundle `fabrika`), and `SQLITE_NOW_FORMAT`; plain data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `sql.ts`                | `ctx.sql`: `classifySql` (the template's static text over `@fabrika/platform-node/sql`, by dialect), the scope fragments, the value binding, the row parse, `sqlTag`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `store.ts`              | `scoped(tables)` → `ScopedDatabase`; the stores (`defineStore`, framework tests only); the generated locator; every check.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `registry.ts`           | Which objects `scoped` created and the framework side of each (bind once → the locator); module-private.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `framework.ts`          | `@fabrika/db/framework`, for `@fabrika/app` only: `bindScopedDatabase`, `bindScopedDatabaseProvisionally` (released when a boot fails), `isScopedDatabase`, `frameworkTablesOf`, `dataAccessOf`; browser-safe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `links.ts`              | A `Ref`'s predicate over a table's containment links, shared by the stores and the handles.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `framework-tables.ts`   | The webhook bindings (guarded trees) and the delivery claims (fixed statements: claim under a lease, complete in the handler's transaction, give back).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `job-leases.ts`         | `fabrika_job_leases` and `fabrika_job_kicks`: a job run's lease, its generations and deadlines, a kick's pending run, the last run; `release`, which gives back a lease under which no run started; `fencedTransaction`; `DialectTexts`, `SQLITE_NOW`, `sqliteNowPlus`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `job-wakes.ts`          | `fabrika_wakes`: a job's durable pending work, deduplicated. A run owns the wakes due when it took its lease (`owned`; a later write or merge, bar a cron re-schedule, stays unowned); only its fenced finish consumes or retries them, and a finish or a reap disowns. `next` (of every job, or of the jobs named); `untilNext` and `now` (DB clock); `reconcile`; `expiredHolders`; `keepSchedule`, which raises the highest schedule generation in `fabrika_job_schedule` with its deploy's cron keys and, for that generation only, reconciles the cron wakes and adds the missing ones without locking a pending one, all in one transaction under the row's lock; a finish's `nextCron.scheduled` writes the next fire only under a key the stored schedule declares, read `for share` before the finish touches a wake, so the finish and the seed take the schedule row, then the wakes, and never wait on each other in a cycle (ADR-0080). Every change of a wake runs `projectWakes` in its transaction. |
| `admissions.ts`         | `fabrika_form_admissions`, `fabrika_form_challenges`, `fabrika_form_bytes`: a procedure's per-minute buckets, accepted challenge tokens, hourly byte budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `list-cursor.ts`        | A list's cursor: its order values signed with `fabrika_list_cursor_key` for its list (`signCursor`), and verified and parsed at the boundary (`openCursor`, `list_cursor`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `notifications.ts`      | `fabrika_notifications` (ADR-0088 §6): a notification for one principal with what the recipient must hold to read it (an action on an object, or app-wide); read once by each subscription, oldest first, within seven days (`unread`, `markRead` into `fabrika_notification_reads`, `countUnread`): never by a position in the ids, since an older id may commit later; each write prunes a batch past the retention. Whether the caller may read a row is `@fabrika/app`'s check.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `push-subscriptions.ts` | `fabrika_push_subscriptions` (ADR-0088): a browser's Web Push subscription, bound to the principal that recorded it (never rebound: `taken`), replaced only from its own principal's row or tombstone within 30 days (`not_replaceable` otherwise), at most ten live per principal; a gone endpoint's row becomes a tombstone (`retire`); the inbox reads the caller's row and deletes another principal's (`inbox`); a replacement keeps what the old endpoint read. On Postgres each record takes the principal's transaction lock.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `member-changes.ts`     | `fabrika_member_states`, `fabrika_member_cursor` (ADR-0111): where each person's access to the application stands and which changes wait for the job that declares `memberChanges`. Every writer locks the cursor's row first, so the reading and a job that marks several changes never deadlock; `changed_at` only grows per person, so marking an older change never hides a newer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `request-receipts.ts`   | `fabrika_request_receipts`: a keyed mutation's answer by principal and key, read and written in the invocation's transaction; each write prunes a batch past the retention.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `sign-out-requests.ts`  | `fabrika_sign_outs` (ADR-0104 §6): a person's request to end the sessions of one of the application's people in the whole installation, with who asked and IAM's first decision; only a mutation writes one, in its invocation's transaction, and a job reads whom it names from here; each write prunes a batch asked over 30 days ago.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `live-tables.ts`        | What a change of a row is told as (ADR-0106): the streams of a table's policy, `LiveTableArtifact`, and the names of nodes and topics, which the triggers and the grants both take from here; browser-safe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `live-triggers.ts`      | `@fabrika/db/live-triggers`: the triggers that write topics into `fabrika_live_changes`, from the artifact alone, a function for each table on Postgres and three triggers on SQLite. A row whose readers a view names (`live.readers`) is only marked, `<stream>=<nodes>/<key>`. No topic is longer than `LIVE_TOPIC_BYTES`: an index on Postgres takes no more, and the write would fail. A row that gives access also names who lost it (`-#<person>`) or has more of it (`+#<person>`); `-*` ends everybody's; Worker-safe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `live-readers.ts`       | `toldOf`: takes the marks out of what a transaction wrote, and asks each view once, after the commit, who reads the marked rows; whoever delivers calls it and logs a view that fails. It answers who lost access and who gained some too (`lost`, `gained`), looking up a person whom another row names, and that everybody lost it (`null`) where it does not know the way to them. More than `LIVE_MANY` changed nodes under one are one topic (`manyOf`), counted for that node alone, which `live-reach.ts` grants to whoever reads all of them.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `live-changes.ts`       | What a transaction wrote down, on its way to the open pages: whose access the site itself took away (`take`), read before its commit (`written`), what nobody told (`left`), the oldest end that waits and why no change may be told, in one statement (`waiting`), an end that was told (`ended`, the only way one is deleted), the rest (`forget`), what is ten minutes old (`forgetOld`). One row is of no transaction: it names the triggers that stand (`liveStanding`, `!<LIVE_FORM>.<hash>`), or is `!` where a deploy took them away. Raise `LIVE_FORM` as `live-form.test.ts` says.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `live-reach.ts`         | `liveReach`: the topics a capability's reader may hear, and each gap that a change of what they read could slip through.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `live-reads.ts`         | `liveAnswer`: what a query's answer may be told of, from what it read (`ReadLog`) and what it says it read (`live.reads`); `LIVE_NODES`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `live-standing.ts`      | `standingOf`: where a caller's relations reach now and the nodes above their grants, read once for a request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `migrations.ts`         | `@fabrika/db/migrations`: the framework's own tables (`fabrika_*`), the bundle `fabrika`; plain data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `codegen.ts`            | `@fabrika/db/codegen`: `src/db/schema.generated.ts` (types, `DB`, each table's columns and foreign keys as `TypedColumnList<DB>`) from a Postgres catalog; `renderTables`, the renderer both dialects share.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `codegen-sqlite.ts`     | `@fabrika/db/codegen-sqlite`: `generateSqliteSchema`, the same file from the bundles applied to an in-memory `bun:sqlite` database, typed by each column's declared type.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `testing.ts`            | `@fabrika/db/testing`, test files only: the Postgres `testDatabase`, the isolation fixtures, `tableProbe`, the framework's `defineStore`; `openTestPostgres`, the `FABRIKA_TEST_POSTGRES_DRIVER` and `FABRIKA_TEST_POSTGRES_POOLER` switches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `testing-sqlite.ts`     | `@fabrika/db/testing-sqlite`, test files only: the SQLite `testDatabase` (in memory, migrated by `migrateSqlite`, opened with `openSqlite`; never `null`), `tableProbe`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `testing-shared.ts`     | The kits' dialect-neutral half: the seeding plan over a `SeedingBackend`, `SeedLimitError`, the `TestDatabase` and world types, `probeTable`; not a subpath.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `production.ts`         | `@fabrika/db/production`: the mark of a process that serves an application, which the test kits refuse.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

On Postgres, migrations are applied by `@fabrika/platform-node`'s application runner through `fabrika db migrate`
(ADR-0017), and `fabrika db codegen` calls `codegen.ts`. On SQLite the application's Durable Object applies them itself
when it boots (`planSqliteMigrations`, all at once: `SQLITE_FRAMEWORK_MIGRATIONS` as `fabrika`, then its `db/migrations` as `app`), and
`fabrika db codegen` calls `codegen-sqlite.ts`.

An application calls `scoped(tables)` once, in `src/app.ts`, and passes it to `serve(contract, { database })`; its
handlers reach data through `ctx.db` (`orm.ts`). The result carries the policies and nothing else: the stores
(`defineStore(layer, table, build)` / `defineChildStore`) are the framework's own test entry, exported from
`@fabrika/db/testing` only. `@fabrika/app/bun` opens
`openPostgres` (`@fabrika/db/postgres`) as the runtime role `run_<FABRIKA_APP_ID>`, whose URL `@fabrika/platform-node`
derives from the provisioning credential `FABRIKA_APP_DATABASE_URL`, on `app_<FABRIKA_APP_ID>`; on Cloudflare the
application's object opens `openSqlite` (`@fabrika/db/sqlite`) over its `ctx.storage`. `boot` binds the layer to it and to
the runtime's `CapabilityAuthority` (one per `boot`), which binds each capability to its request, through
`@fabrika/db/framework`. The bind answers the locator `on` and `in` use: one guarded select by key of the owning
table's containment columns. `frameworkTablesOf` gives the framework the writes no store makes: `c.webhook` keeps its
bindings and delivery ids in `fabrika_webhook_bindings` and `fabrika_webhook_deliveries`. The job runner of
`@fabrika/app` takes a job's lease in `fabrika_job_leases` (`frameworkTablesOf(…).jobs`), and a procedure's admission
takes from its per-minute buckets, records accepted challenge tokens and reserves its `bytesPerHour`, keyed by the
endpoint id (`frameworkTablesOf(…).admissions`). Those tables keep the names and the `form` column they were created
with (`fabrika_form_admissions`, `fabrika_form_challenges`, `fabrika_form_bytes`): a framework migration is never
edited. A keyed mutation's receipt (ADR-0078) is read and written in `fabrika_request_receipts`
(`frameworkTablesOf(…).receipts`), always in the invocation's own session. `fabrika db migrate`
applies those tables (`@fabrika/db/migrations`) as the bundle `fabrika` before the application's `app` bundle; on
SQLite the object applies `@fabrika/db/migrations-sqlite` the same way.
`dataAccessOf` gives the framework the mini-ORM (`orm.ts`): an `InvocationTransaction` per invocation and the handles of
each staged-kit site's `ctx.db`, which read `reference` tables too, and `rowsNaming`, the framework's own unscoped read of at most two rows of one
table by one column, which `@fabrika/app` reads the caller's row through (`ctx.caller`) and no application handle reaches. An application table (`scope: { app: '<why>' }`,
`ApplicationPolicy`) belongs to no dimension: its key is generated on insert, it has no chain, and only an `app`
capability (`AppGrant`, the action held as a global grant) reaches it, through `ctx.db.app` (`applicationTables` in
`orm.ts`; `appGrant`, `checkAppReach`, `appListPredicate`, `appRowPredicate`, `updatingApp` and `insertIntoApplication`
in `store.ts`, which address a row and write in an application table only),
which also lists every dimension and child table, read-only with the predicate `true`: its rows, counts and aggregates
where the capability's action is its read action or one of `actions.appRead`, with the columns of that action
(`visibleFor`, as a `Ref` reads its own row), and only its `count`, no row and no aggregate, for one of
`actions.appCount` (`appRecordPredicate`, `checkRecordReach`, `appRecordRows`): a group or a minimum is a row's value.
A scoped site's `ctx.db.app` (a `Ref` or a `Within`) lists every application table read-only, and reads one (every
row, its read action's columns) only where the capability's action is its read action (`scopedApplicationRead`).
An application table may be read with `'any'` (`READ_ANY`, `ActionModel.readAny`, `read` empty): every `app` grant reads
it, whatever its action, but a public procedure's (`AppGrant.public`, minted by `publicApp`), which `readsAny` refuses;
a scoped site's `scopedApplicationRead` refuses it too. The read is unconditioned (`appReadPredicate`, `appGetScope`):
a `when` there narrows only its action's writes. A column with its own read action keeps it (`visibleFor`). The policy
parse refuses `'any'` on any other operation and kind of table, and a vocabulary that declares an action named `any`;
the types read it as `IndexedTable.readsAny`, with `actions.read` `never`.

`@fabrika/db/testing` is the database half of the test kits:
`testDatabase` migrates a fresh `app_test_<database OID>_<hex>` schema with its own role family through `@fabrika/platform-node`'s
application runner (`migrate`, as the migration role: the framework's tables, then the application's, as
`fabrika db migrate` applies them), connects and seeds as its runtime role, so every test of
application code runs least-privileged, or answers `null` after the standard skip message; `seedWorlds` seeds one row of a table in each of two containment
chains that share no value, every container row a table owns first, with the author's seed values in the table's own
row (never a column that places it, nor a text column that holds a marker the leak cases look for), the author's pins in text columns of that row instead of their markers (the value in the own row, `<value>-other` in the other row, each among its row's markers), the known values of a dimension (`ScopeValues`, an enum the input names it by) instead of fresh ones, using a row a table holds under that key as it is stored (no seed or pin goes into one) and removing the container rows it inserted for one with the worlds, and answers each row's `chain` of dimension values (a share link's chain); `seedRow` seeds one row of an application
table, with the author's values in any column it does not stamp or fill with a file (a nullable file column also takes `null`), and `seedApplicationRows` several,
in foreign-key order and linked (every table's values checked before the first insert, and a table that fails removes the rows seeded before it), with a `remove` that deletes them, the rows their required foreign keys and file columns made it insert, and every row that refers to any of them, however deep, each locked once found and all deleted in one statement (a foreign key is checked at its end, so rows that refer to each other go together); `seedUnder` seeds a row in a seeded row's object (a child row a fixture names); `tableProbe` reaches one table of a layer by
name. `@fabrika/app/testing/isolation` builds its kits on them (fabrika's own enforcement tests; pending removal). Every text
column the seeding fills holds a distinct marker, so a leaked value is recognised anywhere in an answer, except a
foreign key outside the chain (`null`, the key of an existing reference or application row, or of a fresh row the
seeding inserts, a dimension or child table's always fresh and in a chain of its own) and a column a CHECK names (an
`IN` list's first value, or `null`). The database judges each seeded row: when it refuses one for a CHECK or a unique
index, the seeding tries the next combination of the values of the columns that constraint names (null, the values its
CHECKs list or compare with, other samples of the type, a fresh referenced row), up to `MAX_ROW_ATTEMPTS` rows, and it
follows required foreign keys `MAX_REFERENCE_DEPTH` rows deep. What it still cannot satisfy is a `SeedLimitError`
naming the constraint the preferred row failed; the schema keeps its constraints.
`@fabrika/db/testing-sqlite` is the same half for an application on Cloudflare: its `testDatabase({ migrations, label })`
migrates a fresh in-memory `bun:sqlite` database (`bunSqliteStorage`) with the object's runner and opens it with the
object's engine, so it needs no backend and never answers `null` (its type stays assignable to the Postgres kit's, so a
test compiles against both). A process migrates each set of migrations once (keyed by every file's name and
text) and starts every later test database as a copy of that image (`bun:sqlite`'s `serialize`/`deserialize`);
`testDatabaseTemplate({ migrations, label, seed })` keeps a migrated and seeded image, and `testDatabase({ template })`
starts as its copy, refusing a template of other migrations. There are no roles on SQLite: the seeding writes through the same storage. The
seeding plan, the worlds and the probe are `testing-shared.ts`, each kit giving it a `SeedingBackend` (its columns,
CHECKs, inserts and the removal of seeded application rows). On SQLite that removal finds rows by their rowid (a
`WITHOUT ROWID` table it reaches is a `SeedLimitError`) and defers the foreign keys to its commit; the object's one
writer needs no lock. An insert with `rolledBack` (the probe row of `sampleInsert`) runs in a transaction of its own
that is always rolled back, judged as a row inserted outside a transaction: Postgres runs it under
`SET CONSTRAINTS ALL IMMEDIATE`, and SQLite runs `PRAGMA foreign_key_check` before the rollback, because SQLite has no
immediate mode for a deferred foreign key.

## Two dialects (ADR-0065)

A `Database` runs on a `DatabaseEngine`: its dialect (`SqlDialect`, `'postgres' | 'sqlite'`), a Kysely instance, the
frozen compiler that compiles every guarded tree, and a `TransactionRunner` that commits when its body resolves and rolls
back when it rejects. `Database.fromDialect` is Postgres over any Kysely dialect (`openPostgres` passes Bun.SQL's; tests
pass a recording one); `Database.fromEngine` takes another engine (`openSqlite`). `Session.dialect` and
`Database.dialect` name it.

- **The guard and the scoped query surface are shared; only the compiler, the transaction and the fixed texts differ.**
  Each fixed statement has a text per dialect (`DialectTexts` in `job-leases.ts`, `framework-tables.ts` and
  `stored-files.ts`; a pair or a switch on `session.dialect` in `admissions.ts` and `file-columns.ts`), and the session's
  dialect picks the one `runFixedStatement` runs. A new framework statement gets both texts and a test on both.
- **The SQLite compiler** (`SqliteCompiler` in `sqlite.ts`, frozen at load like the Postgres one) binds a `Date` as its
  ISO text, a boolean as 0 or 1, a `bigint` as a safe integer (else `invalid_value`); it writes an `in` / `not in` list
  of bound texts (a Within's values, a claim's ids), or of bound numbers (fractions and safe integers, booleans and safe
  `bigint`s as it binds them), as `in (select +value from json_each(?))`, one JSON parameter, because workerd binds at
  most 100 parameters a statement and a Within carries up to `MAX_WITHIN_VALUES`; `+value` has no affinity, so a TEXT
  column's `'5'` matches the number 5, as on Postgres (workerd binds a JS number as REAL, so a parameter matched `'5.0'`
  instead). A list that mixes texts and numbers, holds a whole number past 2^53 (its JSON text reads back as another
  integer) or a text with a lone surrogate keeps one parameter a value. It gives every `like` `escape '\'`,
  writes `ilike` as `like` (case-insensitive for ASCII only), and drops every lock modifier (`FOR UPDATE`, `FOR SHARE`,
  `SKIP LOCKED`, `NOWAIT`): while a transaction is open the object serves no other event, so no row lock is needed, and
  the SQLite texts carry none either. An order term states Postgres's null order (`nodes.ts`), so a keyset page reads the
  same rows on both; in a list and `all()` a NOT NULL column's term (the column list's `notNull`) states none, so
  SQLite can read the order from an index. A page after a cursor ANDs the first order column's bound before its
  disjunction (`keysetAfter` in `orm.ts`), so either database reads the index's range from the cursor and stops after
  the page; a nullable first column ordered ascending bounds by `>= v or is null`, which SQLite still reads in full.
- **SQLite's stored forms** (the header of `migrations-sqlite.ts`): a timestamp is UTC ISO TEXT
  `YYYY-MM-DDTHH:MM:SS.sssZ`, what `strftime(SQLITE_NOW_FORMAT, 'now')` (`SQLITE_NOW`, the database's clock) and
  `Date#toISOString()` both write, so text order is time order; a boolean is INTEGER 0 or 1; a UUID is TEXT; a BIGINT
  INTEGER. The webhook tables keep their epoch-millisecond INTEGER times, as on Postgres. Every framework table is
  `STRICT`. A write binds a timestamp through `storedTimestamp` (an instant outside 0000–9999 UTC is refused); a read
  answers a timestamp column as a `Date` and a column of the column list's `booleans` as a boolean (`answerRows`), so a
  handler sees the values Postgres's driver answers.
- **Codegen on SQLite types a column by its declared type** (`codegen-sqlite.ts`, `DECLARED_TYPES`): TEXT, VARCHAR,
  CHAR, UUID are strings; INTEGER, INT, BIGINT, SMALLINT, REAL, DOUBLE, FLOAT numbers; BOOLEAN a boolean in `booleans`;
  TIMESTAMP, TIMESTAMPTZ, DATETIME a `Date` in `timestamps`; DATE a `YYYY-MM-DD` string in `dates`; BLOB a `Uint8Array`;
  JSONB a JSON column in `json`, as Postgres's `jsonb` (JSON is refused, naming JSONB). Any other declared type, and a
  virtual table, is refused; a generated column (`hidden` 2 or 3) of another declared type is left out, as on Postgres
  (and refused in a unique index), but one with no declared type is refused. It reads every table and view but
  `sqlite_*` and `fabrika_*`. A view column has the declared type of the table column it selects, or `INT`, `REAL` or
  `TEXT` through a `CAST`; one with no type it reads is left out. An `INTEGER PRIMARY KEY` is NOT NULL and generated
  only as the rowid, which it is unless SQLite indexes the key apart (index origin `pk`). Any other primary key column
  of a table neither STRICT nor WITHOUT ROWID holds NULL unless declared NOT NULL (`INTEGER PRIMARY KEY DESC`,
  `TEXT PRIMARY KEY`), and codegen refuses it: two NULL keys are rows no list cursor or address tells apart.
- **A writing transaction is the object's** (`openSqlite`'s runner is `storage.transaction(() => body(kysely))`): `sql.exec`
  refuses `BEGIN`, `COMMIT` and `SAVEPOINT`, and the Kysely driver refuses Kysely's own transactions. The idle timeout
  has no SQLite form.
- **A read-only transaction on SQLite opens no storage transaction** (`openSqlite` hands its body the `reads` Kysely):
  each statement runs in a `storage.transactionSync` of its own, which holds nothing across an await, so two reads may
  see different committed states, as under Postgres's READ COMMITTED. A statement whose cursor reports `rowsWritten`
  (read after `toArray()`, since workerd counts as the cursor is read) throws `DatabaseError('25006')`, Postgres's
  read-only refusal, which rolls that statement back: the backstop below `Session.run`'s refusal of every write.
- **A writing invocation's transaction encloses its work on SQLite** (`InvocationTransaction.enclose`). A Durable
  Object's transaction holds back every other event, the answers to the object's own I/O included, until its callback
  ends, so the handler runs inside the callback, from its first statement to its commit; `commit()` and `rollback()` only
  decide, the COMMIT runs once the work returned, and a failed COMMIT rejects with a `DatabaseError`. A read-only
  invocation, and every invocation on Postgres, is not enclosed: `enclose` only runs the work. Call it before the first
  statement.
- **A SQLite failure is a `DatabaseError` with a SQLSTATE or none** (`sqliteError`): a constraint message maps to
  `23505` (unique, primary key), `23503` (foreign key), `23514` (check) or `23502` (not null). Callers compare SQLSTATEs
  as on Postgres. It also carries SQLite's result code (`sqliteCode`) and message (`sqliteMessage`); the message only when
  `VALUELESS_MESSAGES` lists it, since any other can quote a bound value (`bad JSON path: '…'`), and never for a trigger's own text (`TRIGGER_CODES`). Add a message there only
  when it names at most a table, a column or a type.
- **The one `as` of the package** is in `sqlite.ts`'s connection: the cursor's untyped rows become Kysely's
  `QueryResult<R>` rows, which is what Bun.SQL's `any` rows do on Postgres. Add no other.
- **`ctx.sql` runs on SQLite under its own text rules** (ADR-0065 decision 7). `sqlTag` lexes the template by the
  session's dialect (`lexSqlite` of `@fabrika/platform-node/sql`) and binds `?N`; a written `?`, `:x`, `@x`, `$x` or
  `#x` is refused, and so is any `fabrika_*` or `sqlite_*` name in any spelling (a string too, which SQLite may read as a
  name): with no role under it, the name rule is the boundary. A list binds as JSON read by `json_each`. A `'read'`
  site's statement runs through the engine's `reads` executor, a `transactionSync` of its own even inside a writing
  invocation, so one that wrote throws `DatabaseError('25006')` and rolls back with it.
- **A Worker loads no Bun module.** The root, `@fabrika/db/framework`, `/sqlite`, `/sqlite-migrate`, `/hyperdrive` and
  `/migrations-sqlite` import neither `bun` nor `bun:sqlite`; Bun.SQL lives in `/postgres`, `bun:sqlite` in the tooling
  (`codegen-sqlite.ts`, `sqlite-bun.ts`, `testing-sqlite.ts`).

## Postgres through Hyperdrive (`hyperdrive.ts`)

On Cloudflare a Postgres application runs `openHyperdrive({ schema, client })` over the postgres.js client of the event
that runs. It is dialect `postgres` like `openPostgres`, and must answer alike: `bun run test` (and so CI)
runs this package's suites and the app suites that drive jobs and the ORM through Postgres a second time with
`FABRIKA_TEST_POSTGRES_DRIVER=postgres-js` (`test:postgres-js` in the root `package.json`); a new suite that exercises a
Postgres path of the engine belongs in that list. `hyperdrive.test.ts` compares the two drivers' rows and parameters type
by type.

- **The schema is the runtime role's default `search_path`, never a session setting.** Hyperdrive documents no startup
  parameters and pools per transaction, and many statements run in autocommit, so neither a startup `search_path` nor a
  `SET LOCAL` covers them; the layer names its tables unqualified. Provisioning sets the role's default. Each connection
  checks `current_schema()` on the event that reserved it until one check of the engine passed, and the engine refuses
  every statement after a mismatch (a `DatabaseError`, SQLSTATE `3F000`, with a message saying to redeploy). Only a
  settled outcome is shared: an event never awaits another event's check, which would hang with that event if it were
  cancelled. Never add a `SET search_path` to the engine. A changed role default reaches a pooled connection only when the
  pooler logs in anew.
- **Every reserved connection runs unprepared** (`prepare: false` over whatever Kysely asks): the pooler hands each
  transaction another origin connection, which would not hold a statement prepared on the last one.
- **The client is opened with `HYPERDRIVE_CLIENT_OPTIONS` and at most `HYPERDRIVE_CLIENT_MAX` (3) connections.** A Worker
  invocation holds at most six open connections, shared with its `fetch`es and bindings, so an event's clients leave
  half to them (the job object's alarm splits its three: `@fabrika/app`'s `JOB_*_CONNECTIONS`). `fetch_types` stays on: postgres.js (pinned at 3.4.11) never resolves `reserve()` on a pool without an open
  connection when it is off (porsager/postgres#1219), and Kysely reserves every connection. Every built-in array type is
  kept as text and decoded by the engine as Bun.SQL decodes it (`ARRAY_ELEMENTS`; any other built-in array, `uuid[]` or a
  range, as an array of its elements' text, as there), because postgres.js's own array decoding reads a `NULL` element
  as `'NULL'`, a `bool[]` as all `false` and throws on a `json[]` holding a null. A user-defined array (an enum's, a
  domain's; postgres.js adds its parser from the types it fetches) is kept as its text, `{a,NULL,"b c"}`, which is what
  Bun.SQL answers for one: `keepArraysText` swaps those parsers on every reservation, so `HyperdriveClient` carries the
  client's `options.parsers`. Booleans, bytea, JSON, dates and
  timestamps send their parameters as text, as Bun.SQL does, so the server parses them. A JS number is declared with the
  type Bun.SQL 1.5 gives it (`numberType`): `int4` for an int32, `int8` for any other safe integer, `float8` for anything
  else, -0 and NaN included. The probes pin each boundary; a Bun upgrade that moves one fails them.
- **postgres.js errors carry the SQLSTATE in `code`** of a `PostgresError`, Bun.SQL's in `errno`; `databaseError`
  reads both and nothing else of the error.
- **A client that lost a connection in use is lost** (`hyperdrive-connections.ts`). postgres.js throws outside every
  promise when a statement, `ROLLBACK` included, follows a close, so the engine hears of each close through the client's
  `debug` and `onclose` options, rejects what ran on the connection, what waited (a connection that comes to it
  after the close is given back) and every later reservation of that client with a `DatabaseError` (`08006`), and never sends on, or releases, a closed connection. A transaction on another
  connection of the client runs on, and the close of an idle connection loses nothing. postgres.js drops the server's
  own code for an ended session (`57P01`, `25P03`), which Bun.SQL reports. The next event opens its own client.
- **Behind a pooler in transaction mode** (`bun run test:pooler`: PgBouncer in front of the test Postgres, the engine's
  and the lease suites over postgres.js through it; `FABRIKA_TEST_POSTGRES_POOLER=host:port` names a pooler of your own)
  the lease fence and its cancel hold as they are: `pg_backend_pid()` and `transaction_timestamp()` are read inside the
  fenced transaction, which keeps its server connection to its end, and `cancelInFlight` runs `pg_cancel_backend` as a
  statement on another connection of the same role, matched by pid and `xact_start`, so a server connection that went
  on to serve another transaction is left alone. The protocol's cancel request is never used. `set_config(..., true)`
  and `pg_advisory_xact_lock` end with their transaction.

## Invariants

- **Tests catch mistakes; the data layer is the enforcement.** They catch what an author gets wrong: a handler that
  serves another scope's rows, a cache keyed by nothing, a policy that does not hold. A deliberately hostile author runs
  in the same process and can always subvert them. Never weaken a store check because a test covers the case.
- **`@fabrika/db/tables` imports no Bun API, no driver and no Kysely runtime.** `@fabrika/app/contract` (the SPA)
  and the static contract reader (a Worker) import it; `tables.test.ts` bundles it for a browser.
- **`defineTables` and `readTables` are one parse** (`parseTables`), over values nobody type-checked: plain objects
  and arrays only, read through own data properties, unknown fields refused. Both take the vocabulary
  (`defineTables(vocabulary, columns)`, `readTables(columns, policies, vocabulary)`); the form that names the action
  union by hand, `defineTables<DB, Action>(columns)`, is gone, and a one-argument call throws. Its types answer
  `NormalizedPolicies`, which the kit's `DbIndex` reads.
- **Containment is the vocabulary's, never the policy's.** A dimension table's container is the dimension the
  vocabulary puts its own in; its column is `<container>_id`, or the one `in: { column }` names off that convention.
  A key defaults to `id`; a child's column defaults to `<parent dimension>_id`, and its chain is its parent's. Above a
  dimension no table owns, the chain keeps the vocabulary's ancestry on the `<dimension>_id` convention, so those
  columns are carried and stamped too. A stated value must agree: `in.dimension` other than the vocabulary's, `in` on a
  top-level dimension, or an `inherit` other than the parent's chain is refused, and so is a default the table has no
  column for, with a message that names the field to state. The vocabulary's own containment may not be a cycle.
- **A containment column is a foreign key to its container's key.** When a table owns the container (or the child's
  parent), the container column (or the child's column) must be a column of a foreign key, single or composite, that
  references that table's key; the column list carries the foreign keys. A column that only has the convention's name
  is refused, naming the column whose foreign key does reference the key. A container no table owns (a scope only IAM
  knows) has no key to reference, so the convention stands there.
- **An inherited chain is one foreign key with the containment column** (`requireCoveringKey`): a contained table's or
  a child's columns of its owner's chain go in the same composite foreign key as its container or parent column,
  `(project_id, org_id) references projects (id, org_id)`, or the parse refuses it and names that key. A `Within` of an
  ancestor reads a row by its inherited column alone, so a column the database does not tie to the owner would put the
  row in a scope its owner is not in.
- **A foreign key that holds a row's tenant needs its ancestor columns NOT NULL** (`requireNotNullAncestors`). A
  condition's path into another scoped table and a `readThrough` follow one foreign key of exactly the column and every
  ancestor the two tables share, and a path through a row's own container or parent column rests on its covering key
  (`containmentPairs`; a view's parent column is scoped by its parent subquery instead); under MATCH SIMPLE a null
  ancestor skips the whole key, so a row written raw with one would reach another tenant's row. The column list's `notNull` (codegen's, from the catalog; an older list without it
  names none) must hold each ancestor column, or the parse refuses and names it.
- **Every action is the vocabulary's.** Table actions and a column's own read and write actions are refused unless the
  vocabulary declares them, in the one parse: the reader refuses them from source too.
- **The inbox scope is gone.** A policy that still states `scope: { inbox: … }` is refused with a message that says to
  declare an application table (`scope: { app: '<why>' }`) that a public procedure inserts into.
- **The authoring types pick each table's form by the scope it states** (`VocabularyPolicyMap<DB, V, P>`): a misspelt
  dimension is reported against the vocabulary's names, a child's parent against the tables that state a dimension
  scope, and a missing `key`, `in` or child `column` names `NamesItsKey` / `NamesItsContainerColumn` /
  `NamesItsParentColumn` in two lines; `derived-tables.test.ts` compiles `derived-mistakes/`. A map annotated with
  `VocabularyPolicyMap<DB, V>` states nothing narrower, so it is checked against every form.
- **A view is a read-only table** ([ADR-0072](../../docs/decisions/0072-a-view-is-a-read-only-table.md)). Codegen reads
  Postgres `relkind` `v` (not a materialized view, whose snapshot keeps a moved row's old parent) and SQLite views:
  every column nullable, a column of a type the layer does not read left out (`of: 'view'`), a view left with no
  column left out whole, the entry marked `view: true`, and the names
  exported as `Views` (one per line, so the module stays dprint-stable) for `TypedColumnList<DB, Views>`. A view may
  have no policy (`parseTables` skips it; a table still needs one). With one it takes a child scope or `reference`,
  `actions.read`, `appRead`, `appCount` and column read actions only, needs its parent column and no foreign key, and
  may share its key with its parent column. Its chain is the parent link alone; `inherit` defaults to the parent's chain
  columns it carries, which only a join from the parent compares. Every capability reads a child view through its
  parent row (`TableContext.through`, `viewScope`): `V.<column> in (select P.<key> from P where <P's predicate>)`, P's
  predicate built over P's context without P's `when` (none for a `Within` of `all`, so a row whose parent column
  names no parent row is still read by no capability), so a column the view's SQL fills never places a row; the guard
  admits that subquery only with `GuardContext.through`, and `ctx.sql.scope` renders it on a `'read'` site only. A
  child view's `when` narrows after the subquery; its paths start at the parent column as a foreign key no column list
  declares (`conditionRoot`). A view confers no relation and takes no `reveals`, `readThrough` or `memberReveals`. Every write is refused
  three times: the types (`Unavailable` handles, `ReadOnlyUnscoped`), the handle (`unscopedRows`), and the store's
  guard for any non-select root (`read_only`). The test kits never seed one.
- **The generated column list carries the row types.** `TypedColumnList<DB>` brands `ColumnList<DB>` with a type-only
  unique symbol, so `defineTables(vocabulary, columns)` needs no type argument; a list without the brand makes the
  policies' builder an `Unavailable` that names `fabrika db codegen`.
- **A capability reads a column that declares its own read actions only when its action is one of them**
  (`RowFor` in `orm-types.ts`; a column's `read` is one action or a list, as a table operation's). A capability type
  of several actions (an `anyOf` endpoint's, or a widened one) reads it only when every one of them is on the list and
  none has a `when` (`IndexedTable.conditioned`): then every subset a caller may hold reads it at run time
  (`readsAsAction`). Options take the condition and order unions (`ListQuery`, `AllQuery`, `CountQuery`), not the row,
  so a handle that reads more columns is assignable to one that reads fewer, and never the reverse. The row type omits
  the hidden column (`Omit<DealsTable, "margin">`, which a diagnostic names), so a read of it is TypeScript's plain
  "does not exist" error; reference and unscoped rows read through the table's read action. An `unscoped` declaration's
  mode that may be `'write'` (a union or an optional one too) of a reference table is an `Unavailable` at its
  key (`ReadOnlyUnscoped`): no site writes it, and
  `insertUnscoped` still refuses it at run time. It has no key, so its unscoped `get` is an `Unavailable` that says
  to read it with `list`; `unscopedRows` still refuses it at run time (`row_address`). `RowOf<typeof tables, T, A>`
  (`@fabrika/db/tables`) is that row for an application's mapper; `A` defaults to the table's read action. A job's handles outside
  its transaction read only: every write is an `Unavailable` that names `ctx.transaction((tx) => …)` and `tx.db`. The static reader reads
  `src/db/tables.ts` through `readTables`, so a policy the runtime refuses is refused from source too.
- **Only the framework binds a layer, once, and only one `scoped` created.** The object `scoped` returns has no
  `connect` and no locator; `registry.ts` keeps its framework side in a module-private `WeakMap`, so a structural copy
  or a wrapper is no layer and gets no connection. `bindScopedDatabase` (or `bindScopedDatabaseProvisionally`, which a failed boot releases) is the only path to the connection and answers
  the locator, which reads existence without a capability and so stays with the framework's access check. A second
  bind throws while one is live. Until then every store throws. The checker refuses an application import of `@fabrika/db/framework`.
  Never add another way to set the runtime of a `scoped` result, nor an application-facing locator.
- **The table probe is a store without the types, never without a check.** `tableProbe` reaches the registry's
  `probe`, which calls the same internals as `DimensionTable` and `ChildTable` (`insertIntoDimension`,
  `objectPredicate`, …), so kind, dimension, action and the authority run on every call. It exists for the generated
  tests, which address a table by name; add no operation to it that a store does not have.
- **`@fabrika/db/testing` is for test files only.** It refuses to load or run once `markProductionProcess` ran (the
  generated entrypoint calls it before it imports the application), and when `FABRIKA_RELEASE` is set. The mark is a
  non-writable, non-configurable property of `globalThis` under `Symbol.for('fabrika.production')`: every installed
  copy of this package reads it, it holds after the framework scrubbed `FABRIKA_*`, and nothing unmarks it.
  `@fabrika/check`'s `test-only-import` refuses the module outside a test file: it seeds rows past the data layer,
  through a raw connection of its own, as the runtime role. `@fabrika/db/testing-sqlite` refuses and is refused the
  same way. Its seeding fills a required column it does not place with a sample of the
  column's type, and refuses a type codegen refuses. A number is `1`, except in a column a unique index covers (only an
  index of plain key columns with no predicate; never an `INCLUDE` column): there it is the smallest whole number above
  the largest of the row's group, and at least 1. The group is the rows that hold the index's other columns as the row
  does (a null only under `NULLS NOT DISTINCT`), filled last so they are known (`sampleInsert` takes them from the
  `beside` row's containers); a column not known widens it. A type that holds no such number and a largest that is
  `NaN` or infinite are a `SeedLimitError` naming the index. A seeded row's own unique violation (23505, or SQLite's
  `UNIQUE constraint failed`) and a CHECK violation (23514) are a `ConstraintLimitError` with the constraint, which the
  seeding answers with another row (see above) and reports once none passes. `sampleInsert` inserts a probe row placed
  as the insert will place it, judged by the database, rolls it back (never a `DELETE`, which an application's trigger
  may refuse: a row kept while its parent exists), removes the fresh containers it placed it in, and answers its values (every required insert
  column, and each one a CHECK names); it reads the number when it samples, so the caller inserts the values before
  the next sample. A seeded row's `updates` are the values it holds, as written or as the database stored them (a
  default), so the update case writes a row its CHECKs accepted; only a stored value it cannot write back (JSON, bytes)
  is sampled, once both worlds are written. Each kit reads its
  unique indexes and the group's next number (`uniqueIndexes`, `nextNumber`); `testing-shared.ts` decides where they
  apply.
- **A throwaway schema is held by its advisory lock for its whole life.** The lock (SHA-256 of
  `fabrika-test-schema:<name>`) is taken on a reserved connection before the schema and its roles exist. Each
  `testDatabase` first drops every `app_test_*` schema and `app_test_*`/`run_test_*` role family of its database whose
  lock it can take, and never one whose lock is held. An advisory lock is one database's and roles are the server's, so
  the family's name carries the database's OID: a role of another database is left alone from the moment it exists, and
  the roles of a database that is gone are any run's to drop, two of them at once included (`testing-reclaim.test.ts`). A family
  named without an OID (an earlier release's) is dropped only where its schema is. A failed migration drops the schema and the roles, and `close` runs every
  cleanup step even when one throws. `FABRIKA_TEST_POSTGRES_URL` is a provisioning credential: it must be able to
  create roles (a superuser, or `CREATEROLE` with `CREATE` on the database). A family the kit cannot administer (another provisioner's) is left to its creator.
- **A test database holds at most `TEST_DATABASE_CONNECTIONS` (4) and never fails a case for want of one** (ADR-0043).
  One provisioning connection holds the lock and reads the CHECK constraints, the seeder has one, the runtime role two
  (`runtimeConnections` lets a server that runs jobs beside requests, `fabrika app dev`, have more);
  migrating, reading the catalog and the drop borrow one more each, one at a time. `openTestDatabase` opens the first
  connection of every pool before the first case (`openFirstConnection`): Bun's pool then makes a statement wait for
  an open connection when the database refuses another. A refusal while it opens (SQLSTATE 53300) closes everything it
  opened and retries on a fresh schema (`withConnectionCapacity` of `@fabrika/platform-node`, up to
  `connectionWaitMs`, 60 s); then the file fails with `CONNECTION_CAPACITY_MESSAGE`, and every later file of the process fails at once. `close` ends the runtime role's and the seeder's
  connections before the drop, which waits the same way.
- **The seeder connects with the application's schema as its `search_path`**, as the data layer and the migration
  runner do. Its inserts and removals fire the application's triggers, which may name the schema's tables without it:
  a migration can pin no `search_path` on a function (the runner refuses `SET`, ADR-0017), so the session's decides.
- **`@fabrika/db/framework` imports no Bun API and no driver**: the Worker adapter imports `boot`, which imports it.
  It takes only types from the modules that need the driver (`framework-tables.ts`, `job-leases.ts`, `admissions.ts`,
  `stored-files.ts`); `store.ts` builds their implementations. `framework-tables.ts` reads a unique violation off
  `DatabaseError.sqlState`.
- **A delivery key is recorded by its primary key.** The `delivery_id` column holds the key `@fabrika/app` derives
  from the binding, the body and the event id its scheme signs, never an unsigned header. Two concurrent copies of one delivery insert the
  same `(binding_id, delivery_id)`; exactly one succeeds and the other answers "already recorded". Never replace this
  with a read before the insert. `recordDelivery` first drops the binding's keys older than its retention bound.
- **Every mutation of a job attempt is fenced by its lease** (`fencedWork` in `store.ts` → `fencedTransaction`). The
  authority's `fence()` names the attempt, or `null` in a request. In the mutation's transaction, before the write:
  a `for share` select requires the attempt's generation, holder and an unpassed `attempt_deadline`, and
  `statement_timeout` and `idle_in_transaction_session_timeout` are set to the time left. Just before `COMMIT` the same
  check runs again (on SQLite only these two checks run, with no lock, no timeout and no backend to cancel: no other
  event reaches the object while the transaction is open). A failed check, a statement the deadline cancelled, or `cancelInFlight` (the runner calls it when
  the attempt ends) rolls back with `LeaseLostError`. `cancelInFlight` aborts the transaction itself (`Session.transaction`'s
  signal), so it rolls back and gives its connection back even while its work waits on something else, and cancels a
  statement still running, matched by pid and `xact_start` so a reused pid is left alone. The lock makes a takeover or a renewal wait for the write, so no write of an old
  generation commits after a newer one was granted. A store's write runs in `fencedWork`; a handle's in its site's
  session: an invocation's transaction (a request or a webhook delivery, which hold no lease) or a job's
  `ctx.transaction`, which is `fencedWork`. A job's handles outside it refuse every write. Never add a write path
  outside these.
- **Every lease time is the database's clock.** `acquire`, `renew`, `finish`, `reapCrashed` and `claimOverdue` take
  durations and compute and compare with `now()` (`clock_timestamp()` inside a mutation's transaction, where `now()`
  is its start; `SQLITE_NOW` and `sqliteNowPlus` on SQLite). Never bind a process timestamp: two containers' clocks disagree.
- **A lease changes hands in one conditional statement.** `acquire` takes only a free lease; an expired lease whose
  holder never finished is freed first by `reapCrashed`, whose one winner reports the crash. `renew` and `finish`
  match the caller's generation and holder. `claimOverdue` sets `last_missed_reported_at` at most once per period, so
  one of many concurrent checkers reports. `tryAcquire` is `acquire` for a kick, on a connection requests share: it
  takes the row `for update skip locked` (on SQLite a plain conditional update), so it answers `null` at once instead of waiting on an attempt's fence. A
  kick's pending flag is `fabrika_job_kicks`, apart from the lease row for the same reason: `markPending` sets it,
  and `takePending` clears it for one caller. Never read a lease and then write it.
- **The lease and admission statements are fixed SQL** (`runFixedStatement` in `database.ts`, which no subpath
  exports), one text per dialect: they need `now()`, `set_config`, `pg_backend_pid()`, `on conflict` and `skip locked`
  (on SQLite `strftime`, `on conflict` and `json_each`), which the guard refuses on purpose. Only `job-leases.ts`, `admissions.ts`, `framework-tables.ts`, `stored-files.ts`,
  `file-columns.ts`, `request-receipts.ts`, `push-subscriptions.ts`, `notifications.ts`, `member-changes.ts`, `job-wakes.ts` and `list-cursor.ts` call it, with constant texts and scalar parameters;
  never build a text from a value. `databaseNow` (`job-leases.ts`) is the database's clock a queue claim and a requeue
  bind as a value.
- **An admission bucket is taken in one statement** (`take`: an upsert whose update only runs below the limit), so
  concurrent instances never admit past it, and a byte reservation likewise (`reserveBytes`); never read a counter and
  then write it. Every take, challenge record and reservation also prunes up to 32 expired rows with
  `for update skip locked` (no wait, so no deadlock), never the row it writes itself, so the tables hold only the last
  minutes (the byte budget the last hour). On SQLite, which has no data-modifying CTE, the prune is a statement of its
  own before the write, in the same transaction. Times are the database's.
- **The framework migrations are migration identity** (ADR-0017): never edit an entry of `FRAMEWORK_MIGRATIONS` or
  `SQLITE_FRAMEWORK_MIGRATIONS`, add one. Both create the same tables and columns; a new framework table goes into both.
- **`applicationSchema` derives what `@fabrika/platform-node`'s `applicationDatabaseSchema` derives** (ADR-0017);
  `tables.test.ts` compares them. Change both together.

- **A read-only request writes nothing.** `DataLayerRuntime.readOnly` (the framework's
  `requestIsReadOnly`, true in an export's request) makes every session read-only — a store's, the
  locator's, the stored files', webhook and job-lease tables' — because `sessionOf` takes the runtime, never the bare
  connection: `Session.run` refuses
  any root but a select, and any lock, before compiling, whatever capability the operation carries,
  and runs each statement in a `READ ONLY` transaction (`transaction()` opens one too; on SQLite each statement's own
  `transactionSync` rolls back one that wrote). Never route a
  statement past `Session.run`, or this stops holding.
- **Every select, update and delete carries its scope predicate as the top-level right conjunct of
  WHERE, by identity.** The caller's conditions sit in a `ParensNode` on the left. The guard checks this
  shape (`checkRoot`); without the parenthesis, `true or 1=1` followed by the scope would match every
  row. An insert carries no WHERE and gets its scope columns stamped from the capability instead.
- **A handle's `Within` lists every table whose containment chain holds its dimension** (`reachedBy`,
  `reachPredicate`), and a dimension table its own, by its key (`nodeColumnOf`, the column relation terms use too): tasks under a `Within` of `org` through
  their stamped `org_id`, projects under a `Within` of `project` by `id`, its container grants through `org_id`. A
  child view is listed wherever its parent is reached, its parent's own dimension included.
  The predicate, the keyset page, the projection and the hidden columns are the nearest container's. The stores'
  `select`/`aggregate` keep the nearest container only. `DbIndex<DB, P, V>` takes the vocabulary, so its types follow
  the chain past a dimension no table owns, as the parse does.
- **A Within's predicate is `column in (values)`, plus one `<chain column> in (values)` disjunct per container
  grant, in one parenthesis.** The container grants stay separate from the values (`WithinGrant.containers`), so
  the statement judges each row by the chain it carries now; a scope moved out of a container is out. A container
  must be a chain link above the Within's own dimension in that table, or the operation is refused. The guard
  admits a scope predicate only as `true`, an AND tree of `column = $n`, a single membership, or a parenthesized
  OR tree of memberships, over the statement's table. On a child view's statement it admits only `true` and the
  view's parent subquery over a predicate the guard would admit on the parent (never `true`) or with no WHERE (a
  `Within` of `all`: every parent row), alone or after an AND
  tree of `column = $n`: no column of the view stands in for the parent row.
- **A Within carries at most `MAX_WITHIN_VALUES` (1000) scope values, its own, its containers' and its contained grants' together.** Each
  is one bound parameter of every statement it scopes on Postgres (which binds at most 65535; on SQLite the compiler
  binds the list as one JSON parameter); the framework refuses to mint a larger one and the layer refuses to use one.
- **A Ref's predicate covers every link of its chain, one equality per chain column.** A table carries
  a column for each ancestor (`TableModel.chain`, resolved by `defineTables` through the tables that own
  each dimension); a `Ref` whose chain names a dimension the table has no column for is refused, never
  ignored. Otherwise a `Ref` minted before an ancestor moved would still reach its rows. A `Ref` held through
  relations, member reveals or a write path adds, after the equalities, one parenthesized OR of relation memberships and
  memberships of bound values (`isReach`): nothing wider.
- **An insert into a container, a child insert and a move lock the destination row first** (`FOR SHARE`,
  matched on the destination `Ref`'s whole chain, in the mutation's transaction; `lockDestination`), when a
  table owns the destination dimension. A
  stale destination is 404 and nothing is written (the SQLite compiler drops the lock and keeps the read). The guard admits that lock only with `GuardContext.lock: 'share'`,
  and a handle's `getForUpdate` (`FOR UPDATE` of its own target in a mutation) only with `lock: 'update'`, and a queue
  claim's `FOR UPDATE SKIP LOCKED` only with `lock: 'claim'`; it admits no other lock, no `NOWAIT` and no `OF`. An
  insert carries `ON CONFLICT (<columns>) DO NOTHING` only with `onConflict: 'nothing'`, and never `DO UPDATE`.
- **A table action is one action or a list of them; any one allows the operation** (`ActionModel` holds lists, `includes`
  reads them). With several read actions a column's own read action hides it from the others, so `visible` is what
  every read action reads and a handle reads the columns of its capability's own action (`visibleFor`). The artifact
  keeps a single action as its text, so a policy that names one keeps its digest.
- **A queue claim is a lease committed on its own** (`claimRows` in `orm.ts`). Only a job outside `ctx.transaction`
  claims (`claim_site` otherwise): inside one a failure would roll the lease back and retry the row at once. It runs in
  `fencedWork` under the attempt's fence, compares `due` with `databaseNow`, takes rows `FOR UPDATE SKIP LOCKED`, and
  in the same transaction adds one attempt and moves `due` by the job's tick doubled per earlier claim (at most 30
  days). Each row answers the columns its action reads, its new version and `ref`: a `RowGrant` the authority mints
  (`CapabilityAuthority.row`), bound to the row's key and the containment it had when claimed. `tx.db.on(row.ref)`
  updates (`done: true` clears `due` in the same statement), removes with the delete action, or requeues. Never add a
  claim that waits for a lock or runs inside the work's transaction. Its file references are readable where the claim's
  action or one of `DataSite.holds` (the actions the job holds over the whole application) is a read action of the table;
  a column with its own read action is answered, and readable, only when that action is the claim's own.
- **An insert's `onConflict` writes in SQL only `DO NOTHING`** (`insertOnConflict` in `store.ts`). `'update'` is a
  second statement in the same transaction: the table's update columns, by the conflict columns, within the insert's own
  containment and what holds its `Ref` (`relationGate`, `relationWhen` included, as an update's), by a capability that also holds the update action. A conflicting row out of that reach is a 409; a `Ref` held only through what reaches no row of the table is `unenforceable` on a conflict, as on an update.
- **Mutations answer `{ id, version }` (and `move` the new chain), never row data.** A capability reads its row only
  through a handle's own-target read (`orm.ts`, `visibleFor`): a `Ref` of any action the table names gets the row
  without every column that declares a read action other than exactly its own, the same columns `RowFor` omits from
  the type. A store's `get` and every `Within` read by the table's read action.
- **A written table's `version` and `created_by` columns are its `version` and `createdBy` unless its policy names
  others** (`parseTable`'s `conventional`; `NormalizedPolicies`' `Conventions` for the types). A dimension, child or
  application table only; never a view or a reference table. The artifact carries the resolved value, so a stated
  convention and an omitted one have one digest. The authoring types require `version` where the `version` column
  holds no number (`NamesItsVersionColumn`); a stamp refusal of a conventional column names the convention.
- **A column holds at most one stamped role.** The key, every containment column of the chain, `version`
  and `createdBy` are distinct columns, or `defineTables` refuses the policy (`checkStamps`). Otherwise
  one stamp overwrites another: `createdBy` on the key inserts the principal as the id, `version` on a
  container column moves the row on every update.
- **A `version` column is INTEGER (int4).** Postgres returns BIGINT as a string (the platform-node rule in
  `packages/platform-node/CLAUDE.md`), and the acknowledgement and `expectVersion` are numbers. The policy
  types accept only a column whose generated select type is `number` (`VersionColumn`); the column list
  carries names only, so at runtime a mutation that gets a non-number version back throws inside its
  transaction and writes nothing.
- **Insert and update data are read through own property descriptors** (`readValues`): a plain or
  null-prototype object only, no symbol keys, no accessors, every key checked before any value is read.
- **The data layer checks kind, dimension and action itself, on every operation.** The authority only
  says whether a value is an authentic capability of the current request. TypeScript checks method
  parameters bivariantly, so a widened handle passes a read `Ref` to `remove` without a cast — the
  runtime check is what refuses it.
- **`ConflictError` and `NotFoundError` are internal.** The root exports neither: an application throws `@fabrika/app`'s,
  and the framework maps these by `name` (409, 404).
- **No raw handle leaves the package; the one SQL text is a declared site's `ctx.sql`.** `Database` keeps its Kysely
  instance in a private field; the store reaches it through `sessionOf`, and `Session.run` guards every tree. An
  application's own SQL enters only through `sql.ts` (`DataAccess.sql`, which the framework builds for a site that
  declares `sql`): a tagged template whose static text `classifySql` reads with a placeholder for each value (`$n`, `?N`
  on SQLite), so a value is only ever a bound parameter, refused before anything is sent for what escapes the
  statement, the transaction, the framework's tables or the schema (see `docs/reference/application-runtime.md`), and
  run by `runApplicationStatement` through the session's private execute, so a statement the database refuses fails
  the invocation. Those refusals guard the platform; which of the application's own rows a statement touches is the
  approver's to review (ADR-0012). Any refusal of the tag after its binding check (a statement, a value, a row) fails the site's transaction too (`SqlSite.fail`: `InvocationTransaction.fail` or `Session.fail`), so a handler that catches it still commits nothing; a nested `Session.transaction` with a failed statement throws instead of committing. A row error names the schema's top-level field and the issue's code and expected type, never the issue's message, a deeper path or a value. `QueryRefusedError` carries a `reason` from the closed `QUERY_REFUSALS` catalog, and `CapabilityError` one from `CAPABILITY_ERRORS`; `@fabrika/app` logs only the reason and its catalog text (as `query_refused` and `capability_refused`, for a request and a job attempt alike), never the message, which may quote a value the request sent. A new refusal picks a reason, or adds one with its fixed text. Do not add another method that takes
  SQL, a builder or an unguarded node.
- **`ctx.sql.scope(capability, table, { alias, use })` is the one interpolation that is not a single parameter.** It
  renders `scopeTerms` (`store.ts`) for the use its author states (`ScopeUse`: `'read'` by default, `'update'`,
  `'delete'`), checked when the fragment is built: a `Ref`'s object column and every link of its chain (`linkValues`), a
  `Within`'s values and container grants as `ctx.db.within` matches them, `(true)` for `all`, `(false)` when empty, and
  `(true)` for an `app` capability and for a scoped read of an application table. A read held through more than those
  columns, or under a `when`, on a `'read'` site is `scopeRows`: the predicate `ctx.db` lists by (`refRows`, `readRows`,
  one builder for both), which `scopeText` (`scope-text.ts`) guards like a handle's statement, places on the author's
  alias and compiles with the engine's own compiler, each table inside it named with its schema. It is built for each
  statement with that statement's one clock. A `'write'` site is refused it: its statement names no table that hands out
  access. A write use needs the operation's own
  action, or for `'update'` a column's own write action (`checkWriteTarget`), on a `'write'` site only, and an `app`
  capability writes application tables only, a `Ref` or `Within` never one. A read takes an action the handles read
  the table with: any action it names for a `Ref`, its read action for a `Within`, what `ctx.db.app` lists it for with
  an `app` capability (`checkAppReach`), and its read action for a scoped site's application table
  (`scopedApplicationRead`). The tag does not read the statement for where a fragment stands, which relation it
  filters or which columns a `SET` assigns: a fragment is the author's statement of scope, and its placement is the
  approver's to review. Its types (`FragmentTable` in `orm-types.ts`) make a table no use reaches a type error when the
  capability's dimension and action are literal. A fragment is a frozen object without a prototype; what it holds
  lives in a module-private `WeakMap` read through methods bound at load, so no object an application builds or
  patches passes for one, and the tag refuses a fragment of another site. Before it splices anything, the tag checks
  every interpolation's place in the original text (code level, not a literal, a quoted name, a dollar body or a
  comment). Then `classifySql` reads the whole statement. Never let any other object splice text.
- **`Database` is frozen, the class and its prototype, and so are `openPostgres`, `openPostgresChannel`, `openSqlite` and `openHyperdrive`.** Application
  modules load after them, and a replaced opener would receive the database URL or the object's storage;
  `@fabrika/app/bun` also takes `openPostgres` before it imports the application. Never add a writable static. `hardening.test.ts` is the witness; `@fabrika/check`'s
  `framework-write` refuses the write in source.
- **Bind scalars only.** `ctx.sql` encodes a list as a Postgres array literal, or JSON on SQLite (one text parameter), for the same
  reason. `Bun.SQL` mis-binds a JS array (`in` lists are expanded into parameters) and refuses a bound object as
  JSON, so values are strings, numbers, bigints, booleans, Dates
  or null; the guard refuses anything else in a `ValueNode`. A JSON column's value is bound as its JSON text
  (`jsonInput`), which Postgres reads into `jsonb` from the untyped parameter; `codegen.test.ts` pins that. The test kits
  bind a seeded JSON column's value the same way (`seedBinding`), so the seeded row and a kit case's write agree;
  a JSON column's sample is the JSON string `"sample"`, or, where the policy declares a schema, the value `jsonSample`
  builds from the schema's JSON Schema and the schema accepts (else a `SeedLimitError` naming the column); a seed value
  of a JSON column may be an object or an array. The pool runs with `prepare: false`:
  otherwise Bun keeps one prepared statement per distinct SQL text, and `in` lists of different
  lengths make that grow without bound.
- **A `Date` is bound as its ISO 8601 UTC text, in one place per dialect: the layer's compiler** (`ParameterCompiler`
  in `database.ts`, `SqliteCompiler` in `sqlite.ts`). Unprepared, `Bun.SQL` sends a `Date` as `Date#toString()`, which Postgres refuses as a
  timestamp in every time zone. An invalid `Date` is refused there with `QueryRefusedError` before anything is sent. Callers bind
  `Date` values; never convert one at a call site. `runFixedStatement` skips the compiler, so `FixedParameter`
  has no `Date`. `date-binding.test.ts` is the witness, in a process west of UTC.
- **The guard depends on Kysely internals** (node factories marked `@internal`, node property names,
  the operator and function strings the compiler prints). `kysely` and `kysely-postgres-js` are pinned
  exactly; `guard.test.ts` and `type-attacks.test.ts` are the upgrade check.
- **The guard and every policy and allowlist check use only the built-ins `builtins.ts` captured at
  load, index loops, and frozen `NameSet` lookups.** Loading `database.ts` freezes the Kysely compiler's
  prototype chain. Both close the two same-process attacks that succeeded against the spike (patching
  the compiler after the guard ran; patching `Set.prototype.has`). Do not use an iterator, a spread, a
  `Set`/`Map` method or a prototype method in `guard.ts`, `identifier.ts`, or a check in `policy.ts`,
  `description.ts` or `store.ts`. Building the tree (`nodes.ts`, the value `Map`) still uses ordinary
  built-ins, so a patched `Array.prototype.map` can change what is built after the checks passed.
- **A caller's array is read only through `parseList`:** a plain array, by index, through own data
  properties. A subclass, an own property besides the indexes and `length` (an own `map`, `filter` or
  `Symbol.iterator`), a hole or an accessor element is refused, so no method the input owns ever runs.
  Each element is validated before it is copied.
- **Unknown keys in insert and update data are refused, not dropped**, so an agent learns about them.
  The key, scope columns, version and `createdBy` are stamped by the layer and can never be written.
- **A column with its own read actions** (`columns: { c: { read } }`, one action or a list) is read, filtered and
  sorted only by a capability of one of them; a read by a table read action it does not list never returns it. The
  artifact keeps one action as its text and several as a list (`columnReads` holds a list either way).
- **A column with its own write actions** (`columns: { assignee: { write: 'tasks.assign' } }`, one action or a list) is
  updated only by a capability of one of them, through a handle's `update` (`updatingRef` + `updatableBy`): such a
  column is not in `update`, and no stamped column takes one (the parse refuses each). A table update action updates it
  only when listed, beside its update list (`updatableBy` answers the union); a list of exactly the table's update
  actions is refused, since `update` says that. `columnWrites` holds a list either way; the artifact keeps one action as
  its text and several as a list. The action counts as one the table names, so its `Ref` reads its own row.
  It is in the artifact (`columns.<c>.write`), so the static reader reads it and a new one widens the approval diff.
- **An update sets any subset of the columns its action updates, and never bumps the version alone.** One that sets
  none (`{}`, or only `undefined` values) is no UPDATE: `updateRow` selects its acknowledgement under the same scope,
  conditions and `expectVersion`, so it answers the row's current `{ id, version }`, 404 or 409 and writes nothing.
- **An invocation's transaction ends once, and never commits after a refused statement.** `InvocationTransaction`
  opens on its first statement (setting `idle_in_transaction_session_timeout`), or on SQLite, when it may write, before
  its work, inside `enclose`; a read of the framework beside a running handler goes through `read`: in the transaction while
  it is open, else on a connection of its own, which the transaction waits for before it takes one; a statement the database refused
  marks it failed: Postgres answers a COMMIT of an aborted transaction with a silent ROLLBACK, so `commit()` rolls back
  and throws instead. Ended (no statement runs in it, a kept `Session` included) and released (its connection is back
  in the pool) are two states: its body is a Kysely `transaction().execute` that waits for the framework's decision,
  so the connection goes back whether the COMMIT succeeded, failed or the connection died. Never move it onto a
  controlled transaction, which keeps the connection after a failed COMMIT. A query's (`readOnly`) is `READ ONLY`, and
  so is any invocation while `DataLayerRuntime.readOnly` holds.
- **A driver failure leaves the layer as a `DatabaseError` with its SQLSTATE** and, on SQLite, the code and message above (`Session`, at every statement,
  BEGIN, COMMIT and ROLLBACK). The driver's message, detail and hint can quote the whole failing row, hidden columns
  included; never attach the driver's error, its message or its fields. The SQLite engine maps its constraint failures
  to the same SQLSTATEs (see above). Bun's driver rejects its release of a
  connection the database already closed without awaiting it, so such a loss also prints one unhandled rejection
  (`connection-loss.ts` runs that case in a process of its own).
- **Every capability reads the key and the version.** A column policy on either is refused: a page is ordered by the
  key and a write answers both. A list's every order column, the synthesized tiebreak included, is held to the
  capability's columns, and its cursor is the database's text of each (`cast(… as text)`, the one cast the guard
  admits, as a selected own column), so a timestamp keeps its microseconds. The cursor is signed (`list-cursor.ts`): an
  HMAC-SHA256 over its list (table and whole order, which it does not carry) and its values, keyed by the one row of
  `fabrika_list_cursor_key`, which the framework migration writes with a random secret and nothing writes again.
  `openCursor` refuses one that does not decode, is unsigned or edited, has another shape, or belongs to another table
  or order with `list_cursor`, the one refusal the framework answers as the caller's 400, so an edited value never
  reaches a statement. A list therefore needs the framework migrations applied, as the job and admission tables do.
- **Every handle checks its site first** (`DataSite.check`, the framework's binding to its invocation), then refuses
  what the site's kind or declaration does not allow with the message its type gives, then runs the store's own
  checks. A handle is built per invocation; never cache one across invocations or skip the check for a read.
- **Codegen types a column exactly as the layer answers it, or refuses it** (SQLite's declared types: see above). On
  Postgres `int8` and `numeric` are
  strings (bound as a number, bigint or string); a `date` is `YYYY-MM-DD` text, which a handle selects as the
  database's own text (`cast(… as text)`, the column list's `dates`), never through the `Date` `Bun.SQL` decodes, which
  drifts by the process's offset outside 0001–9999; such a day is refused. A timestamp is a `Date`; a write also takes
  strict ISO 8601 text with `Z` or an offset (the column list's `timestamps`), and refuses `now`, `10/12/2026` or an
  impossible day before anything is sent, as a day's text must be a real `YYYY-MM-DD`. An enum is its label union. A `jsonb`
  column reads as `unknown` and writes a `JsonColumnValue` (the column list's `json`); no condition, order or aggregate
  names it (`comparableColumnOf`, and `onConflict.columns`), no stamped column is one, a string holds no NUL and no lone
  surrogate, and JS `null` is SQL NULL both ways. A policy may declare a zod schema per JSON column
  (`json: { <column>: schema }`, `TableModel.jsonSchemas`): the parse refuses a column the column list's `json` does not
  name, a value that is no `zod/v4` schema, and a schema whose output `z.toJSONSchema` cannot describe (a `Date`, a
  `bigint`, a transform, `z.custom()`). A write is read as any JSON column's first (`jsonInput`: plain data, no getter
  runs), then parsed, and the schema's output is stored (`readValues` → `schemaInput`, `invalid_value`; an output
  `null` is SQL NULL, and an output the schema itself refuses is `invalid_value`); every read value but SQL NULL is
  parsed again (`answerRows` → `schemaOutput`, `unexpected_row`). A refusal names the column, the issue's code and the
  expected type, never a path, a key or the issue's message, as a row error of `ctx.sql` does. The handle types read `z.output` and write
  `z.input` (`WithJson`), and a row carries the declared columns in `DeclaredJson`, which keeps them out of
  `ComparableColumn`. The static reader reads the schema (the contract's subset, which the literal rule enforces in
  `src/db/tables.ts`) for the same parse; the artifact leaves it out, so a schema change is no approval change. `json` is refused,
  naming `jsonb`. `bytea`, arrays and domains are refused rather than typed `unknown`, because the layer cannot bind
  them. A generated column of any such type (the catalog's `computed`, `pg_attribute.attgenerated`; never an identity
  column), a domain, range or composite too, is left out instead (`renderTables`): the module carries a comment where
  it stands (`leftOutText`), every `fabrika db codegen` run names it (`GeneratedModule.leftOut`, its type as
  `format_type` writes it), no handle reads or writes it, and only `ctx.sql` reaches it (a stored `tsvector`). One in
  the primary key or a unique index (the catalog's `keyed`) or named by a foreign key, and a table left with no
  column, are refused.
  `codegen.test.ts` pins every mapping against a real decode. The fixture `schema.generated.ts`
  is codegen output that the Postgres suite regenerates byte for byte: change the renderer and the
  fixture together. Interface names are `<Pascal>Table` (`<Pascal>View` for a view), with a `T` prefix when the name would not
  start with a letter; a collision, and the table names `__proto__`, `constructor` and `prototype`, are
  refused. `fabrika db codegen --verify` compares text, so an application's formatter must
  skip the generated file (the output is already dprint-stable here).
- **Codegen on Postgres refuses a schema that escapes or holds undeclared database code** (ADR-0017): it runs the
  migration runner's own pre-commit catalog query (`databaseCodeQuery`, `@fabrika/platform-node`) against
  the migrations' manifest (`PostgresApplicationMigrations.objects()`, which the CLI and the test kit pass;
  `introspectSchema`/`generateSchema` take it as an argument). It refuses an integrity escape (a
  `SECURITY DEFINER` function, a function `SET` clause or foreign language, a dependency outside the
  schema and `pg_catalog`, a sequence other than an identity column's, a routine overload) and any trigger,
  rule, view, function, policy or domain no migration
  declares: a store's guarded write would fire such code unseen, and a declared one is a deviation the
  approver already saw. This is what finds an object created at runtime: `fabrika db migrate` runs it on every run
  (`checkDatabaseCode`, `@fabrika/platform-node`), `codegen --verify` in the build, or at start on an older pin or
  another build base, and so does the test kit. It runs in a read-only transaction that pins `search_path` and
  `standard_conforming_strings`, so a role-level setting cannot blind it.

## Relations, conditions and reveals (ADR-0073)

A relation grant is application data the layer reads on every statement; IAM only marks the actions a role holds
through a relation (`~rel` anywhere, `~relin` inside a node, `@fabrika/auth-core`). A capability carries each as a
`RelationHold`; one held inside a node narrows every term of the relation at a table to its own column for the node's
dimension (`(<term> and (T.<column> in (<nodes>)))`), and a table with no such column gets no term from it
(`relationTerms`), so a reveal above the node reaches nothing. `holdingRowLocked` holds the source and reveal rows to
the same column, and `holdsThrough` parses each hold before it compares, then answers a matched one narrowed to the
node the object's column stores (the statement compared it, so a `uuid` spelled in another case is that node). `authority.ts` builds every predicate a capability scopes
(`refScope`, `viewScope`, `relationTerms`, `memberTerms`, `conditioned`), `conditions.ts` parses a condition (browser-safe, no Kysely) and
`condition-nodes.ts` builds its predicate. The guard admits exactly these subquery shapes and nothing else.

- **A relation reaches a row's node while a source row names the caller there, unexpired and admitted by the source's
  `when`**: an uncorrelated `T.node in (select S.node from S where S.principal = $me …)`, ORed into a `Within`'s values
  and carried by a `Ref` minted through it. Nothing caches it, so a deleted source row stops access at the next
  statement. A source's `when` never reads its `version`, and a queue table confers nothing. It may follow one foreign
  key under the hop rule to the far row (`parseSourceWhen`), never two and no `some`, so a reveal through a path stays
  four deep beside a principal path; `farColumn` holds the far row as `parsePrincipal` holds P (no view, queue or
  top-level dimension, the tested column no version, containment or updated column, no cascade into it, its key or the
  source's column), and `accessTables` keeps `ctx.sql` writes off it. The tag checks a statement when it runs, so a
  writing statement that already names the far table, or a principal path's table, fails at run time from the release
  whose policy adds that condition or path; no parse sees the application's statements.
- **A principal may be read through one foreign key** (`principal: '<column>.<principal column>'`, `parsePrincipal`):
  `<column>` is a single-column foreign key to the key of a contained dimension, child or application table P (no view,
  no queue table, no top-level dimension, whose key an insert takes from its Ref), never the source's key, chain,
  version or file column, which the layer stamps or a move rewrites. Every principal comparison is `namesPrincipal` (`authority.ts`), `S.<column> in (select P.<key> from P
  where P.<column> = $me)`: the relation term, its reveals, `relates` and the relation row lookups. `S.<column>` is
  fixed like the principal; `P.<column>` is in no update list and no column write action, and is not P's version, key,
  chain, file or JSON column, so P's rows change it only by delete and insert. A column that holds a principal, `S.<principal>`
  or `P.<column>`, is a column of no foreign key (`refuseReferencing`): the column list carries no key's actions, and
  one that cascades on update would change whom the rows name. For the same reason no other foreign key holds
  `S.<column>` than the hop's, or a tenant-holding one that maps it to P's key too, and P's key is in no foreign key of
  P. `ctx.sql` of a writing site never
  names P (`accessTables`: the tag refuses a statement whose text names P as a name token, as for a source table; it
  does not read which relation the name stands for). The hop follows P's key only, not a tenant-holding key: a source
  writer may name a P row of another tenant, which gives no more than naming that principal directly would. A deleted P
  or source row stops access at the next statement. The guard admits P by its
  key only and nests scope subqueries at most `MAX_SCOPE_NESTING` (4) deep: a reveal matched through a secondary path
  above the relation's dimension reads the reveal's row, the path's table, the source and P. A child view's parent
  subquery counts apart, once above them, so a view's scope nests at most five deep. The artifact keeps the
  dotted text as `principal`, so an artifact without one keeps its digest.
- **Writing a source row is delegation, bounded instead of held** (the named exception to S8). Its node is stamped
  from the writer's `Ref`; `assign.maxDays` caps the expiry and refuses an open-ended one; a row naming its writer needs
  `assign.self` (a `ConflictError`, 409, as is a row outside the bound); a table that confers without `assign` has no
  insert. A principal in the table's `createdBy` names the writer in every row, at the row's node: the row itself
  for a dimension table at the relation's dimension, its container for a dimension table at its container's dimension,
  its parent's node for a child. So an insertable such source states
  `assign: { self: true }` or the parse refuses it, and a principal path does not start at it. Through a path, the
  self check reads P's row in the insert's transaction, locked `FOR SHARE` first (the foreign key's own `FOR KEY SHARE`
  lets an update of P's other columns through), so P's principal cannot change before the insert commits. No update writes the principal, the node, the expiry or a column the source's `when` reads, and a source row
  never moves. `ctx.sql` of a writing site never names a source table, and `unscoped` never writes one.
- **A table's `when` only narrows.** It is ANDed onto every grant of its action, global, IAM-scoped and relation
  alike, including an application table's key paths and an upsert's conflict row (judged on the stored row). A
  condition is structured data, never SQL; `{ now: true }` is the statement clock, parsed to an identity, never the
  text `now`. A path follows at most three foreign keys, a `some`/`none` counting as one: a row's own container or
  parent column, a key into a reference table, a key that holds the row's tenant (below), or, from an application
  table, a key into another application table (neither has a tenant; a dimension or child row never hops into one);
  `some` follows such a key backwards, but never a key into a reference table (`HopRule`'s `backward`): every tenant's
  rows name a reference row, and a `some` reads only rows of the named row's tenant. A path may end in one (`{ '<fk>': { some: … } }`, the model's `some` with `hops`): the rows naming the row
  it reaches, `none` negated there, so a null key holds neither. A `not`, at any depth and in every condition, follows
  a path only through columns in the column list's `notNull` (`negated` in `parseNode`): on a null key a hop's
  unscoped subquery is false while no row anywhere matches and unknown otherwise, so under `not` the row would turn on
  other tenants' rows. A reference table's key is no exception, and neither is a child view's parent column
  (`conditionRoot`): `ctx.db.app` reads a view without the parent subquery, and every view column is nullable, so a
  view's `when` takes no `not` over a path. A `some` nests, and a link table is a `some` and a path
  from it; all of it counts towards the three. Every hop also needs a single-column foreign key on its column (`singleForeignKey`), the composite
  key of a tenant hop included, so a table with only `(project_id, org_id) references projects (id, org_id)` takes no
  path. An insert's condition is judged on the written row; one with a path in the insert's transaction, every
  row on its paths locked `FOR SHARE` first (`readPaths`, `lockPaths`). **Known gap:** each lock statement is an
  `existsNode`, which reads one row (`limit 1`), so a `some` after a path locks one row naming the row it reached, not
  all: a concurrent transaction can change or delete the only one that meets the test before the insert commits. An
  action never updates a column its own `when` or `relationWhen` follows a path from (`updatableBy(model, action)`;
  `checkPathKeysFixed`): an update is judged on the row before the write, under only the actions that write every
  column it sets, so writing the key would put the row under a parent its condition refuses (a line under a closed
  order). Another action's path, a read action's included, does not judge that write and is no reason to refuse it.
  An upsert updates the update list only, and a move is judged at its destination as an insert (below), so neither
  writes around it. **Known gap, for every path:** an update or a delete takes no lock on the rows its condition's
  paths read, so a concurrent write may change such a row (close the order) between the statement's judgement and its
  commit; only an insert locks them. `insertProblem` refuses a `none`, a `some` under `not` (a row inserted meanwhile falsifies them, and no
  lock holds that), a `some` of the rows naming the inserted row, and a `some` of the inserted table's own rows at any
  depth: judged after the write, it would count the inserted row itself. A move is an insert into its target: the
  target `Ref`'s action's condition judges the moved row after the update, in its transaction, the same way
  (`MovedRow`, `updateRow`), and a refusal fails the transaction (409).
- **`relationWhen: { <relation>: { <action>: <condition> } }`** narrows that relation's terms of the action only:
  `relationTerms` wraps each (the direct term, a reveal matched for it, its term through a path) as
  `(<term> and (<condition>))` (`narrowedTerm`; the guard's `isNarrowed`, as a member of `isReach` and of a view's
  parent union). IAM values, member reveals and global grants are not narrowed. It parses as `when` (`parseRelationWhen`:
  the vocabulary's relation, an action the table names, `insertProblem` for an insert action), on a dimension or child
  table only, and `checkRelationWhenReach` refuses a relation that reaches no row of the table (a view: of its parent)
  for the action. A `Ref`'s gate carries it (`gateTerms`). An insert drops a relation whose pathless condition fails on
  the row before the write (`narrowedDestination`), and judges one with a path after it (`judgeNarrowed`, rows on the
  path locked). What holds the destination without those relations, and each of several alone, is locked and decided
  before the write (`narrowedHolds`); a row that fails one stands only on that earlier answer or on a narrowed relation
  it meets that held alone, else it is a 409 and fails the transaction. The written row never holds its own insert. A
  move judges the target `Ref`'s narrowed relations the same way after the update, with or without a path, since it
  has no row values before it (`MovedRow.narrowed`); the moved row never holds its own move. A relation narrowed for an action does
  not count towards a path writer's bound (`unnarrowed`). A view's parent subquery leaves the parent's `relationWhen`
  out, as its `when`; the view's own splits the subquery into the rest and one part per narrowed relation (`SplitReach`).
- **`access: { <relation>: { view, row, principal?, member? } }`** (ADR-0076) names an access view whose SQL decides
  which rows of the table the relation reaches: `T.<key> in (select V.<row> from V where [V.<member> in (<nodes>)]
  [and V.<principal> = $me])` (`accessTerms`, `accessReach`), ORed with the relation's other terms and narrowed by its
  `relationWhen`. `parseAccess` takes it on a dimension or child table, or a child view, and refuses a view with a
  policy (read directly it would show who reaches which row), a column the view lacks and an entry binding neither.
  A `member` binding counts only a hold inside a node (`~relin`) and is not narrowed to the node by the table's column;
  a `principal`-only one is, like every relation term. A relation no table confers is an `AccessRelation` in the
  layer's `RelationSources`: `relationSource` refuses it (no row to check or lock), `relates` answers through the term
  (`accessHolds`), and an insert under a `Ref` held through it locks its owned destination under the term; the view
  itself is never locked. On a child view the term sits beside the parent subquery in one union (`viewScope`'s
  `access`), and the guard admits it only for an access view the view declares (`ViewParentLink.access`,
  `isViewAccess`). Every access view joins the guard's subquery allowlist by its `row` column (`layerReach`).
- **A tenant-holding key** is one foreign key of exactly the column and every ancestor column the two tables share,
  referencing the target's key (`holdsExactly`), with each ancestor column in the column list's `notNull`
  (`requireNotNullAncestors`, the invariant above). A hop's subquery reads its target unscoped, so any looser key would
  read another tenant's row.
- **`readThrough: { <dimension>: <column> }`** lets a `Within` of a dimension outside the table's chain, or a relation
  at it, read the row through that tenant-holding key. No update writes the column. `DbIndex` lists the table under that
  dimension's `Within` (`ReadThroughOf`). `'<link>.<column>'` reads
  the row through its nearest container's own path instead (`throughContainer`, `SecondaryPath.via`):
  `T.<link> in (select C.<key> from C where <C's term>)`, `<link>` the row's nearest containment column and `<column>`
  the container's own single-column path for the dimension. Nothing is stamped, so a move or the container's column is
  read as it stands; the guard admits `(C, key)` beside the path's table. C's `when` is not applied, as a view's
  parent subquery leaves its parent's out: the row's own `when` narrows the row. A reveal is not matched through such a path:
  a relation above it under a source's condition would nest five deep.
- **`writeThrough: { <dimension>: [<actions>] }`** makes a path hold the listed actions for a `Ref` too
  (`SecondaryPath.writes`); a path holds reads only otherwise. `RefGrant.paths` carries the grants at the path's
  dimension and its containers that matched, and every statement of the `Ref` requires the path term again
  (`relationGate`, `pathTerms`, `heldThrough(action)`). The gate ORs every part's terms (relations, member reveals,
  paths): a part that reaches no row of a table adds nothing there, and a `Ref` none of whose parts does is
  `unenforceable` on it; a reveal matched through a path holds a `Ref` only for an action
  the path lists. The column's writer must hold each action it hands out at the node it names (`pathWriters`: the
  table's own list and those of every container path through the column), judged before the insert in its
  transaction (`checkPathWriters`): the node's row is locked `FOR SHARE`, then the request's standing
  (`CapabilityAuthority.standing`) holds it at the node or a container on the chain, or a relation or revealing row
  locked `FOR SHARE` does (`holdingRowLocked`); otherwise 409. No standing (a job, a webhook) is refused. A `Ref` held
  through a path never moves a row, from or to; a containment `Ref` may move one, since a move leaves the path column
  alone. A table with a path writer is never written unscoped or by `ctx.sql` (`TableContext.writers`), and
  `ctx.sql.scope` renders a path `Ref` on a `'read'` site only. `holdsThrough` is the binding `on` and `in` mint through.
- **`reveals`** makes a row a relation reaches reveal its ancestor node in `to` for the listed actions (those its
  roles name in `via`), while the reveal's `when` admits the row. A reveal matched through `readThrough` on a table with
  an insert needs `assign` (`self` to let the writer name a node where it holds the relation), because the writer picks
  the node. An insert into a node no table owns rechecks the relation rows that hold its `Ref`.
- **`memberReveals`** makes a grant at a row's own node hold the listed actions at its ancestor in `to`: for a
  `Within`'s reads (`WithinGrant.revealing`), and for a `Ref` the framework mints through it (`RefGrant.revealing`, the
  caller's grants at the revealing dimension), whose every statement requires the member term (`relationGate`,
  `revealingTerms`), ORed with its relation terms. An insert under such a `Ref` locks its owned destination under the
  term, or, into a node no table owns, a revealing row `FOR SHARE` (`holdingRowLocked`, `memberAddress`); none left is a
  404. `revealsToMembers` is the binding `on` and `in` mint through; it reads the matched grants grouped (`valuesNode`),
  never only the first row. A member-revealing row is never written unscoped or by `ctx.sql`, never moves, and its key
  is the layer's, so no write revives a node a former member still holds.
- **A member reveal keyed by a dimension the table reads through** (`MemberRevealModel.path`, its `key` the path's
  column) holds at the node that column names, on a dimension or child table (a link row), revealing the nearest
  container only; a container's path is refused. Its writer picks the node, so an insertable table states `assign`, and
  without `self` an insert whose writer holds a listed action by a grant at that node itself is a 409
  (`checkMemberRevealAssign`, judged on the request's standing before the insert, the node's key compared in SQL so
  every spelling of a `uuid` is one node; no standing is refused). A `Ref` holds
  an action through it only where the path does (`writeThrough`): `revealingTerms` takes the `PathRule`, and
  `revealsToMembers` and `holdingRowLocked` skip it otherwise.
