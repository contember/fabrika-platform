// The mail gate by request (ADR-0083 §8, ADR-0019 §8): who may ask and approve, which rule and which message a request
// reaches, what the page says of the rules around it, and how an interrupted one ends.

import type { AuthContext } from '@fabrika/auth'
import { type DomainEvent, permits } from '@fabrika/auth-core'
import { type ApprovalPolicy, CONTROL_ACTIONS, STRICT_POLICY } from '@fabrika/control-contract'
import { MemoryEmailSender } from '@fabrika/email/memory'
import { SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import type { JsonValue } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { ControlApiError } from '../api/domain'
import { storedPolicy } from '../approval/categories'
import {
	type ApprovalRequestContext,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { sweepApprovalRequests } from '../approval/requests/execute'
import type { MailMessageState, MailRuleAction } from '../db'
import { appScope } from '../iam'
import { createHarness, harnessDatabase } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { writeMailRule } from './helpers/mail-rules'
import { consoleTokenHeaders } from './helpers/passkeys'
import { fakeControlProvider, providerEnvironment } from './helpers/provider'

const ORIGIN = 'https://console.example.test'
const NOTES = { appId: 'notes', env: 'prod' }

interface Who {
	/** `personal` is a person's own bearer key. */
	readonly credential: 'console' | 'oauth' | 'key' | 'personal'
	readonly id: string
	readonly actions: readonly string[]
	/** Holds its actions at `notes` alone. */
	readonly scoped?: true
}
const ADA: Who = {
	credential: 'console',
	id: 'p-ada',
	actions: [CONTROL_ACTIONS.ACCESS_APPROVE, CONTROL_ACTIONS.MAIL_MANAGE, CONTROL_ACTIONS.MAIL_READ],
}
const AGENT: Who = { credential: 'oauth', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_REQUEST], scoped: true }
const WIDE: Who = { credential: 'oauth', id: 'p-ada', actions: [CONTROL_ACTIONS.ACCESS_REQUEST] }

async function world(options: { readonly relay?: boolean; readonly transport?: boolean; readonly idempotent?: boolean } = {}) {
	const { repositories: db } = createHarness()
	const d1 = harnessDatabase(db)
	const audits: DomainEvent[] = []
	const dispatched: string[] = []
	const locks = new SqlDeployLocks(d1)
	for (const appId of ['notes', 'billing']) {
		await db.registry.createApp({ id: appId, repoUrl: `github.com/acme/${appId}` })
		await db.registry.upsertAppEnv(providerEnvironment(appId, 'prod', { domain: `${appId}.example.com` }))
	}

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
			provider: fakeControlProvider,
			auth,
			admission: { request: new Request(`${ORIGIN}/api/rpc`, { method: 'POST', headers }) },
			lock: locks,
			...(options.relay === false ? {} : {
				mailRelay: {
					queue: {
						send: ({ messageId }) => {
							dispatched.push(messageId)
							return Promise.resolve()
						},
					},
					sender: options.transport === false ? null : new MemoryEmailSender({ capabilities: { idempotent: options.idempotent ?? true } }),
				},
			}),
			consoleOrigin: ORIGIN,
		}
	}
	const ask = (kind: string, input: JsonValue, who: Who = AGENT) => createApprovalRequestUseCase(context(who), { kind, input })
	const read = (id: string, who: Who = ADA) => getApprovalRequestUseCase(context(who), id)
	return {
		db,
		d1,
		dispatched,
		ask,
		read,
		page: async (id: string, who: Who = ADA) => JSON.stringify((await read(id, who)).description),
		decide: async (id: string, who: Who = ADA) => {
			const { inputDigest } = await read(id)
			return decideApprovalRequestUseCase(context(who), { id, decision: 'approve', inputDigest })
		},
		sweep: () => sweepApprovalRequests({ repositories: db, lock: locks, provider: fakeControlProvider }),
		protect: (appId: string, policy: ApprovalPolicy, env = 'prod') =>
			fixtureProtect(db.registry, locks, { appId, env }, true, Date.now, storedPolicy(policy)),
		connectTransport: () => {
			options = { ...options, transport: true }
		},
		rule: (scope: string, domain: string, action: MailRuleAction) => writeMailRule(db, { id: uuidv7(), scope, domain, action }, 1),
		decides: async (scope: string, domain: string) => (await db.mailRules.resolve(scope, domain))?.action ?? null,
		message: async (sender: string, state: MailMessageState) => {
			const id = uuidv7()
			await db.mailMessages.insertOrFind({
				id,
				sender,
				idempotency_key: id,
				fingerprint: 'f',
				recipient_domain: 'example.com',
				state,
				rule_id: null,
				content: '{"to":"ada@example.com","subject":"Secret subject"}',
			}, 1)
			return id
		},
		stateOf: async (id: string) => (await db.mailMessages.get(id))?.state,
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

describe('a mail rule as an approval request', () => {
	test('an agent asks for a rule of its environment, and only the approved one is set or removed', async () => {
		const w = await world()
		const { id } = await w.ask('mail.rules.set', { ...NOTES, domain: 'example.com', action: 'hold' })
		expect(await w.decides('notes@prod', 'example.com')).toBeNull()
		expect(await w.page(id)).toContain('no rule decides it, so it passes')
		expect((await w.decide(id)).state).toBe('executed')
		expect([await w.decides('notes@prod', 'example.com'), await w.decides('billing@prod', 'example.com')]).toEqual(['hold', null])
		expect((await status(w.ask('mail.rules.set', { ...NOTES, domain: 'example.com', action: 'hold' }))).status).toBe(409)

		const change = await w.ask('mail.rules.set', { ...NOTES, domain: 'example.com', action: 'drop' })
		expect((await w.decide(change.id)).state).toBe('executed')
		const removal = await w.ask('mail.rules.remove', { ...NOTES, domain: 'example.com' })
		expect((await w.decide(removal.id)).state).toBe('executed')
		expect(await w.db.mailRules.list()).toEqual([])
		expect((await status(w.ask('mail.rules.remove', { ...NOTES, domain: 'example.com' }))).status).toBe(409)
		for (const domain of ['Example.com', 'ada@example.com', '']) {
			expect((await status(w.ask('mail.rules.set', { ...NOTES, domain, action: 'hold' }))).status).toBe(400)
		}
	})

	test('the page names the rules that decide before it and after it is gone, as the gate resolves them', async () => {
		const w = await world()
		await w.rule('*', '*', 'hold')
		await w.rule('*', 'example.com', 'drop')
		await w.rule('notes@prod', '*', 'pass')
		await w.rule('notes@prod', 'other.example', 'drop')
		await w.rule('billing@prod', '*', 'drop')
		const removal = await w.page((await w.ask('mail.rules.remove', { ...NOTES, domain: '*' })).id)
		for (
			const said of [
				'drop: mail of every application to addresses at example.com; hold: mail of every application to any address',
				'drop: mail of notes@prod to addresses at other.example',
			]
		) {
			expect(removal).toContain(said)
		}
		expect(await w.page((await w.ask('mail.rules.set', { ...NOTES, domain: '*', action: 'hold' })).id)).toContain('Wider rules it decides before')
		expect(removal).not.toContain('billing')
		await w.d1.prepare(`DELETE FROM mail_rules WHERE scope = 'notes@prod' AND domain = '*'`).run()
		expect([await w.decides('notes@prod', 'example.com'), await w.decides('notes@prod', 'third.example')]).toEqual(['drop', 'hold'])
		await w.rule('notes@prod', '*', 'pass')

		const everywhere = await w.ask('mail.rules.set', { ...NOTES, everyApplication: true, domain: 'example.com', action: 'pass' }, WIDE)
		const page = await w.page(everywhere.id)
		for (const said of ['this rule says drop', 'pass: mail of notes@prod to any address', 'drop: mail of billing@prod to any address']) {
			expect(page).toContain(said)
		}
		expect(await w.page(everywhere.id, WIDE)).not.toContain('billing')

		// A message goes by the exact domain first, which the list of rules does not.
		await w.rule('notes@prod', 'example.com', 'hold')
		const all = await w.page((await w.ask('mail.rules.set', { ...NOTES, everyApplication: true, domain: '*', action: 'pass' }, WIDE)).id)
		expect(all).toContain('hold: mail of notes@prod to addresses at example.com')
		expect(all.indexOf('hold: mail of notes@prod to addresses at example.com')).toBeLessThan(all.indexOf('pass: mail of notes@prod to any address'))
	})

	test('without a mail transport the page says every message waits, and a transport that came since closes the request', async () => {
		const w = await world({ transport: false })
		const { id } = await w.ask('mail.rules.set', { ...NOTES, domain: '*', action: 'drop' })
		expect(await w.page(id)).toContain('every message waits for a person, for this installation has no mail transport')
		const messageId = await w.message('notes@prod', 'held')
		const refused = await status(w.ask('mail.messages.release', { ...NOTES, messageId }))
		expect([refused.status, refused.message]).toEqual([409, 'this installation has no mail transport, so nothing would send the message'])
		w.connectTransport()
		expect((await w.decide(id)).state).toBe('stale')
	})

	test('a rule of every application takes a global right to ask, and every application judges it', async () => {
		const w = await world()
		const input = { ...NOTES, everyApplication: true, domain: '*', action: 'hold' }
		expect((await status(w.ask('mail.rules.set', input))).status).toBe(403)
		const { id } = await w.ask('mail.rules.set', input, WIDE)
		expect((await w.decide(id)).state).toBe('executed')
		expect(await w.decides('billing@prod', 'example.com')).toBe('hold')
		await w.protect('billing', { ...STRICT_POLICY, registry: 'refuse' })
		const refused = await status(w.ask('mail.rules.remove', { ...NOTES, everyApplication: true, domain: '*' }, WIDE))
		expect([refused.status, refused.message.includes('billing')]).toEqual([403, false])
		expect((await status(w.ask('mail.rules.set', { ...NOTES, domain: '*', action: 'pass' }))).status).toBe(200)
	})

	test('an environment that was deleted protected still judges it, and no name of one is told', async () => {
		const w = await world()
		await w.db.registry.upsertAppEnv(providerEnvironment('notes', 'hidden', { domain: 'hidden.example.com' }))
		await w.protect('notes', { ...STRICT_POLICY, registry: 'refuse' }, 'hidden')
		const input = { ...NOTES, everyApplication: true, domain: '*', action: 'hold' }
		for (const deleted of [false, true]) {
			if (deleted) await w.db.registry.deleteAppEnv('notes', 'hidden')
			const refused = await status(w.ask('mail.rules.set', input, WIDE))
			expect([refused.status, refused.message.includes('hidden')]).toEqual([403, false])
		}
	})

	test('one who manages mail may ask for a rule of every application', async () => {
		const w = await world()
		const manager: Who = { ...WIDE, actions: [CONTROL_ACTIONS.MAIL_MANAGE] }
		expect((await status(w.ask('mail.rules.set', { ...NOTES, everyApplication: true, domain: '*', action: 'hold' }, manager))).status).toBe(200)
	})

	test('a rule changed since the page was shown closes the request, and one changed at the last moment is not written over', async () => {
		const w = await world()
		await w.rule('notes@prod', 'example.com', 'hold')
		const early = await w.ask('mail.rules.set', { ...NOTES, domain: 'example.com', action: 'pass' })
		const removal = await w.ask('mail.rules.remove', { ...NOTES, domain: 'example.com' })
		await w.rule('*', 'example.com', 'drop')
		expect((await w.decide(early.id)).state).toBe('stale')
		expect((await w.decide(removal.id)).state).toBe('stale')

		for (const [kind, input] of [['mail.rules.set', { action: 'pass' }], ['mail.rules.remove', {}]] as const) {
			await w.rule('notes@prod', 'example.com', 'hold')
			const { id } = await w.ask(kind, { ...NOTES, domain: 'example.com', ...input })
			const requests = w.db.approvalRequests
			const start = requests.startExecution.bind(requests)
			requests.startExecution = async (...of) => {
				await w.rule('notes@prod', 'example.com', 'drop')
				return start(...of)
			}
			expect((await w.decide(id)).state).toBe('failed')
			expect(await w.decides('notes@prod', 'example.com')).toBe('drop')
			requests.startExecution = start
		}
	})

	test('another rule that changed at the last moment stops it, a second request approved at the same time included', async () => {
		const w = await world()
		await w.rule('notes@prod', '*', 'hold')
		await w.rule('*', '*', 'hold')
		const own = await w.ask('mail.rules.remove', { ...NOTES, domain: '*' })
		const all = await w.ask('mail.rules.remove', { appId: 'billing', env: 'prod', everyApplication: true, domain: '*' }, WIDE)
		const states = (await Promise.all([w.decide(own.id), w.decide(all.id)])).map((row) => row.state)
		expect(states.filter((state) => state === 'executed')).toHaveLength(1)
		expect(await w.decides('notes@prod', 'example.com')).toBe('hold')
	})

	test('one whose end was not seen is settled by what the rules say', async () => {
		const w = await world()
		const replace = w.db.mailRules.replace.bind(w.db.mailRules)
		for (const written of [false, true]) {
			w.db.mailRules.replace = async (...of) => {
				if (written) await replace(...of)
				throw new Error('the connection dropped')
			}
			const { id } = await w.ask('mail.rules.set', { ...NOTES, domain: 'example.com', action: 'hold' })
			expect((await w.decide(id)).state).toBe('unknown')
			await w.sweep()
			expect((await w.read(id)).state).toBe(written ? 'executed' : 'failed')
		}
	})
})

describe('one message as an approval request', () => {
	test('a held message is released and a failed one sent again, each once', async () => {
		const w = await world()
		const held = await w.message('notes@prod', 'held')
		const failed = await w.message('notes@prod', 'failed')
		for (const [kind, messageId] of [['mail.messages.release', held], ['mail.messages.requeue', failed]] as const) {
			const { id } = await w.ask(kind, { ...NOTES, messageId })
			const page = await w.page(id)
			expect(page).toContain('an address at example.com')
			for (const hidden of ['ada@example.com', 'Secret subject']) expect(page).not.toContain(hidden)
			expect(await w.page(id, AGENT)).not.toContain('example.com')
			expect((await w.decide(id)).state).toBe('executed')
			expect(await w.stateOf(messageId)).toBe('queued')
			expect((await status(w.ask(kind, { ...NOTES, messageId }))).status).toBe(409)
		}
		expect(w.dispatched).toEqual([held, failed])
	})

	test("another application's message and the installation's own answer as an absent one", async () => {
		const w = await world()
		const answers = new Set<string>()
		for (const messageId of [await w.message('billing@prod', 'held'), await w.message('installation:iam', 'failed'), 'none']) {
			for (const kind of ['mail.messages.release', 'mail.messages.requeue']) {
				const { status: code, message } = await status(w.ask(kind, { ...NOTES, messageId }, WIDE))
				answers.add(`${code} ${message.replace(messageId, '')}`)
			}
		}
		expect(answers.size).toBe(1)
		expect([...answers][0]).toStartWith('404')
	})

	test('a message whose outcome is unknown goes again only where the provider recognises the repeat', async () => {
		const once = await world()
		const { id } = await once.ask('mail.messages.requeue', { ...NOTES, messageId: await once.message('notes@prod', 'unknown') })
		expect(await once.page(id)).toContain('the recipient may have it already. It goes to the mail provider again, so it can arrive twice')
		const twice = await world({ idempotent: false })
		expect((await status(twice.ask('mail.messages.requeue', { ...NOTES, messageId: await twice.message('notes@prod', 'unknown') }))).status).toBe(409)
		const none = await world({ relay: false })
		expect((await status(none.ask('mail.messages.release', { ...NOTES, messageId: await none.message('notes@prod', 'held') }))).status).toBe(503)
		expect((await status(none.ask('mail.rules.set', { ...NOTES, domain: '*', action: 'hold' }))).status).toBe(503)
	})

	test('a message decided meanwhile closes the request, and an interrupted one is settled by its state', async () => {
		const w = await world()
		const dropped = await w.message('notes@prod', 'held')
		const late = await w.ask('mail.messages.release', { ...NOTES, messageId: dropped })
		await w.db.mailMessages.drop(dropped, 'user:eva', 2)
		expect((await w.decide(late.id)).state).toBe('stale')
		expect(await w.stateOf(dropped)).toBe('dropped')

		// Sent again by somebody else between the last check and the write, and failed anew.
		const again = await w.message('notes@prod', 'failed')
		const second = await w.ask('mail.messages.requeue', { ...NOTES, messageId: again })
		const requests = w.db.approvalRequests
		const start = requests.startExecution.bind(requests)
		requests.startExecution = async (...of) => {
			await w.d1.prepare(`UPDATE mail_messages SET error_code = 'later' WHERE id = ?`).bind(again).run()
			return start(...of)
		}
		expect((await w.decide(second.id)).state).toBe('failed')
		expect(await w.stateOf(again)).toBe('failed')
		requests.startExecution = start

		const release = w.db.mailMessages.release.bind(w.db.mailMessages)
		for (const written of [false, true]) {
			w.db.mailMessages.release = async (...of) => {
				if (written) await release(...of)
				throw new Error('the connection dropped')
			}
			const { id } = await w.ask('mail.messages.release', { ...NOTES, messageId: await w.message('notes@prod', 'held') })
			expect((await w.decide(id)).state).toBe('unknown')
			await w.sweep()
			expect((await w.read(id)).state).toBe(written ? 'executed' : 'failed')
		}
		const requeue = w.db.mailMessages.requeue.bind(w.db.mailMessages)
		for (const written of [false, true]) {
			w.db.mailMessages.requeue = async (...of) => {
				if (written) await requeue(...of)
				throw new Error('the connection dropped')
			}
			const { id } = await w.ask('mail.messages.requeue', { ...NOTES, messageId: await w.message('notes@prod', 'failed') })
			expect((await w.decide(id)).state).toBe('unknown')
			await w.sweep()
			expect((await w.read(id)).state).toBe(written ? 'executed' : 'failed')
		}
	})
})

test('no agent, key or person without the global right to manage mail approves any of them', async () => {
	const w = await world()
	await w.rule('notes@prod', 'example.com', 'hold')
	const asked: readonly (readonly [string, JsonValue])[] = [
		['mail.rules.set', { ...NOTES, domain: '*', action: 'pass' }],
		['mail.rules.remove', { ...NOTES, domain: 'example.com' }],
		['mail.messages.release', { ...NOTES, messageId: await w.message('notes@prod', 'held') }],
		['mail.messages.requeue', { ...NOTES, messageId: await w.message('notes@prod', 'failed') }],
	]
	for (const [kind, input] of asked) {
		const { id } = await w.ask(kind, input)
		for (
			const who of [
				{ ...AGENT, actions: ADA.actions },
				{ credential: 'oauth', id: 'p-bob', actions: ADA.actions },
				{ credential: 'key', id: 'svc', actions: ADA.actions },
				{ credential: 'personal', id: 'p-bob', actions: ADA.actions },
				{ ...ADA, id: 'p-bob', scoped: true },
				{ ...ADA, id: 'p-bob', actions: [CONTROL_ACTIONS.ACCESS_APPROVE, CONTROL_ACTIONS.APP_MANAGE] },
			] as const
		) {
			expect((await status(w.decide(id, who))).status).toBe(403)
		}
		const managing: Who = { ...ADA, id: 'p-bob', actions: [CONTROL_ACTIONS.MAIL_MANAGE, CONTROL_ACTIONS.MAIL_READ] }
		expect((await status(w.decide(id, managing))).status).toBe(404)
		if (kind.startsWith('mail.messages.')) {
			const unreading: Who = { ...ADA, id: 'p-bob', actions: [CONTROL_ACTIONS.ACCESS_APPROVE, CONTROL_ACTIONS.MAIL_MANAGE] }
			expect(await w.page(id, unreading)).not.toContain('example.com')
			expect((await status(w.decide(id, unreading))).status).toBe(403)
		}
		expect((await w.read(id)).state).toBe('pending')
		expect((await status(w.ask(kind, input, { ...AGENT, actions: [] }))).status).toBe(404)
	}
	expect(w.dispatched).toEqual([])
})
