// An application that owns its database (ADR-0098) in Control: its contract is read without its tables or migrations,
// the approval diff says once that the platform stops or starts reading its data reach, and its export is labelled as
// read-only by the owner's own declaration.

import type { ContractArtifact } from '@fabrika/auth-core'
import type { AccessChangeDto } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { accessMap } from '../approval/access-map'
import { classifyAccess } from '../approval/diff'
import { readAccessSnapshot, SnapshotRefused } from '../approval/read'
import type { AccessSnapshot } from '../approval/snapshot'
import type { CommitFiles } from '../github/source/commit-files'
import { frameworkLockfile } from './helpers/commits'
import { BASE, edited } from './helpers/contracts'

const snapshot = (contract: ContractArtifact): AccessSnapshot => ({ version: 1, contract, migrations: [], checker: '0.0.0' })
const owned = (contract: ContractArtifact): ContractArtifact => ({ ...contract, database: 'owned' })
const withoutExports: ContractArtifact = { ...notesArtifact, exports: {} }

const facts = (changes: readonly AccessChangeDto[]) => changes.map(({ effect, line, reason, rule }) => ({ effect, line, reason, rule }))
const databaseLines = (baseline: ContractArtifact, candidate: ContractArtifact) =>
	facts(classifyAccess(snapshot(baseline), snapshot(candidate)).changes.filter((change) => change.rule === 'application.database'))

describe('owning the database in the access map', () => {
	test('the map of an owned contract says so, on every view that shows it; an unowned one does not', () => {
		expect(accessMap(owned(notesArtifact)).ownsDatabase).toBe(true)
		expect('ownsDatabase' in accessMap(notesArtifact)).toBe(false)
	})
})

describe('owning the database in the approval diff', () => {
	test('declaring it is one application-level off-road line', () => {
		expect(databaseLines(notesArtifact, owned(notesArtifact))).toEqual([
			{ effect: 'widens', line: 'This application owns its database; its data reach is not read', reason: 'off-road', rule: 'application.database' },
		])
		expect(facts(classifyAccess(snapshot(notesArtifact), snapshot(owned(notesArtifact))).changes)).toHaveLength(1)
	})

	test('dropping it is one application-level off-road line', () => {
		expect(databaseLines(owned(notesArtifact), notesArtifact)).toEqual([
			{
				effect: 'widens',
				line: 'This application no longer owns its database; its data reach is read from now on',
				reason: 'off-road',
				rule: 'application.database',
			},
		])
	})

	test('an unchanged ownership shows no line, whatever else changes', () => {
		expect(classifyAccess(snapshot(owned(notesArtifact)), snapshot(owned(notesArtifact))).changes).toEqual([])
		const renamed = owned({ ...notesArtifact, actions: { ...notesArtifact.actions, 'notes.archive': 'Archive notes' } })
		expect(classifyAccess(snapshot(owned(notesArtifact)), snapshot(renamed)).changes.length).toBeGreaterThan(0)
		expect(databaseLines(owned(notesArtifact), renamed)).toEqual([])
		expect(databaseLines(notesArtifact, { ...notesArtifact, actions: renamed.actions })).toEqual([])
	})

	test('the line stands beside the other changes of the same deploy', () => {
		const renamed = owned({ ...notesArtifact, actions: { ...notesArtifact.actions, 'notes.archive': 'Archive notes' } })
		const changes = classifyAccess(snapshot(notesArtifact), snapshot(renamed)).changes
		expect(changes.filter((change) => change.rule === 'application.database')).toHaveLength(1)
		expect(changes.length).toBeGreaterThan(1)
	})

	test("a new export of an owned application is read-only by the owner's own declaration", () => {
		const lines = (candidate: ContractArtifact) =>
			classifyAccess(snapshot(owned(withoutExports)), snapshot(candidate)).changes.filter((change) => change.subject?.kind === 'export').map((
				change,
			) => change.line)
		expect(lines(owned(notesArtifact))).toEqual([
			"New export `products` for `shop`, read-only by the owner's own declaration: the platform does not read its data layer",
		])
		expect(
			classifyAccess(snapshot(withoutExports), snapshot(notesArtifact)).changes.filter((change) => change.subject?.kind === 'export').map((
				change,
			) => change.line),
		).toEqual(['New export `products` for `shop`'])
	})
})

const OWNED = edited("app: 'notes',", "app: 'notes',\n\tdatabase: 'owned',")
const NOT_READ = new Set(['src/db/tables.ts', 'db/migrations/0001_notes.sql', 'db/migrations/app.ts'])

/** A commit with tables and migrations that fail on any read, so the test proves they are never opened. */
function commit(contract: string, others: Readonly<Record<string, string>> = {}): CommitFiles & { readonly opened: string[] } {
	const tree: Record<string, string> = { ...others, 'fabrika.contract.ts': contract, 'bun.lock': frameworkLockfile() }
	const opened: string[] = []
	return {
		opened,
		paths: new Set([...Object.keys(tree), ...NOT_READ]),
		read: (path) => {
			opened.push(path)
			if (NOT_READ.has(path)) return Promise.reject(new Error(`${path} is read`))
			const text = tree[path]
			return text === undefined ? Promise.reject(new Error(`no ${path}`)) : Promise.resolve(text)
		},
	}
}

describe('reading an owned contract', () => {
	test('reads neither its tables nor its migrations, though both are present', async () => {
		const source = commit(OWNED)
		const read = await readAccessSnapshot(source, '', 'notes', { applied: [{ name: '0001_notes.sql', checksum: 'a'.repeat(64) }] })
		expect(read.contract?.database).toBe('owned')
		expect(read.migrations).toEqual([])
		expect(source.opened.filter((path) => NOT_READ.has(path))).toEqual([])
	})

	test('an owned contract that imports its tables is refused without reading them', async () => {
		const importing = `import { tables } from './src/db/tables'\n${OWNED.replace("'/healthz'", 'tables')}`
		expect(importing).toContain('c.health(tables)')
		const source = commit(importing)
		await expect(readAccessSnapshot(source, '', 'notes')).rejects.toEqual(new SnapshotRefused('contract-invalid', 1))
		expect(source.opened.filter((path) => NOT_READ.has(path))).toEqual([])
	})

	test('an owned contract whose vocabulary imports from the data layer is refused without reading it', async () => {
		for (const from of ['./src/db/tables', './db/migrations/app']) {
			const source = commit(`import { name } from '${from}'\n${OWNED.replace("app: 'notes',", 'app: name,')}`)
			await expect(readAccessSnapshot(source, '', 'notes')).rejects.toEqual(new SnapshotRefused('contract-invalid', 1))
			expect({ from, read: source.opened.filter((path) => NOT_READ.has(path)) }).toEqual({ from, read: [] })
		}
	})

	test('an owned contract may import a sibling of the tables module that is not the data layer', async () => {
		const sibling = `export const health = '/healthz'\n`
		const source = commit(`import { health } from './src/db/tables'\n${OWNED.replace("'/healthz'", 'health')}`, {
			'src/db/tables.mts': sibling,
		})
		// This commit's tables module is absent: the import resolves to the sibling alone.
		const paths = new Set([...source.paths].filter((path) => path !== 'src/db/tables.ts'))
		const read = await readAccessSnapshot({ ...source, paths }, '', 'notes')
		expect(read.contract?.database).toBe('owned')
		expect(source.opened).toContain('src/db/tables.mts')
	})

	test('an owned contract the reader refuses is reported without reading the tables', async () => {
		const source = commit(OWNED.replace("app: 'notes',", 'app: `notes${1}`,'))
		expect(source.paths.has('src/db/tables.ts')).toBe(true)
		await expect(readAccessSnapshot(source, '', 'notes')).rejects.toBeInstanceOf(SnapshotRefused)
		expect(source.opened.filter((path) => NOT_READ.has(path))).toEqual([])
	})

	test('an unowned contract of the same commit reads them', async () => {
		await expect(readAccessSnapshot(commit(BASE), '', 'notes')).rejects.toThrow(/is read/)
	})
})
