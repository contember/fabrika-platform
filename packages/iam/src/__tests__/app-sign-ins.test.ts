// `apps.signIns`: when somebody last signed in to an application and how many people did lately, naming nobody. The
// suite runs on SQLite and, with FABRIKA_TEST_POSTGRES_URL, on Postgres. Who may ask is in `user-admin.test.ts` and
// `admin-rpc-gates.test.ts`.

import { MAX_SIGN_IN_APPS } from '@fabrika/iam-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPostgresIamRepositories, type IamRepositories } from '../db'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { membershipFixture } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

const DAY = 24 * 60 * 60
const NOW = 1_800_000_000

interface Store {
	readonly db: SqlDatabase
	readonly repositories: IamRepositories
}

const uniqueApp = (base: string): string => `${base}-${crypto.randomUUID()}@prod`

/** A person who last signed in to `app` at `at`. */
async function signedIn(store: Store, app: string, at: number): Promise<string> {
	const name = crypto.randomUUID()
	const person = await store.repositories.principals.createUser(`sub-${name}`, `${name}@example.test`)
	await store.db.prepare('INSERT INTO app_sign_ins (app, principal_id, signed_in_at) VALUES (?, ?, ?)').bind(app, person.id, at).run()
	return person.id
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

function signInsSuite(label: string, open: () => Store) {
	describe(`apps.signIns (${label})`, () => {
		test('a sign-in exactly 30 or 90 days old still counts, and one a second older does not', async () => {
			const store = open()
			const app = uniqueApp('edges')
			for (const age of [90 * DAY + 1, 90 * DAY, 30 * DAY + 1, 30 * DAY, 10]) await signedIn(store, app, NOW - age)
			const old = uniqueApp('old')
			await signedIn(store, old, NOW - 90 * DAY - 1)
			const totals = await store.repositories.sessions.appSignInTotals(NOW)
			expect(totals.filter((row) => row.app === app || row.app === old).sort((a, b) => a.app.localeCompare(b.app))).toEqual([
				{ app, lastSignedInAt: NOW - 10, people30d: 2, people90d: 4 },
				{ app: old, lastSignedInAt: NOW - 90 * DAY - 1, people30d: 0, people90d: 0 },
			])
		})

		test('answers each named application once, in the order named, null and zeros where nobody signed in, and names no person', async () => {
			const store = open()
			const f = await membershipFixture(store.repositories)
			const [busy, quiet, unasked] = [uniqueApp('busy'), uniqueApp('quiet'), uniqueApp('unasked')]
			const latest = nowSeconds() - 60
			const people = [await signedIn(store, busy, latest), await signedIn(store, busy, nowSeconds() - 60 * DAY)]
			await signedIn(store, unasked, latest)
			const response = await f.adminRpc('apps.signIns', { apps: [quiet, busy, quiet] })
			expect(response.status).toBe(200)
			const body = await response.text()
			expect(JSON.parse(body)).toEqual({
				result: {
					items: [
						{ app: quiet, lastSignInAt: null, people30d: 0, people90d: 0 },
						{ app: busy, lastSignInAt: latest, people30d: 1, people90d: 2 },
					],
				},
			})
			for (const id of people) expect(body).not.toContain(id)
			expect(body).not.toContain('@example.test')
		})

		test("a person's session at the application is the sign-in: their IAM login is none, and a disabled person still counts", async () => {
			const store = open()
			const { principals, sessions } = store.repositories
			const app = uniqueApp('handoff')
			const name = crypto.randomUUID()
			const person = await principals.createUser(`sub-${name}`, `${name}@example.test`)
			const session = { principalId: person.id, authenticationMethod: 'password', expiresAt: nowSeconds() + 3600 } as const
			const mine = async () => (await sessions.appSignInTotals(nowSeconds())).filter((row) => row.app === app)
			const login = await sessions.createSession({ ...session, tokenHash: crypto.randomUUID() })
			expect(await mine()).toEqual([])
			for (let visit = 0; visit < 2; visit++) {
				await sessions.createSession({ ...session, tokenHash: crypto.randomUUID(), app, parentSessionId: login })
			}
			await principals.disablePrincipal(person.id)
			expect(await mine()).toMatchObject([{ people30d: 1, people90d: 1 }])
		})

		test('takes the most applications a call may name, more than D1 binds, and refuses one more or an empty id', async () => {
			const store = open()
			const f = await membershipFixture(store.repositories)
			const last = uniqueApp('last')
			await signedIn(store, last, nowSeconds())
			const apps = [...Array.from({ length: MAX_SIGN_IN_APPS - 1 }, (_, index) => `fleet-${index}@prod`), last]
			const full = await f.adminRpc('apps.signIns', { apps })
			expect(full.status).toBe(200)
			const { result }: { result: { items: { app: string; people30d: number }[] } } = await full.json()
			expect(result.items).toHaveLength(MAX_SIGN_IN_APPS)
			expect(result.items.at(-1)).toMatchObject({ app: last, people30d: 1 })
			expect((await f.adminRpc('apps.signIns', { apps: [...apps, 'one-more@prod'] })).status).toBe(400)
			expect((await f.adminRpc('apps.signIns', { apps: [''] })).status).toBe(400)
		})
	})
}

signInsSuite('SQLite', () => {
	const harness = createHarness()
	return { db: new TestSqlDatabase(harness.sqlite), repositories: harness.repositories }
})

if (!hasPostgres) {
	console.warn(`app-sign-ins.test.ts ${skipReason}`)
}

describe.skipIf(!hasPostgres)('on Postgres', () => {
	let fixture: PostgresFixture | null = null
	beforeAll(async () => {
		fixture = await createPostgres('iam_app_sign_ins')
	})
	afterAll(async () => {
		await fixture?.close()
	})
	signInsSuite('Postgres', () => {
		if (fixture === null) throw new Error('fixture')
		return { db: fixture.db, repositories: createPostgresIamRepositories(fixture.db) }
	})
})
