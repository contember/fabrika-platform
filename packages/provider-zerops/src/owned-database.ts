// An application that owns its database (ADR-0098 rule 8): its commands, its two logins and their passwords. The
// platform never reads its data layer; it only names the logins the application's own bootstrap creates.

import { z } from 'zod'
import { fnv1a } from './stable-hash'
import type { ZeropsOwnedRuntime } from './types'

/** The service's superuser, which the bootstrap alone receives and no runtime service holds. */
export const FABRIKA_BOOTSTRAP_DATABASE_URL = 'FABRIKA_BOOTSTRAP_DATABASE_URL'

/**
 * The variable the bootstrap's import writes on its throwaway service, which marks a leftover as the step's: its key is
 * read back, never its value. No application may author it (`assertAuthoredManagedName`), so none can forge the mark.
 */
export const OWNED_BOOTSTRAP_MARKER = 'FABRIKA_OWNED_BOOTSTRAP_OF'

/**
 * The deploy service's plain variable holding the fingerprint of the bootstrap declaration that last ran to `ACTIVE`
 * (`ownedBootstrapFingerprint`). No application may author it: one that could would skip its own bootstrap.
 */
export const OWNED_BOOTSTRAP_DIGEST = 'FABRIKA_OWNED_BOOTSTRAP_DIGEST'

const BOOT_SUFFIX = 'boot'

/** Zerops hostnames are `[a-z0-9]{1,25}`: a deploy service this long or shorter keeps its whole name before `boot`. */
const BOOT_PREFIX_LENGTH = 25 - BOOT_SUFFIX.length

/** A longer one keeps this much, then `BOOT_HASH_LENGTH` base36 characters of a hash of its whole name. */
const BOOT_TRUNCATED_LENGTH = 17
const BOOT_HASH_LENGTH = 4

/**
 * The throwaway service the bootstrap runs on, in the application's project: the deploy service and `boot`. A deploy
 * service over 21 characters keeps its first 17 and 4 base36 characters of an FNV-1a hash of its whole name, so two
 * long names that share a beginning rarely derive the same one, and the result is always a Zerops hostname.
 */
export const ownedBootHostname = (deployService: string): string => {
	if (deployService.length <= BOOT_PREFIX_LENGTH) return `${deployService}${BOOT_SUFFIX}`
	const hash = (fnv1a(deployService) % 36 ** BOOT_HASH_LENGTH).toString(36).padStart(BOOT_HASH_LENGTH, '0')
	return `${deployService.slice(0, BOOT_TRUNCATED_LENGTH)}${hash}${BOOT_SUFFIX}`
}

/**
 * Refuse, for an application that owns its database, a declared service under the boot hostname: every deploy deletes
 * a service of that name before it runs the bootstrap. Build and registration refuse it; a stored artifact still decodes.
 */
export function assertOwnedBootHostnameFree(deployService: string, hostnames: readonly string[]): void {
	const boot = ownedBootHostname(deployService)
	if (hostnames.includes(boot)) {
		throw new Error(
			`zerops: the service \`${boot}\` is reserved for the bootstrap of an application that owns its database, which a deploy creates and deletes; rename it`,
		)
	}
}

const LOGIN_PASSWORD_PREFIX = 'FABRIKA_DATABASE_'
const LOGIN_PASSWORD_SUFFIX = '_PASSWORD'

/** The service variable that holds a login's password: `FABRIKA_DATABASE_<LOGIN>_PASSWORD`. */
export const loginPasswordVariable = (login: string): string => `${LOGIN_PASSWORD_PREFIX}${login.toUpperCase()}${LOGIN_PASSWORD_SUFFIX}`

/**
 * A login password variable of any login, current or renamed: `FABRIKA_DATABASE_<LOGIN>_PASSWORD` for a login of
 * `LOGIN_PATTERN`, upper-cased. The names an owned application may not author and the start script strips are this one family.
 */
const LOGIN_PASSWORD_FAMILY = /^FABRIKA_DATABASE_[A-Z][A-Z0-9_]*_PASSWORD$/

/**
 * Whether the boot service's import or descriptor writes `name` on it: the marker, the superuser's URL and the login
 * passwords. `SYSTEM` records and `envIsolation` aside, a leftover holding any other name is not one a deploy left.
 */
export const isBootServiceVariableName = (name: string): boolean =>
	name === FABRIKA_BOOTSTRAP_DATABASE_URL || name === OWNED_BOOTSTRAP_MARKER || LOGIN_PASSWORD_FAMILY.test(name)

/**
 * Whether an application that owns its database may not author `name`: the platform writes the login passwords, its
 * start script strips the whole family, the bootstrap alone receives the superuser, the bootstrap's service alone
 * carries the marker, and the step alone writes the digest. Other applications keep the names but the marker and the
 * digest, which no application may author.
 */
export const isOwnedDatabaseVariableName = (name: string): boolean => isBootServiceVariableName(name) || name === OWNED_BOOTSTRAP_DIGEST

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
 * `LOGIN_PASSWORD_FAMILY` as an awk condition on `k`, without `$` or a quote, which a generated script line may not hold:
 * the prefix, only name characters, and the suffix.
 */
const AWK_LOGIN_PASSWORD = 'k ~ /^FABRIKA_DATABASE_[A-Z][A-Z0-9_]*_PASSWORD/ && k !~ /[^A-Z0-9_]/ && substr(k, length(k) - 8) == \\"_PASSWORD\\"'

/**
 * The start script's lines that take the migrating login out of the server's environment: the migrating URL and every
 * login password variable it inherits, so a renamed login's password leaves too. Its stored value stays on the service
 * for a rollback. The second line fails the script when any of them is still there, or when awk is missing, so the
 * server never starts with them.
 */
export const stripMigratingEnvironmentLines = (runtime: ZeropsOwnedRuntime): readonly string[] => [
	`unset FABRIKA_APP_DATABASE_URL ${
		loginPasswordVariables(runtime).join(' ')
	} \`awk "BEGIN { for (k in ENVIRON) if (${AWK_LOGIN_PASSWORD}) print k }"\``,
	`awk "BEGIN { for (k in ENVIRON) if (k == \\"FABRIKA_APP_DATABASE_URL\\" || (${AWK_LOGIN_PASSWORD})) exit 1 }" || { echo "fabrika: the migrating login is still in the environment of the server, which does not start" >&2; exit 1; }`,
]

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
 * redirection or expansion. The generated script `exec`s it, so its exit status is the script's. The executable does not
 * start with `-`, which `exec` would read as its own option (`exec --` runs nothing and succeeds).
 */
const SINGLE_COMMAND = /^[A-Za-z0-9_./:=@%+,][A-Za-z0-9_./:=@%+,-]*( [A-Za-z0-9_./:=@%+,-]+)*$/

const singleCommand = (field: string) =>
	z.string().refine((value) => SINGLE_COMMAND.test(value), {
		message:
			`invalid fabrika manifest: runtime.owned.${field} is one executable and its arguments (words of [A-Za-z0-9_./:=@%+,-] split by single spaces, the first not starting with -), with no shell list, pipe, redirection or expansion; put more steps into a script of the application`,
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
