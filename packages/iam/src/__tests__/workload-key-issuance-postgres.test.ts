// `workloads.issueKey` on a REAL Postgres: an issuance revokes only the keys issued before the one it keeps, so a late
// issuer that still names a replaced key revokes nothing another issuer recorded since. Skips cleanly when
// FABRIKA_TEST_POSTGRES_URL is unset.

import { afterEach, describe, expect, test } from 'bun:test'
import { type AuditEventInput, createPostgresIamRepositories, type IamRepositories } from '../db'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`workload-key-issuance-postgres.test.ts ${skipReason}`)
}

const APP = 'notes@prod'
const DAY = 24 * 60 * 60
const EVENT: AuditEventInput = {
	requestId: 'req-workload-key',
	principalId: 'provisioning-admin',
	principalLabel: 'provisioning',
	app: APP,
	action: 'iam.workload.key.issue',
	resourceType: 'principal',
}

const open: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of open.splice(0).reverse()) await close()
})

async function issue(repositories: IamRepositories, keep: string | null): Promise<string> {
	const credentialId = crypto.randomUUID()
	await repositories.workloads.issueKey(
		{
			app: APP,
			kind: 'job',
			name: 'nightly',
			credentialId,
			tokenHash: crypto.randomUUID(),
			issuedBy: 'provisioning-admin',
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
			keep,
		},
		EVENT,
	)
	return credentialId
}

/** Date a key's issuance `seconds` back, so the keys of one test are issued in a known order. */
async function age(fixture: PostgresFixture, credentialId: string, seconds: number): Promise<void> {
	await fixture.db.prepare('UPDATE credentials SET created_at = created_at - ? WHERE id = ?').bind(seconds, credentialId).run()
}

async function live(fixture: PostgresFixture): Promise<string[]> {
	const { results } = await fixture.db.prepare('SELECT id FROM credentials WHERE revoked_at IS NULL').all<{ id: string }>()
	return results.map((row) => row.id).sort()
}

describe.skipIf(!hasPostgres)('workloads.issueKey on Postgres', () => {
	test('a late issuance from a replaced key revokes nothing issued after it; the next rotation revokes what came before', async () => {
		const fixture = await createPostgres('iam_workload_issuance')
		open.push(() => fixture.close())
		const repositories = createPostgresIamRepositories(fixture.db)
		const active = await issue(repositories, null)
		await age(fixture, active, 2 * DAY)
		const faster = await issue(repositories, active)
		await age(fixture, faster, DAY)
		// The slower issuer read the same record as the faster one, and its call arrives a day later.
		const slower = await issue(repositories, active)
		expect(await live(fixture)).toEqual([active, faster, slower].sort())

		const next = await issue(repositories, faster)
		expect(await live(fixture)).toEqual([faster, slower, next].sort())
	}, 20000)

	test('without a kept key nothing is revoked', async () => {
		const fixture = await createPostgres('iam_workload_issuance')
		open.push(() => fixture.close())
		const repositories = createPostgresIamRepositories(fixture.db)
		const first = await issue(repositories, null)
		await age(fixture, first, DAY)
		const second = await issue(repositories, null)
		expect(await live(fixture)).toEqual([first, second].sort())
	}, 20000)
})
