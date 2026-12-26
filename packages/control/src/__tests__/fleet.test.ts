// `fleet.list`: every environment of the installation in one answer. Through the real RPC router and the shipped SQL, on
// SQLite always and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import type { AuthContext } from '@fabrika/auth'
import type { FleetDto, FleetEnvironmentDto } from '@fabrika/control-contract'
import { type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import type { ControlProvider } from '@fabrika/provider-contract'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { PLATFORM_WINDOW } from '../approval/readers'
import { createControlRepositories } from '../db'
import type { ControlRpcDeps } from '../services'
import { createHarness } from './helpers/harness'
import { authWithActions, authWithPermissions } from './helpers/iam'
import { fixtureRuns } from './helpers/lock'
import { createPostgres, emptyRegistry, hasPostgres, POSTGRES_SETUP_TIMEOUT_MS, type PostgresFixture, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'

if (!hasPostgres) console.warn(`fleet.test.ts Postgres half ${skipReason}`)

let postgres: PostgresFixture | null = null
beforeAll(async () => {
	if (hasPostgres) postgres = await createPostgres('control_fleet')
}, POSTGRES_SETUP_TIMEOUT_MS)
afterAll(async () => {
	await postgres?.close()
})

interface Backend {
	db: SqlDatabase
	close(): Promise<void>
}

const backends: { name: string; skip: boolean; open(): Promise<Backend> }[] = [
	{
		name: 'sqlite',
		skip: false,
		open: () => {
			const harness = createHarness()
			return Promise.resolve({ db: harness.d1, close: () => Promise.resolve(harness.sqlite.close()) })
		},
	},
	{
		name: 'postgres',
		skip: !hasPostgres,
		open: async () => {
			if (postgres === null) throw new Error('no Postgres fixture')
			await emptyRegistry(postgres.db)
			return { db: postgres.db, close: () => Promise.resolve() }
		},
	},
]

const backingUp: ControlProvider = {
	...fakeControlProvider,
	dataOperations: () => true,
	databaseExports: { start: () => Promise.resolve(), status: () => Promise.resolve(null), stop: () => Promise.resolve(), partsKey: () => '' },
}
const REQUIRED = ['app.manage', 'deploy.read', 'namespace.manage']
const reader = authWithActions([...REQUIRED, 'data.read'])

/** The older minors of the window, its newest first. */
const OLDER = PLATFORM_WINDOW.readers.map((reader) => reader.minor).slice(1)
const FLOOR = OLDER.at(-1) ?? ''

for (const backend of backends) {
	describe.skipIf(backend.skip)(`fleet.list (${backend.name})`, () => {
		let opened: Backend | null = null
		afterEach(async () => {
			await opened?.close()
			opened = null
		})

		async function world() {
			opened = await backend.open()
			const { db } = opened
			const repositories = createControlRepositories(db)
			const insert = async (table: string, row: Record<string, string | number | null>) => {
				const columns = Object.keys(row)
				await db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).bind(...Object.values(row))
					.run()
			}
			const update = async (appId: string, env: string, row: Record<string, string | number | null>) => {
				const set = Object.keys(row).map((column) => `${column} = ?`).join(', ')
				await db.prepare(`UPDATE app_envs SET ${set} WHERE app_id = ? AND env = ?`).bind(...Object.values(row), appId, env).run()
			}
			/** A run in the order it is seeded, created now unless it says when. */
			const run = async (
				appId: string,
				env: string,
				row: { finishedAt: number; status?: string; deployedAt?: number; snapshot?: string; createdAt?: number },
			) => {
				const id = uuidv7()
				await insert('runs', {
					id,
					app_id: appId,
					env,
					ref: 'refs/heads/main',
					commit_sha: row.finishedAt.toString(16).padStart(40, '0'),
					trigger: 'manual',
					actor: 'user:ada',
					status: row.status ?? 'succeeded',
					finished_at: row.finishedAt,
					deployed_at: row.deployedAt ?? null,
					snapshot_json: row.snapshot ?? null,
					...(row.createdAt === undefined ? {} : { created_at: row.createdAt }),
				})
				return id
			}
			const backup = async (appId: string, env: string, finishedAt: number, state = 'succeeded', rewound = 0) => {
				const id = uuidv7()
				const operation = {
					id,
					app_id: appId,
					env,
					kind: 'backup',
					step: 'backup',
					target_mode: 'open',
					generation: 1,
					state: 'succeeded',
					actor: 'schedule',
					created_at: 1,
					updated_at: 1,
				}
				await insert('app_env_data_operations', operation)
				await insert('app_env_backups', {
					id,
					app_id: appId,
					env,
					operation_id: id,
					object: 'main',
					dump_id: id,
					state,
					created_at: finishedAt - 5,
					finished_at: finishedAt,
					rehearsal: 'pending',
					rewound,
				})
			}
			const workspace = async (appId: string, env: string, createdAt: number, abandonedAt: number | null = null) => {
				const id = uuidv7()
				await insert('workspaces', {
					id,
					app_id: appId,
					env,
					owner_id: 'p-ada',
					branch: `fabrika/${id}`,
					base_sha: 'a'.repeat(40),
					title: 't',
					created_at: createdAt,
					abandoned_at: abandonedAt,
				})
				return id
			}
			const list = async (auth: AuthContext = reader, provider: ControlProvider = backingUp): Promise<Response> => {
				const deps: ControlRpcDeps = {
					repositories,
					auth,
					queue: { send: () => Promise.resolve() },
					logs: { get: () => Promise.resolve(null) },
					provider,
					cancelRun: () => Promise.resolve(),
				}
				return rpcResult(rpcRequest('fleet.list'), deps)
			}
			const fleet = async (provider?: ControlProvider): Promise<FleetDto> => {
				const response = await list(reader, provider)
				expect(response.status).toBe(200)
				return response.json()
			}
			return { db, repositories, insert, update, run, backup, workspace, list, fleet }
		}

		const bare = (appId: string, env: string): Omit<FleetEnvironmentDto, 'createdAt'> => ({
			appId,
			env,
			kind: 'standard',
			domain: null,
			publicOrigin: null,
			protected: false,
			authoring: false,
			ownerId: null,
			namespaceId: null,
			published: null,
			lastRelease: null,
			framework: null,
			sandboxes: null,
			workspaces: { open: 0, oldestCreatedAt: null },
			backup: { lastSucceededAt: null, daily: false },
		})

		test('answers every environment of every application, by application and environment, with what Control knows of each', async () => {
			const w = await world()
			const { registry } = w.repositories
			await registry.createApp({ id: 'wiki', repoUrl: 'github.com/acme/wiki' })
			await registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', ownerId: 'p-ada' })
			await registry.upsertAppEnv(providerEnvironment('wiki', 'stage'))
			await registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
			await registry.createDeploymentNamespace({
				id: 'ns-prod',
				env: 'prod',
				provider: TEST_PROVIDER_ID,
				exclusiveAppId: null,
				providerTargetJson: '{}',
				state: 'ready',
			})
			await registry.upsertAppEnv({
				...providerEnvironment('notes', 'prod', { domain: 'notes.example.test', publicOrigin: 'https://notes.example.test' }),
				namespaceId: 'ns-prod',
			})
			await registry.upsertAppEnv({ ...providerEnvironment('notes', 'qa'), authoring: true })

			// A rollback published an older run than the newest that deployed, which failed at a later step and serves all the
			// same; the runs after both deployed nothing.
			const published = await w.run('notes', 'prod', { finishedAt: 100, deployedAt: 99 })
			await w.run('notes', 'prod', { finishedAt: 150, deployedAt: 149 })
			const released = await w.run('notes', 'prod', { finishedAt: 200, status: 'failed', deployedAt: 199 })
			await w.run('notes', 'prod', { finishedAt: 300 })
			await w.run('notes', 'prod', { finishedAt: 400, status: 'failed', snapshot: '{}' })
			await w.update('notes', 'prod', {
				published_run_id: published,
				published_snapshot_json: '{}',
				published_framework: `${FLOOR}.2`,
				published_framework_run_id: published,
				created_at: 10,
				suspended_at: 600,
			})
			// An older Control's success stored a snapshot and no `deployed_at`.
			const older = await w.run('wiki', 'stage', { finishedAt: 50, snapshot: '{}' })
			await w.run('wiki', 'stage', { finishedAt: 60 })

			await w.backup('notes', 'prod', 1_000)
			await w.backup('notes', 'prod', 2_000)
			await w.backup('notes', 'prod', 3_000, 'failed')
			await w.backup('notes', 'prod', 4_000, 'succeeded', 1)
			await w.insert('app_env_backup_schedules', { app_id: 'notes', env: 'prod', daily: 0, actor: 'user:ada', updated_at: 1 })
			await w.insert('app_env_backup_schedules', { app_id: 'notes', env: 'stage', daily: 1, actor: 'user:ada', updated_at: 1 })

			await w.workspace('notes', 'qa', 70)
			await w.workspace('notes', 'qa', 80)
			await w.workspace('notes', 'qa', 60, 65)

			const answer = await w.fleet()
			expect(answer.platform).toEqual({ release: PLATFORM_WINDOW.platform, floor: FLOOR })
			expect(answer.orphanedSandboxHosts).toEqual([])
			const createdAt = expect.any(Number)
			expect(answer.items).toEqual([
				{
					...bare('notes', 'prod'),
					domain: 'notes.example.test',
					publicOrigin: 'https://notes.example.test',
					protected: true,
					ownerId: 'p-ada',
					namespaceId: 'ns-prod',
					createdAt: 10,
					suspendedAt: 600,
					published: { runId: published, commitSha: '64'.padStart(40, '0'), actor: 'user:ada', finishedAt: 100 },
					lastRelease: { runId: released, commitSha: 'c8'.padStart(40, '0'), actor: 'user:ada', finishedAt: 200 },
					framework: { release: `${FLOOR}.2`, standing: 'floor' },
					backup: { lastSucceededAt: 2_000, daily: false },
				},
				{ ...bare('notes', 'qa'), authoring: true, ownerId: 'p-ada', createdAt, workspaces: { open: 2, oldestCreatedAt: 70 } },
				{ ...bare('notes', 'stage'), ownerId: 'p-ada', createdAt },
				{
					...bare('wiki', 'stage'),
					createdAt,
					lastRelease: { runId: older, commitSha: '32'.padStart(40, '0'), actor: 'user:ada', finishedAt: 50 },
				},
			])
		})

		test('says where each pinned framework stands, and nothing of one it does not know', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			const pins: [string, string | null, FleetEnvironmentDto['framework']][] = [
				['a', PLATFORM_WINDOW.platform, { release: PLATFORM_WINDOW.platform, standing: 'current' }],
				['b', `${OLDER[0]}.1`, { release: `${OLDER[0]}.1`, standing: 'behind' }],
				['c', `${FLOOR}.0`, { release: `${FLOOR}.0`, standing: 'floor' }],
				['d', '0.1.0', { release: '0.1.0', standing: 'refused' }],
				['e', null, null],
			]
			for (const [env, pin] of pins) {
				await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', env))
				await w.update('notes', env, { published_run_id: `run-${env}`, published_framework: pin, published_framework_run_id: `run-${env}` })
			}
			expect((await w.fleet()).items.map((item) => [item.env, item.framework])).toEqual(pins.map(([env, , framework]) => [env, framework]))
		})

		test('names no framework once a Control from before the column published, until the next publication names it again', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
			const owned = fixtureRuns(w.repositories.runs, new SqlDeployLocks(w.db))
			const publish = async (generation: number, framework: string) => {
				const { id } = await w.repositories.runs.createRun({
					id: uuidv7(),
					appId: 'notes',
					env: 'stage',
					ref: 'main',
					trigger: 'manual',
					actor: 'user:ada',
				})
				await owned.start(id, 'logs')
				await owned.snapshot(id, '{}')
				expect(await owned.publish(id, { generation, protectionRevision: 0 }, '{}', framework)).toBe(true)
				await owned.finish(id, 'succeeded', 0)
			}
			const framework = async () => (await w.fleet()).items[0]?.framework

			await publish(0, `${FLOOR}.1`)
			expect(await framework()).toEqual({ release: `${FLOOR}.1`, standing: 'floor' })

			const older = await w.run('notes', 'stage', { finishedAt: 100, deployedAt: 99, snapshot: '{}' })
			await w.db.prepare(`UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ?, generation = generation + 1 WHERE app_id = 'notes'`)
				.bind(older, '{}').run()
			expect((await w.fleet()).items[0]).toMatchObject({ published: { runId: older }, framework: null })

			await publish(2, PLATFORM_WINDOW.platform)
			expect(await framework()).toEqual({ release: PLATFORM_WINDOW.platform, standing: 'current' })
		})

		test('the last release is the newest run that deployed, also one from before Control recorded when', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			const seeded: [string, Parameters<typeof w.run>[2], boolean][] = [
				['a-marked', { finishedAt: 100, deployedAt: 0, snapshot: '{}' }, true],
				['b-snapshot', { finishedAt: 100, snapshot: '{}' }, true],
				['c-failed-later', { finishedAt: 100, status: 'failed', deployedAt: 99 }, true],
				['d-failed', { finishedAt: 100, status: 'failed', snapshot: '{}' }, false],
				['e-dry', { finishedAt: 100 }, false],
			]
			const expected: [string, string | undefined][] = []
			for (const [env, row, deployed] of seeded) {
				await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', env))
				const id = await w.run('notes', env, row)
				expected.push([env, deployed ? id : undefined])
			}
			expect((await w.fleet()).items.map((item) => [item.env, item.lastRelease?.runId])).toEqual(expected)
		})

		test('the last release is the run that deployed last, not the one created last', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
			// A newer run deployed and failed at a later step; the older one, queued behind it, deployed after.
			const queued = await w.run('notes', 'stage', { finishedAt: 300, deployedAt: 290 })
			await w.run('notes', 'stage', { finishedAt: 200, status: 'failed', deployedAt: 190 })
			expect((await w.fleet()).items[0]?.lastRelease?.runId).toBe(queued)
		})

		test("a recreated environment does not answer the deleted one's last release", async () => {
			const w = await world()
			const { registry } = w.repositories
			await registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			await registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
			await w.run('notes', 'stage', { finishedAt: 100, deployedAt: 99, createdAt: 90 })
			expect(await registry.deleteAppEnv('notes', 'stage')).toBe(true)
			await registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
			await w.update('notes', 'stage', { created_at: 200 })
			expect((await w.fleet()).items[0]?.lastRelease).toBeNull()

			// Its own first run may be created in the same second.
			const own = await w.run('notes', 'stage', { finishedAt: 300, deployedAt: 299, createdAt: 200 })
			expect((await w.fleet()).items[0]?.lastRelease?.runId).toBe(own)
		})

		test('counts the sandboxes of a dev environment, and says none of any other', async () => {
			const w = await world()
			const { registry } = w.repositories
			await registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			await registry.upsertAppEnv({ ...providerEnvironment('notes', 'dev'), kind: 'dev' })
			await registry.createApp({ id: 'wiki', repoUrl: 'github.com/acme/wiki' })
			await registry.upsertAppEnv({ ...providerEnvironment('wiki', 'dev'), kind: 'dev' })
			await registry.upsertAppEnv({ ...providerEnvironment('notes', 'qa'), authoring: true })
			const sandboxes: [string, number, number | null][] = [
				['creating', 50, null],
				['ready', 40, null],
				['ready', 30, 35],
				['ready', 20, 25],
				['removing', 60, 61],
			]
			for (const [state, activityAt, parkedAt] of sandboxes) {
				await w.insert('dev_sandboxes', {
					workspace_id: await w.workspace('notes', 'qa', 5),
					app_id: 'notes',
					env: 'dev',
					state,
					activity_at: activityAt,
					parked_at: parkedAt,
				})
			}
			expect((await w.fleet()).items.map(({ appId, env, kind, sandboxes, workspaces }) => ({ appId, env, kind, sandboxes, workspaces }))).toEqual([
				{
					appId: 'notes',
					env: 'dev',
					kind: 'dev',
					sandboxes: { creating: 1, ready: 3, removing: 1, parked: 2, oldestActivityAt: 20 },
					workspaces: { open: 0, oldestCreatedAt: null },
				},
				{ appId: 'notes', env: 'qa', kind: 'standard', sandboxes: null, workspaces: { open: 5, oldestCreatedAt: 5 } },
				{
					appId: 'wiki',
					env: 'dev',
					kind: 'dev',
					sandboxes: { creating: 0, ready: 0, removing: 0, parked: 0, oldestActivityAt: null },
					workspaces: { open: 0, oldestCreatedAt: null },
				},
			])
		})

		test('names a namespace that keeps a sandbox host with no dev environment in it', async () => {
			const w = await world()
			const { registry } = w.repositories
			await registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			const namespaces: [string, string | null, 'dev' | 'standard' | null][] = [
				['ns-empty', 'vault:1', null],
				['ns-left', 'vault:2', 'standard'],
				['ns-used', 'vault:3', 'dev'],
				['ns-without', null, 'standard'],
			]
			for (const [id, keyRef, member] of namespaces) {
				const env = id.slice(3)
				await registry.createDeploymentNamespace({ id, env, provider: TEST_PROVIDER_ID, exclusiveAppId: null, providerTargetJson: '{}', state: 'ready' })
				await w.db.prepare('UPDATE deployment_namespaces SET sandbox_key_ref = ? WHERE id = ?').bind(keyRef, id).run()
				if (member !== null) await registry.upsertAppEnv({ ...providerEnvironment('notes', env), namespaceId: id, kind: member })
			}
			expect((await w.fleet()).orphanedSandboxHosts).toEqual(['ns-empty', 'ns-left'])
		})

		test('has no backup to speak of where the provider backs up nothing, or is not the one that owns the environment', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
			expect((await w.fleet()).items[0]?.backup).toEqual({ lastSucceededAt: null, daily: false })
			expect((await w.fleet(fakeControlProvider)).items[0]?.backup).toBeNull()
			expect((await w.fleet({ ...backingUp, id: 'other' })).items[0]?.backup).toBeNull()
		})

		test("says an environment on Postgres keeps its operator's backups, not the platform's, once a publication names it", async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			const owned = fixtureRuns(w.repositories.runs, new SqlDeployLocks(w.db))
			const publish = async (env: string, storage?: 'postgres') => {
				const { id } = await w.repositories.runs.createRun({ id: uuidv7(), appId: 'notes', env, ref: 'main', trigger: 'manual', actor: 'user:ada' })
				await owned.start(id, 'logs')
				await owned.snapshot(id, '{}')
				expect(await owned.publish(id, { generation: 0, protectionRevision: 0 }, '{}', PLATFORM_WINDOW.platform, storage)).toBe(true)
				await owned.finish(id, 'succeeded', 0)
			}
			for (const env of ['stage', 'dev']) {
				await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', env))
				await w.update('notes', env, { domain: `${env}.example.test` })
			}
			await publish('stage', 'postgres')
			await publish('dev')
			const storage = async () => (await w.fleet()).items.map((item) => [item.env, item.storage, item.backup])
			expect(await storage()).toEqual([
				['dev', undefined, { lastSucceededAt: null, daily: true }],
				['stage', 'postgres', null],
			])

			// The release before this one publishes as below: its run and framework, never the storage. It refuses every new
			// commit of the environment on Postgres, so it publishes only onto the other, whose storage it cannot change.
			const older = await w.run('notes', 'dev', { finishedAt: 100, deployedAt: 99, snapshot: '{}' })
			await w.db.prepare(`UPDATE app_envs SET published_run_id = ?, published_snapshot_json = '{}', published_framework = ?,
					published_framework_run_id = ?, generation = generation + 1
				WHERE app_id = 'notes' AND env = 'dev'`).bind(older, PLATFORM_WINDOW.platform, older).run()
			expect(await storage()).toEqual([
				['dev', undefined, { lastSucceededAt: null, daily: true }],
				['stage', 'postgres', null],
			])
		})

		test('says daily where the schedule covers the environment: a domain, a published run and no opt-out', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			const covered: [string, { domain: string | null; published: boolean; daily: number | null }, boolean][] = [
				['a', { domain: 'a.example.test', published: true, daily: null }, true],
				['b', { domain: 'b.example.test', published: true, daily: 1 }, true],
				['c', { domain: 'c.example.test', published: true, daily: 0 }, false],
				['d', { domain: 'd.example.test', published: false, daily: null }, false],
				['e', { domain: null, published: true, daily: 1 }, false],
				['f', { domain: '', published: true, daily: 1 }, false],
			]
			for (const [env, { domain, published, daily }] of covered) {
				await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', env))
				await w.update('notes', env, { domain })
				if (published) await w.update('notes', env, { published_run_id: await w.run('notes', env, { finishedAt: 100, deployedAt: 99 }) })
				if (daily !== null) await w.insert('app_env_backup_schedules', { app_id: 'notes', env, daily, actor: 'user:ada', updated_at: 1 })
			}
			expect((await w.fleet()).items.map((item) => [item.env, item.backup?.daily])).toEqual(covered.map(([env, , daily]) => [env, daily]))
		})

		test('answers the backup only to a caller who reads data everywhere', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
			const scoped = authWithPermissions([
				...REQUIRED.map((action) => ({ action, scope: null })),
				{ action: 'data.read', scope: { type: 'app', value: 'notes' } },
			])
			for (const auth of [authWithActions(REQUIRED), scoped]) {
				for (const provider of [backingUp, fakeControlProvider]) {
					const answer: FleetDto = await (await w.list(auth, provider)).json()
					expect(answer.items.map((item) => item.env)).toEqual(['stage'])
					expect(answer.items[0]).not.toHaveProperty('backup')
				}
			}
		})

		test('takes a caller who holds all three actions globally, a client acting for a person included, and refuses any other', async () => {
			const w = await world()
			const oauth = { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['operate'], grantId: 'g', tokenId: 't' }
			const callers: [string, (auth: AuthContext) => AuthContext][] = [['person', (auth) => auth], ['client', (auth) => ({ ...auth, oauth })]]
			for (const [caller, as] of callers) {
				expect({ caller, status: (await w.list(as(authWithActions(REQUIRED)))).status }).toEqual({ caller, status: 200 })
				for (const lacking of REQUIRED) {
					const rest = REQUIRED.filter((action) => action !== lacking)
					const scoped = authWithPermissions([
						...rest.map((action) => ({ action, scope: null })),
						{ action: lacking, scope: { type: 'app', value: 'notes' } },
					])
					expect({ caller, lacking, status: (await w.list(as(authWithActions(rest)))).status }).toEqual({ caller, lacking, status: 403 })
					expect({ caller, scoped: lacking, status: (await w.list(as(scoped))).status }).toEqual({ caller, scoped: lacking, status: 403 })
				}
			}
		})
	})
}
