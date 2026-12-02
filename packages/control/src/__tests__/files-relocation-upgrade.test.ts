// Control's migration 0057 rebuilds `app_env_data_operations` on SQLite for the relocation's kind and steps. An
// installation upgraded to it keeps every operation it recorded and every row that references one: backups and their
// parts, restores, and recoveries. Its pointer rows bind the bucket each environment was created with.

import { uuidv7 } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { recordedFilesLocation, recordedObjects } from '../data-operations'
import { createHarness, migrationsText } from './helpers/harness'
import { providerEnvironment } from './helpers/provider'

const RELOCATION_MIGRATION = '0057_files_relocation.sql'

describe("Control's migration 0057 over operations recorded before it", () => {
	test('keeps every operation, backup, part, restore and recovery, and the pointer binds the original bucket', async () => {
		const harness = createHarness(undefined, {}, migrationsText((filename) => filename < RELOCATION_MIGRATION))
		const { repositories, sqlite } = harness
		await repositories.registry.createApp({ id: 'crm', repoUrl: 'github.com/acme/crm' })
		await repositories.registry.upsertAppEnv(providerEnvironment('crm', 'prod', { domain: 'crm.example.com' }))
		const backup = uuidv7()
		const restore = uuidv7()
		const recovery = uuidv7()
		const operation = (id: string, kind: string, step: string, extra: string, values: readonly (string | number)[] = []) =>
			sqlite.run(
				`INSERT INTO app_env_data_operations
					(id, app_id, env, kind, step, target_mode, generation, state, error_code, actor, created_at, updated_at, finished_at${extra})
					VALUES (?, 'crm', 'prod', ?, ?, 'open', 3, 'failed', 'import_failed', 'user:ada', 1790000000, 1790000010, 1790000010${
					values.map(() => ', ?').join('')
				})`,
				[id, kind, step, ...values],
			)
		operation(backup, 'backup', 'verify', ', records_bookmark, rewind_arms', [0, 0])
		operation(restore, 'restore', 'open', '')
		operation(recovery, 'recovery', 'open', ', recovers_operation_id, resolution', [restore, 'open'])
		sqlite.run(
			`INSERT INTO app_env_backups (id, app_id, env, operation_id, object, dump_id, state, created_at, rehearsal, pre_migration)
				VALUES (?, 'crm', 'prod', ?, 'application', ?, 'succeeded', 1790000000, 'passed', 0)`,
			[uuidv7(), backup, uuidv7()],
		)
		const [backupRow] = sqlite.query<{ id: string }, []>('SELECT id FROM app_env_backups').all()
		sqlite.run(`INSERT INTO app_env_backup_parts (backup_id, part, ack, deferred, linked) VALUES (?, 1, '{}', 0, 0), (?, 2, '{}', 1, 1)`, [
			backupRow?.id ?? '',
			backupRow?.id ?? '',
		])
		sqlite.run(
			`INSERT INTO app_env_restores (operation_id, app_id, env, at, original, clone, point_run_id, arms, failure, created_at)
				VALUES (?, 'crm', 'prod', '2027-01-15T07:00:00.000Z', 'application', 'application-x', 'run-1', 1, 'import_failed', 1790000000)`,
			[restore],
		)
		sqlite.run(
			`INSERT INTO app_env_application_objects (app_id, env, serving, listed, updated_at) VALUES ('crm', 'prod', 'application-x', 'application,rehearsal,application-x', 1)`,
		)
		const count = (table: string) => sqlite.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n
		const before = {
			operations: sqlite.query<Record<string, unknown>, []>('SELECT * FROM app_env_data_operations ORDER BY id').all(),
			backups: sqlite.query('SELECT * FROM app_env_backups').all(),
			parts: sqlite.query('SELECT * FROM app_env_backup_parts ORDER BY part').all(),
			restores: sqlite.query('SELECT * FROM app_env_restores').all(),
		}
		expect(count('app_env_data_operations')).toBe(3)

		sqlite.exec(migrationsText((filename) => filename === RELOCATION_MIGRATION))

		// Every row kept as it was, with no files refusal recorded.
		expect(sqlite.query('SELECT * FROM app_env_data_operations ORDER BY id').all()).toEqual(
			before.operations.map((operation) => ({ ...operation, files_refusal_status: null, files_refusal_code: null })),
		)
		expect(sqlite.query('SELECT * FROM app_env_backups').all()).toEqual(before.backups)
		expect(sqlite.query('SELECT * FROM app_env_backup_parts ORDER BY part').all()).toEqual(before.parts)
		expect(sqlite.query('SELECT * FROM app_env_restores').all()).toEqual(before.restores)
		expect(sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
		expect(await recordedFilesLocation({ repositories }, { appId: 'crm', env: 'prod' })).toBeNull()
		expect(await recordedObjects({ repositories }, { appId: 'crm', env: 'prod' })).toEqual({
			object: 'application-x',
			objects: ['application', 'rehearsal', 'application-x'],
		})

		// The rebuilt table admits the new kind and steps, and cascades as before.
		operation(uuidv7(), 'relocate', 'copy', '')
		sqlite.run('DELETE FROM app_env_data_operations WHERE id = ?', [restore])
		expect(count('app_env_restores')).toBe(0)
		expect(count('app_env_data_operations')).toBe(2)
		sqlite.run('DELETE FROM app_env_data_operations WHERE id = ?', [backup])
		expect(count('app_env_backups')).toBe(0)
		expect(count('app_env_backup_parts')).toBe(0)
		harness.sqlite.close()
	})
})
