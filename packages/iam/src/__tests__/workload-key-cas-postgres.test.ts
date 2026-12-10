// `workloads.issueKey`'s compare-and-set on a REAL Postgres: an issuance from the same kept key as a faster one is
// refused, and an issuance a faster one commits beside, between its own statements, revokes nothing the faster one
// issued. A test-only trigger pauses one transaction after its key's insert; the other runs on a second connection.
// Skips cleanly when FABRIKA_TEST_POSTGRES_URL is unset.

import { PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, describe, expect, test } from 'bun:test'
import { type AuditEventInput, createPostgresIamRepositories, type IamRepositories } from '../db'
import { createPostgres, hasPostgres, type PostgresFixture, postgresUrl, skipReason } from './helpers/postgres'
import { pauseAt } from './helpers/postgres-pause'

if (!hasPostgres) {
	console.warn(`workload-key-cas-postgres.test.ts ${skipReason}`)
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

interface Race {
	readonly repositories: IamRepositories
	readonly concurrent: IamRepositories
	readonly fixture: PostgresFixture
}

async function race(): Promise<Race> {
	if (postgresUrl === null) throw new Error('Postgres is required')
	const fixture = await createPostgres('iam_workload_cas')
	const second = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 1 })
	open.push(() => fixture.close(), () => second.close())
	return { repositories: createPostgresIamRepositories(fixture.db), concurrent: createPostgresIamRepositories(second), fixture }
}

function issue(repositories: IamRepositories, keep: string | null): { readonly credentialId: string; readonly issued: Promise<string | null> } {
	const credentialId = crypto.randomUUID()
	const issued = repositories.workloads.issueKey(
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
	return { credentialId, issued }
}

async function live(fixture: PostgresFixture): Promise<string[]> {
	const { results } = await fixture.db.prepare('SELECT id FROM credentials WHERE revoked_at IS NULL').all<{ id: string }>()
	return results.map((row) => row.id).sort()
}

async function issuances(fixture: PostgresFixture): Promise<number> {
	const { results } = await fixture.db.prepare(`SELECT id FROM audit_events WHERE action = 'iam.workload.key.issue'`).all()
	return results.length
}

describe.skipIf(!hasPostgres)("workloads.issueKey's compare-and-set on Postgres", () => {
	test('an issuance from the same kept key as a faster one is refused, revokes nothing and records nothing', async () => {
		const { repositories, fixture } = await race()
		const active = issue(repositories, null)
		expect(await active.issued).not.toBeNull()
		const faster = issue(repositories, active.credentialId)
		expect(await faster.issued).not.toBeNull()
		const slower = issue(repositories, active.credentialId)
		expect(await slower.issued).toBeNull()
		expect(await live(fixture)).toEqual([active.credentialId, faster.credentialId].sort())
		expect(await issuances(fixture)).toBe(2)
	}, 20000)

	test('an issuance another commits beside, between its own statements, revokes nothing the other issued', async () => {
		const { repositories, concurrent, fixture } = await race()
		const active = issue(repositories, null)
		expect(await active.issued).not.toBeNull()
		const pause = await pauseAt(fixture, { table: 'credentials', when: `current_setting('race.pause', true) = 'on'` }, 1051201)
		open.push(() => pause.release())
		await fixture.db.prepare(`SELECT set_config('race.pause', 'on', false)`).run()
		const slower = issue(repositories, active.credentialId)
		await pause.reached()
		const faster = issue(concurrent, active.credentialId)
		expect(await faster.issued).not.toBeNull()
		await pause.release()
		expect(await slower.issued).not.toBeNull()
		expect(await live(fixture)).toEqual([active.credentialId, faster.credentialId, slower.credentialId].sort())
	}, 20000)
})
