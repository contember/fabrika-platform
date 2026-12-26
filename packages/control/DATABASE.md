# @fabrika/control — database, SQL, and migrations

Read this before editing `src/db.ts`, `src/db/`, `migrations/`, or `migrations-postgres/`. It is the half of the
control plane's rules that only apply to persistence; the request pipeline, ACL, vault, and run
lifecycle stay in `CLAUDE.md`.

## The portability seam

- **All database access goes through the capability repositories in `src/db/`, exported by `src/db.ts`** — prepared
  statements, snake_case rows, caller-stamped UUIDv7. Portable operations take the `SqlDatabase` port
  (`@fabrika/platform`), which `D1Database` satisfies structurally.
- **A composition root may replace a COMPLETE capability** when an operation needs dialect-specific
  statement count, atomicity, or locking. **Shared code never switches on a database id.** See
  ADR-0015.
- `src/env.ts` declares every core handle as a port; D1 and Fetcher satisfy theirs structurally,
  while R2 and Queues are adapted in `src/platform-cf.ts`. `RUNNER_SVC` is not a core port — the
  Cloudflare composition passes it straight to its provider.

## Dialect rules

- **TIMESTAMPS ARE CALLER-STAMPED, never `unixepoch()`** (Postgres has no such function). The
  relevant repository capabilities and `Vault` carry an injectable `now()` in unix SECONDS (default
  `Math.floor(Date.now() / 1000)`), like `SqlDeployLocks` does in milliseconds — so the stamp is
  deterministic in tests. The CREATION stamps are the exception: `createApp` / `createRun` / the three
  upserts / `Vault.putSecret` omit `created_at` and rely on the DDL default, which is `unixepoch()`
  on SQLite and `FLOOR(EXTRACT(EPOCH FROM now()))` in `migrations-postgres/`. Never write
  `unixepoch()` in a STATEMENT.
- **A list that can grow binds as ONE value.** D1 binds at most 100 values to a statement, and neither SQLite nor
  Postgres shares that limit. Write `id IN (${ID_SET})` and bind `idSet(ids)` (`@fabrika/platform`) instead of one `?`
  per id: the statement stays whole, so a batch stays atomic. The test stand-ins for D1 refuse the 101st value.
- **A column a row shape types `number` must be `INTEGER` (int4) in Postgres.** Bun decodes
  `int8`/`numeric` as a STRING by column-type OID, so a BIGINT silently changes the row shape. The
  one exception is `deploy_locks.expires_at` (and the `jobs` table's two stamps): unix MILLISECONDS,
  which int4 cannot hold at all — those are BIGINT and are NEVER read into JS, only compared inside
  SQL. `src/__tests__/postgres-schema.test.ts` pins both halves of that rule against a real database.
- **Layering by `(app, env)` is the ORDER BY, not the rowids.** `getAppSecretsForEnv` /
  `getAppVarsForEnv` rank the all-env row before the env-specific one with an explicit
  `CASE WHEN env IS NULL THEN 0 ELSE 1 END`, so the caller's last-write-wins loop lands on the
  narrower layer. Bare `ORDER BY name` left that tie to SQLite's rowid fallback, and
  `ORDER BY name, env` would invert it on Postgres (NULLS LAST by default).

## Migrations

- **`migrations/` (SQLite/D1) and `migrations-postgres/` state the same schema.** What must match is the OUTCOME: `src/db.ts` runs against both unmodified. Add a change to
  BOTH sets, knowingly. Only `jobs` is Postgres-only — the Cloudflare queue has no schema — and it stays
  `CREATE TABLE IF NOT EXISTS`, column for column with `@fabrika/platform-node`'s `0001_jobs.sql`,
  because Control and Operations create it in one shared schema on the light Zerops tier.
- **Before 1.0 the history may be squashed** into one initial file per dialect when installations are
  reinstalled (ADR-0017). A squash must reproduce the schema and seed rows exactly: dump both dialects
  before and after and diff them. Otherwise an applied file is immutable and a change is a new file.
- **SQLite cannot change a CHECK**, so `0005_approved_access.sql` rebuilds `runs` for the `awaiting_approval`
  status. `operations_release_sync` references `runs` with `ON DELETE CASCADE`: its rows are copied aside and
  restored around the rebuild, because dropping the parent would cascade into them. Rebuild a referenced table
  the same way.
- **`app_env_protection` has no foreign key, and nothing deletes its rows, on purpose.** Deleting an environment
  or its app writes the `protected` flag and the counters there, `generation` advanced, in the delete's own batch;
  inserting an environment seeds all three from it. Recreation therefore never resets the publication
  compare-and-swap. Never add an `ON DELETE CASCADE` or a delete of it.
- **`dev_sandboxes` cascades from `app_envs`, so the registry never lets the cascade run.** A cascaded row would drop
  the only record of a Box sandbox and of its proxy secret's vault row, so `apps.environments.delete` and `apps.delete`
  refuse a `dev` environment that still has a row (`assertNoDevSandboxes`). Its `workspace_id` references `workspaces`
  with no action, and the workspaces cascade from their own (authoring) environment, so the same check refuses deleting
  that environment while a workspace of it has a row. `0027_drop_dev_environments.sql` dropped the one-service
  `dev_environments` table it replaced. `create_attempt` (`0029_dev_sandbox_create_attempt.sql`) names the bind that
  inserted a `creating` row; a later bind's conflict keeps it, so a failed create removes only the row its own bind made.
  `keys_expire_at` (`0030_dev_sandbox_keys_expiry.sql`) is when the first IAM key the last bootstrap handed expires;
  `bind_dev` bootstraps the sandbox again inside the rotation margin.
- **`app_envs.published_framework` repeats `published_snapshot_json`'s `framework`** (`0068_fleet_overview.sql`), because
  the snapshot holds up to 1.5 MB and `fleet.list` reads every environment. `publishRunSnapshot`, the only
  writer, writes both in one statement, with the run in `published_framework_run_id`. A Control from before the columns
  (during a rolling upgrade, or after a rollback) publishes without them and leaves the old value, so read the framework
  only where `published_framework_run_id = published_run_id`; elsewhere it is unknown until the next publication. A
  deleted environment takes them all with it, and its tombstone keeps none.
- **A workspace's `source` key goes with its workspace** (`platform_transport_keys.workspace_id`, `ON DELETE CASCADE`
  since `0028_workspace_key_cascade.sql`, which rebuilds the table on SQLite). Such a key is recorded only while the
  workspace has a sandbox row that is not `removing` (`PlatformTransportKeyRepository.insert`), because the removal
  revokes the keys it finds after its mark.
- **Every write of an environment takes its coordinate lock first** (`src/db/coordinate-lock.ts`): it ensures the
  `app_env_protection` row (`INSERT … ON CONFLICT DO NOTHING`), locks it (`UPDATE … SET generation = generation`,
  the portable row lock), and only then reads the tombstone or `app_envs`. That covers registry put, delete and
  protection change and both publication writes in `runs.ts`. A write that may create an environment, and
  `deleteApp`, lock the `apps` row before it; so does a dev sandbox insertion, which locks its hosting and authoring
  environments in order. Keep the order: `deploy_locks` lease row, `apps` row, protection rows,
  `app_envs` rows. A new writer of `app_envs` takes the same lock.
- **A registry write is conditional on what it read** (`AppEnvExpectation`). A lost expectation fails the whole
  batch, so nothing of the write commits, its namespace claims included: an absent-expected put is a plain insert
  that fails on the key; a generation-expected put first inserts a duplicate of the locked protection row when the
  generation differs. `expectedWrite` turns the failure into `AppEnvChangedError`.
- **The Bun migration wrapper owns `control_schema_migrations`, bundle `control`, and advisory lock
  `4471902583`.** Bundle and filename form the migration identity; see ADR-0017.

```bash
bunx wrangler d1 migrations apply DB --local      # SQLite/D1
bun run migrate:postgres                          # migrations-postgres/ (FABRIKA_CONTROL_DATABASE_URL)

# The Postgres-backed tests SKIP unless a database is configured. The host network adds no network interface per
# container start. Where it is unavailable (Docker Desktop without host networking), publish the port instead:
#   docker run --rm -d -p 127.0.0.1:55433:5432 -e POSTGRES_PASSWORD=postgres postgres:17
docker run --rm -d --network host --tmpfs /var/lib/postgresql/data -e PGPORT=55433 -e POSTGRES_PASSWORD=postgres -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 postgres:17 -c listen_addresses=127.0.0.1
FABRIKA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55433/postgres bun test packages/control
```
