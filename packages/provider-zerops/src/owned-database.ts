// An application that owns its database (ADR-0098 rule 8): its commands, its two logins and their passwords. The
// platform never reads its data layer; it only names the logins the application's own bootstrap creates.

import { z } from 'zod'
import type { ZeropsOwnedRuntime } from './types'

/** The service's superuser, which the bootstrap alone receives and no runtime service holds. */
export const FABRIKA_BOOTSTRAP_DATABASE_URL = 'FABRIKA_BOOTSTRAP_DATABASE_URL'

const LOGIN_PASSWORD_PREFIX = 'FABRIKA_DATABASE_'
const LOGIN_PASSWORD_SUFFIX = '_PASSWORD'

/** The service variable that holds a login's password: `FABRIKA_DATABASE_<LOGIN>_PASSWORD`. */
export const loginPasswordVariable = (login: string): string => `${LOGIN_PASSWORD_PREFIX}${login.toUpperCase()}${LOGIN_PASSWORD_SUFFIX}`

/** A login password variable of any login, current or renamed: the family the start script strips. */
const LOGIN_PASSWORD_FAMILY = /^FABRIKA_DATABASE_[A-Z0-9_]+_PASSWORD$/

/**
 * Whether an application that owns its database may not author `name`: the platform writes the login passwords, its
 * start script strips the whole family, and the bootstrap alone receives the superuser. Other applications keep the names.
 */
export const isOwnedDatabaseVariableName = (name: string): boolean => name === FABRIKA_BOOTSTRAP_DATABASE_URL || LOGIN_PASSWORD_FAMILY.test(name)

/** Refuse, for an application that owns its database, a configuration or secret name the platform keeps for it. */
export function assertOwnedDatabaseNamesUnused(names: Iterable<string>): void {
	for (const name of names) {
		if (isOwnedDatabaseVariableName(name)) {
			throw new Error(
				`zerops: \`${name}\` is kept for the login passwords and the bootstrap of an application that owns its database (ADR-0098 rule 8); rename it`,
			)
		}
	}
}

/**
 * The start script's line that takes the migrating login out of the server's environment: the migrating URL and every
 * login password variable the service holds, so a renamed login's password leaves too. Its stored value stays on the
 * service for a rollback. The current pair is named as well, in case the listing finds nothing.
 */
export const stripMigratingEnvironmentLine = (runtime: ZeropsOwnedRuntime): string =>
	`unset FABRIKA_APP_DATABASE_URL ${
		loginPasswordVariables(runtime).join(' ')
	} \`env | sed -n "s/^\\(FABRIKA_DATABASE_[A-Z0-9_]*_PASSWORD\\)=.*/\\1/p"\``

/** A PostgreSQL role name no quoting changes, short enough for its variable name. */
const LOGIN_PATTERN = /^[a-z][a-z0-9_]{0,47}$/

/** The users the platform's PostgreSQL service creates itself (`docs/reference/zerops-platform.md`). */
const SERVICE_USERS: ReadonlySet<string> = new Set(['postgres', 'db', 'zps'])

/** Printable ASCII, so one line; without a quote, a backquote, a backslash or `$`, so a `printf` script line carries it as is. */
const isOwnedCommand = (value: string): boolean => value.trim() !== '' && /^[\x20-\x7e]+$/.test(value) && !/['"`$\\]/.test(value)

const command = (field: string) =>
	z.string().refine(isOwnedCommand, {
		message: `invalid fabrika manifest: runtime.owned.${field} is one command of printable ASCII without a quote, a backquote, a backslash or $`,
	})

/**
 * One executable and its arguments, words of `[A-Za-z0-9_./:=@%+,-]` split by single spaces: no shell list, pipe,
 * redirection or expansion. The generated script `exec`s it, so its exit status is the script's.
 */
const SINGLE_COMMAND = /^[A-Za-z0-9_./:=@%+,-]+( [A-Za-z0-9_./:=@%+,-]+)*$/

const singleCommand = (field: string) =>
	z.string().refine((value) => SINGLE_COMMAND.test(value), {
		message:
			`invalid fabrika manifest: runtime.owned.${field} is one executable and its arguments (words of [A-Za-z0-9_./:=@%+,-] split by single spaces), with no shell list, pipe, redirection or expansion; put more steps into a script of the application`,
	})

const login = (field: string) =>
	z.string().refine((value) => LOGIN_PATTERN.test(value) && !SERVICE_USERS.has(value) && !value.startsWith('pg_'), {
		message:
			`invalid fabrika manifest: runtime.owned.logins.${field} is a role name matching [a-z][a-z0-9_]{0,47}, not pg_* and none of the service's own users (postgres, db, zps)`,
	})

export const ownedRuntimeSchema = z.object({
	bootstrap: command('bootstrap'),
	build: command('build'),
	migrate: singleCommand('migrate'),
	start: singleCommand('start'),
	logins: z.object({ migrate: login('migrate'), serve: login('serve') }).strict().refine((logins) => logins.migrate !== logins.serve, {
		message: 'invalid fabrika manifest: runtime.owned.logins names two different logins, one to migrate with and one to serve with',
	}),
	drain: z.boolean().optional(),
}).strict() satisfies z.ZodType<ZeropsOwnedRuntime, z.ZodTypeDef, unknown>

/** The password variables of an application's two logins, migrating login first. */
export const loginPasswordVariables = (runtime: ZeropsOwnedRuntime): readonly [string, string] => [
	loginPasswordVariable(runtime.logins.migrate),
	loginPasswordVariable(runtime.logins.serve),
]

/** A new login password: 32 random bytes as hex, which a database URL carries unescaped. */
export const generateLoginPassword = (): string =>
	Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * The login passwords a service lacks, each with a new value. A present one is kept whatever it holds: a sensitive value
 * cannot be read back, and the bootstrap set the login's password from it.
 */
export const missingLoginPasswords = (runtime: ZeropsOwnedRuntime, presentKeys: readonly string[]): { key: string; value: string }[] =>
	loginPasswordVariables(runtime).filter((key) => !presentKeys.includes(key)).map((key) => ({ key, value: generateLoginPassword() }))
