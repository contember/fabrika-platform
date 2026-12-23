# Sprint — a contract application on Cloudflare runs on Postgres through Hyperdrive (2026-12-23)

**Goal.** A contract application on Cloudflare can choose Postgres instead of its Durable Object's SQLite, reached
through a Hyperdrive binding, and one such application deploys and serves end to end on a real Cloudflare account.

**Theme.** This rewrites draft PR #85 on today's main. That PR branched at `v0.9.0-dev.8` and is about 3400 commits
behind. Its design holds, and its review (round 1, 30. 10.) left one blocker and three P2s, all taken here. Since it
was written, main gained:

- the isolated build (ADR-0086);
- the ops channel, maintenance barrier and migration phase (ADR-0069, ADR-0070);
- relays (ADR-0100) and private services (ADR-0097);
- the owned database (ADR-0098);
- release gates asserted by `release:validate`.

So the PR's deploy step and its runtime cannot be ported as they are. SQLite stays the default. Nothing changes for an
application that does not choose Postgres.

## Refs re-verified at HEAD (2026-12-23, e9f7eace9)

`✔` = still holds as #85 assumed · `⚠` = drifted.

### Runtime

- ✔ The scheduler API the job object needs is unchanged:
  - `take`, `repair`, `orphans`, `earlyBy`, `run`, `crashed`, `untilNext`, `failed` (`packages/app/src/jobs/runner.ts:198-228`);
  - `TakenLease { fence, reaped }` (`:187`).
- ⚠ `kick: jobs.kick` is unconditional (`packages/app/src/implement/boot.ts:1523`). `BootOptions` has no `kickRuns`
  (`:118-259`), so the PR's hook must be re-added.
- ⚠ The Cloudflare entry now also:
  - imports `approvedContract` from `fabrika/contract.generated.ts`;
  - exports `FabrikaService`/`FabrikaServiceEgress` (`packages/app/src/build.ts:59-74`).

  `EntryRuntime` is still `'bun' | 'cloudflare'` (`:30`).
- ⚠ The Worker (`packages/app/src/cloudflare.ts:242-303`):
  - serves statics and links itself;
  - serves relay rows (`cloudflare/relay.ts:163`, step at `:254`);
  - forwards ops;
  - names its object from `FABRIKA_APPLICATION_OBJECT(S)` plus a location hint (`:103-122`).

  The PR's fixed `'application'` name is out of date.
- ⚠ The object (`cloudflare/application.ts:585-1115`) now carries:
  - the maintenance barrier (`maintenance.ts`);
  - the migration record (`migration-record.ts`);
  - the ops channel (`ops.ts`);
  - import, export and restore.

  All of these are SQLite-dump based.
- ⚠ Moved or renamed since the PR:
  - `proxySecretDigest` moved to `implement/hop.ts:125`;
  - `FILE_TOMBSTONE_RETENTION_MS` is gone, and retention comes from `FABRIKA_FILE_RETENTION_DAYS` (`application.ts:399-420`).
- ✔ Cloudflare runs no file scanner; only Bun does (`packages/app/src/bun.ts:430,707`).

### Data layer

- ⚠ `@fabrika/db` has no postgres.js driver:
  - `openPostgres` runs over Bun.SQL (`packages/db/src/postgres.ts:18-24`);
  - there is no `postgres` dependency and no `FABRIKA_TEST_POSTGRES_DRIVER`.

  `kysely 0.29.6` and `kysely-postgres-js 5.0.1` are the versions the PR used. `testing.ts:599` opens Postgres for
  the test kit.
- ✔ Session state is transaction-local or off the runtime path:
  - `set_config(..., true)`: `database.ts:93,101`, `job-leases.ts:241`;
  - `pg_advisory_xact_lock`: `request-receipts.ts:40`, `push-subscriptions.ts:87`.
- ⚠ Untested behind a pooler: the lease fence's `pg_backend_pid()` (`job-leases.ts:233`), and `cancelInFlight` by pid
  through `pg_stat_activity` (`:541-549`).
- ✔ The `provisionPostgresRoles` loop is byte-identical to dev.8 (`packages/platform-node/src/application-postgres-roles.ts:93-104`).
- ⚠ Role and schema naming is per application, not per environment:
  - `app_<id>` and `run_<id>`: `application-postgres-migrations.ts:72-75`;
  - lock key: `migrations.ts:66-69`.
- ✔ Application migrations are plain SQL files named `YYYYMMDDHHMMSS_slug.sql` (`application-postgres-migrations.ts:18`).

### Deploy

- ⚠ **Every runner deploy is an isolated build (ADR-0086).** Checkout code runs only in a sandbox without credentials
  or network (`packages/runner-container/src/runner.ts:699-781`). The deploy half runs no checkout code.

  The PR ran the application's own `fabrika db migrate` in the runner with the provisioning URL. That no longer has
  a place.
- ✔ The build already copies D1 migrations into the bundle as data:
  - `isolated-build.ts:280-285`;
  - `BUILD_MIGRATIONS_DIR`;
  - the deploy reads them from the manifest (ADR-0086).
- ⚠ Step order is build → check → `provision-resources` → `migrate:<binding>` → `deploy-worker` → `reconcile-schema`
  (`packages/provider-cloudflare/src/plan.ts:63-103`). The dispatcher is `runStep` (`provider.ts:1107`).
- ⚠ Three allowlists admit neither `hyperdrive` nor `placement`, and all three fail closed:
  - bounds `CONFIG_KEYS` (`bounds.ts:139-161`);
  - the manifest's `WORKER_OPTIONS` (`isolated-deploy.ts:173-185`);
  - `BUILD_RESOURCE_KINDS` (`build-manifest.ts:41-50`).

  `oblaka-iac@0.0.23` has no Hyperdrive resource, and raw `Config` keys pass (`resources/worker.ts:30-56`).
- ✔ A Cloudflare REST client to reuse: `cloudflareResult`/`cloudflareList`/`cloudflareEnvelope` with
  `redirect: 'manual'` (`worker-secrets.ts:124-200`), injected as `cf.cloudflareApi` (`collaborators.ts:68,192`).
- ⚠ `CLOUDFLARE_API_TOKEN`:
  - The runner path is closed (`command.ts:375-378`).
  - A local deploy still falls back to `process.env` (`command.ts:202-203`). So a config with
    `pipeline.secrets: ['CLOUDFLARE_API_TOKEN']` uploads the operator's token.
- ⚠ Release gates now live in import-free modules that `release:validate` asserts:
  - `service-gate.ts`, `migration-bookmark-gate.ts`;
  - `assertReleaseGate` in `scripts/release.ts:343-402`;
  - documented in `docs/reference/release-process.md:48`.

  The assertion refuses a gate that names a tagged release without the markers, which is exactly the review's
  blocker. The latest tag is `v0.9.0-dev.110`.
- ⚠ Nothing verifies the built entry. In the prebuilt path `main` is a wrangler bundle from the untrusted sandbox, so
  the review's "check that the entry imports `@fabrika/app/cloudflare-postgres`" cannot be done in a trustworthy way.
  The gate together with the platform-owned binding is the mechanism (D2).

### Control, checker, CLI

- ⚠ `AccessSnapshot` has no database field (`packages/control/src/approval/snapshot.ts:33-73`). Its parser is
  `.strict()` (`:117-131`).
- ✔ Precedent for keeping a rolled-back Control readable: `serializePublished` (`:193-202`) strips newer fields.
- ✔ The digest adds optional parts only when they are present (`:212-221`).
- ⚠ `ProviderApprovedAccess` (`packages/provider-contract/src/control.ts:55-81`) and the strict `RunnerApprovedAccess`
  (`packages/provider-cloudflare/src/runner-protocol.ts:152-217`) carry no database.
- ⚠ Dialect is per provider:
  - Cloudflare hard-codes `applicationDialect: 'sqlite'` (`provider-cloudflare/src/control.ts:551`);
  - `readAccessSnapshot` takes it from there (`run-lifecycle.ts:1107`, `approval/plans/read.ts:50`, `pull-request-check.ts:429`).
- ⚠ The data-operation gates (`opsChannel`, `dataOperations`, `migrationBookmark`) are pure release gates
  (`provider-cloudflare/src/control.ts:529-533`).
- ⚠ Hazards in the migration flow:
  - `backupBeforeMigrations` is decided per provider (`run-lifecycle.ts:1334`);
  - `environmentRemains` sees only the Worker and the object's storage (`provider-cloudflare/src/control.ts:537-543`);
  - `no_channel` would answer with a misleading message (`control/src/api/data-operation-result.ts:73-75`).
- ✔ ADR-0098's `database: 'owned'` lives in the contract artifact (`auth-core/src/contract.ts:99-100`).
- ⚠ ADR-0098 rule 8 says Cloudflare refuses an owned contract, but `provider-cloudflare` has no such refusal.
- ⚠ The checker decides `sqlite` for every Cloudflare config (`packages/check/src/dialect.ts:15-29`).
  `checkBackupPlan` is new since the PR (`rules/platform-migrations.ts:60-90`).
- ⚠ The CLI has no `--database` and no `cloudflare-postgres` entry runtime (`packages/cli/src/index.ts:21-22,237-239`):
  - `db migrate` refuses SQLite (`db.ts:124-130`);
  - `app dev` on Cloudflare runs the bun:sqlite kit (`app-dev.ts:209-225`).

## Work units

### WU1 — Control and runner accept the database field without writing it (S), its own release first

- **Problem.** An older Control cannot parse a snapshot that carries the field (review P2), and the strict runner
  protocol refuses an unknown field.
- **Verify first.** `serializePublished` and the stored publication: check that a Control at N parses a snapshot from
  N+1 and keeps its digest unchanged.
- **Scope.**
  - The snapshot schema accepts `storage: z.literal('postgres').optional()` and nothing writes it.
  - The digest includes it when present.
  - `RunnerApprovedAccess` accepts `storage?: 'postgres'`.
- **Acceptance.**
  - Snapshot parse/digest round-trip tests with and without the field.
  - A test that today's stored snapshots keep the same digest.
  - Released on its own (dev.111) before WU5 starts writing the field.
- **Touch points.** `control/src/approval/snapshot.ts`, `provider-cloudflare/src/runner-protocol.ts`, tests.

### WU2 — the Hyperdrive engine in `@fabrika/db` (M)

- **Problem.** There is no driver that works over Hyperdrive: Bun.SQL does not run in Workers.
- **Verify first.**
  - Lopata's Hyperdrive binding against the test Postgres.
  - That porsager/postgres#1219 is still open at the version we pin.
- **Scope.**
  - Port `db/src/hyperdrive.ts` from #85 (`openHyperdrive`, unprepared statements, the `current_schema()` check failing
    with SQLSTATE `3F000`, parameter and row types matching Bun.SQL).
  - Port the `errors.ts` patch and the test driver switch `FABRIKA_TEST_POSTGRES_DRIVER=postgres-js` in `testing.ts`.
  - Pin postgres.js exactly.
  - The client limit is **3**, not 5 (review P3), with the reason in a comment.
- **Acceptance.**
  - `hyperdrive.test.ts` on real Postgres.
  - The `packages/db` suite and the app job/lease suites pass with `FABRIKA_TEST_POSTGRES_DRIVER=postgres-js`.
  - **A CI job with PgBouncer in transaction mode in front of the CI Postgres** runs `hyperdrive.test.ts` and the
    lease/cancel suites (review P2). It covers `set_config(..., true)`, `pg_backend_pid()` in the fence and
    `cancelInFlight`. If cancel by pid cannot work behind the pooler, the cancel path changes here.
- **Touch points.** `packages/db/src/{hyperdrive,errors,testing}.ts`, `packages/db/package.json`,
  `.github/workflows/*`, `scripts/check-ci*`. Backlog 232 is related.

### WU3 — roles, the environment marker, and migrations run by the platform (M)

- **Problem.**
  - The schema and roles are per application, so two environments on one cluster would share a schema (review P2).
  - The runtime role has no default `search_path`, which Hyperdrive requires.
- **Verify first.** Whether `provisionPostgresRoles` + `applyApplicationMigrations` can run from the runner's own
  code over a URL (no checkout code).
- **Scope.**
  - On every migrate, the role default `SET search_path TO app_<id>` (from #85).
  - **The environment marker.** `COMMENT ON SCHEMA app_<id>` carries `<installation>/<app>@<env>`. It is written when
    the schema is created and compared otherwise. A different marker, or an existing schema without one on a
    Cloudflare first deploy, fails closed with `PostgresMigrationError`. This also covers the first-deploy "the
    environment is empty" check for Postgres.
  - An entry point through which the deployer runs the bundle's migration files without the checkout.
- **Acceptance.** `application-postgres-roles` tests:
  - marker written;
  - marker matches;
  - a foreign marker is refused;
  - an existing unmarked schema is refused on a first deploy;
  - the role's `search_path` takes effect over a new connection.
- **Touch points.** `packages/platform-node/src/application-postgres-{roles,migrations}.ts`.

### WU4 — the runtime: the `cloudflare-postgres` entry, Worker and job object (L)

- **Problem.** The application boots only over the object's SQLite.
- **Verify first.** For relays and private services, find out whether they touch the object's SQLite (D4).
- **Scope.**
  - `@fabrika/app/cloudflare-postgres`.
    - The Worker takes main's statics, relays, `recordRequestId` and `redirect: 'manual'`.
    - Each request gets its own client from `FABRIKA_DATABASE`, which ends after `waitUntil`.
  - The job object (`FabrikaJobObject` as `FabrikaApplication`, with the dynamic object name from the environment):
    alarm lowering, wake notice and tick, ported from #85.
  - `kickRuns: 'scheduler'` in `BootOptions`.
  - The new boot options: `approvedContract`, `services` per D4, and file retention.
  - The generated entry gets the contract module and the service classes.
  - Ops are refused (D3).
- **Acceptance.**
  - The `cloudflare-postgres-adapter` and `-runtime` suites in Lopata against real Postgres.
  - `generated-entry` and `cloudflare-bundle` cover the new entry.
  - SQLite entries stay byte-identical.
- **Touch points.** `packages/app/src/{cloudflare-postgres.ts,cloudflare/postgres-*.ts,build.ts,cloudflare/names.ts,implement/boot.ts}`.

### WU5 — deploy: provisioning, Hyperdrive config, binding, release gate (L)

- **Problem.** The deployer can neither provision a database nor bind one.
- **Verify first.**
  - The Hyperdrive REST shapes (list, POST, PUT, `caching.disabled`) and the token permission name, against the live
    account (WU8 early).
  - That wrangler accepts `hyperdrive` and `placement`.
- **Scope.**
  - The build copies `db/migrations/*.sql` into the bundle like D1's.
  - A `provision-database` step between `provision-resources` and `deploy-worker`:
    1. Run the bundle's migrations from the runner's own code (WU3). The provisioning URL never reaches the sandbox
       or the checkout.
    2. Create or PUT the Hyperdrive config `<env>-<app>-database` through `cloudflareResult`, with caching disabled
       and read back.
  - The order follows review P3: the PUT first with a new password, then rotate it in the role. Alternatively, a
    failed PUT keeps the old password unchanged. Either way, the order never leaves Hyperdrive with a dead password.
  - Platform-owned additions after `rebuildApplicationWorker`: the `FABRIKA_DATABASE` binding and Smart Placement.
    bounds admits them only in exactly that form.
  - **The gate** `postgres-gate.ts` with `POSTGRES_DATABASE_SINCE` set to the release that ships WU2–WU6. It is
    untagged, and its markers are asserted by `release:validate` (`assertReleaseGate`). That fixes the review blocker.
  - The provisioning URL is refused by value under any other secret, var or Worker var.
  - `CLOUDFLARE_API_TOKEN` is refused in `pipeline.secrets`/`vars`, local path included.
  - `environment-remains` lists Hyperdrive configs.
  - A Cloudflare `owned` contract is refused (ADR-0098 rule 8, missing today).
- **Acceptance.**
  - `postgres-deploy.test.ts` and `database.test.ts` (step order, envelope errors without bodies, caching read-back,
    the refusals).
  - A `release:validate` test that refuses the gate at an already-tagged release.
  - SQLite plans are unchanged.
- **Touch points.** `packages/provider-cloudflare/src/{provider,plan,bounds,isolated-build,isolated-deploy,build-manifest,database,postgres-gate,command,environment-remains}.ts`, `scripts/release.ts`.

### WU6 — Control, checker, CLI (L)

- **Scope.**
  - Control:
    - records `storage: 'postgres'` from a static read of `fabrika.config.ts` and passes it to the runner;
    - takes the dialect per environment from the snapshot, not `applicationDialect`;
    - `validateAccess` refuses a release below the gate, a config other than the root one, and a change after the
      first publication;
    - for a Postgres environment, sets `opsChannel`/`dataOperations`/`migrationBookmark` false. Data views,
      maintenance, backups, restore and import answer `not_served` with their own wording. Relocation of the R2
      bucket stays allowed;
    - the approval page carries the `application.database` line and the backup line per D5.
  - Checker:
    - `applicationTarget` with `unreadable`/`unsettled` (from #85);
    - the Postgres rules for a Postgres config;
    - `cloudflare-scan` and `cloudflare-job-segment` stay;
    - SQLite rules and `checkBackupPlan` drop out;
    - new rule `cloudflare-database`.
  - CLI:
    - `fabrika app build --database=postgres` (the handshake with the deployer);
    - `db migrate`/`codegen` over Postgres for such an application;
    - `app dev` uses `TEST_POSTGRES_URL`.
- **Acceptance.**
  - `approval-database`, `run-lifecycle`, `data-operations` tests;
  - checker `dialect`/`cloudflare` tests;
  - CLI `index`/`db-cloudflare`/`app-dev-cloudflare` tests.
  - SQLite environments' snapshots and digests are byte-identical.
- **Touch points.** `packages/control/src/{approval/*,data-operations.ts,run-lifecycle.ts,api/data-operation-result.ts,control-rpc.ts}`,
  `packages/provider-cloudflare/src/control.ts`, `packages/check/src/{dialect,check,finding,rules/cloudflare}.ts`,
  `packages/cli/src/{index,db,app-dev,config-database}.ts`, `packages/provider-contract/src/app-cli.ts`.

### WU7 — documentation (S)

- **Scope.**
  - ADR-0065 §10, rewritten in place.
  - A Hyperdrive section in `docs/reference/cloudflare-platform.md`, with the token permission and what the operator
    supplies.
  - `application-runtime.md` and the package CLAUDE.md files.
  - Release notes: the two-step rollout, the `CLOUDFLARE_API_TOKEN` refusal (it affects every Cloudflare
    application), and that a removed environment's Hyperdrive config stays behind.
- **Acceptance.** `docs/CLAUDE.md` rules; links resolve.

### WU8 — live end to end (M)

- **Scope.**
  - `FABRIKA_LIVE_CF_*` + `FABRIKA_LIVE_HYPERDRIVE_POSTGRES_URL`.
  - A live test that deploys a fixture application on Postgres to a throwaway environment and verifies the items
    #85 left unverified:
    - `search_path` through Hyperdrive across pool resets;
    - a transaction over several awaits;
    - `set_config` and the lease fence;
    - `cancelInFlight`;
    - the REST shapes;
    - Smart Placement;
    - runner → Postgres over TLS;
    - `CREATEROLE` at the chosen provider.
  - Measure per-request client latency and the cost of the per-minute wake (review P3).
  - The test then cleans up after itself.
- **Acceptance.** The live test passes against the supplied account. The numbers go in the run log and in the reference.

## Out of scope (explicit)

- MySQL.
- Fabrika provisioning the Postgres cluster itself.
- Moving an environment between SQLite and Postgres.
- Postgres backups, export, import, restore, Data Studio and the maintenance barrier. The cluster is the operator's
  (D5).
- Several environments on one schema. The marker refuses it.
- Deleting the Hyperdrive config when an environment is removed (→ backlog).
- Hyperdrive caching, read replicas, Tunnel/VPC.
- Platform services over Hyperdrive (ADR-0065 §8 stays).
- Rotating the provisioning credential.
- Dev sandboxes with a schema per workspace (backlog 271).

## Decisions

- **D1 — migrations are run by the deployer as data, not by checkout code.** This keeps ADR-0086 unchanged and keeps
  the provisioning URL away from the checkout (review P3, backlog 86). The alternative, a sandbox step with network
  and the URL, would require amending ADR-0086.
- **D2 — the review's blocker is fixed with a gate module asserted by `release:validate`.** The gate names an
  untagged release that contains the code. The built entry is not inspected, because it comes from the untrusted
  sandbox. The trusted guard is the platform-owned binding together with the gate.
- **D3 — a Postgres environment has no ops channel.** Control and the deployer skip it per environment, not per
  provider. Migrations run in `provision-database` before `deploy-worker`, as on Zerops.
- **D4 — relays and private services** _(accepted 2026-12-23; WU4 verifies the relay half)_. Relays are supported if they do not
  touch the object's SQLite. Private services are refused on Postgres in the first version.
- **D5 — backups before a destructive migration** _(accepted 2026-12-23)_:
  - The approval page of a Postgres environment says that backups are the cluster operator's.
  - A data-changing migration on a protected environment needs the same explicit approval as on Zerops.
- **D6 — the snapshot field is `storage`, not `database`,** so it does not collide with the artifact's
  `database: 'owned'`. The author writes `database: { kind: 'postgres', provisioningSecret }` in `defineApp`. The two
  fields stay independent, and `owned` on Cloudflare is refused.
- **D7 — the rollout takes two releases:**
  - N (WU1) introduces the tolerant parser;
  - N+1 (WU2–WU6) brings the feature and the gate.

## Sequencing

| Step | WU                                      | Parallel with            |
| ---- | --------------------------------------- | ------------------------ |
| 1    | WU1 → its own PR, release N             | WU2, WU3, WU8 REST check |
| 2    | WU2, WU3                                | each other               |
| 3    | WU4 (needs WU2), WU5 (needs WU3)        | WU6                      |
| 4    | WU6                                     | WU7                      |
| 5    | WU8 full run, then PR, then release N+1 |                          |

#85 closes with a link to the new PR once WU5 lands.

## Run log

- **WU1 (2026-12-23).** Landed as planned: the snapshot schema, `ProviderApprovedAccess` and the strict
  `RunnerApprovedAccess` accept an optional `storage: 'postgres'`, and nothing writes it. The digest appends
  `storage:postgres` only when present, after the existing optional parts; a test pins a literal digest checked against
  the code before the change. `serializePublished` keeps the field, because the publication is the baseline later plans
  digest. Beyond the plan, Control's `approvedAccess` and the Cloudflare `runnerApprovedAccess` pass it through, so a
  runner older than the field refuses a Postgres job instead of deploying it onto SQLite.

### WU3 (2026-12-23, branch `hd/wu3`)

Done in `packages/platform-node`. Verify first: yes, `provisionPostgresRoles` and the application migration runner run
from platform code over a URL; nothing in them needs the checkout. The API WU5 builds on, all exported from
`@fabrika/platform-node`:

```ts
interface ApplicationDatabaseEnvironment { readonly installation?: string; readonly app: string; readonly environment: string }
interface ApplicationRuntimeCredential { readonly host: string; readonly port: number; readonly database: string; readonly user: string; readonly password: string }
interface ProvisionApplicationDatabaseInput {
	readonly provisioningUrl: string
	readonly appId: string
	readonly environment: ApplicationDatabaseEnvironment
	readonly firstProvisioning: boolean
	readonly migrationsDirectory: string // the bundle's copy of db/migrations; *.sql regular files, no link followed
	readonly framework?: { readonly bundle: string; readonly migrations: readonly PostgresMigration[] }
	readonly runtimePassword: 'reset' | 'keep'
	readonly advisoryLockTimeoutMs?: number
}
interface ProvisionedApplicationDatabase {
	readonly schema: string // app_<id>
	readonly applied: readonly string[] // `bundle/name`, in order
	readonly runtime: ApplicationRuntimeCredential // derived; never log
	readonly runtimePasswordCurrent: boolean // the runtime role logs in with runtime.password now
}
function provisionApplicationDatabase(input: ProvisionApplicationDatabaseInput): Promise<ProvisionedApplicationDatabase>
function setApplicationRuntimePassword(provisioningUrl: string, appId: string, options?: { readonly advisoryLockTimeoutMs?: number }): Promise<void>
function applicationRuntimeCredential(provisioningUrl: string, appId: string): ApplicationRuntimeCredential
function readApplicationMigrationFiles(directory: string): PostgresMigration[]
function environmentMarker(identity: ApplicationDatabaseEnvironment): string // `<installation>/<app>@<environment>` or `<app>@<environment>`
// lower level, for callers that hold their own session:
interface PostgresRoleProvisioningOptions {
	readonly environment?: { readonly marker: string; readonly first: boolean }
	readonly runtimePassword?: 'reset' | 'keep' // default 'reset'
}
provisionPostgresRoles(admin, provisioningUrl, roles, lock, options?: PostgresRoleProvisioningOptions): Promise<void>
PostgresApplicationMigrations.migrate(provisioningUrl, migrations?, options?: PostgresRoleProvisioningOptions): Promise<string[]>
```

- Every migrate resets both roles' defaults (role-wide and `IN DATABASE`) and sets the runtime role's
  `search_path TO app_<id>`, in one transaction (#85's change). Zerops callers pass no options and behave as before,
  apart from that default, which their per-connection `search_path` overrides.
- The marker is checked before either role is touched, and written by the owner in the transaction that creates the
  schema. An unmarked schema is refused on a first provisioning, and marked on a later one. A comment that is not this
  environment's marker is refused as foreign.
- An absent migrations directory reads as no files, and the plan refuses an empty `app` bundle. Where the framework's
  migrations come from (the platform's `@fabrika/db/migrations` or a copy in the bundle at the application's own
  release) is WU5's call; `readPostgresMigrationBundle` or `readApplicationMigrationFiles` reads a copy.
- Password order (review P3). The derived password changes only when the provisioning password changes, so
  `runtimePasswordCurrent` is true on every ordinary deploy and the Hyperdrive PUT carries the password the role already
  has. When it is false, the caller chooses the order: PUT first, then `setApplicationRuntimePassword`; or set first and
  accept the window. **Open for WU5/WU8:** if Hyperdrive validates the origin on PUT, "PUT first" fails while the role
  still has its old password. Then the safe sequence is to refuse the deploy with a message naming the rotation, since
  rotating the provisioning credential is out of scope.
- Tests: `bun test packages/platform-node` with `FABRIKA_TEST_POSTGRES_URL`: 463 pass, 26 skip (S3, Azurite, TLS
  server half), 0 fail. The role suite (44 tests) runs each new case under a superuser and under a CREATEROLE role.

### WU2 — the Hyperdrive engine (2026-12-23)

- **Landed.**
  - `@fabrika/db/hyperdrive`: `openHyperdrive`, `HYPERDRIVE_CLIENT_OPTIONS` and `HYPERDRIVE_CLIENT_MAX = 3`, ported from
    #85. The comment says why 3: a Worker invocation holds at most six connections, shared with its other outbound calls.
  - `databaseError` reads a postgres.js `PostgresError`'s `code`.
  - The test kit's `FABRIKA_TEST_POSTGRES_DRIVER=postgres-js` (`openTestPostgres`, and the runtime role of
    `testDatabase`) and `FABRIKA_TEST_POSTGRES_POOLER=host:port`.
  - `test:postgres-js` (in `test:isolated`, CI shard 4) runs `packages/db` and the app's jobs, orm-dispatch,
    mutation-kick, claim-rearm, queue-job and process-schedule suites over postgres.js.
  - `test:pooler` (`scripts/test-pooler.ts`, CI shard 3) starts PgBouncer 1.26.2 in transaction mode with docker in
    front of the shard's Postgres and runs `hyperdrive.test.ts`, `job-leases`, `job-wakes`, `request-receipts` and the
    app's jobs, claim-rearm, mutation-kick and queue-job suites through it.
- **Deviations.**
  - postgres.js is pinned at 3.4.11, not 3.4.9: two later fixes, and porsager/postgres#1219 still reproduces there
    (`reserve()` with `fetch_types: false` never resolves), so the `fetch_types` workaround stays.
  - Bun 1.5 changed what the engine must match, and #85's probes caught both:
    - a JS integer goes as `int8` up to ±(2^53 − 1), not ±2^51;
    - every built-in array (`uuid[]`, ranges, `tsvector[]`, `regclass[]`) is decoded to an array of element texts.
  - Today's provisioning sets no role default `search_path` (that is WU3). Until it does:
    - `hyperdrive.test.ts` sets it itself;
    - the test kit sets it in postgres-js mode.
  - The pooler is a step of the test job, not a job of its own: it reuses the shard's Postgres.
- **The lease fence and cancel hold behind the pooler unchanged.**
  - `pg_backend_pid()` and `transaction_timestamp()` are read inside the fenced transaction, which keeps its server
    connection to its end.
  - The cancel is `pg_cancel_backend` as a statement on another connection of the same role, matched by pid and
    `xact_start`. The protocol cancel is not used.
  - `hyperdrive.test.ts` now asserts that the blocked statement stops waiting on its lock before the lock is released.
    With the pid deliberately wrong, the case fails.
  - `set_config(..., true)` leaves no setting on any pooled connection afterwards.
- **Measured about the pooler.**
  - PgBouncer carries a startup `search_path` between server connections only on PostgreSQL 18, which reports it:
    - with `track_extra_parameters = search_path`, a concurrent probe with two `search_path`s got the wrong one 167
      times in 300 on 17 and 0 times on 18;
    - so `test:pooler` runs only `hyperdrive.test.ts` on 17 (the nightly major) and every listed suite on 18.

    The engine itself never sends one, as Hyperdrive accepts none.
  - A changed role default reaches a pooled connection only when the pooler logs in anew. With tracking on, PgBouncer
    gave a new server connection the tracked schema instead of the role default, so the wrong-default case connects
    directly.
  - `mutation-kick` on Bun.SQL peaks near 100 server connections. Next to a PgBouncer keeping idle connections, the local
    Postgres 17 (`max_connections` 100) refused one with 53300. So the pooler closes idle server connections after 5 s.
- **Results.**
  - Direct:
    - `bun test packages/db` with the six app suites: 1649 pass, 5 skip (the SQLite variants of Postgres-only cases),
      0 fail, under both drivers, on PostgreSQL 17;
    - `test:postgres-js`: the same counts on 18.
  - Through PgBouncer:
    - `test:pooler`: 194 pass, 0 fail, 0 skip on 18;
    - on 17, 67 pass (`hyperdrive.test.ts` only).

### WU4 — the runtime (2026-12-23, branch `hd/wu4`)

- **Landed** in `packages/app`.
  - `@fabrika/app/cloudflare-postgres` (`package.json` exports `"./cloudflare-postgres"`; `postgres` 3.4.11 is an exact
    runtime dependency). `createPostgresContractWorker(load, { approvedContract })` is the Worker and `export class
    FabrikaJobObject` the job object, both in `src/cloudflare-postgres.ts`. What they share is in
    `src/cloudflare/postgres-runtime.ts`: the isolate's boot, the per-event client and the wake notice.
  - The Worker:
    - records the request id;
    - refuses ops (`opsRefusal`, D3);
    - serves statics and links from the bundled artifact before it loads the application;
    - boots the application once per isolate, with a doubling backoff after a failed boot, reported once per streak;
    - serves every other request on a postgres.js client of its own (`max: HYPERDRIVE_CLIENT_MAX`,
      `HYPERDRIVE_CLIENT_OPTIONS`), which ends after the request's `waitUntil` work settled;
    - rebuilds the request from its parts with the proxy secret set, `X-Fabrika-Tick` and `X-Fabrika-Relay-Step`
      dropped, and `redirect: 'manual'`.

    Its first request per isolate sends the job object a wake due now when the contract has jobs. A request whose
    writes left a wake tells the object afterwards.
  - The job object implements alarm lowering (`#lower`, `#firing`), the wake notice (`POST /__fabrika/wake`,
    `X-Fabrika-Wake-Delay`), the tick that takes leases and runs due jobs, re-arming at most 60 s ahead while the
    contract has jobs, and a retry 30 s after an error. It never throws, compares the proxy secret's digest in
    constant time, and answers 404 to anything else; ops are refused.
  - Shared with the SQLite Worker, moved out of `cloudflare.ts` unchanged into `src/cloudflare/worker.ts`:
    `proxySecretOf`, `applicationObjects`, `applicationObject` (object name from `FABRIKA_APPLICATION_OBJECT(S)`, with
    `application` when neither is set, plus the location hint), `selectionOf`, `staticsOf`, `staticWarnings`.
    `application.ts` now exports `globalRejectionEvents`, `logBootFailure`, `runScheduled` and `BOOT_RETRY_*`.
  - `BootOptions.kickRuns: 'inline' | 'scheduler'` (default `inline`) and `BootOptions.servicesRefused` (the problem
    text that replaces the generic one when a contract declares a service and no binding is given).
  - `EntryRuntime` gains `'cloudflare-postgres'`. `generatedEntry('cloudflare-postgres')` imports `approvedContract`,
    exports `FabrikaJobObject as FabrikaApplication` and `FabrikaService`/`FabrikaServiceEgress` (from
    `serviceClasses`, because the platform binds the class unconditionally), calls `markProductionProcess()`, then
    `createPostgresContractWorker`. `writeGeneratedEntry(root, 'cloudflare-postgres')` writes the entry and
    `fabrika/contract.generated.ts`, and no migrations module. The Bun and SQLite entries are byte-identical; a test
    pins their sha256.
- **For WU6 (CLI).** Call `writeCloudflarePostgresEntry(root)` (or `writeGeneratedEntry(root, 'cloudflare-postgres')`)
  from `@fabrika/app/build` for `fabrika app build --provider=cloudflare --database=postgres`.
- **For WU5 (deploy).** The binding name is exported as `CLOUDFLARE_DATABASE_BINDING = 'FABRIKA_DATABASE'` from
  `@fabrika/app/build` (`src/cloudflare/names.ts`); the provider can import it instead of its local copy. The Worker and
  the object need:
  - the Hyperdrive binding `FABRIKA_DATABASE`, whose `connectionString` is the runtime role's;
  - the Durable Object binding `FABRIKA_APPLICATION` → class `FabrikaApplication`, under the existing `v0001`
    `new_sqlite_classes` migration. The object stores nothing; its alarm is all it uses;
  - `FABRIKA_SERVICE`/`FabrikaService` as today;
  - `FABRIKA_FILES` (R2), `IAM`, `ASSETS`;
  - `FABRIKA_PROXY_SECRET`, `FABRIKA_IAM_APP_ID` (`<app>@<env>`; the schema is `app_<app>`, so provisioning must use the
    app part as `appId`), `FABRIKA_CONTRACT_DIGEST`, the workload keys, and optionally `FABRIKA_FILE_RETENTION_DAYS`.
    Without `FABRIKA_APPLICATION_OBJECT(S)`, which a Postgres environment gets none of, the job object is `application`;
  - the cron trigger for the repair tick, as on SQLite.

  The Worker bundle needs postgres.js resolved under the `workerd` condition (wrangler does this) and `nodejs_compat`.
- **Relays (D4): supported.** A relay touches no SQLite on Postgres. The Worker boots with `servesRelays: true` and
  runs the relay and its steps itself, as Bun does; no step call crosses to the object. Private services are refused at
  boot with their own message (`servicesRefused`), failing closed.
- **Verified beyond the plan, in real workerd.** `wrangler deploy --dry-run` (4.170) accepts the `hyperdrive` and
  `placement: { mode: 'smart' }` keys and bundles the generated entry. Under `wrangler dev` (workerd, local Hyperdrive
  against Postgres 18 provisioned by `provisionApplicationDatabase`), a public procedure read through `ctx.db` and a
  relay step wrote through the Worker, and the job object's first alarm ran the startup repair (cron wakes and leases
  written). The throwaway setup was not committed.
- **Deviations.**
  - The fixture's application id comes from the clock and the pid, not `crypto.randomUUID()`, because workerd refuses
    randomness at a module's top level. The new bundle test caught this when it loaded the fixture in workerd.
  - The SQLite `staticWarnings` takes the fallback noun as an argument; the SQLite texts are unchanged.
  - `cloudflare-postgres-adapter.test.ts` also runs in `test:lopata`, as it uses Lopata's R2, and is excluded from
    `test:unit`.
- **Open.**
  - If `FABRIKA_APPLICATION_OBJECT` ever changes for a Postgres environment, the old object keeps re-arming every
    minute. Leases fence the runs, so this only costs wakes. Nothing changes the name today (no relocation on Postgres).
  - The cost of the per-minute wake is for WU8 to measure.
- **Tests** (`FABRIKA_TEST_POSTGRES_URL` on PostgreSQL 18):
  - `cloudflare-postgres-adapter` 17 pass;
  - `cloudflare-postgres-runtime` (Lopata) 4 pass;
  - `test:lopata` 170 pass, 0 fail;
  - `cloudflare-bundle` 7 pass;
  - `generated-entry` 15 pass;
  - `mutation-kick` 28 pass under Bun.SQL, and the new scheduler case also under postgres.js;
  - `services` 8 pass;
  - `bun test packages/app` without the React and Lopata suites: 2741 pass, 8 skip, 0 fail;
  - `test:postgres-js`: 1650 pass, 5 skip, 0 fail.
