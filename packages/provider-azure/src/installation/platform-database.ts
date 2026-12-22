// The installation's database on Azure: one PostgreSQL Flexible Server that IAM, Control and Operations share, as part
// of the platform's group (`platform-template.ts`).
//
// - **One server, a database and a user for each service**, as on AWS (`provider-aws`'s `installation/database.ts`). The
//   server's administrator (`fabrika_admin`) creates them and is no service's. The setup that does is not built yet.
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
// removing it may disrupt the server: the template writes the endpoint, so another deployment does not take it off.

import type { TemplateResource } from './group-template'
import type { AzureInstallationModel } from './model'

export const DATABASE_API_VERSION = '2026-10-01'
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
