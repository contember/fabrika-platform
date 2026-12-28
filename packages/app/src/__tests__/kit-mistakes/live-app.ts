import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import type { TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'

interface DB {
	letters: { id: string; title: string }
}

const columns: TypedColumnList<DB> = { letters: { columns: ['id', 'title'], foreignKeys: [] } }

const vocabulary = defineVocabulary({
	app: 'letters',
	dimensions: { letter: {} },
	actions: { 'letters.read': 'Read letters', 'letters.write': 'Write letters' },
	roles: {},
	realtime: true,
})

export const app = defineApp(
	vocabulary,
	defineTables(vocabulary, columns)({ letters: { scope: { dimension: 'letter' }, actions: { read: 'letters.read' } } }),
)
export const ofLetter = { action: 'letters.read', on: 'letter', from: 'id' } as const
