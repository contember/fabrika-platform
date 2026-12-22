// A namespace's database: one Cloud SQL for PostgreSQL instance that its applications share, as ADR-0014's cheap
// namespace has one.
//
// - **Never shared between two namespaces.** An application's roles are named by its id alone (`app_<id>`, `run_<id>`,
//   ADR-0017) and belong to the whole server, so the same application in two namespaces would contend for them.
// - **Made when it is needed.** The first member whose approved contract needs a database (`contractHasDatabase`) makes it; a
//   namespace without one pays for none. A republish asks for it before the proxy's work and looks at it after, so the two run at once.
// - **Its failure is its own.** An instance Google refuses, or one Control cannot use, is recorded and shown to the
//   operator and fails no pass: the namespace's other applications deploy, and a route is taken away, without it. Every
//   pass tries again.
// - **Waited for once.** While a new instance is being made a pass waits for it, the namespace's other applications too,
//   so the deploy that needs it finds it. One that takes longer than a pass is recorded as late, and from then on, as
//   once it has served, no pass waits: an Admin API that does not answer or a maintenance holds nobody up. The deploy that
//   uses the instance asks Google itself.
// - **Recorded before it is asked for** (ADR-0044), and once more when it first served. One that served and is gone is
//   never replaced by an empty one: the operator restores it.
// - **Made once and left alone.** An operator who changes its size, backups or availability in Google Cloud keeps the
//   change. Control deletes none.
// - **The `postgres` user's password is derived**, never stored: HMAC-SHA-256 of the instance's name under the
//   installation's database key. The applications' roles derive theirs from it in turn (ADR-0017), so the key must never
//   change while an instance lives.
// - **Reached from its own namespace alone**, of all the namespaces, and with no public address. Its endpoint answers in
//   the installation's whole network, so every namespace's pods are kept out of the databases' range, the platform's own
//   database in it (`GCP_EGRESS_POLICY`), and a deploy opens this one address to the namespace again (`deploy.ts`).
//
// UNVERIFIED: that the `postgres` user of Cloud SQL, no superuser but a member of `cloudsqlsuperuser`, may do all that
// ADR-0017 asks of the provisioning credential, and that an instance is ready within the time a deploy waits.

import type { ContractArtifact } from '@fabrika/auth-core'
import type { ProviderDeploymentNamespace, ProviderNamespaceEvents, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { createHmac } from 'node:crypto'
import type { GcpAppTarget, GcpNamespaceTarget } from './codecs'
import type { CloudSqlClient } from './google/cloud-sql'
import { GoogleError } from './google/rest'
import { checkGcpProvisionedTarget, gcpNamespaceTargetEnvelope, type GcpProxySource } from './namespace'
import { gcpDatabaseInstance, gcpHostLabels } from './resources'

/** The key the passwords are derived from, in the form the installation makes it. */
const DATABASE_KEY = /^[0-9a-f]{64}$/

/** The database key as Control's configuration names it; one of another form is refused and never quoted. */
export function checkGcpDatabaseKey(key: string): string {
	if (!DATABASE_KEY.test(key)) throw new Error('gcp: the database key is not 64 hexadecimal digits')
	return key
}

/** The password of the `postgres` user of `instance`. */
export const gcpDatabasePassword = (key: string, instance: string): string =>
	`Fd1${createHmac('sha256', checkGcpDatabaseKey(key)).update(`fabrika-gcp-database:${instance}`, 'utf8').digest('hex')}`

/**
 * Whether a contract keeps anything in the database: its own tables, or what the framework keeps in its tables there
 * (jobs, files, webhooks, relays, rate buckets, notifications), without which the application does not boot. A copy of the
 * Azure provider's `contractHasDatabase`; what the framework stores where is the framework's to say, so both belong
 * beside `ContractArtifact`.
 */
export function contractHasDatabase(
	contract: Pick<ContractArtifact, 'tables' | 'jobs' | 'files' | 'fileKinds' | 'mounts' | 'procedures' | 'notifications'>,
): boolean {
	const { tables, jobs, files, fileKinds = {} } = contract
	if ([tables, jobs, files, fileKinds].some((declared) => Object.keys(declared).length > 0) || contract.notifications === true) return true
	if (Object.values(contract.mounts).some(({ kind }) => kind === 'webhook' || kind === 'relay')) return true
	return Object.values(contract.procedures ?? {}).some(({ rate }) => Object.values(rate).some((bucket) => bucket !== null))
}

/** Whether a member's approved contract keeps anything in the database. */
export const needsGcpDatabase = (members: readonly ProviderNamespaceMember[]): boolean =>
	members.some(({ access }) => access !== undefined && contractHasDatabase(access.contract))

export interface GcpDatabaseContext {
	readonly installation: GcpAppTarget
	readonly proxySource: GcpProxySource
	readonly databases: CloudSqlClient
	/** A credential: never logged, never recorded. */
	readonly databaseKey: string
}

export interface GcpDatabaseInput {
	readonly namespace: ProviderDeploymentNamespace
	readonly members: readonly ProviderNamespaceMember[]
	readonly events: ProviderNamespaceEvents
	readonly signal: AbortSignal
}

/** The refusal of an instance that did not serve within the time a pass waits. */
const LATE = 'InstanceLate'

/** Whether a pass waits for the instance: only while it is being made, and never was refused or late. */
const isAwaited = ({ databaseState, databaseRefusal }: DatabaseRecord): boolean => databaseState !== 'ready' && databaseRefusal === undefined

/** Where a pass left the instance: `settled` when nothing is to be waited for. */
export interface GcpDatabaseStep {
	readonly namespace: ProviderDeploymentNamespace
	readonly settled: boolean
}

type DatabaseRecord = Pick<GcpNamespaceTarget, 'databaseState' | 'databaseRefusal'>

/** Records how far the instance is and why it is refused; nothing where the target says so already. */
async function recorded(context: GcpDatabaseContext, input: GcpDatabaseInput, next: DatabaseRecord): Promise<ProviderDeploymentNamespace> {
	const target = checkGcpProvisionedTarget(input.namespace, context.installation, context.proxySource)
	if (target.databaseState === next.databaseState && target.databaseRefusal === next.databaseRefusal) return input.namespace
	const { databaseState: _state, databaseRefusal: _refusal, ...rest } = target
	const written: GcpNamespaceTarget = {
		...rest,
		...(next.databaseState === undefined ? {} : { databaseState: next.databaseState }),
		...(next.databaseRefusal === undefined ? {} : { databaseRefusal: next.databaseRefusal }),
	}
	const namespace = { ...input.namespace, target: gcpNamespaceTargetEnvelope(written) }
	await input.events.checkpoint(namespace)
	return namespace
}

/** What a failed call says of the instance: Google's code, or `undefined` where a later look may be answered. */
function refusalOf(error: unknown, signal: AbortSignal): string | undefined {
	// A pass that was cut off says nothing of the instance, and what is not Google's answer is a fault of the pass.
	if (!(error instanceof GoogleError) || signal.aborted) throw error
	return error.retryable ? undefined : error.code
}

/** Asks for the namespace's instance where a member needs one and there is none. It waits for nothing. */
export async function startGcpDatabase(context: GcpDatabaseContext, input: GcpDatabaseInput): Promise<GcpDatabaseStep> {
	let { namespace } = input
	if (!needsGcpDatabase(input.members)) return { namespace, settled: true }
	const { databaseState, databaseRefusal } = checkGcpProvisionedTarget(namespace, context.installation, context.proxySource)
	const name = gcpDatabaseInstance(namespace.id, namespace.env)
	try {
		// Whose it is and how it is, the look after the proxy's work says.
		if ((await context.databases.getInstance(name, input.signal)) !== null) return { namespace, settled: false }
		if (databaseState === 'ready') {
			return { namespace: await recorded(context, input, { databaseState, databaseRefusal: 'InstanceGone' }), settled: true }
		}
		namespace = await recorded(context, input, { databaseState: 'requested', ...(databaseRefusal === undefined ? {} : { databaseRefusal }) })
		await input.events.boundary()
		await context.databases.createInstance(name, {
			region: context.installation.region,
			labels: gcpHostLabels(namespace.id, namespace.env),
			password: gcpDatabasePassword(context.databaseKey, name),
		}, input.signal)
	} catch (error) {
		const refusal = refusalOf(error, input.signal)
		if (refusal === undefined) return { namespace, settled: !isAwaited({ databaseState, databaseRefusal }) }
		const state = checkGcpProvisionedTarget(namespace, context.installation, context.proxySource).databaseState
		const record = { ...(state === undefined ? {} : { databaseState: state }), databaseRefusal: refusal }
		return { namespace: await recorded(context, { ...input, namespace }, record), settled: true }
	}
	// Google took the request, so an earlier refusal is over. A late one stays: a second request is not waited for either.
	const record: DatabaseRecord = { databaseState: 'requested', ...(databaseRefusal === LATE ? { databaseRefusal } : {}) }
	return { namespace: await recorded(context, { ...input, namespace }, record), settled: !isAwaited(record) }
}

/** Records that the instance did not serve within the pass's wait, so that no later pass waits for it. */
export async function giveUpGcpDatabase(context: GcpDatabaseContext, input: GcpDatabaseInput): Promise<ProviderDeploymentNamespace> {
	return recorded(context, input, { databaseState: 'requested', databaseRefusal: LATE })
}

/** What Google shows of a namespace's instance: `ready` when an application can use it, `refused` with the reason. */
export type GcpDatabaseLook =
	| { readonly state: 'absent' }
	| { readonly state: 'working' }
	| { readonly state: 'ready'; readonly host: string; readonly address: string }
	| { readonly state: 'refused'; readonly reason: string }

/** One look at the instance of `namespace`. A failed call throws. */
export async function lookAtGcpDatabase(
	{ databases, installation }: Pick<GcpDatabaseContext, 'databases' | 'installation'>,
	namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>,
	signal: AbortSignal,
): Promise<GcpDatabaseLook> {
	const instance = await databases.getInstance(gcpDatabaseInstance(namespace.id, namespace.env), signal)
	if (instance === null) return { state: 'absent' }
	const labels = Object.entries(gcpHostLabels(namespace.id, namespace.env))
	if (labels.some(([key, value]) => instance.labels[key] !== value)) return { state: 'refused', reason: 'InstanceOfOther' }
	if (instance.region !== installation.region) return { state: 'refused', reason: 'InstanceInOtherRegion' }
	if (instance.state === 'down') return { state: 'refused', reason: 'InstanceDown' }
	if (instance.state === 'working') return { state: 'working' }
	if (instance.address === null || instance.host === null) return { state: 'refused', reason: 'InstanceNotConnected' }
	return { state: 'ready', host: instance.host, address: instance.address }
}

/** One look at the instance `startGcpDatabase` asked for, recorded. */
export async function followGcpDatabase(context: GcpDatabaseContext, input: GcpDatabaseInput): Promise<GcpDatabaseStep> {
	const { namespace } = input
	if (!needsGcpDatabase(input.members)) return { namespace, settled: true }
	const { databaseState, databaseRefusal } = checkGcpProvisionedTarget(namespace, context.installation, context.proxySource)
	/** Being made, a maintenance or no answer: what is recorded stands. */
	const unchanged: GcpDatabaseStep = { namespace, settled: !isAwaited({ databaseState, databaseRefusal }) }
	let reason: string | undefined
	try {
		const look = await lookAtGcpDatabase(context, namespace, input.signal)
		if (look.state === 'ready') return { namespace: await recorded(context, input, { databaseState: 'ready' }), settled: true }
		// The first request may never have reached Google; asking again for one that is only not listed yet is no error.
		if (look.state === 'absent') return startGcpDatabase(context, input)
		if (look.state === 'working') return unchanged
		reason = look.reason
	} catch (error) {
		reason = refusalOf(error, input.signal)
		if (reason === undefined) return unchanged
	}
	const record = { ...(databaseState === undefined ? {} : { databaseState }), databaseRefusal: reason }
	return { namespace: await recorded(context, input, record), settled: true }
}
