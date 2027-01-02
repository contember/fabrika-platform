// A deployment namespace created, taken over or changed by request (ADR-0083 §8): who may ask and approve, that the proxy
// source is never the agent's, that a change is judged by every application it reaches, and how an interrupted one ends.

import type { AuthContext } from '@fabrika/auth'
import { type DomainEvent, permits } from '@fabrika/auth-core'
import { type ApprovalPolicy, type ApprovalSettings, CONTROL_ACTIONS, STRICT_POLICY, STRICT_SETTINGS } from '@fabrika/control-contract'
import { SqlDeployLocks } from '@fabrika/platform'
import {
	type ControlProvider,
	type JsonValue,
	PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED,
	type ProviderDeploymentNamespace,
	ProviderNamespaceError,
	type ProviderNamespaceFact,
	type ProviderNamespacePlan,
	type ProviderNamespacePlanInput,
	type ProviderNamespacePresentation,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { ControlApiError } from '../api/domain'
import { storedPolicy, storedSettings } from '../approval/categories'
import {
	type ApprovalRequestContext,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { appScope } from '../iam'
import type { ControlJobMessage } from '../run-lifecycle'
import { createHarness, harnessDatabase } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { consoleTokenHeaders } from './helpers/passkeys'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'

const ORIGIN = 'https://console.example.test'
const CREATE = { appId: 'notes', env: 'prod', namespaceId: 'notes-prod', preset: 'small' }
const UPDATE = { appId: 'notes', env: 'prod', namespaceId: 'apps-prod', change: { proxySource: 'current' } }

interface Who {
	readonly credential: 'console' | 'oauth' | 'key'
	readonly id: string
	readonly actions: readonly string[]
	/** Holds its actions at `notes` alone. */
	readonly scoped?: true
}
const ADA: Who = { credential: 'console', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_APPROVE, CONTROL_ACTIONS.NAMESPACE_MANAGE] }
const BOB: Who = { ...ADA, id: 'p-bob' }
const AGENT: Who = { credential: 'oauth', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_REQUEST], scoped: true }

const field = (value: JsonValue | undefined, key: string): JsonValue | undefined =>
	typeof value === 'object' && value !== null && !Array.isArray(value) ? value[key] : undefined
const text = (value: JsonValue | undefined): string | null => (typeof value === 'string' ? value : null)

interface Installation {
	pin: string
	/** What `apply` meets: it fails before anything changed, or loses the answer. */
	fault: 'refused' | 'lost' | null
}

/** A provider that plans as the shipped ones do: the proxy source is the installation's, and an option it does not know is refused. */
function providerOf(state: Installation): ControlProvider {
	const sourceOf = (namespace: ProviderDeploymentNamespace) => text(field(namespace.target.payload, 'proxySource'))
	const projectOf = ({ id, target: { payload } }: ProviderDeploymentNamespace): ProviderNamespaceFact => {
		const name = text(field(payload, 'name')) ?? id
		const project = text(field(payload, 'projectId'))
		return project === null ? { label: 'Project', value: name } : { label: 'Project', value: `${name} (${project})`, resource: true }
	}
	const present = (namespace: ProviderDeploymentNamespace): ProviderNamespacePresentation => ({
		preset: 'small',
		title: namespace.id,
		facts: [{ label: 'Proxy source', value: sourceOf(namespace) ?? 'none' }, projectOf(namespace), {
			label: 'Databases',
			value: 'one shared PostgreSQL',
		}],
		instructions: ['Point the DNS at it'],
	})
	const plan = (input: ProviderNamespacePlanInput, resource?: string): ProviderNamespacePlan => {
		if (input.preset !== 'small') throw new Error(`preset ${input.preset} is not supported`)
		const unknown = Object.keys(typeof input.options === 'object' && input.options !== null ? input.options : {}).filter((key) => key !== 'name')
		if (unknown.length > 0) throw new Error(`unknown plan option ${unknown.join(', ')}`)
		const name = text(field(input.options, 'name')) ?? input.id
		const namespace: ProviderDeploymentNamespace = {
			id: input.id,
			env: input.env,
			...(input.exclusiveAppId === undefined ? {} : { exclusiveAppId: input.exclusiveAppId }),
			target: {
				provider: TEST_PROVIDER_ID,
				version: 1,
				payload: { proxySource: state.pin, name, ...(resource === undefined ? {} : { projectId: resource }) },
			},
		}
		return { namespace, presentation: present(namespace) }
	}
	return {
		...fakeControlProvider,
		namespaces: {
			normalize: (row) => row,
			namespaceResourceClaims: (row) => [`service:proxy:${row.id}`],
			registrationResourceClaims: () => [],
			provision: (input) => Promise.resolve(input.namespace),
			reconcile: (input) => Promise.resolve(input.namespace),
			republish: (input) => Promise.resolve({ namespace: input.namespace, settled: true }),
			operator: {
				presets: [],
				plan: (input) => plan(input),
				adoption: {
					effect: () => 'the proxy that runs there is replaced',
					plan,
					resourceOf: (target) => text(field(target.payload, 'projectId')) ?? undefined,
				},
				present,
			},
			updates: {
				plan: (namespace, requested) => {
					if (field(requested.payload, 'proxySource') !== 'current' || Object.keys(Object(requested.payload)).length !== 1) {
						throw new Error('only the current proxy source can be set')
					}
					const from = sourceOf(namespace)
					const payload = { ...(typeof namespace.target.payload === 'object' ? namespace.target.payload : {}), proxySource: state.pin }
					return {
						namespace: { ...namespace, target: { ...namespace.target, payload } },
						change: from === state.pin ? null : { field: 'proxySource', from, to: state.pin },
					}
				},
				apply: ({ next }) => {
					if (state.fault === 'refused') return Promise.reject(new ProviderNamespaceError('the provider said no', 'refused', false))
					if (state.fault === 'lost') {
						return Promise.reject(new ProviderNamespaceError('the connection dropped', PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED, true))
					}
					return Promise.resolve(next)
				},
			},
		},
	}
}

/** `apps-prod` holds `notes` and `billing`; its proxy is pinned to an older source than the installation's. */
async function world() {
	const { repositories: db } = createHarness()
	const d1 = harnessDatabase(db)
	const audits: DomainEvent[] = []
	const sent: ControlJobMessage[] = []
	const state: Installation = { pin: 'pin-new', fault: null }
	let queueFails = false
	const provider = providerOf(state)
	const locks = new SqlDeployLocks(d1)
	const namespace = (id: string, payload: JsonValue) =>
		db.registry.createDeploymentNamespaceWithResourceClaims({
			id,
			env: 'prod',
			provider: TEST_PROVIDER_ID,
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify({ provider: TEST_PROVIDER_ID, version: 1, payload }),
			state: 'ready',
		}, [`service:proxy:${id}`])
	await namespace('apps-prod', { proxySource: 'pin-old', projectId: 'project-1' })
	const place = async (appId: string) => {
		await db.registry.createApp({ id: appId, repoUrl: `github.com/acme/${appId}` })
		await db.registry.upsertAppEnv({ ...providerEnvironment(appId, 'prod', { domain: `${appId}.example.com` }), namespaceId: 'apps-prod' })
	}
	await place('notes')
	await place('billing')

	function context(who: Who): ApprovalRequestContext {
		const headers: Record<string, string> = { 'Sec-Fetch-Site': 'same-origin', ...consoleTokenHeaders(who.id) }
		if (who.credential !== 'console') headers.Authorization = 'Bearer px_test'
		const grants = who.actions.map((action) => ({ action, scope: who.scoped ? appScope('notes') : null, source: 'grant' as const }))
		const auth: AuthContext = {
			ok: true,
			principal: { id: who.id, type: who.credential === 'key' ? 'service' : 'user', label: who.id },
			...(who.credential === 'oauth'
				? { oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['request'], grantId: 'grant-1', tokenId: 't' } }
				: {}),
			can: (action, scope) => permits(grants, action, scope),
			scopedTo: () => null,
			audit: (event) => {
				audits.push(event)
				return Promise.resolve()
			},
		}
		return {
			repositories: db,
			reservedHosts: [],
			provider,
			auth,
			admission: { request: new Request(`${ORIGIN}/api/rpc`, { method: 'POST', headers }) },
			lock: locks,
			queue: {
				send: (message) => {
					if (queueFails) return Promise.reject(new Error('the queue did not answer'))
					sent.push(message)
					return Promise.resolve()
				},
			},
			consoleOrigin: ORIGIN,
		}
	}
	const ask = (kind: string, input: JsonValue, who: Who = AGENT) => createApprovalRequestUseCase(context(who), { kind, input })
	const read = (id: string, who: Who = ADA) => getApprovalRequestUseCase(context(who), id)
	return {
		db,
		d1,
		audits,
		sent,
		state,
		ask,
		read,
		place,
		namespace,
		failQueue: () => {
			queueFails = true
		},
		/** Runs `change` after an execution's last look at the before-state. */
		beforeExecution: (change: () => Promise<unknown>) => {
			const requests = db.approvalRequests
			const start = requests.startExecution.bind(requests)
			requests.startExecution = async (...of) => {
				await change()
				return start(...of)
			}
		},
		page: async (id: string, who: Who = ADA) => JSON.stringify((await read(id, who)).description),
		decide: async (id: string, who: Who = ADA) => {
			const { inputDigest } = await read(id)
			return decideApprovalRequestUseCase(context(who), { id, decision: 'approve', inputDigest })
		},
		sweep: () => sweepApprovalRequests({ repositories: db, lock: locks, provider }),
		protect: (appId: string, policy: ApprovalPolicy = STRICT_POLICY, settings: ApprovalSettings = STRICT_SETTINGS) =>
			fixtureProtect(db.registry, locks, { appId, env: 'prod' }, true, Date.now, storedPolicy(policy), storedSettings(settings)),
		payload: async (id: string) => {
			const row = await db.registry.getDeploymentNamespace(id)
			if (row === null) return null
			const stored: { payload: JsonValue } = JSON.parse(row.provider_target_json)
			return stored.payload
		},
	}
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

describe('a new deployment namespace as an approval request', () => {
	test('an agent asks with plan options, a person who manages namespaces approves, and Control plans the target', async () => {
		const w = await world()
		const { id } = await w.ask('namespaces.create', { ...CREATE, exclusive: true, options: { name: 'Notes' } })
		expect(await w.payload('notes-prod')).toBeNull()
		const page = await w.page(id)
		for (
			const said of ['notes-prod', 'one shared PostgreSQL', 'charges for it', 'notes alone', 'its databases and their data included', 'Point the DNS']
		) {
			expect(page).toContain(said)
		}
		expect(await w.decide(id)).toMatchObject({ state: 'executed', result: { namespaceId: 'notes-prod' } })
		expect(await w.payload('notes-prod')).toEqual({ proxySource: 'pin-new', name: 'Notes' })
		expect((await w.db.registry.getDeploymentNamespace('notes-prod'))?.exclusive_app_id).toBe('notes')
		expect(w.sent).toMatchObject([{ kind: 'namespace', namespaceId: 'notes-prod' }])
		expect(w.audits.some(({ action }) => action === 'namespace.create')).toBe(true)
	})

	test('an existing resource is taken over by its id, unless something here names it already', async () => {
		const w = await world()
		expect((await status(w.ask('namespaces.adopt', { ...CREATE, resource: 'project-1' }))).status).toBe(409)
		for (const resource of ['', 'project-1/', '../project-1', 'a b']) {
			expect((await status(w.ask('namespaces.adopt', { ...CREATE, resource }))).status).toBe(400)
		}
		const { id } = await w.ask('namespaces.adopt', { ...CREATE, resource: 'project-7' })
		for (
			const said of ['the proxy that runs there is replaced', 'Control checked neither its name nor what is in it', 'before the namespace is ready']
		) {
			expect(await w.page(id)).toContain(said)
		}
		expect((await w.decide(id)).state).toBe('executed')
		expect(await w.payload('notes-prod')).toEqual({ proxySource: 'pin-new', name: 'notes-prod', projectId: 'project-7' })

		// A name somebody else gave is no resource, so the answer does not confirm a guess of it.
		await w.ask('namespaces.adopt', { ...CREATE, namespaceId: 'guess', resource: 'pin-old' })

		const late = await w.ask('namespaces.adopt', { ...CREATE, namespaceId: 'second', resource: 'project-8' })
		const other = await w.ask('namespaces.adopt', { ...CREATE, namespaceId: 'third', resource: 'project-8' })
		expect((await w.decide(late.id)).state).toBe('executed')
		expect((await w.decide(other.id)).state).toBe('stale')
		expect(await w.payload('third')).toBeNull()
	})

	test('of two takeovers approved together only one gets the resource', async () => {
		const w = await world()
		await w.db.registry.upsertAppEnv(providerEnvironment('billing', 'stage', { domain: null }))
		const everywhere: Who = { credential: 'oauth', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_REQUEST] }
		const first = await w.ask('namespaces.adopt', { ...CREATE, resource: 'project-7' }, everywhere)
		const second = await w.ask(
			'namespaces.adopt',
			{ ...CREATE, appId: 'billing', env: 'stage', namespaceId: 'billing-stage', resource: 'project-7' },
			everywhere,
		)
		const ends = await Promise.all([w.decide(first.id), w.decide(second.id)])
		expect(ends.map((end) => end.state).filter((state) => state === 'executed')).toHaveLength(1)
		expect([await w.payload('notes-prod'), await w.payload('billing-stage')].filter((payload) => payload !== null)).toHaveLength(1)
	})

	test('a takeover started between the last check and the write is not doubled', async () => {
		const w = await world()
		const { id } = await w.ask('namespaces.adopt', { ...CREATE, resource: 'project-7' })
		w.beforeExecution(() => w.namespace('rival', { proxySource: 'pin-old', projectId: 'project-7' }))
		expect((await w.decide(id)).state).toBe('failed')
		expect(await w.payload('notes-prod')).toBeNull()
	})

	test('neither a target nor a proxy source is taken from the agent', async () => {
		const w = await world()
		const target = { provider: TEST_PROVIDER_ID, version: 1, payload: { proxySource: 'mine' } }
		for (
			const input of [
				{ ...CREATE, target },
				{ ...CREATE, options: { proxySource: 'mine' } },
				{ ...CREATE, resource: 'project-7' },
				{ ...CREATE, preset: 'huge' },
			]
		) {
			expect((await status(w.ask('namespaces.create', input))).status).toBe(400)
		}
		expect((await status(w.ask('namespaces.update', { ...UPDATE, change: { proxySource: 'mine' } }))).status).toBe(400)
	})

	test('no agent, key or person without a global right to manage namespaces approves it', async () => {
		const w = await world()
		for (const [kind, input] of [['namespaces.create', CREATE], ['namespaces.update', UPDATE]] as const) {
			const { id } = await w.ask(kind, input)
			for (
				const who of [
					{ ...AGENT, actions: ADA.actions },
					{ credential: 'oauth', id: 'p-bob', actions: ADA.actions },
					{ credential: 'key', id: 'svc', actions: ADA.actions },
					{ ...BOB, scoped: true },
				] as const
			) {
				expect((await status(w.decide(id, who))).status).toBe(403)
			}
			const approver = { ...BOB, actions: [CONTROL_ACTIONS.ACCESS_APPROVE, CONTROL_ACTIONS.APP_MANAGE] }
			expect(await status(w.decide(id, approver))).toMatchObject({ status: 403, message: expect.stringContaining(CONTROL_ACTIONS.NAMESPACE_MANAGE) })
			expect((await w.read(id)).state).toBe('pending')
		}
		expect((await status(w.ask('namespaces.create', CREATE, { ...AGENT, actions: [] }))).status).toBe(404)
		expect((await status(w.ask('namespaces.create', { ...CREATE, appId: 'billing' }))).status).toBe(404)
	})

	test('a taken id is refused without telling an agent what stands under it', async () => {
		const w = await world()
		const asked = await status(w.ask('namespaces.create', { ...CREATE, namespaceId: 'apps-prod' }))
		expect([asked.status, asked.message.includes('exists')]).toEqual([409, false])
		const { id } = await w.ask('namespaces.create', CREATE)
		const second = await w.ask('namespaces.create', CREATE)
		expect((await w.decide(id)).state).toBe('executed')
		expect((await w.decide(second.id)).state).toBe('stale')
	})

	test('it comes before the application and its environment, and the starting protection judges it', async () => {
		const w = await world()
		const everywhere: Who = { credential: 'oauth', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_REQUEST] }
		for (const env of ['prod', 'stage']) {
			const { id } = await w.ask('namespaces.create', { ...CREATE, appId: 'fresh', env, namespaceId: `fresh-${env}` }, everywhere)
			expect((await w.decide(id)).state).toBe('executed')
		}
		const stage = await w.ask('namespaces.create', { ...CREATE, env: 'stage', namespaceId: 'notes-stage' })
		expect((await w.decide(stage.id)).state).toBe('executed')
		await w.protect('notes', { ...STRICT_POLICY, registry: 'refuse' })
		expect((await status(w.ask('namespaces.create', CREATE))).status).toBe(403)
		// What a deleted environment was protected by is what it starts with again.
		expect(await w.db.registry.deleteAppEnv('notes', 'prod')).toBe(true)
		expect((await status(w.ask('namespaces.create', CREATE))).status).toBe(403)
	})

	test('a plan that changed after it was shown closes the request', async () => {
		const w = await world()
		const { id } = await w.ask('namespaces.create', CREATE)
		w.state.pin = 'pin-newer'
		expect((await w.decide(id)).state).toBe('stale')
		expect(await w.payload('notes-prod')).toBeNull()
	})

	test('a creation whose end was not seen is settled by whether the namespace is there', async () => {
		const cases = [true, false].flatMap((created) =>
			[[created, 'namespaces.create', CREATE], [created, 'namespaces.adopt', { ...CREATE, resource: 'project-7' }]] as const
		)
		for (const [created, kind, input] of cases) {
			const w = await world()
			const { id } = await w.ask(kind, input)
			const { registry } = w.db
			const write = registry.createDeploymentNamespaceWithResourceClaims.bind(registry)
			registry.createDeploymentNamespaceWithResourceClaims = async (...of) => {
				if (created) await write(...of)
				throw new Error('the connection dropped')
			}
			expect((await w.decide(id)).state).toBe('unknown')
			await w.sweep()
			const ended = await w.read(id)
			expect([ended.state, JSON.stringify(ended.result ?? null).includes('did not see the end')]).toEqual(
				created ? ['executed', true] : ['failed', false],
			)
		}
	})
})

describe('a creation that lost its id to another', () => {
	test("another's namespace that took the id at the same moment is not reported as this one", async () => {
		const w = await world()
		const { id } = await w.ask('namespaces.create', CREATE)
		const { registry } = w.db
		const write = registry.createDeploymentNamespaceWithResourceClaims.bind(registry)
		const second = await w.ask('namespaces.create', { ...CREATE, namespaceId: 'notes-two' })
		const target = JSON.stringify({ provider: TEST_PROVIDER_ID, version: 1, payload: { proxySource: 'pin-other' } })
		const third = await w.ask('namespaces.create', { ...CREATE, namespaceId: 'notes-three', options: { name: 'notes (blue)' } })
		// The same plan over a project of another name, which somebody took over.
		const adopted = JSON.stringify({
			provider: TEST_PROVIDER_ID,
			version: 1,
			payload: { proxySource: w.state.pin, name: 'notes (green)', projectId: 'project-99' },
		})
		// Its project is named `notes` and has the id the asked name ends with.
		const fourth = await w.ask('namespaces.create', { ...CREATE, namespaceId: 'notes-four', options: { name: 'notes (project-99)' } })
		const collides = JSON.stringify({
			provider: TEST_PROVIDER_ID,
			version: 1,
			payload: { proxySource: w.state.pin, name: 'notes', projectId: 'project-99' },
		})
		const rivals = [
			[fourth.id, { providerTargetJson: collides }],
			[id, { env: 'stage', exclusiveAppId: 'billing' }],
			[second.id, { providerTargetJson: target }],
			[third.id, { providerTargetJson: adopted }],
		] as const
		for (const [request, rival] of rivals) {
			registry.createDeploymentNamespaceWithResourceClaims = async (input, claims) => {
				await write({ ...input, ...rival }, claims)
				throw new Error('the connection dropped')
			}
			expect((await w.decide(request)).state).toBe('unknown')
			await w.sweep()
			expect(await w.read(request)).toMatchObject({ state: 'failed' })
		}
	})
})

describe('a change of a deployment namespace as an approval request', () => {
	test('a member asks, the page names every application it reaches, and only the approved change is made', async () => {
		const w = await world()
		const { id } = await w.ask('namespaces.update', UPDATE)
		const page = await w.page(id)
		for (const said of ['billing, notes', 'proxySource: from pin-old to pin-new']) expect(page).toContain(said)
		const seen = JSON.stringify(await w.read(id, AGENT))
		for (const hidden of ['billing', 'pin-old']) expect(seen).not.toContain(hidden)
		expect((await w.decide(id)).state).toBe('executed')
		expect(await w.payload('apps-prod')).toEqual({ proxySource: 'pin-new', projectId: 'project-1' })
		expect((await status(w.ask('namespaces.update', UPDATE))).status).toBe(409)
	})

	test('an application outside the namespace gets the answer of an absent one', async () => {
		const w = await world()
		await w.namespace('others', { proxySource: 'pin-old' })
		const other = await status(w.ask('namespaces.update', { ...UPDATE, namespaceId: 'others' }))
		const absent = await status(w.ask('namespaces.update', { ...UPDATE, namespaceId: 'nothing' }))
		expect([other.status, other.message.replace('others', '')]).toEqual([404, absent.message.replace('nothing', '')])
	})

	test('another application in it that refuses registry changes refuses this one, unnamed', async () => {
		const w = await world()
		const { id } = await w.ask('namespaces.update', UPDATE)
		await w.protect('billing', { ...STRICT_POLICY, registry: 'refuse' })
		const refused = await status(w.ask('namespaces.update', UPDATE))
		expect([refused.status, refused.message.includes('billing')]).toEqual([403, false])
		expect((await w.decide(id)).state).toBe('stale')
		expect(await w.payload('apps-prod')).toMatchObject({ proxySource: 'pin-old' })
	})

	test('the strictest of their settings decides: two people, and a passkey', async () => {
		const w = await world()
		await w.protect('billing', STRICT_POLICY, { ...STRICT_SETTINGS, approvers: { ...STRICT_SETTINGS.approvers, registry: 2 } })
		const { id } = await w.ask('namespaces.update', UPDATE)
		expect((await w.decide(id, BOB)).state).toBe('pending')
		expect(await w.payload('apps-prod')).toMatchObject({ proxySource: 'pin-old' })
		expect((await w.decide(id, { ...ADA, id: 'p-eva' })).state).toBe('executed')

		const keyed = await world()
		await keyed.protect('billing', STRICT_POLICY, { ...STRICT_SETTINGS, stepUp: { ...STRICT_SETTINGS.stepUp, registry: 'webauthn' } })
		const asked = await keyed.ask('namespaces.update', UPDATE)
		expect((await status(keyed.decide(asked.id, BOB))).message).toContain('passkey')
	})

	test('another member, source or namespace than the page showed closes the request', async () => {
		const changes: readonly ((w: Awaited<ReturnType<typeof world>>) => Promise<unknown>)[] = [
			(w) => w.place('crm'),
			(w) => w.d1.prepare(`UPDATE app_envs SET namespace_id = NULL WHERE app_id = 'notes'`).run(),
			(w) => w.d1.prepare('UPDATE deployment_namespaces SET created_at = created_at + 60').run(),
			async (w) => {
				w.state.pin = 'pin-newer'
			},
		]
		for (const change of changes) {
			const w = await world()
			const { id } = await w.ask('namespaces.update', UPDATE)
			await change(w)
			expect((await w.decide(id)).state).toBe('stale')
			expect(await w.payload('apps-prod')).toMatchObject({ proxySource: 'pin-old' })
		}
	})

	test('an application or an unconfirmed update that came between the last check and the lease stops it', async () => {
		const changes: readonly ((w: Awaited<ReturnType<typeof world>>) => Promise<unknown>)[] = [
			(w) => w.place('crm'),
			(w) => w.d1.prepare(`UPDATE deployment_namespaces SET state = 'failed', update_target_json = provider_target_json`).run(),
		]
		for (const change of changes) {
			const w = await world()
			const { id } = await w.ask('namespaces.update', UPDATE)
			const { registry } = w.db
			const locks = registry.namespaceLocks.bind(registry)
			registry.namespaceLocks = () => {
				const held = locks()
				const acquire = held.acquire.bind(held)
				held.acquire = async (...of) => {
					await change(w)
					return acquire(...of)
				}
				return held
			}
			await w.decide(id)
			expect((await w.read(id)).state).not.toBe('executed')
			expect(await w.payload('apps-prod')).toMatchObject({ proxySource: 'pin-old' })
		}
	})

	test('a stored proxy source whose rebuild was never queued is told apart from a finished one', async () => {
		const w = await world()
		const { id } = await w.ask('namespaces.update', UPDATE)
		w.failQueue()
		expect((await w.decide(id)).state).toBe('unknown')
		await w.sweep()
		const ended = await w.read(id)
		expect([ended.state, JSON.stringify(ended.result).includes('not ready yet')]).toEqual(['executed', true])
	})

	test('a refused change is not taken for made when the installation returns to the earlier source', async () => {
		const w = await world()
		const { id } = await w.ask('namespaces.update', UPDATE)
		w.state.fault = 'refused'
		expect((await w.decide(id)).state).toBe('unknown')
		w.state.pin = 'pin-old'
		await w.sweep()
		expect((await w.read(id)).state).toBe('failed')
	})

	test('a provider that refused it leaves things as they were; one not heard from is settled once a person finishes it', async () => {
		const w = await world()
		const lost = await w.ask('namespaces.update', UPDATE)
		const later = await w.ask('namespaces.update', UPDATE)
		w.state.fault = 'lost'
		expect((await w.decide(lost.id)).state).toBe('unknown')
		await w.sweep()
		expect((await w.read(lost.id)).state).toBe('unknown')
		expect((await status(w.ask('namespaces.update', UPDATE))).status).toBe(409)
		expect((await w.decide(later.id)).state).toBe('stale')
		await w.d1.prepare(`UPDATE deployment_namespaces SET state = 'ready', last_error = NULL, update_target_json = NULL,
			provider_target_json = replace(provider_target_json, 'pin-old', 'pin-new')`).run()
		await w.sweep()
		expect((await w.read(lost.id)).state).toBe('executed')

		const refused = await world()
		const { id } = await refused.ask('namespaces.update', UPDATE)
		refused.state.fault = 'refused'
		await refused.decide(id)
		await refused.sweep()
		expect([(await refused.read(id)).state, await refused.payload('apps-prod')]).toMatchObject(['failed', { proxySource: 'pin-old' }])
	})
})
