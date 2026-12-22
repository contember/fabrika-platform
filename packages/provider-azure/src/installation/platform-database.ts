// The installation's database on Azure: one PostgreSQL Flexible Server that IAM, Control and Operations share, as part
// of the platform's group (`platform-template.ts`).
//
// - **One server, a database and a user for each service** (`@fabrika/platform-node/database-setup`), as on AWS. The
//   server's administrator (`fabrika_admin`) creates them and is no service's (`database-setup-main.ts`).
// - **Every connection checks the server's certificate and name** (`sslmode=verify-full`), against the authorities'
//   certificates the platform's images carry.
// - **In the platform's network, in a subnet of its own**, with no public endpoint. The network has no peering, so
//   nothing an application or Control places reaches the server.
// - **A private DNS zone**, linked to the platform's network alone: a server in a network of one's own has to have one.
// - **The administrator's password is the operator's**: a secure parameter of the deployment, which Azure keeps out of
//   the deployment's history. No template, output or coordinate carries it.
// - **A lock keeps it from being deleted**, by anyone and with its group: its backups go with the server. The lock is on
//   the server alone, since Microsoft warns that one on its network or its zone can interfere with it. It allows every
//   change but a deletion.
//
// UNVERIFIED, from Microsoft's template reference and none deployed: the API versions; the engine version's and the
// tier's availability in the location; that the server comes up in the subnet with the zone linked first. Microsoft
// documents that a server's first deployment adds a `Microsoft.Storage` service endpoint to its subnet and that
// removing it may disrupt the server: the template writes the endpoint, so another deployment does not take it off. Nor
// was it checked that the server's certificate names the host the private zone answers for, that the administrator may
// do what the setup asks of it, or that the server takes a password as a SCRAM verifier.

import { checkDatabasePassword, platformDatabaseRole, type PlatformDatabaseService } from '@fabrika/platform-node/database-setup'
import { NETWORK_API_VERSION } from '../azure/placement'
import { NAMESPACE_DATABASE_SUBNET, NAMESPACE_DATABASE_ZONE, POSTGRES_API_VERSION } from '../azure/postgres'
import type { TemplateResource } from './group-template'
import { type AzureInstallationModel, DATABASE_SERVER, namespaceDatabaseSubnetPrefix } from './model'

export const DATABASE_API_VERSION = POSTGRES_API_VERSION
export const PRIVATE_DNS_API_VERSION = '2024-06-01'
export const LOCK_API_VERSION = '2016-09-01'

/** The server's administrator: the setup creates the services' users and databases as it, and no service connects as it. */
export const AZURE_DATABASE_ADMIN = 'fabrika_admin'
/** The template's secure parameter, at the subscription and in the platform's group: the administrator's password. */
export const DATABASE_PASSWORD_PARAMETER = 'databaseAdminPassword'
/**
 * Letters and digits with one of each of capital, small and digit, 32 to 128 of them: no character a connection URL
 * would have to escape, and the three kinds Azure asks for. A template's parameter takes no pattern, so here its
 * length alone is checked and the guide says the rest; the OpenTofu module checks the whole form.
 */
export const DATABASE_PASSWORD_PARAMETER_TYPE = { type: 'securestring', minLength: 32, maxLength: 128 } as const
/** The engine's major version, the one the platform runs on elsewhere (`provider-aws`). */
export const AZURE_DATABASE_VERSION = '17'
/**
 * Burstable, two vCPUs, 4 GiB. The smaller `Standard_B1ms` leaves 35 connections to its users, which three services'
 * pools exceed while a deploy runs two revisions of each.
 */
export const AZURE_DATABASE_SKU = { name: 'Standard_B2s', tier: 'Burstable' } as const
/**
 * Daily backups kept this long, with point-in-time recovery within it. It can be raised at any time; copies in the
 * paired region (the model's `databaseGeoBackup`) are decided when the server is made and never after.
 */
export const AZURE_DATABASE_BACKUP_DAYS = 7
export const PLATFORM_DATABASE_SUBNET = 'database'
export const DATABASE_DELEGATION = 'Microsoft.DBforPostgreSQL/flexibleServers'
/** The zone's two-label form, which no server's own name can equal (Azure refuses a zone named as its server). */
export const PLATFORM_DATABASE_ZONE = 'fabrika-platform.private.postgres.database.azure.com'

/** The server's lock. Removing the installation on purpose starts with removing it. */
export const DATABASE_LOCK = {
	name: 'fabrika-database',
	level: 'CanNotDelete',
	notes: 'The fabrika installation: its users, applications and run history. The backups go with the server.',
} as const

/** The host the services connect to: a server's public name, which the private zone answers inside the network. */
export const azureDatabaseHost = (server: string): string => `${server}.postgres.database.azure.com`

/**
 * Where the platform's images keep the certificates of the authorities that sign Azure's database servers. A
 * connection that finds no file there fails; it never goes on unchecked.
 */
export const AZURE_DATABASE_CA_FILE = '/etc/fabrika/database-ca.pem'

/**
 * `user`'s URL to `database` on `host`: TLS, the server's certificate and name checked. It holds the password, so it is
 * built where the password is read and never printed.
 */
function databaseUrl(host: string, user: string, password: string, database: string): string {
	const [server = ''] = host.split('.')
	if (!DATABASE_SERVER.test(server) || host !== azureDatabaseHost(server)) {
		throw new Error("azure: the database's host is not a Flexible Server's")
	}
	return `postgres://${user}:${password}@${host}:5432/${database}?sslmode=verify-full&sslrootcert=${encodeURIComponent(AZURE_DATABASE_CA_FILE)}`
}

/** The URL a service connects with: as its own user, to its own database. */
export function azureDatabaseUrl(host: string, service: PlatformDatabaseService, password: string): string {
	const role = platformDatabaseRole(service)
	return databaseUrl(host, role, checkDatabasePassword('azure', password, `${service}'s`), role)
}

/** The administrator's URL, for the setup alone: to the `postgres` database. */
export function azureDatabaseAdminUrl(host: string, password: string): string {
	return databaseUrl(host, AZURE_DATABASE_ADMIN, checkDatabasePassword('azure', password, "the administrator's"), 'postgres')
}

/** The server's subnet, one of the platform's network's: `addressPrefix` is `platformSubnetPrefix`'s. */
export const platformDatabaseSubnet = (addressPrefix: string) => ({
	name: PLATFORM_DATABASE_SUBNET,
	properties: {
		addressPrefix,
		defaultOutboundAccess: true,
		serviceEndpoints: [{ service: 'Microsoft.Storage' }],
		delegations: [{ name: 'fabrika-database', properties: { serviceName: DATABASE_DELEGATION } }],
	},
})

/**
 * What the namespaces' database servers need before Control makes the first (`namespace-database.ts`), for the
 * applications' group: one subnet for all of them and their private zone. The subnet is a resource of its own, because
 * one written inside the network would take Control's subnets away with it when the template is deployed again.
 */
export function namespaceDatabaseResources(model: AzureInstallationModel): readonly TemplateResource[] {
	const networkId = `[resourceId('Microsoft.Network/virtualNetworks', '${model.virtualNetwork}')]`
	const zoneId = `[resourceId('Microsoft.Network/privateDnsZones', '${NAMESPACE_DATABASE_ZONE}')]`
	const { properties } = platformDatabaseSubnet(namespaceDatabaseSubnetPrefix(model))
	return [
		{
			type: 'Microsoft.Network/virtualNetworks/subnets',
			apiVersion: NETWORK_API_VERSION,
			name: `${model.virtualNetwork}/${NAMESPACE_DATABASE_SUBNET}`,
			dependsOn: [networkId],
			properties,
		},
		{ type: 'Microsoft.Network/privateDnsZones', apiVersion: PRIVATE_DNS_API_VERSION, name: NAMESPACE_DATABASE_ZONE, location: 'global' },
		{
			type: 'Microsoft.Network/privateDnsZones/virtualNetworkLinks',
			apiVersion: PRIVATE_DNS_API_VERSION,
			name: `${NAMESPACE_DATABASE_ZONE}/${model.virtualNetwork}`,
			location: 'global',
			dependsOn: [zoneId, networkId],
			properties: { registrationEnabled: false, virtualNetwork: { id: networkId } },
		},
	]
}

/** The zone, its link to the platform's `network`, the server and its lock, for the platform's group. */
export function platformDatabaseResources(model: AzureInstallationModel, network: string): readonly TemplateResource[] {
	const networkId = `[resourceId('Microsoft.Network/virtualNetworks', '${network}')]`
	const zoneId = `[resourceId('Microsoft.Network/privateDnsZones', '${PLATFORM_DATABASE_ZONE}')]`
	return [
		{
			type: 'Microsoft.Network/privateDnsZones',
			apiVersion: PRIVATE_DNS_API_VERSION,
			name: PLATFORM_DATABASE_ZONE,
			location: 'global',
		},
		{
			type: 'Microsoft.Network/privateDnsZones/virtualNetworkLinks',
			apiVersion: PRIVATE_DNS_API_VERSION,
			name: `${PLATFORM_DATABASE_ZONE}/${network}`,
			location: 'global',
			dependsOn: [zoneId, networkId],
			properties: { registrationEnabled: false, virtualNetwork: { id: networkId } },
		},
		{
			type: 'Microsoft.DBforPostgreSQL/flexibleServers',
			apiVersion: DATABASE_API_VERSION,
			name: model.databaseServer,
			location: model.location,
			dependsOn: [networkId, `[resourceId('Microsoft.Network/privateDnsZones/virtualNetworkLinks', '${PLATFORM_DATABASE_ZONE}', '${network}')]`],
			sku: AZURE_DATABASE_SKU,
			properties: {
				version: AZURE_DATABASE_VERSION,
				administratorLogin: AZURE_DATABASE_ADMIN,
				administratorLoginPassword: `[parameters('${DATABASE_PASSWORD_PARAMETER}')]`,
				authConfig: { passwordAuth: 'Enabled', activeDirectoryAuth: 'Disabled' },
				storage: { storageSizeGB: 32, autoGrow: 'Enabled' },
				backup: { backupRetentionDays: AZURE_DATABASE_BACKUP_DAYS, geoRedundantBackup: model.databaseGeoBackup ? 'Enabled' : 'Disabled' },
				highAvailability: { mode: 'Disabled' },
				// No `publicNetworkAccess`: Azure takes it only for a server outside a network of one's own.
				network: {
					delegatedSubnetResourceId: `[resourceId('Microsoft.Network/virtualNetworks/subnets', '${network}', '${PLATFORM_DATABASE_SUBNET}')]`,
					privateDnsZoneArmResourceId: zoneId,
				},
			},
		},
		{
			type: 'Microsoft.Authorization/locks',
			apiVersion: LOCK_API_VERSION,
			name: DATABASE_LOCK.name,
			scope: `Microsoft.DBforPostgreSQL/flexibleServers/${model.databaseServer}`,
			dependsOn: [`[resourceId('Microsoft.DBforPostgreSQL/flexibleServers', '${model.databaseServer}')]`],
			properties: { level: DATABASE_LOCK.level, notes: DATABASE_LOCK.notes },
		},
	]
}
