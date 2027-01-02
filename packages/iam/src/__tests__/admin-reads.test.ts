// What the console's calls of `/admin/rpc` cost on D1, where a statement run alone is a round trip, and that their batches
// answer as the same reads made one after another do, refusals included. Every count holds the whole request: the
// admission (one batch) and, for a caller who administers, the access record. The suite runs on SQLite, which stands in
// for D1, and, when FABRIKA_TEST_POSTGRES_URL is set, on Postgres, where `MintReadRepository` sends no batch.

import { IAM_APP_ID } from '@fabrika/iam-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { RoundTripDatabase } from '@fabrika/platform/testing'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createIamApp } from '../app'
import { createIamRepositories, type IamRepositories, MintReadRepository, type SqlDialect } from '../db'
import { prop } from '../json'
import { adminReadsEnv, type AdminReadsWorld, adminReadsWorld, adminRpcRequest, cliGrant, consoleToken } from './helpers/admin-reads'
import { CONSOLE_APP, createHarness, TestSqlDatabase } from './helpers/harness'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`admin-reads.test.ts: the Postgres half ${skipReason}`)

type Person = keyof AdminReadsWorld['people']

interface Cost {
	trips: number
	chain: number
}

interface Setup {
	db: RoundTripDatabase
	dialect: SqlDialect
	repositories: IamRepositories
	world: AdminReadsWorld
}

async function setUp(inner: SqlDatabase, dialect: SqlDialect): Promise<Setup> {
	const db = new RoundTripDatabase(inner)
	const repositories = createIamRepositories(db, {}, dialect)
	return { db, dialect, repositories, world: await adminReadsWorld(repositories, db) }
}

function items(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error('expected a list')
	return value
}

const actions = (permissions: unknown): unknown[] => items(permissions).map((entry) => prop(entry, 'action')).sort()

/** The role keys `appPeople.apps` offers at its first application. */
const offeredRoles = (body: unknown): unknown[] =>
	items(prop(items(prop(prop(body, 'result'), 'items'))[0], 'roles')).map((role) => prop(role, 'key')).sort()

function adminReadsSuite(setup: () => Setup): void {
	const send = async (repositories: IamRepositories, bearer: string, method: string, input: unknown) => {
		const { db, world } = setup()
		const audits = async () => Number((await db.prepare('SELECT COUNT(*) AS n FROM audit_events').first<{ n: number | string }>())?.n)
		const before = await audits()
		const { value, trips, chain } = await db.measure(async () => {
			const response = await createIamApp().fetch(adminRpcRequest(bearer, method, input), adminReadsEnv(repositories, world), { waitUntil() {} })
			const body: unknown = await response.json()
			return { status: response.status, body }
		})
		return { ...value, cost: { trips, chain }, audits: (await audits()) - before }
	}

	/** The answer of `method`, the same through the authority batches and through reads one after another, at `cost` on D1. */
	const callWith = async (bearer: string, method: string, input: unknown, cost: Cost) => {
		const { db, dialect, repositories } = setup()
		const oneByOne: IamRepositories = { ...repositories, mintReads: new MintReadRepository(db, 'postgres') }
		const batched = await send(repositories, bearer, method, input)
		const serial = await send(oneByOne, bearer, method, input)
		expect({ status: batched.status, body: batched.body, audits: batched.audits }).toEqual({
			status: serial.status,
			body: serial.body,
			audits: serial.audits,
		})
		if (dialect !== 'postgres') expect({ method, ...batched.cost }).toEqual({ method, ...cost })
		return { status: batched.status, body: batched.body }
	}
	const call = async (person: Person, method: string, input: unknown, cost: Cost) =>
		callWith(await consoleToken(setup().repositories, setup().world.people[person]), method, input, cost)
	const labelOf = async (person: Person): Promise<string> =>
		(await setup().repositories.principals.getPrincipalById(setup().world.people[person]))?.label ?? ''

	test('the applications whose people a person administers', async () => {
		const { apps } = setup().world
		const administered = async (person: Person, cost: Cost) => (await call(person, 'appPeople.apps', null, cost)).body
		const own = await administered('administrator', { trips: 4, chain: 3 })
		expect(own).toMatchObject({ result: { items: [{ app: apps.alpha, displayName: 'Alpha' }] } })
		// `publisher` grants what the administrator lacks, `guest` is a membership role; `held-policy` grants only what the
		// administrator holds, and is a policy, which the application did not declare.
		expect(offeredRoles(own)).toEqual(['Reader', 'administrator', 'owner', 'staff'])
		expect(await administered('everywhere', { trips: 4, chain: 3 })).toMatchObject({
			result: { items: [{ app: apps.alpha }, { app: apps.beta, displayName: null }, { app: apps.gamma, displayName: null }] },
		})
		for (const person of ['stranger', 'external'] as const) {
			expect(await administered(person, { trips: 4, chain: 3 })).toMatchObject({ result: { items: [] } })
		}
		expect(await administered('root', { trips: 5, chain: 4 })).toMatchObject({ result: { items: [] } })
		// A grant of every application counts at the platform's audiences only, so it administers no application's people.
		expect(await administered('crossActions', { trips: 4, chain: 3 })).toMatchObject({ result: { items: [] } })
		expect((await call('crossActions', 'appPeople.list', { app: apps.alpha }, { trips: 3, chain: 3 })).status).toBe(404)
		expect((await call('disabled', 'appPeople.apps', null, { trips: 1, chain: 1 })).status).toBe(403)
	})

	test("one application's people, and the one refusal of an application the person does not administer", async () => {
		const { apps } = setup().world
		const granted = { trips: 5, chain: 5 }
		expect((await call('administrator', 'appPeople.list', { app: apps.alpha }, granted)).status).toBe(200)
		expect((await call('administrator', 'appPeople.holders', { app: apps.alpha }, granted)).status).toBe(200)
		const refused = { trips: 3, chain: 3 }
		// An ended grant, a role without the action, an application without people, and one IAM forgot.
		const answers = []
		for (const app of [apps.beta, apps.gamma, apps.legacy, apps.forgotten]) {
			answers.push(await call('administrator', 'appPeople.list', { app }, refused))
		}
		expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404, 404])
		expect(new Set(answers.map((answer) => JSON.stringify(answer.body))).size).toBe(1)
	})

	test('one person, whatever they hold', async () => {
		const { apps, people, keys } = setup().world
		const cost = { trips: 7, chain: 3 }
		const holder = await call('root', 'principals.get', { principalId: people.holder }, cost)
		const grant = (app: string, roleKey: string, more: Record<string, unknown>) => expect.objectContaining({ app, roleKey, ...more })
		expect(holder.body).toMatchObject({
			result: {
				id: people.holder,
				management: { account: true },
				grants: expect.arrayContaining([
					grant(apps.alpha, 'staff', { dangling: false, roleName: 'Staff', grantedByLabel: await labelOf('root') }),
					grant(apps.alpha, 'removed-since', { dangling: true, roleName: null, grantedByLabel: await labelOf('bootstrap') }),
					grant(apps.alpha, 'beta-only', { dangling: true, roleName: null }),
					grant(apps.beta, 'Reader', { dangling: false, roleName: 'Reader' }),
					grant(apps.gamma, 'admin', { dangling: false, grantedByLabel: null }),
				]),
			},
		})
		for (const principalId of [...Object.values(people), ...keys]) {
			expect((await call('root', 'principals.get', { principalId }, cost)).status).toBe(200)
		}
		expect((await call('root', 'principals.get', { principalId: 'nobody' }, cost)).status).toBe(404)
		expect((await call('stranger', 'principals.get', { principalId: people.holder }, { trips: 1, chain: 1 })).status).toBe(403)
	})

	test('a grant of every application counts at the platform audiences, and at no application', async () => {
		const { apps, people } = setup().world
		const access = async (principalId: string) => {
			const { body } = await call('root', 'principals.get', { principalId }, { trips: 7, chain: 3 })
			return new Map(items(prop(prop(body, 'result'), 'access')).map((entry) => [prop(entry, 'app'), actions(prop(entry, 'permissions'))]))
		}
		const named = await access(people.crossActions)
		expect(named.get(apps.alpha)).toEqual(['notes.read'])
		expect(named.get(CONSOLE_APP)).toEqual(['people.list', 'people.manage'])
		const admin = await access(people.crossApp)
		expect(admin.get(apps.alpha)).toEqual(['notes.own', 'notes.read', 'notes.write'])
		expect(admin.get(IAM_APP_ID)).toEqual(['*'])
	})

	test('a user administrator manages the person whose every live grant is theirs to give, and nobody else', async () => {
		const { people, keys } = setup().world
		const canManage = async (principalId: string) => (await call('manager', 'principals.get', { principalId }, { trips: 7, chain: 3 })).body
		// `lapsed` held a grant elsewhere, which has ended.
		for (const principalId of [people.ordinary, people.lapsed]) {
			expect(await canManage(principalId)).toMatchObject({ result: { management: { account: true } } })
		}
		for (const principalId of [people.holder, people.crossApp, people.root, people.bootstrap, keys[0] ?? '']) {
			expect(await canManage(principalId)).toMatchObject({ result: { management: { account: false } } })
		}
	})

	test('the API keys, with the grants whose role is gone', async () => {
		const { keys, people, workload } = setup().world
		const list = await call('root', 'apiKeys.list', {}, { trips: 5, chain: 4 })
		const marked = [
			expect.objectContaining({ roleKey: 'staff', dangling: false }),
			expect.objectContaining({ roleKey: 'removed-since', dangling: true }),
		]
		// Another application's role of that name does not make it known here.
		const elsewhere = expect.objectContaining({ roleKey: 'beta-only', dangling: true })
		expect(list.body).toMatchObject({
			result: {
				items: expect.arrayContaining(
					keys.slice(0, 4).map((principalId, index) =>
						expect.objectContaining({ principalId, grants: expect.arrayContaining(index === 0 ? [...marked, elsewhere] : marked) })
					),
				),
			},
		})
		const cost = { trips: 5, chain: 3 }
		const one = await call('root', 'apiKeys.get', { principalId: keys[0] }, cost)
		expect(one.body).toMatchObject({
			result: { grants: expect.arrayContaining([expect.objectContaining({ roleKey: 'staff', grantedByLabel: await labelOf('root') }), elsewhere]) },
		})
		// A workload and a person are no API key.
		for (const principalId of [workload, people.holder, 'nobody']) {
			expect((await call('root', 'apiKeys.get', { principalId }, cost)).status).toBe(404)
		}
		expect((await call('manager', 'apiKeys.list', {}, { trips: 2, chain: 2 })).status).toBe(403)
	})

	test('the open grant requests, with the people they name', async () => {
		const { apps, people } = setup().world
		const all = await call('root', 'grantRequests.list', {}, { trips: 3, chain: 3 })
		const request = async (app: string, holder: Person, requester: Person) =>
			expect.objectContaining({
				app,
				principalId: people[holder],
				principalLabel: await labelOf(holder),
				requestedBy: people[requester],
				requestedByLabel: await labelOf(requester),
			})
		expect(all.body).toMatchObject({
			result: {
				items: expect.arrayContaining([
					await request(apps.alpha, 'holder', 'root'),
					await request(apps.beta, 'holder', 'administrator'),
					await request(apps.legacy, 'ordinary', 'root'),
				]),
			},
		})
		const managed = await call('manager', 'grantRequests.list', {}, { trips: 3, chain: 3 })
		expect(JSON.stringify(managed.body)).toContain(apps.alpha)
		expect(JSON.stringify(managed.body)).not.toContain(apps.beta)
		const own = await call('administrator', 'grantRequests.list', {}, { trips: 2, chain: 2 })
		expect(JSON.stringify(own.body)).toContain(people.administrator)
		expect(JSON.stringify(own.body)).not.toContain(`"requestedBy":"${people.root}"`)
	})

	test('the applications, the external ones and one declared schema', async () => {
		const { apps, externalApps } = setup().world
		const directory = await call('root', 'apps.list', null, { trips: 3, chain: 3 })
		expect(directory.body).toMatchObject({
			result: {
				items: expect.arrayContaining([
					{ id: apps.alpha, displayName: 'Alpha', installation: false, externalApplication: false },
					{ id: apps.legacy, displayName: null, installation: false, externalApplication: false },
					{ id: externalApps[0], displayName: 'Tool', installation: false, externalApplication: true },
				]),
			},
		})
		expect(JSON.stringify(directory.body)).not.toContain(apps.forgotten)
		const one = { trips: 3, chain: 3 }
		const tool = { app: externalApps[0], name: 'Tool', roles: [{ key: 'boss', name: 'Boss' }, { key: 'user', name: 'User' }], clients: [{}, {}] }
		const wiki = { app: externalApps[1], name: null, roles: null, clients: [{}, {}] }
		expect((await call('root', 'externalApps.list', null, one)).body).toMatchObject({
			result: { items: [expect.objectContaining({ app: externalApps[0] }), expect.objectContaining({ app: externalApps[1] })] },
		})
		expect((await call('root', 'externalApps.get', { app: externalApps[0] }, one)).body).toMatchObject({ result: tool })
		expect((await call('root', 'externalApps.get', { app: externalApps[1] }, one)).body).toMatchObject({ result: wiki })
		expect((await call('root', 'externalApps.get', { app: 'unknown' }, one)).status).toBe(404)
		expect((await call('root', 'apps.getSchema', { app: apps.alpha }, { trips: 13, chain: 4 })).status).toBe(200)
		expect((await call('root', 'apps.getSchema', { app: apps.forgotten }, one)).status).toBe(404)
	})

	test("a person's sign-ins, and none for a principal IAM does not know", async () => {
		const { people } = setup().world
		await consoleToken(setup().repositories, people.holder)
		expect((await call('root', 'sessions.list', { principalId: people.holder }, { trips: 4, chain: 3 })).status).toBe(200)
		expect((await call('root', 'sessions.list', { principalId: 'nobody' }, { trips: 4, chain: 3 })).status).toBe(404)
	})

	test("the command-line client's grant is admitted in one batch, and judged live at every request", async () => {
		const { db, repositories, world } = setup()
		const { bearer, grantId, sessionId } = await cliGrant(repositories, world.people.root)
		expect((await callWith(bearer, 'me', null, { trips: 2, chain: 2 })).status).toBe(200)
		expect((await callWith(bearer, 'apiKeys.list', {}, { trips: 5, chain: 4 })).status).toBe(200)

		const refused = { trips: 1, chain: 1 }
		const weak = await cliGrant(repositories, world.people.manager)
		expect((await callWith(weak.bearer, 'me', null, refused)).status).toBe(403)
		const set = (table: 'sessions' | 'oauth_grants', id: string, revokedAt: number | null) =>
			db.prepare(`UPDATE ${table} SET revoked_at = ? WHERE id = ?`).bind(revokedAt, id).run()
		for (const [table, id] of [['sessions', sessionId], ['oauth_grants', grantId]] as const) {
			await set(table, id, 1)
			expect((await callWith(bearer, 'me', null, refused)).status).toBe(401)
			await set(table, id, null)
		}
		// A password login has no end of its own to check, so its row's `expires_at` alone ends the grant with it.
		const expire = (at: number) => db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').bind(at, sessionId).run()
		await expire(Math.floor(Date.now() / 1000) - 1)
		expect((await callWith(bearer, 'me', null, refused)).status).toBe(401)
		await expire(Math.floor(Date.now() / 1000) + 3600)
		expect((await callWith(bearer, 'me', null, { trips: 2, chain: 2 })).status).toBe(200)
		await repositories.principals.disablePrincipal(world.people.root)
		expect((await callWith(bearer, 'me', null, refused)).status).toBe(401)
	})
}

describe("the console's reads on SQLite, which stands in for D1", () => {
	let setup: Setup
	beforeAll(async () => {
		setup = await setUp(new TestSqlDatabase(createHarness().sqlite), 'sqlite')
	})
	adminReadsSuite(() => setup)
})

describe.skipIf(!hasPostgres)("the console's reads on Postgres", () => {
	let fixture: PostgresFixture
	let setup: Setup
	beforeAll(async () => {
		fixture = await createPostgres('admin_reads', { max: 4 })
		setup = await setUp(fixture.db, 'postgres')
	})
	afterAll(() => fixture.close())
	adminReadsSuite(() => setup)
})
