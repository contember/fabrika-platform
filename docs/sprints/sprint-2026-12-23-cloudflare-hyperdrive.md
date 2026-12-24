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
  - _Superseded — see Run log (rounds 1 and 2): the release also carries `provisioningSecret` (outside the digest),
    refuses to deploy a Postgres environment, and Control refuses a candidate whose storage differs from the published
    one (`assertStorageKept`)._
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
  - _Superseded — see Run log (round 1): on Cloudflare the roles are per environment, `mig_<id>_<hash>` and
    `dml_<id>_<hash>` (`environmentDatabaseRoles`); the schema stays `app_<id>`._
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
  - _Superseded — see Run log (WU5, round 1, round 3): the config is `<prefix><env>-<app>-database`; with a config in
    place the role keeps its password (`keep`), and a rotated provisioning credential is refused before any migration
    or password write. Rotation is unsupported (backlog 328)._ _Superseded again — see Run log (Credential rotation
    (328)): a changed credential is a rotation between two runtime slots._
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
    - _Superseded — see Run log (WU6): they answer 409 `operator_database`, and files relocation is refused too._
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
- _Superseded — see Run log (Integration, round 4): `hyperdrive.live.test.ts` exists, but the live run against an
  account is still pending._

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

### WU5 (2026-12-23, branch `hd/wu5`)

Done in `packages/provider-cloudflare` and `scripts/release.ts`.

- **Build half.** For a job whose approved access says `storage: 'postgres'` the build copies the application's
  `db/migrations/*.sql` (top level, regular files) to `postgres/app/` and writes the framework's
  `FRAMEWORK_MIGRATIONS` to `postgres/framework/`, both beside the application directory, never in it
  (`src/postgres-bundle.ts`, layout in `build-manifest.ts`). The framework's migrations come from the `@fabrika/db` that
  the application's own `@fabrika/app` resolves, at the application's pin (ADR-0062), imported in the sandbox and
  checked as data. The manifest records `database: { kind, provisioningSecret, migrations: { app, framework } }`. The
  check step passes `--database=postgres` to `fabrika app build` only for such a job. A mismatch between the approved
  storage and the config's `database` is refused in both directions, in the build and again in the deploy.
- **`provision-database`** (`src/provision-database.ts`), after `provision-resources`, before any D1 `migrate` and
  `deploy-worker`. It reads the provisioning URL by the name `database.provisioningSecret` from the run's values
  (`CloudflareDeployRun.databaseProvisioningUrl`, set by `deploySource`), refuses a deploy without it before any step,
  checks the copied files against the manifest's lists, and calls `provisionApplicationDatabase` (loaded with a dynamic
  import, so nothing else of the deployer loads Bun.SQL). The schema marker's installation is the host of
  `FABRIKA_IAM_ISSUER`. `firstProvisioning` is "no Hyperdrive config of that name exists".
- **Password order.** No config yet: `runtimePassword: 'reset'`, then POST. A config exists: `keep`, then PUT with the
  password the role already has. When `runtimePasswordCurrent` is false (the provisioning credential was rotated), the
  deploy is refused after the migrations and before any write, so both sides keep the old, working password. This
  settles WU3's open item 1 without depending on whether Hyperdrive validates the origin on PUT.
- **Hyperdrive config** `<prefix><env>-<app>-database` (`src/database.ts`): list, POST or PUT by id with
  `caching: { disabled: true }`, then a GET read-back that must show caching disabled. Errors carry the HTTP status
  and Cloudflare error codes only (`cloudflareEnvelope`'s new `codesOnly`). The composition writes
  `hyperdrive: [{ binding: 'FABRIKA_DATABASE', id: '0'×32 }]` and `placement: { mode: 'smart' }` into the application
  Worker; `provision-database` rewrites the generated application config with the real id, and `deploy-worker`
  refuses a non-dry run without it. `bounds.ts` admits `hyperdrive`/`placement` only in exactly that form on the
  application Worker of a Postgres environment; the manifest's `WORKER_OPTIONS` and `BUILD_RESOURCE_KINDS` stay
  closed. oblaka 0.0.23 passes both raw `Config` keys through (`resource-processor.ts` spreads the Worker's options).
- **Gate.** `POSTGRES_DATABASE_SINCE = '0.9.0-dev.112'` (source version is dev.110; WU1 ships as dev.111) in the
  import-free `src/postgres-gate.ts`, `servesPostgresDatabase` in `contract-support.ts`. The deploy refuses a Postgres
  job below it or without a named release. `release:validate` asserts it with `assertPostgresGate` and the markers
  the coordinator fixed, **which WU4 must ship**:
  `packages/app/package.json` containing `"./cloudflare-postgres"`, and `packages/app/src/cloudflare-postgres.ts`
  containing `export class FabrikaJobObject`. `scripts/__tests__/release.test.ts` covers a release at or above the gate
  without them, a dropped marker, a gate naming a release tagged without them (the review blocker), and this checkout.
- **Refusals.** The provisioning secret's name in `pipeline.secrets`/`vars`, a Worker var or binding; its value, or its
  password raw or percent-decoded (exact, or as a substring from 16 characters), under any other secret, var or Worker
  var. `CLOUDFLARE_API_TOKEN` in `pipeline.secrets`/`vars` for every application deploy, the local one included,
  before the declared values are read. An `owned` contract on every Cloudflare application deploy (ADR-0098 rule 8). A
  private service beside Postgres (D4). An authored `hyperdrive`/`placement`.
- **D3.** A Postgres environment gets no ops row.
- **`environment-remains`** also lists Hyperdrive configs. A 403 there reads as none: the config holds no data, and a
  token that cannot read Hyperdrive cannot write a config through a deploy either; every other failure is no answer.
- **Dependencies.** `provider-cloudflare` → `@fabrika/platform-node` and `@fabrika/db` (both already in the runner
  image's workspace), with tsconfig references. Control's `./runner` graph reaches `database.ts` only, which imports
  neither.
- **Tests.** `database.test.ts`, `postgres-deploy.test.ts`, `postgres-isolated.test.ts` (fakes), and
  `provision-database.postgres.test.ts` against real Postgres: first provisioning with the marker and the role's
  `search_path`, a later PUT that still logs in, a rotated credential refused with the old config still logging in, a
  foreign marker refused before any Hyperdrive write.

**WU8 must verify live:** the Hyperdrive REST shapes (list paging and `result_info`, POST and PUT bodies, whether a PUT
needs the whole body including the password, the GET read-back showing `caching.disabled`, the error codes); whether
create/PUT validates the origin connection; the token permission name (Hyperdrive Edit) and that a token without it
answers 403 on the list; that the pinned wrangler accepts the `hyperdrive` entry and `placement: { mode: 'smart' }` from
`wrangler.jsonc` with `--no-bundle`; that an all-zero id is never needed live (only dry runs carry it).

**Deviations.** `servesPostgresDatabase` sits in `contract-support.ts`, which WU6 may also touch. The binding name
`FABRIKA_DATABASE` is defined in `src/database.ts` (`CLOUDFLARE_DATABASE_BINDING`) until WU4's `@fabrika/app/build`
exports one. The installation in the marker is the IAM issuer's host, so a local deploy without the issuer writes a
different marker than the runner and is refused on that schema. No package CLAUDE.md was updated (WU7).

- **WU6 (2026-12-23).** Landed: the authoring field, the checker's read and rules, Control's snapshot, refusals and
  data-operation answers, and the CLI handshake. What WU4 and WU5 build on:
  - **Authoring.** `database?: { kind: 'postgres'; provisioningSecret: string }` on the Cloudflare `defineApp`
    (`CloudflareAppConfig.database`, absent on SQLite). `configDatabase(value, pipeline)` in
    `provider-cloudflare/src/authoring.ts` validates it: exact keys, an upper-case secret name that is no framework
    variable, and not in `pipeline.secrets` or `pipeline.vars`. The deployer reads the loaded config's
    `database.provisioningSecret`; Control can read the same name statically from
    `applicationTarget(files).provisioningSecret` (`@fabrika/check/contract`).
  - **Static read.** `applicationTarget(files)` in `@fabrika/check` answers `{ cloudflare, dialect, provisioningSecret?,
    unreadable?, unsettled? }`. It follows const bindings, a namespace import and spreads of object literals. A
    `database` it cannot read (`unreadable`) is refused by the checker (`cloudflare-database`), by Control
    (`config-unreadable`) and by the CLI. A config it cannot follow (`unsettled`) counts as SQLite, and the CLI loads it
    and refuses a loaded `database` the read did not see.
  - **How the deployer learns the storage.** From the approved access: `RunnerApprovedAccess.storage === 'postgres'`
    (WU1's field, which Control now writes). The snapshot records it only on a provider whose default dialect is SQLite,
    read from the root `fabrika.config.ts`.
  - **Gate.** `packages/provider-cloudflare/src/postgres-gate.ts` exports `POSTGRES_DATABASE_SINCE = '0.9.0-dev.112'`, a
    placeholder that the release sets. It is import-free, and `release:validate` is not wired to it yet (WU5).
    `servesPostgresStorage(release)` is in `contract-support.ts`. Cloudflare `validateAccess` refuses Postgres below the
    gate, Postgres from a config other than the root `fabrika.config.ts`, a storage that differs from the published
    one, and an owned contract on either storage.
  - **CLI handshake.** The entry runtime is `'cloudflare-postgres'` (`@fabrika/app/build`'s `EntryRuntime`). Its writer
    is the stand-in `cloudflarePostgresEntry()`, the SQLite entry under the marker line `CLOUDFLARE_POSTGRES_PENDING`;
    WU4 replaces both. `fabrika app build --database=postgres` writes it. The deployer appends
    `appBuildDatabaseArgument('postgres')` (`@fabrika/provider-contract/app-cli`) to `ENTRY_BUILD_ARGS` (WU5). Without
    the option, a Postgres config is refused with "Upgrade the platform to release <cli version>". With it, a SQLite
    config is refused. `db migrate`/`codegen` and `app dev` treat such an application as Postgres (`FABRIKA_APP_*`,
    `FABRIKA_TEST_POSTGRES_URL`).
  - **Control on Postgres.** `opsChannel`, `dataOperations` and `migrationBookmark` answer false. A data-changing
    migration logs that the operator keeps backups and gets no `backupBeforeMigrations` and no barrier refusal. On a
    protected environment its `migration.deletes-data` closer line waits for a person as on Zerops; the line names the
    operator's backups. The first publication gets one neutral `application.database` line. Data views, content,
    maintenance, restore, import, upload and files relocation answer 409 with `OPERATOR_DATABASE` before any ops
    request. Daily backups skip it through `dataOperations`. SQLite snapshots and digests are unchanged (tested).
  - **Deviations.**
    - Files relocation is refused on Postgres, not "stays allowed": it restricts and opens the environment through
      the ops channel, which a Postgres environment does not have.
    - Owned contracts were refused nowhere on Cloudflare before. They are now refused by the checker on any
      Cloudflare config and by Cloudflare `validateAccess`.
    - A const-bound default export (`const config = defineApp(…); export default config`) now reads as Cloudflare in
      the checker.
    - Control reads the config with this platform's `@fabrika/check`, not the pinned release's reader. That is
      harmless below the gate, which `validateAccess` refuses.
    - The CLI's tsconfig.lib includes `package.json` for the version in the refusal.
  - **Open for WU5.**
    - The deployer must refuse a loaded config whose `database` disagrees with `access.storage` (the `unsettled` case
      Control cannot see).
    - It must refuse an owned contract.
    - It must pass `--database=postgres`.
    - It must wire `POSTGRES_DATABASE_SINCE` into `release:validate`.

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

### Integration (2026-12-23)

- **Seams.**
  - One reader of the config's `database`: the deploy, the build half and the local command call
    `configDatabase(config.database, config.pipeline)` of `src/authoring.ts`; `database.ts`'s copy is gone. The storage
    mismatch refusals stay in both directions, in the build and the deploy, so WU6's `unsettled` case is covered.
  - The secret's name in `pipeline.secrets`/`vars` is refused once, by `configDatabase`;
    `assertProvisioningCredentialKept` keeps Worker vars, bindings and values.
  - `CLOUDFLARE_DATABASE_BINDING` comes from `@fabrika/app/build`. `database.ts` cannot import it, because Control's
    Worker bundles it through `environment-remains`.
  - The check step uses `appBuildDatabaseArgument('postgres')`.
  - No stand-in entry was left: the CLI already called the real `writeGeneratedEntry(root, 'cloudflare-postgres')`.
  - App id: provisioning's `appId` and the marker's app are `run.appId`, and the runtime's schema is `app_<app>` of
    `FABRIKA_IAM_APP_ID`, so both agree. A Postgres Worker gets the binding, Smart Placement, the job object under
    `v0001`, the bucket and the cron trigger, and no object variable or ops row (pinned in `postgres-deploy.test.ts`).
- **New tests.**
  - `packages/cli/src/__tests__/app-build-cloudflare-postgres.test.ts` builds the WU4 fixture with
    `--database=postgres` and bundles the entry for workerd.
  - `hyperdrive.live.test.ts` covers WU8; it skips without the variables.
  - Offline, its build passed `wrangler deploy --dry-run`. Under `wrangler dev` with local Hyperdrive over
    PostgreSQL 18 the probe passed every assertion and the job object wrote its lease (cancel 57014 after 527 ms).
    Local client latency: connect plus first statement 8–17 ms, next statement 0–3 ms.
  - Not run against an account: the REST shapes, origin validation on PUT, the token permission and the per-minute
    wake cost stay for the live run.
- **Docs.** ADR-0065 §10, a Hyperdrive section in `cloudflare-platform.md`, `application-runtime.md`,
  `provider-bundles.md`, `release-process.md`, and the app and provider-cloudflare CLAUDE.md files. Backlog 327–329.
- **Verification.**
  - Format, lint and typecheck: green.
  - `check:ci`: 11312 pass, 113 skip, 9 fail in the main suite; builder 274 pass, 2 fail; the three platform images and
    the runner image fail. Every failure reproduces on a worktree of origin/main or is a 5 s timeout under load:
    - the images fail with exit 132 when emulating amd64 on an arm64 host;
    - `scripts/__tests__/declarations.test.ts`: 2;
    - the builder suite: the same 2 plus the nested 1;
    - `local-stack` `prepare-secrets`: 2;
    - `local-stack` `fixture.test.ts`: timeouts that pass alone on this branch and time out on main.
  - `test:pooler` on PostgreSQL 18: 195 pass, 0 fail.

### Review round 1 (2026-12-23)

- **P1, roles per environment** (`fix(platform-node)`). Postgres roles are the cluster's, so the Cloudflare path now
  names them after the environment: `mig_<id>_<hash>` and `dml_<id>_<hash>`, the hash over the application id and the
  remote environment `<prefix><env>` (`environmentDatabaseRoles`, `ProvisionApplicationDatabaseInput.roleScope`). The
  schema stays `app_<id>`. The scope is the remote environment rather than the marker, because the marker's
  installation is the IAM issuer's host, which may change (P3 below), and renamed roles would orphan the schema. Two
  installations with the same name prefix deploying one environment name into two databases would share roles; that
  case is refused instead: a role of the environment that owns objects or holds privileges in another database
  (`pg_shdepend`) stops the deploy before either role changes. Zerops passes no scope and is unchanged.
- **P2, a rotated credential refused before anything is written.** In `keep` mode `provisionApplicationDatabase` reads
  the marker, the roles' use in other databases and the runtime login first, and answers
  `runtimePasswordCurrent: false` having applied and changed nothing.
- **P2, the provisioning URL and the build** (`fix(control)`). Control records the secret's name beside `storage`
  (`AccessSnapshot.provisioningSecret`, outside the digest) and passes it to the runner. Control refuses a run of an
  environment with a variable of that name; the runner refuses such a job before Git and a Postgres job without the
  name; `buildValuesOf` drops a variable of that name; the executor refuses a config naming another secret. The new
  field ships in the same release as `storage`, which is not tagged yet, so the two-release rollout holds.
- **P2, connections of the job object's alarm** (`fix(app)`). The alarm's event has a work client of two connections
  for job attempts and a client of one for the take, renewals, cancels and finishes, chosen by the request frame's
  fence. A test with four jobs held on a lock past their deadline (virtual job clock) cancels and finishes every one
  while the lock is held; on the single client it times out.
- **P3, the marker's installation.** No stable installation id reaches the deploy (only the name prefix and the IAM
  issuer), so the issuer's host stays. `cloudflare-platform.md` documents the operator's `COMMENT ON SCHEMA` for a
  changed IAM domain and for an environment first deployed locally.
- **P3, `database: 'owned'` on Cloudflare.** The refusal stays. `release-process.md` lists it next to the
  `CLOUDFLARE_API_TOKEN` refusal: a Cloudflare application on SQLite that declares it stops deploying after the upgrade.
- **P3, framework migrations from `node_modules`.** Not redesigned: parity with Zerops, documented in
  `cloudflare-platform.md` and `zerops-platform.md`, and backlog 330 verifies them against the release's checksums.
- **Tests** (PostgreSQL 18):
  - `bun test packages/platform-node`: 468 pass, 26 skip (S3, Azurite, TLS server half), 0 fail; the role suite 49
    pass, among them two databases of one cluster with independent roles and passwords, and a role used in another
    database refused;
  - `bun test packages/provider-cloudflare`: 780 pass, 4 skip (live suites), 0 fail;
  - `bun test packages/runner-container`: 110 pass, 0 fail;
  - `bun run test:lopata`: 171 pass, 0 fail (`cloudflare-postgres-adapter` 18);
  - Control's approval, run-lifecycle and data-operations suites: 1048 pass, 0 fail;
  - `bun run test:pooler`: 195 pass, 0 fail;
  - `scripts/__tests__`: 169 pass, 2 fail (`declarations.test.ts`, the consumer type check; the branch changes nothing it reads, not checked on `main`).

### Review round 2 (2026-12-23)

- **P2, an unparsable provisioning secret name** (`fix(control)`, this branch). Verified: `readStorage` passed any
  string literal the static read found, while the snapshot and the runner job parse only `^[A-Z][A-Z0-9_]{0,127}$`, so
  `db-url` or an upper-case name over 128 characters was published and then failed `parseSnapshot` on every later
  path. `@fabrika/auth-core` now holds the one pattern, `PROVISIONING_SECRET_NAME`, which both parsers use, and
  `isProvisioningSecretName`, which also refuses `FABRIKA_*`. The checker reports any other name as an unreadable
  `database` (rule cloudflare-database), `readStorage` refuses it with `config-unreadable` before anything is stored,
  and `configDatabase` takes the same 128-character limit.
- **P2, a rollback to the storage field release** (`fix(control)` on `feat/control-storage-field`, merged here).
  Verified: that release parsed `storage: 'postgres'` and built the SQLite entry. It now refuses approved access on
  Postgres in the Cloudflare `validateAccess` and in every deploy, dry runs included, and gives such an environment no
  ops channel, data operations or migration bookmark; its runner refuses such a job before the clone
  (`unservedJobStorage`); and Control refuses a candidate whose storage differs from the environment's publication, for
  every provider (`assertStorageKept`). The last one catches what the others cannot: a Control that cannot read the
  config reads no storage from a new commit. In the merge this branch keeps its serving code, drops the two outright
  refusals, and drops the Cloudflare provider's own published-storage check in favour of Control's. The rollback
  behaviour is in `release-process.md` and ADR-0065.
- **P3, the alarm's control connection and kicks** (`fix(app)`, test and comment only). A job attempt's `ctx.kick`
  only records the kick in memory. The wake, `markPending`/`takePending` and the kicked run come after the attempt
  committed and its lease finished, each its own statement outside any attempt, and a failed attempt's kicks are
  dropped. So no attempt's transaction holds a `fabrika_job_kicks` row. The fixture's `stall1` kicks `tally` before its
  insert waits on a lock. A new adapter case holds two such attempts past their deadline and checks four things: no lock
  on the table, the runtime role sets and takes the flag under a 1 s `lock_timeout`, both leases finish while the lock
  holds, and `tally` neither ran nor got a wake.
- **Tests** (PostgreSQL 18):
  - `feat/control-storage-field`: `bun test packages/provider-cloudflare` 717 pass, 3 skip; `packages/runner-container`
    110 pass; Control's approval, run-lifecycle and publish suites 963 pass; 0 fail.
  - This branch:
    - `bun test packages/provider-cloudflare`: 779 pass, 4 skip (live suites);
    - `packages/runner-container`: 110 pass;
    - `packages/check` with `packages/auth-core`: 1236 pass;
    - Control's approval, run-lifecycle, publish and data-operations suites: 1057 pass;
    - `bun run test:lopata`: 172 pass;
    - `bun run test:pooler`: 195 pass;
    - the bundle, generated-entry and CLI Postgres suites: 55 pass;
    - 0 fail everywhere.
  - Format, lint and typecheck are green in both worktrees.

### Review round 3 (2026-12-23)

- **P3, the two-release rollout enforced** (`fix(release)`). Verified: nothing refused a Postgres release whose
  predecessor did not read the storage field. `STORAGE_FIELD_SINCE` (`0.9.0-dev.111`, beside the Postgres gate) names
  the first release, and `release:validate` asserts it like the other gates over `STORAGE_FIELD_MARKERS` (both parsers of
  `storage` and `provisioningSecret`, and Control's `assertStorageKept`, present on both branches). It also refuses the
  gate unless it sorts strictly below `POSTGRES_DATABASE_SINCE`, and refuses a release above the gate while no release is
  tagged at it. Documented in `release-process.md`.
- **P3, a long IAM domain** (`fix(provider-cloudflare)`). Verified: the marker's installation part took 63 characters,
  one DNS label. It now takes a host of up to 253 (`[A-Za-z0-9][A-Za-z0-9._-]{0,252}` in the marker,
  `[A-Za-z0-9][A-Za-z0-9.-]{0,252}` for the issuer's host); application and environment keep 63, so a marker is at most
  381 characters. Tested at 253 and 254, in the deploy and in Postgres (the comment is written whole and compared).
- **P3, the provisioning secret check before publication** (`fix(control)`). Verified: the check ran after
  `publishRunSnapshot`. It now runs in the publication's `validateAccess` on the candidate's access, before
  classification, parking and publication, and stays before the provider for a deploy that publishes nothing.
- **P3, Hyperdrive config ownership** (`fix(provider-cloudflare)`). The deploy's lookup was already unambiguous: only
  the platform writes configs, each under `<prefix><env>-<app>-database`, so `notes-database` writes
  `…-database-database`; a registered deployment sharing the prefix is refused with its Worker name first. A test pins
  the pair. `environmentRemains` was wrong: its prefix ownership gave `notes`' own config `prod-notes-database` to a
  registered `notes-database` and the reverse. It now matches the environment's exact config name.
- **P3, tests and comment** (`test(control)`). An end-to-end case: a published SQLite environment, a commit adding
  `database: { kind: 'postgres', … }`, read statically, refused before publication with the publication and deploys
  unchanged. `compareStorage`'s comment names Control's refusal.
- **Tests** (PostgreSQL 18): `scripts/__tests__/release.test.ts` 59 pass, 1 skip (the pack); the roles suite 52 pass;
  `bun test packages/provider-cloudflare` 782 pass, 4 skip (live suites); Control's approval, run-lifecycle and publish
  suites 976 pass; 0 fail. Format, lint and typecheck are green. Nothing here needs `feat/control-storage-field`.

### Review round 4 (2026-12-23)

- **P2, two job attempts in one alarm deadlocking on shared connections** (`fix(app)`). Verified: a job's `ctx.db`
  read inside its `ctx.transaction` runs on `data.direct()`, a connection of its own, and every attempt shared one
  client of two. Two co-scheduled attempts, each in its transaction, waited on each other; a test with
  `JOB_ATTEMPT_CONNECTIONS = 1` reproduces the stall. Now each job run gets a lazily opened client of
  `JOB_ATTEMPT_CONNECTIONS` (2), ended once the run settled (`PostgresEvent.runAttempt`; a run's in-process retries
  follow one another and share it), the control client keeps `JOB_CONTROL_CONNECTIONS` (1), and an alarm starts
  `JOB_ATTEMPTS_PER_ALARM` (1) run. The other due jobs stay due, so the arm sets the next alarm to now and that
  invocation, with its own six connections, takes the next; a long job holds back none. 1 + 1 × 2 = 3 =
  `HYPERDRIVE_CLIENT_MAX`, which leaves three of the invocation's six to the application's own `fetch`es and bindings
  (a job streaming a `fetch` body into R2 holds two). A request is not exposed: it has no `ctx.transaction`, and its
  invocation and each relay step are one transaction on one connection, so any number queue on three. Tests: two and
  three co-scheduled `nested*` jobs, each held inside its transaction until all are, then reading `ctx.db`, complete;
  the four-stall cancel test fires one alarm per job; a relay running six steps at once on a request's client completes.
- **P3, `fetch_types`' round trip** (`test(provider-cloudflare)`, `docs`). postgres.js not patched. The probe times the
  type query on its own on an open connection and the reservation it is part of; the live suite prints both.
  Locally (`wrangler dev`, local Hyperdrive, PostgreSQL 18): 1–3 ms of a 5–11 ms reservation. Documented in
  `cloudflare-platform.md`; backlog 331.
- **P3, user-defined arrays** (`fix(db)`). Verified, and the premise corrected: Bun.SQL 1.5 (with `prepare: false`, as
  the Bun engine runs) answers an enum array, a domain over one and an array of a domain as their text
  (`{a,NULL,"b c","NULL"}`), not as arrays. So the engine keeps them as text too: on every reservation `keepArraysText`
  replaces each parser postgres.js added from the fetched types (`.array` marked) with the text as it came.
  `HyperdriveClient` carries the client's `options.parsers`. The parity probe against Bun.SQL covers an enum array with
  `NULL` elements and the label `'NULL'`, empty and nested ones, a domain over an enum array and an array of an integer
  domain; a second connection of the same client keeps the text parser.
- **P3, the live suite through workerd** (`test(provider-cloudflare)`). It covered Hyperdrive only through the probe.
  It now also sends a relay request whose step writes and reads, has the alarm run `tally` to `succeeded` (a stand-in
  IAM bundled into the Worker mints the workload tokens), and holds a lock that the fixture's new `overrun` job (5 s
  limit) waits on: the waiting backend is cancelled while the lock still holds, and the lease finishes `failed` with no
  ping committed. Not run against an account (no credentials here); the same steps passed under `wrangler dev` with
  local Hyperdrive over PostgreSQL 18, the job 60 s after its wake (the alarm's refresh).
- **Tests** (PostgreSQL 18): `bun test packages/db` 1566 pass, 5 skip; `bun run test:postgres-js` 1652 pass, 5 skip;
  `bun run test:lopata` 175 pass (`cloudflare-postgres-adapter` 22); `bun run test:pooler` 197 pass; the bundle,
  generated-entry and CLI Postgres suites 24 pass; 0 fail everywhere. Format, lint and typecheck are green.

### Review round 5 (2026-12-23)

- **P2, TLS to the provisioning Postgres** (`fix(platform-node)`). Verified: `PostgresDatabase.connect` passed no `tls`,
  and Bun.SQL 1.5.0 then follows the URL's `sslmode`, so a URL without one connected in plain text. Probed on Bun 1.5.0:
  the URL's `sslmode` is honoured; an explicit `tls` option overrides it (`tls: false` turns TLS off even under
  `sslmode=require`); `tls: 'verify-ca'` and `'verify-full'` still read the URL's `sslrootcert`, and only the latter
  checks the name. `provisioningTls` refuses an absent `sslmode`, `disable`, `allow`, `prefer`, an unknown or repeated
  one, unless the host is loopback, naming the secret only; `provisioningConnector` opens every provisioning connection
  (provisioning role, migration role through `migrate`'s new `connect` option, the runtime login check,
  `setApplicationRuntimePassword`) with the mode as `tls`. Zerops' `fabrika db migrate` unchanged. Tested against a
  PostgreSQL 18 whose `pg_hba` rejects every non-TLS connection: a whole provisioning over `verify-full`, and a connector
  built from `sslmode=require` using TLS on a URL that says `disable`.
- **P3, Hyperdrive's leg to the origin** (`test(provider-cloudflare)`, `docs`). The deploy sends no origin TLS field,
  and none is added: the code has no grounded REST shape for one. `cloudflare-platform.md` records the leg as encrypted
  but not checking the certificate, not verified; the live suite prints the config's `mtls` and refuses a non-TLS mode;
  backlog 332 uploads a CA and writes `verify-full`.
- **P3, provisioning password strength** (`fix(provider-cloudflare)`). A password under 20 characters is refused by the
  secret's name before Cloudflare or the database is reached, on the Cloudflare path only. The live suite's probe Worker
  compares its binding's credential fields with the derived runtime password by SHA-256 and expects no match.
- **P3, the recovery advice** (`fix(provider-cloudflare)`). The refusal names both causes and both recoveries;
  `cloudflare-platform.md` documents resetting `dml_…` to the derived value and deleting the config, and that a role may
  always change its own password. Tested on PostgreSQL 18: the runtime role changes its own password, the next deploy
  is refused, the config is deleted, and the deploy after it provisions as the first time, keeps the schema's rows,
  creates a config that logs in, and the one after that keeps the password again.
- **P3, checks before the irreversible migration** (`fix(provider-cloudflare)`). `assertDeployable` (generated configs,
  declared buckets, foreign references, prebuilt configs, the secrets' Worker, literal assets except the SPA directory
  `deploy-worker` stages) runs at the start of `provision-database` and again in `deploy-worker`; SQLite plans are
  byte-identical. Test: a symlink in the assets directory fails `provision-database` with no provisioning and no
  Hyperdrive write.
- **Minor, the Postgres gate** (`fix(release)`). `assertPostgresGate` refuses a release above the gate while the gate is
  untagged, as the storage field gate does.
- **Tests** (PostgreSQL 18, and a TLS-only PostgreSQL 18 for the server half): `bun test packages/platform-node` 483
  pass, 20 skip (S3, Azurite), the roles suite 52 pass and `postgres-tls` 14 pass; `bun test packages/provider-cloudflare`
  786 pass, 4 skip (live suites), `provision-database.postgres` 6 pass; `packages/runner-container` 110 pass;
  `scripts/__tests__/release.test.ts` 60 pass, 1 skip (the pack); `bun run test:lopata` 175 pass; 0 fail everywhere.
  Format, lint and typecheck are green.

### Review round 6 (2026-12-23)

- **P2, suspension of a Postgres environment** (`fix(control)`). Verified: Cloudflare suspension went `suspendObject` →
  `startMaintenance` → `inspect` → `no_channel`, so the 409 told the operator to add a domain and redeploy. Honouring it
  was considered and not taken in this PR: Control can write to the environment's bucket with the account token's S3
  credentials (`createR2S3Client`) and the Worker has `FABRIKA_FILES`, but suspension's contract is a close the object
  acknowledges, and a per-isolate cached R2 read can acknowledge nothing; it also needs the fail-open/closed choice, the
  job object's half and a release gate. So Control refuses it up front (`OPERATOR_DATABASE_SUSPENSION`), before anything
  is recorded and when a request for it is made, naming route or custom domain removal and `ALTER ROLE dml_… NOLOGIN`.
  `cloudflare-platform.md` says so; backlog 333 brings suspension to these environments.
- **P2, the dashboard's wording** (`fix(control)`, `feat(dashboard)`). Control's refusals of data operations and of
  suspension on such an environment carry the error type `operator_database` (`OPERATOR_DATABASE_REFUSAL`), and
  `AppEnvDto.storage` names the published storage. The Data page reads that refusal as its own state (the data is the
  operator's; use its tools and backups; what the platform does not do), its backups section and operations history
  say the same, and the state lamp asks no view of such an environment (`source: 'operator'`). SQLite rendering is
  unchanged (the no-channel tests stand).
- **P2, the app skill** (`docs(app)`). A "Cloudflare on Postgres" part in `SKILL.md` and `app-setup.md`, and the
  SQLite-only sentences of `table-and-migration.md`, `tests.md`, `dev.md` and `endpoint.md` now say SQLite.
- **P3, the fleet's backup** (`fix(control)`). A publication writes the snapshot's storage beside its framework
  (`0069_published_storage.sql`, backfilled from the published snapshots, under the `published_framework_run_id` guard);
  the fleet answers `storage: 'postgres'` with `backup: null`, and the cell reads "Operator's backups".
- **P3, the pull request check and plans** (`fix(control)`). `storageChangeRefusal` (`publish.ts`) is the one check: the
  check run fails with the deploy's words, a plan is refused 409, and the unreachable "moves from Postgres back to
  SQLite" line is gone.
- **P3, `fabrika db migrate`** (`fix(cli)`). For a Cloudflare config on Postgres it takes only a loopback database
  (`isLoopbackHost`, now exported by `platform-node`) and names the recovery (drop `app_<id>` and the roles `app_<id>`,
  `run_<id>`), never the URL.
- **P3, extra keys in `database`** (`fix(check)`). The static read refuses any key but `kind` and `provisioningSecret`
  as an unreadable `database` (rule cloudflare-database), so Control never publishes what `configDatabase` refuses.
- **Tests** (PostgreSQL 18): Control's approval, run-lifecycle, data-operations, suspension, fleet, pull-request-check,
  postgres-schema, published-framework and worker-migrations suites 1195 pass (57 files, the Postgres halves ran);
  `packages/check` 523 pass; `packages/cli` 386 pass; the dashboard's `bun run test` 676 + 13 (DOM) pass and its build
  passes; the skill's code and agent-skill suites 38 pass; 0 fail everywhere. Format, lint and typecheck are green.

### Review round 7 (2026-12-23)

- **Main merged** (3 commits, canvas-share only, no conflicts).
- **P3, the published storage's guard** (`fix(control)`). Verified: the release a platform rolls back to (the storage
  field release) writes `published_framework_run_id` too, so the guard told nothing about it. What keeps
  `published_storage` right is that release refusing every new commit of an environment on Postgres and any change of
  storage. The fleet now reads the column without the guard, 0069's comments say why (content only; the file keeps its
  name), and the fleet test publishes the way that release does. This replaces round 6's "under the guard".
- **P3, the 0069 backfill** (`test(control)`). `published-framework.test.ts` seeds snapshots with and without
  `storage`, one nested in the contract, and NUL and lone-surrogate escapes in contract text, on SQLite and Postgres.
- **P3, stale docs** (`docs`). Backlog 328 (keep mode refuses before any write; a second `dml_…` role), the work units
  above (marked superseded in place), the token's least-privilege list (Hyperdrive Edit), ADR-0065 §10 (the 409
  `operator_database` and the refused suspension) and the data operation refusal's comment.
- **P3, `CLOUDFLARE_API_TOKEN` in `pipeline`** (`fix(check)`). The checker reads the Cloudflare `defineApp` argument's
  `pipeline.secrets` and `pipeline.vars` statically and refuses the name (`cloudflare-account-token`). No
  `validateAccess` refusal: the Cloudflare artifact holds only the config path and the approved access no pipeline
  names. `release-process.md` lists both refusals that stop an existing Cloudflare application under "Breaking for
  existing applications on Cloudflare".
- **P3, the live suite's skip message** (`test(provider-cloudflare)`): `sslmode=require` or stricter, a password of at
  least 20 characters and CREATEROLE, there and in the root CLAUDE.md.
- **Tests** (PostgreSQL 18): Control's approval, fleet, published-framework, postgres-schema and migration suites 3053
  pass (57 files, the Postgres halves ran); `packages/check` 527 pass; `bun test packages/provider-cloudflare` 786 pass,
  4 skip (live suites); 0 fail. Format, lint and typecheck are green.

### Review round 8 (2026-12-23)

- **Main merged into the storage field branch, then that branch into this one** (no conflicts). Its Control approval,
  run-lifecycle and stored-approval suites 962 pass with Postgres, the provider's `control.test.ts` 60, the runner
  container 110, 0 fail.
- **P3, the snapshot's `storage` comment** (`docs(control)`). Here it says the read writes it from the static read of the
  root config and that it is part of the digest only when present; the storage field branch keeps its own text.
- **P3, `writeCloudflarePostgresEntry`** (`refactor(app)`). Removed; the test calls `writeGeneratedEntry(root,
  'cloudflare-postgres')`, as the CLI does. The release gate's markers are unchanged.
- **P3, duplicates** (`refactor`). `CLOUDFLARE_ACCOUNT_TOKEN` is exported once, from @fabrika/auth-core, which the checker
  and the provider already depend on; `assertNoAccountToken` moves into `provider.ts` beside `assertNoFrameworkVariables`.
  The build manifest checks the provisioning secret with `isProvisioningSecretName` instead of a looser pattern.
  Control's storage check names the root config with `CONFIG_FILE` of `@fabrika/check/contract`, which Control's Worker
  already bundles.
- **P3, sprint and review citations in source** (`docs`). Each now cites ADR-0065 §10 or states the behaviour. Two
  `D4`/`D5` mentions in `packages/check/CLAUDE.md` and `packages/control/CLAUDE.md` predate this sprint and stay.
- **P3, public surface** (`refactor`). `configDatabase` is no longer exported from the package index (only the package
  and its own tests use it); `snapshotDialect` had one caller and is inlined in `readAccessSnapshot`;
  `publishRunSnapshot` takes `storage` as a required field.
- **P3, migrations and the running release** (`docs`). The skill (SKILL.md, `app-setup.md`) and
  `cloudflare-platform.md` say that `provision-database` migrates before `deploy-worker`, so a failed Worker deploy
  leaves the previous Worker on the migrated schema, and migrations stay compatible with the running release.
- **Gate.** Format, lint and typecheck are green. `bun run test:pooler` 197 pass. `bun run check:ci` (476 s): every
  quality, build, release-artifacts, proxy-image, certificate, Lopata, agent-interface, DOM and PgBouncer step passes,
  shards 1 to 3 pass their main suites; it fails only where origin/main fails on this macOS arm64 machine: the three
  platform images and the runner image under amd64 emulation (Bun SIGILL without AVX; the sandbox smoke's inherited
  descriptors), the builder suite (274 pass, 2 fail on both), and in shard 4 (11416 pass, 116 skip, 5 fail, 1 error)
  `declarations.test.ts` (2) and `deployable.test.ts`'s BSD `tar` error on both, plus the `prepare-secrets` and
  `fixture.test.ts` 5 s timeouts under load, which pass alone. The tofu job did not run (no tofu).

### Suspension (333) (2026-12-24, branch `hd/sus`)

- **Design, decided before the code.** The candidates, against the code at this branch:
  - (a) _The object's maintenance._ A SQLite environment's every ordinary invocation runs in its one object, so
    `closed` there (R2 barrier, drain, acknowledgement) stops all of it. A Postgres environment's Worker serves requests
    itself and its object runs only jobs: closing the object would stop the jobs and leave every request served. Not
    the carrier.
  - (b) _The proxy manifest's `suspended` entry._ Cloudflare has a proxy Worker per environment that runs the same
    proxy-core decision, which already answers a suspended entry 503. But its manifest is a bundle-time `define`, so
    only a new upload changes it, and that bundle is the deploy's (the runner builds it); a variable the proxy read
    instead would be honoured only by proxies deployed at this platform release, which Control cannot tell apart. It
    also cannot stop the jobs, so the application's side needs a change anyway.
  - (c) _A new Worker version with a suspension variable._ Control writes `FABRIKA_SUSPENDED=1` as a plain-text binding
    on the application Worker the proxy binds (the settings PATCH `writeApplicationSecrets` already uses for workload
    keys, which deploys the new version at once and inherits every other binding), then deploys that version again
    with an immediate Durable Object code update (`updateObjectsNow`, the rollback's call), which resets the job object
    onto it. Confirmation is Cloudflare's own: the deployments list names one version at 100% and the script's settings
    carry the binding. The Worker answers every request but its statics 503 with `Retry-After` while it holds the
    variable, and the job object's alarm, wake and repair tick run nothing and arm nothing. Resume removes the binding
    the same way. One Worker reads it, at the framework release Postgres itself starts at (`POSTGRES_DATABASE_SINCE`,
    unreleased, so no Postgres environment runs a Worker that ignores it).
  - (d) _An R2 record the Worker reads._ Cached per isolate with a TTL: no confirmation across isolates, and a
    fail-open/closed choice on an R2 error. Rejected, as round 6 did.
    Chosen: (c). It has a real confirmation, survives a deploy (Control hands `FABRIKA_SUSPENDED` as a managed variable
    while the environment is suspended, so the deploy writes it again; an executor older than the name refuses the job
    instead of deploying the environment back online), and changes the protocol by one additive framework variable.
- **ADR-0022 classification.** The refusal decides nothing about who: it resolves no principal, reads no policy and
  selects no endpoint. It is the same class as the SQLite object's maintenance barrier, which answers `closed` with
  503 inside the application's runtime and which suspension on Cloudflare already uses: an availability state of the
  environment, neither enforcement nor authorization nor admission. The proxy's decision is untouched, and only the
  proxy runs it. On Zerops the namespace proxy answers a suspended entry because there the proxy is the only part
  Control can switch; on Cloudflare it is the environment's own runtime, for both storages.
- **What it does not do.** Requests in flight at the switch finish on the version that admitted them, and the
  immediate code update cuts off a job run in flight in the object, which the scheduler then reaps as crashed after
  resume (the SQLite close drains instead). To verify live: that the settings GET lists a `plain_text` binding by name,
  that a PATCH inheriting it by `{ type, name }` keeps it, and that the deployment the PATCH creates is the one the
  deployments list answers first.
- **Landed** (`feat(app)`, `feat(provider-cloudflare)`, `feat(control)`, `docs`). `FABRIKA_SUSPENDED` is a public managed
  framework variable; the `cloudflare-postgres` Worker and `FabrikaJobObject` honour it. `ControlProvider.suspension`
  (`ProviderSuspension`: `covers`, `refusal`, `set`, `read`) is Cloudflare's `createCloudflareSuspension`
  (`suspension.ts`; `deployServingNow` and `servingVersion` split out of `updateObjectsNow`). Control's
  `suspendAppEnvUseCase`/`resumeAppEnvUseCase` take the switch before the proxy and object paths (`suspensionSwitch`,
  `resumedSwitch` in `data-operation-result.ts`), under the deploy lease and with no run running; the approval kind
  refuses at request time and follows an interrupted execution by `read`; `executeDeploy` hands the variable. The
  up-front refusal stays only for a composition without a switch. The dashboard needs no change: its lamp reads
  `suspendedAt` before the storage. Backlog 333 is deleted.
- **Tests** (PostgreSQL 18): `bun test packages/control` 5706 pass, 3 skip, 0 fail (new: five switch cases in
  `suspension.test.ts`, `suspension-deploy.test.ts` 3, three request cases in `approval-request-external-kinds.test.ts`
  on both backends); `cloudflare-postgres-adapter.test.ts` 23 pass (new: the suspended environment, then resumed);
  `cloudflare-postgres-runtime.test.ts` 4, `generated-entry` 15, `cloudflare-runtime-adapter` 22; `bun test
  packages/provider-cloudflare` 791 pass, 4 skip (new `suspension.test.ts` 5); `packages/auth-core` 713,
  `packages/provider-zerops` 1283 pass, 53 skip, `packages/runner-container` 110, `packages/check` 527,
  `packages/cli/src` 358; 0 fail everywhere. Format, lint and typecheck are green. The live suite's suspension half has
  not run (no account here).

### Credential rotation (328) (2026-12-24)

- **Two runtime slots** (`feat(provider-cloudflare)`). Each environment has `mig_<id>_<hash>` and two runtime roles
  granted alike, `dml_<id>_<hash>` and `dm2_<id>_<hash>`; the config holds the one that may log in. `provisionApplicationDatabase`
  in `keep` mode reads which slot logs in with the current credential's derived password. A slot that does is kept
  untouched. None that does while the migration role does not either is a rotation: the other slot gets the new derived
  password, `LOGIN` and the `search_path` before the migration role is reset and the migrations run, the config is PUT
  over it, and `retire-database-role` after `deploy-worker` sets the old slot `NOLOGIN` with no password. A password
  changed in the database (the migration role still logs in), both slots `NOLOGIN`, or both slots logging in with
  neither current (a rotation overtaken by another credential) is refused before any write, each with its own message
  and recovery in `cloudflare-platform.md`. Every pre-write check stays: the marker, `pg_shdepend`, TLS, the 20-character
  minimum; new is the provisioning role's `ADMIN` on the roles (Postgres 16), with the grant to run.
- **Convergence.** The moved slot is written first, so a run that fails at the migrations, the PUT, the Worker deploy
  or the retirement is retried by deploying again; a failed Worker deploy leaves the config on the new slot and the old
  one logging in until a later deploy succeeds. An environment provisioned before this gets `dm2_…` `NOLOGIN` on its next
  deploy and keeps its config on `dml_…`, with no operator step.
- **Tests.** Real Postgres 18: rotate, deploy, the new config logs in, the old slot cannot after the retirement, the data
  stays; a CREATEROLE role without ADMIN is refused naming the grant; a rotation back; an interrupted rotation converges
  and an overtaken one is refused; a failed PUT and a failed Worker deploy recover on the next run; a password changed
  in the database is told from a rotation. `hyperdrive.live.test.ts` rotates under the running Worker and probes it
  throughout; that run against a real account is pending.

### Config deletion (327) (2026-12-24)

- **`ControlProvider.removeEnvironment`** (`feat(control)`). Control asks it before the registry delete of an
  environment or an application, not while a run holds a lease; `running` is 409 and a failure 502, both leaving the
  environment registered. The answer's `removed` and `kept` lines go back in `apps.environments.delete` and
  `apps.delete`, and the CLI prints them.
- **Cloudflare** (`src/environment-removal.ts`). Only for an environment approved on Postgres: while the application
  Worker or its proxy exists the answer is `running`; otherwise the config `<prefix><env>-<app>-database` is deleted by
  id (`redirect: 'manual'`, status and codes only), a missing one is no error, and a token without Hyperdrive Edit
  deletes nothing and names the config among what stays rather than blocking the delete. An environment on SQLite makes
  no Hyperdrive call, so a token without the permission never blocks it. The database is never touched; `kept` names
  the schema and the three roles with the statements that drop them.
- **Tests.** The fake Cloudflare API: deleted once the Workers are gone, a second removal converges, a Worker or proxy
  holds it, 403 on the list or on the delete, SQLite makes no call, a 500 names codes only; Control's use cases with a
  recording provider. The live check deletes a config of its own and records whether Cloudflare deletes a bound one.
- **Open.** The console shows neither line yet: a dashboard delete succeeds or answers the 409/502 message only.

### Integration of 333/327/328 (2026-12-24)

- **Merge** (`7f6e54fb4`). The three conflicts kept both sides: the run log has the suspension, rotation and
  config-deletion entries; `cloudflare-platform.md` drops the paragraph that called suspension, rotation and the config's
  deletion unsupported and keeps rotation, removal and "Taking it offline"; the live suite suspends and resumes the
  Worker first (as `dml_`), then rotates under it with the prober, then removes a config of its own, all in one throwaway
  environment with the existing `finally` cleanup.
- **Cutting a suspended environment off its data** (`cc204879c`). Suspension still touches no role. With two slots,
  `ALTER ROLE dml_… NOLOGIN` was wrong after a rotation, and nothing said what the next deploy does. One path now, the
  same in `cloudflare-platform.md`, ADR-0065, Control's `OPERATOR_DATABASE_SUSPENSION` and the `login-disabled`
  refusal: `NOLOGIN` the slot the Hyperdrive config names as its user (both while a rotation's deploy has not finished);
  a deploy is then refused before it writes anything; `LOGIN` that slot again (it kept its password, the retired one has
  none) before `resume` or a deploy. A real-Postgres test walks it after a rotation, including the wrong slot enabled,
  which the deploy refuses as a changed password.
- **Suspension and rotation** (`b6d16c0b2`). They do not meet: the switch is a binding on the Worker, inherited by
  `{ type, name }`; the rotation PUTs the config under the same id, which the binding names; suspend and resume take the
  deploy lease with no run running, so neither runs inside a deploy. A deploy of a suspended environment with a rotation
  is pinned: the PUT keeps the id, the Worker binds it and holds `FABRIKA_SUSPENDED`, the retirement runs after both
  Workers with the moved slot.
- **Removal held by its Workers** (`80911c8d5`). The 409 stays. SQLite on Cloudflare: the delete calls no Cloudflare
  API, deletes no Worker and waits for none (ADR-0034, the platform deletes no Worker); the Workers keep serving until
  the operator deletes them. The documented order of every removal is the provider's resources first, then the
  environment (`deployment-namespaces.md`, as Zerops' claim release refuses 409 while a claimed service exists), and a
  Postgres registration deleted first would leave a config with the runtime role's password that Control can no longer
  find. The message now names each Worker that exists, the config, `wrangler delete --name …` for each, and to delete
  the environment again; the docs say why the two storages differ.
- **The fence's cancel across slots** (`89242b9c0`). Checked on Postgres 18: a role sees another role's `xact_start` as
  null and may not cancel its backend (`permission denied to cancel query` when asked directly), so `SQL_CANCEL`
  matches no row and raises nothing; with `GRANT a TO b WITH INHERIT TRUE, SET FALSE` it cancels. Not granted: the miss
  is bounded by the attempt's deadline (the fence's `statement_timeout` and `idle_in_transaction_session_timeout`), the
  client has abandoned the transaction so nothing commits, and a membership runs one way, would flip with every rotation
  and widen what `verifyRoles` holds the family to. Documented in `cloudflare-platform.md` and beside `SQL_CANCEL`.
- **Dashboard** (`121820d30`). The Environments section shows a delete's `removed`, `kept` and `warning` once the row
  is gone; an app's Settings stays on the page to show them, with a link back to the list; the confirmation of a
  Postgres environment on Cloudflare names its Hyperdrive config and that its Workers go first. A 409 still shows in the
  dialog. The UX review loop (`packages/dashboard/ux/`) has not run on it.
- **Tests** (PostgreSQL 18 at a throwaway container): `bun test packages/control` 5710 pass, 3 skip;
  `packages/provider-cloudflare` 802 pass, 4 skip (the live suites; `provision-database.postgres.test.ts` 8 ran, new:
  the cut-off after a rotation; `postgres-deploy.test.ts` 28, new: suspended with a rotation;
  `environment-removal.test.ts` 6); `packages/platform-node` 478 pass, 28 skip (S3, Azurite, the TLS server half);
  `packages/provider-contract` 124; `packages/control-contract` 71; `packages/cli` 386; `bun run test:lopata` 176
  (the `cloudflare-postgres` adapter and runtime suites among them); the dashboard 677 + 17 DOM (new
  `dom/environment-removal.test.tsx` 4, one more delete-confirmation case); `bun run test:pooler` 197 across 8 suites
  through PgBouncer. 0 fail everywhere. Format, lint and typecheck are green. The live suite has still not run against a
  real account.

### Review round d1 (added work) (2026-12-24)

An independent review of the 333/327/328 delta. Each finding checked against the code first.

- **P2-1, P2-2, P3-2: the retirement of the old runtime slot** (`fix(provider-cloudflare)`). It ran after `deploy-worker`
  and before `reconcile-schema`, so its failure (the app-wide migration lock held by another environment's migration, a
  dropped connection) skipped the schema's reconcile and failed a run whose Worker had deployed; it retired the old slot
  right after the PUT with no evidence that Hyperdrive's edges had left it; and a Worker deploy that kept failing kept
  the old slot logging in. Now `retire-database-role` runs right after `provision-database`, never fails the run (a
  warning, the next deploy retries) and does not depend on the Worker's deploy. It never retires in the deploy that
  moved the config (`moved`: a rotation, or a created config): that deploy records the move on the new slot's role
  comment (`fabrika-pooler-since:<ms>`, the database's clock), and so does the first later deploy that finds both slots
  logging in without a record (a run that failed before the step). A later deploy retires the old slot only once the
  record is `RETIRE_STANDBY_AFTER_MS` (15 min) old and no session of the old slot started after it (`pg_stat_activity`;
  a provisioning role without the slot's privileges sees no other role's `backend_start`, so there the wait decides).
  The retirement clears both records, and a slot given a new password loses its record, so a stale one never vouches
  for a later move. The lock wait is 10 s. Every pre-write check and slot state is unchanged; a rotation now spans two
  deploys, and a rotation back needs the first one retired. The live test retires on the production schedule (the
  deploy that PUTs records, a deploy a minute apart until one retires), probing the Worker throughout; the suite's
  timeout grows by the wait.
- **P3-3: the ADMIN check on Postgres 15.** Verified on `postgres:15`: a CREATEROLE role that created the roles holds no
  `ADMIN` membership there (15 grants the creator none and lets it alter any role that is not a superuser), so the check
  refused every deploy of a CREATEROLE credential (6 of the role-family cases failed). The check now runs from
  `server_version_num` 160000. The rest works on 15 (the whole role-family suite and the provisioning suite pass there),
  except that the family's checks read `pg_parameter_acl`, which 15 added: an older server is refused before any write,
  naming Postgres 15. Documented in `cloudflare-platform.md` and ADR-0017.
- **P3-1: the removal under the lease** (`fix(control)`). `removeFromProvider` takes every environment's run lease
  (`acquireEachLease`), refuses while a run of it is still `running` (a holder that went), passes the leases' signals to
  the provider call, and releases them before the registry delete, which checks the leases again.
- **P3-4: the CLI's help** said the delete "deletes nothing at the provider"; it now names the Hyperdrive config, the
  `removed`/`kept` lines, and the refusal while a deploy holds the environment.
- **Tests** (PostgreSQL 18 at a throwaway container): `bun test packages/provider-cloudflare` 804 pass, 4 skip (the live
  suites); `packages/platform-node` 478 pass, 28 skip; `packages/control` 5712 pass, 3 skip (new: the removal holds the
  lease, a running run refuses it); `packages/cli` 386; `packages/provider-contract` 124; `bun run test:pooler` 197
  across 8 suites. On PostgreSQL 15: `application-postgres-roles.test.ts` 55 and `provision-database.postgres.test.ts` 9.
  0 fail everywhere. Format, lint and typecheck are green. The live suite has still not run against a real account.

### Review round d2 (added work) (2026-12-24)

A second independent review of the 333/327/328 delta. Each finding checked against the code first.

- **P2-1: a second rotation before the first is retired** (`fix(platform-node)`). It was refused as
  `rotation-interrupted` with a recovery that looped, although the record the first rotation's deploy wrote names the
  slot the config holds. Now, when both slots log in, neither with the current credential, and exactly one carries the
  record: if the record already qualifies (15 min, no active session of the other slot since), the provisioning retires
  the slot the first rotation left and rotates onto it, all before its migrations and with every pre-write check as
  before; otherwise `retirement-pending`, whose message names the slot the config holds, the slot to retire, when a
  deploy retires it (the database's clock) or the sessions that hold it with the statement that ends them, and
  `ALTER ROLE <old> NOLOGIN PASSWORD NULL;`. To keep one record naming the config's slot, every provisioning clears the
  record of the slot it does not hand the pooler (before its write), and the recording step clears the other slot's. No
  record (or two) stays `rotation-interrupted`.
- **P2-2: a pending rotation is shown where people look** (`feat(provider-cloudflare)`). Control keeps no step results
  and no run notices; the run's log (`stdout`/`stderr`/`meta`, which the console marks by stream and
  `fabrika control runs log` prints) is the existing channel, so no protocol field was added. `retire-database-role`
  answers a notice, the deploy result carries `notices`, and the executor prints them after the step list on stderr as
  "Needs attention": `rotation pending: …` with the time a deploy retires the old slot and the statement that retires
  it by hand (plus ending its sessions after a leak), or the step's `warning:` naming the slot and the statement.
  `cloudflare-platform.md` now says to retire the old slot by hand at once after a leak, with the SQL.
- **P3-3: a lingering session** (`fix(platform-node)`). A session of the old slot holds the retirement back only if it
  started after the move and was active (`backend_start` or `state_change`) in the last 15 min
  (`RETIRE_ACTIVITY_WINDOW_MS`): an idle pooled connection carries no traffic and runs on after `NOLOGIN` anyway, while
  an edge that still holds the old config opens connections or runs queries. The waiting line and notice name
  `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '<old slot>';`.
- **P3-4: a failing migration held the retirement back.** The provisioning retires on a qualifying record before its
  migrations (`record: false`: it only retires, never records, since the pooler is not written yet); the step after
  the write still records a move and retires otherwise. A failure of the early retirement is left to that step.
- **P3-5: a standby set `NOLOGIN` by hand kept its password.** The retirement's `none` branch now also runs
  `ALTER ROLE <standby> PASSWORD NULL`; the "Taking it offline" doc says when the other slot loses its password.
- **P3-6: an application's delete across environments** (`fix(control)`). With more than one environment Control
  first asks each with `removeEnvironment({ check: true })` (new optional input; Cloudflare answers only whether a
  Worker holds the config, deleting nothing), so a running one refuses before any config is deleted; a refusal or
  failure after a removal (a Worker deployed in between) names what was already removed instead of "nothing was
  deleted".
- **P3-7: a lease lost during the provider call** is 409 "lease … lost …, retry", not 502.
- **P3-8: the session assertion and Postgres 15.** The roles test now asserts that the start is seen exactly for a
  superuser or from Postgres 16 (where the ADMIN grant inherits). No CI job runs 15: adding one means a matrix entry in
  `ci.yml` mirrored in `check-ci.ts` and its parity test, so the docs say instead what is covered (CI 18, nightly 17;
  the two provisioning suites by hand on 15).
- **Tests** (PostgreSQL 18 at a throwaway container): `bun test packages/provider-cloudflare` 806 pass, 4 skip (the
  live suites); `packages/platform-node` 482 pass, 28 skip; `packages/control` 5715 pass, 3 skip (new: an application's delete checks every environment first, a refusal after a removal names it, a lost lease is 409); `packages/cli` 386;
  `packages/provider-contract` 124; `bun run test:pooler` 197 across 8 suites. On PostgreSQL 15:
  `application-postgres-roles.test.ts` 59 and `provision-database.postgres.test.ts` 9. 0 fail everywhere. Format, lint
  and typecheck are green. New real-Postgres cases: a second rotation waits, then retires first and rotates once the
  record qualifies; an ordinary deploy retires before a failing migration; an idle session does not hold the retirement
  back; a `NOLOGIN` standby loses its password. The live suite has still not run against a real account.

### Review round d3 (added work) (2026-12-24)

- **P2: the retirement missed sessions opened before the move** (`fix(platform-node)`). The evidence counted only
  sessions of the old slot whose `backend_start` followed the record, and only by `backend_start`/`state_change` in
  the window. An edge on the old config serves through pooled connections opened before the move, and a query or open
  transaction older than the window has an old `state_change`, so either let the deploy retire a slot still in use. Now
  every session of the old slot counts, whenever it started, while `state <> 'idle'` or `greatest(backend_start,
  state_change)` is within `RETIRE_ACTIVITY_WINDOW_MS`. A role that may not read the slot's sessions sees nulls there,
  so for it the wait alone still decides. New real-Postgres case: a connection opened before the record that keeps
  running queries holds the retirement back, a `pg_sleep` older than the window still does, and once idle past the
  window the slot is retired (DB clock, injectable window). It fails on the previous query.
- **P3-a: a leaked credential can hold the retirement off.** The waiting line, the `rotation pending` notice, the
  `retirement-pending` refusal and `cloudflare-platform.md` now say that whoever holds the old credential can keep a
  session busy and hold the automatic retirement off for as long as they like (and with it a further rotation), so
  after a leak the slot is retired by hand: `ALTER ROLE … NOLOGIN PASSWORD NULL` and `pg_terminate_backend`.
- **P3-b: a retirement inside the provisioning left no trace when a migration failed** (`fix(provider-cloudflare)`).
  `provisionApplicationDatabase` takes `onRetired`, called the moment a slot is retired (ordinary deploy and second
  rotation); `provision-database` logs from it instead of from the result. Tests: the real-Postgres failing-migration
  case asserts the callback fired before the rejection, the second-rotation case asserts it once; the deploy test
  asserts the log line when the provisioning then fails.
- **P3-c: the leases were released before the registry delete** (`fix(control)`). `removeFromProvider` now runs the
  delete under the run leases it took: with no claim the delete takes them over through a fence
  (`deleteAppEnvReleasingClaims`/`deleteAppReleasingClaims` with no claims; `runLeaseFence`), and a claim release is
  handed them (`releaseGoneResourceClaims`' `runLeases`) instead of taking its own. A lease lost before the delete is
  409 naming what the provider removed. A provider without `removeEnvironment` takes no lease and deletes as before.
  Tests: a run that tries to take a lease at the delete finds it held (environment and application delete), the delete
  leaves no lock behind, a lease taken over before the delete is 409 and keeps the environment, and a provider with
  resource claims releases them under the handed leases.
- **Tests** (PostgreSQL 18 in a throwaway container): `bun test packages/provider-cloudflare packages/platform-node
  packages/control packages/cli packages/provider-contract` 7517 pass, 35 skip, 0 fail (312 files);
  `bun run test:pooler` 197 pass across 8 files. On PostgreSQL 15: `application-postgres-roles.test.ts` and
  `provision-database.postgres.test.ts` 70 pass, 0 fail. Format, lint and typecheck are green.

### Review round d4 (added work) (2026-12-24)

The final review's P3s, each checked against the code first, and the gate.

- **ADR-0065 §10 on the retirement's evidence** (`b284a548a`). It said a session of the old slot counts only if it
  started after the move; since d3 every session counts, whenever it started, while busy or active in the window. The
  ADR and the live suite's comments now say so.
- **The config's slot cut off during a pending rotation** (`f6fe96744`). With both slots logging in and only the slot
  carrying the `fabrika-pooler-since` record set `NOLOGIN`, a deploy with the same credential was refused as
  `password-changed`, and one with a new credential gave that slot the new password and `LOGIN` back. A slot that may
  not log in yet carries the record is the config's slot cut off (no deploy records a slot that cannot log in, and a
  retirement clears both records), so the deploy now refuses `login-disabled` naming it, before any write. The refusal,
  `cloudflare-platform.md`, ADR-0065 and Control's `OPERATOR_DATABASE_SUSPENSION` say so; "disable both slots while a
  rotation is pending" stays the guidance. New real-Postgres case in `provision-database.postgres.test.ts` (fails on
  the previous code with `password-changed`); the roles suite's hand-set stale record on a retired slot is now refused
  the same way and goes on once the record is cleared.
- **A refusal after the provider removal** (`f7b1139fe`). A 409 of the registry delete (the environment changed, a
  claim release refused) after `removeEnvironment` deleted something now appends what the provider already removed, as
  a lost lease did. Tests: an environment's delete and an application's delete whose fence no longer matches.
- **`removeEnvironment`'s doc** (`f7b1139fe`) no longer claims it runs after every other refusal: it runs after the
  admission checks, and the registry delete may still refuse after it, naming what it removed. Moving the claim
  release's refusals before the call was not simple (they ask the provider whether a claimed resource is gone).
- **SQLite and a stale running run** (`f7b1139fe`). The contract's answer gains `none` (the provider wrote nothing for
  the environment; Cloudflare on SQLite). Control asks every environment `check` first; only one that does not answer
  `none` is held back by a run still marked running whose holder went, and asked to remove. An SQLite environment on
  Cloudflare deletes as before this branch. Test: two environments answering `none`, each with a stale running run,
  delete.
- **Cleanup** (`bb5918c19`). `anyLeaseHeld` is private again with one doc comment; `RETIRE_ACTIVITY_WINDOW_MS` lives
  in the runtime-neutral `application-schema.ts`, exported from `@fabrika/platform-node/sql`, which `provision-database`
  imports instead of keeping a copy.
- **Gate.** `bun install`, format, lint, typecheck green. `bun run check:ci` (no `cpu-lease` on this machine, 477 s):
  quality, proxy image, the database certificate check, release artifacts, builds, shards 1–3's main suites, Lopata,
  agent-interface and DOM, and `test:pooler` pass. Failures, all in the set known on this arm64 macOS machine: the
  three platform images (Docker amd64 emulation, `@fabrika/dashboard build` SIGILL); the runner image smoke ("the step
  inherited a descriptor of the runner: 0"); the builder suite 274 pass, 2 fail (a `/private/var` macOS path in
  `platform-cli.test.ts`, the child-process canvas custody); shard 4 11447 pass, 116 skip, 5 fail, 1 error of 11568:
  `scripts/__tests__/declarations.test.ts` (2), BSD tar in `deployable.test.ts` (the unhandled error; fails alone too,
  `--one-top-level`), and two local-stack timeouts under load (`prepare-secrets.test.ts` 14 pass alone, twice;
  `fixture.test.ts` passes alone). The tofu job was skipped (no `tofu`). Separately: `bun run test:pooler` 197 pass
  across 8 files (PostgreSQL 18); on `postgres:15` `application-postgres-roles.test.ts` and
  `provision-database.postgres.test.ts` 71 pass, 0 fail.
