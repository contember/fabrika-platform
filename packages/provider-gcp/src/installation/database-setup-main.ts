// The database setup's entry: the command of the setup Job (`platform-database.ts`), once on install and on every upgrade,
// before the services start. It connects as the instance's `postgres` user and runs the setup every managed database
// shares (`@fabrika/platform-node/database-setup`): each service's user and database, closed to the others.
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
import { GCP_DATABASE_CA_FILE } from '../application-database'
import {
	GCP_DATABASE_SETUP_ADMIN_PASSWORD,
	GCP_DATABASE_SETUP_HOST,
	gcpDatabaseSetupPasswordVariable,
	gcpPlatformDatabaseAdminUrl,
} from './platform-database'

function required(variables: Readonly<Record<string, string | undefined>>, name: string): string {
	const value = variables[name]?.trim() ?? ''
	if (value === '') throw new Error(`gcp: the database setup's ${name} is not set`)
	return value
}

/** Runs the setup with `variables` (the process's environment). */
export async function runGcpDatabaseSetup(variables: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
	const url = gcpPlatformDatabaseAdminUrl(required(variables, GCP_DATABASE_SETUP_HOST), required(variables, GCP_DATABASE_SETUP_ADMIN_PASSWORD))
	const passwords: Record<PlatformDatabaseService, string> = { iam: '', control: '', operations: '' }
	for (const service of PLATFORM_DATABASE_SERVICES) passwords[service] = required(variables, gcpDatabaseSetupPasswordVariable(service))
	const steps = databaseSetupSteps('gcp', passwords)
	// Bun's client would refuse the connection too, but with an error that names no file.
	if (!await Bun.file(GCP_DATABASE_CA_FILE).exists()) {
		throw new Error(`gcp: ${GCP_DATABASE_CA_FILE} is not readable in this image: without it the database cannot be checked`)
	}
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		await runDatabaseSetup('gcp', databaseSetupSession(sql), steps)
	} finally {
		await sql.close()
	}
}

if (import.meta.main) {
	try {
		await runGcpDatabaseSetup()
		console.info('gcp: the database setup is done')
	} catch (error) {
		// Its own errors name a step or a variable, never a value; anything else is cut to its kind.
		console.error(error instanceof Error && error.message.startsWith('gcp: ') ? error.message : 'gcp: the database setup failed')
		process.exit(1)
	}
}
