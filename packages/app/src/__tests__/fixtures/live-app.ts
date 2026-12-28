// An application whose open pages learn of changes (ADR-0105): the Cloudflare fixture's notes table and a member SPA.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { scoped } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { z } from 'zod/v4'
import { columns } from '../cloudflare-fixture/src/db/schema.generated'

export const liveVocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { workspace: {}, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read notes', 'notes.write': 'Write notes' },
	roles: { editor: { grants: ['notes.read', 'notes.write'] } },
	realtime: true,
})

export const liveTables = defineTables(liveVocabulary, columns)({
	notes: {
		scope: { dimension: 'note', key: 'id', in: { dimension: 'workspace', column: 'workspace_id' } },
		actions: { read: 'notes.read', insert: 'notes.write', update: 'notes.write' },
		insert: ['title'],
		update: ['title'],
		version: 'version',
		createdBy: 'created_by',
	},
})

export const liveContract = defineApp(liveVocabulary, liveTables).contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	health: c.health('/healthz'),
}))

export const liveApp = () => serve(liveContract, { database: scoped(liveTables) })

const quietVocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { workspace: {}, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read' },
	roles: {},
})
const quietTables = defineTables(quietVocabulary, columns)({
	notes: { scope: { dimension: 'note', key: 'id', in: { dimension: 'workspace', column: 'workspace_id' } }, actions: { read: 'notes.read' } },
})

/** The same application before it turned `realtime` on. */
export const quietApp = () =>
	serve(defineApp(quietVocabulary, quietTables).contract((c) => ({ health: c.health('/healthz') })), { database: scoped(quietTables) })

const Person = z.strictObject({ person: z.string() })

/** The same with `POST /api/people.remove`, which waits for `commit` after it asked to end somebody's connections. */
export const removingApp = (commit: () => Promise<void>) => {
	const app = defineApp(liveVocabulary, liveTables)
	const people = app.group({ callers: ['human'] }, (r) => ({
		remove: r.mutation({ input: Person, output: Person, access: { action: 'notes.write', app: true } })
			.handle(async ({ input, ctx }) => {
				ctx.live.close(input.person)
				await commit()
				return input
			}),
	}))
	const contract = app.contract((c) => ({
		web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
		api: c.rpc('/api', { people }),
		health: c.health('/healthz'),
	}))
	return serve(contract, { database: scoped(liveTables) })
}
