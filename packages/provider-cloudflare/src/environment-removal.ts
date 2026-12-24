// What an environment's removal deletes on the account (`ControlProvider.removeEnvironment`): the Hyperdrive config of an
// environment on Postgres, which holds no data but carries the runtime role's password, and which a later environment of
// the same name would otherwise adopt as its own. The platform deletes no Worker, bucket or database of an environment
// (ADR-0034); the operator's database, its schema and roles stay the operator's, and the answer says what stays and how
// the operator drops it. Part of the oblaka-free `./runner` entry, which Control's Worker bundles.

import type { AppEnvironment } from '@fabrika/auth-core'
import { environmentDatabaseRoleNames } from '@fabrika/platform-node/sql'
import type { ProviderEnvironmentRemoval } from '@fabrika/provider-contract'
import { configNamed, deleteHyperdriveConfig, hyperdriveConfigName, permittedHyperdriveConfigs } from './database'
import { workerExists } from './environment-remains'
import { applicationPrefix, foreignApplication, remoteEnvironment } from './platform-names'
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

/**
 * Deletes the Hyperdrive config `<prefix><env>-<app>-database` of an environment on Postgres once neither of its Workers
 * (`<prefix><env>-<app>` and its proxy) exists, and names what stays in the operator's database.
 *
 * - Only an environment whose approved access is Postgres is asked about Hyperdrive, so an environment on SQLite, whose
 *   token may lack Hyperdrive permission, is deleted as before without a Hyperdrive call. Control refuses a change of
 *   storage once a run deployed, so an environment on SQLite had a config only if a Postgres deploy of it failed after
 *   `provision-database`, before it changed to SQLite. That config is the operator's to delete (`cloudflare-platform.md`).
 * - While a Worker of the environment exists, the answer is `running`, naming each and how to delete it: the Worker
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
	const env = remoteEnvironment(namePrefix, self.env)
	const prefix = applicationPrefix(namePrefix, self)
	const running: string[] = []
	for (const script of [prefix, proxyScriptName(self.app, env)]) {
		if (await workerExists(options, script, signal)) running.push(script)
	}
	if (running.length > 0) {
		const one = running.length === 1
		const named = running.map((script) => `\`${script}\``).join(' and ')
		const commands = running.map((script) => `\`wrangler delete --name ${script}\``).join(', ')
		const config = hyperdriveConfigName(namePrefix, self)
		return {
			state: 'running',
			running: `${one ? 'the Worker' : 'the Workers'} ${named} of the environment still ${one ? 'exists' : 'exist'}, and the application Worker `
				+ `binds the environment's Hyperdrive config \`${config}\`, which this delete removes. Delete ${one ? 'that Worker' : 'those Workers'} `
				+ `in Cloudflare first (${commands}, or the dashboard), then delete the environment again`,
		}
	}
	if (input.check === true) return { state: 'removed', removed: [], kept: [] }
	const kept = [await databaseLeft(self.app, env)]
	// A deployment sharing this environment's prefix makes the name another's, as in `environmentRemains`.
	if (foreignApplication(prefix, { self, installation, namePrefix }) !== null) return { state: 'removed', removed: [], kept }
	const name = hyperdriveConfigName(namePrefix, self)
	const forbidden =
		`the Hyperdrive config \`${name}\`, if the account holds it: the account token may not read or delete Hyperdrive configs (Hyperdrive Edit), so delete it with Cloudflare's own tools; it holds the runtime role's password`
	const configs = await permittedHyperdriveConfigs(options, signal)
	if (configs === null) return { state: 'removed', removed: [], kept: [forbidden, ...kept] }
	const id = configNamed(configs, name)
	if (id === null) return { state: 'removed', removed: [], kept }
	const deleted = await deleteHyperdriveConfig(options, { id, name }, signal)
	if (deleted === 'forbidden') return { state: 'removed', removed: [], kept: [forbidden, ...kept] }
	return { state: 'removed', removed: deleted === 'deleted' ? [`the Hyperdrive config \`${name}\``] : [], kept }
}

/** What stays in the operator's database, and the statements that drop it, run with the provisioning credential. */
async function databaseLeft(app: string, scope: string): Promise<string> {
	const roles = await environmentDatabaseRoleNames(app, scope)
	return `the schema \`${roles.schema}\` with its data and the roles \`${roles.migration}\`, \`${roles.runtime}\` and \`${roles.standby}\` in the operator's Postgres database: the platform drops none of them. To drop them, with the provisioning credential: \`SET ROLE ${roles.migration}; DROP SCHEMA ${roles.schema} CASCADE; DROP OWNED BY ${roles.migration}; RESET ROLE; DROP ROLE ${roles.standby}, ${roles.runtime}, ${roles.migration};\``
}
