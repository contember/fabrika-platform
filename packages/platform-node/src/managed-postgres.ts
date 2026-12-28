import { PostgresMigrationError } from './postgres-migration-error'

/** PlanetScale's Postgres hosts, `<region>.pg.psdb.cloud` among them. */
const PLANETSCALE_HOST = /\.psdb\.cloud$/i
/** The port PlanetScale serves its transaction pooler on, beside the direct connection's 5432. */
const PLANETSCALE_POOLER_PORT = '6432'
/** `<role>.<branch id>`; a `|` after it selects a replica or another endpoint. */
const PLANETSCALE_LOGIN = /^[^.|]+(\.[a-z0-9]+)$/i

/**
 * What follows a role's name in its login on the service `provisioning` points at; '' on a plain Postgres. PlanetScale's
 * proxy routes a connection by its login, `<role>.<branch id>`, and answers 28000 to the bare role, while SQL,
 * `pg_roles` and `current_user` hold the bare role. So a derived role logs in with the suffix of the provisioning
 * credential's own user, and nothing but the login carries it.
 *
 * Refuses, by the credential's name and never its value, a PlanetScale URL without the suffix, one that selects a replica,
 * and the pooler's port: the provisioning takes a session's advisory lock, which a transaction pooler does not keep.
 */
export function loginSuffix(provisioning: URL, credential = 'the provisioning credential'): string {
	if (!PLANETSCALE_HOST.test(provisioning.hostname)) return ''
	if (provisioning.port === PLANETSCALE_POOLER_PORT) {
		throw new PostgresMigrationError(
			`${credential} names PlanetScale's pooler (port ${PLANETSCALE_POOLER_PORT}); it needs the direct connection, port 5432`,
		)
	}
	const suffix = PLANETSCALE_LOGIN.exec(decodeURIComponent(provisioning.username))?.[1]
	if (suffix === undefined) {
		throw new PostgresMigrationError(`the user of ${credential} is not \`<role>.<branch id>\`, the login PlanetScale takes for a branch's primary`)
	}
	return suffix
}
