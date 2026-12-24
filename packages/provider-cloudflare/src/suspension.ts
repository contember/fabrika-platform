// Taking an application environment on Postgres through Hyperdrive offline (ADR-0065 §10): its Worker serves every
// request itself, so its object's maintenance stops nothing but the jobs. Control writes `FABRIKA_SUSPENDED` as a
// plain-text binding of a new version of the application Worker, the settings write `writeApplicationSecrets` uses,
// which Cloudflare deploys at once with every other binding inherited; then deploys that version again with an
// immediate Durable Object code update, which resets the job object onto it. The answer is Cloudflare's: one version at
// 100% whose settings hold the switch as set. The account token is a secret: never log it, nor an error that holds it.

import { applicationRelease, FABRIKA_SUSPENDED, isSuspended, SUSPENDED_VALUE } from '@fabrika/auth-core'
import type { ProviderApprovedAccess, ProviderSuspension, ProviderSuspensionInput } from '@fabrika/provider-contract'
import { deployServingNow, servingVersion } from './code-update'
import { servesPostgresDatabase } from './contract-support'
import { POSTGRES_DATABASE_SINCE } from './postgres-gate'
import {
	applicationScript,
	cloudflareResult,
	findApplicationScript,
	findSettings,
	readSettings,
	settingsUrl,
	type WorkerSecretsOptions,
} from './worker-secrets'

/** Whether the bindings hold the switch: a plain-text `FABRIKA_SUSPENDED` whose text, where Cloudflare lists it, is set. */
const holdsSwitch = (bindings: readonly { readonly type: string; readonly name: string; readonly [field: string]: unknown }[]): boolean =>
	bindings.some((binding) => {
		if (binding.name !== FABRIKA_SUSPENDED || binding.type !== 'plain_text') return false
		const text = binding['text']
		return text === undefined || isSuspended(text)
	})

/**
 * Set or clear the switch on the environment's application Worker and confirm it serves: the version Cloudflare reports
 * at 100% after the immediate code update, whose settings hold the switch as asked. Answers that version. A switch
 * already as asked writes no version, but the code update and the confirmation still run, so a retry finishes what an
 * interrupted call started.
 */
export async function setApplicationSuspension(
	options: WorkerSecretsOptions,
	environment: { readonly appId: string; readonly env: string },
	suspended: boolean,
	signal: AbortSignal,
): Promise<string> {
	return await setWorkerSuspension(options, await applicationScript(options, environment, signal), suspended, signal)
}

/** `setApplicationSuspension` of the Worker `script` by its remote name. */
export async function setWorkerSuspension(options: WorkerSecretsOptions, script: string, suspended: boolean, signal: AbortSignal): Promise<string> {
	const current = await readSettings(options, script, signal)
	if (holdsSwitch(current.bindings) !== suspended) {
		// Every other binding is inherited from the version that runs, by its type and name; a binding of the switch's name of
		// any type is replaced, so no stale one survives beside it.
		const inherited = current.bindings
			.filter((binding) => binding.name !== FABRIKA_SUSPENDED)
			.map((binding) => ({ type: binding.type, name: binding.name }))
		const written = suspended ? [{ type: 'plain_text', name: FABRIKA_SUSPENDED, text: SUSPENDED_VALUE }] : []
		const body = new FormData()
		body.set('settings', JSON.stringify({ bindings: [...inherited, ...written] }))
		await cloudflareResult(options, `${suspended ? 'setting' : 'clearing'} ${FABRIKA_SUSPENDED} of ${script}`, settingsUrl(options, script), {
			method: 'PATCH',
			body,
			codesOnly: true,
			signal,
		})
	}
	const updated = await deployServingNow(options, script, signal)
	const serving = await servingVersion(options, script, signal)
	if (serving !== updated) {
		throw new Error(`cloudflare: ${script} serves version ${serving}, not ${updated}, which the code update deployed; try again`)
	}
	if (holdsSwitch((await readSettings(options, script, signal)).bindings) !== suspended) {
		throw new Error(`cloudflare: the version ${serving} of ${script} does not hold ${FABRIKA_SUSPENDED} as asked; try again`)
	}
	return serving
}

/** Whether the version that serves the environment's application Worker holds the switch; one that does not exist holds none. */
export async function readApplicationSuspension(
	options: WorkerSecretsOptions,
	environment: { readonly appId: string; readonly env: string },
	signal: AbortSignal,
): Promise<boolean> {
	const script = await findApplicationScript(options, environment, signal)
	if (script === null) return false
	const settings = await findSettings(options, script, signal)
	if (settings === null) return false
	await servingVersion(options, script, signal)
	return holdsSwitch(settings.bindings)
}

/** The application's database as an approved access names it. */
const onPostgres = (access: ProviderApprovedAccess): boolean => access.storage === 'postgres'

const cloudflareEnvironment = (input: ProviderSuspensionInput): { readonly appId: string; readonly env: string } => {
	if (input.environment.kind === 'dev') throw new Error('Cloudflare runs no dev environment (ADR-0049)')
	return { appId: input.environment.appId, env: input.environment.env }
}

/**
 * The switch of an environment on Postgres; one on the object's SQLite is taken offline by its object's maintenance
 * `closed`. Its Worker reads the switch from the release Postgres starts at, so every Postgres environment honours it.
 */
export const createCloudflareSuspension = (options: WorkerSecretsOptions): ProviderSuspension => ({
	covers: onPostgres,
	refusal: (access) => {
		const release = applicationRelease(access)
		return servesPostgresDatabase(release)
			? null
			: `the environment's application pins @fabrika/app ${release}, whose Worker reads no ${FABRIKA_SUSPENDED}: raise its pin to ${POSTGRES_DATABASE_SINCE} or later and deploy`
	},
	set: async (input) => ({ version: await setApplicationSuspension(options, cloudflareEnvironment(input), input.suspended, input.signal) }),
	read: (input) => readApplicationSuspension(options, cloudflareEnvironment(input), input.signal),
})
