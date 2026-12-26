// An action held through a relation only (ADR-0103) in the framework: a row gives it to the person it names under every
// access form, a token that carries it any other way is refused by the framework itself before a statement runs, a job
// alone reads across the rows, and the capability mint keeps the rule on its own. On SQLite and on Postgres.

import { createClient, type RpcFetch } from '@fabrika/app/client'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { type AccessTokenClaims, buildAccessClaims, type PermissionEntry, type Scope } from '@fabrika/auth-core'
import { type Database, scoped } from '@fabrika/db'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { CapabilityRefusedError, createCapabilityIssuer, RequestFrame } from '../implement/capability'
import { endpointAccessKit } from '../testing/endpoint-access'
import { policyIsolationKit } from '../testing/policy-isolation'
import { APP_ID, bootApp, echoAssets, errorType, grant, ISSUER, resultOf, send, sign } from './fixtures/implement/harness'
import { contract } from './fixtures/relation-only/fabrika.contract'
import { mailroom } from './fixtures/relation-only/src/app'
import { app } from './fixtures/relation-only/src/app-kit'
import { tables } from './fixtures/relation-only/src/db/tables'
import { seen } from './fixtures/relation-only/src/sync'

const EVA = 'user:eva'
const P1: Scope = { type: 'project', value: 'p1' }
const OWN: Scope = { type: 'mailbox', value: 'm-eva' }

const label = 'relation-actions.test.ts'
const postgres = await postgresDatabase({ migrations: new URL('./fixtures/relation-only/db/migrations-postgres/', import.meta.url), label })
afterAll(() => postgres?.close())

interface Fresh {
	readonly database: Database
	close(): Promise<void>
}

const drivers: readonly { readonly name: string; readonly enabled: boolean; readonly open: () => Promise<Fresh> }[] = [
	{
		name: 'SQLite',
		enabled: true,
		open: () => testDatabase({ migrations: new URL('./fixtures/relation-only/db/migrations/', import.meta.url), label }),
	},
	{
		name: 'Postgres',
		enabled: postgres !== null,
		open() {
			if (postgres === null) throw new Error('no Postgres')
			return Promise.resolve({ database: postgres.database, close: () => Promise.resolve() })
		},
	},
]

/** What signs a token of `eva`: an IAM that may not know the rule, so it carries whatever `permissions` name. */
function tokenOf(permissions: PermissionEntry[], claims: Partial<Parameters<typeof buildAccessClaims>[0]> = {}): Promise<string> {
	const now = Math.floor(Date.now() / 1000)
	const signed: AccessTokenClaims = buildAccessClaims({
		iss: ISSUER,
		app: APP_ID,
		subject: EVA,
		type: 'user',
		label: 'eva@example.test',
		email: 'eva@example.test',
		permissions,
		issuedAt: now - 10,
		expiresAt: now + 300,
		...claims,
	})
	return sign(signed)
}

/** Asks for the action in a project, above the mailbox the relation lies at: only a grant could open it. */
const ABOVE = '/api/mail.inProject'

/** Every endpoint of the fixture whose action is held through a relation only, with an input its owner is answered on. */
const PRIVATE: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	'/api/mail.boxes': {},
	[ABOVE]: { id: 'p1' },
	'/api/mail.messages': { id: 'm-eva' },
	'/api/mail.draft': { id: 'm-eva', subject: 'hello' },
	'/api/mail.dashboard': {},
}

/** How a token could carry the actions outside a relation, each beside the relation the person does hold. */
const relation = [grant('mail.read', { type: '~rel', value: 'owner' }), grant('mail.write', { type: '~rel', value: 'owner' })]
const STRAY: Readonly<Record<string, readonly PermissionEntry[]>> = {
	'a global grant': [grant('mail.read'), grant('mail.write')],
	'a grant in the own mailbox': [grant('mail.read', OWN), grant('mail.write', OWN)],
	'a grant in the project of the mailbox': [grant('mail.read', P1), grant('mail.write', P1)],
	'a pattern over its area': [grant('mail.*')],
	'the pattern of an administrator': [grant('*')],
	'a grant beside the relation that gives it': [...relation, grant('mail.read'), grant('mail.write')],
}

for (const driver of drivers) {
	describe.skipIf(!driver.enabled)(`an action held through a relation only, on ${driver.name}`, () => {
		let fresh: Fresh

		beforeEach(async () => {
			fresh = await driver.open()
		})

		afterEach(async () => {
			await fresh.close()
		})

		function world() {
			const kit = testKit(mailroom(), { database: fresh.database })
			const mail = (caller: Parameters<typeof kit.browser>[0]) => createClient(contract, 'api', { fetch: kit.browser(caller) }).mail
			return { kit, mail }
		}

		test('the row that names the person gives it, under every access form, and gives no one else anything', async () => {
			const { kit, mail } = world()
			const eva = mail(kit.testCaller([{ role: 'member' }], { id: EVA }))
			expect(await eva.boxes()).toEqual({ ids: ['m-eva', 'm-eva-2'] })
			expect(await eva.messages({ id: 'm-eva' })).toEqual({ ids: ['for eva'] })
			expect((await eva.dashboard()).ids).toEqual(['m-eva', 'm-eva-2'])
			await expect(eva.messages({ id: 'm-klara' })).rejects.toMatchObject({ httpStatus: 404 })
			await expect(eva.draft({ id: 'm-klara', subject: 'not mine' })).rejects.toMatchObject({ httpStatus: 404 })
			const { id } = await eva.draft({ id: 'm-eva-2', subject: 'mine' })
			expect(id).not.toBe('')
			expect(await eva.messages({ id: 'm-eva-2' })).toEqual({ ids: ['mine'] })
			const nobody = mail(kit.testCaller([{ role: 'member' }], { id: 'user:nobody' }))
			expect(await nobody.boxes()).toEqual({ ids: [] })
			await expect(nobody.messages({ id: 'm-eva' })).rejects.toMatchObject({ httpStatus: 404 })
		})

		test("a member role gives it inside its own project only, and a person's own key carries no more than the person", async () => {
			const { kit } = world()
			const role = { role: 'reader', scope: kit.scope('project', 'p1') } as const
			for (const via of ['session', 'key'] as const) {
				const caller = kit.testCaller([role], { id: EVA, via })
				// A script: no page, no cookie, the person's `px_` key as a bearer.
				const keyed: RpcFetch = (input, init) => {
					const headers = new Headers(init?.headers)
					headers.set('authorization', `Bearer ${caller.key}`)
					return kit.fetch(input, { ...init, headers })
				}
				const reader = createClient(contract, 'api', { fetch: via === 'key' ? keyed : kit.browser(caller) }).mail
				expect(await reader.boxes()).toEqual({ ids: ['m-eva'] })
				await expect(reader.messages({ id: 'm-eva-2' })).rejects.toMatchObject({ httpStatus: 404 })
				await expect(reader.draft({ id: 'm-eva', subject: 'no' })).rejects.toMatchObject({ httpStatus: 403 })
			}
		})

		test('only a job reads across the rows: it runs without a person', async () => {
			const { kit } = world()
			seen.boxes = []
			expect(await kit.runJob('sync')).toMatchObject({ status: 'succeeded' })
			expect(seen.boxes).toEqual(['m-eva', 'm-eva-2', 'm-klara'])
		})

		test('the framework answers a token of the relation alone, as IAM signs one', async () => {
			const served = bootApp(mailroom(), { database: fresh.database })
			const token = await tokenOf([...relation, grant('work.read')])
			for (const [path, body] of Object.entries(PRIVATE)) {
				const sent = await send(served, path, { token, body })
				expect({ path, status: sent.status }).toEqual({ path, status: path === ABOVE ? 403 : 200 })
			}
			expect(resultOf(await send(served, '/api/mail.boxes', { token, body: {} }))).toEqual({ ids: ['m-eva', 'm-eva-2'] })
		})

		test('ctx.holds says no to it for a relation and for a grant alike, and yes to an ordinary action beside either', async () => {
			const served = bootApp(mailroom(), { database: fresh.database })
			for (const permissions of [[...relation, grant('work.read')], [grant('*')], [grant('mail.*'), grant('work.read')]]) {
				const sent = await send(served, '/api/mail.held', { token: await tokenOf(permissions), body: {} })
				expect(resultOf(sent)).toEqual({ held: ['work.read'] })
			}
		})
	})
}

/** A database whose every statement fails: an answer over it that is no 500 read nothing. */
async function closedDatabase(): Promise<Database> {
	const closed = await testDatabase({ migrations: new URL('./fixtures/relation-only/db/migrations/', import.meta.url), label })
	await closed.close()
	return closed.database
}

describe('a token that carries the action outside a relation, from an IAM that does not know the rule', () => {
	test('the endpoints below do reach the database when the token is in order', async () => {
		const served = bootApp(mailroom(), { database: await closedDatabase() })
		const token = await tokenOf([...relation, grant('work.read')])
		for (const [path, body] of Object.entries(PRIVATE)) {
			expect({ path, status: (await send(served, path, { token, body })).status }).toEqual({ path, status: path === ABOVE ? 403 : 500 })
		}
	})

	for (const [stray, permissions] of Object.entries(STRAY)) {
		test(`${stray}: 403 relation_only from every endpoint of it, and no statement`, async () => {
			const served = bootApp(mailroom(), { database: await closedDatabase() })
			const callers: Readonly<Record<string, string>> = {
				'a person': await tokenOf([...permissions, grant('work.read')]),
				'a service account': await tokenOf([...permissions, grant('work.read')], { subject: 'service:script', type: 'service', email: undefined }),
			}
			for (const [caller, token] of Object.entries(callers)) {
				for (const [path, body] of Object.entries(PRIVATE)) {
					const sent = await send(served, path, { token, body })
					expect({ caller, path, status: sent.status, type: errorType(sent) }).toEqual({ caller, path, status: 403, type: 'relation_only' })
				}
			}
		})
	}
})

test('the caller document lists it under the relation alone, never for the application or in a scope, whatever the token carries', async () => {
	const withPage = app.contract((c) => ({ health: c.health('/healthz'), web: c.spa('/app', { dir: 'dist/app', access: { member: true } }) }))
	const served = bootApp(serve(withPage, { database: scoped(tables) }), { database: await closedDatabase(), assets: echoAssets })
	const sent = await send(served, '/app/__fabrika-me.json', { token: await tokenOf([...relation, grant('*'), grant('mail.*', P1)]) })
	expect(sent.body).toMatchObject({
		actions: { app: ['work.read'], scopes: [{ type: '~rel', value: 'owner', actions: ['mail.read', 'mail.write'] }] },
	})
})

describe('the capability mint keeps the rule on its own', () => {
	const { mint } = createCapabilityIssuer(['mail.read'])
	const none = new Map<string, string>()
	const at = [{ dimension: 'project', values: ['p1'] }]
	const owner = [{ relation: 'owner', inside: null }]
	const direct: Readonly<Record<string, (frame: RequestFrame, action: string) => unknown>> = {
		'every row': (frame, action) => mint.within(frame, 'mailbox', action, EVA, 'all'),
		'every row beside a relation': (frame, action) => mint.within(frame, 'mailbox', action, EVA, 'all', [], [], owner),
		'a value': (frame, action) => mint.within(frame, 'mailbox', action, EVA, ['m-eva'], [], [], owner),
		'a container': (frame, action) => mint.within(frame, 'mailbox', action, EVA, [], at, [], owner),
		'a dimension inside it': (frame, action) =>
			mint.within(frame, 'project', action, EVA, [], [], [{ dimension: 'mailbox', values: ['m-eva'] }], owner),
		'a node a member reveals': (frame, action) => mint.within(frame, 'mailbox', action, EVA, [], [], [], owner, at),
		'one row without a relation': (frame, action) => mint.ref(frame, 'mailbox', action, EVA, 'm-eva', none),
		'one row a path reaches too': (frame, action) => mint.ref(frame, 'mailbox', action, EVA, 'm-eva', none, owner, [], at),
		'the application': (frame, action) => mint.app(frame, action, EVA),
		'any of several actions': (frame, action) => mint.anyOf(frame, ['work.read', action], EVA),
		'a public procedure': (frame, action) => mint.publicApp(frame, action, EVA),
	}

	for (const [what, minted] of Object.entries(direct)) {
		test(`${what}: refused to a request, given to a job and for an ordinary action`, () => {
			expect(() => minted(new RequestFrame('request'), 'mail.read')).toThrow(CapabilityRefusedError)
			expect(() => minted(new RequestFrame('request'), 'mail.read')).toThrow('is held through a relation only')
			minted(new RequestFrame('attempt', { fence: { job: 'sync', holder: 'attempt', generation: 1 } }), 'mail.read')
			minted(new RequestFrame('request'), 'work.read')
		})
	}

	test('through its relation alone it is given', () => {
		const frame = new RequestFrame('request')
		expect(mint.ref(frame, 'mailbox', 'mail.read', EVA, 'm-eva', none, owner).action).toBe('mail.read')
		expect(mint.within(frame, 'mailbox', 'mail.read', EVA, [], [], [], owner).action).toBe('mail.read')
	})
})

describe('the test kit', () => {
	test('refuses a grant of it, as IAM refuses the write, and says what gives it', async () => {
		const kit = testKit(mailroom(), { database: await closedDatabase() })
		for (const scope of [undefined, kit.scope('mailbox', 'm-eva')]) {
			expect(() => kit.testCaller([{ action: 'mail.read', ...(scope === undefined ? {} : { scope }) }])).toThrow(
				"'mail.read' is held through a relation only, so IAM grants it to nobody: give the caller a role that holds it under via",
			)
		}
		expect(() => kit.testCaller([{ action: 'work.read' }])).not.toThrow()
	})
})

// Each generated case holds one action in one scope, so its kit boots the application as if the action were ordinary.
describe.skipIf(postgres === null)('the generated isolation cases', () => {
	if (postgres === null) return

	test('of a table it guards: a caller of one mailbox reaches no row of another', async () => {
		const mailboxes = policyIsolationKit(contract, tables, 'mailboxes', postgres)
		expect([(await mailboxes.get('own')).status, (await mailboxes.get('other')).status]).toEqual([200, 404])
		expect(await mailboxes.list()).toEqual({ status: 200, rows: ['own'] })
		const messages = policyIsolationKit(contract, tables, 'messages', postgres)
		expect([(await messages.insert('own')).status, (await messages.insert('other')).status]).toEqual([200, 403])
	})

	test('of an endpoint of it: denied, nothing leaked and the own object answered', async () => {
		const access = endpointAccessKit(mailroom(), tables, postgres)
		expect(await access.denied('api.mail.messages', {})).toEqual({ status: 404 })
		expect(await access.leaked('api.mail.messages', {})).toEqual({ answered: true, leaked: [] })
		expect(await access.leaked('api.mail.boxes', {})).toEqual({ answered: true, leaked: [] })
		expect(await access.own('api.mail.draft', { subject: 'hello' })).toEqual({ status: 200 })
		expect(await access.capability('api.mail.dashboard', 'mine', {})).toEqual({ status: 403 })
	})
})
