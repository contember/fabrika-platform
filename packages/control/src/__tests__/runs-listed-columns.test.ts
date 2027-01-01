// A list of runs leaves the access snapshot and the classification in the database: on an older run each is the whole
// text, up to megabytes. On SQLite always and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { type SqlDatabase, uuidv7 } from '@fabrika/platform'
import { afterEach, describe, expect, test } from 'bun:test'
import { createControlRepositories } from '../db'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres, POSTGRES_SETUP_TIMEOUT_MS, skipReason } from './helpers/postgres'
import { TEST_PROVIDER_ID } from './helpers/provider'

if (!hasPostgres) console.warn(`runs-listed-columns.test.ts Postgres half ${skipReason}`)

const DOCUMENT = JSON.stringify({ marker: 'stored-document' })

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`listed runs — ${backend}`, () => {
		let close: (() => Promise<void>) | null = null
		afterEach(async () => {
			await close?.()
			close = null
		})

		const open = async (): Promise<SqlDatabase> => {
			if (backend === 'postgres') {
				const fixture = await createPostgres('control_listed_runs')
				close = () => fixture.close()
				return fixture.db
			}
			const harness = createHarness()
			close = () => Promise.resolve(harness.sqlite.close())
			return harness.d1
		}

		test('carry every column but the stored documents', async () => {
			const db = await open()
			const { runs, operationsReleases } = createControlRepositories(db)
			await db.prepare("INSERT INTO apps (id, repo_url) VALUES ('notes', 'https://github.com/acme/notes')").run()
			await db.prepare(
				`INSERT INTO app_envs (app_id, env, provider, provider_target_json, provider_artifact_json) VALUES ('notes', 'stage', ?, '{}', '{}')`,
			)
				.bind(TEST_PROVIDER_ID).run()
			const id = uuidv7()
			await db.prepare(`INSERT INTO runs (id, app_id, env, ref, trigger, status, finished_at, snapshot_json, classification_json)
				VALUES (?, 'notes', 'stage', 'main', 'manual', 'failed', 7, ?, ?)`).bind(id, DOCUMENT, DOCUMENT).run()
			await operationsReleases.project(id, '{}')

			const whole = await runs.getRun(id)
			if (whole === null) throw new Error('the run was not stored')
			expect(whole.snapshot_json).toBe(DOCUMENT)
			// `pending_access_json` is a dead column no reader takes.
			const { snapshot_json: _snapshot, classification_json: _classification, ...rest } = whole
			const listed = Object.fromEntries(Object.entries(rest).filter(([column]) => column !== 'pending_access_json'))

			for (const rows of [await runs.listRuns({ appId: 'notes', env: 'stage', statuses: ['failed'], limit: 10 }), await runs.listLatestFailedRuns()]) {
				expect(rows.map((row) => ({ ...row }))).toEqual([expect.objectContaining({ id })])
				expect(Object.fromEntries(Object.entries(rows[0] ?? {}))).toEqual(listed)
			}
			const scanned = [...await operationsReleases.listTerminalPage('', id, 10), await operationsReleases.getTerminal(id)]
			expect(scanned).toHaveLength(2)
			for (const row of scanned) {
				expect(row).toMatchObject({ id, run_id: id, app_id: 'notes', env: 'stage', status: 'failed', external_run_id: null })
				expect(Number(row?.finished_at)).toBe(7)
				expect(JSON.stringify(row)).not.toContain('stored-document')
			}
		}, POSTGRES_SETUP_TIMEOUT_MS)
	})
}
