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

/** Whether only the platform and the bootstrap use `name`, so no application configuration may author it. */
export const isOwnedDatabaseVariableName = (name: string): boolean =>
	name === FABRIKA_BOOTSTRAP_DATABASE_URL || name.startsWith(LOGIN_PASSWORD_PREFIX)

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

const login = (field: string) =>
	z.string().refine((value) => LOGIN_PATTERN.test(value) && !SERVICE_USERS.has(value) && !value.startsWith('pg_'), {
		message:
			`invalid fabrika manifest: runtime.owned.logins.${field} is a role name matching [a-z][a-z0-9_]{0,47}, not pg_* and none of the service's own users (postgres, db, zps)`,
	})

export const ownedRuntimeSchema = z.object({
	bootstrap: command('bootstrap'),
	build: command('build'),
	migrate: command('migrate'),
	start: command('start'),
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
