// A person's linked GitHub account (ADR-0083): the provisioning key's alone, one account per person and one person per
// account, and the reviewers' permissions at an application as a mint there resolves them.

import { GITHUB_ACCOUNT_LINKED_ELSEWHERE_ERROR, GITHUB_ACCOUNT_NOT_A_PERSON_ERROR } from '@fabrika/iam-contract'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPostgresIamRepositories, GitHubAccountRepository, type IamRepositories } from '../db'
import { prop } from '../json'
import { type AuditEventInput, AuditWriter, type SqlChange } from '../repositories/audit'
import { bearerRpc, consoleRpc, errorType, result } from './helpers/app-people'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { APP, type MembershipFixture, membershipFixture, type Person } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

let seq = 0
const PROVISIONING_KEY = 'px_provisioning-key-of-the-github-accounts-suite'

interface World {
	readonly f: MembershipFixture
	/** An installation administrator, a person in a signed-in console session. */
	readonly admin: Person
	readonly ada: Person
	readonly bob: Person
	/** GitHub user ids no other world of this file uses, so worlds can share one Postgres schema. */
	readonly ids: { readonly ada: number; readonly bob: number; readonly other: number }
	provisioning(method: string, input: unknown): Promise<{ status: number; body: unknown }>
	records(principalId: string): Promise<{ action: string; metadata: unknown }[]>
}

function gitHubAccountSuite(backend: () => IamRepositories): void {
	async function world(): Promise<World> {
		const repositories = backend()
		const f = await membershipFixture(repositories)
		seq += 1
		const admin = await f.person(`gh-admin-${seq}`)
		await repositories.grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
		const base = 1_000_000 + seq * 10
		return {
			f,
			admin,
			ada: await f.person(`gh-ada-${seq}`),
			bob: await f.person(`gh-bob-${seq}`),
			ids: { ada: base + 1, bob: base + 2, other: base + 3 },
			provisioning: (method, input) => bearerRpc(f, PROVISIONING_KEY, method, input, { FABRIKA_IAM_PROVISIONING_KEY: PROVISIONING_KEY }),
			records: async (principalId) =>
				(await repositories.audit.listAuditEvents({ resourceType: 'principal', resourceId: principalId, limit: 100 }))
					.filter((event) => event.action.startsWith('iam.github_account.'))
					.map((event) => ({ action: event.action, metadata: event.metadata === null ? null : JSON.parse(event.metadata) }))
					.reverse(),
		}
	}

	test('the provisioning key links, reads and unlinks a person’s GitHub account, each change with its record', async () => {
		const w = await world()
		const linked = await w.provisioning('githubAccounts.link', { principalId: w.ada.id, githubUserId: w.ids.ada, login: 'ada-l' })
		expect(linked.status).toBe(200)
		expect(result(linked.body)).toMatchObject({ principalId: w.ada.id, githubUserId: w.ids.ada, login: 'ada-l' })
		expect(prop(result((await w.provisioning('githubAccounts.of', { principalId: w.ada.id })).body), 'account')).toMatchObject({
			githubUserId: w.ids.ada,
			login: 'ada-l',
		})

		expect(result((await w.provisioning('githubAccounts.unlink', { principalId: w.ada.id })).body)).toEqual({ ok: true })
		expect(result((await w.provisioning('githubAccounts.of', { principalId: w.ada.id })).body)).toEqual({ account: null })
		// Unlinking again is idempotent and records nothing.
		expect(result((await w.provisioning('githubAccounts.unlink', { principalId: w.ada.id })).body)).toEqual({ ok: true })
		expect(await w.records(w.ada.id)).toEqual([
			{ action: 'iam.github_account.link', metadata: { githubUserId: w.ids.ada, login: 'ada-l' } },
			{ action: 'iam.github_account.unlink', metadata: { githubUserId: w.ids.ada, login: 'ada-l' } },
		])
	})

	test('a person in a session, an installation administrator included, cannot claim a GitHub account', async () => {
		const w = await world()
		const input = { principalId: w.admin.id, githubUserId: w.ids.other, login: 'admin-l' }
		const administrator = await consoleRpc(w.f, w.admin.id, 'githubAccounts.link', input)
		expect([administrator.status, errorType(administrator.body)]).toEqual([403, 'forbidden'])
		expect((await consoleRpc(w.f, w.ada.id, 'githubAccounts.link', { ...input, principalId: w.ada.id })).status).toBe(403)
		expect((await consoleRpc(w.f, w.admin.id, 'githubAccounts.of', { principalId: w.admin.id })).status).toBe(403)
		expect((await consoleRpc(w.f, w.admin.id, 'githubAccounts.reviewers', { githubUserIds: [w.ids.other], app: APP })).status).toBe(403)
		expect(await w.f.repositories.githubAccounts.get(w.admin.id)).toBeNull()
	})

	test('a GitHub account linked to another person is refused until they unlink it', async () => {
		const w = await world()
		await w.provisioning('githubAccounts.link', { principalId: w.ada.id, githubUserId: w.ids.ada, login: 'ada-l' })
		const taken = await w.provisioning('githubAccounts.link', { principalId: w.bob.id, githubUserId: w.ids.ada, login: 'ada-l' })
		expect([taken.status, errorType(taken.body)]).toEqual([409, GITHUB_ACCOUNT_LINKED_ELSEWHERE_ERROR])
		expect(prop(prop(taken.body, 'error'), 'message')).toBe('this GitHub account is linked to another person; they unlink it first')
		expect(await w.f.repositories.githubAccounts.get(w.bob.id)).toBeNull()

		await w.provisioning('githubAccounts.unlink', { principalId: w.ada.id })
		expect((await w.provisioning('githubAccounts.link', { principalId: w.bob.id, githubUserId: w.ids.ada, login: 'ada-l' })).status).toBe(200)
	})

	test('relinking replaces the person’s own link', async () => {
		const w = await world()
		await w.provisioning('githubAccounts.link', { principalId: w.ada.id, githubUserId: w.ids.ada, login: 'ada-l' })
		const relinked = await w.provisioning('githubAccounts.link', { principalId: w.ada.id, githubUserId: w.ids.other, login: 'ada-new' })
		expect(result(relinked.body)).toMatchObject({ githubUserId: w.ids.other, login: 'ada-new' })
		expect((await w.f.repositories.githubAccounts.byGitHubUserIds([w.ids.ada, w.ids.other])).map((row) => row.github_user_id)).toEqual([w.ids.other])
		// The account it left is free for someone else.
		expect((await w.provisioning('githubAccounts.link', { principalId: w.bob.id, githubUserId: w.ids.ada, login: 'ada-l' })).status).toBe(200)
	})

	test('only an enabled person links: an unknown principal is 404, a disabled one and a key 409', async () => {
		const w = await world()
		expect((await w.provisioning('githubAccounts.link', { principalId: 'no-such-principal', githubUserId: w.ids.ada, login: 'x' })).status).toBe(404)
		await w.f.repositories.principals.disablePrincipal(w.ada.id)
		const disabled = await w.provisioning('githubAccounts.link', { principalId: w.ada.id, githubUserId: w.ids.ada, login: 'ada-l' })
		expect([disabled.status, errorType(disabled.body)]).toEqual([409, GITHUB_ACCOUNT_NOT_A_PERSON_ERROR])
		const key = await w.f.repositories.principals.createService(`gh-key-${seq}`)
		const service = await w.provisioning('githubAccounts.link', { principalId: key.id, githubUserId: w.ids.bob, login: 'key-l' })
		expect([service.status, errorType(service.body)]).toEqual([409, GITHUB_ACCOUNT_NOT_A_PERSON_ERROR])
	})

	test('inputs are strict: a malformed login, a non-integer id and an unknown field are refused', async () => {
		const w = await world()
		const refused = async (input: unknown) => (await w.provisioning('githubAccounts.link', input)).status
		const valid = { principalId: w.ada.id, githubUserId: w.ids.ada, login: 'ada-l' }
		expect(await refused({ ...valid, login: 'ada l' })).toBe(400)
		expect(await refused({ ...valid, login: 'a'.repeat(40) })).toBe(400)
		expect(await refused({ ...valid, githubUserId: 1.5 })).toBe(400)
		expect(await refused({ ...valid, githubUserId: 0 })).toBe(400)
		expect(await refused({ ...valid, email: 'ada@example.test' })).toBe(400)
		expect((await w.provisioning('githubAccounts.reviewers', { githubUserIds: [], app: APP })).status).toBe(400)
	})

	test('reviewers answers a linked person’s permissions at the app and leaves out unlinked ids and a disabled person', async () => {
		const w = await world()
		await w.f.repositories.grants.createGrant({ principalId: w.ada.id, roleKey: 'staff', app: APP })
		await w.provisioning('githubAccounts.link', { principalId: w.ada.id, githubUserId: w.ids.ada, login: 'ada-l' })
		await w.provisioning('githubAccounts.link', { principalId: w.bob.id, githubUserId: w.ids.bob, login: 'bob-l' })
		await w.f.repositories.principals.disablePrincipal(w.bob.id)

		const answered = await w.provisioning('githubAccounts.reviewers', { githubUserIds: [w.ids.ada, w.ids.bob, w.ids.other], app: APP })
		expect(answered.status).toBe(200)
		const items = prop(result(answered.body), 'items')
		if (!Array.isArray(items)) throw new Error(`no items in ${JSON.stringify(answered.body)}`)
		expect(items.map((item) => [prop(item, 'githubUserId'), prop(item, 'principalId')])).toEqual([[w.ids.ada, w.ada.id]])
		const permissions = prop(items[0], 'permissions')
		if (!Array.isArray(permissions)) throw new Error('no permissions')
		expect(permissions.map((entry) => prop(entry, 'action'))).toContain('notes.write')
	})

	test('deleting a principal removes its link', async () => {
		const w = await world()
		await w.provisioning('githubAccounts.link', { principalId: w.ada.id, githubUserId: w.ids.ada, login: 'ada-l' })
		expect(await w.f.repositories.principals.deletePrincipal(w.ada.id)).toBe(true)
		expect(await w.f.repositories.githubAccounts.byGitHubUserIds([w.ids.ada])).toEqual([])
	})
}

describe('GitHub accounts on SQLite', () => {
	gitHubAccountSuite(() => createHarness().repositories)
})

describe('GitHub accounts on SQLite, two links of one account at once', () => {
	test('the link the unique index refuses, because another person linked the account first, is linked_elsewhere', async () => {
		const harness = createHarness()
		const f = await membershipFixture(harness.repositories)
		const ada = await f.person('gh-race-ada')
		const bob = await f.person('gh-race-bob')
		const insert = 'INSERT INTO github_accounts (principal_id, github_user_id, login, linked_at) VALUES (?, ?, ?, ?)'
		// Bob's link commits after Ada's insert passed its NOT EXISTS, so her insert meets the unique index.
		class RacingWriter extends AuditWriter {
			override run<T>(_changes: readonly SqlChange[], _event: AuditEventInput | undefined): Promise<T[]> {
				harness.sqlite.run(insert, [bob.id, 77, 'bob-l', 1])
				harness.sqlite.run(insert, [ada.id, 77, 'ada-l', 1])
				return Promise.resolve([])
			}
		}
		const db = new TestSqlDatabase(harness.sqlite)
		const repository = new GitHubAccountRepository(db, new RacingWriter(db, 'sqlite'))
		const audit: AuditEventInput = {
			requestId: 'req-race',
			principalId: null,
			principalLabel: 'provisioning',
			app: 'iam',
			action: 'iam.github_account.link',
			resourceType: 'principal',
			resourceId: ada.id,
		}
		expect(await repository.link(ada.id, 77, 'ada-l', 2, audit)).toBe('linked_elsewhere')
		expect(await repository.get(ada.id)).toBeNull()
		expect(await repository.get(bob.id)).toMatchObject({ github_user_id: 77 })
	})
})

if (!hasPostgres) console.warn(`github-accounts.test.ts ${skipReason}`)
let fixture: PostgresFixture | null = null

beforeAll(async () => {
	if (hasPostgres) fixture = await createPostgres('iam_github_accounts')
})
afterAll(async () => {
	await fixture?.close()
})

describe.skipIf(!hasPostgres)('GitHub accounts on Postgres', () => {
	gitHubAccountSuite(() => {
		if (fixture === null) throw new Error('the Postgres fixture is not up')
		return createPostgresIamRepositories(fixture.db)
	})
})
