// Alerts, webhooks and health checks by request (ADR-0083 §8), against Operations' own service in process: who may ask
// and approve, what the page says, and that a change lands only over what was shown, or is settled by what it left.

import type { AuthContext, IamRpc } from '@fabrika/auth'
import { buildAccessClaims, type DomainEvent, type PermissionEntry, permits, PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { type HttpService, SqlDeployLocks } from '@fabrika/platform'
import { EmptyQueue, MemoryBlobs } from '@fabrika/platform/testing'
import type { JsonValue } from '@fabrika/provider-contract'
import { describe, expect, spyOn, test } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { createHarness as createOperationsHarness } from '../../../operations/src/__tests__/helpers/sqlite'
import { createOperationsIam } from '../../../operations/src/auth'
import { SqliteHealthRepository } from '../../../operations/src/health-repository'
import { createOperationsFetchHandler } from '../../../operations/src/http'
import { ControlApiError } from '../api/domain'
import {
	type ApprovalRequestContext,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import { operationsApprover, operationsReader } from '../approval/requests/operations'
import { appScope } from '../iam'
import { createHarness, harnessDatabase } from './helpers/harness'
import { fakeControlProvider, providerEnvironment } from './helpers/provider'
import { createTestVault } from './helpers/vault'

const ORIGIN = 'https://console.example.test'
const ISSUER = 'https://iam.example.test'
const SYNC_KEY = 'k'.repeat(32)
const NOTES = { appId: 'notes', env: 'prod' }
const TARGET = 'https://hooks.example.com/services/secret-token?key=second-token'
const FINGERPRINT = new Bun.CryptoHasher('sha256').update(TARGET).digest('hex').slice(0, 8)

const { publicKey, privateKey } = await generateKeyPair('ES256')
const jwk = await exportJWK(publicKey)

interface Who {
	readonly credential: 'console' | 'oauth'
	readonly id: string
	readonly actions: readonly string[]
}
const ADA: Who = { credential: 'console', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_APPROVE, 'operations.manage'] }
const AGENT: Who = { credential: 'oauth', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_REQUEST] }

const grantsOf = (who: Who): PermissionEntry[] => who.actions.map((action) => ({ action, scope: appScope('notes'), source: 'grant' }))

/** The console token the proxy injects for a person, which Control and Operations both verify. */
function consoleToken(who: Who): Promise<string> {
	const now = Math.floor(Date.now() / 1000)
	const claims = buildAccessClaims({
		iss: ISSUER,
		app: 'vozka',
		subject: who.id,
		type: 'user',
		label: who.id,
		permissions: grantsOf(who),
		issuedAt: now,
		expiresAt: now + 300,
	})
	return new SignJWT({ ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'test' }).sign(privateKey)
}

/** How Operations answers: as it is, as a release before requests, not at all, or with the answer to a change lost. */
type Answers = 'now' | 'older' | 'undated' | 'changes-older' | 'down' | 'dropped' | 'lost'

async function world() {
	const { repositories: db } = createHarness()
	const d1 = harnessDatabase(db)
	const locks = new SqlDeployLocks(d1)
	const vault = await createTestVault()
	const operations = createOperationsHarness()
	const health = new SqliteHealthRepository(operations.db)
	const audits: DomainEvent[] = []
	const operationsAudits: string[] = []
	const calls: Pick<Request, 'url' | 'headers' | 'redirect'>[] = []
	let answers: Answers = 'now'

	for (const appId of ['notes', 'billing']) {
		await db.registry.createApp({ id: appId, repoUrl: `github.com/acme/${appId}` })
		await db.registry.upsertAppEnv(providerEnvironment(appId, 'prod', { domain: `${appId}.example.com` }))
		await operations.repositories.sources.upsert({
			id: `source-${appId}`,
			appId,
			environment: 'prod',
			displayName: appId,
			enabled: true,
			publicOrigin: `https://${appId}.example.com`,
		})
	}

	const iamRpc: IamRpc = {
		mintToken: () => Promise.resolve({ ok: false, reason: 'invalid_session' }),
		mintFromKey: () => Promise.resolve({ ok: false, reason: 'invalid_key' }),
		issueKey: () => Promise.resolve({ ok: false, reason: 'not_allowed' }),
		inspectDeviceAuthorization: () => Promise.resolve({ ok: false, reason: 'not_allowed' }),
		approveDeviceAuthorization: () => Promise.resolve({ ok: false, reason: 'not_allowed' }),
		denyDeviceAuthorization: () => Promise.resolve({ ok: false, reason: 'not_allowed' }),
		listOwnDeviceAuthorizations: () => Promise.resolve({ ok: false, reason: 'not_allowed' }),
		getJwks: () => Promise.resolve({ keys: [{ kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y, kid: 'test', alg: 'ES256', use: 'sig' }] }),
		listPrincipals: () => Promise.resolve({ ok: true, principals: [] }),
		audit: (event) => {
			operationsAudits.push(JSON.stringify(event))
			return Promise.resolve()
		},
		revokeKey: () => Promise.resolve({ ok: false, reason: 'not_found' }),
	}
	const handler = createOperationsFetchHandler({
		repositories: operations.repositories,
		health,
		publicHost: 'errors.example.test',
		syncKey: SYNC_KEY,
		ingestQueue: new EmptyQueue(),
		payloads: new MemoryBlobs(),
		iam: createOperationsIam({ IAM: iamRpc, FABRIKA_IAM_ISSUER: ISSUER }),
	})
	const service: HttpService = {
		fetch: async (request) => {
			calls.push(request)
			const change = new URL(request.url).pathname === '/api/rpc'
			if (answers === 'down' || (change && answers === 'dropped')) throw new Error('connection refused')
			if (answers === 'older' || (change && answers === 'changes-older')) {
				const type = change ? 'method_not_found' : 'not_found'
				return Response.json({ error: { type, message: 'Not found' } }, { status: 404 })
			}
			const response = await handler(request)
			if (answers === 'undated') return new Response((await response.text()).replaceAll('"createdAt"', '"created"'), response)
			if (change && answers === 'lost') throw new Error('the connection dropped')
			return response
		},
	}

	async function context(who: Who): Promise<ApprovalRequestContext> {
		const request = new Request(`${ORIGIN}/api/rpc`, {
			method: 'POST',
			headers: {
				'Sec-Fetch-Site': 'same-origin',
				[PROXY_TOKEN_HEADER]: await consoleToken(who),
				...(who.credential === 'console' ? {} : { Authorization: 'Bearer px_test' }),
			},
		})
		const auth: AuthContext = {
			ok: true,
			principal: { id: who.id, type: 'user', label: who.id },
			...(who.credential === 'oauth'
				? { oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['request'], grantId: 'grant-1', tokenId: 't' } }
				: {}),
			can: (action, scope) => permits(grantsOf(who), action, scope),
			scopedTo: () => null,
			audit: (event) => {
				audits.push(event)
				return Promise.resolve()
			},
		}
		const reader = operationsReader(service, SYNC_KEY)
		const approver = operationsApprover(service, request)
		return {
			repositories: db,
			reservedHosts: [],
			provider: fakeControlProvider,
			auth,
			admission: { request },
			lock: locks,
			vault: () => Promise.resolve(vault),
			consoleOrigin: ORIGIN,
			...(reader === null ? {} : { operations: reader }),
			...(approver === null ? {} : { operationsApprover: approver }),
		}
	}
	const ask = async (kind: string, input: JsonValue, who: Who = AGENT) => createApprovalRequestUseCase(await context(who), { kind, input })
	const read = async (id: string, who: Who = ADA) => getApprovalRequestUseCase(await context(who), id)
	const decide = async (id: string, who: Who = ADA) => {
		const { inputDigest } = await read(id)
		return decideApprovalRequestUseCase(await context(who), { id, decision: 'approve', inputDigest })
	}
	return {
		db,
		d1,
		alerts: operations.repositories.alerts,
		sources: operations.repositories.sources,
		health,
		audits,
		operationsAudits,
		calls,
		context,
		ask,
		read,
		decide,
		answer: (next: Answers) => {
			answers = next
		},
		page: async (id: string, who: Who = ADA) => JSON.stringify((await read(id, who)).description),
		/** Ask, approve and answer the state it ended in. */
		approve: async (kind: string, input: JsonValue) => {
			const { id } = await ask(kind, input)
			return { id, state: (await decide(id)).state }
		},
		sweep: () => {
			const reader = operationsReader(service, SYNC_KEY)
			return sweepApprovalRequests({
				repositories: db,
				lock: locks,
				provider: fakeControlProvider,
				vault: () => Promise.resolve(vault),
				...(reader === null ? {} : { operations: reader }),
			})
		},
		sealed: async () => (await vault.listSealed('platform', '', Number.MAX_SAFE_INTEGER)).length,
		channel: (id: string, over: { scope?: string; target?: string; enabled?: boolean } = {}) =>
			operations.repositories.alerts.upsertChannel({
				id,
				sourceId: 'source-notes',
				type: 'webhook',
				scope: 'new_issue',
				target: 'https://old.example.com/old-token',
				enabled: true,
				...over,
			}),
		check: (id: string, over: { path?: string; enabled?: boolean } = {}) =>
			health.upsertCheck({ id, sourceId: 'source-notes', path: '/health', enabled: true, intervalMs: 60_000, staleAfterMs: 180_000, ...over }),
		channels: () => operations.repositories.alerts.listChannels('source-notes'),
		checks: () => health.listChecks('source-notes'),
		rules: async () =>
			Object.fromEntries((await operations.repositories.alerts.listRules('source-notes')).map((rule) => [rule.type, rule.enabled === 1])),
		/** Run `meanwhile` once an approval has passed every check of Control and before the kind acts. */
		beforeExecution: (meanwhile: () => Promise<unknown>) => {
			const requests = db.approvalRequests
			const start = requests.startExecution.bind(requests)
			requests.startExecution = async (...of) => {
				requests.startExecution = start
				await meanwhile()
				return start(...of)
			}
		},
	}
}
type World = Awaited<ReturnType<typeof world>>

async function status(promise: Promise<unknown>): Promise<{ status: number; message: string }> {
	try {
		await promise
		return { status: 200, message: '' }
	} catch (error) {
		if (error instanceof ControlApiError) return { status: error.httpStatus, message: error.message }
		throw error
	}
}

/** One request of every kind, over settings that hold something for it to change, and whether it took effect. */
const EVERY: readonly {
	readonly kind: string
	readonly input: Readonly<Record<string, JsonValue>>
	prepare(w: World): Promise<unknown>
	/** The same setting changed to something else. */
	elsewhere(w: World): Promise<unknown>
	applied(w: World): Promise<boolean>
}[] = [
	{
		kind: 'operations.alerts.set',
		input: { alert: 'regression', enabled: true },
		prepare: (w) => w.alerts.setRule('source-notes', 'regression', false),
		elsewhere: (w) => w.alerts.setRule('source-notes', 'regression', true),
		applied: async (w) => (await w.rules())['regression'] === true,
	},
	{
		kind: 'operations.alerts.set',
		input: { alert: 'spike', enabled: true, threshold: 20 },
		prepare: (w) => w.alerts.setConfig('source-notes', { threshold: 5, enabled: false }),
		elsewhere: (w) => w.alerts.setConfig('source-notes', { threshold: 7, enabled: false }),
		applied: async (w) => (await w.alerts.getConfig('source-notes'))?.threshold === 20,
	},
	{
		kind: 'operations.channels.set',
		input: { channelId: 'c-1', target: TARGET, alert: 'spike' },
		prepare: (w) => w.channel('c-1'),
		elsewhere: (w) => w.channel('c-1', { target: 'https://other.example.com/' }),
		applied: async (w) => (await w.channels())[0]?.target === TARGET,
	},
	{
		kind: 'operations.channels.remove',
		input: { channelId: 'c-1' },
		prepare: (w) => w.channel('c-1'),
		elsewhere: (w) => w.channel('c-1', { enabled: false }),
		applied: async (w) => (await w.channels()).length === 0,
	},
	{
		kind: 'operations.healthChecks.set',
		input: { checkId: 'h-1', intervalSeconds: 300 },
		prepare: (w) => w.check('h-1'),
		elsewhere: (w) => w.check('h-1', { path: '/other' }),
		applied: async (w) => (await w.checks())[0]?.interval_ms === 300_000,
	},
	{
		kind: 'operations.healthChecks.remove',
		input: { checkId: 'h-1' },
		prepare: (w) => w.check('h-1'),
		elsewhere: (w) => w.check('h-1', { enabled: false }),
		applied: async (w) => (await w.checks()).length === 0,
	},
]

describe('a change of alerts or health checks as an approval request', () => {
	test('nothing changes before a person approves it, and then it does, as that person in Operations', async () => {
		for (const { kind, input, prepare, applied } of EVERY) {
			const w = await world()
			await prepare(w)
			const { id } = await w.ask(kind, { ...NOTES, ...input })
			expect([kind, await applied(w)]).toEqual([kind, false])
			expect(w.calls.every((call) => call.headers.get(PROXY_TOKEN_HEADER) === null && call.redirect === 'manual')).toBe(true)
			expect((await w.decide(id)).state).toBe('executed')
			expect([kind, await applied(w)]).toEqual([kind, true])
			const change = w.calls.find((call) => new URL(call.url).pathname === '/api/rpc')
			expect([change?.redirect, change?.headers.get('authorization')]).toEqual(['manual', null])
			expect(w.operationsAudits).toHaveLength(1)
			expect(w.operationsAudits[0]).toContain('p-ada')
			expect(w.audits.map((event) => event.action)).toContain(kind)
			expect(await w.ask(kind, { ...NOTES, ...input }).catch((error: unknown) => error)).toBeInstanceOf(ControlApiError)
		}
	})

	test('a new webhook and a new health check are added under an id the requester reads', async () => {
		const w = await world()
		await w.alerts.setRule('source-notes', 'new_issue', true)
		const channel = await w.ask('operations.channels.set', { ...NOTES, alert: 'new_issue', target: TARGET })
		await w.decide(channel.id)
		const check = await w.approve('operations.healthChecks.set', { ...NOTES, path: '/ready' })
		const ids = await Promise.all([channel.id, check.id].map(async (id) => (await w.read(id, AGENT)).result))
		expect(ids).toEqual([
			{ channelId: (await w.channels())[0]?.id, alert: 'new_issue' },
			{ checkId: (await w.checks())[0]?.id, path: '/ready' },
		])
		expect(await w.channels()).toMatchObject([{ scope: 'new_issue', target: TARGET, enabled: 1 }])
		expect(await w.checks()).toMatchObject([
			{
				path: '/ready',
				interval_ms: 60_000,
				timeout_ms: 5_000,
				expected_status: 200,
				failure_threshold: 3,
				recovery_threshold: 2,
				stale_after_ms: 180_000,
			},
		])
	})

	test('what a change leaves out stays as it is', async () => {
		const w = await world()
		await w.channel('c-1', { scope: 'regression', target: TARGET })
		await w.check('h-1', { path: '/deep' })
		await w.approve('operations.channels.set', { ...NOTES, channelId: 'c-1', enabled: false })
		await w.approve('operations.healthChecks.set', { ...NOTES, checkId: 'h-1', enabled: false })
		expect(await w.channels()).toMatchObject([{ scope: 'regression', target: TARGET, enabled: 0 }])
		expect(await w.checks()).toMatchObject([{ path: '/deep', enabled: 0, interval_ms: 60_000 }])
	})

	test('the requester reads back what it named, however the change ended, and no other setting', async () => {
		const asks: readonly [string, Readonly<Record<string, JsonValue>>][] = [
			['operations.alerts.set', { alert: 'spike', enabled: true }],
			['operations.channels.set', { channelId: 'c-1', enabled: false }],
			['operations.healthChecks.set', { checkId: 'h-1', timeoutSeconds: 7 }],
		]
		for (const answers of ['now', 'lost'] as const) {
			const w = await world()
			await w.alerts.setConfig('source-notes', { threshold: 42, enabled: false })
			await w.channel('c-1')
			await w.check('h-1')
			for (const [kind, input] of asks) {
				w.answer('now')
				const { id } = await w.ask(kind, { ...NOTES, ...input })
				w.answer(answers)
				await w.decide(id)
				w.answer('now')
				await w.sweep()
				const own = await w.read(id, AGENT)
				expect([kind, own.state, own.result]).toEqual([kind, 'executed', input])
			}
		}
	})

	test('an interrupted change of an environment Operations no longer knows ends failed, and its sealed address is deleted', async () => {
		const w = await world()
		const { id } = await w.ask('operations.channels.set', { ...NOTES, alert: 'new_issue', target: TARGET })
		w.answer('lost')
		await w.decide(id)
		await w.sources.upsert({ id: 'source-notes', appId: 'notes', environment: 'prod', displayName: 'notes', enabled: false })
		w.answer('down')
		await w.sweep()
		expect([(await w.read(id)).state, await w.sealed()]).toEqual(['unknown', 1])
		w.answer('now')
		await w.sweep()
		const ended = await w.read(id)
		expect([ended.state, await w.sealed()]).toEqual(['failed', 0])
		expect(ended.error).toContain('Operations no longer knows notes@prod, so whether the change was made cannot be read')
	})

	test('a health check created again under the same id is not removed or changed by an earlier approval', async () => {
		for (const [kind, input] of [['operations.healthChecks.remove', {}], ['operations.healthChecks.set', { path: '/ready' }]] as const) {
			const w = await world()
			await w.check('h-1')
			const again = async () => {
				await w.health.deleteCheck('source-notes', 'h-1')
				await Bun.sleep(2)
				await w.check('h-1')
			}
			const early = await w.ask(kind, { ...NOTES, checkId: 'h-1', ...input })
			await Bun.sleep(2)
			await again()
			expect([kind, (await w.decide(early.id)).state]).toEqual([kind, 'stale'])
			const late = await w.ask(kind, { ...NOTES, checkId: 'h-1', ...input })
			w.beforeExecution(again)
			expect([kind, (await w.decide(late.id)).state]).toEqual([kind, 'failed'])
			expect(await w.checks()).toMatchObject([{ path: '/health' }])
		}
	})

	test('an interrupted change of an address or an alert does not claim that waiting messages were dropped', async () => {
		for (const [input, made] of [[{ target: TARGET }, { target: TARGET }], [{ alert: 'regression' }, { scope: 'regression' }]] as const) {
			const w = await world()
			await w.channel('c-1')
			const { id } = await w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', ...input })
			w.answer('dropped')
			await w.decide(id)
			// Somebody makes the same change in the console.
			await w.channel('c-1', made)
			w.answer('now')
			await w.sweep()
			const ended = await w.read(id, AGENT)
			expect(ended.state).toBe('executed')
			expect(ended.result).toMatchObject({
				channelId: 'c-1',
				waitingMessages: 'whether what waited before the change was dropped could not be confirmed, so it may still be sent',
			})
		}
	})

	test('the address a webhook has already, in another spelling, is nothing to approve', async () => {
		const w = await world()
		await w.channel('c-1', { target: TARGET })
		for (const target of [`${TARGET}#`, TARGET.replace('https', 'HTTPS')]) {
			expect((await status(w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', target }))).status).toBe(409)
		}
	})

	test('asking takes the right to ask at the application, and approving takes operations.manage there', async () => {
		const w = await world()
		for (const { prepare } of EVERY) await prepare(w)
		for (const { kind, input } of EVERY) {
			expect((await status(w.ask(kind, { ...NOTES, ...input }, { ...AGENT, actions: ['operations.read'] }))).status).toBe(404)
			expect((await status(w.ask(kind, { appId: 'billing', env: 'prod', ...input }))).status).toBe(404)
			expect((await status(w.ask(kind, { ...NOTES, ...input }, ADA))).status).toBe(409)
			const { id } = await w.ask(kind, { ...NOTES, ...input })
			const approver: Who = { ...ADA, actions: [CONTROL_ACTIONS.ACCESS_APPROVE] }
			expect((await status(w.decide(id, approver))).status).toBe(403)
			expect(await w.page(id, approver)).not.toContain('old.example.com')
			expect((await status(w.decide(id, { ...ADA, actions: ['operations.manage'] }))).status).toBe(404)
		}
		expect(w.calls.filter((call) => new URL(call.url).pathname === '/api/rpc')).toEqual([])
	})

	test('an approver Operations does not accept changes nothing', async () => {
		const w = await world()
		await w.check('h-1')
		const { id } = await w.ask('operations.healthChecks.remove', { ...NOTES, checkId: 'h-1' })
		const { inputDigest } = await w.read(id)
		const c = await w.context(ADA)
		const weaker = await w.context({ ...ADA, actions: [CONTROL_ACTIONS.ACCESS_APPROVE] })
		const { operationsApprover: asWeaker } = weaker
		if (asWeaker === undefined) throw new Error('no console token')
		const ended = await decideApprovalRequestUseCase({ ...c, operationsApprover: asWeaker }, { id, decision: 'approve', inputDigest })
		expect([ended.state, ended.error]).toEqual([
			'failed',
			'Operations does not know this environment, or does not let you manage it, so nothing was done',
		])
		expect(await w.checks()).toHaveLength(1)
	})

	test('a setting changed since it was asked closes the request, and one changed at the last moment is not written over', async () => {
		for (const { kind, input, prepare, elsewhere, applied } of EVERY) {
			const w = await world()
			await prepare(w)
			const early = await w.ask(kind, { ...NOTES, ...input })
			await elsewhere(w)
			expect([kind, (await w.decide(early.id)).state]).toEqual([kind, 'stale'])

			await prepare(w)
			const late = await w.ask(kind, { ...NOTES, ...input })
			w.beforeExecution(() => elsewhere(w))
			const ended = await w.decide(late.id)
			expect([kind, ended.state]).toEqual([kind, 'failed'])
			expect(ended.error).toContain('the setting changed since the page was shown, so nothing was written')
			// The rule has two values only, so `elsewhere` is what was asked for.
			if (input['alert'] !== 'regression') expect([kind, await applied(w)]).toEqual([kind, false])
			expect(await w.sealed()).toBe(0)
		}
	})

	test('one whose end was not seen is settled by what Operations holds, and waits while it does not answer', async () => {
		for (const { kind, input, prepare, applied } of EVERY) {
			for (const answers of ['dropped', 'lost'] as const) {
				const w = await world()
				await prepare(w)
				const { id } = await w.ask(kind, { ...NOTES, ...input })
				w.answer(answers)
				expect([kind, (await w.decide(id)).state]).toEqual([kind, 'unknown'])
				w.answer('down')
				await w.sweep()
				expect((await w.read(id)).state).toBe('unknown')
				w.answer('now')
				await w.sweep()
				expect([kind, answers, (await w.read(id)).state, await applied(w)]).toEqual([
					kind,
					answers,
					answers === 'lost' ? 'executed' : 'failed',
					answers === 'lost',
				])
				expect(await w.sealed()).toBe(0)
			}
		}
	})

	test('an interrupted creation is found by its own id', async () => {
		const w = await world()
		// Another check that looks the same is not taken for it.
		await w.check('h-other', { path: '/ready' })
		for (const [answers, state] of [['dropped', 'failed'], ['lost', 'executed']] as const) {
			w.answer('now')
			const check = await w.ask('operations.healthChecks.set', { ...NOTES, path: '/ready' })
			const channel = await w.ask('operations.channels.set', { ...NOTES, alert: 'spike', target: TARGET })
			w.answer(answers)
			await w.decide(check.id)
			await w.decide(channel.id)
			w.answer('now')
			await w.sweep()
			expect([(await w.read(check.id)).state, (await w.read(channel.id)).state]).toEqual([state, state])
		}
		expect(await w.channels()).toHaveLength(1)
		expect(await w.checks()).toHaveLength(2)
	})

	test('an Operations that is older, silent or absent is a refusal, never a half change', async () => {
		const input = { ...NOTES, alert: 'spike', target: TARGET }
		const w = await world()
		w.answer('older')
		const older = await status(w.ask('operations.channels.set', input))
		expect([older.status, older.message]).toEqual([
			409,
			'the Operations service of this installation is older than this Control and takes no requests yet; upgrade the installation first',
		])
		await w.check('h-1')
		w.answer('undated')
		expect(await status(w.ask('operations.healthChecks.remove', { ...NOTES, checkId: 'h-1' }))).toEqual(older)
		w.answer('down')
		expect((await status(w.ask('operations.channels.set', input))).status).toBe(503)
		w.answer('now')
		const { operations: _, ...without } = await w.context(AGENT)
		expect((await status(createApprovalRequestUseCase(without, { kind: 'operations.channels.set', input }))).status).toBe(503)
		expect(await w.sealed()).toBe(0)

		const { id } = await w.ask('operations.channels.set', input)
		w.answer('changes-older')
		const ended = await w.decide(id)
		expect([ended.state, ended.error]).toEqual([
			'failed',
			'the Operations service is older than this Control and cannot make the change, so nothing was done',
		])
		expect([await w.channels(), await w.sealed()]).toEqual([[], 0])
	})

	test('an environment Operations does not know is refused, and so is the alert of the installation itself', async () => {
		const w = await world()
		await w.sources.upsert({ id: 'source-notes', ...{ appId: 'notes', environment: 'prod' }, displayName: 'notes', enabled: false })
		expect((await status(w.ask('operations.alerts.set', { ...NOTES, alert: 'new_issue', enabled: true }))).status).toBe(409)
		for (const kind of ['operations.alerts.set', 'operations.channels.set']) {
			expect((await status(w.ask(kind, { ...NOTES, alert: 'security', enabled: true }))).status).toBe(400)
		}
	})
})

describe('the address of a webhook', () => {
	test('is sealed while it waits, and no row, page, answer, audit or log holds it', async () => {
		const logged: string[] = []
		const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
			spyOn(console, level).mockImplementation((...of: unknown[]) => {
				logged.push(of.map(String).join(' '))
			})
		)
		try {
			const w = await world()
			const asked = await w.ask('operations.channels.set', { ...NOTES, alert: 'new_issue', target: TARGET })
			expect(asked.fingerprint).toBe(FINGERPRINT)
			expect(await w.sealed()).toBe(1)
			const page = await w.page(asked.id)
			for (const shown of ['hooks.example.com', `${TARGET.length} characters, fingerprint ${FINGERPRINT}`]) expect(page).toContain(shown)
			const own = await w.page(asked.id, AGENT)
			expect([own.includes(`${TARGET.length} characters`), own.includes(FINGERPRINT)]).toEqual([true, false])
			await w.decide(asked.id)
			expect((await w.channels())[0]?.target).toBe(TARGET)
			expect(await w.sealed()).toBe(0)

			w.answer('dropped')
			const change = await w.ask('operations.channels.set', { ...NOTES, channelId: (await w.channels())[0]?.id ?? '', target: `${TARGET}-new` })
			await w.decide(change.id)
			expect(await w.sealed()).toBe(1)
			w.answer('now')
			await w.sweep()
			expect(await w.sealed()).toBe(0)

			const rows = (await w.d1.prepare('SELECT * FROM approval_requests').all()).results
			const everything = JSON.stringify([rows, await w.read(asked.id), await w.read(change.id), w.audits, w.operationsAudits, logged])
			for (const secret of ['secret-token', 'second-token', '/services']) expect(everything).not.toContain(secret)
		} finally {
			for (const spy of spies) spy.mockRestore()
		}
	})

	test('must be one Operations would call, and a refused or repeated ask leaves no sealed copy', async () => {
		const w = await world()
		for (const target of ['http://hooks.example.com/x', 'https://127.0.0.1/x', 'https://user:pw@hooks.example.com/', 'https://db.internal/']) {
			const refused = await status(w.ask('operations.channels.set', { ...NOTES, alert: 'spike', target }))
			expect([refused.status, refused.message.includes(target)]).toEqual([400, false])
		}
		await w.channel('c-1', { target: TARGET })
		expect((await status(w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', target: TARGET }))).status).toBe(409)
		expect((await status(w.ask('operations.channels.set', { ...NOTES, channelId: 'c-2', target: TARGET }))).status).toBe(409)
		const incompletes: readonly Record<string, string>[] = [{ target: TARGET }, { alert: 'spike' }]
		for (const incomplete of incompletes) {
			expect((await status(w.ask('operations.channels.set', { ...NOTES, ...incomplete }))).status).toBe(400)
		}
		expect(await w.sealed()).toBe(0)
	})
})

describe('the page of an alert request', () => {
	test('says what is sent and to whom, and that nothing is sent while the alert is off', async () => {
		const w = await world()
		const off = await w.page((await w.ask('operations.channels.set', { ...NOTES, alert: 'new_issue', target: TARGET })).id)
		for (
			const said of [
				'which may hold what the application wrote into its message',
				'nothing new is sent yet: this alert is off in the environment',
				'Whoever runs the host reads these messages',
				'there is no such webhook',
			]
		) expect(off).toContain(said)

		await w.channel('c-1')
		const on = await w.page((await w.ask('operations.alerts.set', { ...NOTES, alert: 'new_issue', enabled: true })).id)
		for (const said of ['Turn on the alert of a new error in notes@prod', '"text":"old.example.com"']) expect(on).toContain(said)
		const spike = await w.page((await w.ask('operations.alerts.set', { ...NOTES, alert: 'spike', enabled: true, threshold: 30 })).id)
		for (const said of ['30 times a minute', 'nobody: the alert is on, but has no webhook that is on']) expect(spike).toContain(said)
	})

	test('says what stops being told, and who is still told', async () => {
		const w = await world()
		await w.alerts.setRule('source-notes', 'new_issue', true)
		await w.channel('c-1')
		const silent = 'After the approval nobody is told of a new error in this environment'
		for (
			const [kind, input] of [
				['operations.alerts.set', { alert: 'new_issue', enabled: false }],
				['operations.channels.set', { channelId: 'c-1', enabled: false }],
				['operations.channels.set', { channelId: 'c-1', alert: 'regression' }],
				['operations.channels.remove', { channelId: 'c-1' }],
			] as const
		) expect(await w.page((await w.ask(kind, { ...NOTES, ...input })).id)).toContain(silent)

		await w.channel('c-2', { target: 'https://second.example.com/' })
		const removal = await w.page((await w.ask('operations.channels.remove', { ...NOTES, channelId: 'c-1' })).id)
		expect(removal).not.toContain(silent)
		expect(removal).toContain('still told: second.example.com')
		const moved = await w.page((await w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', target: TARGET })).id)
		expect(moved).toContain('"The address it has now, at old.example.com, is told nothing more by this webhook"')
	})

	test('says the address is replaced only where it is, and which other webhooks still send to it', async () => {
		const w = await world()
		await w.channel('c-1', { target: TARGET })
		const same = await w.page((await w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', alert: 'spike', target: TARGET })).id)
		expect(same).not.toContain('is told nothing more')
		const spelled = TARGET.replace('hooks.example.com', 'HOOKS.example.com:443')
		const respelled = await w.page((await w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', alert: 'spike', target: spelled })).id)
		expect(respelled).not.toContain('is told nothing more')
		expect((await status(w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', target: spelled }))).status).toBe(409)
		await w.channel('c-2', { target: spelled, scope: 'regression' })
		await w.channel('c-3', { target: TARGET, scope: 'spike' })
		await w.channel('c-4', { target: TARGET, scope: 'recovery', enabled: false })
		for (const alert of ['regression', 'recovery']) await w.alerts.setRule('source-notes', alert, true)
		const moved = await w.page(
			(await w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', target: 'https://hooks.example.com/services/other' })).id,
		)
		expect(moved).toContain(
			'"The address it has now, at hooks.example.com, is told nothing more by this webhook; other webhooks still tell it of an error that came back"',
		)
	})

	test('says what becomes of messages that wait, and it is what Operations does', async () => {
		const dropped = 'they are dropped; one that is on its way at that moment may still reach old.example.com'
		const released = 'those that waited to tell of a new error are sent then, however old; any queued for another alert are not'
		const kept =
			'those that wait to tell of a new error are kept, and sent if the webhook is turned on again; one that is being sent at that moment still goes out'
		for (
			const [now, input, said, sent] of [
				[true, { target: TARGET }, dropped, 0],
				[true, { alert: 'regression' }, dropped, 0],
				[false, { enabled: true, target: TARGET }, dropped, 0],
				[true, { enabled: false }, kept, 0],
				[false, { enabled: true }, released, 1],
			] as const
		) {
			const w = await world()
			await w.channel('c-1')
			await w.alerts.enqueueNotification({ dedupKey: 'd', sourceId: 'source-notes', channelId: 'c-1', kind: 'new_issue', payload: {} })
			await w.channel('c-1', { enabled: now })
			const { id } = await w.ask('operations.channels.set', { ...NOTES, channelId: 'c-1', ...input })
			const page = await w.page(id)
			expect([dropped, released, kept].filter((text) => page.includes(text))).toEqual([said])
			expect((await w.decide(id)).state).toBe('executed')
			expect([input, await w.alerts.claimNotifications({ limit: 9, leaseMs: 1 })]).toMatchObject([input, { length: sent }])
		}

		const w = await world()
		await w.alerts.setRule('source-notes', 'new_issue', true)
		await w.channel('c-1')
		await w.alerts.enqueueNotification({ dedupKey: 'd', sourceId: 'source-notes', channelId: 'c-1', kind: 'new_issue', payload: {} })
		const { id } = await w.ask('operations.alerts.set', { ...NOTES, alert: 'new_issue', enabled: false })
		expect(await w.page(id)).toContain('A message that already waits to be sent is still sent')
		await w.decide(id)
		expect(await w.alerts.claimNotifications({ limit: 9, leaseMs: 1 })).toHaveLength(1)
	})

	test('a webhook a message was queued for is not removed, and one queued since it was asked closes the request', async () => {
		const w = await world()
		await w.channel('c-1')
		const { id } = await w.ask('operations.channels.remove', { ...NOTES, channelId: 'c-1' })
		expect(await w.page(id)).toContain('no message was ever queued for it')
		await w.alerts.enqueueNotification({ dedupKey: 'd', sourceId: 'source-notes', channelId: 'c-1', kind: 'new_issue', payload: {} })
		expect((await w.decide(id)).state).toBe('stale')
		const refused = await status(w.ask('operations.channels.remove', { ...NOTES, channelId: 'c-1' }))
		expect([refused.status, refused.message]).toEqual([
			409,
			'a message was queued for this webhook, and the delivery history keeps it, so it cannot be removed; ask to turn it off instead',
		])
	})
})

describe('a health check as an approval request', () => {
	test('the page says what is called, how often, what counts as a failure and who is told', async () => {
		const w = await world()
		await w.alerts.setRule('source-notes', 'failed_check', true)
		await w.channel('c-1', { scope: 'failed_check' })
		const page = await w.page(
			(await w.ask('operations.healthChecks.set', { ...NOTES, path: '/ready?deep=1', intervalSeconds: 120, timeoutSeconds: 10, expectedStatus: 204 }))
				.id,
		)
		for (
			const said of [
				'https://notes.example.com/ready?deep=1',
				'a GET every 120 s, at most once a minute, over the internet and with no credentials',
				'any answer but 204, a redirect included, and no answer within 10 s',
				'after 3 failures in a row',
				'"label":"Who is told of a failed health check","value":{"text":"old.example.com"',
				'nobody: this alert is off',
			]
		) expect(page).toContain(said)
	})

	test('turning it off, moving it and removing it say that nothing watches the address any more', async () => {
		const w = await world()
		await w.check('h-1')
		for (
			const [kind, input, still] of [
				['operations.healthChecks.set', { enabled: false }, 'no other health check that is on'],
				['operations.healthChecks.set', { path: '/ready' }, 'Still called: /ready'],
				['operations.healthChecks.remove', {}, 'no other health check that is on'],
			] as const
		) {
			const page = await w.page((await w.ask(kind, { ...NOTES, checkId: 'h-1', ...input })).id)
			expect(page).toContain('After the approval nothing calls /health')
			expect(page).toContain(still)
		}
	})

	test('one of two checks that call the same address leaves it called', async () => {
		const w = await world()
		await w.check('h-1')
		await w.check('h-2', { path: '/./health' })
		for (
			const [kind, input] of [
				['operations.healthChecks.set', { enabled: false }],
				['operations.healthChecks.set', { path: '/ready' }],
				['operations.healthChecks.remove', {}],
			] as const
		) {
			const page = await w.page((await w.ask(kind, { ...NOTES, checkId: 'h-1', ...input })).id)
			expect(page).not.toContain('nothing calls')
			expect(page).toContain('this health check no longer calls /health; another one that is on still does')
		}
		await w.check('h-2', { enabled: false })
		const same = await w.page((await w.ask('operations.healthChecks.set', { ...NOTES, checkId: 'h-1', path: '/./health' })).id)
		for (const untrue of ['no longer calls', 'nothing calls', 'another one']) expect(same).not.toContain(untrue)
		expect(await w.page((await w.ask('operations.healthChecks.remove', { ...NOTES, checkId: 'h-1' })).id)).toContain('nothing calls /health')
	})

	test('a check that could not run or that Operations would refuse is not asked for', async () => {
		const w = await world()
		const inputs: readonly Record<string, string | number>[] = [
			{},
			{ path: 'ready' },
			{ path: '//other.example.com/' },
			{ path: '/ready', expectedStatus: 302 },
			{ path: '/ready', timeoutSeconds: 31 },
			{ path: '/ready', intervalSeconds: 5 },
			{ path: '/ready', failureThreshold: 0 },
		]
		for (const input of inputs) {
			expect([input, (await status(w.ask('operations.healthChecks.set', { ...NOTES, ...input }))).status]).toEqual([input, 400])
		}
		await w.sources.upsert({ id: 'source-notes', appId: 'notes', environment: 'prod', displayName: 'notes', enabled: true })
		const refused = await status(w.ask('operations.healthChecks.set', { ...NOTES, path: '/ready' }))
		expect([refused.status, refused.message]).toEqual([409, 'the environment has no public address, so the health check would never run'])
	})
})
