// `apps.environments.setMcp` (ADR-0109), through the RPC router against the real schema: a person with `access.approve`
// for the whole installation decides whether an environment serves its tools; a namespace proxy that cannot serve them is
// refused before anything is written, and a deploy without a namespace carries the setting to its provider.

import type { AuthContext, DomainEvent } from '@fabrika/auth'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { uuidv7 } from '@fabrika/platform'
import { type ControlProvider, type ProviderDeployInput, ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { republishNamespace } from '../api/namespaces'
import { executeDeploy, providerEnvironment as deployedEnvironment } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import type { ControlRpcDeps } from '../services'
import { memoryCommits } from './helpers/commits'
import { createHarness } from './helpers/harness'
import { kitFiles, NOTES_MIGRATION } from './helpers/kit-contract'
import { fixtureProtect, makeFakeLock } from './helpers/lock'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'
import { noRunLogs } from './helpers/run-logs'

const TARGET = { appId: 'notes', env: 'prod' }

/** A person who holds `access.approve` at the scope values `scoped` names, or everywhere. */
function person(audits: DomainEvent[], scoped = false): AuthContext {
	return {
		ok: true,
		principal: { id: 'operator', type: 'user', label: 'operator@test' },
		can: (action, scope) => action === CONTROL_ACTIONS.ACCESS_APPROVE && (!scoped || scope !== undefined),
		scopedTo: () => null,
		audit: (event) => {
			audits.push(event)
			return Promise.resolve()
		},
	}
}

/** `serves`: whether the namespace's pinned proxy serves tools; `absent`: the provider's proxies serve none. */
async function world(serves: boolean | 'absent' | 'no namespaces') {
	const { db } = createHarness()
	const audits: DomainEvent[] = []
	const republished: ProviderNamespaceMember[][] = []
	const provider: ControlProvider = serves === 'no namespaces' ? fakeControlProvider : {
		...fakeControlProvider,
		namespaces: {
			normalize: (namespace) => namespace,
			namespaceResourceClaims: (namespace) => [`service:proxy:${namespace.id}`],
			registrationResourceClaims: () => [],
			provision: (input) => Promise.resolve(input.namespace),
			reconcile: (input) => Promise.resolve(input.namespace),
			republish: (input) => {
				republished.push([...input.members])
				return Promise.resolve({ namespace: input.namespace, settled: true })
			},
			...(serves === 'absent' ? {} : {
				assertServesTools: (namespace: { readonly id: string }) => {
					if (!serves) throw new ProviderNamespaceError(`the proxy of \`${namespace.id}\` serves no MCP tools; re-pin it`, 'proxyToolsUnsupported', false)
				},
			}),
		},
	}
	const queue = { send: () => Promise.resolve() }
	const deps: ControlRpcDeps = {
		repositories: db,
		auth: person(audits),
		queue,
		logs: { get: () => Promise.resolve(null) },
		provider,
		cancelRun: () => Promise.resolve(),
		namespaceProxyChanged: (namespaceId) =>
			republishNamespace({ repositories: db, provider, lock: makeFakeLock(db), queue }, namespaceId, { wait: 'started' }),
	}
	await db.registry.createApp({ id: TARGET.appId, repoUrl: 'github.com/acme/notes' })
	const placed = { ...providerEnvironment(TARGET.appId, TARGET.env, { domain: 'notes.example.com' }) }
	if (serves === 'no namespaces') {
		await db.registry.upsertAppEnv(placed)
	} else {
		await db.registry.createDeploymentNamespaceWithResourceClaims({
			id: 'apps-prod',
			env: TARGET.env,
			provider: TEST_PROVIDER_ID,
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify({ provider: TEST_PROVIDER_ID, version: 1, payload: {} }),
			state: 'ready',
		}, ['service:proxy:apps-prod'])
		await db.registry.upsertAppEnv({ ...placed, namespaceId: 'apps-prod' })
	}
	return { deps, audits, republished, stored: async () => (await db.registry.getAppEnv(TARGET.appId, TARGET.env))?.mcp }
}

const answerSchema = z.object({ mcp: z.string().optional(), error: z.string().optional(), warning: z.string().optional() })

async function set(deps: ControlRpcDeps, mcp: string, request = rpcRequest('apps.environments.setMcp', { ...TARGET, mcp })) {
	const response = await rpcResult(request, deps, { consoleOrigin: 'https://control.test' })
	return { status: response.status, body: answerSchema.parse(await response.json()) }
}

describe('who an environment serves its MCP tools to', () => {
	test('an environment serves none until a person says so; the proxy gets the setting and the change is audited', async () => {
		const w = await world(true)
		expect(await w.stored()).toBe('off')

		expect(await set(w.deps, 'cli')).toMatchObject({ status: 200, body: { mcp: 'cli' } })
		expect(w.republished.at(-1)?.map((member) => member.mcp)).toEqual(['cli'])
		expect(await set(w.deps, 'off')).toMatchObject({ status: 200, body: { mcp: 'off' } })
		expect(w.republished.at(-1)?.[0]).not.toHaveProperty('mcp')

		expect(w.audits.map(({ action, resourceId, metadata }) => ({ action, resourceId, metadata }))).toEqual([
			{ action: 'app.env.mcp', resourceId: 'notes/prod', metadata: { mcp: 'cli', previous: 'off' } },
			{ action: 'app.env.mcp', resourceId: 'notes/prod', metadata: { mcp: 'off', previous: 'cli' } },
		])
	})

	test('a change whose record fails stands, reaches the proxy, and its answer says that it is not recorded', async () => {
		const w = await world(true)
		const unrecorded: AuthContext = { ...w.deps.auth, audit: () => Promise.reject(new Error('the audit is away')) }
		const answer = await set({ ...w.deps, auth: unrecorded }, 'cli')
		expect(answer).toMatchObject({ status: 200, body: { mcp: 'cli' } })
		expect(answer.body.warning).toMatch(/^The change committed, but Control could not record one of its audit entries; .* reference /)
		expect(await w.stored()).toBe('cli')
		expect(w.republished.at(-1)?.map((member) => member.mcp)).toEqual(['cli'])
		expect((await set(w.deps, 'off')).body).not.toHaveProperty('warning')
	})

	test('changes only the environment and the value it read: not one created anew under the name, nor over another change', async () => {
		const w = await world('no namespaces')
		const { registry } = w.deps.repositories
		const read = await registry.getAppEnv(TARGET.appId, TARGET.env)
		if (read === null) throw new Error('the environment is gone')
		expect((await registry.setAppEnvMcp(read, 'cli'))?.mcp).toBe('cli')
		// What this one read is not there any more, so its record would name the wrong value before it.
		expect(await registry.setAppEnvMcp(read, 'off')).toBeNull()
		const current = { ...read, mcp: 'cli' }
		expect(await registry.setAppEnvMcp({ ...current, generation: read.generation + 1 }, 'off')).toBeNull()
		expect((await registry.setAppEnvMcp(current, 'off'))?.mcp).toBe('off')

		await registry.deleteAppEnv(TARGET.appId, TARGET.env)
		await registry.upsertAppEnv(providerEnvironment(TARGET.appId, TARGET.env, { domain: 'notes.example.com' }))
		expect(await registry.setAppEnvMcp(read, 'cli')).toBeNull()
		expect(await w.stored()).toBe('off')
	})

	test('a value no release knows, or a later one stored before a rollback, serves nobody', async () => {
		const w = await world(true)
		expect((await set(w.deps, 'connectors')).status).toBe(400)
		const row = await w.deps.repositories.registry.getAppEnv(TARGET.appId, TARGET.env)
		if (row === null) throw new Error('the environment is gone')
		expect(await deployedEnvironment(w.deps.repositories, { ...row, mcp: 'connectors', namespace_id: null })).not.toHaveProperty('mcp')
	})

	test('takes access.approve for the whole installation: an approver of the application alone, a key and an agent are refused', async () => {
		const w = await world(true)
		const scoped = await set({ ...w.deps, auth: person(w.audits, true) }, 'cli')
		expect(scoped).toMatchObject({
			status: 403,
			body: { error: 'who an environment serves its MCP tools to is set with `access.approve` for the whole installation' },
		})
		const service: AuthContext = { ...person(w.audits), principal: { id: 'svc', type: 'service', label: 'builder' } }
		expect((await set({ ...w.deps, auth: service }, 'cli')).status).toBe(403)
		const keyed = rpcRequest('apps.environments.setMcp', { ...TARGET, mcp: 'cli' })
		keyed.headers.set('Authorization', 'Bearer px_a_persons_own_key')
		expect(await set(w.deps, 'cli', keyed)).toMatchObject({
			status: 403,
			body: { error: 'only a person signed in to the console sets who an environment serves its MCP tools to' },
		})
		expect(await w.stored()).toBe('off')
		expect(w.audits).toEqual([])
		expect(w.republished).toEqual([])
	})

	test('is refused before anything is written where the proxy cannot serve tools, and can still be turned off there', async () => {
		for (
			const [serves, error] of [[false, 'the proxy of `apps-prod` serves no MCP tools; re-pin it'], [
				'absent',
				`the ${TEST_PROVIDER_ID} namespace proxy serves no MCP tools`,
			]] as const
		) {
			const w = await world(serves)
			expect(await set(w.deps, 'cli')).toEqual({ status: 409, body: { error } })
			expect(await w.stored()).toBe('off')
			expect(w.audits).toEqual([])
			expect((await set(w.deps, 'off')).status).toBe(200)
		}
	})

	test('a provider without a namespace proxy gets it with the environment it deploys', async () => {
		const w = await world('no namespaces')
		const row = async () => {
			const stored = await w.deps.repositories.registry.getAppEnv(TARGET.appId, TARGET.env)
			if (stored === null) throw new Error('the environment is gone')
			return stored
		}
		expect(await deployedEnvironment(w.deps.repositories, await row())).not.toHaveProperty('mcp')
		expect((await set(w.deps, 'cli')).status).toBe(200)
		expect((await deployedEnvironment(w.deps.repositories, await row())).mcp).toBe('cli')
	})

	test('the list of namespaces says which proxies can serve tools', async () => {
		for (const [serves, expected] of [[true, true], [false, false], ['absent', false]] as const) {
			const w = await world(serves)
			const manager: AuthContext = { ...w.deps.auth, can: () => true }
			const response = await rpcResult(rpcRequest('namespaces.list', undefined), { ...w.deps, auth: manager }, { consoleOrigin: 'https://control.test' })
			expect(await response.json()).toMatchObject({ items: [{ id: 'apps-prod', servesTools: expected }] })
		}
	})

	test('a deploy under way publishes the setting as its approval found it, not as the run began', async () => {
		for (const [before, meanwhile, published] of [['cli', 'off', undefined], ['off', 'cli', 'cli']] as const) {
			const { db } = createHarness()
			await db.registry.createApp({ id: TARGET.appId, repoUrl: 'github.com/acme/notes' })
			await db.registry.upsertAppEnv(providerEnvironment(TARGET.appId, TARGET.env, { domain: 'notes.example.com' }))
			await fixtureProtect(db.registry, makeFakeLock(db), TARGET, false)
			const turn = async (mcp: 'off' | 'cli') => {
				const row = await db.registry.getAppEnv(TARGET.appId, TARGET.env)
				if (row === null || await db.registry.setAppEnvMcp(row, mcp) === null) throw new Error('the setting was not stored')
			}
			await turn(before)
			const inputs: ProviderDeployInput[] = []
			const files = { ...kitFiles(), [`db/migrations/${NOTES_MIGRATION.name}`]: NOTES_MIGRATION.sql }
			const provider: ControlProvider = {
				...fakeControlProvider,
				applicationRoot: () => '',
				resolveSource: async () => {
					await turn(meanwhile)
					return { commitSha: 'c'.repeat(40) }
				},
				deploy: (input) => {
					inputs.push(input)
					return Promise.resolve({ state: 'succeeded' })
				},
			}
			const runId = uuidv7()
			await db.runs.createRun({ id: runId, ...TARGET, ref: 'refs/heads/main', trigger: 'manual', actor: 'user:test' })
			const outcome = await executeDeploy({
				repositories: db,
				provider,
				secrets: new VaultSecretResolver({}),
				lock: makeFakeLock(db),
				queue: { send: () => Promise.resolve() },
				logs: noRunLogs,
				commits: { ...memoryCommits(), open: (input) => memoryCommits(files).open(input) },
			}, { runId })
			expect([outcome.status, inputs.map(({ environment }) => environment.mcp)]).toEqual(['succeeded', [published]])
		}
	})

	test('saving the environment again keeps the setting, and one created anew under its name starts with none', async () => {
		const w = await world('no namespaces')
		await set(w.deps, 'cli')
		await w.deps.repositories.registry.upsertAppEnv(providerEnvironment(TARGET.appId, TARGET.env, { domain: 'other.example.com' }))
		expect(await w.stored()).toBe('cli')
	})
})
