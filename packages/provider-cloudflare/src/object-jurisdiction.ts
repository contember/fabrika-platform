// The jurisdiction an environment's objects are in, before Control has recorded it (`ControlProvider.objectJurisdiction`,
// ADR-0113). It is part of each object's id, so a wrong answer opens other, empty objects: anything unclear throws.

import { boundObjectJurisdiction } from './bound-objects'
import type { DataJurisdiction } from './data-jurisdiction'
import { objectHolders } from './environment-remains'
import type { DeploymentNames } from './platform-names'
import { findBoundApplication, readSettings, type WorkerSecretsOptions } from './worker-secrets'

/** Where the environment's objects are, or `created`, where they will be, when the account holds none of it. */
export async function environmentObjectJurisdiction(
	options: WorkerSecretsOptions,
	names: DeploymentNames,
	created: DataJurisdiction | null,
	signal: AbortSignal,
): Promise<DataJurisdiction | null> {
	const { app, env } = names.self
	const script = await findBoundApplication(options, { appId: app, env }, signal)
	if (script !== null) return boundObjectJurisdiction((await readSettings(options, script, signal)).bindings)
	if (created === null) return null
	const [holder] = (await objectHolders(options, names, signal)).own
	if (holder === undefined) return created
	throw new Error(
		`cloudflare: the Worker ${holder} holds Durable Objects under the names of \`${app}@${env}\`, and no proxy Worker says whose they are, so the platform cannot tell where the environment's data lies. Find out what the Worker belongs to before you change anything: deleting it deletes its data`,
	)
}
