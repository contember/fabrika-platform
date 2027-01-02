// The framework's rows of the live connection (ADR-0105) as the application answers them: whom its hub is handed, and
// who never reaches it. The proxy decided first; the application verifies the same token against the same row again.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import {
	type AccessTokenClaims,
	buildAccessClaims,
	type ContractArtifact,
	contractDigest,
	DECIDED_AT_HEADER,
	FABRIKA_LIVE_KEYS,
	LIVE_JOIN_PATH,
	LIVE_RENEW_PATH,
	LIVE_SOCKET_PATH,
	type PermissionEntry,
} from '@fabrika/auth-core'
import { scoped, type TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { testLiveTriggers } from '@fabrika/db/testing-live'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { compileContract } from '../contract/compile'
import { browserConfigs } from '../implement/browser-config'
import { LiveKeys } from '../live/grant'
import type { LiveCaller, LiveEnd } from '../live/hub'
import type { LivePort } from '../live/port'
import { ROOM_WIRE, roomTicketSchema } from '../live/room-protocol'
import { roomIdOf, type RoomRules } from '../live/rooms'
import { APP_ID, bootApp, environment, errorType, frameworkEnvFor, grant, ISSUER, linkToken, send, sign, token } from './fixtures/implement/harness'
import { liveApp, liveContract, liveTables, liveVocabulary } from './fixtures/live-app'
import { pushDatabase } from './fixtures/push-app'

const [MINE, THEIRS] = ['m'.repeat(22), 't'.repeat(22)]

class FakeHub implements LivePort {
	readonly opened: { readonly caller: LiveCaller; readonly protocol: string | null }[] = []
	readonly renewed: { readonly connection: string; readonly caller: LiveCaller }[] = []
	readonly removed: (string | null)[] = []
	away = false
	rules: RoomRules | null = null

	present(rules: RoomRules): void {
		this.rules = rules
	}

	open(_request: Request, caller: LiveCaller, protocol: string | null): Promise<Response> {
		this.opened.push({ caller, protocol })
		return Promise.resolve(new Response(null, { status: 204 }))
	}

	renew(connection: string, caller: LiveCaller): Promise<boolean> {
		this.renewed.push({ connection, caller })
		return Promise.resolve(connection === MINE)
	}

	remove(ends: readonly LiveEnd[]): Promise<void> {
		this.removed.push(...ends.map((end) => end.principal))
		return this.away ? Promise.reject(new Error('the hub is away')) : Promise.resolve()
	}

	visible(): Promise<readonly string[]> {
		return Promise.resolve([])
	}

	publish(): Promise<void> {
		return Promise.resolve()
	}
}

const KEYS = Buffer.alloc(32, 3).toString('base64url')
const read = [grant('notes.read', { type: 'workspace', value: 'w1' })]
const socket = `${LIVE_SOCKET_PATH}?v=1`

async function person(perms: PermissionEntry[], more: Partial<Pick<AccessTokenClaims, 'aff'>> = {}, subject = 'user-1') {
	const issuedAt = Math.floor(Date.now() / 1000) - 10
	const claims = buildAccessClaims({
		iss: ISSUER,
		app: APP_ID,
		subject,
		type: 'user',
		label: subject,
		email: `${subject}@notes.test`,
		permissions: perms,
		issuedAt,
		expiresAt: issuedAt + 300,
		...(more.aff === undefined ? {} : { affiliation: more.aff }),
	})
	return { token: await sign(claims), validUntil: (issuedAt + 300) * 1000 }
}

const notes = await pushDatabase('live-rows.test.ts')
afterAll(() => notes.close())

function booted(hub: FakeHub | null, keys: string | null = KEYS) {
	const app = liveApp()
	return bootApp(app, {
		database: notes.database,
		environment: environment({ ...frameworkEnvFor(app), ...(keys === null ? {} : { [FABRIKA_LIVE_KEYS]: keys }) }),
		...(hub === null ? {} : { live: hub }),
	})
}
// As the deploy of the application does.
await testLiveTriggers(notes.database, booted(null).liveTables)

describe('the live rows', () => {
	test('hand the hub the person of the token, until when, since when they are being decided, and whether they are external', async () => {
		const hub = new FakeHub()
		const app = booted(hub)
		for (const [aff, external] of [['internal', false], ['external', true], [undefined, true]] as const) {
			const { token, validUntil } = await person(read, aff === undefined ? {} : { aff })
			const before = Date.now()
			expect((await send(app, socket, { token })).status).toBe(204)
			const opened = hub.opened.pop()
			const askedAt = opened?.caller.askedAt ?? 0
			expect(askedAt).toBeGreaterThanOrEqual(before)
			expect(askedAt).toBeLessThanOrEqual(Date.now())
			expect(opened).toEqual({ caller: { principal: 'user-1', external, askedAt, validUntil }, protocol: '1' })
			expect(await send(app, LIVE_RENEW_PATH, { token, body: { connection: MINE } })).toMatchObject({ status: 200, body: { ok: true } })
			expect(hub.renewed.pop()).toMatchObject({ connection: MINE, caller: { principal: 'user-1', external, validUntil } })
		}
	})

	test('count from when the proxy decided the request, however long it was on its way, and never from later than now', async () => {
		const hub = new FakeHub()
		const app = booted(hub)
		const { token } = await person(read)
		const decided = Date.now() - 10_000
		for (const [sent, expected] of [[String(decided), decided], [String(Date.now() + 60_000), null], ['soon', null]] as const) {
			const before = Date.now()
			const headers = { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', [DECIDED_AT_HEADER]: sent }
			await send(app, socket, { token, headers })
			await send(app, LIVE_RENEW_PATH, { token, headers, body: { connection: MINE } })
			for (const askedAt of [hub.opened.pop()?.caller.askedAt ?? 0, hub.renewed.pop()?.caller.askedAt ?? 0]) {
				if (expected !== null) expect(askedAt).toBe(expected)
				else expect(askedAt >= before && askedAt <= Date.now()).toBe(true)
			}
		}
	})

	test('say in the log, once, that the clock of the proxy is far from the one here, whichever is ahead', async () => {
		const { token } = await person(read)
		for (
			const [apart, said] of [[3_600_000, /3600 s ahead of this one.*live_clocks_apart/], [-3_600_000, /3600 s behind this one/], [
				29_000,
				null,
			]] as const
		) {
			const app = booted(new FakeHub())
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const headers = { [DECIDED_AT_HEADER]: String(Date.now() + apart) }
				for (let turn = 0; turn < 3; turn++) await send(app, socket, { token, headers })
				expect(log.mock.calls).toEqual(said === null ? [] : [[expect.stringMatching(said)]])
			} finally {
				log.mockRestore()
			}
		}
	})

	test('admit nobody without a token, without a permission here, or who is no person', async () => {
		const hub = new FakeHub()
		const app = booted(hub)
		const refused = [
			[undefined, 401],
			[await token('user', read, 'other@prod'), 401],
			[await token('user', []), 403],
			[await token('service', read), 403],
			[await linkToken(read, { mount: 'web', chain: [{ type: 'note', value: 'n1' }] }), 403],
		] as const
		for (const [presented, status] of refused) {
			const credential = presented === undefined ? {} : { token: presented }
			expect((await send(app, socket, credential)).status).toBe(status)
			expect((await send(app, LIVE_RENEW_PATH, { ...credential, body: { connection: MINE } })).status).toBe(status)
		}
		expect([hub.opened, hub.renewed]).toEqual([[], []])
	})

	test("a renewal of somebody else's connection and of none is the same 404, and one that names none a 400", async () => {
		const hub = new FakeHub()
		const app = booted(hub)
		const { token } = await person(read)
		// The hub is not even asked for what is no id, which is how a page asks only whether its person is still admitted.
		for (const connection of [THEIRS, 'none']) {
			const missing = await send(app, LIVE_RENEW_PATH, { token, body: { connection } })
			expect([missing.status, errorType(missing)]).toEqual([404, 'not_found'])
		}
		for (const body of [{}, { connection: '' }, { connection: 7 }, { connection: MINE, more: 1 }, { connection: 'x'.repeat(65) }, null]) {
			const malformed = await send(app, LIVE_RENEW_PATH, { token, body })
			expect([malformed.status, errorType(malformed)]).toEqual([400, 'live_renewal'])
		}
		expect((await send(app, LIVE_RENEW_PATH, { token, body: { connection: 'x'.repeat(2000) } })).status).toBe(413)
		expect(hub.renewed).toMatchObject([{ connection: THEIRS }])
	})

	test('without a hub answer 503, by which a page knows to ask by the clock, and report no failure', async () => {
		const app = booted(null, null)
		const { token } = await person(read)
		const log = spyOn(console, 'error').mockImplementation(() => {})
		try {
			for (const sent of [await send(app, socket, { token }), await send(app, LIVE_RENEW_PATH, { token, body: { connection: MINE } })]) {
				expect(sent.status).toBe(503)
			}
			expect(log).not.toHaveBeenCalled()
		} finally {
			log.mockRestore()
		}
	})

	test('a hub without the keys its grants are signed with does not boot, nor with a value that is no key', () => {
		expect(() => booted(new FakeHub(), null)).toThrow('FABRIKA_LIVE_KEYS')
		expect(() => booted(new FakeHub(), 'short')).toThrow('FABRIKA_LIVE_KEYS')
	})
})

describe('the way into a room (ADR-0112)', () => {
	const contract = defineApp(liveVocabulary, liveTables).contract((c) => ({
		web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
		rooms: { note: { on: 'workspace', action: 'notes.read', state: z.strictObject({ typing: z.boolean() }), expires: { typing: 5 } } },
		online: { action: 'notes.write' },
	}))
	const roomy = (hub: FakeHub | null) => {
		const app = serve(contract, { database: scoped(liveTables) })
		const env = environment({ ...frameworkEnvFor(app), ...(hub === null ? {} : { [FABRIKA_LIVE_KEYS]: KEYS }) })
		return bootApp(app, { database: notes.database, environment: env, ...(hub === null ? {} : { live: hub }) })
	}
	const held = new LiveKeys([Buffer.from(KEYS, 'base64url')], contractDigest(compileContract(contract, liveTables)))
	const NOTE = { room: 'note', key: { workspaceId: 'w1' } }
	const ticketIn = (body: unknown) => roomTicketSchema.parse(body)

	test('is a grant of that room and person, for a minute and no longer than their token', async () => {
		const hub = new FakeHub()
		const app = roomy(hub)
		for (const [aff, external] of [['internal', false], ['external', true], [undefined, true]] as const) {
			const { token, validUntil } = await person(read, aff === undefined ? {} : { aff })
			const before = Date.now()
			const answer = await send(app, LIVE_JOIN_PATH, { token, body: NOTE })
			expect(answer.status).toBe(200)
			const ticket = ticketIn(answer.body)
			expect(ticket).toMatchObject({ room: roomIdOf('note', 'workspace', 'w1'), expires: { typing: 5 } })
			const grant = held.admitted(ticket.grant)
			expect(grant).toMatchObject({ principal: 'user-1', external, room: ticket.room, name: 'note' })
			expect(grant?.startedAt).toBeGreaterThanOrEqual(before)
			expect(grant?.until).toBe(Math.min((grant?.startedAt ?? 0) + ROOM_WIRE.grantMs, validUntil))
			// It names nothing, and is no grant of what changes either.
			expect(ticket.grant).not.toContain('user-1')
			expect(held.read(ticket.grant)).toBeNull()
		}
	})

	test('is the same 404 for an object the person may not see, one there is not, and a room there is not', async () => {
		const app = roomy(new FakeHub())
		const { token } = await person(read, { aff: 'internal' })
		const missing = [
			{ room: 'note', key: { workspaceId: 'w2' } },
			{ room: 'none', key: { workspaceId: 'w1' } },
			{ room: 'constructor', key: { workspaceId: 'w1' } },
			{ online: true },
		]
		const answers = await Promise.all(missing.map((body) => send(app, LIVE_JOIN_PATH, { token, body })))
		for (const answer of answers) expect([answer.status, answer.body]).toEqual([404, answers[0]?.body])
		for (
			const body of [
				{},
				{ room: 'note' },
				{ room: 'note', key: { noteId: 'w1' } },
				{ room: 'note', key: { workspaceId: 'w1', noteId: 'n1' } },
				{ room: 'note', key: { workspaceId: '' } },
				{ ...NOTE, principal: 'user-2' },
				{ online: false },
				null,
			]
		) {
			const answer = await send(app, LIVE_JOIN_PATH, { token, body })
			expect([answer.status, errorType(answer)]).toEqual([400, 'live_join'])
		}
		expect((await send(app, LIVE_JOIN_PATH, { token, body: { ...NOTE, more: 'x'.repeat(2_000) } })).status).toBe(413)
	})

	test('to who is online takes the action in the whole application, and is for nobody from outside', async () => {
		const app = roomy(new FakeHub())
		const ask = async (perms: PermissionEntry[], aff?: 'internal' | 'external') => {
			const { token } = await person(perms, aff === undefined ? {} : { aff })
			return await send(app, LIVE_JOIN_PATH, { token, body: { online: true } })
		}
		const everywhere = [grant('notes.write')]
		const answer = await ask(everywhere, 'internal')
		expect(held.admitted(ticketIn(answer.body).grant)).toMatchObject({ room: 'online', name: null, external: false })
		expect((await ask([grant('notes.write', { type: 'workspace', value: 'w1' })], 'internal')).status).toBe(404)
		expect((await ask([grant('notes.read')], 'internal')).status).toBe(404)
		expect((await ask(everywhere, 'external')).status).toBe(404)
		expect((await ask(everywhere)).status).toBe(404)
	})

	test('is a 503 while the triggers in the database are not those of this release, as nothing would end the grant then', async () => {
		const bare = await pushDatabase('live-rows.test.ts, no triggers')
		const log = spyOn(console, 'error').mockImplementation(() => {})
		try {
			const app = serve(contract, { database: scoped(liveTables) })
			const env = environment({ ...frameworkEnvFor(app), [FABRIKA_LIVE_KEYS]: KEYS })
			const served = bootApp(app, { database: bare.database, environment: env, live: new FakeHub() })
			const { token } = await person(read, { aff: 'internal' })
			expect((await send(served, LIVE_JOIN_PATH, { token, body: NOTE })).status).toBe(503)
		} finally {
			log.mockRestore()
			await bare.close()
		}
	})

	test('is nobody else than a person, and 503 where there is no hub', async () => {
		const app = roomy(new FakeHub())
		expect((await send(app, LIVE_JOIN_PATH, { body: NOTE })).status).toBe(401)
		expect((await send(app, LIVE_JOIN_PATH, { token: await token('service', read), body: NOTE })).status).toBe(403)
		const { token: own } = await person(read)
		const log = spyOn(console, 'error').mockImplementation(() => {})
		try {
			expect((await send(roomy(null), LIVE_JOIN_PATH, { token: own, body: NOTE })).status).toBe(503)
		} finally {
			log.mockRestore()
		}
		// An application without rooms has no such address.
		expect((await send(booted(new FakeHub()), LIVE_JOIN_PATH, { token: own, body: NOTE })).status).toBe(404)
	})

	test('is nothing a hub hears of where the contract has none', () => {
		const hub = new FakeHub()
		booted(hub)
		expect(hub.rules).toBeNull()
	})

	test('is told to a hub in this process, and the page is told to say whether it is looked at', async () => {
		const hub = new FakeHub()
		roomy(hub)
		expect(hub.rules).toMatchObject({ rooms: { note: { on: 'workspace' } }, online: { action: 'notes.write' } })
		const env = environment({ [FABRIKA_LIVE_KEYS]: KEYS })
		const configOf = (artifact: ContractArtifact) => browserConfigs(artifact, env, { dsn: null, release: null }, []).get('web')
		expect(configOf(compileContract(contract, liveTables))).toMatchObject({ live: 'socket', looks: true })
		expect(configOf(compileContract(liveContract, liveTables))).toEqual({ dsn: null, release: null, environment: null, live: 'socket' })
	})
})

describe("the application's own rule for its people", () => {
	interface PeopleTable {
		id: string
		principal_id: string | null
		archived_at: string | null
	}
	const columns: TypedColumnList<{ people: PeopleTable }> = { people: { columns: ['id', 'principal_id', 'archived_at'], foreignKeys: [] } }
	const vocabulary = defineVocabulary({
		app: 'notes',
		dimensions: {},
		actions: { 'people.read': 'Read the staff' },
		roles: { staff: { grants: ['people.read'] } },
		realtime: true,
	})
	const tables = defineTables(vocabulary, columns)({ people: { scope: { app: 'the staff of the application' }, actions: { read: 'people.read' } } })
	const contract = defineApp(vocabulary, tables, {
		caller: { table: 'people', principal: 'principal_id', missing: 'No card.', refuse: [{ column: 'archived_at', not: null, message: 'Archived.' }] },
	}).contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }) }))
	const directory = mkdtempSync(join(tmpdir(), 'fabrika-live-'))
	afterAll(() => rmSync(directory, { recursive: true, force: true }))

	test('holds for their connection: whom it refuses opens none, renews none, and loses those they hold', async () => {
		mkdirSync(join(directory, 'migrations'))
		writeFileSync(
			join(directory, 'migrations', '20261224120000_people.sql'),
			`CREATE TABLE people (id TEXT PRIMARY KEY, principal_id TEXT, archived_at TEXT) STRICT;
INSERT INTO people VALUES ('1', 'present', NULL), ('2', 'archived', '2026-12-24');
`,
		)
		const staff = await testDatabase({ migrations: join(directory, 'migrations'), label: 'live-rows.test.ts' })
		try {
			const app = serve(contract, { database: scoped(tables) })
			const hub = new FakeHub()
			const running = bootApp(app, {
				database: staff.database,
				environment: environment({ ...frameworkEnvFor(app), [FABRIKA_LIVE_KEYS]: KEYS }),
				live: hub,
			})
			for (const [subject, admitted] of [['present', true], ['archived', false], ['unknown', false]] as const) {
				const { token } = await person([grant('people.read')], {}, subject)
				expect((await send(running, socket, { token })).status).toBe(admitted ? 204 : 403)
				expect((await send(running, LIVE_RENEW_PATH, { token, body: { connection: MINE } })).status).toBe(admitted ? 200 : 403)
			}
			expect(hub.opened.map(({ caller }) => caller.principal)).toEqual(['present'])
			expect(hub.renewed.map(({ caller }) => caller.principal)).toEqual(['present'])
			expect(hub.removed).toEqual(['archived', 'archived', 'unknown', 'unknown'])
			hub.away = true
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				expect((await send(running, socket, { token: (await person([grant('people.read')], {}, 'archived')).token })).status).toBe(403)
				expect(log.mock.calls).toEqual([[expect.stringMatching(/live_close_failed$/)]])
			} finally {
				log.mockRestore()
			}
		} finally {
			await staff.close()
		}
	})
})
