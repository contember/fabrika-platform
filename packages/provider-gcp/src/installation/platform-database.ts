// The platform's own database: how IAM, Control and Operations connect to the one Cloud SQL instance they share
// (`tofu/installation/database.tf`), and the Job that makes each a user and a database there.
//
// - **A database and a user for each service** (`@fabrika/platform-node/database-setup`), closed to the other two, as on
//   the other clouds. The `postgres` user makes them and is no service's.
// - **Every connection checks the instance's certificate and name**, by the authorities the services' image carries.
// - **The setup is a Job of one run**, of an install or an upgrade, before the services start. Its Secret holds all four
//   passwords and belongs to the Job, so the cluster deletes both a day after it finished.
//
// - **No application's pod reaches the instance**: the policy of its namespace keeps it out of the databases' range
//   (`namespace.ts`). The platform's own pods are under no such policy.
//
// `apply.ts` gives the `postgres` user the password `platform-credentials.ts` settles, which the module leaves unset, and
// runs the Job.
//
// NOT HERE YET: the services' image for Google Cloud, which has to carry the authorities at `/etc/fabrika/database-ca.pem`.
//
// UNVERIFIED: that Cloud SQL's `postgres` user, no superuser, may do what the setup asks of it, and that Cloud SQL takes a
// password as a SCRAM verifier. The setup's own checks fail it otherwise.

import { jobAddress, jobObject, secretAddress, secretObject } from '@fabrika/kubernetes'
import {
	checkDatabasePassword,
	PLATFORM_DATABASE_SERVICES,
	platformDatabaseRole,
	type PlatformDatabaseService,
} from '@fabrika/platform-node/database-setup'
import { gcpDatabaseUrl } from '../application-database'
import { gcpImageRepository } from '../build'
import { isDatabaseHost } from '../google/cloud-sql'
import { IMAGE_DIGEST } from '../google/forms'
import { GCP_LABELS, type GcpComponent } from '../resources'
import { GCP_RUNTIME_USER } from '../workloads'
import type { GcpClusterObject } from './cluster'
import type { GcpCoordinates } from './coordinates'
import { GCP_SERVICES_IMAGE } from './platform-services'

/** The setup's variables. The host is no secret; every password is a key of the Job's Secret. */
export const GCP_DATABASE_SETUP_HOST = 'FABRIKA_GCP_DATABASE_HOST'
export const GCP_DATABASE_SETUP_ADMIN_PASSWORD = 'FABRIKA_GCP_DATABASE_ADMIN_PASSWORD'
export const gcpDatabaseSetupPasswordVariable = (service: PlatformDatabaseService): string => `FABRIKA_GCP_DATABASE_${service.toUpperCase()}_PASSWORD`

/** The setup's entry, in the services' image. */
export const GCP_DATABASE_SETUP_ENTRY = 'packages/provider-gcp/src/installation/database-setup-main.ts'
export const GCP_DATABASE_SETUP_TIMEOUT_SECONDS = 10 * 60
/** What the name of every run's Job and Secret starts with. */
export const GCP_DATABASE_SETUP_PREFIX = 'database-setup-'
/** The labels of every run's Job. A pass of a service's maintenance has them too, so its name tells a setup. */
export const GCP_DATABASE_SETUP_LABELS: Readonly<Record<string, string>> = {
	[GCP_LABELS.managedBy]: 'fabrika',
	[GCP_LABELS.component]: 'job' satisfies GcpComponent,
}

function checkHost(host: string): string {
	if (!isDatabaseHost(host)) throw new Error("gcp: the platform database's host is not a Cloud SQL instance's")
	return host
}

/** The URL a service connects with: as its own user, to its own database. A credential. */
export function gcpPlatformDatabaseUrl(host: string, service: PlatformDatabaseService, password: string): string {
	const role = platformDatabaseRole(service)
	return gcpDatabaseUrl(checkHost(host), role, checkDatabasePassword('gcp', password, `${service}'s`), role)
}

/** The `postgres` user's URL, for the setup alone. */
export function gcpPlatformDatabaseAdminUrl(host: string, password: string): string {
	return gcpDatabaseUrl(checkHost(host), 'postgres', checkDatabasePassword('gcp', password, "the postgres user's"), 'postgres')
}

export interface GcpDatabaseSetupInput {
	readonly coordinates: GcpCoordinates
	/** The run of the install or upgrade: lowercase letters, digits and hyphens. Each run has a Job of its own. */
	readonly runId: string
	/** The digest the services' image was pushed under. */
	readonly servicesDigest: string
	/** The instance's own name in Google's zone, as Google shows it. */
	readonly host: string
	/** The `postgres` user's password and each service's: credentials, in the Secret and in no error. */
	readonly adminPassword: string
	readonly passwords: Readonly<Record<PlatformDatabaseService, string>>
}

/** The setup's Job, and the Secret its pod waits for, which belongs to the Job the cluster made. */
export interface GcpDatabaseSetup {
	/** The name of both. */
	readonly name: string
	/** Created, never applied: its address is the Job's own, its create goes to the collection. */
	readonly job: GcpClusterObject
	readonly secret: (jobUid: string) => GcpClusterObject
}

export function gcpDatabaseSetup(input: GcpDatabaseSetupInput): GcpDatabaseSetup {
	const { coordinates, servicesDigest, passwords } = input
	const { namespace } = coordinates.control
	if (!IMAGE_DIGEST.test(servicesDigest)) throw new Error("gcp: the services' digest is not one")
	const host = checkHost(input.host)
	const data: Readonly<Record<string, string>> = {
		[GCP_DATABASE_SETUP_ADMIN_PASSWORD]: checkDatabasePassword('gcp', input.adminPassword, "the postgres user's"),
		...Object.fromEntries(
			PLATFORM_DATABASE_SERVICES.map((service) => [
				gcpDatabaseSetupPasswordVariable(service),
				checkDatabasePassword('gcp', passwords[service], `${service}'s`),
			]),
		),
	}
	const name = `${GCP_DATABASE_SETUP_PREFIX}${input.runId}`
	const labels = GCP_DATABASE_SETUP_LABELS
	return {
		name,
		job: {
			operation: 'Jobs.Create',
			address: jobAddress(namespace, name),
			object: jobObject({
				namespace,
				name,
				labels,
				activeDeadlineSeconds: GCP_DATABASE_SETUP_TIMEOUT_SECONDS,
				container: {
					name: 'setup',
					image: `${gcpImageRepository(coordinates, GCP_SERVICES_IMAGE)}@${servicesDigest}`,
					command: ['bun', GCP_DATABASE_SETUP_ENTRY],
					env: [
						{ name: GCP_DATABASE_SETUP_HOST, value: host },
						...Object.keys(data).map((key) => ({ name: key, secret: { name, key } })),
					],
					cpu: '250m',
					memory: '512Mi',
					runAs: GCP_RUNTIME_USER,
				},
			}),
		},
		secret: (uid) => ({
			operation: 'Secrets.Apply',
			address: secretAddress(namespace, name),
			object: secretObject({ namespace, name, labels, data, job: { name, uid } }),
		}),
	}
}
