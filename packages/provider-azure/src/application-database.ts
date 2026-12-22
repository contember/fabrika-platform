// What the deploy of an application with a database takes of its namespace's server (`namespace-database.ts`).
//
// The application has a schema of its own in the server's `postgres` database and two roles (ADR-0017), all made by its
// migration job, which runs the application's image with the provisioning credential: the server administrator's. The
// server's process gets the runtime role's credential alone, derived from it.

import { applicationRuntimeUrl } from '@fabrika/platform-node'
import { fileURLToPath } from 'node:url'
import { AZURE_DATABASE_CA_FILE, azureDatabaseAdminUrl, azureDatabaseHost } from './installation/platform-database'
import { type AzureDatabaseLookInput, azureDatabasePassword, lookAtAzureDatabase } from './namespace-database'
import { azureDatabaseRefusalText } from './namespace-database-refusal'
import { azureNamespaceDatabaseServer } from './resources'
import { PROVISIONING_DATABASE_URL, RUNTIME_DATABASE_URL } from './workloads'

/**
 * The connections one replica opens. The default server leaves its users 35 for all the namespace's applications, and a
 * deploy runs two revisions of one at once beside its migrations.
 */
export const AZURE_APP_DATABASE_CONNECTIONS = 5

/**
 * Refuses a deploy whose server does not serve. The placement a deploy is given may be from before the republish that
 * made the server, so Azure is asked, not the placement.
 */
export async function requireAzureDatabase(input: AzureDatabaseLookInput): Promise<void> {
	const look = await lookAtAzureDatabase(input)
	if (look.state === 'ready') return
	const name = azureNamespaceDatabaseServer(input.installation, input.namespace)
	if (look.state === 'refused') throw new Error(`azure: ${azureDatabaseRefusalText(name, look.reason)}`)
	throw new Error(
		look.state === 'working'
			? `azure: the namespace's database server ${name} is still being made, which takes minutes: deploy again once it is ready`
			: `azure: the namespace has no database server ${name}: reconcile it, and its page in the console says why if there is still none`,
	)
}

/** The variables of an application with a database, by who reads them. Both URLs are credentials. */
export interface AzureDatabaseValues {
	readonly server: Readonly<Record<string, string>>
	/** The migration job's alone. */
	readonly init: Readonly<Record<string, string>>
}

export function azureDatabaseValues(appId: string, databaseKey: string, server: string): AzureDatabaseValues {
	const provisioningUrl = azureDatabaseAdminUrl(azureDatabaseHost(server), azureDatabasePassword(databaseKey, server))
	return {
		server: {
			[RUNTIME_DATABASE_URL]: applicationRuntimeUrl(provisioningUrl, appId),
			// No secret, but a framework name not known to be public is written as one (`isManagedCredential`).
			FABRIKA_APP_DATABASE_CONNECTIONS: String(AZURE_APP_DATABASE_CONNECTIONS),
		},
		init: { [PROVISIONING_DATABASE_URL]: provisioningUrl },
	}
}

/** The certificates an application's image checks the server by, where the URLs' `sslrootcert` names them. */
export async function azureDatabaseCertificates(): Promise<{ readonly path: string; readonly lines: readonly string[] }> {
	const pem = await Bun.file(fileURLToPath(new URL('../database-ca.pem', import.meta.url))).text()
	return { path: AZURE_DATABASE_CA_FILE, lines: pem.trimEnd().split('\n') }
}
