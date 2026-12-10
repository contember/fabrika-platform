// `wrangler deploy` uploads over any script of the same name, so an application deploy first reads each Worker it would
// upload from the account and refuses one this installation does not own. The name proves nothing in a shared account:
// another installation, or a Worker outside Fabrika, may hold it. Ownership is read from the script itself.

import { FABRIKA_IAM_ISSUER } from '@fabrika/auth-core'
import { z } from 'zod'
import { cloudflareResult, scriptUrl, type WorkerSecretsOptions } from './worker-secrets'

const settingsSchema = z.object({ bindings: z.array(z.object({ type: z.string(), name: z.string() }).passthrough()) }).passthrough()
const plainTextSchema = z.object({ type: z.literal('plain_text'), name: z.string(), text: z.string() }).passthrough()

/**
 * Refuse each of `scripts` that exists in the account without this installation's mark: the plain variable
 * `FABRIKA_IAM_ISSUER` holding `issuer`, which every application Worker and proxy an installation deploys carries and no
 * Worker of another installation or outside Fabrika does. A missing script is free; without an issuer nothing is owned.
 */
export async function assertWorkersOwned(
	options: WorkerSecretsOptions,
	issuer: string,
	scripts: readonly string[],
	signal: AbortSignal,
): Promise<void> {
	for (const script of scripts) {
		const what = `reading the settings of ${script}`
		const result = await cloudflareResult(options, what, `${scriptUrl(options, script)}/settings`, { method: 'GET', nullOn: 404, signal })
		if (result === null) continue
		const settings = settingsSchema.safeParse(result)
		if (!settings.success) throw new Error(`cloudflare: ${what}: unexpected response`)
		const marks = settings.data.bindings
			.map((binding) => plainTextSchema.safeParse(binding))
			.flatMap((parsed) => parsed.success && parsed.data.name === FABRIKA_IAM_ISSUER ? [parsed.data.text] : [])
		if (issuer !== '' && marks.length === 1 && marks[0] === issuer) continue
		throw new Error(
			`cloudflare: the Worker ${script} already exists in the account and this installation does not own it (its ${FABRIKA_IAM_ISSUER} is not this installation's); the deploy does not take it over. Give the application another id or environment, or remove that Worker`,
		)
	}
}
