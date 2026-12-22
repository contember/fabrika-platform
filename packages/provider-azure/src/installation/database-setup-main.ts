// The database setup's entry: the command of the platform's setup job, which runs once on install and on every upgrade,
// before the services start. It connects as the server's administrator and runs the setup every managed database shares
// (`@fabrika/platform-node/database-setup`): each service's user and database, closed to the others.
// `platform-services.ts` renders the job.
//
// It prints the step it failed at, never a password.

import {
	databaseSetupSession,
	databaseSetupSteps,
	PLATFORM_DATABASE_SERVICES,
	type PlatformDatabaseService,
	runDatabaseSetup,
} from '@fabrika/platform-node/database-setup'
import { SQL } from 'bun'
import { AZURE_DATABASE_CA_FILE, azureDatabaseAdminUrl } from './platform-database'

/** The setup job's variables: the server's host in the clear, every password a secret of the job. */
export const AZURE_DATABASE_SETUP_VARIABLES = {
	host: 'FABRIKA_AZURE_DATABASE_HOST',
	adminPassword: 'FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD',
} as const

/** The variable a service's database password reaches the setup in. */
export function azureDatabaseSetupPasswordVariable(service: PlatformDatabaseService): string {
	return `FABRIKA_AZURE_DATABASE_${service.toUpperCase()}_PASSWORD`
}

function required(variables: Readonly<Record<string, string | undefined>>, name: string): string {
	const value = variables[name]?.trim() ?? ''
	if (value === '') throw new Error(`azure: the database setup's ${name} is not set`)
	return value
}

/** Runs the setup with `variables` (the process's environment). */
export async function runAzureDatabaseSetup(variables: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
	const host = required(variables, AZURE_DATABASE_SETUP_VARIABLES.host)
	const url = azureDatabaseAdminUrl(host, required(variables, AZURE_DATABASE_SETUP_VARIABLES.adminPassword))
	const passwords: Record<PlatformDatabaseService, string> = { iam: '', control: '', operations: '' }
	for (const service of PLATFORM_DATABASE_SERVICES) passwords[service] = required(variables, azureDatabaseSetupPasswordVariable(service))
	const steps = databaseSetupSteps('azure', passwords)
	// Bun's client would refuse the connection too, but with an error that names no file.
	if (!await Bun.file(AZURE_DATABASE_CA_FILE).exists()) {
		throw new Error(`azure: ${AZURE_DATABASE_CA_FILE} is not readable in this image: without it the database server cannot be checked`)
	}
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		await runDatabaseSetup('azure', databaseSetupSession(sql), steps)
	} finally {
		await sql.close()
	}
}

if (import.meta.main) {
	try {
		await runAzureDatabaseSetup()
		console.info('azure: the database setup is done')
	} catch (error) {
		// Its own errors name a step or a variable, never a value; anything else is cut to its kind.
		console.error(error instanceof Error && error.message.startsWith('azure: ') ? error.message : 'azure: the database setup failed')
		process.exit(1)
	}
}
