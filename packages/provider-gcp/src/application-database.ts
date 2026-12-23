// What the deploy of an application with a database takes of its namespace's instance (`namespace-database.ts`).
//
// The application has a schema of its own in the instance's `postgres` database and two roles (ADR-0017), all made by its
// migration Job, which runs the application's image with the provisioning credential: the `postgres` user's. The server's
// process gets the runtime role's credential alone, derived from it.
//
// Both connect to the instance's name in Google's zone and verify its certificate and name, by the authorities the image
// carries.

import { applicationRuntimeUrl } from '@fabrika/platform-node'
import type { ProviderDeploymentNamespace, RunObservation } from '@fabrika/provider-contract'
import type { CloudSqlClient, RecoveryWindow } from './google/cloud-sql'
import { GoogleError } from './google/rest'
import { gcpDatabaseRefusalText } from './namespace'
import { type GcpDatabaseContext, gcpDatabasePassword, lookAtGcpDatabase } from './namespace-database'
import { gcpDatabaseInstance } from './resources'
import { GCP_RESTORE_POINT_WAIT_SECONDS } from './run-attempt'
import { PROVISIONING_DATABASE_URL, RUNTIME_DATABASE_URL } from './workloads'

/**
 * The connections one pod opens. The instance takes 100 for all the namespace's applications, and a deploy runs two
 * versions of one at once beside its migrations.
 */
export const GCP_APP_DATABASE_CONNECTIONS = 5
/** Where an application's image, and the platform's, has the authorities every URL names. */
export const GCP_DATABASE_CA_FILE = '/etc/fabrika/database-ca.pem'

/**
 * The host of the namespace's instance and the address it answers at; a deploy whose instance does not serve is refused. The placement a deploy is
 * given may be from before the republish that made the instance, so Google is asked, not the placement.
 */
export async function requireGcpDatabase(
	context: Pick<GcpDatabaseContext, 'databases' | 'installation'>,
	namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>,
	signal: AbortSignal,
): Promise<{ readonly host: string; readonly address: string }> {
	const look = await lookAtGcpDatabase(context, namespace, signal)
	if (look.state === 'ready') return { host: look.host, address: look.address }
	const name = gcpDatabaseInstance(namespace.id, namespace.env)
	if (look.state === 'refused') throw new Error(`gcp: ${gcpDatabaseRefusalText(name, look.reason)}`)
	throw new Error(
		look.state === 'working'
			? `gcp: the namespace's Cloud SQL instance ${name} is still being made, which takes minutes: deploy again once it is ready`
			: `gcp: the namespace has no Cloud SQL instance ${name}: reconcile it, and its page in the console says why if there is still none`,
	)
}

export interface GcpRestorePointInput {
	/** The namespace's instance, by name. */
	readonly instance: string
	readonly databases: Pick<CloudSqlClient, 'readRecoveryWindow'>
	/** The files that may change stored data. */
	readonly migrations: readonly string[]
	readonly log: (line: string) => void
	readonly now: () => number
}

/**
 * The restore point from before migrations that may change stored data (ADR-0050): the moment of the first look,
 * or, on an instance whose first backup ended later, of the first look after that. The instance is backed up continuously and restores, into a new one, to any moment of its last days, so nothing is taken:
 * the migrations wait until Google says it can restore to that moment. An on-demand backup would stay until somebody
 * deletes it, which Control has no right to. What an application writes while the deploy waits is in the log that is
 * stored next.
 */
export function gcpRestorePoint(input: GcpRestorePointInput): (signal: AbortSignal) => Promise<RunObservation> {
	const { databases, instance, now } = input
	const files = input.migrations.join(', ')
	const failed = (why: string): RunObservation => ({
		state: 'failed',
		reason: `gcp: the migrations ${files} may change stored data, and the Cloud SQL instance ${instance} ${why}`,
	})
	let sinceMs: number | null = null
	let momentMs = 0
	return async (signal) => {
		const lookMs = now()
		if (sinceMs === null) {
			sinceMs = lookMs
			momentMs = lookMs
		}
		const waited = lookMs - sinceMs >= GCP_RESTORE_POINT_WAIT_SECONDS * 1000
		let window: RecoveryWindow | null
		try {
			window = await databases.readRecoveryWindow(instance, signal)
		} catch (error) {
			// A refusal stays one; anything else is asked again, as long as there is time.
			if (error instanceof GoogleError && !error.retryable && error.status >= 400) {
				return failed(`does not say what it can be restored to (${error.code}): check that its point-in-time recovery is on and that Control may read it`)
			}
			if (!waited || signal.aborted) throw error
			return failed('did not say what it can be restored to in time: deploy again')
		}
		// Nothing reaches back to a moment from before the first backup, however long the deploy waits: this look's instead.
		if (window === null || window.fromMs > momentMs) momentMs = lookMs
		if (window !== null && window.fromMs <= momentMs && window.toMs >= momentMs) {
			input.log(`  before ${files}: the Cloud SQL instance ${instance} can be restored to ${new Date(momentMs).toISOString()}`)
			return { state: 'active' }
		}
		if (!waited) return { state: 'pending', status: 'the moment before the migrations is not stored yet' }
		return failed('cannot be restored to the moment before them yet: deploy again once Google Cloud shows a later recovery time')
	}
}

/** The variables of an application with a database, by who reads them. Both URLs are credentials. */
export interface GcpDatabaseValues {
	readonly server: Readonly<Record<string, string>>
	/** The migration Job's alone. */
	readonly migration: Readonly<Record<string, string>>
}

/** `user`'s URL to `database` on an instance's `host`: TLS, its certificate and name checked. A credential. */
export function gcpDatabaseUrl(host: string, user: string, password: string, database: string): string {
	const url = new URL(`postgres://${user}:${password}@${host}:5432/${database}`)
	url.searchParams.set('sslmode', 'verify-full')
	url.searchParams.set('sslrootcert', GCP_DATABASE_CA_FILE)
	return url.href
}

export function gcpDatabaseValues(appId: string, databaseKey: string, instance: string, host: string): GcpDatabaseValues {
	const url = gcpDatabaseUrl(host, 'postgres', gcpDatabasePassword(databaseKey, instance), 'postgres')
	return {
		server: {
			[RUNTIME_DATABASE_URL]: applicationRuntimeUrl(url, appId),
			// No secret, but a framework name not known to be public is written as one (`isManagedCredential`).
			FABRIKA_APP_DATABASE_CONNECTIONS: String(GCP_APP_DATABASE_CONNECTIONS),
		},
		migration: { [PROVISIONING_DATABASE_URL]: url },
	}
}

/** The file an application's image verifies its instance by. */
export async function gcpDatabaseAuthorities(
	databases: CloudSqlClient,
	region: string,
	signal: AbortSignal,
): Promise<{ readonly path: string; readonly lines: readonly string[] }> {
	const authorities = await databases.readAuthorities(region, signal)
	return { path: GCP_DATABASE_CA_FILE, lines: authorities.flatMap((pem) => pem.split('\n')) }
}
