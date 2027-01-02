// Who an environment serves its MCP tools to, asked for as a request (ADR-0109 §1, ADR-0083 §8): who may approve it, what
// the page says an agent gains, that nothing but the setting the person saw is set, and how an interrupted one is settled.

import type { AuthContext } from '@fabrika/auth'
import { type DomainEvent, permits } from '@fabrika/auth-core'
import { readContractSource } from '@fabrika/check/contract'
import { CONTROL_ACTIONS, type EnvironmentMcpMode, STRICT_POLICY } from '@fabrika/control-contract'
import { SqlDeployLocks } from '@fabrika/platform'
import { type ControlProvider, ProviderNamespaceError } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { ControlApiError } from '../api/domain'
import { storedPolicy } from '../approval/categories'
import {
	type ApprovalRequestContext,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { serializeSnapshot } from '../approval/snapshot'
import { appScope } from '../iam'
import { createHarness, harnessDatabase } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { consoleTokenHeaders } from './helpers/passkeys'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'

const ORIGIN = 'https://console.example.test'
const KIND = 'apps.environments.setMcp'
const TARGET = { appId: 'notes', env: 'prod' }
const FIXTURE = new URL('../../../app/src/__tests__/fixtures/agent-tools/', import.meta.url)

async function toolsSnapshot(): Promise<string> {
	const files = new Map<string, string>()
	for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(FIXTURE))) files.set(path, await Bun.file(new URL(path, FIXTURE)).text())
	return serializeSnapshot({ version: 1, contract: readContractSource(files), migrations: [], checker: '0.0.0', framework: '0.9.0' })
}
const SNAPSHOT = await toolsSnapshot()

interface Who {
	readonly credential: 'console' | 'oauth' | 'key'
	readonly id: string
	readonly actions: readonly string[]
	/** Holds its actions at `notes` alone. */
	readonly scoped?: true
}
const ADA: Who = { credential: 'console', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_APPROVE] }
const AGENT: Who = { credential: 'oauth', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_REQUEST], scoped: true }

async function world(options: { readonly namespace?: boolean; readonly serves?: boolean } = {}) {
	const { namespace = true, serves = true } = options
	const { repositories: db } = createHarness()
	const d1 = harnessDatabase(db)
	const audits: DomainEvent[] = []
	const state = { republished: 0, failRepublish: false }
	const provider: ControlProvider = !namespace ? fakeControlProvider : {
		...fakeControlProvider,
		namespaces: {
			normalize: (row) => row,
			namespaceResourceClaims: (row) => [`service:proxy:${row.id}`],
			registrationResourceClaims: () => [],
			provision: (input) => Promise.resolve(input.namespace),
			reconcile: (input) => Promise.resolve(input.namespace),
			republish: (input) => Promise.resolve({ namespace: input.namespace, settled: true }),
			assertServesTools: (row) => {
				if (!serves) throw new ProviderNamespaceError(`the proxy of \`${row.id}\` serves no MCP tools; re-pin it`, 'proxyToolsUnsupported', false)
			},
		},
	}
	const locks = new SqlDeployLocks(d1)
	await db.registry.createApp({ id: TARGET.appId, repoUrl: 'github.com/acme/notes' })
	if (namespace) {
		await db.registry.createDeploymentNamespaceWithResourceClaims({
			id: 'apps-prod',
			env: TARGET.env,
			provider: TEST_PROVIDER_ID,
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify({ provider: TEST_PROVIDER_ID, version: 1, payload: {} }),
			state: 'ready',
		}, ['service:proxy:apps-prod'])
	}
	await db.registry.upsertAppEnv({
		...providerEnvironment(TARGET.appId, TARGET.env, { domain: 'notes.example.com' }),
		...(namespace ? { namespaceId: 'apps-prod' } : {}),
	})
	await db.runs.createRun({ id: 'run-1', ...TARGET, ref: 'main', trigger: 'manual', actor: 'user:test' })
	await d1.prepare(`UPDATE runs SET status = 'succeeded'`).run()
	await d1.prepare('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ?').bind('run-1', SNAPSHOT).run()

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
			namespaceProxyChanged: () => {
				state.republished += 1
				return state.failRepublish ? Promise.reject(new Error('the proxy build did not start')) : Promise.resolve()
			},
			consoleOrigin: ORIGIN,
		}
	}
	const ask = (mcp: string, who: Who = AGENT) => createApprovalRequestUseCase(context(who), { kind: KIND, input: { ...TARGET, mcp } })
	const read = (id: string, who: Who = ADA) => getApprovalRequestUseCase(context(who), id)
	return {
		db,
		d1,
		locks,
		audits,
		state,
		ask,
		read,
		page: async (id: string, who: Who = ADA) => JSON.stringify((await read(id, who)).description),
		decide: async (id: string, who: Who = ADA) => {
			const { inputDigest } = await getApprovalRequestUseCase(context(ADA), id)
			return decideApprovalRequestUseCase(context(who), { id, decision: 'approve', inputDigest })
		},
		sweep: () => sweepApprovalRequests({ repositories: db, lock: locks, provider }),
		mode: async () => (await db.registry.getAppEnv(TARGET.appId, TARGET.env))?.mcp,
		store: async (mcp: EnvironmentMcpMode) => {
			const row = await db.registry.getAppEnv(TARGET.appId, TARGET.env)
			if (row === null || await db.registry.setAppEnvMcp(row, mcp) === null) throw new Error('the setting was not stored')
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

describe('serving tools as an approval request', () => {
	test('an agent asks, a person who may set it approves, and the proxy takes it over', async () => {
		const w = await world()
		const { id } = await w.ask('cli')
		expect(await w.mode()).toBe('off')
		expect(await w.decide(id)).toMatchObject({ state: 'executed', result: { ...TARGET, mcp: 'cli' } })
		expect([await w.mode(), w.state.republished]).toEqual(['cli', 1])
		expect(w.audits.find(({ action }) => action === 'app.env.mcp')?.metadata).toEqual({ mcp: 'cli', previous: 'off' })
		const off = await w.ask('off')
		expect((await w.decide(off.id)).state).toBe('executed')
		expect(await w.mode()).toBe('off')
	})

	test('no agent, key or approver of the one application approves it, and the page tells that approver why', async () => {
		const w = await world()
		const { id } = await w.ask('cli')
		for (
			const who of [
				{ ...AGENT, actions: ADA.actions },
				{ credential: 'oauth', id: 'p-bob', actions: ADA.actions },
				{ credential: 'key', id: 'svc', actions: ADA.actions },
				{ ...ADA, id: 'p-eva', scoped: true },
			] as const
		) {
			expect((await status(w.decide(id, who))).status).toBe(403)
		}
		expect((await status(w.decide(id, { ...ADA, scoped: true }))).message).toContain(CONTROL_ACTIONS.ACCESS_APPROVE)
		expect(await w.mode()).toBe('off')
		expect((await status(w.ask('cli', { ...AGENT, actions: [] }))).status).toBe(404)
	})

	test('the page names each tool, who calls it, where its answers go and when it starts', async () => {
		const w = await world()
		const on = await w.page((await w.ask('cli')).id)
		for (
			const said of [
				'get_task',
				'set_task_state',
				'as that person',
				'which this installation does not run',
				'prod is protected',
				'a rollback brings an earlier version back',
				'apps-prod',
			]
		) {
			expect(on).toContain(said)
		}
		const seen = await w.page((await w.ask('cli')).id, AGENT)
		for (const hidden of ['get_task', 'apps-prod']) expect(seen).not.toContain(hidden)
		const off = await w.page((await w.ask('off')).id)
		expect(off).toContain('Stop serving')
		expect(off).toContain('get_task')
		expect(off).toContain('Control tries to publish the proxy again')
		expect(off).toContain('that ends once this takes effect')
	})

	test('where a deploy carries the setting, the page tells it from what is served now', async () => {
		const w = await world({ namespace: false })
		for (const mcp of ['cli', 'off']) {
			const page = await w.page((await w.ask(mcp)).id)
			expect(page).toContain('Until then the proxy serves what the last deploy published')
			expect(page).toContain('an earlier one may still run and serve its own')
			expect(page).not.toContain('publish the proxy again')
			expect(page.includes('only a deploy of prod brings what is served in line')).toBe(mcp === 'off')
		}
	})

	test('of a dev environment the page names the tools of each workspace, and another one closes the request', async () => {
		const w = await world()
		await w.d1.prepare(`UPDATE app_envs SET kind = 'dev', published_run_id = NULL, published_snapshot_json = NULL`).run()
		const workspace = async (id: string) => {
			await w.db.workspaces.createWorkspace({ id, ...TARGET, ownerId: 'p-ada', branch: `fabrika/${id}`, baseSha: 'a'.repeat(40), title: 't' })
			await w.db.devSandboxes.insertCreating({ workspaceId: id, ...TARGET, now: 1, attempt: 'bind' })
			await w.db.runs.createRun({ id: `run-${id}`, ...TARGET, ref: 'main', trigger: 'manual', actor: 'user:test', lane: id })
			await w.d1.prepare(`UPDATE runs SET status = 'succeeded', snapshot_json = ? WHERE id = ?`).bind(SNAPSHOT, `run-${id}`).run()
			await w.d1.prepare('UPDATE dev_sandboxes SET published_run_id = ? WHERE workspace_id = ?').bind(`run-${id}`, id).run()
		}
		expect(await w.page((await w.ask('cli')).id)).toContain('no workspace of it declared one when this was asked')
		await workspace('ws-one')
		const { id } = await w.ask('cli')
		const page = await w.page(id)
		for (const said of ['workspace ws-one', 'get_task', 'one made later']) expect(page).toContain(said)
		expect(page).toContain('waits for no approval')
		await workspace('ws-two')
		expect((await w.decide(id)).state).toBe('stale')
		expect(await w.mode()).toBe('off')
		// One whose snapshot cannot be read could serve what no page named, so only stopping is asked for.
		await w.d1.prepare(`UPDATE runs SET snapshot_json = '{}' WHERE id = 'run-ws-two'`).run()
		const refused = await status(w.ask('cli'))
		expect([refused.status, refused.message.includes('ws-two')]).toEqual([409, false])
		expect((await status(w.ask('cli', { ...AGENT, actions: [...AGENT.actions, CONTROL_ACTIONS.DEPLOY_READ] }))).message).toContain('ws-two')
		const off = await w.ask('off')
		expect(await w.page(off.id)).toContain('not known: what workspace ws-two declares cannot be read')
		expect((await w.decide(off.id)).state).toBe('executed')
	})

	test('a setting changed between the check and the write is not written over', async () => {
		const w = await world()
		await w.store('cli')
		const { id } = await w.ask('cli')
		const requests = w.db.approvalRequests
		const start = requests.startExecution.bind(requests)
		requests.startExecution = async (...of) => {
			await w.store('off')
			return start(...of)
		}
		expect((await w.decide(id)).state).toBe('failed')
		expect([await w.mode(), w.state.republished]).toEqual(['off', 0])
	})

	test('the published version of an ordinary environment cannot be read: only stopping is asked for', async () => {
		for (const namespace of [false, true]) {
			const w = await world({ namespace })
			await w.store('cli')
			await w.d1.prepare(`UPDATE app_envs SET published_snapshot_json = '{}'`).run()
			expect((await status(w.ask('cli'))).status).toBe(409)
			const { id } = await w.ask('off')
			// A deploy and the namespace's proxy read the same snapshot first, so neither can carry the setting yet.
			const page = await w.page(id)
			for (const said of ['the tools may go on being served', 'not before Control can read again']) expect(page).toContain(said)
			for (const untrue of ['in minutes', 'a deploy of prod publishes the setting']) expect(page).not.toContain(untrue)
			w.state.failRepublish = namespace
			expect((await w.decide(id)).state).toBe(namespace ? 'unknown' : 'executed')
			await w.sweep()
			const ended = await w.read(id)
			expect([ended.state, await w.mode()]).toEqual(['executed', 'off'])
			const again = await w.page((await w.ask('off')).id)
			expect(again).toContain('the tools may go on being served')
			for (const untrue of ['publish the proxy again', 'only a deploy of prod brings']) expect(again).not.toContain(untrue)
			expect(JSON.stringify(ended.result).includes('did not see the proxy take it over')).toBe(namespace)
		}
	})

	test('the page claims neither an approval of a tool nor a suspension in force, which it cannot know', async () => {
		const w = await world()
		await fixtureProtect(w.db.registry, w.locks, TARGET, true, Date.now, storedPolicy(STRICT_POLICY))
		await w.d1.prepare('UPDATE app_envs SET suspended_at = 1').run()
		const page = await w.page((await w.ask('cli')).id)
		for (const said of ['maybe nobody', 'Do not count on it']) expect(page).toContain(said)
	})

	test('an execution that lost its lease writes nothing, since the sweep may have settled it', async () => {
		const w = await world()
		const { id } = await w.ask('cli')
		const { registry } = w.db
		const write = registry.setAppEnvMcp.bind(registry)
		registry.setAppEnvMcp = async (...of) => {
			await w.d1.prepare('UPDATE deploy_locks SET expires_at = 0').run()
			return write(...of)
		}
		await w.decide(id)
		await w.sweep()
		expect([(await w.read(id)).state, await w.mode(), w.state.republished]).toEqual(['failed', 'off', 0])
	})

	test('who may set it may ask for it, and the page of an ended request says what was set when it was asked', async () => {
		const w = await world()
		const { id } = await w.ask('cli', { ...ADA, credential: 'oauth' })
		await w.decide(id)
		expect(await w.page(id)).toContain('Set when asked')
	})

	test('an environment that refuses registry changes to agents refuses the request', async () => {
		const w = await world()
		await fixtureProtect(w.db.registry, w.locks, TARGET, true, Date.now, storedPolicy({ ...STRICT_POLICY, registry: 'refuse' }))
		expect((await status(w.ask('cli'))).status).toBe(403)
	})

	test('a setting, a tool or an environment that changed meanwhile closes the request', async () => {
		const changes: readonly ((w: Awaited<ReturnType<typeof world>>) => Promise<unknown>)[] = [
			(w) => w.store('cli'),
			(w) => w.d1.prepare('UPDATE app_envs SET published_run_id = NULL, published_snapshot_json = NULL').run(),
			(w) => w.d1.prepare('UPDATE app_envs SET created_at = created_at + 60').run(),
		]
		for (const change of changes) {
			const w = await world()
			const { id } = await w.ask('cli')
			await change(w)
			expect((await w.decide(id)).state).toBe('stale')
			expect(w.state.republished).toBe(0)
		}
	})

	test('a proxy that serves no tools refuses the request, and tells its namespace only to who may read it', async () => {
		const w = await world({ serves: false })
		const asked = await status(w.ask('cli'))
		expect([asked.status, asked.message.includes('apps-prod')]).toEqual([409, false])
		const operator = await status(w.ask('cli', { ...AGENT, actions: [CONTROL_ACTIONS.ACCESS_REQUEST, CONTROL_ACTIONS.DEPLOY_READ] }))
		expect([operator.status, operator.message.includes('apps-prod')]).toEqual([409, true])
		expect((await status(w.ask('off'))).status).toBe(200)
		expect((await status(w.ask('connectors'))).status).toBe(400)
	})

	test('one whose proxy did not take it over is settled by what is stored, and says what to do', async () => {
		const w = await world()
		const { id } = await w.ask('cli')
		w.state.failRepublish = true
		expect((await w.decide(id)).state).toBe('unknown')
		await w.sweep()
		const settled = await w.read(id)
		expect([
			settled.state,
			JSON.stringify(settled.result).includes(
				'The page of the deployment namespace apps-prod offers what it needs: an unconfirmed update is finished first',
			),
		]).toEqual(['executed', true])
		expect((await w.read(id, AGENT)).result).toBeUndefined()

		const later = await w.ask('off')
		expect((await w.decide(later.id)).state).toBe('unknown')
		await w.store('cli')
		await w.sweep()
		expect((await w.read(later.id)).state).toBe('failed')
	})
})
