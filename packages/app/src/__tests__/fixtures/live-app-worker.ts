// The Worker of `live-workerd.test.ts` that is a whole application with `realtime`, on the object's SQLite or, with the
// variable `POSTGRES`, on Postgres. The latter never connects: a handshake and a renewal read no row.

import { type ApplicationState, createContractWorker, FabrikaApplication as RealApplication } from '../../cloudflare'
import { createPostgresContractWorker } from '../../cloudflare-postgres'
import { liveApp } from './live-app'

export { FabrikaLiveObject } from '../../cloudflare'

/** The bucket the object keeps its maintenance state and migration record in, as far as it reads them. */
const stored = new Map<string, { readonly etag: string; readonly text: () => Promise<string> }>()
const bucket = {
	get: (key: string) => Promise.resolve(stored.get(key) ?? null),
	put(key: string, value: string) {
		const object = { etag: String(stored.size + 1), text: () => Promise.resolve(value) }
		stored.set(key, object)
		return Promise.resolve(object)
	},
}

export class FabrikaApplication extends RealApplication {
	constructor(state: ApplicationState, env: Readonly<Record<string, unknown>>) {
		super(state, { ...env, FABRIKA_FILES: bucket })
	}
}

const load = () => Promise.resolve({ default: liveApp() })
/** The object puts live triggers on the table, so it has to be there. */
const notes = `CREATE TABLE notes (
	id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, created_by TEXT NOT NULL, version INTEGER NOT NULL
) STRICT;`
const [sqlite, postgres] = [
	createContractWorker(load, { migrations: [{ name: '20261022120000_notes.sql', sql: notes }] }),
	createPostgresContractWorker(load),
]

export default {
	fetch(request: Request, env: Readonly<Record<string, unknown>>, exec: Parameters<typeof sqlite.fetch>[2]): Promise<Response> {
		if (env['POSTGRES'] === undefined) return sqlite.fetch(request, env, exec)
		return postgres.fetch(request, applicationOnPostgres(env), exec)
	},
}

let onPostgres: Readonly<Record<string, unknown>> | undefined
/** One object for the isolate, as `env` itself is: the runtime boots once for each. */
function applicationOnPostgres(env: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	onPostgres ??= { ...env, FABRIKA_DATABASE: { connectionString: 'postgres://nobody@127.0.0.1:1/none' } }
	return onPostgres
}
