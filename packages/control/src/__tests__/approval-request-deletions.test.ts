// The deletion of an environment and of an application as requests (ADR-0083 §8, ADR-0050 §4), through the production
// registry on both databases: who may confirm one, that it always takes a passkey, what the page says goes and stays, that
// only what the person saw is deleted, and that the outcome is recorded whatever the deletion ran into.

import type { AuthContext } from '@fabrika/auth'
import { type DomainEvent, permits } from '@fabrika/auth-core'
import { type ApprovalSettings, CONTROL_ACTIONS, STRICT_POLICY, STRICT_SETTINGS } from '@fabrika/control-contract'
import { type DeployLocks, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import type { ControlProvider, JsonValue, ProviderEnvironmentRemoval } from '@fabrika/provider-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { ControlApiError } from '../api/domain'
import { storedPolicy } from '../approval/categories'
import { storedSettings } from '../approval/categories'
import {
	type ApprovalRequestContext,
	challengeApprovalRequestUseCase,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { iamPasskeyStepUp } from '../approval/step-up'
import { type ControlRepositories, createControlRepositories } from '../db'
import { appScope, envScope } from '../iam'
import { LEASE_TTL_MS, runLeaseKey } from '../lease'
import { createHarness, harnessDatabase } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { answerChallenge, consoleTokenHeaders, type FakePasskeyIam, fakePasskeyIam } from './helpers/passkeys'
import { createPostgres, hasPostgres, postgresUrl, skipReason } from './helpers/postgres'
import { fakeControlProvider, TEST_PROVIDER_ID } from './helpers/provider'

if (!hasPostgres) console.warn(`approval-request-deletions.test.ts Postgres half ${skipReason}`)

const ORIGIN = 'https://console.example.test'
const T0 = 1_800_000_000
const HOUR = 3600
const NAMESPACE = 'apps'
const LEASES = 'SELECT lock_key FROM deploy_locks ORDER BY lock_key'
const envelope = (payload: { readonly [key: string]: string }) => JSON.stringify({ provider: TEST_PROVIDER_ID, version: 1, payload })

interface Backend {
	readonly name: string
	readonly skip: boolean
	open(now: () => number): Promise<{
		repositories: ControlRepositories
		locks: DeployLocks
		run(sql: string, ...values: unknown[]): Promise<void>
		leases(): Promise<string[]>
		/** `run` on a connection of its own; null where the database has one writer, so nothing comes between a batch's statements. */
		readonly elsewhere: ((sql: string, ...values: unknown[]) => Promise<void>) | null
		close(): Promise<void>
	}>
}

const backends: readonly Backend[] = [
	{
		name: 'sqlite',
		skip: false,
		open: (now) => {
			const harness = createHarness(now)
			const db = harnessDatabase(harness.repositories)
			return Promise.resolve({
				repositories: harness.repositories,
				locks: new SqlDeployLocks(db),
				run: async (sql, ...values) => void (await db.prepare(sql).bind(...values).run()),
				leases: async () => (await db.prepare(LEASES).all<{ lock_key: string }>()).results.map((row) => row.lock_key),
				elsewhere: null,
				close: () => {
					harness.sqlite.close()
					return Promise.resolve()
				},
			})
		},
	},
	{
		name: 'postgres',
		skip: !hasPostgres,
		open: async (now) => {
			if (postgresUrl === null) throw new Error(skipReason)
			const url = postgresUrl
			const fixture = await createPostgres('control_request_deletions')
			return {
				repositories: createControlRepositories(fixture.db, { now }),
				locks: new SqlDeployLocks(fixture.db),
				run: async (sql, ...values) => void (await fixture.db.prepare(sql).bind(...values).run()),
				leases: async () => (await fixture.db.prepare(LEASES).all<{ lock_key: string }>()).results.map((row) => row.lock_key),
				elsewhere: async (sql, ...values) => {
					const other = PostgresDatabase.connect(url, { connection: { search_path: fixture.schema }, max: 1 })
					try {
						await other.prepare(sql).bind(...values).run()
					} finally {
						await other.close()
					}
				},
				close: () => fixture.close(),
			}
		},
	},
]

interface Who {
	readonly credential: 'console' | 'oauth' | 'key'
	readonly id: string
	readonly actions: readonly string[]
	/** The one environment `access.approve` is held at, instead of the application. */
	readonly approvesAt?: string
}

const APPROVER = [CONTROL_ACTIONS.ACCESS_APPROVE, CONTROL_ACTIONS.APP_MANAGE]
const ADA: Who = { credential: 'console', id: 'p-ada', actions: APPROVER }
const BOB: Who = { credential: 'console', id: 'p-bob', actions: APPROVER }
/** What an agent of the `request` preset holds: it may ask, and nothing else. */
const AGENT: Who = { credential: 'oauth', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_REQUEST] }

/** One that may manage the application too, and so reads what holds a deletion back. */
const OPERATOR: Who = { ...AGENT, actions: [CONTROL_ACTIONS.ACCESS_REQUEST, CONTROL_ACTIONS.APP_MANAGE] }

const ENV = 'apps.environments.delete'
const APP = 'apps.delete'
const prod = { appId: 'notes', env: 'prod' }

for (const backend of backends) {
	describe.skipIf(backend.skip)(`deletions as approval requests (${backend.name})`, () => {
		let closing: (() => Promise<void>) | null = null
		afterEach(async () => {
			const close = closing
			closing = null
			await close?.()
		})

		interface World {
			readonly db: ControlRepositories
			readonly locks: DeployLocks
			readonly run: (sql: string, ...values: unknown[]) => Promise<void>
			/** The keys of every lease still held. */
			readonly leases: () => Promise<string[]>
			readonly elsewhere: ((sql: string, ...values: unknown[]) => Promise<void>) | null
			readonly audits: DomainEvent[]
			readonly iam: FakePasskeyIam
			/** Every question to the provider, in order. */
			readonly asked: string[]
			/** What the provider answers a removal, `check` included. */
			removal: (env: string, check: boolean) => Promise<ProviderEnvironmentRemoval>
			/** The claimed resources that still exist at the provider: in every namespace, or as `<key>@<namespace>` in one. */
			readonly live: Set<string>
			/** The proxy build after the deletion committed fails once. */
			failRepublish: boolean
			readonly provider: ControlProvider
			now: number
		}

		/** `notes` with `envs`, each routed in the namespace of its environment and holding `service:notes-<env>`. */
		async function world(envs: readonly string[] = ['prod', 'stage'], removes = true): Promise<World> {
			const clock = { now: T0 }
			const opened = await backend.open(() => clock.now)
			closing = opened.close
			const asked: string[] = []
			const live = new Set<string>()
			const provider: ControlProvider = {
				...fakeControlProvider,
				namespaces: {
					normalize: (namespace) => namespace,
					namespaceResourceClaims: (namespace) => [`service:proxy:${namespace.id}`],
					registrationResourceClaims: () => [],
					provision: (input) => Promise.resolve(input.namespace),
					reconcile: (input) => Promise.resolve(input.namespace),
					republish: (input) => Promise.resolve({ namespace: input.namespace, settled: true }),
					assertSuspendable: () => {},
					claimedResources: ({ namespace, resourceKeys }) =>
						Promise.resolve(
							resourceKeys.map((resourceKey) => ({ resourceKey, exists: live.has(resourceKey) || live.has(`${resourceKey}@${namespace.id}`) })),
						),
				},
				...(removes
					? {
						removeEnvironment: ({ environment, check }) => {
							asked.push(`${check === true ? 'check:' : ''}${environment.env}`)
							return w.removal(environment.env, check === true)
						},
					}
					: {}),
			}
			const w: World = {
				db: opened.repositories,
				locks: opened.locks,
				run: opened.run,
				leases: opened.leases,
				elsewhere: opened.elsewhere,
				audits: [],
				iam: fakePasskeyIam(['p-ada', 'p-bob']),
				asked,
				removal: () => Promise.resolve({ state: 'removed', removed: ['the config `c`'], kept: ['the schema `s`'] }),
				live,
				failRepublish: false,
				provider,
				get now() {
					return clock.now
				},
				set now(value) {
					clock.now = value
				},
			}
			await w.db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', defaultBranch: 'main' })
			for (const env of envs) await register(w, env)
			await w.run('UPDATE apps SET created_at = created_at - 60')
			return w
		}

		async function register(w: World, env: string): Promise<void> {
			const namespaceId = `${NAMESPACE}-${env}`
			if (await w.db.registry.getDeploymentNamespace(namespaceId) === null) {
				await w.db.registry.createDeploymentNamespaceWithResourceClaims({
					id: namespaceId,
					env,
					provider: TEST_PROVIDER_ID,
					exclusiveAppId: null,
					providerTargetJson: envelope({}),
					state: 'ready',
				}, [`service:proxy:${namespaceId}`])
			}
			await w.db.registry.upsertAppEnv({
				appId: 'notes',
				env,
				domain: `${env}.notes.example.com`,
				namespaceId,
				provider: TEST_PROVIDER_ID,
				providerTargetJson: envelope({ service: `notes-${env}` }),
				providerArtifactJson: envelope({ build: '1' }),
			})
			await w.db.registry.createNamespaceResourceClaim({ namespaceId, resourceKey: `service:notes-${env}`, ownerAppId: 'notes', ownerEnv: env })
			// Registered a while ago: a deletion is not asked for right after.
			await w.run('UPDATE app_envs SET created_at = created_at - 60 WHERE env = ?', env)
		}

		const protect = (w: World, env: string, settings: ApprovalSettings = STRICT_SETTINGS) =>
			fixtureProtect(w.db.registry, w.locks, { appId: 'notes', env }, true, Date.now, storedPolicy(STRICT_POLICY), storedSettings(settings))

		function context(w: World, who: Who): ApprovalRequestContext {
			const headers: Record<string, string> = { 'Sec-Fetch-Site': 'same-origin', ...consoleTokenHeaders(who.id) }
			if (who.credential !== 'console') headers.Authorization = 'Bearer px_test'
			const request = new Request(`${ORIGIN}/api/rpc`, { method: 'POST', headers })
			const stepUp = iamPasskeyStepUp(w.iam.gateway, request)
			const grants = who.actions.map((action) => ({
				action,
				scope: who.approvesAt !== undefined && action === CONTROL_ACTIONS.ACCESS_APPROVE ? envScope(who.approvesAt) : appScope('notes'),
				source: 'grant' as const,
			}))
			const auth: AuthContext = {
				ok: true,
				principal: { id: who.id, type: who.credential === 'key' ? 'service' : 'user', label: who.id },
				...(who.credential === 'oauth'
					? { oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['request'], grantId: 'grant-1', tokenId: 't' } }
					: {}),
				can: (action, scope) => permits(grants, action, scope),
				scopedTo: () => null,
				audit: (event) => {
					w.audits.push(event)
					return Promise.resolve()
				},
			}
			return {
				repositories: w.db,
				reservedHosts: [],
				provider: w.provider,
				auth,
				admission: { request },
				lock: w.locks,
				...(stepUp === null ? {} : { stepUp }),
				namespaceProxyChanged: () => {
					if (!w.failRepublish) return Promise.resolve()
					w.failRepublish = false
					return Promise.reject(new Error('the proxy build did not start'))
				},
				consoleOrigin: ORIGIN,
				now: () => w.now,
			}
		}

		const ask = (w: World, kind: string, input: JsonValue, who: Who = AGENT) => createApprovalRequestUseCase(context(w, who), { kind, input })
		const read = (w: World, id: string, who: Who = ADA) => getApprovalRequestUseCase(context(w, who), id)
		const sweep = (w: World) => sweepApprovalRequests({ repositories: w.db, lock: w.locks, provider: w.provider })

		async function decide(w: World, id: string, decision: 'approve' | 'reject' = 'approve', who: Who = ADA, passkey = true) {
			const { inputDigest } = await read(w, id, who)
			const input = { id, decision, inputDigest }
			const stepUp = passkey ? answerChallenge(await challengeApprovalRequestUseCase(context(w, who), input), who.id) : undefined
			return decideApprovalRequestUseCase(context(w, who), { ...input, ...(stepUp === undefined ? {} : { stepUp }) })
		}

		async function status(promise: Promise<unknown>): Promise<{ status: number; message: string }> {
			try {
				await promise
				return { status: 200, message: '' }
			} catch (error) {
				if (error instanceof ControlApiError) return { status: error.httpStatus, message: error.message }
				throw error
			}
		}

		const envs = async (w: World) => (await w.db.registry.listAppEnvs('notes')).map(({ env }) => env).sort()
		const claims = async (w: World) => (await w.db.registry.listNamespaceResourceClaimsForApp('notes')).map((claim) => claim.resource_key).sort()
		const stored = async (w: World, id: string) => {
			const found = await w.db.approvalRequests.get(id)
			if (found === null) throw new Error(`no request ${id}`)
			return found
		}
		const page = async (w: World, id: string, who: Who = ADA): Promise<string> => JSON.stringify((await read(w, id, who)).description)

		/** A succeeded move into `eu` that left `application` and the files bucket `notes-files` outside. */
		async function moved(w: World, env: string): Promise<void> {
			const id = uuidv7()
			await w.run(
				`INSERT INTO app_env_data_operations (id, app_id, env, kind, step, target_mode, generation, state, actor, created_at, updated_at, finished_at)
					VALUES (?, 'notes', ?, 'relocate', 'seal', 'open', 1, 'succeeded', 'user:test', ?, ?, ?)`,
				id,
				env,
				T0,
				T0,
				T0,
			)
			await w.run(
				`INSERT INTO app_env_relocations
					(operation_id, app_id, env, source_bucket, source_location, target_bucket, target_location, source_objects, created_at)
					VALUES (?, 'notes', ?, 'notes-files', NULL, 'notes-files-eu', 'eu', 'application,application-clone', ?)`,
				id,
				env,
				T0,
			)
			await w.run(
				`INSERT INTO app_env_application_objects (app_id, env, serving, listed, jurisdiction, updated_at)
					VALUES ('notes', ?, 'application', 'application', 'eu', ?)`,
				env,
				T0,
			)
		}

		describe('who confirms one', () => {
			test('no agent, key or person without app.manage may, and nothing is deleted', async () => {
				const w = await world()
				await protect(w, 'prod')
				for (const [kind, input] of [[ENV, prod], [APP, { appId: 'notes' }]] as const) {
					const { id, inputDigest } = await read(w, (await ask(w, kind, input)).id)
					const attempt = (who: Who) => status(decideApprovalRequestUseCase(context(w, who), { id, decision: 'approve', inputDigest }))
					expect((await attempt({ ...AGENT, actions: APPROVER })).status).toBe(403)
					expect((await attempt({ credential: 'key', id: 'svc-ci', actions: APPROVER })).status).toBe(403)
					const only = await status(decide(w, id, 'approve', { ...BOB, actions: [CONTROL_ACTIONS.ACCESS_APPROVE] }))
					expect(only.status).toBe(403)
					expect(only.message).toContain(CONTROL_ACTIONS.APP_MANAGE)
					expect((await stored(w, id)).state).toBe('pending')
				}
				expect(await envs(w)).toEqual(['prod', 'stage'])
				expect(w.asked.filter((line) => !line.startsWith('check:'))).toEqual([])
			})

			test('it takes a passkey whatever the environment says: not protected, or with no step-up of its own', async () => {
				const w = await world()
				await protect(w, 'prod')
				for (const env of ['prod', 'stage']) {
					const { id } = await ask(w, ENV, { appId: 'notes', env })
					expect((await read(w, id)).stepUp).toBe('webauthn')
					for (const decision of ['approve', 'reject'] as const) {
						const refused = await status(decide(w, id, decision, ADA, false))
						expect(refused.status).toBe(403)
						expect(refused.message).toContain('passkey')
					}
					expect((await stored(w, id)).state).toBe('pending')
					expect(await envs(w)).toContain(env)
					expect((await decide(w, id)).state).toBe('executed')
				}
				expect(await envs(w)).toEqual([])
				const { id } = await ask(w, APP, { appId: 'notes' })
				expect((await status(decide(w, id, 'approve', ADA, false))).status).toBe(403)
				expect((await decide(w, id)).state).toBe('executed')
			})

			test('where two people approve, each confirms with a passkey', async () => {
				const w = await world()
				await protect(w, 'prod', { ...STRICT_SETTINGS, approvers: { ...STRICT_SETTINGS.approvers, registry: 2 } })
				const { id } = await ask(w, ENV, prod)
				expect((await decide(w, id)).state).toBe('pending')
				expect((await status(decide(w, id, 'approve', BOB, false))).status).toBe(403)
				expect(await envs(w)).toEqual(['prod', 'stage'])
				expect((await decide(w, id, 'approve', BOB)).state).toBe('executed')
				expect(await envs(w)).toEqual(['stage'])
			})

			test('a first approval recorded without a passkey does not count', async () => {
				const w = await world()
				await protect(w, 'prod', { ...STRICT_SETTINGS, approvers: { ...STRICT_SETTINGS.approvers, registry: 2 } })
				const { id } = await ask(w, ENV, prod)
				await decide(w, id)
				await w.run('UPDATE approval_requests SET partial_step_up_credential_id = NULL WHERE id = ?', id)
				expect((await decide(w, id, 'approve', BOB)).state).toBe('stale')
				expect((await read(w, id)).error).toContain('deciding it takes a passkey')
				expect(await envs(w)).toEqual(['prod', 'stage'])
			})

			test('a refusal and an expiry delete nothing', async () => {
				const w = await world()
				const refused = await ask(w, ENV, prod)
				expect((await decide(w, refused.id, 'reject')).state).toBe('rejected')
				const expiring = await ask(w, APP, { appId: 'notes' })
				w.now += 24 * HOUR
				expect((await sweep(w)).expired).toBe(1)
				expect((await status(decide(w, expiring.id))).status).toBe(410)
				expect(await envs(w)).toEqual(['prod', 'stage'])
			})
		})

		describe('what is deleted', () => {
			test('an environment goes with its claims, its outcome is recorded, and no lease stays', async () => {
				for (const removes of [true, false]) {
					const w = await world(['prod', 'stage'], removes)
					await protect(w, 'prod')
					const { id } = await ask(w, ENV, prod)
					const done = await decide(w, id)
					expect(done).toMatchObject({ state: 'executed', result: { appId: 'notes', env: 'prod', released: ['service:notes-prod'] } })
					if (removes) {
						expect(done.result).toMatchObject({ removed: ['app env notes/prod: the config `c`'], kept: ['app env notes/prod: the schema `s`'] })
						expect(w.asked).toEqual(['check:prod', 'check:prod', 'prod'])
					}
					expect(await envs(w)).toEqual(['stage'])
					expect(await claims(w)).toEqual(['service:notes-stage'])
					expect(await w.leases()).toEqual([])
					expect(w.audits.filter(({ action }) => action === 'app.env.delete')).toHaveLength(1)
					const again = await status(ask(w, ENV, prod))
					expect(again).toEqual({ status: 404, message: 'app env not found' })
					await closing?.()
					closing = null
				}
			})

			test('an environment that holds no claim goes the same way', async () => {
				for (const removes of [true, false]) {
					const w = await world(['prod'], removes)
					await w.run(`DELETE FROM namespace_resource_claims WHERE owner_app_id = 'notes'`)
					const { id } = await ask(w, ENV, prod)
					expect((await decide(w, id)).state).toBe('executed')
					expect(await envs(w)).toEqual([])
					expect(await w.leases()).toEqual([])
					await closing?.()
					closing = null
				}
			})

			for (const holder of ['mine', 'other']) {
				const does = holder === 'mine' ? 'kept while the deletion waits lets it go' : 'taken over while the deletion waits leaves all of the application'
				test.skipIf(backend.name === 'sqlite')(`an execution lease ${does}`, async () => {
					const w = await world(['prod'])
					const app = await w.db.registry.getApp('notes')
					const row = await w.db.registry.getAppEnv('notes', 'prod')
					if (app === null || row === null) throw new Error('not registered')
					const until = Date.now() + 60_000
					for (const key of ['notes:*', 'notes:prod', 'namespace:apps-prod']) {
						await w.run('INSERT INTO deploy_locks (lock_key, holder, expires_at) VALUES (?, ?, ?)', key, 'mine', until)
					}
					// Holds the row lock for a second after the takeover, then commits it.
					if (w.elsewhere === null) throw new Error('one writer')
					const takeover = w.elsewhere(
						`WITH taken AS (UPDATE deploy_locks SET holder = ? WHERE lock_key = 'notes:*' RETURNING 1) SELECT pg_sleep(1) FROM taken`,
						holder,
					)
					await Bun.sleep(300)
					const released = await w.db.registry.deleteAppReleasingClaims('notes', [{ env: 'prod', generation: row.generation }], {
						runLeases: [{ key: 'notes:prod', holder: 'mine' }],
						namespaceLeases: [{ key: 'namespace:apps-prod', holder: 'mine' }],
						claims: [{ namespaceId: 'apps-prod', ownerAppId: 'notes', ownerEnv: 'prod', resourceKeys: ['service:notes-prod'] }],
						nowMs: Date.now(),
					}, { createdAt: app.created_at, repoUrl: app.repo_url, lease: { key: 'notes:*', holder: 'mine' } })
					await takeover
					expect(released === null).toBe(holder === 'other')
					expect(await envs(w)).toEqual(holder === 'other' ? ['prod'] : [])
					expect(await claims(w)).toEqual(holder === 'other' ? ['service:notes-prod'] : [])
				})
			}

			// A database each: one test of them all outlasts a test's time on a slow Postgres.
			for (const removes of [true, false]) {
				for (const has of [[], ['prod'], ['dev', 'prod', 'stage']]) {
					test(`an application goes with ${has.length} environments, ${removes ? 'asking the provider' : 'of a provider that removes nothing'}`, async () => {
						const w = await world(has, removes)
						if (has.includes('prod')) await protect(w, 'prod')
						const { id } = await ask(w, APP, { appId: 'notes' })
						expect(await decide(w, id)).toMatchObject({ state: 'executed', result: { appId: 'notes' } })
						expect(await w.db.registry.getApp('notes')).toBeNull()
						expect(await claims(w)).toEqual([])
						expect(await w.leases()).toEqual([])
						expect((await stored(w, id)).state).toBe('executed')
					})
				}
			}

			test('a change since the page was drawn closes the request, and nothing is deleted', async () => {
				const changes: readonly [string, (w: World) => Promise<unknown>][] = [
					['protected', (w) => protect(w, 'stage')],
					['a secret', (w) => w.db.registry.upsertAppSecret({ appId: 'notes', env: 'stage', name: 'API_KEY', valueRef: 'vault:x' })],
					['moved', (w) => moved(w, 'stage')],
				]
				for (const [, change] of changes) {
					const w = await world()
					const one = await ask(w, ENV, { appId: 'notes', env: 'stage' })
					const all = await ask(w, APP, { appId: 'notes' })
					await change(w)
					expect((await decide(w, one.id)).state).toBe('stale')
					expect((await decide(w, all.id)).state).toBe('stale')
					expect(await envs(w)).toEqual(['prod', 'stage'])
					await closing?.()
					closing = null
				}
			})

			test('an environment the application got since the page was drawn is not deleted with it', async () => {
				const w = await world()
				const { id } = await ask(w, APP, { appId: 'notes' })
				await register(w, 'dev')
				expect((await decide(w, id)).state).toBe('stale')
				expect(await envs(w)).toEqual(['dev', 'prod', 'stage'])
			})

			test('what was registered a moment ago cannot be asked for, so nothing that takes its name later passes for it', async () => {
				const w = await world()
				await w.run(`UPDATE app_envs SET created_at = ? WHERE env = 'prod'`, Math.floor(Date.now() / 1000))
				for (const [kind, input] of [[ENV, prod], [APP, { appId: 'notes' }]] as const) {
					expect(await status(ask(w, kind, input, OPERATOR))).toMatchObject({ status: 409, message: expect.stringContaining('registered a moment ago') })
					const told = await status(ask(w, kind, input))
					// The same words as for whatever else holds a deletion back: which one it is, is not told.
					expect([told.status, told.message.includes('a deploy run, a workspace or a namespace still needs it')]).toEqual([409, true])
				}
				expect((await status(ask(w, ENV, { appId: 'notes', env: 'stage' }))).status).toBe(200)
				await w.run('UPDATE app_envs SET created_at = created_at - 60')
				expect((await status(ask(w, APP, { appId: 'notes' }))).status).toBe(200)
				await w.run('UPDATE apps SET created_at = ?', Math.floor(Date.now() / 1000))
				expect((await status(ask(w, APP, { appId: 'notes' }))).status).toBe(409)
			})

			test('one that took the name while the request was being admitted is as new as it is', async () => {
				for (const [kind, input, table] of [[ENV, prod, 'app_envs'], [APP, { appId: 'notes' }, 'apps']] as const) {
					const w = await world()
					const { registry } = w.db
					const admitted = registry.listNamespaceResourceClaimsForApp.bind(registry)
					let replaced = false
					registry.listNamespaceResourceClaimsForApp = async (...of) => {
						if (!replaced) await w.run(`UPDATE ${table} SET created_at = ?`, Math.floor(Date.now() / 1000))
						replaced = true
						return admitted(...of)
					}
					expect((await status(ask(w, kind, input))).status).toBe(409)
					expect(replaced).toBe(true)
					await closing?.()
					closing = null
				}
			})

			test('another application that took the name right before the delete stays', async () => {
				for (const has of [[], ['prod']]) {
					const w = await world(has)
					const { id } = await ask(w, APP, { appId: 'notes' })
					const { registry } = w.db
					const replace = () => w.run('UPDATE apps SET created_at = created_at + 60, repo_url = ?', 'github.com/other/notes')
					const deleteApp = registry.deleteApp.bind(registry)
					const releasing = registry.deleteAppReleasingClaims.bind(registry)
					registry.deleteApp = async (...input) => (await replace(), await deleteApp(...input))
					registry.deleteAppReleasingClaims = async (...input) => (await replace(), await releasing(...input))
					expect((await decide(w, id)).state).toBe('failed')
					expect((await registry.getApp('notes'))?.repo_url).toBe('github.com/other/notes')
					expect(await envs(w)).toEqual([...has])
					expect(await claims(w)).toEqual(has.map((env) => `service:notes-${env}`))
					expect(await w.leases()).toEqual([])
					await closing?.()
					closing = null
				}
			})

			test('a deployment that holds an environment keeps everything', async () => {
				const w = await world()
				for (const [kind, input] of [[ENV, { appId: 'notes', env: 'stage' }], [APP, { appId: 'notes' }]] as const) {
					const { id } = await ask(w, kind, input)
					expect(await w.locks.acquire(runLeaseKey('notes', 'stage'), 'a-run', LEASE_TTL_MS)).toBe(true)
					const held = await status(decide(w, id))
					expect(held.status === 200 ? (await stored(w, id)).state : 'refused').not.toBe('executed')
					expect(await envs(w)).toEqual(['prod', 'stage'])
					await w.locks.release(runLeaseKey('notes', 'stage'), 'a-run')
				}
			})
		})

		describe('what it refuses', () => {
			test('an environment that still runs, and a resource that still exists, refuse the request when it is asked', async () => {
				const w = await world()
				w.removal = (env) => Promise.resolve(env === 'stage' ? { state: 'running', running: 'the Worker `notes-stage` still runs' } : { state: 'none' })
				for (const [kind, input] of [[ENV, { appId: 'notes', env: 'stage' }], [APP, { appId: 'notes' }]] as const) {
					expect(await status(ask(w, kind, input, OPERATOR))).toEqual({ status: 409, message: 'app env notes/stage: the Worker `notes-stage` still runs' })
					const only = await status(ask(w, kind, input))
					expect(only.status).toBe(409)
					expect(only.message).not.toContain('notes-stage')
				}
				w.removal = () => Promise.resolve({ state: 'none' })
				w.live.add('service:notes-stage')
				const live = await status(ask(w, APP, { appId: 'notes' }, OPERATOR))
				expect((await status(ask(w, APP, { appId: 'notes' }))).message).not.toContain('service:')
				expect(live.status).toBe(409)
				expect(live.message).toContain('app env notes/stage still has service:notes-stage')
				w.removal = () => Promise.reject(new Error('down'))
				expect((await status(ask(w, ENV, prod))).status).toBe(502)
				expect(w.asked.filter((line) => !line.startsWith('check:'))).toEqual([])
			})

			test('a claim is looked for in the namespace it was made in, also after the environment moved to another', async () => {
				const w = await world()
				await w.db.registry.createDeploymentNamespace({
					id: 'apps-next',
					env: 'prod',
					provider: TEST_PROVIDER_ID,
					exclusiveAppId: null,
					providerTargetJson: envelope({}),
					state: 'ready',
				})
				await w.run(`UPDATE app_envs SET namespace_id = 'apps-next' WHERE env = 'prod'`)
				w.live.add('service:notes-prod@apps-prod')
				expect(await status(ask(w, ENV, prod, OPERATOR))).toEqual({
					status: 409,
					message: 'app env notes/prod still has service:notes-prod in apps-prod; delete it at the provider first, fabrika deletes none',
				})
				// One of the same name in the new namespace is not this environment's.
				w.live.clear()
				w.live.add('service:notes-prod@apps-next')
				const { id } = await ask(w, ENV, prod)
				expect((await decide(w, id)).state).toBe('executed')
			})

			test('a deploy run that has not ended refuses the request', async () => {
				const w = await world()
				await w.db.runs.createRun({ id: 'run-1', appId: 'notes', env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
				for (const [kind, input] of [[ENV, prod], [APP, { appId: 'notes' }]] as const) {
					const refused = await status(ask(w, kind, input, OPERATOR))
					expect(refused.status).toBe(409)
					expect(refused.message).toContain('app env notes/prod has a run that is pending')
					expect((await status(ask(w, kind, input))).message).not.toContain('notes/prod')
				}
				expect((await status(ask(w, ENV, { appId: 'notes', env: 'stage' }))).status).toBe(200)
				// Also where the environment of the run holds no name and only another one does.
				await w.run(`DELETE FROM namespace_resource_claims WHERE owner_env = 'prod'`)
				expect((await status(ask(w, APP, { appId: 'notes' }, OPERATOR))).message).toContain('app env notes/prod has a run that is pending')
				expect((await status(ask(w, ENV, prod))).status).toBe(200)
			})

			test('one that started to run again while the request waited keeps the environment', async () => {
				const w = await world()
				const { id } = await ask(w, ENV, prod)
				w.removal = () => Promise.resolve({ state: 'running', running: 'the Worker `notes-prod` still runs' })
				const done = await decide(w, id)
				expect(done.state).toBe('failed')
				expect((await read(w, id)).error).toContain('still runs; nothing was deleted')
				expect(await envs(w)).toEqual(['prod', 'stage'])
				expect(await w.leases()).toEqual([])
			})

			test('an application that owns a namespace refuses the request', async () => {
				const w = await world()
				await w.db.registry.createDeploymentNamespace({
					id: 'own',
					env: 'prod',
					provider: TEST_PROVIDER_ID,
					exclusiveAppId: 'notes',
					providerTargetJson: envelope({}),
					state: 'ready',
				})
				const refused = await status(ask(w, APP, { appId: 'notes' }, OPERATOR))
				expect(refused.status).toBe(409)
				expect(refused.message).toContain('exclusive')
				expect((await status(ask(w, APP, { appId: 'notes' }))).status).toBe(409)
			})
		})

		describe('an interrupted deletion', () => {
			test('that stopped at the provider is settled as not deleted', async () => {
				const w = await world()
				const { id } = await ask(w, ENV, prod)
				w.removal = (_env, check) =>
					check ? Promise.resolve({ state: 'removed', removed: [], kept: [] }) : Promise.reject(new Error('the answer was lost'))
				expect((await decide(w, id)).state).toBe('unknown')
				expect(await w.leases()).toEqual([])
				await sweep(w)
				expect((await read(w, id)).state).toBe('failed')
				expect((await read(w, id)).error).toContain('may be gone already')
				expect(await envs(w)).toEqual(['prod', 'stage'])
			})

			test('that stopped after the delete is settled as deleted, also when the name is taken again', async () => {
				for (const recreated of [false, true]) {
					const w = await world()
					const one = await ask(w, ENV, prod)
					w.failRepublish = true
					expect((await decide(w, one.id)).state).toBe('unknown')
					expect(await envs(w)).toEqual(['stage'])
					if (recreated) {
						await register(w, 'prod')
						await w.run(`UPDATE app_envs SET created_at = created_at + 30 WHERE env = 'prod'`)
					}
					await sweep(w)
					const settled = await read(w, one.id)
					expect(settled.state).toBe('executed')
					// The end was lost: whoever approved it is told which proxy may still route to it.
					expect(settled.result).toMatchObject({ warning: expect.stringContaining('reconcile the deployment namespace apps-prod') })

					const all = await ask(w, APP, { appId: 'notes' })
					w.failRepublish = true
					expect((await decide(w, all.id)).state).toBe('unknown')
					expect(await w.db.registry.getApp('notes')).toBeNull()
					if (recreated) {
						await w.db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', defaultBranch: 'main' })
						await w.run('UPDATE apps SET created_at = created_at + 60')
					}
					await sweep(w)
					expect((await stored(w, all.id)).state).toBe('executed')
					await closing?.()
					closing = null
				}
			})
		})

		test('who approved an application away at its environment alone still reads how it ended', async () => {
			const w = await world(['prod'])
			await protect(w, 'prod')
			const eva: Who = { ...ADA, approvesAt: 'prod' }
			const { id } = await ask(w, APP, { appId: 'notes' })
			w.failRepublish = true
			expect((await decide(w, id, 'approve', eva)).state).toBe('unknown')
			await sweep(w)
			const settled = await read(w, id, eva)
			expect([settled.state, JSON.stringify(settled.result).includes('apps-prod')]).toEqual(['executed', true])
			for (const other of [{ ...eva, id: 'p-bob' }, { ...eva, actions: [CONTROL_ACTIONS.ACCESS_APPROVE] }]) {
				expect((await status(read(w, id, other))).status).toBe(404)
			}
		})

		describe('what the page says', () => {
			test('what goes, what stays and that it cannot be undone', async () => {
				const w = await world()
				await protect(w, 'prod')
				await w.db.registry.upsertAppSecret({ appId: 'notes', env: 'prod', name: 'API_KEY', valueRef: 'vault:x' })
				await w.db.registry.upsertAppSecret({ appId: 'notes', env: null, name: 'SHARED_KEY', valueRef: 'vault:y' })
				await w.db.registry.upsertAppVar({ appId: 'notes', env: 'prod', name: 'REGION', value: 'eu-central' })
				const one = await page(w, (await ask(w, ENV, prod)).id)
				for (
					const said of [
						'notes@prod',
						'never deployed',
						'prod.notes.example.com',
						'API_KEY',
						'REGION',
						'service:notes-prod in apps-prod',
						'This cannot be undone',
					]
				) {
					expect(one).toContain(said)
				}
				for (const hidden of ['eu-central', 'SHARED_KEY', 'vault:x', 'backups of', 'The move of']) expect(one).not.toContain(hidden)
				const unseen = await page(w, (await ask(w, ENV, prod)).id, AGENT)
				for (const hidden of ['API_KEY', 'REGION', 'service:', 'example.com', 'never deployed']) expect(unseen).not.toContain(hidden)
				const all = await page(w, (await ask(w, APP, { appId: 'notes' })).id)
				for (const said of ['github.com/acme/notes, which stays', 'API_KEY (prod), SHARED_KEY', 'REGION (prod)', 'stage: Environment']) {
					expect(all).toContain(said)
				}
				expect(one).toContain('its secrets (API_KEY) and its variables (REGION)')
				expect(one).toContain('prod.notes.example.com no longer reaches it')
			})

			test('what it says of secrets and variables is what the deletion does, for an environment gone earlier too', async () => {
				const w = await world()
				await w.db.registry.upsertAppSecret({ appId: 'notes', env: 'prod', name: 'API_KEY', valueRef: 'vault:x' })
				await w.db.registry.upsertAppVar({ appId: 'notes', env: 'prod', name: 'REGION', value: 'eu-central' })
				await decide(w, (await ask(w, ENV, prod)).id)
				expect((await w.db.registry.listAppSecrets('notes')).map(({ env, name }) => [env, name])).toEqual([['prod', 'API_KEY']])
				expect((await w.db.registry.listAppVars('notes')).map(({ env, name }) => [env, name])).toEqual([['prod', 'REGION']])
				const { id } = await ask(w, APP, { appId: 'notes' })
				expect(await page(w, id)).toContain('API_KEY (prod)')
				expect((await decide(w, id)).state).toBe('executed')
				expect(await w.db.registry.listAppSecrets('notes')).toEqual([])
				expect(await w.db.registry.listAppVars('notes')).toEqual([])
			})

			test('one who may only ask reads its state, and no environment, resource or outcome beside it', async () => {
				const w = await world()
				await protect(w, 'prod')
				for (const [kind, input] of [[ENV, prod], [APP, { appId: 'notes' }]] as const) {
					const { id } = await ask(w, kind, input)
					const pending = JSON.stringify(await read(w, id, AGENT))
					expect((await decide(w, id)).result).toBeDefined()
					const done = await read(w, id, AGENT)
					expect([done.state, done.result]).toEqual(['executed', undefined])
					for (const shown of [pending, JSON.stringify(done)]) {
						for (const hidden of ['stage', 'protected', 'service:', 'config', 'schema']) expect(shown).not.toContain(hidden)
					}
				}
			})

			test('an environment that refuses it is not named to one who may only ask', async () => {
				const w = await world()
				await fixtureProtect(w.db.registry, w.locks, prod, true, Date.now, storedPolicy({ ...STRICT_POLICY, registry: 'refuse' }))
				const refused = await status(ask(w, APP, { appId: 'notes' }))
				expect(refused.status).toBe(403)
				expect(refused.message).not.toContain('prod')
				const reader = { ...AGENT, actions: [...AGENT.actions, CONTROL_ACTIONS.DEPLOY_READ] }
				expect((await status(ask(w, APP, { appId: 'notes' }, reader))).message).toContain('prod')
			})

			test('the originals a move left outside can no longer be erased, and no backup can be restored', async () => {
				const w = await world()
				await moved(w, 'prod')
				await w.run(
					`INSERT INTO app_env_data_operations (id, app_id, env, kind, step, target_mode, generation, state, actor, created_at, updated_at, finished_at)
						VALUES ('op-backup', 'notes', 'prod', 'backup', 'open', 'open', 1, 'succeeded', 'user:test', ?, ?, ?)`,
					T0,
					T0,
					T0,
				)
				const holder = uuidv7()
				await w.locks.acquire(runLeaseKey('notes', 'prod'), holder, LEASE_TTL_MS)
				expect(
					await w.db.backups.create(
						{ id: uuidv7(), appId: 'notes', env: 'prod', operationId: 'op-backup', object: 'application', preMigration: false, rewound: false },
						{ holder, nowMs: Date.now() },
					),
				).not.toBeNull()
				await w.locks.release(runLeaseKey('notes', 'prod'), holder)
				for (const [kind, input] of [[ENV, prod], [APP, { appId: 'notes' }]] as const) {
					const warnings = JSON.stringify((await read(w, (await ask(w, kind, input)).id)).description.warnings)
					expect(warnings).toContain(
						'The move of notes@prod into eu left its original data outside: object application, application-clone and bucket notes-files. '
							+ 'Once the environment is deleted, no command of Fabrika can erase them',
					)
					expect(warnings).toContain('Control forgets the backups of notes@prod')
					expect(warnings).not.toContain('notes@stage')
				}
			})

			test('only an erasure that succeeded ends the warning about what the move left outside', async () => {
				const w = await world()
				await moved(w, 'prod')
				const warned = async () =>
					JSON.stringify((await read(w, (await ask(w, ENV, prod)).id)).description.warnings).includes('left its original data outside')
				await w.run(
					`INSERT INTO app_env_original_erasures (id, app_id, env, operation_id, plan, digest, state, actor, created_at, updated_at)
						SELECT 'erasure-1', app_id, env, operation_id, '{}', 'd', 'running', 'user:test', ?, ? FROM app_env_relocations WHERE env = 'prod'`,
					T0,
					T0,
				)
				expect(await warned()).toBe(true)
				await w.run("UPDATE app_env_original_erasures SET state = 'failed', error_code = 'stopped' WHERE id = 'erasure-1'")
				expect(await warned()).toBe(true)
				await w.run("UPDATE app_env_original_erasures SET state = 'succeeded', error_code = NULL WHERE id = 'erasure-1'")
				expect(await warned()).toBe(false)
				// An erasure of an earlier move says nothing of what the newest one left.
				await w.run(
					`INSERT INTO app_env_data_operations (id, app_id, env, kind, step, target_mode, generation, state, actor, created_at, updated_at, finished_at)
						VALUES ('op-earlier', 'notes', 'prod', 'relocate', 'seal', 'open', 1, 'succeeded', 'user:test', ?, ?, ?)`,
					T0,
					T0,
					T0,
				)
				await w.run("UPDATE app_env_original_erasures SET operation_id = 'op-earlier' WHERE id = 'erasure-1'")
				expect(await warned()).toBe(true)
			})
		})
	})
}
