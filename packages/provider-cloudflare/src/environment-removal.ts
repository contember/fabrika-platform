// What an environment's removal deletes on the account (`ControlProvider.removeEnvironment`): the Hyperdrive config of an
// environment on Postgres, which holds no data but carries the runtime role's password, and which a later environment of
// the same name would otherwise adopt as its own. The platform deletes no Worker, bucket or database of an environment
// (ADR-0034); the operator's database, its schema and roles stay the operator's, and the answer says what stays and how
// the operator drops it. Part of the oblaka-free `./runner` entry, which Control's Worker bundles.

import type { AppEnvironment } from '@fabrika/auth-core'
import { environmentDatabaseRoleNames } from '@fabrika/platform-node/sql'
import type { ProviderEnvironmentRemoval } from '@fabrika/provider-contract'
import { z } from 'zod'
import { configNamed, deleteHyperdriveConfig, hyperdriveConfigName, permittedHyperdriveConfigs } from './database'
import { objectHolders, workerBindings, workerExists } from './environment-remains'
import { applicationPrefix, type DeploymentNames, foreignApplication, remoteEnvironment } from './platform-names'
import { proxyScriptName, type WorkerSecretsOptions } from './worker-secrets'

export interface EnvironmentRemovalInput {
	readonly self: AppEnvironment
	/** The database the environment's approved access names; only an environment on Postgres has a Hyperdrive config. */
	readonly storage: 'sqlite' | 'postgres'
	/** Every Cloudflare deployment in Control's registry: a name another one holds is never deleted. */
	readonly installation: readonly AppEnvironment[]
	/** Only whether a Worker still holds the config: nothing is deleted, and `removed` has no lines. */
	readonly check?: boolean
}

/** A Hyperdrive binding as a Worker's settings answer it; one whose config Cloudflare leaves out may be this environment's. */
const hyperdriveBindingSchema = z.object({ type: z.literal('hyperdrive'), id: z.string().optional() }).passthrough()

/**
 * Deletes the Hyperdrive config `<prefix><env>-<app>-database` of an environment on Postgres once no Worker of it
 * exists, and names what stays in the operator's database.
 *
 * - Its Workers are `<prefix><env>-<app>` and its proxy, whatever they bind, and any other Worker that binds the config:
 *   a config with its own `resources` authors its Worker's name, which Control does not know. Such a Worker is found as
 *   `environmentRemains` finds it (`objectHolders`: every application Worker holds a Durable Object namespace), and its
 *   binding of this config says that it is this environment's, not one another application left behind.
 * - Only an environment whose approved access is Postgres is asked about Hyperdrive, so an environment on SQLite, whose
 *   token may lack Hyperdrive permission, is deleted as before without a Hyperdrive call. Control refuses a change of
 *   storage once a run deployed, so an environment on SQLite had a config only if a Postgres deploy of it failed after
 *   `provision-database`, before it changed to SQLite. That config is the operator's to delete (`cloudflare-platform.md`).
 * - While one of them exists, the answer is `running`, naming each and how to delete it: the application Worker
 *   binds the config, and deleting it would take the database from a Worker that still serves. The operator deletes the
 *   Workers first, in the order every environment's removal documents (resources at the provider, then the environment,
 *   `deployment-namespaces.md`), and deletes the environment again. Deleting the registration first instead would
 *   leave a config that carries the runtime role's password with no environment through which Control finds it again.
 *   An environment on SQLite holds nothing of the kind, so its delete is asked nothing and waits for nothing.
 * - A config already gone is no error. A token without Hyperdrive permission (403) deletes nothing and blocks nothing:
 *   the config is named among what stays, for the operator to delete with Cloudflare's own tools.
 */
export async function removeEnvironment(
	options: WorkerSecretsOptions,
	input: EnvironmentRemovalInput,
	signal: AbortSignal,
): Promise<ProviderEnvironmentRemoval> {
	if (input.storage !== 'postgres') return { state: 'none' }
	const { self, installation } = input
	const namePrefix = options.namePrefix ?? ''
	const names: DeploymentNames = { self, installation, namePrefix }
	const env = remoteEnvironment(namePrefix, self.env)
	const prefix = applicationPrefix(namePrefix, self)
	const name = hyperdriveConfigName(namePrefix, self)
	const named = [prefix, proxyScriptName(self.app, env)]
	const running: string[] = []
	for (const script of named) {
		if (await workerExists(options, script, signal)) running.push(script)
	}
	// A deployment sharing this environment's prefix makes the config's name another's, as in `environmentRemains`.
	const configs = foreignApplication(prefix, names) === null ? await permittedHyperdriveConfigs(options, signal) : []
	const id = configs === null ? null : configNamed(configs, name)
	if (id !== null) running.push(...await otherWorkersBinding(options, { names, known: named, config: id }, signal))
	if (running.length > 0) {
		const one = running.length === 1
		const workers = running.map((script) => `\`${script}\``).join(' and ')
		const commands = running.map((script) => `\`wrangler delete --name ${script}\``).join(', ')
		return {
			state: 'running',
			running: `${one ? 'the Worker' : 'the Workers'} ${workers} of the environment still ${one ? 'exists' : 'exist'}, and the application Worker `
				+ `binds the environment's Hyperdrive config \`${name}\`, which this delete removes. Delete ${one ? 'that Worker' : 'those Workers'} `
				+ `in Cloudflare first (${commands}, or the dashboard), then delete the environment again`,
		}
	}
	if (input.check === true) return { state: 'removed', removed: [], kept: [] }
	const kept = [await databaseLeft(self.app, env)]
	const forbidden =
		`the Hyperdrive config \`${name}\`, if the account holds it: the account token may not read or delete Hyperdrive configs (Hyperdrive Edit), so delete it with Cloudflare's own tools; it holds the runtime role's password`
	if (configs === null) return { state: 'removed', removed: [], kept: [forbidden, ...kept] }
	if (id === null) return { state: 'removed', removed: [], kept }
	const deleted = await deleteHyperdriveConfig(options, { id, name }, signal)
	if (deleted === 'forbidden') return { state: 'removed', removed: [], kept: [forbidden, ...kept] }
	return { state: 'removed', removed: deleted === 'deleted' ? [`the Hyperdrive config \`${name}\``] : [], kept }
}

/** The Workers beside `known` that bind the Hyperdrive config `config`. A namespace may outlive its Worker, which then reads as gone. */
async function otherWorkersBinding(
	options: WorkerSecretsOptions,
	input: { readonly names: DeploymentNames; readonly known: readonly string[]; readonly config: string },
	signal: AbortSignal,
): Promise<readonly string[]> {
	const { own, reachable } = await objectHolders(options, input.names, signal)
	const binding: string[] = []
	for (const script of [...own, ...reachable]) {
		if (input.known.includes(script)) continue
		const bindings = await workerBindings(options, script, signal)
		const binds = (bindings ?? []).some((candidate) => {
			const parsed = hyperdriveBindingSchema.safeParse(candidate)
			return parsed.success && (parsed.data.id ?? input.config) === input.config
		})
		if (binds) binding.push(script)
	}
	return binding
}

/** What stays in the operator's database, and the statements that drop it, run with the provisioning credential. */
async function databaseLeft(app: string, scope: string): Promise<string> {
	const roles = await environmentDatabaseRoleNames(app, scope)
	return `the schema \`${roles.schema}\` with its data and the roles \`${roles.migration}\`, \`${roles.runtime}\` and \`${roles.standby}\` in the operator's Postgres database: the platform drops none of them. To drop them, with the provisioning credential: \`SET ROLE ${roles.migration}; DROP SCHEMA ${roles.schema} CASCADE; DROP OWNED BY ${roles.migration}; RESET ROLE; DROP ROLE ${roles.standby}, ${roles.runtime}, ${roles.migration};\``
}
