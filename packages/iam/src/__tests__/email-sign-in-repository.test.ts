// The attempts to sign in by mail, on both engines: one row is spent once whichever proof reaches it first, a code is
// counted before anything is compared, a new request ends its own browser's earlier ones and nobody else's, and an
// attempt that names nobody is never spent. The races run over a pool of connections on Postgres; SQLite, like D1,
// serializes its writers, so there the same calls prove the guards of the statements.
//
// Postgres runs when FABRIKA_TEST_POSTGRES_URL is set and skips cleanly otherwise.

import { uuidv7 } from '@fabrika/platform'
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { createPostgresIamRepositories, type IamRepositories } from '../db'
import { isOpenAttempt, type NewEmailSignInAttempt } from '../repositories/email-sign-in'
import { unixNow } from '../repositories/sql'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`email-sign-in-repository.test.ts ${skipReason}`)
}

let postgres: PostgresFixture | null = null

beforeAll(async () => {
	if (hasPostgres) postgres = await createPostgres('iam_email_attempts', { max: 8 })
})

afterAll(async () => {
	await postgres?.close()
})

const engines: { name: string; repositories: () => IamRepositories; skip: boolean }[] = [
	{ name: 'SQLite', repositories: () => createHarness().repositories, skip: false },
	{
		name: 'Postgres',
		repositories: () => {
			if (postgres === null) throw new Error('postgres')
			return createPostgresIamRepositories(postgres.db)
		},
		skip: !hasPostgres,
	},
]

let seq = 0

function attempt(overrides: Partial<NewEmailSignInAttempt> = {}): NewEmailSignInAttempt {
	const id = uuidv7()
	return {
		id,
		emailHash: `address-${id}`,
		tokenHash: `token-${id}`,
		browserHash: `browser-${id}`,
		app: 'notes',
		returnUrl: 'https://notes.example.test/today',
		locale: 'cs',
		clientLabel: 'Firefox, Linux',
		ephemeral: false,
		expiresAt: unixNow() + 900,
		...overrides,
	}
}

for (const engine of engines) {
	describe.skipIf(engine.skip)(`attempts to sign in by mail (${engine.name})`, () => {
		async function fixture() {
			const repositories = engine.repositories()
			seq += 1
			const person = await repositories.principals.createUser(`mail-sub-${seq}`, `mail-${seq}@example.test`)
			/** An attempt whose person the background work found. */
			const bound = async (overrides: Partial<NewEmailSignInAttempt> = {}) => {
				const input = attempt(overrides)
				await repositories.emailSignIn.open(input)
				expect(await repositories.emailSignIn.bindPrincipal(input.id, person.id)).toBe(true)
				return input
			}
			return { attempts: repositories.emailSignIn, repositories, person, bound }
		}

		test('the link and the code spend one row, and one of them wins', async () => {
			const { attempts, bound } = await fixture()
			for (let round = 0; round < 5; round += 1) {
				const { id, tokenHash } = await bound()
				const outcomes = await Promise.all(Array.from({ length: 12 }, (_, n) => attempts.consume(id, n % 2 === 0 ? 'link' : 'code')))
				expect(outcomes.filter((won) => won)).toHaveLength(1)
				const row = await attempts.findByToken(tokenHash)
				expect(row?.consumed_by).toBe(outcomes.indexOf(true) % 2 === 0 ? 'link' : 'code')
				expect(row?.consumed_at).not.toBeNull()
				expect(await attempts.consume(id, 'link')).toBe(false)
			}
		})

		test('an attempt that names nobody, or whose time passed, is never spent', async () => {
			const { attempts, bound } = await fixture()
			const unknown = attempt()
			await attempts.open(unknown)
			expect(await attempts.consume(unknown.id, 'link')).toBe(false)
			expect(await attempts.consume(unknown.id, 'code')).toBe(false)

			const late = await bound({ expiresAt: unixNow() + 60 })
			setSystemTime(Date.now() + 61_000)
			try {
				expect(await attempts.consume(late.id, 'link')).toBe(false)
			} finally {
				setSystemTime()
			}
			// Reading it still says whose it was, so the page can offer a new link.
			expect((await attempts.findByToken(late.tokenHash))?.principal_id).not.toBeNull()
		})

		test('every code reads its own count, however many arrive at once', async () => {
			const { attempts, bound } = await fixture()
			const { browserHash } = await bound()
			const counts = (await Promise.all(Array.from({ length: 16 }, () => attempts.spendCodeAttempt(browserHash)))).map((row) => row?.code_attempts ?? 0)
			expect(counts.sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, n) => n + 1))
		})

		test('a code reaches only the browser that asked, its newest attempt, while that one is open', async () => {
			const { attempts, bound } = await fixture()
			const first = await bound()
			expect(await attempts.spendCodeAttempt('another browser')).toBeNull()
			const second = await bound({ browserHash: first.browserHash })
			expect((await attempts.spendCodeAttempt(first.browserHash))?.id).toBe(second.id)
			expect(await attempts.consume(second.id, 'code')).toBe(true)
			// The spent one does not hand the browser back to the attempt it replaced.
			expect(await attempts.spendCodeAttempt(first.browserHash)).toBeNull()
		})

		test('a new request ends the earlier attempts of its own browser and leaves another browser alone', async () => {
			const { attempts, bound } = await fixture()
			const earlier = await bound({ emailHash: 'one address' })
			const elsewhere = await bound({ emailHash: 'one address' })
			await attempts.open(attempt({ emailHash: 'one address', browserHash: earlier.browserHash }))
			expect(await attempts.consume(earlier.id, 'link')).toBe(false)
			expect(await attempts.consume(elsewhere.id, 'link')).toBe(true)
		})

		test('requests of one browser at once leave one attempt open', async () => {
			const { attempts, person } = await fixture()
			for (let round = 0; round < 5; round += 1) {
				const browserHash = `one browser ${uuidv7()}`
				const requests = Array.from({ length: 8 }, () => attempt({ browserHash }))
				await Promise.all(requests.map((request) => attempts.open(request)))
				const open = await Promise.all(requests.map((request) => attempts.bindPrincipal(request.id, person.id)))
				expect(open.filter((bound) => bound)).toHaveLength(1)
			}
		})

		test('a person is named once, and never on an attempt that already ended', async () => {
			const { attempts, repositories, person, bound } = await fixture()
			const other = await repositories.principals.createUser(`mail-other-${seq}`, `mail-other-${seq}@example.test`)
			const { id, tokenHash } = await bound()
			expect(await attempts.bindPrincipal(id, other.id)).toBe(false)
			expect((await attempts.findByToken(tokenHash))?.principal_id).toBe(person.id)

			const replaced = attempt()
			await attempts.open(replaced)
			await attempts.open(attempt({ browserHash: replaced.browserHash }))
			expect(await attempts.bindPrincipal(replaced.id, person.id)).toBe(false)
		})

		test('ending a person’s attempts ends the open ones, the one just spent, and nobody else’s', async () => {
			const { attempts, repositories, person, bound } = await fixture()
			const open = await bound()
			const spent = await bound()
			expect(await attempts.consume(spent.id, 'link')).toBe(true)
			// Its login has been open or refused for long, so there is nothing to end.
			const past = await bound()
			setSystemTime(Date.now() - 16 * 60_000)
			try {
				expect(await attempts.consume(past.id, 'link')).toBe(true)
			} finally {
				setSystemTime()
			}
			const other = await repositories.principals.createUser(`mail-kept-${seq}`, `mail-kept-${seq}@example.test`)
			const kept = attempt({ emailHash: 'their address' })
			await attempts.open(kept)
			await attempts.bindPrincipal(kept.id, other.id)
			// Asked for before the change and not named yet: naming it afterwards must fail, so its mail is never sent.
			const unnamed = attempt({ emailHash: 'their address' })
			await attempts.open(unnamed)
			const stranger = attempt()
			await attempts.open(stranger)

			expect((await repositories.audit.writer.run([attempts.endForPrincipalChange(person.id, 'their address')], undefined)).length).toBe(3)
			expect(await attempts.consume(open.id, 'link')).toBe(false)
			const stands = async (id: string) => {
				const row = await attempts.findByToken(id)
				return row !== null && row.expires_at > row.created_at
			}
			expect([await stands(spent.tokenHash), await stands(past.tokenHash)]).toEqual([false, true])
			expect(await attempts.bindPrincipal(unnamed.id, person.id)).toBe(false)
			expect(await attempts.bindPrincipal(stranger.id, other.id)).toBe(true)
			expect(await attempts.consume(kept.id, 'link')).toBe(true)
		})

		test('a use already under way when the attempt ends is refused, whatever time it read', async () => {
			const { attempts, repositories, person, bound } = await fixture()
			// The end arrives while the attempt is open, and after its fifteen minutes passed.
			for (const later of [5_000, 901_000]) {
				const before = Date.now()
				try {
					const revoked = await bound()
					setSystemTime(before + later)
					await repositories.audit.writer.run([attempts.endForPrincipalChange(person.id, null)], undefined)
					setSystemTime(before)
					const replaced = await bound()
					setSystemTime(before + later)
					await attempts.open(attempt({ browserHash: replaced.browserHash }))
					// A clock read before the end, a write that arrives after it.
					setSystemTime(before)
					expect(await attempts.consume(revoked.id, 'link')).toBe(false)
					expect(await attempts.consume(replaced.id, 'link')).toBe(false)
				} finally {
					setSystemTime()
				}
			}
		})

		test('an ended attempt stays ended for a server whose clock runs behind the one that opened it', async () => {
			const { attempts, repositories, person, bound } = await fixture()
			const revoked = await bound()
			await repositories.audit.writer.run([attempts.endForPrincipalChange(person.id, null)], undefined)
			const replaced = await bound()
			const unnamed = attempt({ browserHash: replaced.browserHash })
			await attempts.open(unnamed)
			await repositories.audit.writer.run([attempts.endForPrincipalChange(person.id, unnamed.emailHash)], undefined)
			try {
				setSystemTime(Date.now() - 5_000)
				expect(await attempts.consume(revoked.id, 'link')).toBe(false)
				expect(await attempts.consume(replaced.id, 'link')).toBe(false)
				expect(await attempts.bindPrincipal(unnamed.id, person.id)).toBe(false)
				expect(await attempts.spendCodeAttempt(replaced.browserHash)).toBeNull()
				for (const { tokenHash } of [revoked, replaced, unnamed]) {
					const row = await attempts.findByToken(tokenHash)
					expect(row !== null && isOpenAttempt(row, unixNow())).toBe(false)
				}
			} finally {
				setSystemTime()
			}
		})

		test('erasing a person takes their attempts along', async () => {
			const { attempts, repositories, person, bound } = await fixture()
			const { tokenHash } = await bound()
			expect(await repositories.principals.disablePrincipal(person.id)).toBe(true)
			expect(await repositories.principals.erasePrincipal(person.id, unixNow() + 1)).toBe(true)
			expect(await attempts.findByToken(tokenHash)).toBeNull()
		})
	})
}

test('ending a person’s attempts reads their rows, not every open attempt (SQLite)', () => {
	const { repositories, sqlite } = createHarness()
	const { sql, binds } = repositories.emailSignIn.endForPrincipalChange('person', 'address')
	const plan = sqlite.query<{ detail: string }, (string | null)[]>(`EXPLAIN QUERY PLAN ${sql}`).all(...binds.map(String)).map((step) => step.detail)
	expect(plan.filter((step) => step.startsWith('SCAN'))).toEqual([])
	expect(plan.join('\n')).toContain('idx_email_sign_in_attempts_unnamed')
})
