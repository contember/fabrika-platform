// The `provision-database` step of a Postgres environment (ADR-0065 §10, D1 of the Hyperdrive sprint): between
// `provision-resources` and `deploy-worker`, the runner's own code provisions the application's roles and schema and
// applies the bundle's migrations over the provisioning URL (`@fabrika/platform-node`), then writes the environment's
// Hyperdrive config over the runtime role. No checkout code runs here, and the provisioning URL reaches no sandbox, no
// log line, no error and no Worker. Bun-only: the deploy half runs in the runner, never in a Worker.

import { FRAMEWORK_MIGRATION_BUNDLE } from '@fabrika/db/migrations'
import type {
	ApplicationRuntimeCredential,
	PostgresMigration,
	ProvisionApplicationDatabaseInput,
	ProvisionedApplicationDatabase,
} from '@fabrika/platform-node'
import { findHyperdriveConfig, passwordForms, writeHyperdriveConfig } from './database'
import type { WorkerSecretsOptions } from './worker-secrets'

/** What provisions the database: `@fabrika/platform-node` by default, a stand-in in tests. */
export interface DatabaseProvisioner {
	provision(input: ProvisionApplicationDatabaseInput): Promise<ProvisionedApplicationDatabase>
	/** The `*.sql` files of a bundle directory, as data, never through a link (`readApplicationMigrationFiles`). */
	readMigrations(directory: string): Promise<readonly PostgresMigration[]>
}

/**
 * The platform's own provisioning, loaded when a Postgres environment deploys: `@fabrika/platform-node` runs Bun.SQL, so
 * nothing else of the deployer loads it. A failure that is not the platform's own `PostgresMigrationError` (whose
 * messages name no credential) is reported by its SQLSTATE alone: a driver's message may quote the URL.
 */
export const platformDatabaseProvisioner: DatabaseProvisioner = {
	provision: async (input) => {
		const platform = await import('@fabrika/platform-node')
		try {
			return await platform.provisionApplicationDatabase(input)
		} catch (error) {
			if (error instanceof platform.PostgresMigrationError) throw new Error(`provision-database: ${error.message}`)
			const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'errno') : undefined
			throw new Error(`provision-database: the database could not be provisioned${typeof code === 'string' ? ` (SQLSTATE ${code})` : ''}`)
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

/** Refuses a provisioning URL whose password is shorter than `MIN_PROVISIONING_PASSWORD_LENGTH`; names `secret`, never a value. */
export const assertProvisioningPasswordStrength = (provisioningUrl: string, secret: string): void => {
	// The decoded form, the password the server checks; a URL that does not parse is refused later by the provisioning.
	const password = passwordForms(provisioningUrl).at(-1) ?? ''
	if (password.length < MIN_PROVISIONING_PASSWORD_LENGTH) {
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

/**
 * Provision the environment's database and write its Hyperdrive config; answers the config's id, or null on a dry run.
 *
 * The password order (review P3) is chosen so that Hyperdrive never holds a password the runtime role does not have:
 *
 * - No config of that name yet: nothing reaches the database through Hyperdrive, so the runtime role's password is reset
 *   to the derived one (`reset`) and the config is created with it. This is also the environment's first provisioning:
 *   an existing schema without its marker is refused, not adopted.
 * - A config exists: the role keeps its password (`keep`). The derived password changes only when the provisioning
 *   credential's does, so on every ordinary deploy it is current, and the PUT carries the password the role already has.
 *   When it is not current (the provisioning credential was rotated), neither order is safe: setting the role's
 *   password first leaves the running config dead until the PUT lands, and a PUT first leaves it dead until the role
 *   is set (or fails outright, if Hyperdrive checks the origin). The deploy is refused instead, before it writes
 *   anything: `provisionApplicationDatabase` checks the runtime role's login (after the marker and the roles' use in
 *   another database) before any migration or password change, so the database, the role and the config stay as they
 *   were. Rotating the provisioning credential is not supported yet.
 */
export const provisionDatabase = async (input: ProvisionDatabaseInput): Promise<string | null> => {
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
		runtimePassword: existing === null ? 'reset' : 'keep',
	})
	if (!provisioned.runtimePasswordCurrent) {
		throw new Error(
			`provision-database: the runtime role no longer logs in with the password derived from the provisioning credential in \`${secret}\`: either that credential changed since the Hyperdrive config \`${name}\` was written, or the role's password was changed in the database (a role may always change its own); nothing was migrated or changed. If the credential changed, put the previous one back in \`${secret}\`. Otherwise, or to move to the new credential, delete the Hyperdrive config \`${name}\` and deploy again: the deploy provisions it as the first time and resets both roles' passwords (the application cannot reach the database in between); docs/reference/cloudflare-platform.md has both recoveries`,
		)
	}
	log(
		provisioned.applied.length === 0
			? `  the Postgres database ${provisioned.schema} is up to date`
			: `  applied to ${provisioned.schema}: ${provisioned.applied.join(', ')}`,
	)
	signal.throwIfAborted()
	const id = await writeHyperdriveConfig(input.api, { name, existing, origin: originOf(provisioned.runtime) }, signal)
	log(`  ${existing === null ? 'created' : 'updated'} the Hyperdrive config ${name} (${id}), caching disabled`)
	return id
}

const originOf = (runtime: ApplicationRuntimeCredential) => ({
	host: runtime.host,
	port: runtime.port,
	database: runtime.database,
	user: runtime.user,
	password: runtime.password,
})
