// `session: 'live'` (ADR-0104): how a procedure declares it, what the contract refuses, and the framework's own check,
// which holds without the proxy in front and hands the handler the session's id. The proxy's side is
// `proxy-core/src/__tests__/live-session.test.ts`.

import { createClient, type RpcFetch } from '@fabrika/app/client'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { AGENT_CLIENT_ID, buildAccessClaims, contractDigest, endpointDigest, type EndpointRow, SESSION_REQUIRED_MESSAGE } from '@fabrika/auth-core'
import { defineTables } from '@fabrika/db/tables'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { type AnyContract, compileContract, ContractError, defineApp, defineContract, parseContractArtifact } from '../contract'
import { endpointAccessKit } from '../testing/endpoint-access'
import { planSweep } from '../testing/leak-sweep'
import { APP_ID, bootApp, errorType, grant, ISSUER, resultOf, send, sign } from './fixtures/implement/harness'
import { contract } from './fixtures/live-session/fabrika.contract'
import { mailer } from './fixtures/live-session/src/app'
import { app } from './fixtures/live-session/src/app-kit'
import { reveals } from './fixtures/live-session/src/reveals'
import { vocabulary } from './fixtures/live-session/src/vocabulary'
import { columns } from './fixtures/relation-only/src/db/schema.generated'

const artifact = compileContract(contract, {})

const row = (id: string): EndpointRow => {
	const found = artifact.endpoints.find((endpoint) => endpoint.id === id)
	if (found === undefined) throw new Error(`the fixture has no endpoint '${id}'`)
	return found
}

function problemsOf(evaluated: () => AnyContract): readonly string[] {
	try {
		compileContract(evaluated(), {})
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

beforeEach(() => reveals.clear())

describe('the declaration', () => {
	test('stands on the rows that carry it and nowhere else, so every other row keeps its digest', () => {
		expect(artifact.endpoints.filter((endpoint) => 'session' in endpoint).map((endpoint) => [endpoint.id, endpoint.session])).toEqual([
			['api.mail.reveal', 'live'],
			['api.mail.revealed', 'live'],
		])
		const { session: _session, ...open } = row('api.mail.reveal')
		expect(endpointDigest(artifact, open)).not.toBe(endpointDigest(artifact, row('api.mail.reveal')))
		expect(contractDigest({ ...artifact, endpoints: artifact.endpoints.map((endpoint) => (endpoint.id === open.id ? open : endpoint)) }))
			.not.toBe(contractDigest(artifact))
	})

	test('survives the stored artifact, whose reader refuses it on any other row', () => {
		const stored = JSON.parse(JSON.stringify(artifact))
		expect(parseContractArtifact(stored)).toEqual(stored)
		const edited = (id: string, fields: object) => ({
			...stored,
			endpoints: artifact.endpoints.map((endpoint) => (endpoint.id === id ? { ...endpoint, ...fields } : endpoint)),
		})
		for (
			const refused of [
				edited('tools.scripts.count', { session: 'live' }),
				edited('identify', { session: 'live' }),
				edited('api.mail.reveal', { session: 'recent' }),
				edited('api.mail.reveal', { crossOrigin: 'environment' }),
				edited('api.mail.reveal', { source: { kind: 'export', name: 'api' } }),
			]
		) {
			expect(() => parseContractArtifact(refused)).toThrow()
		}
	})
})

describe('the contract refuses the declaration', () => {
	const kit = defineApp({ ...vocabulary, terminal: undefined })
	const output = z.strictObject({ ok: z.boolean() })
	const access = { action: 'mail.send', app: true } as const
	const handler = () => ({ ok: true })
	const allowed = "(allowed: session: 'live', on a procedure of a group only people call: app.group({ callers: ['human'] }, …))"

	test('in a group that a machine or an agent calls too', () => {
		// @ts-expect-error a live session belongs to a group only people call
		const machine = kit.group({ callers: ['human', 'machine'] }, (r) => ({ send: r.mutation({ session: 'live', output, access }).handle(handler) }))
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { mail: machine }) })))).toEqual([
			`procedure 'api.mail.send': declares session: 'live', and its group admits machine too, which no session signs in ${allowed}`,
		])
		// @ts-expect-error a live session belongs to a group only people call
		const agent = kit.group({ callers: ['agent', 'human'] }, (r) => ({ send: r.mutation({ session: 'live', output, access }).handle(handler) }))
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { mail: agent }) })))).toEqual([
			`procedure 'api.mail.send': declares session: 'live', and its group admits agent too, which no session signs in ${allowed}`,
		])
	})

	test('on a public procedure', () => {
		const open = kit.group({}, (r) => ({
			// @ts-expect-error anyone calls a public procedure without signing in
			send: r.mutation({ session: 'live', output, access: { public: true }, actions: ['mail.send'] }).handle(handler),
		}))
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { mail: open }) })))).toEqual([
			`procedure 'api.mail.send': declares session, and anyone calls a public procedure without signing in ${allowed}`,
		])
	})

	test('on a procedure another origin calls, where no session reaches it', () => {
		const listed = kit.group({ callers: ['human'] }, (r) => ({
			send: r.mutation({ session: 'live', output, access, admission: { origins: 'listed' } }).handle(handler),
		}))
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { mail: listed }) })))).toEqual([
			"procedure 'api.mail.send': declares session: 'live' and answers another origin, where no session reaches it (allowed: admission.origins: 'same-origin')",
		])
	})

	test('with another value', () => {
		const recent = kit.group({ callers: ['human'] }, (r) => ({
			// @ts-expect-error `live` is the only session a procedure asks for
			send: r.mutation({ session: 'recent', output, access }).handle(handler),
		}))
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { mail: recent }) })))).toEqual([
			`procedure 'api.mail.send': session is "recent" ${allowed}`,
		])
	})

	test('through an option that may be absent, whose handler would find no session', () => {
		const maybe: { readonly session?: 'live' } = {}
		kit.group({ callers: ['human'] }, (r) => ({
			// @ts-expect-error an option that may be absent declares nothing `ctx.session` can rest on
			send: r.mutation({ ...maybe, output, access }).handle(({ ctx }) => ({ ok: ctx.session.id !== '' })),
		}))
	})

	test('on a share link and on an export, which no session reaches', () => {
		const shared = kit.link('/s', {
			spa: 'dist/share',
			dimension: 'mailbox',
			grants: ['mail.read'],
			issuedBy: 'mail.send',
			maxDays: 7,
			// @ts-expect-error a share link signs nobody in
			procedures: (l) => ({ box: l.query({ session: 'live', output, access: { action: 'mail.read' } }).handle(handler) }),
		})
		expect(problemsOf(() => kit.contract(() => ({ shared })))).toContain(
			`procedure 'shared.box': declares session, and a share link signs nobody in ${allowed}`,
		)
		const exported = kit.export({
			version: 1,
			consumers: ['shop'],
			audience: 'any consumer user',
			procedures: (e) => ({
				// @ts-expect-error an application calls an export with its own key
				list: e.query({ session: 'live', output, access: { action: 'mail.read', over: 'mailbox' } }).handle(handler),
			}),
		})
		expect(problemsOf(() => kit.contract(() => ({ exports: { mail: exported } })))).toContain(
			`procedure 'mail.v1.list': declares session, and an application calls an export with its own key ${allowed}`,
		)
	})

	test('on a defineContract procedure, whose handler has no such context', () => {
		const evaluated = () =>
			defineContract(vocabulary, (c) => ({
				identify: c.spa('/identify', { dir: 'dist/identify', access: { public: true } }),
				// @ts-expect-error only a procedure of the staged kit declares a session
				api: c.rpc('/api', { callers: ['human'] }, { send: c.mutation({ session: 'live', output, access }) }),
			}))
		expect(problemsOf(evaluated)).toEqual(["procedure 'api.send': declares session, which only a procedure of the staged kit declares"])
	})
})

describe('the handler', () => {
	test('reads the session where it is declared and only there', () => {
		const text = z.strictObject({ id: z.string() })
		app.group({ callers: ['human'] }, (r) => ({
			with: r.query({ session: 'live', output: text, access: { member: true } }).handle(({ ctx }) => ({ id: ctx.session.id })),
			// @ts-expect-error the procedure declares no session, so its context has none
			without: r.query({ output: text, access: { member: true } }).handle(({ ctx }) => ({ id: ctx.session.id })),
		}))
		expect(row('api.mail.list')).not.toHaveProperty('session')
	})

	test('shows a value only in the session that asked for it, never on another device of the same person', async () => {
		const kit = testKit(mailer())
		const eva = { id: 'user:eva', email: 'eva@example.test' }
		const laptop = kit.testCaller([{ role: 'sender' }], eva)
		const phone = kit.testCaller([{ role: 'sender' }], eva)
		const mail = (caller: Parameters<typeof kit.browser>[0]) => createClient(contract, 'api', { fetch: kit.browser(caller) }).mail
		expect(await mail(laptop).reveal({ id: 'password' })).toEqual({ id: 'password' })
		expect(laptop.session).toEqual(expect.any(String))
		expect(reveals.get('password')).toEqual({ person: 'user:eva', session: laptop.session ?? '' })
		expect(await mail(laptop).revealed({ id: 'password' })).toEqual({ id: 'password' })
		expect(await mail(laptop).revealed({ id: 'password' })).toEqual({ id: 'password' })
		await expect(mail(phone).revealed({ id: 'password' })).rejects.toMatchObject({ httpStatus: 404 })
		expect(phone.session).not.toBe(laptop.session)
		expect(await mail(laptop).list()).toEqual({ sees: [] })
	})

	test("is not reached by the person's own key, which the client reads as its own error", async () => {
		const kit = testKit(mailer())
		const person = kit.testCaller([{ role: 'sender' }], { via: 'key' })
		expect(person.session).toBeNull()
		const keyed: RpcFetch = (input, init) => {
			const headers = new Headers(init?.headers)
			headers.set('authorization', `Bearer ${person.key}`)
			return kit.fetch(input, { ...init, headers })
		}
		const api = createClient(contract, 'api', { fetch: keyed })
		const tools = createClient(contract, 'tools', { fetch: keyed })
		const refused = { httpStatus: 403, type: 'session_required', message: SESSION_REQUIRED_MESSAGE }
		await expect(api.mail.reveal({ id: 'password' })).rejects.toMatchObject(refused)
		await expect(api.mail.revealed({ id: 'password' })).rejects.toMatchObject(refused)
		expect(reveals.size).toBe(0)
		// The key still does everything that needs no session.
		expect(await api.mail.list()).toEqual({ sees: [] })
		expect(await tools.scripts.count()).toEqual({ count: 0 })
	})

	test('is not reached from a terminal, and a session replaces no permission', async () => {
		const kit = testKit(mailer())
		const kiosk = kit.testCaller([{ role: 'sender' }], { terminal: { ceiling: ['mail.*'] } })
		const mail = (caller: Parameters<typeof kit.browser>[0]) => createClient(contract, 'api', { fetch: kit.browser(caller) }).mail
		await expect(mail(kiosk).reveal({ id: 'password' })).rejects.toMatchObject({ httpStatus: 403, type: 'session_required' })
		expect(await mail(kiosk).list()).toEqual({ sees: [] })
		const reader = kit.testCaller([{ action: 'mail.read' }])
		await expect(mail(reader).reveal({ id: 'password' })).rejects.toMatchObject({ httpStatus: 403 })
		await expect(mail(reader).reveal({ id: 'password' })).rejects.not.toMatchObject({ type: 'session_required' })
	})
})

describe('the framework without the proxy in front', () => {
	/** The contract declares a terminal for its sessions; nothing here identifies anyone at one. */
	const refused = () => Promise.resolve({ ok: false, reason: 'not_found' } as const)
	const terminals = { inspectIdentification: refused, assertIdentity: refused, cancelIdentification: refused }
	const now = Math.floor(Date.now() / 1000)
	type Claims = Parameters<typeof buildAccessClaims>[0]
	const person: Claims = {
		iss: ISSUER,
		app: APP_ID,
		subject: 'user:eva',
		type: 'user',
		label: 'eva@example.test',
		email: 'eva@example.test',
		permissions: [grant('mail.read'), grant('mail.send')],
		issuedAt: now - 10,
		expiresAt: now + 300,
	}
	const ask = async (claims: Partial<Claims>, path = '/api/mail.reveal', body: object = { id: 'password' }) =>
		await send(bootApp(mailer(), { terminals }), path, { token: await sign(buildAccessClaims({ ...person, ...claims })), body })

	test('answers the session token IAM signs, with its id', async () => {
		expect(resultOf(await ask({ session: true, sessionId: 'session-1' }))).toEqual({ id: 'password' })
		expect(reveals.get('password')?.session).toBe('session-1')
	})

	test.each<[string, Partial<Claims>]>([
		["the person's own key", {}],
		['a session of an IAM that does not name it', { session: true }],
		['a session asserted at a terminal', { session: true, sessionId: 'session-1', terminal: { id: 'terminal-1', label: 'Entrance' } }],
	])('refuses %s with 403 session_required, and the handler never runs', async (_name, claims) => {
		const sent = await ask(claims)
		expect({ status: sent.status, type: errorType(sent) }).toEqual({ status: 403, type: 'session_required' })
		expect(reveals.size).toBe(0)
		// Without the declaration the same token is answered as before.
		expect((await ask(claims, '/api/mail.list', {})).status).toBe(200)
	})

	test('refuses an agent, a service and a job by their caller kind', async () => {
		const act = { sub: AGENT_CLIENT_ID, grant: 'grant-1', scope: { mode: 'write', within: null } } as const
		const others: readonly Partial<Claims>[] = [
			{ act },
			{ type: 'service', email: undefined },
			{ type: 'job', workload: 'nightly', email: undefined },
		]
		for (const claims of others) {
			const sent = await ask(claims)
			expect({ status: sent.status, type: errorType(sent) }).toEqual({ status: 403, type: 'forbidden' })
		}
		expect(reveals.size).toBe(0)
	})
})

describe('the leak sweep', () => {
	const all = { scope: { app: 'the sweep needs tables, and no procedure here reads one' }, actions: { read: 'mail.read' } } as const
	const tables = defineTables(vocabulary, columns)({ projects: all, mailboxes: all, messages: all })

	test('asks every such procedure with the key of a person who holds its actions, planned from the contract', async () => {
		const plan = planSweep(mailer(), {})
		expect(plan.live).toEqual(['api.mail.reveal', 'api.mail.revealed'])
		expect(plan.hints.join()).toContain('the sweep asks only that no key reaches a live-session procedure')
		const database = await testDatabase({
			migrations: new URL('./fixtures/relation-only/db/migrations/', import.meta.url),
			label: 'live-session.test.ts',
		})
		try {
			const cases = endpointAccessKit(mailer(), tables, database)
			expect(await cases.personalKey('api.mail.reveal')).toEqual({ refused: true })
			expect(await cases.personalKey('api.mail.revealed')).toEqual({ refused: true })
			await expect(cases.personalKey('api.mail.list')).rejects.toThrow("is not a procedure of the contract that declares session: 'live'")
		} finally {
			await database.close()
		}
	})

	test('says of such a procedure that answers no scope that it is asked for the key alone', () => {
		const kit = defineApp({ ...vocabulary, terminal: undefined })
		const mail = kit.group({ callers: ['human'] }, (r) => ({
			any: r.query({ session: 'live', output: z.strictObject({}), access: { anyOf: ['mail.read', 'mail.send'], app: true } }).handle(() => ({})),
		}))
		const either = kit.contract((c) => ({ api: c.rpc('/api', { mail }) }))
		const plan = planSweep(serve(either, { database: null }), {})
		expect(plan.live).toEqual(['api.mail.any'])
		expect(plan.hints).toContain(
			'api.mail.any: admits any of several actions application-wide, so it answers no scope of its own; the sweep asks only that no key reaches it',
		)
	})
})
