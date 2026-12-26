// `defineApp`'s `database`: Postgres through Hyperdrive instead of the Durable Object's SQLite (ADR-0065). The config is
// checkout code, so `configDatabase` validates its shape wherever a loaded config is read.

import { describe, expect, test } from 'bun:test'
import { configDatabase, defineApp } from '../authoring'

const POSTGRES = { kind: 'postgres', provisioningSecret: 'NOTES_DATABASE_URL' } as const

describe('defineApp with a database', () => {
	test('keeps the Postgres choice; without one the config carries no database', () => {
		expect(defineApp({ id: 'notes', database: POSTGRES }).database).toEqual(POSTGRES)
		expect('database' in defineApp({ id: 'notes' })).toBe(false)
	})

	test('refuses a provisioning secret the application Worker would receive as a declared secret or var', () => {
		for (const pipeline of [{ secrets: ['NOTES_DATABASE_URL'] }, { vars: ['NOTES_DATABASE_URL'] }]) {
			expect(() => defineApp({ id: 'notes', database: POSTGRES, pipeline })).toThrow('is declared in pipeline.secrets or pipeline.vars')
		}
		expect(defineApp({ id: 'notes', database: POSTGRES, pipeline: { secrets: ['OTHER'] } }).database).toEqual(POSTGRES)
	})
})

describe('configDatabase', () => {
	test('null for no database', () => {
		expect(configDatabase(undefined)).toBeNull()
	})

	test('refuses any other shape, kind or extra key', () => {
		for (
			const value of [
				null,
				'postgres',
				[],
				{ kind: 'postgres' },
				{ kind: 'mysql', provisioningSecret: 'X' },
				{ ...POSTGRES, url: 'postgres://x' },
				{ kind: 'postgres', provisioningSecret: 1 },
			]
		) {
			expect(() => configDatabase(value)).toThrow("`database` is not `{ kind: 'postgres', provisioningSecret: '<SECRET>' }`")
		}
	})

	test('refuses a provisioning secret that is no application secret name', () => {
		for (const name of ['notes_db', 'db-url', '1DB', 'FABRIKA_DATABASE', 'FABRIKA_JOB_NIGHTLY', '', `N${'A'.repeat(128)}`]) {
			expect(() => configDatabase({ kind: 'postgres', provisioningSecret: name })).toThrow('is not an application secret name')
		}
		// As long as a stored snapshot and a runner job take one (`PROVISIONING_SECRET_NAME`).
		expect(configDatabase({ kind: 'postgres', provisioningSecret: `N${'A'.repeat(127)}` })?.provisioningSecret).toHaveLength(128)
	})
})
