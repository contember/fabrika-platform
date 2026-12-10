// A run's success supersedes, in its own write, every OLDER run of the same environment and lane that waits for approval
// (ADR-0050 §6). SQLite always, Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { type ControlRepositories, createControlRepositories } from '../db'
import { createHarness, type Harness } from './helpers/harness'
import { fixtureRuns } from './helpers/lock'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

function supersedeContract(database: () => SqlDatabase): void {
	let repositories: ControlRepositories
	let owned: ReturnType<typeof fixtureRuns>
	let appId: string

	beforeEach(async () => {
		const sql = database()
		repositories = createControlRepositories(sql)
		owned = fixtureRuns(repositories.runs, new SqlDeployLocks(sql))
		appId = `sup${uuidv7().replaceAll('-', '').slice(-12)}`
		await repositories.registry.createApp({ id: appId, repoUrl: `github.com/acme/${appId}` })
		for (const env of ['prod', 'stage']) {
			await repositories.registry.upsertAppEnv({
				appId,
				env,
				namespaceId: null,
				provider: 'test',
				providerTargetJson: '{}',
				providerArtifactJson: '{}',
			})
		}
	})

	const create = (env = 'prod', lane: string | null = null) =>
		repositories.runs.createRun({ id: uuidv7(), appId, env, ref: 'main', trigger: 'manual', actor: 'user:test', lane })

	async function parked(env = 'prod', lane: string | null = null): Promise<string> {
		const run = await create(env, lane)
		expect(await owned.start(run.id)).toBe(true)
		expect(await owned.park(run.id, '{}')).toBe(true)
		return run.id
	}

	const status = async (id: string) => {
		const row = await repositories.runs.getRun(id)
		return { status: row?.status, superseded_by: row?.superseded_by }
	}

	test('a success fails the older parked runs of its environment and lane, and nothing else', async () => {
		const older = await parked()
		const otherEnv = await parked('stage')
		const otherLane = await parked('prod', 'workspace-a')
		const cancelling = await parked()
		expect(await repositories.runs.requestRunCancellation(cancelling)).not.toBeNull()
		const succeeding = await create()
		const newer = await parked()

		expect(await owned.start(succeeding.id)).toBe(true)
		expect(await owned.finish(succeeding.id, 'succeeded', 0)).toBe(true)

		expect(await status(older)).toEqual({ status: 'failed', superseded_by: succeeding.id })
		expect((await repositories.runs.getRun(older))?.finished_at).toEqual(expect.any(Number))
		expect(await status(otherEnv)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(otherLane)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(cancelling)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(newer)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect((await repositories.runs.listRunsSupersededBy(succeeding)).map((run) => run.id)).toEqual([older])
	})

	test('a failure supersedes nothing', async () => {
		const older = await parked()
		const failing = await create()
		expect(await owned.start(failing.id)).toBe(true)
		expect(await owned.finish(failing.id, 'failed')).toBe(true)
		expect(await status(older)).toEqual({ status: 'awaiting_approval', superseded_by: null })
	})

	test('a run of a lane supersedes the older parked runs of its own lane only', async () => {
		const sameLane = await parked('prod', 'workspace-a')
		const otherLane = await parked('prod', 'workspace-b')
		const unlaned = await parked()
		const succeeding = await create('prod', 'workspace-a')
		expect(await owned.start(succeeding.id)).toBe(true)
		expect(await owned.finish(succeeding.id, 'succeeded', 0)).toBe(true)
		expect(await status(sameLane)).toEqual({ status: 'failed', superseded_by: succeeding.id })
		expect(await status(otherLane)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(unlaned)).toEqual({ status: 'awaiting_approval', superseded_by: null })
	})

	test('a cancelled run whose deploy activated first supersedes too, and one that failed does not', async () => {
		const older = await parked()
		const failing = await create()
		expect(await owned.start(failing.id)).toBe(true)
		expect(await repositories.runs.requestRunCancellation(failing.id)).not.toBeNull()
		expect(await owned.finishCancellation(failing.id, 'failed')).toBe(true)
		expect(await status(older)).toEqual({ status: 'awaiting_approval', superseded_by: null })

		const activated = await create()
		expect(await owned.start(activated.id)).toBe(true)
		expect(await repositories.runs.requestRunCancellation(activated.id)).not.toBeNull()
		expect(await owned.finishCancellation(activated.id, 'succeeded')).toBe(true)
		expect(await status(older)).toEqual({ status: 'failed', superseded_by: activated.id })
	})
}

describe('superseding parked runs on SQLite', () => {
	let harness: Harness
	beforeEach(() => {
		harness = createHarness()
	})
	afterEach(() => harness.sqlite.close())

	supersedeContract(() => harness.d1)
})

if (!hasPostgres) console.warn(`runs-supersede-parked.test.ts ${skipReason}`)

let fixture: PostgresFixture
beforeAll(async () => {
	if (hasPostgres) fixture = await createPostgres('runs_supersede_parked')
})
afterAll(async () => {
	if (hasPostgres) await fixture.close()
})

describe.skipIf(!hasPostgres)('superseding parked runs on Postgres', () => {
	supersedeContract(() => fixture.db)
})
