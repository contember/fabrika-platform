// A Cloud SQL in memory, for the tests of what uses its client; the client's own requests are tested against the fake
// Google APIs. A created instance is `working` until the test says otherwise.

import type { CloudSqlClient, DatabaseInstance, DatabaseInstanceRequest, RecoveryWindow } from '../../google/cloud-sql'
import { TEST_AUTHORITY } from './certificates'

export const FAKE_DATABASE_HOST = '1a23b4cd5e67.1a2b345c6d27.europe-west3.sql.goog'
export const FAKE_DATABASE_ADDRESS = '10.64.16.5'

export function fakeDatabases() {
	const instances = new Map<string, DatabaseInstance>()
	const creates: { readonly name: string; readonly request: DatabaseInstanceRequest }[] = []
	/** The names read, one for each call. */
	const reads: string[] = []
	/** What the next calls fail with: every read, every create. */
	const state: { getFailure: Error | null; createFailure: Error | null } = { getFailure: null, createFailure: null }
	/** What every instance can be restored to: by default any moment, how often it was asked beside it. */
	const recovery: { looks: number; window: () => RecoveryWindow | null } = { looks: 0, window: () => ({ fromMs: 0, toMs: Number.MAX_SAFE_INTEGER }) }
	const client: CloudSqlClient = {
		getInstance: async (name) => {
			reads.push(name)
			if (state.getFailure !== null) throw state.getFailure
			return instances.get(name) ?? null
		},
		createInstance: async (name, request) => {
			creates.push({ name, request })
			if (state.createFailure !== null) throw state.createFailure
			if (!instances.has(name)) instances.set(name, { state: 'working', region: request.region, labels: request.labels, address: null, host: null })
		},
		readRecoveryWindow: async () => {
			recovery.looks += 1
			return recovery.window()
		},
		readAuthorities: async () => [TEST_AUTHORITY],
	}
	/** Changes the instance `name`, by default into one that serves. */
	const settle = (name: string, change: Partial<DatabaseInstance> = {}): void => {
		const instance = instances.get(name)
		if (instance === undefined) throw new Error(`no instance ${name}`)
		instances.set(name, { ...instance, state: 'ready', address: FAKE_DATABASE_ADDRESS, host: FAKE_DATABASE_HOST, ...change })
	}
	return { client, instances, creates, reads, recovery, state, settle }
}
