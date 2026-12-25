// The `provision-database` step of a Postgres environment (ADR-0065 §10): between
// `provision-resources` and `deploy-worker`, the runner's own code provisions the application's roles and schema and
// applies the bundle's migrations over the provisioning URL (`@fabrika/platform-node`), then writes the environment's
// Hyperdrive config over the runtime role. No checkout code runs here, and the provisioning URL reaches no sandbox, no
// log line, no error and no Worker. Bun-only: the deploy half runs in the runner, never in a Worker.

import type { ContractArtifact } from '@fabrika/auth-core'
import { applicationSchema } from '@fabrika/db'
import { postgresLiveTriggers } from '@fabrika/db/live-triggers'
import { FRAMEWORK_MIGRATION_BUNDLE } from '@fabrika/db/migrations'
import { contractLiveTables } from '@fabrika/db/tables'
import type {
	ApplicationRuntimeCredential,
	PendingRetirement,
	PostgresMigration,
	ProvisionApplicationDatabaseInput,
	ProvisionedApplicationDatabase,
	RuntimeSlotRefusal,
	StandbyRetirement,
	UnfinishedRotation,
} from '@fabrika/platform-node'
import { environmentDatabaseRoleNames, RETIRE_ACTIVITY_WINDOW_MS } from '@fabrika/platform-node/sql'
import { findHyperdriveConfig, hyperdriveConfigUser, writeHyperdriveConfig } from './database'
import type { WorkerSecretsOptions } from './worker-secrets'

/** What provisions the database: `@fabrika/platform-node` by default, a stand-in in tests. */
export interface DatabaseProvisioner {
	provision(input: ProvisionApplicationDatabaseInput): Promise<ProvisionedApplicationDatabase>
	/** The `*.sql` files of a bundle directory, as data, never through a link (`readApplicationMigrationFiles`). */
	readMigrations(directory: string): Promise<readonly PostgresMigration[]>
	/** Ends the login of the runtime slot other than the one the config holds, once a later deploy may (`retireApplicationStandby`). */
	retire(input: RetireStandbyInput): Promise<StandbyRetirement>
}

/** What `retire` needs: the provisioning credential, the slot the Hyperdrive config was written with, and whether this deploy moved it there. */
export interface RetireStandbyInput {
	readonly provisioningUrl: string
	readonly provisioningSecret: string
	readonly appId: string
	readonly roleScope: string
	readonly runtimeRole: string
	readonly moved: boolean
}

const WITHHELD = '(the driver error is withheld: it may contain the URL)'

/**
 * The platform's own provisioning, loaded when a Postgres environment deploys: `@fabrika/platform-node` runs Bun.SQL, so
 * nothing else of the deployer loads it. A failure is reported as `postgresFailureText` words it: the platform's own
 * message with the server's and its SQLSTATE, never the DETAIL. A driver's own error is withheld, since it may quote the URL.
 */
export const platformDatabaseProvisioner: DatabaseProvisioner = {
	provision: async (input) => {
		const platform = await import('@fabrika/platform-node')
		try {
			return await platform.provisionApplicationDatabase(input)
		} catch (error) {
			if (input.signal?.aborted === true && error === input.signal.reason) throw error
			throw new Error(`provision-database: ${platform.postgresFailureText(error) ?? `the database could not be provisioned ${WITHHELD}`}`)
		}
	},
	readMigrations: async (directory) => {
		const platform = await import('@fabrika/platform-node')
		try {
			return platform.readApplicationMigrationFiles(directory)
		} catch (error) {
			throw new Error(`provision-database: ${error instanceof platform.PostgresMigrationError ? error.message : 'the bundle migrations cannot be read'}`)
		}
	},
	retire: async (input) => {
		const platform = await import('@fabrika/platform-node')
		try {
			return await platform.retireApplicationStandby(input)
		} catch (error) {
			throw new Error(`retire-database-role: ${platform.postgresFailureText(error) ?? `the standby runtime role could not be retired ${WITHHELD}`}`)
		}
	},
}

/** Where the migrations come from: the build's copy (with the names its manifest lists), or a local deploy's checkout. */
export interface DatabaseMigrations {
	readonly app: { readonly directory: string; readonly names?: readonly string[] }
	/** The framework's migrations at the application's own release: a directory of the build's copy, or read already. */
	readonly framework:
		| { readonly directory: string; readonly names: readonly string[] }
		| { readonly migrations: readonly PostgresMigration[] }
}

export interface ProvisionDatabaseInput {
	readonly appId: string
	readonly env: string
	/**
	 * What the environment's database roles are named after: `<name prefix><env>`, the remote environment every other
	 * resource of the environment is named in. Roles are the cluster's, so two environments never share them.
	 */
	readonly roleScope: string
	/** The installation's identity in the schema's environment marker (the IAM issuer's host); absent outside one. */
	readonly installation?: string
	/** The Hyperdrive config's name, `<prefix><env>-<app>-database`. */
	readonly name: string
	/** The secret named by `database.provisioningSecret`, for the messages; never its value. */
	readonly secret: string
	readonly provisioningUrl: string | undefined
	readonly migrations: DatabaseMigrations
	/** The approved contract, whose live triggers the provisioning puts in place (ADR-0106). */
	readonly contract: Pick<ContractArtifact, 'tables'>
	readonly api: WorkerSecretsOptions
	readonly provisioner: DatabaseProvisioner
	readonly dryRun: boolean
	readonly signal: AbortSignal
	readonly log: (line: string) => void
}

/**
 * The shortest provisioning password the Cloudflare deployer accepts. Every role's password is
 * `HMAC-SHA-256(password, "fabrika-db-role:<role>")`, and the runtime role's reaches Hyperdrive: whoever reads one derived
 * password can test guesses of the provisioning password offline, so it must be long and random. Below 16 characters it
 * would also slip past the by-value leak check (`holdsProvisioningCredential`). Zerops generates its own and is not checked.
 */
export const MIN_PROVISIONING_PASSWORD_LENGTH = 20

const POSTGRES_SCHEMES: ReadonlySet<string> = new Set(['postgres:', 'postgresql:'])

/** The provisioning URL's password as the server checks it, percent-decoded; a URL that cannot be read is refused by the secret's name. */
const provisioningPassword = (provisioningUrl: string, secret: string): string => {
	try {
		const url = new URL(provisioningUrl)
		if (POSTGRES_SCHEMES.has(url.protocol)) return decodeURIComponent(url.password)
	} catch {
		// No URL, or a `%` in the password that starts no escape. The parser's error may quote the value, so it goes no further.
	}
	throw new Error(
		`provision-database: \`${secret}\` (\`database.provisioningSecret\`) cannot be read as a connection URL: it must be \`postgres://<role>:<password>@<host>:<port>/<database>\`, with every \`/\`, \`?\`, \`#\`, \`@\` and \`%\` of the password percent-encoded`,
	)
}

/**
 * Refuses a provisioning URL that cannot be read, then one whose password is shorter than
 * `MIN_PROVISIONING_PASSWORD_LENGTH`; names `secret`, never a value.
 */
export const assertProvisioningPasswordStrength = (provisioningUrl: string, secret: string): void => {
	if (provisioningPassword(provisioningUrl, secret).length < MIN_PROVISIONING_PASSWORD_LENGTH) {
		throw new Error(
			`provision-database: the password in \`${secret}\` (\`database.provisioningSecret\`) is shorter than ${MIN_PROVISIONING_PASSWORD_LENGTH} characters; the database roles' passwords derive from it and one reaches Hyperdrive, so a short one can be guessed offline: give the provisioning role a long random password`,
		)
	}
}

/** The files of a copied bundle are exactly those its manifest lists: a file the build did not record is not applied. */
const recorded = async (
	provisioner: DatabaseProvisioner,
	what: string,
	bundle: { readonly directory: string; readonly names?: readonly string[] },
): Promise<readonly PostgresMigration[]> => {
	const migrations = await provisioner.readMigrations(bundle.directory)
	const names = migrations.map((migration) => migration.name)
	if (bundle.names !== undefined && (names.length !== bundle.names.length || names.some((name, index) => name !== bundle.names?.[index]))) {
		throw new Error(`provision-database: the build's ${what} migrations are not the files its manifest lists`)
	}
	return migrations
}

/** What `provision-database` wrote: the Hyperdrive config's id, the runtime slot it logs in as, and whether this write moved it there. */
export interface ProvisionedDatabase {
	readonly id: string
	readonly runtimeRole: string
	/** The config was created, or moved from the other slot by a rotation: the retirement waits for a later deploy. */
	readonly moved: boolean
}

/**
 * The runtime slot of the environment, by its role's name, that a Hyperdrive config logs in as with `user`; null for no
 * user or one of another role. The one place that reads a role from a login user.
 */
const slotOfUser = async (input: ProvisionDatabaseInput, user: string | null): Promise<string | null> => {
	const { runtime, standby } = await environmentDatabaseRoleNames(input.appId, input.roleScope)
	return user === runtime || user === standby ? user : null
}

/**
 * Provision the environment's database and write its Hyperdrive config; answers the config's id and the runtime slot it
 * was written with, or null on a dry run.
 *
 * The order is chosen so that Hyperdrive never holds a password its role does not have:
 *
 * - No config of that name yet: nothing reaches the database through Hyperdrive, so the first runtime slot's password is
 *   reset to the derived one (`reset`) and the config is created with it. This is also the environment's first
 *   provisioning: an existing schema without its marker is refused, not adopted.
 * - A config exists (`keep`): the runtime role has two slots, `dml_…` and `dm2_…`, and no slot that may log in has its
 *   password changed. The config is read first for the slot it holds (`slotOfUser`), which the provisioning never takes for
 *   the free one; disabled in the database, it stops the deploy. On an ordinary deploy that slot logs in with the derived
 *   password, and the PUT carries what the config already has. When the provisioning credential was rotated, no slot does:
 *   the other slot gets the new derived password and the same grants, and the PUT moves the config to it, so the running
 *   Worker goes from one working password to another. The slot it left keeps logging in until `retire-database-role` of a
 *   later deploy ends it.
 *   Every case that is not a rotation it can finish (a password changed in the database, a slot set `NOLOGIN`, a rotation
 *   interrupted by another credential) is refused before anything is written (`RuntimeSlotRefusal`).
 */
export const provisionDatabase = async (input: ProvisionDatabaseInput): Promise<ProvisionedDatabase | null> => {
	const { name, secret, log, signal } = input
	if (input.dryRun) {
		log(`  [dry-run] would migrate the Postgres database over the provisioning URL in \`${secret}\` (the bundle's migrations)`)
		log(`  [dry-run] would write the Hyperdrive config ${name} (caching disabled) over the runtime role`)
		return null
	}
	const url = input.provisioningUrl
	if (url === undefined || url === '') {
		throw new Error(
			`provision-database: the application secret \`${secret}\` (\`database.provisioningSecret\`) is not set for environment \`${input.env}\``,
		)
	}
	assertProvisioningPasswordStrength(url, secret)
	signal.throwIfAborted()
	const existing = await findHyperdriveConfig(input.api, name, signal)
	const user = existing === null ? null : await hyperdriveConfigUser(input.api, { id: existing, name }, signal)
	// Null when Cloudflare names no user, or one that is no slot of the environment (a config edited by hand).
	const held = await slotOfUser(input, user)
	if (existing !== null && held === null) {
		const said = user === null
			? `Cloudflare does not say which role the Hyperdrive config ${name} logs in as`
			: `the Hyperdrive config ${name} logs in as none of the environment's runtime roles`
		log(`  ${said}; the deploy goes by the records in the database, which miss a move that stopped before it was recorded`)
	}
	// Checked against the manifest here; `provisionApplicationDatabase` reads the directory again and refuses an empty one.
	await recorded(input.provisioner, 'application', input.migrations.app)
	const frameworkSource = input.migrations.framework
	const framework = 'migrations' in frameworkSource ? frameworkSource.migrations : await recorded(input.provisioner, 'framework', frameworkSource)
	signal.throwIfAborted()
	const provisioned = await input.provisioner.provision({
		provisioningUrl: url,
		appId: input.appId,
		environment: { ...(input.installation === undefined ? {} : { installation: input.installation }), app: input.appId, environment: input.env },
		roleScope: input.roleScope,
		provisioningSecret: secret,
		firstProvisioning: existing === null,
		migrationsDirectory: input.migrations.app.directory,
		framework: { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: framework },
		liveTriggers: {
			functions: postgresLiveTriggers(applicationSchema(input.appId), contractLiveTables(input.contract)),
			log: (line) => log(`  ${line}`),
		},
		runtimePassword: existing === null ? 'reset' : 'keep',
		...(held === null ? {} : { pooledRole: held }),
		signal,
		// Logged when it happens, so a migration that fails afterwards leaves the retirement in the run's log.
		onRetired: (role) =>
			log(
				`  ${role} no longer logs in: the record of the earlier rotation showed the Hyperdrive config had left it long enough ago, so it was retired before the migrations`,
			),
	})
	if (provisioned.state === 'refused') throw new Error(slotRefusal(provisioned, { secret, name, held }))
	log(
		provisioned.applied.length === 0
			? `  the Postgres database ${provisioned.schema} is up to date`
			: `  applied to ${provisioned.schema}: ${provisioned.applied.join(', ')}`,
	)
	if (provisioned.rotated) {
		log(
			`  the provisioning credential in \`${secret}\` changed: the runtime role ${provisioned.runtimeRole} now holds the password it derives, and the Hyperdrive config moves to it; the role it leaves logs in until a later deploy retires it`,
		)
	} else if (held !== null && held !== provisioned.runtimeRole) {
		log(
			`  the Hyperdrive config moves from ${held} to ${provisioned.runtimeRole}, which logs in with the provisioning credential in \`${secret}\` already; ${held} logs in until a later deploy retires it`,
		)
	}
	signal.throwIfAborted()
	const id = await writeHyperdriveConfig(input.api, { name, existing, origin: originOf(provisioned.runtime) }, signal)
	log(`  ${existing === null ? 'created' : 'updated'} the Hyperdrive config ${name} (${id}) over ${provisioned.runtimeRole}, caching disabled`)
	const moved = existing === null || provisioned.rotated || (user !== null && held !== provisioned.runtimeRole)
	return { id, runtimeRole: provisioned.runtimeRole, moved }
}

/**
 * Why a deploy stopped before it wrote anything, and how the operator goes on. Names roles, the secret and the config,
 * never a value. `held` is the slot the config logs in as, null when Cloudflare did not say.
 */
const slotRefusal = (
	refusal: {
		readonly reason: RuntimeSlotRefusal
		readonly roles: readonly string[]
		readonly pending?: PendingRetirement
		readonly unfinished?: UnfinishedRotation
	},
	{ secret, name, held }: { readonly secret: string; readonly name: string; readonly held: string | null },
): string => {
	const { reason, pending, unfinished } = refusal
	const listed = refusal.roles.join(' and ')
	const tail = 'nothing was migrated or changed; docs/reference/cloudflare-platform.md has the recoveries'
	switch (reason) {
		case 'password-changed':
			return `provision-database: the runtime role ${listed} no longer logs in with the password derived from the provisioning credential in \`${secret}\`, while the migration role still does: the credential is the one the last deploy used, and the role's password was changed in the database (a role may always change its own). Set the role's password back to the derived one. Only if the Worker cannot reach the database any more, you may instead delete the Hyperdrive config \`${name}\` and deploy again, which provisions it as the first time and resets the passwords; ${tail}`
		case 'login-disabled':
			return `provision-database: the runtime role ${listed} of the environment may not log in (NOLOGIN), and the deploy hands Hyperdrive neither that role nor the other one while the role the config holds cannot connect (to cut an environment off its data while a rotation is pending, disable both roles). If the login was disabled on purpose (an environment taken offline and cut off its data), enable it again on the role the Hyperdrive config \`${name}\` names as its user${
				held === null ? '' : `, ${held}`
			}, which still holds its password (\`ALTER ROLE ${held ?? '<that role>'} LOGIN\` with the provisioning credential), then deploy or resume; ${tail}`
		case 'rotation-unfinished': {
			const prepared = unfinished?.prepared ?? listed
			const [state, repair] = unfinished?.logsIn === true
				? ['no longer logs in with the password it was given', `Set ${prepared}'s password back to the one the credential derives`]
				: ['may not log in since (NOLOGIN)', `Enable ${prepared} with the provisioning credential (\`ALTER ROLE ${prepared} LOGIN\`)`]
			const config = held === null
				? `Nothing says whether the Hyperdrive config \`${name}\` moved to ${prepared} already; if it did and the login was disabled to cut the environment off its data, enabling it ends that`
				: `The Hyperdrive config \`${name}\` still holds ${held}, with the password of the credential before the rotation, and needs no repair`
			return `provision-database: a rotation to the provisioning credential in \`${secret}\` did not finish: a deploy prepared the runtime role ${prepared} for it, and ${prepared} ${state}. ${config}. ${repair}, then deploy, which moves the config to it; ${tail}`
		}
		case 'rotation-interrupted': {
			const overtaken =
				`provision-database: both runtime roles ${listed} log in and neither with the password the provisioning credential in \`${secret}\` derives: a rotation of that credential did not finish before it changed again`
			const back = `Put the credential of the unfinished rotation back in \`${secret}\` and deploy, then change it`
			const left = refusal.roles.find((role) => role !== held)
			if (held === null || left === undefined) {
				return `${overtaken}, and no record of it says which role the Hyperdrive config \`${name}\` holds. ${back}; ${tail}`
			}
			return `${overtaken}. The Hyperdrive config \`${name}\` holds ${held}. ${back}; or, once no session of ${left} is active, retire that role with the provisioning credential (\`${
				retireStatement(left)
			}\`) and deploy, which rotates it to the new credential; ${tail}`
		}
		case 'retirement-pending': {
			if (pending === undefined) {
				return `provision-database: the earlier rotation of the provisioning credential in \`${secret}\` is not retired yet; ${tail}`
			}
			const { active, standby, wait } = pending
			const finish = wait.reason === 'sessions'
				? `${wait.sessions} session(s) of ${standby} are busy or were active in the last ${
					minutes(RETIRE_ACTIVITY_WINDOW_MS)
				}; if nothing of yours uses it, end them (${
					terminateSessions(standby)
				}) and deploy again. Whoever holds the old credential can keep a session busy and hold this off for as long as they like, so after a leak retire it by hand as below and end its sessions`
				: wait.reason === 'unrecorded'
				? 'deploy again'
				: `deploy again at or after ${atDatabaseTime(wait.retireAt)}`
			return `provision-database: the provisioning credential in \`${secret}\` changed again before the earlier rotation finished: the Hyperdrive config \`${name}\` holds ${active}, and ${standby}, which that rotation left, still logs in with the credential before it and cannot take the new one yet. To finish it, ${finish} (that deploy retires ${standby} and rotates to the new credential), or retire it now with the provisioning credential: \`${
				retireStatement(standby)
			}\`, then deploy; ${tail}`
		}
	}
}

/** The statement that retires `role` by hand, with the provisioning credential. */
const retireStatement = (role: string): string => `ALTER ROLE ${role} NOLOGIN PASSWORD NULL;`
/** The statement that ends `role`'s sessions, with the provisioning credential. */
const terminateSessions = (role: string): string => `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${role}';`
/** A time of the database's clock, as the run shows it. */
const atDatabaseTime = (ms: number): string => `${new Date(ms).toISOString()} (the database's clock)`

/**
 * The `retire-database-role` step, right after `provision-database`: the runtime slot the Hyperdrive config left in an
 * earlier deploy stops logging in (`NOLOGIN`, no password), so a rotated provisioning credential's old derived password
 * opens nothing. Never in the deploy that moved the config, and only once the database records that the config has held
 * the new slot for 15 minutes (`RETIRE_STANDBY_AFTER_MS`) with no session of the old one busy or recently active (`retireApplicationStandby`).
 * It never fails the deploy and does not wait on the Worker's: what it cannot do now is a warning, and the next deploy
 * of the environment tries again. Answers what the run must show at its end (`CloudflareDeployResult.notices`): a
 * rotation that is not finished, with when a deploy finishes it and the statement that finishes it by hand, or the
 * warning; null when nothing waits.
 */
export const retireDatabaseStandby = async (input: {
	readonly appId: string
	readonly roleScope: string
	readonly secret: string
	readonly provisioningUrl: string | undefined
	readonly written: { readonly runtimeRole: string | null; readonly moved: boolean }
	readonly provisioner: DatabaseProvisioner
	readonly dryRun: boolean
	readonly signal: AbortSignal
	readonly log: (line: string) => void
}): Promise<string | null> => {
	if (input.dryRun) {
		input.log('  [dry-run] would end the login of the runtime role the Hyperdrive config left in an earlier deploy')
		return null
	}
	const url = input.provisioningUrl
	const active = input.written.runtimeRole
	if (url === undefined || url === '' || active === null) {
		const warning = 'warning: no Hyperdrive config was written, so no runtime role is retired; the next deploy tries again'
		input.log(`  ${warning}`)
		return warning
	}
	input.signal.throwIfAborted()
	let retirement: StandbyRetirement
	try {
		retirement = await input.provisioner.retire({
			provisioningUrl: url,
			provisioningSecret: input.secret,
			appId: input.appId,
			roleScope: input.roleScope,
			runtimeRole: active,
			moved: input.written.moved,
		})
	} catch (error) {
		// The provisioner's messages name roles and SQLSTATEs, never a credential.
		const message = error instanceof Error ? error.message : 'the retirement failed'
		const roles = await environmentDatabaseRoleNames(input.appId, input.roleScope)
		const other = active === roles.runtime ? roles.standby : roles.runtime
		const warning =
			`warning: ${message}; if ${other}, the runtime role the Hyperdrive config does not hold, still logs in, it does until a later deploy retires it, or retire it by hand with the provisioning credential: \`${
				retireStatement(other)
			}\``
		input.log(`  ${warning}`)
		return warning
	}
	input.log(retirementLine(retirement, active))
	return retirementNotice(retirement)
}

/** What a waiting retirement asks of the operator, at the end of the run: when a deploy finishes the rotation, and how to by hand. */
const retirementNotice = (retirement: StandbyRetirement): string | null => {
	if (retirement.state !== 'waiting') return null
	const role = retirement.role
	const byHand = `or retire it by hand now with the provisioning credential: \`${
		retireStatement(role)
	}\` (after a leak of the old credential, do that now and end its sessions: \`${terminateSessions(role)}\`)`
	switch (retirement.reason) {
		case 'recorded':
		case 'recent':
			return `rotation pending: ${role} still logs in with the provisioning credential before the rotation. Deploy again at or after ${
				atDatabaseTime(retirement.retireAt)
			} to retire it, ${byHand}`
		case 'sessions':
			return `rotation pending: ${retirement.sessions} session(s) of ${role} are busy or were active in the last ${
				minutes(RETIRE_ACTIVITY_WINDOW_MS)
			}, so it is not retired. Whoever holds the old credential can keep a session busy and hold the retirement off for as long as they like, and a further rotation is refused until ${role} is retired. If nothing of yours connects as ${role}, end them (\`${
				terminateSessions(role)
			}\`) and deploy again, ${byHand}`
		case 'unrecorded':
			return `rotation pending: ${role} still logs in and no record of the move says it may be retired; deploy again, ${byHand}`
	}
}

const minutes = (ms: number): string => `${Math.max(1, Math.ceil(ms / 60_000))} min`

const retirementLine = (retirement: StandbyRetirement, active: string): string => {
	switch (retirement.state) {
		case 'none':
			return `  only ${active} logs in`
		case 'retired':
			return `  ${retirement.role} no longer logs in; ${active}, which the Hyperdrive config holds, does`
		case 'waiting':
			switch (retirement.reason) {
				case 'recorded':
					return `  ${retirement.role} still logs in: the Hyperdrive config moved to ${active} in this deploy or was not recorded there yet; a deploy at least ${
						minutes(retirement.afterMs)
					} from now retires it`
				case 'recent':
					return `  ${retirement.role} still logs in: the Hyperdrive config has held ${active} for too short a time; a deploy in ${
						minutes(retirement.remainingMs)
					} or later retires it`
				case 'sessions':
					return `  ${retirement.role} still logs in: ${retirement.sessions} session(s) of it are busy or were active in the last ${
						minutes(RETIRE_ACTIVITY_WINDOW_MS)
					} while the Hyperdrive config holds ${active}, so something still uses the old credential; a later deploy retires it once none does (end them with \`${
						terminateSessions(retirement.role)
					}\`)`
				case 'unrecorded':
					return `  ${retirement.role} still logs in: no record of the move to ${active} says it may be retired`
			}
	}
}

const originOf = (runtime: ApplicationRuntimeCredential) => ({
	host: runtime.host,
	port: runtime.port,
	database: runtime.database,
	user: runtime.user,
	password: runtime.password,
})
