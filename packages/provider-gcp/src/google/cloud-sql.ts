// The Cloud SQL for PostgreSQL instance of a namespace, over the Admin API: created once and read, never changed or
// deleted here, so Control's account needs neither right.
//
// - The instance is found by its name, which the caller derives, so a create whose answer was lost needs no marker of the
//   operation: a name that is taken is no error of a create, and whose it is, its labels say.
// - It has no public address. Google makes its Private Service Connect endpoint and the DNS record of its name in the
//   installation's network (`pscAutoConnections`, `pscAutoDnsEnabled`), under the network's service connection policy,
//   which is the installation's. So Control's account needs no right to the network.
// - Its certificate comes from Google's shared authority and names the instance's DNS name, so a client can verify both
//   (`sslmode=verify-full`). A connection without TLS is refused.
//   That certificate lasts a year, so Google is asked to replace it by itself, at the instance's maintenance.
// - The authorities a client verifies it by are Google's published file for the region, not the instance's own list: the
//   file has the root and every authority of the region, so an image that carries it still verifies a replaced
//   certificate. It is public and read without the bearer.
// - The edition is always sent: for PostgreSQL 16 and later Google's own default is the dearer Enterprise Plus.
//
// UNVERIFIED, from Google's published references and never called: the create's fields and that they go together (the
// shared authority with Private Service Connect among them), the states' words, that a missing instance is a 404 and not
// the 403 Google gives for one the caller may not see, that a taken name is a 409, and the authorities' file. Also that
// the right to read an instance is enough for its recovery times (Google's list of rights leaves that method out), what
// it answers before the first backup, and that the last of them goes on while no application writes.

import { X509Certificate } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { z } from 'zod'
import { PROJECT_ID, REGION, SQL_INSTANCE, VPC_NETWORK } from './forms'
import { callBound, GOOGLE_CALL_TIMEOUT_MS, googleClient, type GoogleClientOptions, GoogleError, isNotFound, refusal, sendOnce } from './rest'

/** Where Google publishes the authorities of the shared CA, a file for each region. */
const AUTHORITIES = 'https://storage.googleapis.com/cloudsql-ca-bundles'
const CERTIFICATE = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g
/** An instance's name in Google's own zone, the only host its credential is sent to. */
const DATABASE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,62}\.){1,8}sql\.goog$/
export const isDatabaseHost = (host: string): boolean => DATABASE_HOST.test(host)

/** The major version an application's build checks its schema on (`packages/app/src/build-recipe.ts`). */
export const NAMESPACE_DATABASE_VERSION = 'POSTGRES_18'
/** One vCPU and 3.75 GB, 100 connections: the smallest machine that is not a shared core. */
export const NAMESPACE_DATABASE_TIER = 'db-custom-1-3840'
/** The disk a new instance starts with, the least Google takes. It grows by itself and never shrinks. */
export const NAMESPACE_DATABASE_DISK_GB = 10
/** Daily backups kept, and the days of the log a restore to a point in time reaches back: the most Enterprise keeps. */
export const NAMESPACE_DATABASE_BACKUP_DAYS = 7

/** A password this provider makes: 32 to 128 letters and digits. */
export const PASSWORD = /^[A-Za-z0-9]{32,128}$/
const LABEL = /^[a-z][a-z0-9_-]{0,62}$/
const LABEL_VALUE = /^[a-z0-9_-]{1,63}$/

export interface DatabaseInstance {
	/** `working` is one being created or maintained, `down` one that is stopped, suspended, failed or being deleted. */
	readonly state: 'ready' | 'working' | 'down'
	readonly region: string
	readonly labels: Readonly<Record<string, string>>
	/** The IPv4 address of the endpoint Google made in the network the client was given; `null` while there is none. */
	readonly address: string | null
	/** The name its endpoint answers under and its certificate carries; `null` while Google shows none. */
	readonly host: string | null
}

export interface DatabaseInstanceRequest {
	readonly region: string
	readonly labels: Readonly<Record<string, string>>
	/** The `postgres` user's: 32 to 128 letters and digits. Never logged, and in no error. */
	readonly password: string
}

/** In epoch milliseconds: from the first backup kept to the last of the write-ahead log that is stored. */
export interface RecoveryWindow {
	readonly fromMs: number
	readonly toMs: number
}

export interface CloudSqlClient {
	/** `null` when there is no instance of that name. */
	getInstance(name: string, signal?: AbortSignal): Promise<DatabaseInstance | null>
	/** Asks for a new instance. Google makes it for minutes after its answer, so the caller reads it. */
	createInstance(name: string, request: DatabaseInstanceRequest, signal?: AbortSignal): Promise<void>
	/** The moments the instance `name` can be restored between; `null` while Google names none. */
	readRecoveryWindow(name: string, signal?: AbortSignal): Promise<RecoveryWindow | null>
	/** The authorities that sign the instances' certificates in `region`, each once, in PEM. */
	readAuthorities(region: string, signal?: AbortSignal): Promise<readonly string[]>
}

/** The certificates of `text`, or `null` unless it is authorities' certificates and at least one. */
function authoritiesOf(text: string): readonly string[] | null {
	const found = text.match(CERTIFICATE) ?? []
	try {
		return found.length > 0 && found.every((pem) => new X509Certificate(pem).ca) ? [...new Set(found.map((pem) => pem.replaceAll('\r', '')))] : null
	} catch {
		return null
	}
}

const endpointSchema = z.object({ consumerNetwork: z.string().max(1024).optional(), ipAddress: z.string().max(64).optional() })
const instanceSchema = z.object({
	state: z.string().max(64).optional(),
	region: z.string().max(64),
	dnsNames: z.array(z.object({ name: z.string().max(255), connectionType: z.string().max(64).optional(), dnsScope: z.string().max(64).optional() }))
		.optional(),
	settings: z.object({
		activationPolicy: z.string().max(64).optional(),
		userLabels: z.record(z.string(), z.string()).optional(),
		ipConfiguration: z.object({
			pscConfig: z.object({ pscAutoConnections: z.array(endpointSchema).optional() }).optional(),
		}).optional(),
	}),
})
const recoverySchema = z.object({ earliestRecoveryTime: z.string().max(64).optional(), latestRecoveryTime: z.string().max(64).optional() })
const DOWN: ReadonlySet<string> = new Set(['SUSPENDED', 'PENDING_DELETE', 'FAILED'])

/** The instance's own name over Private Service Connect. */
function hostOf(names: z.infer<typeof instanceSchema>['dnsNames']): string | null {
	const own = names?.find(({ connectionType, dnsScope }) => connectionType === 'PRIVATE_SERVICE_CONNECT' && dnsScope !== 'CLUSTER')
	const host = own?.name.replace(/\.$/, '') ?? ''
	return isDatabaseHost(host) ? host : null
}

function stateOf(state: string | undefined, activationPolicy: string | undefined): DatabaseInstance['state'] {
	// An instance its operator stopped is `RUNNABLE` as well.
	if (state === 'RUNNABLE') return activationPolicy === 'NEVER' ? 'down' : 'ready'
	return state !== undefined && DOWN.has(state) ? 'down' : 'working'
}

/** Refuses a value of another form before anything is sent, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`Cloud SQL: ${what} is not one this provider sends`)
}

/** Cloud SQL in `projectId`, its instances reached from the project's VPC network `network`. */
export function cloudSqlClient(
	options: GoogleClientOptions,
	{ projectId, network }: { readonly projectId: string; readonly network: string },
): CloudSqlClient {
	if (!PROJECT_ID.test(projectId)) refuse('the project')
	if (!VPC_NETWORK.test(network)) refuse('the network')
	const google = googleClient(options)
	const consumerNetwork = `projects/${projectId}/global/networks/${network}`
	/** Google may answer with the project's number in place of its id; the instance admits no project but this one. */
	const isOurs = (answered: string | undefined): boolean => answered?.replace(/^projects\/\d+\//, `projects/${projectId}/`) === consumerNetwork
	const instances = ['projects', projectId, 'instances'] as const
	const nameOf = (name: string): string => (SQL_INSTANCE.test(name) ? name : refuse("the instance's name"))
	return {
		async getInstance(name, signal) {
			const request = { method: 'GET', service: 'cloudSql', path: [...instances, nameOf(name)] } as const
			try {
				const { state, region, settings, dnsNames } = await google.call('CloudSql.GetInstance', request, instanceSchema, signal)
				const endpoints = settings.ipConfiguration?.pscConfig?.pscAutoConnections ?? []
				return {
					state: stateOf(state, settings.activationPolicy),
					region,
					labels: settings.userLabels ?? {},
					address: endpoints.find(({ consumerNetwork, ipAddress }) => isOurs(consumerNetwork) && isIPv4(ipAddress ?? ''))?.ipAddress ?? null,
					host: hostOf(dnsNames),
				}
			} catch (error) {
				if (isNotFound(error)) return null
				throw error
			}
		},

		async createInstance(name, { region, labels, password }, signal) {
			if (!REGION.test(region)) refuse('the region')
			if (!PASSWORD.test(password)) refuse('the password')
			if (!Object.entries(labels).every(([key, value]) => LABEL.test(key) && LABEL_VALUE.test(value))) refuse('a label')
			const body = {
				name: nameOf(name),
				region,
				databaseVersion: NAMESPACE_DATABASE_VERSION,
				rootPassword: password,
				settings: {
					edition: 'ENTERPRISE',
					tier: NAMESPACE_DATABASE_TIER,
					availabilityType: 'ZONAL',
					activationPolicy: 'ALWAYS',
					dataDiskType: 'PD_SSD',
					dataDiskSizeGb: String(NAMESPACE_DATABASE_DISK_GB),
					storageAutoResize: true,
					// Against a deletion by mistake: the operator turns it off first, and the backups outlive the instance.
					deletionProtectionEnabled: true,
					retainBackupsOnDelete: true,
					userLabels: labels,
					backupConfiguration: {
						enabled: true,
						pointInTimeRecoveryEnabled: true,
						transactionLogRetentionDays: NAMESPACE_DATABASE_BACKUP_DAYS,
						backupRetentionSettings: { retentionUnit: 'COUNT', retainedBackups: NAMESPACE_DATABASE_BACKUP_DAYS },
					},
					ipConfiguration: {
						ipv4Enabled: false,
						sslMode: 'ENCRYPTED_ONLY',
						serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
						serverCertificateRotationMode: 'AUTOMATIC_ROTATION_DURING_MAINTENANCE',
						pscConfig: {
							pscEnabled: true,
							allowedConsumerProjects: [projectId],
							pscAutoConnections: [{ consumerProject: projectId, consumerNetwork }],
							pscAutoDnsEnabled: true,
						},
					},
				},
			}
			const request = { method: 'POST', service: 'cloudSql', path: instances, body } as const
			try {
				// The answer is the operation, which is not followed: the caller reads the instance.
				await google.call('CloudSql.CreateInstance', request, z.object({}), signal)
			} catch (error) {
				if (!(error instanceof GoogleError) || error.status !== 409) throw error
			}
		},

		async readRecoveryWindow(name, signal) {
			const request = { method: 'GET', service: 'cloudSql', path: [...instances, nameOf(name), 'getLatestRecoveryTime'] } as const
			const { earliestRecoveryTime, latestRecoveryTime } = await google.call('CloudSql.GetLatestRecoveryTime', request, recoverySchema, signal)
			const [fromMs, toMs] = [Date.parse(earliestRecoveryTime ?? ''), Date.parse(latestRecoveryTime ?? '')]
			return Number.isNaN(fromMs) || Number.isNaN(toMs) ? null : { fromMs, toMs }
		},

		async readAuthorities(region, signal) {
			if (!REGION.test(region)) refuse('the region')
			const operation = 'CloudSql.ReadAuthorities'
			const bound = callBound(operation, options.timeoutMs ?? GOOGLE_CALL_TIMEOUT_MS, signal)
			// Which authorities an application trusts is what the answer decides, so no redirect is followed (`sendOnce`).
			const answer = await sendOnce(options, `${AUTHORITIES}/${region}.pem`, { method: 'GET' }, bound)
			if (answer.status !== 200) throw refusal(operation, answer)
			if (answer.body === null) throw new GoogleError(operation, 'answer_too_large', answer.status, false)
			const authorities = authoritiesOf(new TextDecoder().decode(answer.body))
			if (authorities === null) throw new GoogleError(operation, 'invalid_answer', answer.status, false, 'certificates')
			return authorities
		},
	}
}
