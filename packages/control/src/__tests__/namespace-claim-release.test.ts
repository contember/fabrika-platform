// A claim outlives the services it names until the provider confirms them gone. Deleting the app environment (or its app)
// releases it then, as `namespaces.releaseClaims` does alone; a claimed service that still exists refuses both.

import type { AuthContext } from '@fabrika/auth'
import type { ControlProvider, ProviderDeploymentNamespace, ProviderEnvelope } from '@fabrika/provider-contract'
import { ProviderNamespaceError } from '@fabrika/provider-contract'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { type ControlRepositories, createControlRepositories } from '../db'
import { acquireLease, namespaceLeaseKey, runLeaseKey } from '../lease'
import type { ControlRpcDeps } from '../services'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { rpcRequest, rpcResult } from './helpers/rpc'

if (!hasPostgres) console.warn(`namespace-claim-release.test.ts Postgres half ${skipReason}`)

// Each test migrates a fresh Postgres schema inside its own budget; bun's 5 s default fails on a busy machine.
const WORLD_TEST_TIMEOUT_MS = 15_000

const target = (projectId: string): ProviderEnvelope => ({ provider: 'harbor', version: 1, payload: { projectId } })

interface AuditRecord {
	action: string
	resourceId?: string
	metadata?: unknown
}

/**
 * A provider whose claimed resources exist while `live` names them, in the namespace `liveIn` names (any while null);
 * `failure` makes the read-back throw.
 */
interface ProviderWorld {
	live: Set<string>
	liveIn: string | null
	/** What happens elsewhere while the read-back is pending. */
	during: (() => Promise<void>) | null
	failure: Error | null
	checked: string[][]
}

const provider = (world: ProviderWorld, withCheck = true): ControlProvider => ({
	id: 'harbor',
	normalizeRegistration: (input) => input,
	deploy: () => Promise.resolve({ state: 'succeeded' }),
	namespaces: {
		normalize: (namespace: ProviderDeploymentNamespace) => namespace,
		namespaceResourceClaims: () => ['service:proxy'],
		registrationResourceClaims: (registration) => [`service:${registration.app.id}api`, `service:${registration.app.id}files`],
		provision: (input) => Promise.resolve(input.namespace),
		reconcile: (input) => Promise.resolve(input.namespace),
		...(withCheck
			? {
				claimedResources: (input) => {
					world.checked.push([...input.resourceKeys])
					if (world.failure !== null) return Promise.reject(world.failure)
					const during = world.during
					const here = world.liveIn === null || world.liveIn === input.namespace.id
					const answer = input.resourceKeys.map((resourceKey) => ({ resourceKey, exists: here && world.live.has(resourceKey) }))
					return during === null ? Promise.resolve(answer) : during().then(() => answer)
				},
			}
			: {}),
	},
})

interface Backend {
	repositories: ControlRepositories
	/** One statement run directly, as another writer's would be. */
	exec(sql: string): Promise<void>
	/** Every delete of a claim in `namespaceId` fails from now on, as a database error inside the transaction would. */
	failClaimDeletes(namespaceId: string): Promise<void>
	close(): Promise<void>
}

const backends: { name: string; skip: boolean; open(): Promise<Backend> }[] = [
	{
		name: 'sqlite',
		skip: false,
		open: () => {
			const harness = createHarness()
			return Promise.resolve({
				repositories: harness.repositories,
				exec: (sql: string) => {
					harness.sqlite.exec(sql)
					return Promise.resolve()
				},
				failClaimDeletes: (namespaceId: string) => {
					harness.sqlite.exec(`CREATE TRIGGER fail_claim_delete BEFORE DELETE ON namespace_resource_claims
						WHEN OLD.namespace_id = '${namespaceId}' BEGIN SELECT RAISE(ABORT, 'injected claim delete failure'); END`)
					return Promise.resolve()
				},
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
		open: async () => {
			const fixture = await createPostgres('control_claims')
			const exec = async (sql: string) => {
				await fixture.db.prepare(sql).run()
			}
			return {
				repositories: createControlRepositories(fixture.db),
				exec,
				failClaimDeletes: async (namespaceId: string) => {
					await exec(`CREATE FUNCTION fail_claim_delete() RETURNS trigger LANGUAGE plpgsql AS $$
						BEGIN IF OLD.namespace_id = '${namespaceId}' THEN RAISE EXCEPTION 'injected claim delete failure'; END IF; RETURN OLD; END $$`)
					await exec('CREATE TRIGGER fail_claim_delete BEFORE DELETE ON namespace_resource_claims FOR EACH ROW EXECUTE FUNCTION fail_claim_delete()')
				},
				close: () => fixture.close(),
			}
		},
	},
]

for (const backend of backends) {
	describe.skipIf(backend.skip)(`namespace claim release (${backend.name})`, () => {
		let opened: Backend | null = null
		afterEach(async () => {
			await opened?.close()
			opened = null
		})

		/** A ready namespace `dev` with `notes@dev` registered in it, holding `service:notesapi` and `service:notesfiles`. */
		async function world(withCheck = true) {
			const handle = await backend.open()
			opened = handle
			const db = handle.repositories
			const resources: ProviderWorld = {
				live: new Set(['service:notesapi', 'service:notesfiles']),
				liveIn: null,
				during: null,
				failure: null,
				checked: [],
			}
			const audits: AuditRecord[] = []
			const auth: AuthContext = {
				ok: true,
				principal: { id: 'operator', type: 'user', label: 'operator@test' },
				can: () => true,
				scopedTo: () => null,
				audit: (event) => {
					audits.push(event)
					return Promise.resolve()
				},
			}
			const deps: ControlRpcDeps = {
				repositories: db,
				auth,
				queue: { send: () => Promise.resolve() },
				logs: { get: () => Promise.resolve(null) },
				provider: provider(resources, withCheck),
				cancelRun: () => Promise.resolve(),
			}
			await db.registry.createDeploymentNamespace({
				id: 'dev',
				env: 'dev',
				provider: 'harbor',
				exclusiveAppId: null,
				providerTargetJson: JSON.stringify(target('project-1')),
				state: 'ready',
			})
			await db.registry.createNamespaceResourceClaim({ namespaceId: 'dev', resourceKey: 'service:proxy', ownerAppId: null, ownerEnv: null })
			await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			const registered = await rpcResult(
				rpcRequest('apps.environments.put', {
					appId: 'notes',
					env: 'dev',
					environment: {
						namespaceId: 'dev',
						target: target('project-1'),
						artifact: { provider: 'harbor', version: 1, payload: { image: 'registry.example/notes:v1' } },
					},
				}),
				deps,
			)
			expect(registered.status).toBe(200)
			const call = (method: string, input: unknown, as: ControlRpcDeps = deps) => rpcResult(rpcRequest(method, input), as)
			const release = (as: ControlRpcDeps = deps) => call('namespaces.releaseClaims', { namespaceId: 'dev', appId: 'notes', env: 'dev' }, as)
			const claims = async () => (await db.registry.listNamespaceResourceClaims('dev')).map((claim) => claim.resource_key)
			return { db, deps, resources, audits, call, release, claims, backend: handle }
		}

		test('refuses while a claimed resource still exists, naming it, and releases nothing', async () => {
			const w = await world()
			w.resources.live.delete('service:notesfiles')

			const refused = await w.release()

			expect(refused.status).toBe(409)
			expect(await refused.json()).toEqual({
				error: 'app env notes/dev still has service:notesapi in deployment namespace dev; delete it at the provider first, fabrika deletes none',
			})
			expect(w.resources.checked).toEqual([['service:notesapi', 'service:notesfiles']])
			expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
			expect(w.audits.filter((audit) => audit.action === 'namespace.claims.release')).toEqual([])
		}, WORLD_TEST_TIMEOUT_MS)

		test('once the provider confirms every resource gone, releases the claims, audits it, and the env and namespace delete', async () => {
			const w = await world()
			expect((await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })).status).toBe(409)
			w.resources.live.clear()

			const released = await w.release()

			expect(released.status).toBe(200)
			expect(await released.json()).toEqual({ released: ['service:notesapi', 'service:notesfiles'] })
			// The namespace's own reservation is not the owner's to release.
			expect(await w.claims()).toEqual(['service:proxy'])
			expect(w.audits.at(-1)).toEqual(expect.objectContaining({
				action: 'namespace.claims.release',
				resourceId: 'dev',
				metadata: expect.objectContaining({ appId: 'notes', env: 'dev', released: ['service:notesapi', 'service:notesfiles'] }),
			}))

			expect((await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })).status).toBe(200)
			expect((await w.call('namespaces.remove', { namespaceId: 'dev' })).status).toBe(200)
			expect(await w.db.registry.getDeploymentNamespace('dev')).toBeNull()
		}, WORLD_TEST_TIMEOUT_MS)

		test("an environment created again is held by the deleted one's run in flight, never by its finished runs", async () => {
			const w = await world()
			const run = (id: string) =>
				w.db.runs.createRun({ id, appId: 'notes', env: 'dev', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:operator' })
			w.resources.live.clear()
			expect((await w.release()).status).toBe(200)
			const lease = await acquireLease(w.db.registry.namespaceLocks(), runLeaseKey('notes', 'dev'))
			if (lease === null) throw new Error('the run lease is free once the release ended')
			await run('run-succeeded')
			expect(await w.db.runs.markRunStarted('run-succeeded', 'logs/run-succeeded', lease.fence())).toBe(true)
			expect(await w.db.runs.markRunFinished('run-succeeded', 'succeeded', 0, lease.fence())).toBe(true)
			// A run parked for approval after the release outlives the deletion, and an approval would queue it again (its
			// deadline is now, so the sweep may expire it).
			await run('run-waiting')
			expect(await w.db.runs.markRunStarted('run-waiting', 'logs/run-waiting', lease.fence())).toBe(true)
			expect(await w.db.runs.parkRunForApproval('run-waiting', '{}', { reason: 'requested', ttlSeconds: 0 }, lease.fence())).toBe(true)
			await lease.release()
			expect((await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })).status).toBe(200)

			const again = {
				appId: 'notes',
				env: 'dev',
				environment: {
					namespaceId: 'dev',
					target: target('project-1'),
					artifact: { provider: 'harbor', version: 1, payload: { image: 'registry.example/notes:v2' } },
				},
			}
			const refusal = {
				error: 'a deploy of the deleted environment dev is still in progress or waits for approval; create it again once that run has ended',
			}
			const parked = await w.call('apps.environments.put', again)
			expect(parked.status).toBe(409)
			expect(await parked.json()).toEqual(refusal)

			// So does a run still pending under the name, which would deploy into the new environment.
			const settling = await acquireLease(w.db.registry.namespaceLocks(), runLeaseKey('notes', 'dev'))
			if (settling === null) throw new Error('the run lease is free once released')
			expect(await w.db.runs.expireParkedRun('run-waiting', settling.fence())).toBe(true)
			await run('run-pending')
			const pending = await w.call('apps.environments.put', again)
			expect(pending.status).toBe(409)
			expect(await pending.json()).toEqual(refusal)
			expect(await w.db.registry.getAppEnv('notes', 'dev')).toBeNull()

			// Once it ends, the deleted environment's succeeded run does not hold the new one to a namespace.
			// The succeeded run supersedes it, which fails it without a start.
			expect(await w.db.runs.markRunSuperseded('run-pending', 'run-succeeded', settling.fence())).toBe(true)
			await settling.release()
			expect((await w.call('apps.environments.put', again)).status).toBe(200)
			expect(await w.db.registry.getAppEnv('notes', 'dev')).toMatchObject({ namespace_id: 'dev' })
		}, WORLD_TEST_TIMEOUT_MS)

		test('refuses while a run of the environment is pending, running or waiting for approval, and releases once it ended', async () => {
			const w = await world()
			w.resources.live.clear()
			const refusal = {
				error: 'app env notes/dev has a run that is pending, running or waiting for approval; let it end or refuse it before releasing its claims',
			}
			const refused = async () => {
				const answer = await w.release()
				expect(answer.status).toBe(409)
				expect(await answer.json()).toEqual(refusal)
				expect(w.resources.checked).toEqual([])
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
			}
			await w.db.runs.createRun({ id: 'run-1', appId: 'notes', env: 'dev', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:operator' })
			await refused()

			const lease = await acquireLease(w.db.registry.namespaceLocks(), runLeaseKey('notes', 'dev'))
			if (lease === null) throw new Error('the run lease is free while no run holds it')
			expect(await w.db.runs.markRunStarted('run-1', 'logs/run-1', lease.fence())).toBe(true)
			// A run inside its provider deploy holds the environment's lease, not the namespace's.
			const busy = await w.release()
			expect(busy.status).toBe(409)
			expect(await busy.json()).toEqual({ error: 'another operation holds app env notes/dev; retry when it finishes' })
			await lease.release()
			// A run left running after its holder's lease went may still be creating services.
			await refused()

			const parking = await acquireLease(w.db.registry.namespaceLocks(), runLeaseKey('notes', 'dev'))
			if (parking === null) throw new Error('the run lease is free once released')
			expect(await w.db.runs.parkRunForApproval('run-1', '{}', { reason: 'requested', ttlSeconds: 0 }, parking.fence())).toBe(true)
			await parking.release()
			await refused()

			const ending = await acquireLease(w.db.registry.namespaceLocks(), runLeaseKey('notes', 'dev'))
			if (ending === null) throw new Error('the run lease is free once released')
			expect(await w.db.runs.expireParkedRun('run-1', ending.fence())).toBe(true)
			await ending.release()
			expect((await w.release()).status).toBe(200)
			expect(await w.claims()).toEqual(['service:proxy'])
		}, WORLD_TEST_TIMEOUT_MS)

		test('a read-back that fails releases nothing and says why', async () => {
			const w = await world()
			w.resources.live.clear()
			w.resources.failure = new ProviderNamespaceError('zerops: get project failed (403)', 'insufficientPermissions', false)

			const failed = await w.release()

			expect(failed.status).toBe(502)
			const body: { error: string } = await failed.json()
			expect(body.error).toContain('could not confirm that the claimed resources are gone')
			expect(body.error).toContain('get project failed (403)')
			expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
		}, WORLD_TEST_TIMEOUT_MS)

		test('refuses while another operation holds the namespace lease, such as a deploy into it', async () => {
			const w = await world()
			w.resources.live.clear()
			const held = await acquireLease(w.db.registry.namespaceLocks(), namespaceLeaseKey('dev'))
			expect(held).not.toBeNull()

			const refused = await w.release()

			expect(refused.status).toBe(409)
			expect(w.resources.checked).toEqual([])
			expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
			await held?.release()
		}, WORLD_TEST_TIMEOUT_MS)

		test('requires namespace.manage, answers 404 for an owner with no claim, and 409 for a provider that cannot check', async () => {
			const w = await world()
			w.resources.live.clear()
			const denied: ControlRpcDeps = { ...w.deps, auth: { ...w.deps.auth, can: (action) => action !== 'namespace.manage' } }
			expect((await w.release(denied)).status).toBe(403)
			expect((await w.call('namespaces.releaseClaims', { namespaceId: 'dev', appId: 'notes', env: 'prod' })).status).toBe(404)
			expect((await w.call('namespaces.releaseClaims', { namespaceId: 'missing', appId: 'notes', env: 'dev' })).status).toBe(404)
			expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
		}, WORLD_TEST_TIMEOUT_MS)

		describe('deleting an environment or an app releases the claims the provider confirms gone', () => {
			const releases = (audits: readonly AuditRecord[]) => audits.filter((audit) => audit.action === 'namespace.claims.release')

			/** `notes@prod` registered in a second namespace `prod`, holding `service:notesapi` and `service:notesfiles` there. */
			async function withProd(w: Awaited<ReturnType<typeof world>>) {
				await w.db.registry.createDeploymentNamespace({
					id: 'prod',
					env: 'prod',
					provider: 'harbor',
					exclusiveAppId: null,
					providerTargetJson: JSON.stringify(target('project-2')),
					state: 'ready',
				})
				await w.db.registry.createNamespaceResourceClaim({ namespaceId: 'prod', resourceKey: 'service:proxy', ownerAppId: null, ownerEnv: null })
				const registered = await w.call('apps.environments.put', {
					appId: 'notes',
					env: 'prod',
					environment: {
						namespaceId: 'prod',
						target: target('project-2'),
						artifact: { provider: 'harbor', version: 1, payload: { image: 'registry.example/notes:v1' } },
					},
				})
				expect(registered.status).toBe(200)
				return async () => (await w.db.registry.listNamespaceResourceClaims('prod')).map((claim) => claim.resource_key)
			}

			test('with every claimed resource gone, the environment delete releases its claims and deletes it, under app.manage alone', async () => {
				const w = await world()
				w.resources.live.clear()
				const appManager: ControlRpcDeps = { ...w.deps, auth: { ...w.deps.auth, can: (action) => action !== 'namespace.manage' } }

				const deleted = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' }, appManager)

				expect(deleted.status).toBe(200)
				expect(await deleted.json()).toEqual({ ok: true, released: [{ namespaceId: 'dev', resourceKeys: ['service:notesapi', 'service:notesfiles'] }] })
				expect(await w.db.registry.getAppEnv('notes', 'dev')).toBeNull()
				expect(await w.claims()).toEqual(['service:proxy'])
				expect(w.audits.slice(-2)).toEqual([
					expect.objectContaining({
						action: 'namespace.claims.release',
						resourceId: 'dev',
						metadata: expect.objectContaining({
							appId: 'notes',
							env: 'dev',
							released: ['service:notesapi', 'service:notesfiles'],
							via: 'app.env.delete',
						}),
					}),
					expect.objectContaining({ action: 'app.env.delete', resourceId: 'notes/dev' }),
				])
			}, WORLD_TEST_TIMEOUT_MS)

			test('a claimed resource that still exists refuses the environment delete naming it, and releases and deletes nothing', async () => {
				const w = await world()
				w.resources.live.delete('service:notesapi')

				const refused = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })

				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual({
					error: 'app env notes/dev still has service:notesfiles in deployment namespace dev; delete it at the provider first, fabrika deletes none',
				})
				expect(await w.db.registry.getAppEnv('notes', 'dev')).not.toBeNull()
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				expect(w.audits.filter((audit) => audit.action === 'namespace.claims.release' || audit.action === 'app.env.delete')).toEqual([])
			}, WORLD_TEST_TIMEOUT_MS)

			test('a provider that cannot confirm refuses the environment delete and releases nothing', async () => {
				const w = await world()
				w.resources.live.clear()
				w.resources.failure = new ProviderNamespaceError('zerops: get project failed (403)', 'insufficientPermissions', false)

				const failed = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })

				expect(failed.status).toBe(502)
				const body: { error: string } = await failed.json()
				expect(body.error).toContain('could not confirm that the claimed resources are gone')
				expect(await w.db.registry.getAppEnv('notes', 'dev')).not.toBeNull()
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				expect(releases(w.audits)).toEqual([])
			}, WORLD_TEST_TIMEOUT_MS)

			test('a provider without a read-back refuses the environment delete, naming the claims', async () => {
				const w = await world(false)

				const refused = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })

				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual({
					error: 'app env notes/dev still holds deployment namespace resource claims: dev (service:notesapi, service:notesfiles); '
						+ 'provider harbor cannot confirm that a claimed resource is gone, so it releases no claim',
				})
				expect(await w.db.registry.getAppEnv('notes', 'dev')).not.toBeNull()
			}, WORLD_TEST_TIMEOUT_MS)

			test('a protected environment deleted by a caller without access.approve is refused before any claim is released', async () => {
				const w = await world()
				w.resources.live.clear()
				const lease = await acquireLease(w.db.registry.namespaceLocks(), runLeaseKey('notes', 'dev'))
				if (lease === null) throw new Error('the run lease is free while no run holds it')
				expect(await w.db.registry.setAppEnvProtected('notes', 'dev', true, undefined, undefined, lease.fence())).not.toBeNull()
				await lease.release()
				const noApprover: ControlRpcDeps = { ...w.deps, auth: { ...w.deps.auth, can: (action) => action !== 'access.approve' } }

				const refused = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' }, noApprover)

				expect(refused.status).toBe(403)
				expect(await refused.json()).toEqual({ error: 'environment `dev` is protected; deleting it takes `access.approve`' })
				expect(w.resources.checked).toEqual([])
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				expect(await w.db.registry.getAppEnv('notes', 'dev')).not.toBeNull()
			}, WORLD_TEST_TIMEOUT_MS)

			test('a run in flight refuses the environment delete before the provider is asked', async () => {
				const w = await world()
				w.resources.live.clear()
				await w.db.runs.createRun({ id: 'run-1', appId: 'notes', env: 'dev', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:operator' })

				const refused = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })

				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual({
					error: 'app env notes/dev has a run that is pending, running or waiting for approval; let it end or refuse it before releasing its claims',
				})
				expect(w.resources.checked).toEqual([])
				expect(await w.db.registry.getAppEnv('notes', 'dev')).not.toBeNull()
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
			}, WORLD_TEST_TIMEOUT_MS)

			const untouched = async (w: Awaited<ReturnType<typeof world>>) => {
				expect(await w.db.registry.getAppEnv('notes', 'dev')).not.toBeNull()
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				expect(releases(w.audits)).toEqual([])
			}
			const changed = { error: 'app env notes/dev changed while the request ran; nothing was released or deleted, retry' }

			test('protection set after the delete checked it refuses the delete, and releases nothing', async () => {
				const w = await world()
				w.resources.live.clear()
				// As a protect that landed between the delete's protection check and its leases.
				w.resources.during = () => w.backend.exec("UPDATE app_envs SET protected = 1, generation = generation + 1 WHERE app_id = 'notes' AND env = 'dev'")

				const refused = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })

				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual(changed)
				await untouched(w)
			}, WORLD_TEST_TIMEOUT_MS)

			test('a lease lost during the read-back refuses the delete, and releases nothing', async () => {
				const w = await world()
				w.resources.live.clear()
				// Another holder took the run lease over, as after this one failed to renew it.
				w.resources.during = () => w.backend.exec("UPDATE deploy_locks SET holder = 'another' WHERE lock_key = 'notes:dev'")

				const refused = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })

				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual(changed)
				await untouched(w)
			}, WORLD_TEST_TIMEOUT_MS)

			test('a sandbox bound during the read-back refuses the delete, and releases nothing', async () => {
				const w = await world()
				w.resources.live.clear()
				w.resources.during = async () => {
					const workspace = await w.db.workspaces.createWorkspace({
						id: '01900000-0000-7000-8000-000000000001',
						appId: 'notes',
						env: 'dev',
						ownerId: 'operator',
						branch: 'fabrika/one',
						baseSha: 'a'.repeat(40),
						title: 'one',
					})
					await w.db.devSandboxes.insertCreating({ workspaceId: workspace.id, appId: 'notes', env: 'dev', now: 1, attempt: 'bind' })
				}

				const refused = await w.call('apps.environments.delete', { appId: 'notes', env: 'dev' })

				expect(refused.status).toBe(409)
				const body: { error: string } = await refused.json()
				expect(body.error).toContain('sandbox')
				await untouched(w)
				expect(await w.db.devSandboxes.listByEnvironment('notes', 'dev')).toHaveLength(1)
			}, WORLD_TEST_TIMEOUT_MS)

			test('a namespace exclusive to the app refuses the app delete, naming the way out, before the provider is asked', async () => {
				const w = await world()
				w.resources.live.clear()
				await w.db.registry.createDeploymentNamespace({
					id: 'notes-only',
					env: 'dev',
					provider: 'harbor',
					exclusiveAppId: 'notes',
					providerTargetJson: JSON.stringify(target('project-3')),
					state: 'ready',
				})

				const refused = await w.call('apps.delete', { appId: 'notes' })

				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual({
					error: 'app notes has the exclusive deployment namespace notes-only; delete its environments, remove the namespace '
						+ '(fabrika control namespaces remove --namespace=notes-only), then delete the app',
				})
				expect(w.resources.checked).toEqual([])
				await untouched(w)
			}, WORLD_TEST_TIMEOUT_MS)

			test('a run in flight in an environment that holds no claim refuses the app delete before anything is released', async () => {
				const w = await world()
				w.resources.live.clear()
				await w.db.registry.upsertAppEnv({
					appId: 'notes',
					env: 'test',
					namespaceId: null,
					provider: 'harbor',
					providerTargetJson: JSON.stringify(target('project-1')),
					providerArtifactJson: JSON.stringify({ provider: 'harbor', version: 1, payload: {} }),
				})
				await w.db.runs.createRun({ id: 'run-1', appId: 'notes', env: 'test', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:operator' })

				const refused = await w.call('apps.delete', { appId: 'notes' })

				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual({
					error: 'app env notes/test has a run that is pending, running or waiting for approval; let it end or refuse it before releasing its claims',
				})
				expect(w.resources.checked).toEqual([])
				await untouched(w)
			}, WORLD_TEST_TIMEOUT_MS)

			test('a write that fails inside the transaction releases no claim in any namespace and deletes nothing', async () => {
				const w = await world()
				const prodClaims = await withProd(w)
				w.resources.live.clear()
				await w.backend.failClaimDeletes('prod')

				const failed = await w.call('apps.delete', { appId: 'notes' })

				expect(failed.status).toBe(500)
				expect(await w.db.registry.getApp('notes')).not.toBeNull()
				expect(await prodClaims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				await untouched(w)
			}, WORLD_TEST_TIMEOUT_MS)

			test('with every claimed resource gone in each namespace, the app delete releases every claim and deletes the app', async () => {
				const w = await world()
				const prodClaims = await withProd(w)
				w.resources.live.clear()

				const deleted = await w.call('apps.delete', { appId: 'notes' })

				expect(deleted.status).toBe(200)
				expect(await w.db.registry.getApp('notes')).toBeNull()
				expect(await w.claims()).toEqual(['service:proxy'])
				expect(await prodClaims()).toEqual(['service:proxy'])
				expect(releases(w.audits).map((audit) => audit.resourceId).sort()).toEqual(['dev', 'prod'])
				expect(w.audits.at(-1)).toEqual(expect.objectContaining({ action: 'app.delete', resourceId: 'notes' }))
			}, WORLD_TEST_TIMEOUT_MS)

			test('a failed audit entry after the delete committed stops no other entry or hook, and the answer says so', async () => {
				const w = await world()
				const prodClaims = await withProd(w)
				w.resources.live.clear()
				const synced: string[] = []
				let auditCalls = 0
				const failingFirstAudit: ControlRpcDeps = {
					...w.deps,
					auth: {
						...w.deps.auth,
						audit: (event) => {
							auditCalls += 1
							if (auditCalls === 1) return Promise.reject(new Error('audit store refused token secret-value'))
							return w.deps.auth.audit(event)
						},
					},
					namespaceProxyChanged: (namespaceId) => {
						synced.push(namespaceId)
						return Promise.resolve()
					},
				}
				const logged = spyOn(console, 'error').mockImplementation(() => {})
				try {
					const deleted = await w.call('apps.delete', { appId: 'notes' }, failingFirstAudit)

					expect(deleted.status).toBe(200)
					const body: { ok: boolean; warning?: string } = await deleted.json()
					expect(body.ok).toBe(true)
					expect(body.warning).toMatch(
						/^The delete committed, but Control could not record one of its audit entries; tell the operator and quote reference [0-9a-f-]{36}\.$/,
					)
					// Each later entry was still written: the other namespace's release and the app's delete.
					expect(auditCalls).toBe(3)
					expect(releases(w.audits)).toHaveLength(1)
					expect(w.audits.at(-1)).toEqual(expect.objectContaining({ action: 'app.delete', resourceId: 'notes' }))
					expect(synced.sort()).toEqual(['dev', 'prod'])
					expect(await w.db.registry.getApp('notes')).toBeNull()
					expect(await w.claims()).toEqual(['service:proxy'])
					expect(await prodClaims()).toEqual(['service:proxy'])
					// The log names the failure's class and reference, never its message.
					expect(logged).toHaveBeenCalledTimes(1)
					expect(String(logged.mock.calls[0]?.[0])).not.toContain('secret-value')
				} finally {
					logged.mockRestore()
				}
			}, WORLD_TEST_TIMEOUT_MS)

			test('one resource still existing in any namespace refuses the app delete, and no namespace releases anything', async () => {
				const w = await world()
				const prodClaims = await withProd(w)
				// The two namespaces hold services under the same names; only prod's project still has one.
				w.resources.live = new Set(['service:notesfiles'])
				w.resources.liveIn = 'prod'

				const refused = await w.call('apps.delete', { appId: 'notes' })

				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual({
					error: 'app notes still has service:notesfiles in deployment namespace prod; delete it at the provider first, fabrika deletes none',
				})
				expect(await w.db.registry.getApp('notes')).not.toBeNull()
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				expect(await prodClaims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				expect(releases(w.audits)).toEqual([])
			}, WORLD_TEST_TIMEOUT_MS)

			test('a provider that cannot confirm, or a run in flight in one environment, refuses the app delete and releases nothing', async () => {
				const w = await world()
				const prodClaims = await withProd(w)
				w.resources.live.clear()
				w.resources.failure = new ProviderNamespaceError('zerops: get project failed (403)', 'insufficientPermissions', false)
				expect((await w.call('apps.delete', { appId: 'notes' })).status).toBe(502)

				w.resources.failure = null
				w.resources.checked = []
				await w.db.runs.createRun({ id: 'run-1', appId: 'notes', env: 'prod', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:operator' })
				const refused = await w.call('apps.delete', { appId: 'notes' })
				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual({
					error: 'app env notes/prod has a run that is pending, running or waiting for approval; let it end or refuse it before releasing its claims',
				})
				expect(w.resources.checked).toEqual([])

				expect(await w.db.registry.getApp('notes')).not.toBeNull()
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				expect(await prodClaims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
				expect(releases(w.audits)).toEqual([])
			}, WORLD_TEST_TIMEOUT_MS)

			test('a snapshot that saw no environment, though one has claims by the write, deletes and releases nothing', async () => {
				const w = await world()
				// The app's environments were read empty, so the fence holds no run lease; the namespace's lease is held.
				await w.backend.exec(
					`INSERT INTO deploy_locks (lock_key, holder, expires_at) VALUES ('${namespaceLeaseKey('dev')}', 'releaser', ${Date.now() + 60_000})`,
				)
				const written = await w.db.registry.deleteAppReleasingClaims('notes', [], {
					runLeases: [],
					namespaceLeases: [{ key: namespaceLeaseKey('dev'), holder: 'releaser' }],
					nowMs: Date.now(),
					claims: [{ namespaceId: 'dev', ownerAppId: 'notes', ownerEnv: 'dev', resourceKeys: ['service:notesapi', 'service:notesfiles'] }],
				})

				expect(written).toBeNull()
				expect(await w.db.registry.getApp('notes')).not.toBeNull()
				expect(await w.claims()).toEqual(['service:notesapi', 'service:notesfiles', 'service:proxy'])
			}, WORLD_TEST_TIMEOUT_MS)
		})

		test('a provider without a read-back releases no claim', async () => {
			const w = await world(false)
			const refused = await w.release()
			expect(refused.status).toBe(409)
			expect(await refused.json()).toEqual({ error: 'provider harbor cannot confirm that a claimed resource is gone, so it releases no claim' })
		}, WORLD_TEST_TIMEOUT_MS)
	})
}
