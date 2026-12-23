// The PostgreSQL Flexible Server of a namespace, over Resource Manager: made once and read, never changed here.
//
// UNVERIFIED, from Microsoft's REST reference and never called: the body of the PUT, the states' words, of which `Ready`
// alone is read as serving, that a server being made is answered with one of the words of a server at work or not at all,
// that Control's role is enough to join the subnet and the zone, and that a server without a backup yet is answered with
// no `earliestRestoreDate` or with one that is still to come.

import { z } from 'zod'
import { armClient, type ArmClientOptions, armResourcePath, type ArmScope, isNotFound } from './arm'
import { LOCATION, NETWORK_NAME } from './placement'

export const POSTGRES_API_VERSION = '2026-10-01'
/** The administrator of a namespace's server: what its applications' migrations are provisioned as. */
export const NAMESPACE_DATABASE_ADMIN = 'fabrika_admin'
/** The major version an application's build checks its schema on (`packages/app/src/build-recipe.ts`). */
export const NAMESPACE_DATABASE_VERSION = '18'
/** The subnet of the applications' network every namespace's server is in, and their zone: both the foundation's. */
export const NAMESPACE_DATABASE_SUBNET = 'databases'
export const NAMESPACE_DATABASE_ZONE = 'fabrika-applications.private.postgres.database.azure.com'
/** Daily backups kept this long, with point-in-time recovery within it. */
export const NAMESPACE_DATABASE_BACKUP_DAYS = 7
/** The smallest size: one vCPU, 2 GiB, 50 connections of which Azure keeps 15. */
export const DEFAULT_DATABASE_SKU = 'Standard_B1ms'

const SERVER = /^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
/** A size of the three tiers, each known by its letter: `Standard_B1ms`, `Standard_D2ds_v5`, `Standard_E4ds_v5`. */
export const DATABASE_SKU = /^Standard_(?:B\d{1,2}m?s|[DE]\d{1,3}[a-z]{1,3}_v\d)$/
const PASSWORD = /^[A-Za-z0-9]{32,128}$/

/** The tier of a size, which Azure asks for beside its name. */
function tierOf(sku: string): string {
	if (!DATABASE_SKU.test(sku)) throw new Error("PostgreSQL: the server's size is not a Flexible Server's")
	if (sku.startsWith('Standard_B')) return 'Burstable'
	return sku.startsWith('Standard_D') ? 'GeneralPurpose' : 'MemoryOptimized'
}

export interface DatabaseServer {
	/** `working` is a server being made or changed, `down` one that is stopped, disabled or on its way out. */
	readonly state: 'ready' | 'working' | 'down'
	/** Lowercase, without spaces. */
	readonly location: string
	/** The subnet's resource id as Azure stored it, whose case may differ. */
	readonly subnetId?: string
	readonly administrator?: string
	/** The earliest moment the server can be restored to, in epoch milliseconds; absent before its first backup. */
	readonly restorableFromMs?: number
	/** How many days back it stays restorable. */
	readonly backupDays?: number
}

export interface DatabaseServerSpec {
	readonly location: string
	readonly sku: string
	readonly virtualNetwork: string
	/** The administrator's: 32 to 128 letters and digits. Never logged, and in no error. */
	readonly password: string
}

export interface PostgresClient {
	/** The resource id of the subnet every namespace's server is in. */
	subnetId(virtualNetwork: string): string
	/** `null` when there is no server of that name. */
	getServer(name: string, signal?: AbortSignal): Promise<DatabaseServer | null>
	/** Asks for a new server. Azure makes it for minutes after its answer, so the caller reads it. */
	putServer(name: string, spec: DatabaseServerSpec, signal?: AbortSignal): Promise<void>
}

const serverSchema = z.object({
	location: z.string().max(64),
	properties: z.object({
		state: z.string().max(64).nullish(),
		administratorLogin: z.string().max(128).nullish(),
		network: z.object({ delegatedSubnetResourceId: z.string().max(1024).nullish() }).nullish(),
		backup: z.object({ earliestRestoreDate: z.string().max(64).nullish(), backupRetentionDays: z.number().nullish() }).nullish(),
	}),
})
const anything = z.unknown()
const DOWN: ReadonlySet<string> = new Set(['disabled', 'dropping', 'stopped', 'stopping', 'inaccessible'])

function stateOf(word: string | null | undefined): DatabaseServer['state'] {
	const state = (word ?? '').toLowerCase()
	if (state === 'ready') return 'ready'
	return DOWN.has(state) ? 'down' : 'working'
}

export function postgresClient(options: ArmClientOptions, scope: ArmScope): PostgresClient {
	const arm = armClient(options)
	const path = (name: string): string => {
		if (!SERVER.test(name)) throw new Error("PostgreSQL: the server's name is not a Flexible Server's")
		return armResourcePath(scope, 'Microsoft.DBforPostgreSQL', ['flexibleServers', name])
	}
	const subnetId = (virtualNetwork: string): string => {
		if (!NETWORK_NAME.test(virtualNetwork)) throw new Error('PostgreSQL: the virtual network is not a name')
		return armResourcePath(scope, 'Microsoft.Network', ['virtualNetworks', virtualNetwork, 'subnets', NAMESPACE_DATABASE_SUBNET])
	}
	return {
		subnetId,
		async getServer(name, signal) {
			const request = { method: 'GET', path: path(name), apiVersion: POSTGRES_API_VERSION } as const
			try {
				const { value } = await arm.call('FlexibleServers.Get', request, serverSchema, signal)
				const { administratorLogin, backup, network, state } = value.properties
				const subnet = network?.delegatedSubnetResourceId
				const restorableFromMs = Date.parse(backup?.earliestRestoreDate ?? '')
				return {
					state: stateOf(state),
					location: value.location.toLowerCase().replaceAll(' ', ''),
					...(subnet == null ? {} : { subnetId: subnet }),
					...(administratorLogin == null ? {} : { administrator: administratorLogin }),
					...(Number.isNaN(restorableFromMs) ? {} : { restorableFromMs }),
					...(backup?.backupRetentionDays == null ? {} : { backupDays: backup.backupRetentionDays }),
				}
			} catch (error) {
				if (isNotFound(error)) return null
				throw error
			}
		},
		async putServer(name, { location, password, sku, virtualNetwork }, signal) {
			if (!LOCATION.test(location)) throw new Error('PostgreSQL: the location is not a name')
			if (!PASSWORD.test(password)) throw new Error("PostgreSQL: the administrator's password is not 32 to 128 letters and digits")
			const body = {
				location,
				sku: { name: sku, tier: tierOf(sku) },
				properties: {
					version: NAMESPACE_DATABASE_VERSION,
					administratorLogin: NAMESPACE_DATABASE_ADMIN,
					administratorLoginPassword: password,
					authConfig: { passwordAuth: 'Enabled', activeDirectoryAuth: 'Disabled' },
					storage: { storageSizeGB: 32, autoGrow: 'Enabled' },
					backup: { backupRetentionDays: NAMESPACE_DATABASE_BACKUP_DAYS, geoRedundantBackup: 'Disabled' },
					highAvailability: { mode: 'Disabled' },
					network: {
						delegatedSubnetResourceId: subnetId(virtualNetwork),
						privateDnsZoneArmResourceId: armResourcePath(scope, 'Microsoft.Network', ['privateDnsZones', NAMESPACE_DATABASE_ZONE]),
					},
				},
			}
			const request = { method: 'PUT', path: path(name), apiVersion: POSTGRES_API_VERSION, body } as const
			// The answer is not read: it may be the operation's own form, and the caller reads the server.
			await arm.call('FlexibleServers.CreateOrUpdate', request, anything, signal)
		},
	}
}
