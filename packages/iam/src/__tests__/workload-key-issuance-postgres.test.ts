// `workloads.issueKey` on a REAL Postgres: a workload's keys are numbered by a counter the issuing transaction
// increments, and an issuance revokes only keys no record can name any more. Concurrent issuances take one after the
// other on the counter's row lock, so neither revokes the other's key. Skips cleanly when FABRIKA_TEST_POSTGRES_URL is unset.

import { afterEach, describe, expect, test } from 'bun:test'
import { type AuditEventInput, createPostgresIamRepositories, type IamRepositories } from '../db'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`workload-key-issuance-postgres.test.ts ${skipReason}`)
}

const APP = 'notes@prod'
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

async function live(fixture: PostgresFixture): Promise<string[]> {
	const { results } = await fixture.db.prepare('SELECT id FROM credentials WHERE revoked_at IS NULL AND label = ?').bind('job:nightly').all<
		{ id: string }
	>()
	return results.map((row) => row.id).sort()
}

const sorted = (...ids: string[]): string[] => [...ids].sort()

describe.skipIf(!hasPostgres)('workloads.issueKey on Postgres', () => {
	test('a late issuance from a replaced key revokes nothing issued after it, even stamped earlier; the next rotation does', async () => {
		const fixture = await createPostgres('iam_workload_issuance')
		open.push(() => fixture.close())
		const repositories = createPostgresIamRepositories(fixture.db)
		const active = await issue(repositories, null)
		const faster = await issue(repositories, active)
		// Another instance's clock: the replacement is stamped a day before the key it replaced.
		await fixture.db.prepare('UPDATE credentials SET created_at = created_at - 86400 WHERE id = ?').bind(faster).run()
		const slower = await issue(repositories, active)
		expect(await live(fixture)).toEqual(sorted(active, faster, slower))
		const next = await issue(repositories, faster)
		expect(await live(fixture)).toEqual(sorted(faster, next))
	}, 20000)

	test('without a kept key nothing is revoked', async () => {
		const fixture = await createPostgres('iam_workload_issuance')
		open.push(() => fixture.close())
		const repositories = createPostgresIamRepositories(fixture.db)
		const first = await issue(repositories, null)
		const second = await issue(repositories, null)
		expect(await live(fixture)).toEqual(sorted(first, second))
	}, 20000)

	test('concurrent issuances that keep one key get distinct numbers, and neither revokes the other', async () => {
		const fixture = await createPostgres('iam_workload_issuance', { max: 4 })
		open.push(() => fixture.close())
		const repositories = createPostgresIamRepositories(fixture.db)
		let kept = await issue(repositories, null)
		for (let round = 0; round < 25; round++) {
			const [a, b] = await Promise.all([issue(repositories, kept), issue(repositories, kept)])
			expect(await live(fixture)).toEqual(expect.arrayContaining([kept, a, b]))
			kept = round % 2 === 0 ? a : b
		}
		const { results } = await fixture.db
			.prepare('SELECT workload_seq FROM credentials WHERE label = ? ORDER BY workload_seq')
			.bind('job:nightly')
			.all<{ workload_seq: number }>()
		expect(results.map((row) => row.workload_seq)).toEqual(Array.from({ length: 51 }, (_, index) => index + 1))
	}, 60000)
})
