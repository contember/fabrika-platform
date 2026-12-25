// What is told of each table (ADR-0106) in the static reader: worked out of the policies it read, as the evaluated
// contract works it out, since a deploy writes the triggers of the one and the application hears by the other.

import { compileContract, defineContract } from '@fabrika/app/contract'
import { canonicalArtifactJson } from '@fabrika/auth-core'
import type { TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { expect, test } from 'bun:test'
import { readContractSource } from '../contract'

interface DB {
	notes: { id: string; workspace_id: string; body: string; kind: string; cost: number; opened: number; author: string | null }
	drafts: { id: string; note_id: string; workspace_id: string }
}
const columns: TypedColumnList<DB> = {
	notes: { columns: ['id', 'workspace_id', 'body', 'kind', 'cost', 'opened', 'author'], foreignKeys: [] },
	drafts: {
		columns: ['id', 'note_id', 'workspace_id'],
		foreignKeys: [{ columns: ['note_id', 'workspace_id'], table: 'notes', references: ['id', 'workspace_id'] }],
	},
}
const vocabulary = {
	app: 'notes',
	dimensions: { workspace: {}, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read notes', 'notes.internal': 'Read internal notes', 'notes.write': 'Write notes' },
	roles: { editor: { grants: ['notes.read', 'notes.internal', 'notes.write'] } },
	realtime: true,
} as const
const policies = {
	notes: {
		scope: { dimension: 'note', key: 'id', in: { dimension: 'workspace', column: 'workspace_id' } },
		actions: { read: ['notes.read', 'notes.internal'], insert: 'notes.write', update: 'notes.write' },
		insert: ['body', 'kind', 'cost', 'author'],
		update: ['body', 'opened'],
		when: { 'notes.read': { kind: { in: ['public', 'shared'] } } },
		columns: { cost: { read: 'notes.internal' } },
		live: { ignore: ['opened'], person: 'author' },
	},
	drafts: { scope: { child: 'notes', key: 'id', column: 'note_id', inherit: ['workspace_id'] }, actions: { read: 'notes.read' }, live: false },
} as const
const files = new Map([
	[
		'fabrika.contract.ts',
		`import { defineContract } from '@fabrika/app/contract'

export const contract = defineContract(${JSON.stringify(vocabulary)}, (c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
}))
`,
	],
	[
		'src/db/tables.ts',
		`import { defineTables } from '@fabrika/db/tables'
import { columns } from './schema.generated'

export const tables = defineTables(${JSON.stringify(vocabulary)}, columns)(${JSON.stringify(policies)})
`,
	],
	['src/db/schema.generated.ts', `export const columns = ${JSON.stringify(columns)}\n`],
])

test('reads the same streams, person and silence into the artifact as the evaluated contract', () => {
	const read = readContractSource(files)
	const evaluated = defineContract(vocabulary, (c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }) }))
	expect(canonicalArtifactJson(read)).toBe(canonicalArtifactJson(compileContract(evaluated, defineTables(vocabulary, columns)(policies))))
	expect(read.tables['drafts']).not.toHaveProperty('live')
	expect(read.tables['notes']?.live?.person).toBe('author')
	expect(read.tables['notes']?.live?.streams.length).toBeGreaterThan(1)
	expect(read.tables['notes']?.live?.streams.flatMap((stream) => stream.columns)).not.toContain('opened')
})
