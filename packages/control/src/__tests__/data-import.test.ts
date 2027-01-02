// The import guard and the release an import needs (ADR-0099), apart from the operation that runs them.

import { OPS_EMPTY_TABLE_HASH, sha256Hex } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { importsDumps, rowsBeyondMigrations, withStableHashes } from '../data-import'

const hash = (text: string): string => sha256Hex(text)

describe('the rows beyond the migrations', () => {
	const ledger = { name: 'fabrika_migrations', rows: 4, hash: hash('ledger at boot') }
	const roles = { name: 'roles', rows: 2, hash: hash('two roles') }
	const notes = { name: 'notes', rows: 0, hash: OPS_EMPTY_TABLE_HASH }
	const seeded = [ledger, roles, notes]

	test('an object holding exactly what its migrations wrote holds none; the ledger counts by its rows alone', () => {
		const held = [{ ...ledger, hash: hash('ledger applied later') }, roles, notes]
		expect(rowsBeyondMigrations(held, seeded)).toEqual([])
	})

	test('more rows, fewer rows and edited rows all count', () => {
		const held = [ledger, { ...roles, rows: 1, hash: hash('one role') }, { ...notes, rows: 1, hash: hash('a note') }]
		expect(rowsBeyondMigrations(held, seeded)).toEqual(['notes', 'roles'])
		expect(rowsBeyondMigrations([ledger, { ...roles, hash: hash('two other roles') }, notes], seeded)).toEqual(['roles'])
		expect(rowsBeyondMigrations([{ ...ledger, rows: 5 }, roles, notes], seeded)).toEqual(['fabrika_migrations'])
	})

	test('a table on one side only is empty on the other', () => {
		expect(rowsBeyondMigrations([...seeded, { name: 'drafts', rows: 0, hash: OPS_EMPTY_TABLE_HASH }], seeded)).toEqual([])
		expect(rowsBeyondMigrations([...seeded, { name: 'drafts', rows: 1, hash: hash('a draft') }], seeded)).toEqual(['drafts'])
		expect(rowsBeyondMigrations([ledger, notes], seeded)).toEqual(['roles'])
	})

	test("what a serving application records without anybody's request does not count: jobs' schedules, and who has access to it", () => {
		const recorded = ['fabrika_wakes', 'fabrika_member_cursor', 'fabrika_member_states'].map((name) => ({ name, rows: 3, hash: hash(name) }))
		expect(rowsBeyondMigrations([...seeded, ...recorded], seeded)).toEqual([])
		expect(rowsBeyondMigrations([...seeded, ...recorded], [...seeded, ...recorded.map((table) => ({ ...table, rows: 0, hash: OPS_EMPTY_TABLE_HASH }))]))
			.toEqual([])
	})

	test('a seed whose time-defaulted column differs counts by its stable hash when both sides state one, by its full hash otherwise', () => {
		const statuses = { name: 'statuses', rows: 2, hash: hash('seeded at boot'), stableHash: hash('seed without its time') }
		const later = { ...statuses, hash: hash('seeded a second later') }
		expect(rowsBeyondMigrations([...seeded, later], [...seeded, statuses])).toEqual([])
		expect(rowsBeyondMigrations([...seeded, { ...later, stableHash: hash('an edited seed') }], [...seeded, statuses])).toEqual(['statuses'])
		const { stableHash: _held, ...olderDump } = later
		const { stableHash: _written, ...olderImporter } = statuses
		expect(rowsBeyondMigrations([...seeded, olderDump], [...seeded, statuses])).toEqual(['statuses'])
		expect(rowsBeyondMigrations([...seeded, later], [...seeded, olderImporter])).toEqual(['statuses'])
	})

	test("the framework's bookkeeping tables never count", () => {
		const held = [...seeded, { name: 'fabrika_job_leases', rows: 3, hash: hash('leases') }, {
			name: 'fabrika_list_cursor_key',
			rows: 1,
			hash: hash('key'),
		}]
		expect(rowsBeyondMigrations(held, [...seeded, { name: 'fabrika_list_cursor_key', rows: 1, hash: hash('another key') }])).toEqual([])
	})
})

describe("the stable hashes of a backup's tables", () => {
	test("come from the parts' answers for the same count and hash, never from a table the manifest states otherwise", () => {
		const statuses = { name: 'statuses', rows: 2, hash: hash('two statuses') }
		const roles = { name: 'roles', rows: 1, hash: hash('one role') }
		const answered = [{ ...statuses, stableHash: hash('stable statuses') }, { ...roles, rows: 3, stableHash: hash('stable roles') }]
		expect(withStableHashes([statuses, roles, { name: 'notes', rows: 0, hash: OPS_EMPTY_TABLE_HASH }], answered)).toEqual([
			{ ...statuses, stableHash: hash('stable statuses') },
			roles,
			{ name: 'notes', rows: 0, hash: OPS_EMPTY_TABLE_HASH },
		])
		expect(withStableHashes([statuses], [{ ...statuses, hash: hash('other rows'), stableHash: hash('stable') }])).toEqual([statuses])
		expect(withStableHashes([statuses], [statuses])).toEqual([statuses])
	})
})

describe('the release an import needs', () => {
	test('from the importer that takes the digest on, prereleases ordered by precedence; an unrecorded one is older', () => {
		expect(importsDumps('0.9.0-dev.96')).toBe(true)
		expect(importsDumps('0.9.0-dev.100')).toBe(true)
		expect(importsDumps('0.9.0')).toBe(true)
		expect(importsDumps('0.9.0-dev.95')).toBe(false)
		expect(importsDumps('0.8.4')).toBe(false)
		expect(importsDumps(undefined)).toBe(false)
		expect(importsDumps('latest')).toBe(false)
	})
})
