// Who an application's owner is (`apps.owner_id`): the person who creates it, changed by `apps.update` and audited apart.
// Through the real RPC router and the shipped SQL, on SQLite always and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import type { AuthContext, DomainEvent } from '@fabrika/auth'
import { ALL_ENVIRONMENTS, type AppDto, STRICT_POLICY } from '@fabrika/control-contract'
import { type SqlDatabase, SqlDeployLocks } from '@fabrika/platform'
import type { JsonValue } from '@fabrika/provider-contract'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { storedPolicy } from '../approval/categories'
import { createControlRepositories } from '../db'
import type { ControlRpcDeps } from '../services'
import { createHarness } from './helpers/harness'
import { authWithActions, authWithPermissions } from './helpers/iam'
import { fixtureProtect } from './helpers/lock'
import { createPostgres, emptyRegistry, hasPostgres, POSTGRES_SETUP_TIMEOUT_MS, type PostgresFixture, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'

if (!hasPostgres) console.warn(`app-owner.test.ts Postgres half ${skipReason}`)

let postgres: PostgresFixture | null = null
beforeAll(async () => {
	if (hasPostgres) postgres = await createPostgres('control_app_owner')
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

const manager = authWithActions(['app.manage'], 'ada@example.test')
const person: AuthContext = { ...manager, principal: { id: 'p-ada', type: 'user', label: 'ada@example.test' } }
const agent: AuthContext = {
	...person,
	oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['operate'], grantId: 'g', tokenId: 't' },
}
const key: AuthContext = { ...manager, principal: { id: 'svc', type: 'service', label: 'builder' } }
const nobody: AuthContext = { ...manager, principal: null }
const envelopes = {
	target: { provider: 'harbor', version: 1, payload: { kind: 'target' } },
	artifact: { provider: 'harbor', version: 1, payload: { kind: 'artifact' } },
}

for (const backend of backends) {
	describe.skipIf(backend.skip)(`the owner of an application (${backend.name})`, () => {
		let opened: Backend | null = null
		afterEach(async () => {
			await opened?.close()
			opened = null
		})

		async function world() {
			const b = await backend.open()
			opened = b
			const repositories = createControlRepositories(b.db)
			const audited: DomainEvent[] = []
			const call = (auth: AuthContext, method: string, input: JsonValue) => {
				const deps: ControlRpcDeps = {
					repositories,
					auth: {
						...auth,
						audit: (event) => {
							audited.push(event)
							return Promise.resolve()
						},
					},
					queue: { send: () => Promise.resolve() },
					logs: { get: () => Promise.resolve(null) },
					provider: fakeControlProvider,
					cancelRun: () => Promise.resolve(),
				}
				return rpcResult(rpcRequest(method, input), deps, { consoleOrigin: 'https://control.test' })
			}
			/** Runs `change` once, between the next update's read of the application and its write. */
			const beforeAppWrite = (change: () => Promise<unknown>) => {
				const { registry } = repositories
				const updateApp = registry.updateApp.bind(registry)
				registry.updateApp = async (...input) => {
					registry.updateApp = updateApp
					await change()
					return updateApp(...input)
				}
			}
			/** Runs `change` once, right after the application was read `reads` times. */
			const afterReads = (reads: number, change: () => Promise<unknown>) => {
				const { registry } = repositories
				const getApp = registry.getApp.bind(registry)
				let left = reads
				registry.getApp = async (id) => {
					const row = await getApp(id)
					left -= 1
					if (left === 0) {
						registry.getApp = getApp
						await change()
					}
					return row
				}
			}
			const update = (auth: AuthContext, app: Record<string, JsonValue>) => call(auth, 'apps.update', { appId: 'notes', app })
			const owner = async (appId = 'notes') => (await repositories.registry.getApp(appId))?.owner_id
			return { db: b.db, repositories, audited, call, update, owner, beforeAppWrite, afterReads }
		}

		test('is the person who creates it, also through a client acting for them, and nobody for a key', async () => {
			const w = await world()
			const callers: [string, AuthContext, string | null][] = [
				['person', person, 'p-ada'],
				['agent', agent, 'p-ada'],
				['key', key, null],
				['nobody', nobody, null],
			]
			for (const [name, auth, expected] of callers) {
				const created = await w.call(auth, 'apps.create', { id: `created-${name}`, repoUrl: 'github.com/acme/notes' })
				expect({ name, status: created.status }).toEqual({ name, status: 200 })
				expect(await created.json()).toMatchObject({ ownerId: expected })
				const registered = await w.call(auth, 'register', {
					id: `registered-${name}`,
					repoUrl: 'github.com/acme/notes',
					env: 'stage',
					...envelopes,
				})
				expect({ name, status: registered.status }).toEqual({ name, status: 200 })
				expect(await registered.json()).toMatchObject({ app: { ownerId: expected } })
				expect([await w.owner(`created-${name}`), await w.owner(`registered-${name}`)]).toEqual([expected, expected])
			}
		})

		test('changes, stays when the update does not name it, is removed by null, and each change is its own audit event', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', ownerId: 'p-ada' })

			expect(await (await w.update(person, { ownerId: 'p-bob' })).json()).toMatchObject({ ownerId: 'p-bob' })
			expect(w.audited).toEqual([
				{ action: 'app.owner.set', resourceType: 'app', resourceId: 'notes', metadata: { ownerId: 'p-bob', previousOwnerId: 'p-ada' } },
			])

			// The same owner again changes nothing, so nothing is audited.
			w.audited.length = 0
			expect((await w.update(person, { ownerId: 'p-bob' })).status).toBe(200)
			expect(w.audited).toEqual([])

			expect((await w.update(person, { buildCmd: 'bun run build' })).status).toBe(200)
			expect(await w.owner()).toBe('p-bob')
			expect(w.audited.map((event) => event.action)).toEqual(['app.update'])

			w.audited.length = 0
			expect((await w.update(person, { ownerId: null, buildCmd: 'make' })).status).toBe(200)
			expect(await w.repositories.registry.getApp('notes')).toMatchObject({ owner_id: null, build_cmd: 'make' })
			expect(w.audited).toEqual([
				{ action: 'app.update', resourceType: 'app', resourceId: 'notes' },
				{ action: 'app.owner.set', resourceType: 'app', resourceId: 'notes', metadata: { ownerId: null, previousOwnerId: 'p-bob' } },
			])
		})

		test('is a non-empty id of at most 128 characters, set by whoever manages the application', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			const scoped = (value: string) => authWithPermissions([{ action: 'app.manage', scope: { type: 'app', value } }])
			for (const ownerId of ['', 'x'.repeat(129)]) expect((await w.update(person, { ownerId })).status).toBe(400)
			expect((await w.update(scoped('other'), { ownerId: 'p-bob' })).status).toBe(403)
			expect(await w.owner()).toBeNull()
			expect((await w.update(scoped('notes'), { ownerId: 'x'.repeat(128) })).status).toBe(200)
			expect(await w.owner()).toBe('x'.repeat(128))
		})

		test("a key's change waits as a request on an application with a protected environment, and applies under `registry: off`", async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', ownerId: 'p-ada' })
			await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', 'prod'))

			for (const ownerId of ['p-bob', null]) expect((await w.update(key, { ownerId })).status).toBe(409)
			expect(await w.owner()).toBe('p-ada')
			const pending = await w.repositories.approvalRequests.listPending(10)
			expect(pending.map((row) => ({ kind: row.kind, env: row.env, input: JSON.parse(row.input_json) }))).toEqual(
				expect.arrayContaining([
					{ kind: 'apps.update', env: ALL_ENVIRONMENTS, input: { appId: 'notes', app: { ownerId: 'p-bob' } } },
					{ kind: 'apps.update', env: ALL_ENVIRONMENTS, input: { appId: 'notes', app: { ownerId: null } } },
				]),
			)
			// Naming the owner it has waits for nobody.
			expect((await w.update(key, { ownerId: 'p-ada' })).status).toBe(200)

			const policy = storedPolicy({ ...STRICT_POLICY, registry: 'off' })
			await fixtureProtect(w.repositories.registry, new SqlDeployLocks(w.db), { appId: 'notes', env: 'prod' }, true, Date.now, policy)
			expect((await w.update(key, { ownerId: 'p-bob' })).status).toBe(200)
			expect(await w.owner()).toBe('p-bob')
		})

		test('changed by somebody else while an update runs refuses that update, so the audit never names a wrong previous owner', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', ownerId: 'p-ada' })
			w.beforeAppWrite(() => w.repositories.registry.updateApp('notes', { ownerId: 'p-eve' }))
			expect((await w.update(person, { ownerId: 'p-bob' })).status).toBe(409)
			expect(await w.owner()).toBe('p-eve')
			expect(w.audited).toEqual([])
			expect((await w.update(person, { ownerId: 'p-bob' })).status).toBe(200)
			expect(w.audited).toMatchObject([{ action: 'app.owner.set', metadata: { ownerId: 'p-bob', previousOwnerId: 'p-eve' } }])

			// An update that does not change the owner has nothing to lose to that.
			w.beforeAppWrite(() => w.repositories.registry.updateApp('notes', { ownerId: 'p-ada' }))
			expect((await w.update(person, { buildCmd: 'make' })).status).toBe(200)
			expect(await w.owner()).toBe('p-ada')
		})

		test('cannot be put back by a key that named the current owner when the approval was judged', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', ownerId: 'p-ada' })
			// The gate also judges `prod` before it exists, so it is tried absent, with only an unprotected environment, and present.
			for (const env of ['stage', 'prod']) {
				await w.repositories.registry.upsertAppEnv(providerEnvironment('notes', env))
				await w.repositories.registry.updateApp('notes', { ownerId: 'p-ada' })
				// The gate reads the application twice, for what the write reaches and for what it changes: nothing. A person changes
				// the owner before the use case reads it.
				w.afterReads(2, () => w.repositories.registry.updateApp('notes', { ownerId: 'p-bob' }))
				expect({ env, status: (await w.update(key, { ownerId: 'p-ada' })).status }).toEqual({ env, status: 409 })
				expect(await w.owner()).toBe('p-bob')
			}
			expect(w.audited).toEqual([])
		})

		test('is on the application every read answers a person, and absent for a key: a released builder refuses the field', async () => {
			const w = await world()
			await w.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', ownerId: 'p-ada' })
			const app: AppDto = await (await w.call(person, 'apps.get', { appId: 'notes' })).json()
			expect(app.ownerId).toBe('p-ada')
			expect(await (await w.call(person, 'apps.list', null)).json()).toMatchObject({ items: [{ id: 'notes', ownerId: 'p-ada' }] })
			expect(await (await w.call(key, 'apps.get', { appId: 'notes' })).json()).toEqual({
				id: 'notes',
				repoUrl: 'github.com/acme/notes',
				defaultBranch: 'main',
				workerDir: null,
				buildCmd: null,
				configPath: null,
				githubConnectionId: null,
				githubInstallationId: null,
				createdAt: app.createdAt,
			})
		})
	})
}
