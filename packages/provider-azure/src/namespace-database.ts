// A namespace's database: one PostgreSQL Flexible Server that its applications share, as ADR-0014's cheap namespace has
// one. The namespace is the trust boundary, so no server is shared between two of them.
//
// - **Made when it is needed.** The first member whose approved contract needs a database (`contractHasDatabase`) makes
//   it; a namespace without one pays for none. A republish does it before the proxy's work and looks at it after, so the two run at once, and Control
//   republishes before every deploy. A republish that ran out of time stops no deploy, so a deploy with a database looks
//   at the server itself.
// - **Its failure is its own.** A server Azure refuses, or one Control cannot use, is recorded and shown to the operator,
//   and fails no pass: the namespace's other applications deploy, and a route is taken away, without it. Every pass tries
//   again.
// - **Recorded before it is asked for** (ADR-0044), and once more when it first served. A server that served and is gone
//   is never replaced by an empty one: the operator restores it.
// - **Made once and left alone.** Its size is the plan's choice, `Standard_B1ms` unless named. An operator who changes the
//   size, the backups or the availability in Azure keeps the change. Control deletes no server.
// - **The administrator's password is derived**, never stored: HMAC-SHA-256 of the server's name under the
//   installation's database key, which only Control's vault holds. The application's own roles derive theirs from it in
//   turn (ADR-0017), so the key must never change while a server lives.
// - **In the applications' network**, in one subnet with the other namespaces' servers, with no public endpoint. An
//   application of another namespace can open a connection to it; what stops it is the password and TLS, not the network.

import type { ContractArtifact } from '@fabrika/auth-core'
import type { ProviderDeploymentNamespace, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { createHmac } from 'node:crypto'
import { contractHasFiles } from './application-files'
import { AzureError } from './azure/arm'
import { DEFAULT_DATABASE_SKU, NAMESPACE_DATABASE_ADMIN, type PostgresClient } from './azure/postgres'
import type { AzureAppTarget, AzureNamespaceTarget } from './codecs'
import { azureNamespaceTargetEnvelope, checkAzureProvisionedNamespace } from './namespace'
import type { AzureDatabaseRefusal } from './namespace-database-refusal'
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

/**
 * Whether a contract keeps anything in the database: its own tables, or what the framework keeps in its tables there
 * (jobs, files, webhooks, relays, rate buckets, notifications), without which the application does not boot.
 */
export function contractHasDatabase(
	contract: Pick<ContractArtifact, 'tables' | 'jobs' | 'files' | 'fileKinds' | 'mounts' | 'procedures' | 'notifications'>,
): boolean {
	if (Object.keys(contract.tables).length > 0 || Object.keys(contract.jobs).length > 0 || contract.notifications === true) return true
	if (contractHasFiles(contract)) return true
	if (Object.values(contract.mounts).some(({ kind }) => kind === 'webhook' || kind === 'relay')) return true
	return Object.values(contract.procedures ?? {}).some(({ rate }) => Object.values(rate).some((bucket) => bucket !== null))
}

/** Whether a member's approved contract keeps anything in the database. */
export const needsAzureDatabase = (members: readonly ProviderNamespaceMember[]): boolean =>
	members.some(({ access }) => access !== undefined && contractHasDatabase(access.contract))

/** Which server is looked at, and the network it must be in. */
export interface AzureDatabaseLookInput {
	readonly namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>
	readonly installation: AzureAppTarget
	readonly virtualNetwork: string
	readonly clients: { readonly databases: Pick<PostgresClient, 'getServer' | 'subnetId'> }
	readonly signal: AbortSignal
}

/** What one look found: a server that is `refused` is not the one Control asked for, or is down. */
export type AzureDatabaseLook = { readonly state: 'absent' | 'working' | 'ready' } | {
	readonly state: 'refused'
	readonly reason: AzureDatabaseRefusal
}

/** One look at a namespace's server. */
export async function lookAtAzureDatabase(input: AzureDatabaseLookInput): Promise<AzureDatabaseLook> {
	const { databases } = input.clients
	const server = await databases.getServer(azureNamespaceDatabaseServer(input.installation, input.namespace), input.signal)
	if (server === null) return { state: 'absent' }
	const refused = (reason: AzureDatabaseRefusal): AzureDatabaseLook => ({ state: 'refused', reason })
	if (server.location !== input.installation.location) return refused('ServerInOtherLocation')
	// While it is being made Azure may leave both out; a server that serves has them.
	const subnet = databases.subnetId(input.virtualNetwork).toLowerCase()
	const elsewhere = server.subnetId === undefined ? server.state === 'ready' : server.subnetId.toLowerCase() !== subnet
	if (elsewhere) return refused('ServerInOtherSubnet')
	const foreign = server.administrator === undefined ? server.state === 'ready' : server.administrator !== NAMESPACE_DATABASE_ADMIN
	if (foreign) return refused('ServerOfOtherAdministrator')
	return server.state === 'down' ? refused('ServerDown') : { state: server.state }
}

export interface AzureDatabaseStepInput extends AzureProxyStepInput {
	readonly members: readonly ProviderNamespaceMember[]
	readonly virtualNetwork: string
	/** A credential: never logged, never recorded. */
	readonly databaseKey: string
	readonly clients: { readonly databases: PostgresClient }
}

/** Where a pass left the server: `settled` when it serves, is refused, or no member needs one. */
export interface AzureDatabaseStep {
	readonly namespace: ProviderDeploymentNamespace
	readonly settled: boolean
	/** Azure's code where it did not take this pass's request but may show a server later. */
	readonly notTaken?: string
}

/** Records how far the server is and why it is refused; nothing where the target says so already. */
async function recorded(
	input: AzureDatabaseStepInput,
	target: AzureNamespaceTarget,
	databaseState: AzureNamespaceTarget['databaseState'],
	databaseRefusal?: string,
): Promise<ProviderDeploymentNamespace> {
	if (target.databaseState === databaseState && target.databaseRefusal === databaseRefusal) return input.namespace
	const namespace = { ...input.namespace, target: azureNamespaceTargetEnvelope({ ...target, databaseState, databaseRefusal }) }
	await input.events.checkpoint(namespace)
	return namespace
}

/** What a failed call says of the server: Azure's code, and whether a later look may be answered. */
function refusalOf(error: unknown, signal: AbortSignal): { readonly code: string; readonly later: boolean } {
	// A pass that was cut off says nothing of the server, and what is not Azure's answer is a fault of the pass.
	if (!(error instanceof AzureError) || signal.aborted) throw error
	// 409 is most likely an earlier request for the server, which Azure does not show yet (unverified).
	return { code: error.code, later: error.retryable || error.status === 409 }
}

/** Asks for the namespace's server where a member needs one and there is none. It waits for nothing. */
export async function startAzureDatabase(input: AzureDatabaseStepInput): Promise<AzureDatabaseStep> {
	const { installation, signal } = input
	const stored = checkAzureProvisionedNamespace(input.namespace, installation, input.proxySource)
	// What was refused for a member that has left stops nobody any more.
	if (!needsAzureDatabase(input.members)) return { namespace: await recorded(input, stored, stored.databaseState), settled: true }
	const name = azureNamespaceDatabaseServer(installation, input.namespace)
	const { databases } = input.clients
	let { namespace } = input
	try {
		if ((await databases.getServer(name, signal)) !== null) {
			return { namespace: await recorded(input, stored, stored.databaseState ?? 'requested', stored.databaseRefusal), settled: false }
		}
		if (stored.databaseState === 'ready') {
			const gone: AzureDatabaseRefusal = 'ServerGone'
			return { namespace: await recorded(input, stored, 'ready', gone), settled: true }
		}
		namespace = await recorded(input, stored, 'requested', stored.databaseRefusal)
		await input.events.boundary()
		const { databaseSku: sku = DEFAULT_DATABASE_SKU } = stored
		const password = azureDatabasePassword(input.databaseKey, name)
		await databases.putServer(name, { location: installation.location, sku, virtualNetwork: input.virtualNetwork, password }, signal)
	} catch (error) {
		const refusal = refusalOf(error, signal)
		if (refusal.later) return { namespace, settled: false, notTaken: refusal.code }
		const target = checkAzureProvisionedNamespace(namespace, installation, input.proxySource)
		return { namespace: await recorded({ ...input, namespace }, target, target.databaseState, refusal.code), settled: true }
	}
	const target = checkAzureProvisionedNamespace(namespace, installation, input.proxySource)
	return { namespace: await recorded({ ...input, namespace }, target, 'requested'), settled: false }
}

/**
 * One look at the server `startAzureDatabase` asked for, recorded. `ranOut` marks the last look of a pass that waited:
 * a server Azure still does not show is then recorded as refused, with the code its request met. Left unsettled, it
 * would keep the namespace from `ready`, and so every application in it from a deploy, for as long as it is missing.
 */
export async function followAzureDatabase(
	input: AzureDatabaseStepInput,
	ranOut?: Pick<AzureDatabaseStep, 'notTaken'>,
): Promise<AzureDatabaseStep> {
	const { namespace } = input
	if (!needsAzureDatabase(input.members)) return { namespace, settled: true }
	const target = checkAzureProvisionedNamespace(namespace, input.installation, input.proxySource)
	const gone: AzureDatabaseRefusal = 'ServerGone'
	const notMade: AzureDatabaseRefusal = 'ServerNotMade'
	let refusal: string | undefined
	try {
		const look = await lookAtAzureDatabase(input)
		if (look.state === 'ready') return { namespace: await recorded(input, target, 'ready'), settled: true }
		if (look.state === 'refused') refusal = look.reason
		if (look.state === 'absent' && target.databaseState === 'ready') refusal = gone
		else if (look.state === 'absent' && ranOut !== undefined) refusal = ranOut.notTaken ?? notMade
	} catch (error) {
		const { code, later } = refusalOf(error, input.signal)
		if (!later || ranOut !== undefined) refusal = code
	}
	// Not there yet, or being made: a later look or the next pass, which asks again for a request that was lost.
	if (refusal === undefined) return { namespace, settled: false }
	return { namespace: await recorded(input, target, target.databaseState, refusal), settled: true }
}
