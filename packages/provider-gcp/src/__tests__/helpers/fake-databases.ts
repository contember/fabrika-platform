// A Cloud SQL in memory, for the tests of what uses its client; the client's own requests are tested against the fake
// Google APIs. A created instance is `working` until the test says otherwise.

import type { CloudSqlClient, DatabaseInstance, DatabaseInstanceRequest } from '../../google/cloud-sql'

export function fakeDatabases() {
	const instances = new Map<string, DatabaseInstance>()
	const creates: { readonly name: string; readonly request: DatabaseInstanceRequest }[] = []
	/** What the next calls fail with: every read, every create. */
	const state: { getFailure: Error | null; createFailure: Error | null } = { getFailure: null, createFailure: null }
	const client: CloudSqlClient = {
		getInstance: async (name) => {
			if (state.getFailure !== null) throw state.getFailure
			return instances.get(name) ?? null
		},
		createInstance: async (name, request) => {
			creates.push({ name, request })
			if (state.createFailure !== null) throw state.createFailure
			if (!instances.has(name)) instances.set(name, { state: 'working', region: request.region, labels: request.labels, connected: false })
		},
	}
	/** Changes the instance `name`, by default into one that serves. */
	const settle = (name: string, change: Partial<DatabaseInstance> = {}): void => {
		const instance = instances.get(name)
		if (instance === undefined) throw new Error(`no instance ${name}`)
		instances.set(name, { ...instance, state: 'ready', connected: true, ...change })
	}
	return { client, instances, creates, state, settle }
}
