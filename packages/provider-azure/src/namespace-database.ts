// A namespace's database: one PostgreSQL Flexible Server that its applications share, as ADR-0014's cheap namespace has
// one. The namespace is the trust boundary, so no server is shared between two of them.
//
// - **Made when it is needed.** The first member whose approved contract has a table makes it; a namespace without one
//   pays for none. A republish does it before the proxy's work and looks at it after, so the two run at once, and Control
//   republishes before every deploy: a deploy finds the server ready or is told that it is not.
// - **Recorded before it is asked for** (ADR-0044), and once more when it first served. A server that served and is gone
//   is never replaced by an empty one: the operator restores it.
// - **Made once and left alone.** Its size is the plan's choice, `Standard_B1ms` unless named. An operator who changes the
//   size, the backups or the availability in Azure keeps the change. Control deletes no server.
// - **The administrator's password is derived**, never stored: HMAC-SHA-256 of the server's name under the
//   installation's database key, which only Control's vault holds. The application's own roles derive theirs from it in
//   turn (ADR-0017), so the key must never change while a server lives.
// - **In the applications' network**, in one subnet with the other namespaces' servers, with no public endpoint. An
//   application of another namespace can open a connection to it; what stops it is the password and TLS, not the network.

import { type ProviderDeploymentNamespace, ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
import { createHmac } from 'node:crypto'
import { AzureError } from './azure/arm'
import { DEFAULT_DATABASE_SKU, NAMESPACE_DATABASE_ADMIN, type PostgresClient } from './azure/postgres'
import type { AzureNamespaceTarget } from './codecs'
import { azureNamespaceTargetEnvelope, checkAzureProvisionedNamespace } from './namespace'
import type { AzureProxyStepInput } from './proxy-attempt'
import { azureNamespaceDatabaseServer } from './resources'

/** The key the servers' passwords are derived from, in the form `install` makes it. */
const DATABASE_KEY = /^[0-9a-f]{64}$/

/** The database key as Control's configuration names it; one of another form is refused and never quoted. */
export function checkAzureDatabaseKey(key: string): string {
	if (!DATABASE_KEY.test(key)) throw new Error('azure: the database key is not 64 hexadecimal digits')
	return key
}

/** The password of `server`'s administrator. The prefix holds the three kinds of character Azure asks for. */
export const azureDatabasePassword = (key: string, server: string): string =>
	`Fd1${createHmac('sha256', checkAzureDatabaseKey(key)).update(`fabrika-azure-database:${server}`, 'utf8').digest('hex')}`

/** Whether a member's approved contract keeps anything in the database. */
export const needsAzureDatabase = (members: readonly ProviderNamespaceMember[]): boolean =>
	members.some(({ access }) => access !== undefined && Object.keys(access.contract.tables).length > 0)

export interface AzureDatabaseStepInput extends AzureProxyStepInput {
	readonly members: readonly ProviderNamespaceMember[]
	readonly virtualNetwork: string
	/** A credential: never logged, never recorded. */
	readonly databaseKey: string
	readonly clients: { readonly databases: PostgresClient }
}

async function recorded(
	input: AzureDatabaseStepInput,
	target: AzureNamespaceTarget,
	databaseState: AzureNamespaceTarget['databaseState'],
): Promise<ProviderDeploymentNamespace> {
	if (target.databaseState === databaseState) return input.namespace
	const namespace = { ...input.namespace, target: azureNamespaceTargetEnvelope({ ...target, databaseState }) }
	await input.events.checkpoint(namespace)
	return namespace
}

const refused = (message: string): ProviderNamespaceError => new ProviderNamespaceError(`azure: ${message}`, 'azureDatabase', false)

/** Asks for the namespace's server where a member needs one and there is none. It waits for nothing. */
export async function startAzureDatabase(input: AzureDatabaseStepInput): Promise<ProviderDeploymentNamespace> {
	if (!needsAzureDatabase(input.members)) return input.namespace
	const { installation, signal } = input
	const target = checkAzureProvisionedNamespace(input.namespace, installation, input.proxySource)
	const name = azureNamespaceDatabaseServer(installation, input.namespace)
	const { databases } = input.clients
	if ((await databases.getServer(name, signal)) !== null) return recorded(input, target, target.databaseState ?? 'requested')
	if (target.databaseState === 'ready') {
		throw refused(`the database server ${name} is gone and its data with it: restore it under the same name; Control makes no empty one in its place`)
	}
	const namespace = await recorded(input, target, 'requested')
	await input.events.boundary()
	const { databaseSku: sku = DEFAULT_DATABASE_SKU } = target
	const password = azureDatabasePassword(input.databaseKey, name)
	try {
		await databases.putServer(name, { location: installation.location, sku, virtualNetwork: input.virtualNetwork, password }, signal)
	} catch (error) {
		// Most likely the server of an earlier request, which Azure does not show yet (unverified): it is read later.
		if (!(error instanceof AzureError) || error.status !== 409) throw error
	}
	return namespace
}

/** One look at the server `startAzureDatabase` asked for: `none` where no member needs one. */
export async function followAzureDatabase(
	input: AzureDatabaseStepInput,
): Promise<{ readonly namespace: ProviderDeploymentNamespace; readonly state: 'none' | 'pending' | 'ready' }> {
	const { installation, namespace } = input
	if (!needsAzureDatabase(input.members)) return { namespace, state: 'none' }
	const target = checkAzureProvisionedNamespace(namespace, installation, input.proxySource)
	const name = azureNamespaceDatabaseServer(installation, namespace)
	const { databases } = input.clients
	const server = await databases.getServer(name, input.signal)
	// Not there yet, or a request that was lost: the next pass asks again.
	if (server === null) return { namespace, state: 'pending' }
	const its = `the database server ${name}`
	if (server.location !== installation.location) throw refused(`${its} exists in another location`)
	// While it is being made Azure may leave both out; a server that serves has them.
	const subnet = databases.subnetId(input.virtualNetwork).toLowerCase()
	const elsewhere = server.subnetId === undefined ? server.state === 'ready' : server.subnetId.toLowerCase() !== subnet
	if (elsewhere) throw refused(`${its} is not in the applications' database subnet`)
	const foreign = server.administrator === undefined ? server.state === 'ready' : server.administrator !== NAMESPACE_DATABASE_ADMIN
	if (foreign) throw refused(`${its} has another administrator than fabrika's`)
	if (server.state === 'down') throw refused(`${its} is stopped, disabled or being removed: start it in Azure, then reconcile the namespace`)
	if (server.state === 'working') return { namespace, state: 'pending' }
	return { namespace: await recorded(input, target, 'ready'), state: 'ready' }
}
