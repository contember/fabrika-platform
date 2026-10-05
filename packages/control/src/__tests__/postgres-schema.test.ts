// The Postgres port, proved end to end against a REAL Postgres.
//
// This is the acceptance test for `migrations-postgres/`: it applies the shipped files with the
// shipped runner and then drives the SAME `src/db.ts`, `src/vault.ts` and `SqlDeployLocks` the Worker
// uses — every method, unmodified — against the result. If the two migration sets ever diverge in a way
// that matters, a call in here fails; a schema that merely LOOKS equivalent is not what is asserted.
//
// It also pins the things that behave differently from D1 and cannot be discovered any other way: the
// `DEFAULT (FLOOR(EXTRACT(EPOCH FROM now())))` creation stamps that replace SQLite's `unixepoch()`, the
// seconds-valued columns still decoding as `number`, and `deploy_locks.expires_at` being the one BIGINT
// — which is what makes a millisecond deadline storable at all.
//
// Skips cleanly (with a reason) when FABRIKA_TEST_POSTGRES_URL is unset — see helpers/postgres.ts.

import { PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { type OperationsReleaseReconcileRequestV1, parseOperationsReleaseRequest } from '@fabrika/operations-contract/releases'
import { type BlobStore, type SqlDatabase, SqlDeployLocks, type SqlQueryResult, type SqlStatement } from '@fabrika/platform'
import { PostgresDatabase, PostgresJobQueue } from '@fabrika/platform-node'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { runDeployJob } from '../consumer'
import { runMaintenance } from '../cron'
import { type ControlRepositories, createControlRepositories, uuidv7 } from '../db'
import type { Env } from '../env'
import {
	GitHubConnectionStore,
	githubManifestStateSecretLabel,
	githubRecoverySecretLabel,
	githubWebhookSecretLabel,
	type PublishGitHubConnectionInput,
} from '../github-connection-store'
import { applyMigrations, postgresMigrations } from '../node/migrate'
import { createFetchHandler } from '../node/server'
import { FakeRepoSource } from '../repo-source'
import type { DeployJobMessage } from '../run-lifecycle'
import { unavailableSourceConnection } from '../source-connection-port'
import { Vault } from '../vault'
import { createPostgres, hasPostgres, type PostgresFixture, postgresUrl, skipReason } from './helpers/postgres'
import { fakeControlProvider } from './helpers/provider'
import { adminToken, testIamEnv } from './helpers/tokens'

if (!hasPostgres) {
	console.warn(`postgres-schema.test.ts ${skipReason}`)
}

let fixture: PostgresFixture | null = null
let raw: PostgresDatabase
let db: ControlRepositories

beforeAll(async () => {
	if (!hasPostgres) {
		return
	}
	fixture = await createPostgres('vozka')
	raw = fixture.db
	db = createControlRepositories(raw)
})

afterAll(async () => {
	await fixture?.close()
})

/** Remove everything a test may have written. `apps` cascades to envs/secrets/vars/runs/poll state. */
async function reset(): Promise<void> {
	for (
		const table of [
			'git_workspace_operations',
			'git_workspaces',
			'run_effect_fences',
			'github_source_connections_keyed',
			'github_source_setup_attempts',
			'namespace_resource_claims',
			'jobs',
			'deploy_locks',
			'runs',
			'repo_poll_state',
			'app_vars',
			'app_secrets',
			'app_envs',
			'deployment_namespaces',
			'apps',
			'vault',
		]
	) {
		await raw.prepare(`DELETE FROM ${table}`).run()
	}
}

function now(): number {
	return Math.floor(Date.now() / 1000)
}

const providerEnvironment = (
	appId: string,
	env: string,
	options: { domain?: string | null; publicOrigin?: string | null; triggerRef?: string | null } = {},
) => ({
	appId,
	env,
	...options,
	namespaceId: null,
	provider: 'harbor',
	providerTargetJson: JSON.stringify({ provider: 'harbor', version: 1, payload: { region: 'eu' } }),
	providerArtifactJson: JSON.stringify({ provider: 'harbor', version: 1, payload: { image: 'app:v1' } }),
})

/** A 32-byte base64 KEK, generated per call — never a fixed key, not even in a test. */
function kek(): string {
	return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
}

class TwoConnectionBarrier {
	private arrivals = 0
	private readonly ready = Promise.withResolvers<void>()

	wait(): Promise<void> {
		this.arrivals += 1
		if (this.arrivals === 2) this.ready.resolve()
		return this.ready.promise
	}
}

class PostgresBarrierDatabase implements SqlDatabase {
	constructor(private readonly inner: SqlDatabase, private readonly barrier: TwoConnectionBarrier) {}

	prepare(sql: string): SqlStatement {
		return this.inner.prepare(sql)
	}

	async batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		await this.barrier.wait()
		return this.inner.batch<T>(statements)
	}
}

describe.skipIf(!hasPostgres)('migrations-postgres — the runner', () => {
	test('applies every shipped file and is a no-op on the second run', async () => {
		// The fixture already applied them once. `run.initCommands` re-runs this on EVERY container start,
		// so "already current" must be the normal, silent outcome and not an error.
		expect(await applyMigrations(raw)).toEqual([])
		const { results } = await raw
			.prepare('SELECT bundle, name FROM control_schema_migrations ORDER BY bundle, name')
			.all<{ bundle: string; name: string }>()
		expect(results).toEqual([
			{ bundle: 'control', name: '0001_init.sql' },
			{ bundle: 'control', name: '0002_jobs.sql' },
			{ bundle: 'control', name: '0003_zerops_targets.sql' },
			{ bundle: 'control', name: '0004_provider_envelopes.sql' },
			{ bundle: 'control', name: '0005_deployment_namespaces.sql' },
			{ bundle: 'control', name: '0006_immutable_namespace_resource_claim_owners.sql' },
			{ bundle: 'control', name: '0007_namespace_resource_claim_owner_coordinates.sql' },
			{ bundle: 'control', name: '0008_zerops_namespace_app_targets.sql' },
			{ bundle: 'control', name: '0009_operations_catalog_sync.sql' },
			{ bundle: 'control', name: '0010_operations_release_sync.sql' },
			{ bundle: 'control', name: '0011_operations_ingest_configs.sql' },
			{ bundle: 'control', name: '0012_app_env_public_origin.sql' },
			{ bundle: 'control', name: '0013_provider_run_state.sql' },
			{ bundle: 'control', name: '0014_zerops_legacy_run_state.sql' },
			{ bundle: 'control', name: '0015_github_source_connections.sql' },
			{ bundle: 'control', name: '0016_github_manifest_state.sql' },
			{ bundle: 'control', name: '0017_keyed_github_source_connections.sql' },
			{ bundle: 'control', name: '0018_retire_legacy_github_source.sql' },
			{ bundle: 'control', name: '0019_builder_connection_receipts.sql' },
			{ bundle: 'control', name: '0020_delivery_automation.sql' },
			{ bundle: 'control', name: '0021_runtime_preview.sql' },
			{ bundle: 'control', name: '0022_runtime_placement.sql' },
			{ bundle: 'control', name: '0023_native_published_runtime.sql' },
			{ bundle: 'control', name: '0024_runtime_version_assignment.sql' },
			{ bundle: 'control', name: '0025_run_effect_fences.sql' },
			{ bundle: 'control', name: '0026_git_workspaces.sql' },
			{ bundle: 'control', name: '0027_workspace_recovery.sql' },
			{ bundle: 'zerops-runtime-selection', name: '0001_zerops_runtime_selection_custody.sql' },
			{ bundle: 'zerops-runtime-selection', name: '0002_approved_proxy_heads.sql' },
		])
	})

	test('creates exactly the tables the service reads/writes, and none of the retired ones', async () => {
		const { results } = await raw
			.prepare(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ?`)
			.bind(fixture?.schema ?? '')
			.all<{ name: string }>()
		const names = results.map((r) => r.name)
		for (
			const table of [
				'apps',
				'app_envs',
				'deployment_namespaces',
				'namespace_resource_claims',
				'app_secrets',
				'app_vars',
				'runs',
				'run_effect_fences',
				'git_workspaces',
				'git_workspace_operations',
				'repo_poll_state',
				'vault',
				'deploy_locks',
				'jobs',
				'operations_catalog_sync',
				'operations_release_sync',
				'operations_ingest_configs',
				'github_source_setup_attempts',
				'github_source_connections_keyed',
				'builder_connection_receipts',
				'delivery_platform_policy',
				'delivery_project_owners',
				'delivery_project_policy',
				'delivery_decisions',
				'delivery_approvals',
				'delivery_source_operations',
				'delivery_publications',
				'delivery_operation_outbox',
				'delivery_transaction_assertions',
				'delivery_hosted_bindings',
				'delivery_revision_enrollments',
				'delivery_revision_source_enrollments',
				'runtime_allocation_admissions',
				'runtime_placement_admissions',
				'runtime_placement_exclusions',
				'runtime_placement_effects',
				'delivery_native_published_runs',
				'zerops_proxy_write_admission',
				'zerops_runtime_selections',
				'zerops_proxy_approved_heads',
			]
		) {
			expect(names).toContain(table)
		}
		// Retired by migrations/0003 — this set never creates it in the first place.
		expect(names).not.toContain('accounts')
		// Retired by migrations-postgres/0018 (ADR-0039): the singleton was v1 compatibility evidence.
		expect(names).not.toContain('github_source_connections')
	})
})

describe.skipIf(!hasPostgres)('the Postgres schema — column types the row shapes depend on', () => {
	test('every seconds-valued and count column is int4, so it decodes as a JS number', async () => {
		// The rule from the migration header: a column a row shape types `number` must be INTEGER, because
		// Bun decodes int8/numeric as a STRING by column OID. This asserts the schema side.
		const { results } = await raw
			.prepare(`SELECT table_name, column_name, data_type FROM information_schema.columns
				WHERE table_schema = ?
				  AND column_name IN (
					'created_at','started_at','finished_at','cancel_requested_at','last_polled_at','rotated_at','exit_code','github_installation_id'
				  )
				  AND table_name <> 'jobs'
				ORDER BY table_name, column_name`)
			.bind(fixture?.schema ?? '')
			.all<{ table_name: string; column_name: string; data_type: string }>()
		expect(results.length).toBeGreaterThan(0)
		for (const column of results) {
			expect(`${column.table_name}.${column.column_name}:${column.data_type}`).toBe(`${column.table_name}.${column.column_name}:integer`)
		}
	})

	test('the MILLISECOND columns are the only bigints, and no row shape reads one', async () => {
		const { results } = await raw
			.prepare(`SELECT table_name, column_name FROM information_schema.columns
				WHERE table_schema = ? AND data_type = 'bigint' ORDER BY table_name, column_name`)
			.bind(fixture?.schema ?? '')
			.all<{ table_name: string; column_name: string }>()
		// `deploy_locks.expires_at` is a `Date.now()` deadline; `jobs.visible_at`/`created_at` are the
		// queue's due/enqueued stamps. Every one of them is compared inside SQL and never selected into JS.
		expect(results.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
			'deploy_locks.expires_at',
			'jobs.created_at',
			'jobs.visible_at',
		])
	})

	test('a real millisecond deadline round-trips — which INTEGER could not hold at all', async () => {
		await reset()
		// The REAL clock, not an injected one: `Date.now()` is ~1.8e12 and int4 tops out at 2147483647, so
		// on an INTEGER column this insert fails outright with "integer out of range". That regression has
		// been shipped twice; this is the assertion that catches it the third time.
		const locks = new SqlDeployLocks(raw)
		expect(await locks.acquire('app:prod', 'run-1', 60_000)).toBe(true)
		expect(await locks.acquire('app:prod', 'run-2', 60_000)).toBe(false)

		const stored = await raw.prepare('SELECT expires_at FROM deploy_locks WHERE lock_key = ?').bind('app:prod').first<{ expires_at: unknown }>()
		// The consequence of BIGINT, pinned: Bun decodes it as a STRING. Nothing in the lock reads it —
		// `acquire` compares it inside the statement — which is exactly why no row shape has to model this.
		expect(typeof stored?.expires_at).toBe('string')
		expect(Number(stored?.expires_at)).toBeGreaterThan(2_147_483_647)

		await locks.release('app:prod', 'run-1')
		expect(await locks.acquire('app:prod', 'run-3', 60_000)).toBe(true)
	})

	test('the creation stamps come from the DDL default, in unix SECONDS', async () => {
		await reset()
		// `createApp` / `createRun` / `upsertAppEnv` / `upsertAppSecret` / `upsertAppVar` / `Vault.putSecret`
		// all OMIT created_at — SQLite fills it from `unixepoch()`, Postgres from this schema's own default.
		const before = now()
		const app = await db.registry.createApp({ id: 'stamped', repoUrl: 'https://github.com/acme/app.git' })
		expect(typeof app.created_at).toBe('number')
		expect(app.created_at).toBeGreaterThanOrEqual(before)
		expect(app.created_at).toBeLessThanOrEqual(now() + 1)

		const run = await db.runs.createRun({ id: uuidv7(), appId: app.id, env: 'prod', ref: 'refs/heads/main', trigger: 'manual' })
		expect(typeof run.created_at).toBe('number')
		expect(run.started_at).toBeNull()
	})
})

describe.skipIf(!hasPostgres)('src/db.ts — the whole query surface, unmodified, on Postgres', () => {
	test('apps: create, read, list, lookup by repo, partial update, delete', async () => {
		await reset()
		const created = await db.registry.createApp({
			id: 'acme',
			repoUrl: 'github.com/acme/app',
			defaultBranch: 'trunk',
			workerDir: 'apps/web',
			githubInstallationId: 4242,
		})
		expect(created.default_branch).toBe('trunk')
		// int4, so it comes back as a number rather than a string.
		expect(created.github_installation_id).toBe(4242)
		expect(created.github_connection_id).toBeNull()
		expect(created.build_cmd).toBeNull()

		expect((await db.registry.getApp('acme'))?.worker_dir).toBe('apps/web')
		expect(await db.registry.getApp('nope')).toBeNull()
		expect((await db.registry.getAppsByRepoUrl('github.com/acme/app')).map((a) => a.id)).toEqual(['acme'])
		expect(await db.registry.getAppsByRepoUrl('github.com/other/app')).toHaveLength(0)

		await db.registry.createApp({ id: 'beta', repoUrl: 'github.com/acme/beta' })
		expect((await db.registry.listApps()).map((a) => a.id)).toEqual(['acme', 'beta'])

		// The COALESCE partial update: a bound NULL leaves the column alone. Postgres type-checks bind
		// parameters, so this is the statement most likely to break on the port — it does not.
		const updated = await db.registry.updateApp('acme', { buildCmd: 'bun run build' })
		expect(updated?.build_cmd).toBe('bun run build')
		expect(updated?.default_branch).toBe('trunk')
		expect(updated?.worker_dir).toBe('apps/web')
		expect(await db.registry.updateApp('missing', { buildCmd: 'x' })).toBeNull()

		expect(await db.registry.deleteApp('beta')).toBe(true)
		expect(await db.registry.deleteApp('beta')).toBe(false)
	})

	test('app_envs: upsert, exact + glob trigger lookup, cascade on app delete', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })

		const prod = await db.registry.upsertAppEnv(
			providerEnvironment('acme', 'prod', {
				domain: 'acme.example',
				publicOrigin: 'https://public.acme.example',
				triggerRef: 'refs/heads/main',
			}),
		)
		expect(prod.domain).toBe('acme.example')
		expect(prod.public_origin).toBe('https://public.acme.example')
		expect(prod.provider).toBe('harbor')
		expect(JSON.parse(prod.provider_target_json)).toEqual({ provider: 'harbor', version: 1, payload: { region: 'eu' } })
		// ON CONFLICT (app_id, env) DO UPDATE — the upsert path and its RETURNING row.
		const again = await db.registry.upsertAppEnv(providerEnvironment('acme', 'prod', { domain: 'acme2.example', triggerRef: 'refs/tags/v*' }))
		expect(again.domain).toBe('acme2.example')
		expect(again.public_origin).toBeNull()
		expect(again.trigger_ref).toBe('refs/tags/v*')

		await db.registry.upsertAppEnv(providerEnvironment('acme', 'stage'))
		expect((await db.registry.listAppEnvs('acme')).map((e) => e.env)).toEqual(['prod', 'stage'])
		expect((await db.registry.getAppEnv('acme', 'prod'))?.env).toBe('prod')
		expect((await db.registry.getAppEnvByTriggerRef('acme', 'refs/tags/v*'))?.env).toBe('prod')
		// Manual-only envs (NULL trigger_ref) are excluded — the partial index's whole point.
		expect((await db.registry.listTriggerEnvs('acme')).map((e) => e.env)).toEqual(['prod'])

		expect(await db.registry.deleteAppEnv('acme', 'stage')).toBe(true)
		expect(await db.registry.deleteAppEnv('acme', 'stage')).toBe(false)

		await db.registry.deleteApp('acme')
		expect(await db.registry.listAppEnvs('acme')).toHaveLength(0)
	})

	test('deployment namespaces and resource claims enforce the same ownership constraints', async () => {
		await reset()
		await db.registry.createApp({ id: 'alpha', repoUrl: 'github.com/acme/alpha' })
		await db.registry.createApp({ id: 'beta', repoUrl: 'github.com/acme/beta' })
		const target = JSON.stringify({ provider: 'harbor', version: 1, payload: { dock: 'eu' } })
		await db.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: target,
		})
		await db.registry.upsertAppEnv({ ...providerEnvironment('alpha', 'prod'), namespaceId: 'apps-prod' })
		await db.registry.upsertAppEnv({ ...providerEnvironment('beta', 'prod'), namespaceId: 'apps-prod' })
		await db.registry.createNamespaceResourceClaim({
			namespaceId: 'apps-prod',
			resourceKey: 'proxy',
			ownerAppId: null,
			ownerEnv: null,
		})
		await db.registry.createNamespaceResourceClaim({
			namespaceId: 'apps-prod',
			resourceKey: 'alpha-api',
			ownerAppId: 'alpha',
			ownerEnv: 'prod',
		})
		await expect(db.registry.createNamespaceResourceClaim({
			namespaceId: 'apps-prod',
			resourceKey: 'alpha-api',
			ownerAppId: 'alpha',
			ownerEnv: 'prod',
		})).resolves.toMatchObject({
			namespace_id: 'apps-prod',
			resource_key: 'alpha-api',
			owner_app_id: 'alpha',
			owner_env: 'prod',
		})

		expect((await db.registry.listDeploymentNamespaces()).map((namespace) => namespace.id)).toEqual(['apps-prod'])
		expect((await db.registry.listNamespaceResourceClaims('apps-prod')).map((claim) => claim.resource_key)).toEqual(['alpha-api', 'proxy'])
		await expect(db.registry.upsertAppEnv({ ...providerEnvironment('alpha', 'stage'), namespaceId: 'apps-prod' })).rejects.toThrow()
		await expect(db.registry.createNamespaceResourceClaim({
			namespaceId: 'apps-prod',
			resourceKey: 'alpha-api',
			ownerAppId: 'beta',
			ownerEnv: 'prod',
		})).rejects.toThrow('namespace resource claim owner is immutable')
		await expect(db.registry.deleteAppEnv('alpha', 'prod')).rejects.toThrow()
	})

	test('app environment and claim acquisition roll back together without releasing omitted claims', async () => {
		await reset()
		await db.registry.createApp({ id: 'alpha', repoUrl: 'github.com/acme/alpha' })
		await db.registry.createApp({ id: 'beta', repoUrl: 'github.com/acme/beta' })
		await db.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify({ provider: 'harbor', version: 1, payload: { dock: 'eu' } }),
		})
		await db.registry.createDeploymentNamespace({
			id: 'other-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify({ provider: 'harbor', version: 1, payload: { dock: 'other' } }),
		})

		await db.registry.upsertAppEnvWithNamespaceResourceClaims(
			{ ...providerEnvironment('alpha', 'prod'), namespaceId: 'apps-prod' },
			['alpha-worker', 'z-shared'],
		)
		await db.registry.upsertAppEnvWithNamespaceResourceClaims(
			{ ...providerEnvironment('alpha', 'prod'), namespaceId: 'apps-prod', domain: 'alpha.example' },
			['z-shared'],
		)

		await expect(db.registry.upsertAppEnvWithNamespaceResourceClaims(
			{ ...providerEnvironment('beta', 'prod'), namespaceId: 'apps-prod' },
			['beta-worker', 'z-shared'],
		)).rejects.toThrow('namespace resource claim owner is immutable')
		expect(await db.registry.getAppEnv('beta', 'prod')).toBeNull()
		expect((await db.registry.listNamespaceResourceClaims('apps-prod')).map((claim) => claim.resource_key)).toEqual([
			'alpha-worker',
			'z-shared',
		])
		await db.registry.upsertAppEnvWithNamespaceResourceClaims(
			{ ...providerEnvironment('alpha', 'prod'), namespaceId: 'other-prod' },
			['alpha-worker'],
		)
		expect((await db.registry.getAppEnv('alpha', 'prod'))?.namespace_id).toBe('other-prod')
		expect((await db.registry.listNamespaceResourceClaims('apps-prod')).map((claim) => claim.resource_key)).toEqual([
			'alpha-worker',
			'z-shared',
		])
	})

	test('concurrent claim acquisitions have exactly one winner', async () => {
		await reset()
		await db.registry.createApp({ id: 'alpha', repoUrl: 'github.com/acme/alpha' })
		await db.registry.createApp({ id: 'beta', repoUrl: 'github.com/acme/beta' })
		await db.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify({ provider: 'harbor', version: 1, payload: { dock: 'eu' } }),
		})
		if (postgresUrl === null || fixture === null) {
			throw new Error('Postgres fixture is required')
		}
		const contenderRaw = PostgresDatabase.connect(postgresUrl, {
			connection: { search_path: fixture.schema },
			max: 1,
		})
		const contender = createControlRepositories(contenderRaw)
		try {
			const outcomes = await Promise.allSettled([
				db.registry.upsertAppEnvWithNamespaceResourceClaims(
					{ ...providerEnvironment('alpha', 'prod'), namespaceId: 'apps-prod' },
					['shared-service'],
				),
				contender.registry.upsertAppEnvWithNamespaceResourceClaims(
					{ ...providerEnvironment('beta', 'prod'), namespaceId: 'apps-prod' },
					['shared-service'],
				),
			])
			expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
			expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1)

			const claims = await db.registry.listNamespaceResourceClaims('apps-prod')
			const environments = await db.registry.listAppEnvsByNamespace('apps-prod')
			expect(claims).toHaveLength(1)
			const ownerAppId = claims[0]?.owner_app_id
			if (ownerAppId === null || ownerAppId === undefined) {
				throw new Error('expected an app-owned resource claim')
			}
			expect(environments.map((environment) => environment.app_id)).toEqual([ownerAppId])
		} finally {
			await contenderRaw.close()
		}
	})

	test('a trigger ref is unique within an app, and NULLs do not contend', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'prod', { triggerRef: 'refs/heads/main' }))
		await expect(db.registry.upsertAppEnv(providerEnvironment('acme', 'stage', { triggerRef: 'refs/heads/main' }))).rejects.toThrow()
		// Two manual-only envs coexist: the index is partial, so NULLs are skipped entirely.
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'a'))
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'b'))
	})

	test('app_secrets: the two LAYERS, their partial-index upserts, and the precedence ORDER BY', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })

		await db.registry.upsertAppSecret({ appId: 'acme', env: null, name: 'API_KEY', valueRef: 'vault:all' })
		await db.registry.upsertAppSecret({ appId: 'acme', env: 'prod', name: 'API_KEY', valueRef: 'vault:prod' })
		await db.registry.upsertAppSecret({ appId: 'acme', env: null, name: 'SHARED', valueRef: 'vault:shared' })

		// Each layer upserts against its OWN partial index — a re-put replaces rather than duplicating.
		const replaced = await db.registry.upsertAppSecret({ appId: 'acme', env: null, name: 'API_KEY', valueRef: 'vault:all2' })
		expect(replaced.value_ref).toBe('vault:all2')
		expect(await db.registry.listAppSecrets('acme')).toHaveLength(3)

		// THE ORDER IS THE FEATURE: the caller layers by last-write-wins, so the ALL-ENV row of a name must
		// come out BEFORE the env-specific one. Bare `ORDER BY name` left that to SQLite's rowid fallback,
		// and `ORDER BY name, env` inverts it on Postgres (NULLS LAST) — deploying the wrong secret value.
		const forProd = await db.registry.getAppSecretsForEnv('acme', 'prod')
		expect(forProd.map((s) => `${s.name}:${s.value_ref}`)).toEqual(['API_KEY:vault:all2', 'API_KEY:vault:prod', 'SHARED:vault:shared'])
		const resolved: Record<string, string> = {}
		for (const row of forProd) {
			resolved[row.name] = row.value_ref
		}
		expect(resolved.API_KEY).toBe('vault:prod')

		// A different env sees only its own layer plus the all-env one.
		expect((await db.registry.getAppSecretsForEnv('acme', 'stage')).map((s) => s.value_ref)).toEqual(['vault:all2', 'vault:shared'])

		// Delete needs `IS NULL` for the all-env layer — a bound NULL never `= NULL`, on either engine.
		expect(await db.registry.deleteAppSecret('acme', 'prod', 'API_KEY')).toBe(true)
		expect(await db.registry.deleteAppSecret('acme', 'prod', 'API_KEY')).toBe(false)
		expect(await db.registry.deleteAppSecret('acme', null, 'API_KEY')).toBe(true)
		expect(await db.registry.deleteAppSecret('acme', null, 'API_KEY')).toBe(false)
		expect(await db.registry.listAppSecrets('acme')).toHaveLength(1)
	})

	test('app_vars: the same layering, in plaintext', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		await db.registry.upsertAppVar({ appId: 'acme', env: null, name: 'TEAM', value: 'acme' })
		await db.registry.upsertAppVar({ appId: 'acme', env: 'prod', name: 'TEAM', value: 'acme-prod' })
		await db.registry.upsertAppVar({ appId: 'acme', env: null, name: 'REGION', value: 'eu' })

		expect((await db.registry.getAppVarsForEnv('acme', 'prod')).map((v) => v.value)).toEqual(['eu', 'acme', 'acme-prod'])
		expect(await db.registry.listAppVars('acme')).toHaveLength(3)
		expect((await db.registry.upsertAppVar({ appId: 'acme', env: 'prod', name: 'TEAM', value: 'acme-prod-2' })).value).toBe('acme-prod-2')
		expect(await db.registry.deleteAppVar('acme', 'prod', 'TEAM')).toBe(true)
		expect(await db.registry.deleteAppVar('acme', null, 'REGION')).toBe(true)
		expect(await db.registry.listAppVars('acme')).toHaveLength(1)
	})

	test('runs: create, status-guarded transitions, keyset paging, and stale candidates', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'prod'))

		const first = await db.runs.createRun({ id: uuidv7(), appId: 'acme', env: 'prod', ref: 'refs/heads/main', trigger: 'webhook' })
		expect(first.status).toBe('pending')
		const second = await db.runs.createRun({
			id: uuidv7(),
			appId: 'acme',
			env: 'stage',
			ref: 'refs/heads/dev',
			commitSha: 'a'.repeat(40),
			trigger: 'poll',
		})

		expect((await db.runs.getRun(first.id))?.trigger).toBe('webhook')
		// UUIDv7 ids are monotonic (RFC 9562 §6.2 counter), so `ORDER BY id DESC` is chronological on a
		// TEXT comparison even for two runs minted inside the same millisecond — as these two are.
		expect((await db.runs.listRuns({ limit: 10 })).map((r) => r.id)).toEqual([second.id, first.id])
		expect((await db.runs.listRuns({ limit: 10, appId: 'acme', env: 'prod' })).map((r) => r.id)).toEqual([first.id])
		expect((await db.runs.listRuns({ limit: 10, before: second.id })).map((r) => r.id)).toEqual([first.id])
		expect(await db.runs.listRuns({ limit: 1 })).toHaveLength(1)

		// pending → running only once: a redelivered queue message must be a no-op.
		expect(await db.runs.markRunStarted(first.id, `runs/${first.id}/logs.ndjson`)).toBe(true)
		expect(await db.runs.markRunStarted(first.id, `runs/${first.id}/logs.ndjson`)).toBe(false)
		const running = await db.runs.getRun(first.id)
		expect(running?.status).toBe('running')
		expect(typeof running?.started_at).toBe('number')

		expect(await db.runs.setRunCommit(first.id, 'deadbeef')).toBe(true)
		expect((await db.runs.getRun(first.id))?.commit_sha).toBe('deadbeef')
		expect(await db.runs.setRunExternalId(first.id, 'harbor-operation-1', { phase: 'accepted', attempt: 1 })).toBe(true)
		expect((await db.runs.listInFlightRuns('harbor')).map((run) => run.id)).toEqual([first.id])
		const accepted = await db.runs.getRun(first.id)
		expect(accepted?.external_run_id).toBe('harbor-operation-1')
		expect(JSON.parse(accepted?.provider_state_json ?? '')).toEqual({ phase: 'accepted', attempt: 1 })
		expect(await db.runs.checkpointRunProviderState(first.id, { phase: 'building', attempt: 1 })).toBe(true)
		expect(JSON.parse((await db.runs.getRun(first.id))?.provider_state_json ?? '')).toEqual({ phase: 'building', attempt: 1 })

		// The terminal write is guarded too — it is co-written by vozka-runner's `finishRun`.
		expect(await db.runs.markRunFinished(first.id, 'succeeded', 0)).toBe(true)
		expect(await db.runs.markRunFinished(first.id, 'failed', 1)).toBe(false)
		const done = await db.runs.getRun(first.id)
		expect(done?.status).toBe('succeeded')
		expect(done?.exit_code).toBe(0)
		expect(await db.runs.checkpointRunProviderState(first.id, { phase: 'late' })).toBe(false)
		expect(await db.runs.markRunFailedAfterRunner(first.id)).toBe(true)
		expect((await db.runs.getRun(first.id))?.status).toBe('failed')
		expect(await db.runs.markRunFailedAfterRunner(first.id)).toBe(false)

		const cancelled = await db.runs.createRun({ id: uuidv7(), appId: 'acme', env: 'prod', ref: 'main', trigger: 'manual' })
		await db.runs.markRunStarted(cancelled.id, `runs/${cancelled.id}/logs.ndjson`)
		await db.runs.setRunExternalId(cancelled.id, 'operation-2', { phase: 'uploaded' })
		const cancellation = await db.runs.beginRunCancellation(cancelled.id)
		expect(typeof cancellation?.cancel_requested_at).toBe('number')
		expect(cancellation?.external_run_id).toBe('operation-2')
		expect(await db.runs.markRunFinished(cancelled.id, 'succeeded', 0)).toBe(false)
		expect(await db.runs.markRunCancellationFinished(cancelled.id)).toBe(true)
		expect((await db.runs.getRun(cancelled.id))?.status).toBe('failed')
		expect(await db.runs.markRunFailedAfterRunner(cancelled.id)).toBe(false)

		// Candidate discovery leaves settlement to the invocation that acquires the lease.
		expect(await db.runs.listStaleRuns(3600)).toHaveLength(0)
		expect((await db.runs.listStaleRuns(-1)).map((run) => run.id)).toEqual([second.id])
		expect((await db.runs.getRun(second.id))?.status).toBe('pending')
	})

	test('repo poll state: the join that selects pollable envs, and the upsert', async () => {
		await reset()
		// PUBLIC (no installation id) + a trigger ref → pollable. The other three combinations are not.
		await db.registry.createApp({ id: 'public-app', repoUrl: 'github.com/acme/public' })
		await db.registry.upsertAppEnv(providerEnvironment('public-app', 'prod', { triggerRef: 'refs/heads/main' }))
		await db.registry.upsertAppEnv(providerEnvironment('public-app', 'manual'))
		await db.registry.createApp({ id: 'private-app', repoUrl: 'github.com/acme/private', githubInstallationId: 99 })
		await db.registry.upsertAppEnv(providerEnvironment('private-app', 'prod', { triggerRef: 'refs/heads/main' }))

		const eligible = await db.polling.getPollEligibleEnvs()
		expect(eligible.map((e) => `${e.app.id}:${e.appEnv.env}`)).toEqual(['public-app:prod'])
		// The prefixed join columns are unpacked into two real row shapes, types intact.
		expect(eligible[0]?.app.github_installation_id).toBeNull()
		expect(typeof eligible[0]?.appEnv.created_at).toBe('number')

		expect(await db.polling.getRepoPollState('public-app', 'prod')).toBeNull()
		const stamped = now()
		await db.polling.upsertRepoPollState({ appId: 'public-app', env: 'prod', etag: 'W/"1"', lastSeenSha: 'aaa', lastPolledAt: stamped })
		const updated = await db.polling.upsertRepoPollState({
			appId: 'public-app',
			env: 'prod',
			etag: 'W/"2"',
			lastSeenSha: 'bbb',
			lastPolledAt: stamped + 5,
			lastError: 'feed HTTP 500',
		})
		expect(updated.etag).toBe('W/"2"')
		expect(updated.last_seen_sha).toBe('bbb')
		expect(updated.last_polled_at).toBe(stamped + 5)
		expect(updated.last_error).toBe('feed HTTP 500')
		expect((await db.polling.getRepoPollState('public-app', 'prod'))?.last_seen_sha).toBe('bbb')
	})
})

describe.skipIf(!hasPostgres)('src/vault.ts — envelope encryption, unmodified, on Postgres', () => {
	test('put, read back, rotate, delete — and nothing plaintext is ever stored', async () => {
		await reset()
		const vault = await Vault.create(raw, kek())

		const ref = await vault.putSecret('app-env', 'app:acme/prod/API_KEY', 'super-secret-value')
		expect(ref.startsWith('vault:')).toBe(true)
		expect(await vault.getSecret(ref)).toBe('super-secret-value')

		const row = await raw.prepare('SELECT * FROM vault').first<Record<string, unknown>>()
		expect(JSON.stringify(row)).not.toContain('super-secret-value')
		expect(typeof row?.created_at).toBe('number')
		expect(row?.rotated_at).toBeNull()

		await vault.rotate(ref, 'rotated-value')
		expect(await vault.getSecret(ref)).toBe('rotated-value')
		expect(typeof (await raw.prepare('SELECT * FROM vault').first<Record<string, unknown>>())?.rotated_at).toBe('number')

		expect(await vault.delete(ref)).toBe(true)
		expect(await vault.delete(ref)).toBe(false)
		await expect(vault.getSecret(ref)).rejects.toThrow()
	})

	test('the scope CHECK admits app and platform scopes, but no retired global scope', async () => {
		await reset()
		const vault = await Vault.create(raw, kek())
		await vault.putSecret('app', 'app:acme/API_KEY', 'v')
		await vault.putSecret('platform', 'platform:github-source:a:webhook', 'hook')
		await expect(
			raw.prepare('INSERT INTO vault (id, scope, label, ciphertext, value_iv, wrapped_dek, dek_iv) VALUES (?, ?, ?, ?, ?, ?, ?)')
				.bind(uuidv7(), 'global', null, 'c', 'i', 'w', 'd')
				.run(),
		).rejects.toThrow()
	})

	test('a MASTER-KEY rotation re-wraps every DEK without touching a value', async () => {
		await reset()
		const oldKek = kek()
		const newKek = kek()
		const vault = await Vault.create(raw, oldKek)
		const a = await vault.putSecret('app', 'a', 'value-a')
		const b = await vault.putSecret('app-env', 'b', 'value-b')

		expect(await vault.reencryptAll(newKek)).toBe(2)
		// The OLD key can no longer open them; the new one can, and the values are unchanged.
		await expect(vault.getSecret(a)).rejects.toThrow()
		const rotated = await Vault.create(raw, newKek)
		expect(await rotated.getSecret(a)).toBe('value-a')
		expect(await rotated.getSecret(b)).toBe('value-b')
	})
})

describe.skipIf(!hasPostgres)('GitHub source connection persistence on Postgres', () => {
	test('copies singleton evidence, then drops it with every legacy row, leaving a legacy-bound app closed', async () => {
		if (postgresUrl === null) throw new Error('Postgres fixture is unavailable')
		const schema = `github_upgrade_${Math.random().toString(36).slice(2, 10)}`
		const admin = PostgresDatabase.connect(postgresUrl, { max: 1 })
		let upgrade: PostgresDatabase | null = null
		try {
			await admin.prepare(`CREATE SCHEMA ${schema}`).run()
			upgrade = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 1 })
			const upgradeDatabase = upgrade
			const migrations = postgresMigrations()
			// Anchored by NAME, not by an offset: `slice(0, -1)` silently stops exercising the real upgrade
			// plan the moment another migration is added (which `65bc44b` already had to fix once).
			const keyedIndex = migrations.findIndex((migration) => migration.name.startsWith('0017_'))
			expect(keyedIndex).toBeGreaterThan(0)
			await applyMigrations(upgrade, migrations.slice(0, keyedIndex))
			await upgrade.prepare(`INSERT INTO github_source_connections (
				singleton, connection_id, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
				credential_sha256, webhook_url, webhook_secret_ref, installation_id,
				installation_account_login, installation_selection, verified_repositories_json,
				requested_repositories_json, connected_by, connected_at, verified_at, version
			) VALUES (1, 'legacy-connection', '123', 'legacy-app', 'https://github.com/apps/legacy-app', 'Acme', 'legacy-app', 0,
				?, 'https://control.example/webhooks/github', 'vault:legacy-webhook', 45,
				'acme', 'all', '["acme/app"]', '["acme/app"]', 'principal-1', 800, 900, 3)`)
				.bind('c'.repeat(64))
				.run()
			for (const [id, installationId] of [['zerops-match', 45], ['cloudflare-only', 45]] as const) {
				await upgradeDatabase.prepare('INSERT INTO apps (id, repo_url, github_installation_id) VALUES (?, ?, ?)')
					.bind(id, `github.com/acme/${id}`, installationId)
					.run()
			}
			for (const [id, provider] of [['zerops-match', 'zerops'], ['cloudflare-only', 'cloudflare']] as const) {
				await upgradeDatabase.prepare(`INSERT INTO app_envs (
					app_id, env, provider, provider_target_json, provider_artifact_json
				) VALUES (?, 'prod', ?, '{}', '{}')`).bind(id, provider).run()
			}
			await upgrade.prepare(`INSERT INTO github_source_setup_attempts (
				id, status, phase, version, initiated_by, expected_origin, desired_owner, desired_app_name,
				desired_public, requested_repositories_json, created_at, updated_at, expires_at
			) VALUES ('repair', 'repair_required', 'awaiting_manifest_callback', 1, 'principal-1',
				'https://control.example', 'repair-owner', 'repair-app', 0, '[]', 1, 1, 2)`)
				.run()

			await applyMigrations(upgrade, migrations)

			expect(await upgrade.prepare(`SELECT to_regclass('github_source_connections')::text AS relation`).first<{ relation: string | null }>())
				.toEqual({ relation: null })
			const { results: keyed } = await upgrade.prepare('SELECT connection_id FROM github_source_connections_keyed')
				.all<{ connection_id: string }>()
			expect(keyed).toEqual([])
			const upgraded = createControlRepositories(upgrade)
			// The 0017 backfill still ran, so the row keeps naming a connection that is gone. It fails
			// closed rather than resolving to another organization's credential.
			const { results: apps } = await upgrade.prepare('SELECT id, github_connection_id FROM apps ORDER BY id')
				.all<{ id: string; github_connection_id: string | null }>()
			expect(apps).toEqual([
				{ id: 'cloudflare-only', github_connection_id: null },
				{ id: 'zerops-match', github_connection_id: 'legacy-connection' },
			])
			await expect(upgraded.registry.getZeropsSourceBinding('zerops-match', 'prod')).rejects.toThrow('incomplete')
			expect(await upgraded.registry.getZeropsSourceBinding('cloudflare-only', 'prod')).toBeNull()
			// 0018 removes only adoption attempts; repair evidence survives and still blocks a new setup.
			const vault = await Vault.create(upgrade, kek())
			const manifestState = await vault.prepareSecret('platform', githubManifestStateSecretLabel('blocked-by-repair'), 'opaque-state')
			await expect(upgraded.githubConnections.beginAttemptWithManifestState({
				id: 'blocked-by-repair',
				stateHash: 'a'.repeat(64),
				initiatedBy: 'principal-1',
				expectedOrigin: 'https://control.example',
				desiredOwner: 'other',
				desiredAppName: 'other',
				desiredPublic: false,
				requestedRepositories: [],
				expiresAt: now() + 60,
			}, manifestState)).rejects.toThrow('could not be started')
			expect(await upgraded.githubConnections.getAttempt('blocked-by-repair')).toBeNull()
			expect((await upgraded.githubConnections.getWorkflowAttempt())?.id).toBe('repair')
			await expect(vault.getSecret(manifestState.ref)).rejects.toThrow('unresolvable vault ref')

			const insertKeyedConnection = (connectionId: string, owner: string, installationId: number) =>
				upgradeDatabase.prepare(`INSERT INTO github_source_connections_keyed (
					connection_id, transport_kind, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
					credential_sha256, webhook_url, webhook_secret_ref, installation_id,
					installation_account_login, installation_selection, verified_repositories_json,
					requested_repositories_json, connected_by, connected_at, verified_at, version
				) VALUES (?, 'keyed-v2', '123', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'all', '["acme/app"]', '["acme/app"]', 'principal-1', 800, 900, 1)`)
					.bind(
						connectionId,
						`${connectionId}-app`,
						`https://github.com/apps/${connectionId}-app`,
						owner,
						`${connectionId}-app`,
						'c'.repeat(64),
						`https://control.example/webhooks/github/${connectionId}`,
						`vault:${connectionId}-webhook`,
						installationId,
						owner.toLowerCase(),
					)
					.run()
			await insertKeyedConnection('keyed-beta', 'Beta', 46)
			await insertKeyedConnection('keyed-gamma', 'Gamma', 47)
			await expect(insertKeyedConnection('keyed-beta-duplicate', 'beta', 48)).rejects.toThrow()
			const firstPage = await upgraded.githubConnections.listConnections({ limit: 1 })
			expect(firstPage.items.map((connection) => connection.connectionId)).toEqual(['keyed-beta'])
			expect(firstPage.nextCursor).toBe('keyed-beta')
			expect((await upgraded.githubConnections.listConnections({ cursor: firstPage.nextCursor ?? '', limit: 2 })).items
				.map((connection) => connection.connectionId)).toEqual(['keyed-gamma'])
			await expect(
				upgrade.prepare(
					`UPDATE github_source_connections_keyed SET transport_kind = 'legacy-v1' WHERE connection_id = 'keyed-beta'`,
				).run(),
			).rejects.toThrow('immutable')
			expect(
				await upgraded.registry.replaceAppGitHubSourceBinding('cloudflare-only', { connectionId: null, installationId: 45 }),
			).toMatchObject({ github_connection_id: null, github_installation_id: 45 })
		} finally {
			await upgrade?.close()
			await admin.prepare(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).run()
			await admin.close()
		}
	})

	test('uses the same callback CAS and atomic platform-secret checkpoint', async () => {
		await reset()
		const vault = await Vault.create(raw, kek())
		const attemptId = uuidv7()
		const manifestState = await vault.prepareSecret('platform', githubManifestStateSecretLabel(attemptId), 'opaque-state')
		const started = await db.githubConnections.beginAttemptWithManifestState({
			id: attemptId,
			stateHash: 'a'.repeat(64),
			initiatedBy: 'principal-1',
			expectedOrigin: 'https://control.example',
			desiredOwner: 'acme',
			desiredAppName: 'fabrika-source',
			desiredPublic: false,
			requestedRepositories: ['acme/app'],
			expiresAt: now() + 60,
		}, manifestState)
		const claimed = await db.githubConnections.claimCallback('a'.repeat(64), 'principal-1')
		if (claimed === null) throw new Error('callback claim failed')
		const recovery = await vault.prepareSecret('platform', githubRecoverySecretLabel(started.id), 'one-time-credential')
		const stored = await db.githubConnections.storeSecretAndCheckpoint(
			started.id,
			claimed.version,
			'exchange_claimed',
			'recovery_stored',
			'recovery',
			recovery,
		)
		expect(stored?.phase).toBe('recovery_stored')
		expect(await vault.getSecretForPurpose(recovery.ref, { scope: 'platform', label: githubRecoverySecretLabel(started.id) })).toBe(
			'one-time-credential',
		)
		expect(await db.githubConnections.claimCallback('a'.repeat(64), 'principal-1')).toBeNull()
	})

	test('two real connections have exactly one atomic secret-checkpoint CAS winner', async () => {
		await reset()
		if (postgresUrl === null || fixture === null) throw new Error('Postgres fixture is unavailable')
		const secondRaw = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 1 })
		try {
			const masterKey = kek()
			const vault = await Vault.create(raw, masterKey)
			const attemptId = uuidv7()
			const manifestState = await vault.prepareSecret('platform', githubManifestStateSecretLabel(attemptId), 'opaque-state')
			const started = await db.githubConnections.beginAttemptWithManifestState({
				id: attemptId,
				stateHash: 'b'.repeat(64),
				initiatedBy: 'principal-1',
				expectedOrigin: 'https://control.example',
				desiredOwner: 'acme',
				desiredAppName: 'fabrika-source',
				desiredPublic: false,
				requestedRepositories: [],
				expiresAt: now() + 60,
			}, manifestState)
			const claimed = await db.githubConnections.claimCallback('b'.repeat(64), 'principal-1')
			if (claimed === null) throw new Error('callback claim failed')
			const first = await vault.prepareSecret('platform', githubRecoverySecretLabel(started.id), 'first')
			const second = await vault.prepareSecret('platform', githubRecoverySecretLabel(started.id), 'second')
			const barrier = new TwoConnectionBarrier()
			const left = new GitHubConnectionStore(new PostgresBarrierDatabase(raw, barrier))
			const right = new GitHubConnectionStore(new PostgresBarrierDatabase(secondRaw, barrier))
			const outcomes = await Promise.allSettled([
				left.storeSecretAndCheckpoint(started.id, claimed.version, 'exchange_claimed', 'recovery_stored', 'recovery', first),
				right.storeSecretAndCheckpoint(started.id, claimed.version, 'exchange_claimed', 'recovery_stored', 'recovery', second),
			])
			expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
			expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1)
			expect((await raw.prepare('SELECT COUNT(*)::int AS count FROM vault').first<{ count: number }>())?.count).toBe(1)
			expect((await db.githubConnections.getAttempt(started.id))?.phase).toBe('recovery_stored')
		} finally {
			await secondRaw.close()
		}
	})

	test('two real connections have exactly one atomic connection-publish CAS winner', async () => {
		await reset()
		if (postgresUrl === null || fixture === null) throw new Error('Postgres fixture is unavailable')
		const secondRaw = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 1 })
		try {
			const vault = await Vault.create(raw, kek())
			const store = db.githubConnections
			const attemptId = uuidv7()
			const manifestState = await vault.prepareSecret('platform', githubManifestStateSecretLabel(attemptId), 'opaque-state')
			const started = await store.beginAttemptWithManifestState({
				id: attemptId,
				stateHash: 'c'.repeat(64),
				initiatedBy: 'principal-1',
				expectedOrigin: 'https://control.example',
				desiredOwner: 'acme',
				desiredAppName: 'fabrika-source',
				desiredPublic: false,
				requestedRepositories: ['acme/app'],
				expiresAt: now() + 60,
			}, manifestState)
			const claimed = await store.claimCallback('c'.repeat(64), 'principal-1')
			if (claimed === null) throw new Error('callback claim failed')
			const recovery = await vault.prepareSecret('platform', githubRecoverySecretLabel(started.id), 'recovery')
			const recovered = await store.storeSecretAndCheckpoint(
				started.id,
				claimed.version,
				'exchange_claimed',
				'recovery_stored',
				'recovery',
				recovery,
			)
			if (recovered === null) throw new Error('recovery checkpoint failed')
			const written = await store.checkpoint(started.id, recovered.version, 'recovery_stored', 'source_bundle_written', {
				credentialSha256: 'd'.repeat(64),
			})
			if (written === null) throw new Error('source write checkpoint failed')
			const activated = await store.checkpoint(started.id, written.version, 'source_bundle_written', 'source_activated', {
				appId: '123',
				appSlug: 'fabrika-source',
				appHtmlUrl: 'https://github.com/apps/fabrika-source',
			})
			if (activated === null) throw new Error('source activation checkpoint failed')
			const webhook = await vault.prepareSecret('platform', githubWebhookSecretLabel(started.id), 'webhook')
			const webhookStored = await store.storeSecretAndCheckpoint(
				started.id,
				activated.version,
				'source_activated',
				'webhook_secret_stored',
				'webhook',
				webhook,
			)
			if (webhookStored === null) throw new Error('webhook checkpoint failed')
			const webhookConfigured = await store.checkpoint(started.id, webhookStored.version, 'webhook_secret_stored', 'webhook_configured')
			if (webhookConfigured === null) throw new Error('webhook config checkpoint failed')
			const verified = await store.checkpoint(started.id, webhookConfigured.version, 'webhook_configured', 'configuration_verified')
			if (verified === null) throw new Error('configuration verification checkpoint failed')
			const ready = await store.discardRecoveryAndCheckpoint(started.id, verified.version)
			if (ready === null) throw new Error('recovery discard failed')

			const barrier = new TwoConnectionBarrier()
			const left = new GitHubConnectionStore(new PostgresBarrierDatabase(raw, barrier))
			const right = new GitHubConnectionStore(new PostgresBarrierDatabase(secondRaw, barrier))
			const input: PublishGitHubConnectionInput = {
				attemptId: started.id,
				expectedVersion: ready.version,
				webhookUrl: `https://control.example/webhooks/github/${started.id}`,
				installationId: 45,
				installationAccountLogin: 'acme',
				installationSelection: 'selected',
				verifiedRepositories: ['acme/app'],
				verifiedAt: now(),
			}
			const outcomes = await Promise.allSettled([left.publishConnection(input), right.publishConnection(input)])
			expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
			expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1)
			expect(
				await raw.prepare('SELECT transport_kind FROM github_source_connections_keyed WHERE connection_id = ?')
					.bind(started.id)
					.first<{ transport_kind: string }>(),
			).toEqual({ transport_kind: 'keyed-v2' })
			expect((await store.getAttempt(started.id))?.status).toBe('completed')
		} finally {
			await secondRaw.close()
		}
	})
})

describe.skipIf(!hasPostgres)('the deploy queue, as a table', () => {
	test('a message survives send → claim → handler → ack, and the payload round-trips', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'prod'))
		const run = await db.runs.createRun({ id: uuidv7(), appId: 'acme', env: 'prod', ref: 'refs/heads/main', trigger: 'manual' })

		const queue = new PostgresJobQueue<DeployJobMessage>(raw, { queue: 'vozka-deploy' })
		await queue.send({ runId: run.id })

		const claimed = await queue.claim({ limit: 5, visibilityTimeoutMs: 60_000, decode: (p) => decode(p) })
		expect(claimed).toHaveLength(1)
		expect(claimed[0]?.payload.runId).toBe(run.id)
		// int4, so the attempt counters decode as numbers rather than strings.
		expect(claimed[0]?.attempts).toBe(1)
		expect(claimed[0]?.maxAttempts).toBe(5)

		await queue.ack(claimed[0]?.id ?? '')
		expect(await queue.claim({ limit: 5, visibilityTimeoutMs: 60_000, decode: (p) => decode(p) })).toHaveLength(0)
	})

	test('an uncertain provider response leaves a durable effect fence even though the lease releases', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'prod'))
		const run = await db.runs.createRun({ id: uuidv7(), appId: 'acme', env: 'prod', ref: 'refs/heads/main', trigger: 'manual' })

		const failingProvider = {
			...fakeControlProvider,
			deploy: () => Promise.reject(new Error('provider unavailable')),
		}
		const result = await runDeployJob(env(), failingProvider, { runId: run.id })
		expect(result.status).toBe('running')
		const after = await db.runs.getRun(run.id)
		expect(after?.status).toBe('running')
		expect(after?.exit_code).toBeNull()
		expect(await db.runs.hasUnresolvedEffect('acme', 'prod')).toBe(true)
		// The expiring lease is independent of the durable unknown-effect fence.
		expect(await new SqlDeployLocks(raw).acquire('acme:prod', 'next-run', 60_000)).toBe(true)
	})

	test('a CONTENDED run is deferred and re-enqueued, never double-run', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'prod'))
		const run = await db.runs.createRun({ id: uuidv7(), appId: 'acme', env: 'prod', ref: 'refs/heads/main', trigger: 'manual' })
		// Somebody else holds the app-env lease.
		await new SqlDeployLocks(raw).acquire('acme:prod', 'other-run', 60_000)

		const assembled = env()
		expect((await runDeployJob(assembled, fakeControlProvider, { runId: run.id })).status).toBe('deferred')

		// Left pending, and a FRESH message is waiting (delayed) rather than a retry being consumed.
		expect((await db.runs.getRun(run.id))?.status).toBe('pending')
		const { results } = await raw.prepare('SELECT attempts FROM jobs').all<{ attempts: number }>()
		expect(results).toHaveLength(1)
		expect(results[0]?.attempts).toBe(0)
	})
})

describe.skipIf(!hasPostgres)('the Bun entrypoint, end to end on Postgres', () => {
	test('serves liveness, the API and the SPA fallback from one handler', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		const origin = 'http://localhost:18291'
		const handler = createFetchHandler({ ...env(), FABRIKA_CONTROL_DOMAIN: origin }, fakeControlProvider, unavailableSourceConnection('harbor'))

		// The process-level liveness route is claimed before the SPA fallback.
		expect((await handler(new Request('http://localhost:18291/healthz'))).status).toBe(200)
		// …and the Worker's own health route, unchanged, so one monitor works on both platforms.
		expect((await handler(new Request('http://localhost:18291/api/health'))).status).toBe(200)

		// The real ACL-gated control surface, against the real database. The admin token stands in for
		// what the proxy injects, so this exercises the routing rather than the auth.
		const apps: unknown = await (await handler(
			new Request('http://localhost:18291/api/rpc', {
				method: 'POST',
				headers: { [PROXY_TOKEN_HEADER]: adminToken, origin, 'content-type': 'application/json' },
				body: JSON.stringify({ method: 'apps.list', input: null }),
			}),
		)).json()
		expect(JSON.stringify(apps)).toContain('acme')

		// Anything unrouted is the SPA — the `ASSETS` binding's replacement.
		expect(await (await handler(new Request('http://localhost:18291/apps/acme'))).text()).toContain('spa')
	})

	test('an unhandled throw answers an opaque 500, not Bun default error page', async () => {
		// Bun's default error page embeds the exception message AND the surrounding source lines in the
		// response body. The Workers runtime does not, so this is the one place the two entrypoints would
		// have differed in what they show an attacker. Reproduced with an ASSETS port that throws.
		const handler = createFetchHandler(
			{
				...env(),
				ASSETS: {
					fetch: () => {
						throw new Error('assets exploded with CLOUDFLARE_API_TOKEN=looks-like-a-secret')
					},
				},
			},
			fakeControlProvider,
			unavailableSourceConnection('harbor'),
		)
		const response = await handler(new Request('http://localhost:18291/anything'))
		expect(response.status).toBe(500)
		const text = await response.text()
		expect(text).toBe('internal error')
		expect(text).not.toContain('looks-like-a-secret')
	})

	test('the maintenance pass polls, enqueues and sweeps against the real schema', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'prod', { triggerRef: 'refs/heads/main' }))
		const stale = await db.runs.createRun({ id: uuidv7(), appId: 'acme', env: 'prod', ref: 'refs/heads/main', trigger: 'manual' })
		await raw.prepare('UPDATE runs SET created_at = ? WHERE id = ?').bind(now() - 86_400, stale.id).run()

		// A one-entry Atom feed with a new head sha, served locally — no test in this repo reaches github.com.
		const feed = `<feed><entry><id>tag:github.com,2008:Grit::Commit/${'a'.repeat(40)}</id></entry></feed>`
		const summary = await runMaintenance(env(), {
			now,
			fetch: () => Promise.resolve(new Response(feed, { status: 200, headers: { etag: 'W/"1"' } })),
		})

		expect(summary.poll).toEqual({ polled: 1, triggered: 1, unchanged: 0, errored: 0, skipped: 0 })
		expect(summary.swept).toBe(1)
		// The sweep reaped the aged run; the poll created a fresh one and enqueued it into `jobs`.
		expect((await db.runs.getRun(stale.id))?.status).toBe('failed')
		expect((await db.runs.listRuns({ limit: 10, appId: 'acme' })).filter((r) => r.trigger === 'poll')).toHaveLength(1)
		expect((await raw.prepare('SELECT count(*)::int AS n FROM jobs').first<{ n: number }>())?.n).toBe(1)
		expect((await db.polling.getRepoPollState('acme', 'prod'))?.last_seen_sha).toBe('a'.repeat(40))
	})

	test('maintenance repairs a clean swept release through the production dependency wiring', async () => {
		await reset()
		await db.registry.createApp({ id: 'acme', repoUrl: 'github.com/acme/app' })
		await db.registry.upsertAppEnv(providerEnvironment('acme', 'prod'))
		const stale = await db.runs.createRun({ id: uuidv7(), appId: 'acme', env: 'prod', ref: 'main', trigger: 'manual' })
		await raw.prepare('UPDATE runs SET created_at = ? WHERE id = ?').bind(now() - 86_400, stale.id).run()
		await db.operationsReleases.project(
			stale.id,
			JSON.stringify({
				runId: stale.id,
				coordinate: { appId: 'acme', environment: 'prod' },
				phase: 'started',
				providerRunId: null,
				outcome: null,
				artifactState: 'not_applicable',
				release: { kind: 'unavailable', reason: 'missing_commit' },
				observedAt: (now() - 86_400) * 1000,
			}),
		)
		await db.operationsReleases.markApplied(stale.id, 1)
		const absent = await db.runs.createRun({ id: uuidv7(), appId: 'acme', env: 'prod', ref: 'main', trigger: 'manual' })
		await db.runs.markRunFinished(absent.id, 'succeeded', 0)
		const requests: OperationsReleaseReconcileRequestV1[] = []
		const summary = await runMaintenance({
			...env(),
			OPERATIONS_SYNC_KEY: 'maintenance-release-key-with-at-least-32-bytes',
			OPERATIONS: {
				async fetch(request) {
					const decoded: unknown = await request.json()
					const payload = parseOperationsReleaseRequest(decoded)
					requests.push(payload)
					return Response.json({ protocolVersion: 1, revision: payload.revision, outcome: 'applied' })
				},
			},
		}, { operations: async () => ({ outcome: 'disabled', revision: null }) })
		expect(summary.swept).toBe(1)
		expect(summary.releases).toEqual({ applied: 1, failed: 0, pending: 0 })
		expect(requests).toHaveLength(1)
		expect(requests[0]).toMatchObject({ runId: stale.id, phase: 'terminal', outcome: 'failed', revision: 2 })
		expect(await db.operationsReleases.get(absent.id)).toBeNull()
	})
})

/** Narrow a queue payload without a cast (the consumer's own decoder, restated for the claim call). */
function decode(payload: unknown): DeployJobMessage {
	const runId: unknown = payload === null || typeof payload !== 'object' ? undefined : Reflect.get(payload, 'runId')
	if (typeof runId !== 'string') {
		throw new Error('bad payload')
	}
	return { runId }
}

/**
 * The `Env` `node/runtime.ts` would assemble from `process.env`, built by hand so it binds the
 * SCHEMA-SCOPED pool this fixture owns instead of opening a second one. Everything else — the routing,
 * the consumer, the maintenance pass — is exactly what runs in production.
 *
 * The IAM binding is the suite's JWKS stub. Provider selection is injected separately.
 */
function env(): Env {
	const blobs = new Map<string, string>()
	const logs: BlobStore = {
		put(key, value) {
			blobs.set(key, typeof value === 'string' ? value : '')
			return Promise.resolve()
		},
		get(key) {
			const found = blobs.get(key)
			return Promise.resolve(found === undefined ? null : { body: new Response(found).body ?? new ReadableStream(), text: () => Promise.resolve(found) })
		},
		delete(key) {
			blobs.delete(key)
			return Promise.resolve()
		},
	}
	return {
		DB: raw,
		REPOSITORIES: db,
		ASSETS: { fetch: () => Promise.resolve(new Response('<!doctype html>spa', { headers: { 'content-type': 'text/html' } })) },
		RUN_LOGS: logs,
		DEPLOY_QUEUE: new PostgresJobQueue<DeployJobMessage>(raw, { queue: 'vozka-deploy' }),
		WAIT_UNTIL: () => {},
		REPO_EVENTS: new FakeRepoSource(),
		ENVIRONMENT: 'local',
		...testIamEnv,
		// No feed fetch happens in these tests (the poller needs a resolvable feed), so the maintenance
		// pass exercises the QUERIES; the poll logic itself is covered by repo-poll.test.ts.
	}
}
