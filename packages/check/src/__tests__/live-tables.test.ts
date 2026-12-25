// What is told of each table (ADR-0106) in the static reader: worked out of the policies it read, as the evaluated
// contract works it out, since a deploy writes the triggers of the one and the application hears by the other.

import { compileContract, defineApp, defineVocabulary } from '@fabrika/app/contract'
import { canonicalArtifactJson } from '@fabrika/auth-core'
import type { TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { expect, test } from 'bun:test'
import { readContractSource } from '../contract'

interface DB {
	notes: { id: string; workspace_id: string; body: string; kind: string; cost: number; opened: number; author: string | null }
	drafts: { id: string; note_id: string; workspace_id: string }
	note_readers: { note: string | null; who: string | null }
}
const columns: TypedColumnList<DB, 'note_readers'> = {
	notes: { columns: ['id', 'workspace_id', 'body', 'kind', 'cost', 'opened', 'author'], foreignKeys: [] },
	drafts: {
		columns: ['id', 'note_id', 'workspace_id'],
		foreignKeys: [{ columns: ['note_id', 'workspace_id'], table: 'notes', references: ['id', 'workspace_id'] }],
	},
	note_readers: { columns: ['note', 'who'], foreignKeys: [], view: true },
}
const vocabulary = {
	app: 'notes',
	dimensions: { workspace: {}, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read notes', 'notes.internal': 'Read internal notes', 'notes.write': 'Write notes' },
	roles: { editor: { grants: ['notes.read', 'notes.internal', 'notes.write'] } },
	relations: { reads: { dimension: 'note' } },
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
		access: { reads: { view: 'note_readers', row: 'note', principal: 'who' } },
		live: {
			ignore: ['opened'],
			person: 'author',
			readers: ['reads'],
			published: { when: { allOf: [{ kind: { eq: 'public' } }, { author: { isNull: true } }] }, columns: ['body', 'kind'] },
		},
	},
	drafts: { scope: { child: 'notes', key: 'id', column: 'note_id', inherit: ['workspace_id'] }, actions: { read: 'notes.read' }, live: false },
} as const
const files = new Map([
	[
		'src/vocabulary.ts',
		`import { defineVocabulary } from '@fabrika/app/contract'\n\nexport const vocabulary = defineVocabulary(${JSON.stringify(vocabulary)})\n`,
	],
	[
		'src/db/tables.ts',
		`import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)(${JSON.stringify(policies)})
`,
	],
	['src/db/schema.generated.ts', `export const columns = ${JSON.stringify(columns)}\n`],
	[
		'src/app-kit.ts',
		`import { defineApp } from '@fabrika/app/contract'
import { tables } from './db/tables'
import { vocabulary } from './vocabulary'

export const app = defineApp(vocabulary, tables)
`,
	],
	[
		'fabrika.contract.ts',
		`import { app } from './src/app-kit'

export const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
}))
`,
	],
])

test('reads the same streams, person and silence into the artifact as the evaluated contract', () => {
	const read = readContractSource(files)
	const declared = defineVocabulary(vocabulary)
	const tables = defineTables(declared, columns)(policies)
	const evaluated = defineApp(declared, tables).contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }) }))
	expect(canonicalArtifactJson(read)).toBe(canonicalArtifactJson(compileContract(evaluated, tables)))
	expect(read.tables['drafts']).not.toHaveProperty('live')
	expect(read.tables['notes']?.live?.person).toBe('author')
	expect(read.tables['notes']?.live?.streams.length).toBeGreaterThan(1)
	expect(read.tables['notes']?.live?.streams.find((stream) => stream.name === 'notes%reads')?.readers).toEqual({
		view: 'note_readers',
		row: 'note',
		principal: 'who',
	})
	expect(read.tables['notes']?.live?.streams.find((stream) => stream.kind === 'published')?.columns).toEqual(['body', 'kind'])
	expect(read.tables['notes']?.live?.streams.flatMap((stream) => stream.columns)).not.toContain('opened')
})
