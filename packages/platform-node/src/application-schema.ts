// The application's schema name (ADR-0017), runtime-neutral: the runner derives it, and Control classifies a commit's
// migrations against the same name in a Worker.

import { PostgresMigrationError } from './postgres-migration-error'

/** IAM's application id alphabet; `-` maps to `_`, which the alphabet lacks, so two ids never share a schema. */
const APP_ID = /^[a-z0-9][a-z0-9-]*$/
/** Postgres truncates identifiers to 63 bytes; `app_` takes four of them. */
const MAX_APP_ID_LENGTH = 59

export function validateApplicationId(appId: string): void {
	if (!APP_ID.test(appId) || appId.length > MAX_APP_ID_LENGTH) {
		throw new PostgresMigrationError(`Invalid application id for a database schema: ${appId} (lowercase letters, digits and -, at most 59)`)
	}
}

/** `app_<id>`: the schema an application's migrations create and its data layer sets as its `search_path`. */
export function applicationDatabaseSchema(appId: string): string {
	validateApplicationId(appId)
	return `app_${appId.replaceAll('-', '_')}`
}

/**
 * A session of the standby slot holds its retirement back while it is not idle (a query running, or a transaction
 * open, however long ago it began), or when it started or went idle within this window, whenever it started relative
 * to the move: an edge that still holds the old config serves through pooled connections it may have opened before
 * the move, and each query it runs moves `state_change` into the window. A session idle for longer carries no traffic,
 * and Postgres would keep it working after the retirement anyway (`NOLOGIN` ends no session).
 * Runtime-neutral, so the deployer names it in its messages without loading the driver.
 */
export const RETIRE_ACTIVITY_WINDOW_MS = 15 * 60_000

/** The prefixes of one environment's roles: the migration role, the runtime role's two slots (ADR-0065 §10). */
export const ENVIRONMENT_ROLE_PREFIXES = { migration: 'mig_', runtime: 'dml_', standby: 'dm2_' } as const
/** The longest application-id part of an environment's role name: a prefix + it + `_` + the scope hash stay within 63 bytes. */
const ENVIRONMENT_ROLE_SLUG_LENGTH = 48
/** The scope hash's hex characters: its first 40 bits. */
export const ENVIRONMENT_ROLE_HASH_LENGTH = 10

/** One environment's schema and role names. */
export interface EnvironmentDatabaseRoleNames {
	readonly schema: string
	readonly migration: string
	/** The first runtime slot, `dml_…`: every environment's runtime role until a credential rotation moves it. */
	readonly runtime: string
	/** The second runtime slot, `dm2_…`, which a rotation of the provisioning credential moves the Hyperdrive config to. */
	readonly standby: string
}

/** What the environment's role hash is taken over: the application id and the scope. */
export const environmentRoleHashInput = (appId: string, scope: string): string => `fabrika-db-environment:${appId}\n${scope}`

/** The environment's names from the hex SHA-256 of `environmentRoleHashInput`, cut to `ENVIRONMENT_ROLE_HASH_LENGTH`. */
export function environmentRoleNames(appId: string, hash: string): EnvironmentDatabaseRoleNames {
	const schema = applicationDatabaseSchema(appId)
	const slug = schema.slice('app_'.length, 'app_'.length + ENVIRONMENT_ROLE_SLUG_LENGTH)
	const tail = `${slug}_${hash.slice(0, ENVIRONMENT_ROLE_HASH_LENGTH)}`
	return {
		schema,
		migration: `${ENVIRONMENT_ROLE_PREFIXES.migration}${tail}`,
		runtime: `${ENVIRONMENT_ROLE_PREFIXES.runtime}${tail}`,
		standby: `${ENVIRONMENT_ROLE_PREFIXES.standby}${tail}`,
	}
}

/**
 * `environmentDatabaseRoles` of `@fabrika/platform-node` over Web Crypto, for a runtime without `node:crypto` (Control's
 * Worker naming what an environment's removal leaves in the operator's database).
 */
export async function environmentDatabaseRoleNames(appId: string, scope: string): Promise<EnvironmentDatabaseRoleNames> {
	if (scope === '' || scope.length > 255) throw new PostgresMigrationError('Invalid environment role scope: 1 to 255 characters')
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(environmentRoleHashInput(appId, scope))))
	return environmentRoleNames(appId, Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''))
}
