// The Worker of `live-triggers-workerd.test.ts`: an object that boots its database as an application's does, and says
// what each statement told.

import { SQLITE_FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations-sqlite'
import type { SqliteStorage } from '@fabrika/db/sqlite'
import { planSqliteMigrations, type SqliteMigrationTarget } from '@fabrika/db/sqlite-migrate'
import { z } from 'zod/v4'

const bodySchema = z.object({
	migrations: z.array(z.object({ name: z.string(), sql: z.string() })),
	triggers: z.array(z.object({ name: z.string(), table: z.string(), standing: z.string(), reads: z.array(z.string()), sql: z.string() })),
	statements: z.array(z.string()),
})

interface Env {
	readonly OBJECT: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } }
}

export class LiveTriggers {
	readonly #storage: SqliteStorage

	constructor(state: { readonly storage: SqliteStorage }) {
		this.#storage = state.storage
	}

	async fetch(request: Request): Promise<Response> {
		const { migrations, triggers, statements } = bodySchema.parse(await request.json())
		const storage = this.#storage
		const target: SqliteMigrationTarget = {
			exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
			transactionSync: (fn) => storage.transactionSync(fn),
		}
		const bundles = [{ bundle: 'fabrika', migrations: SQLITE_FRAMEWORK_MIGRATIONS }, { bundle: 'app', migrations }]
		const plan = await planSqliteMigrations(target, bundles, triggers)
		plan.apply()
		const told = statements.map((statement) => {
			storage.sql.exec("delete from fabrika_live_changes where topic not like '!%'")
			storage.sql.exec(statement)
			return storage.sql.exec("select topic from fabrika_live_changes where topic not like '!%' order by topic").toArray().map((row) => row['topic'])
		})
		return Response.json({ wrote: plan.writes, told })
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method !== 'POST') return new Response('up')
		return await env.OBJECT.get(env.OBJECT.idFromName('one')).fetch(request)
	},
}
