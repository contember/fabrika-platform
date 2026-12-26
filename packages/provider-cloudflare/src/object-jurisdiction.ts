// The jurisdiction an environment's objects are in, before Control has recorded it (`ControlProvider.objectJurisdiction`,
// ADR-0113). It is part of each object's id, so a wrong answer opens other, empty objects: anything unclear throws.

import { FABRIKA_APPLICATION_JURISDICTION, parseApplicationJurisdiction } from '@fabrika/auth-core'
import { z } from 'zod'
import type { DataJurisdiction } from './data-jurisdiction'
import { objectHolders } from './environment-remains'
import type { DeploymentNames } from './platform-names'
import { findApplicationScript, readSettings, type WorkerSecretsOptions } from './worker-secrets'

const variableSchema = z.object({ type: z.literal('plain_text'), name: z.literal(FABRIKA_APPLICATION_JURISDICTION), text: z.string() }).passthrough()

/** The jurisdiction a Worker's own bindings say its objects are in, or null for none. */
export const boundObjectJurisdiction = (bindings: readonly unknown[]): DataJurisdiction | null => {
	const [value] = bindings.flatMap((binding) => {
		const parsed = variableSchema.safeParse(binding)
		return parsed.success ? [parsed.data.text] : []
	})
	return parseApplicationJurisdiction(value)
}

/** Where the environment's objects are, or `created`, where they will be, when the account holds none of it. */
export async function environmentObjectJurisdiction(
	options: WorkerSecretsOptions,
	names: DeploymentNames,
	created: DataJurisdiction | null,
	signal: AbortSignal,
): Promise<DataJurisdiction | null> {
	const { app, env } = names.self
	const script = await findApplicationScript(options, { appId: app, env }, signal)
	if (script !== null) return boundObjectJurisdiction((await readSettings(options, script, signal)).bindings)
	if (created === null) return null
	const [holder] = (await objectHolders(options, names, signal)).own
	if (holder === undefined) return created
	throw new Error(
		`cloudflare: the Worker ${holder} holds objects of \`${app}@${env}\` and no proxy Worker names it, so the platform cannot tell their data jurisdiction; delete that Worker if a failed first deploy left it, or restore the environment's proxy`,
	)
}
