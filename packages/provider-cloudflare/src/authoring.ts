import { GENERATED_ENTRY_FILE } from '@fabrika/app/build'
import { isFrameworkVariableName } from '@fabrika/auth-core'
import { APP_PROVIDER, type AppConfigBase, type AppPipeline, isProviderAuthoredApp, type ProviderAuthoredApp } from '@fabrika/provider-contract'
import { Worker } from 'oblaka-iac'
import { iamServiceReference } from './proxy'

/** Inputs used to materialize one environment's Cloudflare resource graph. */
export interface ResourceContext {
	readonly env: string
	readonly domain?: string
}

/** What an author may set on the application Worker `defineApp` builds; everything else is fixed by the platform. */
export interface ApplicationWorkerOptions {
	/** The application's own bindings, beside `IAM`, which is always the platform's. */
	readonly bindings?: Worker['options']['bindings']
	readonly compatibility_date?: string
	readonly compatibility_flags?: Worker['options']['compatibility_flags']
}

/**
 * Postgres through Cloudflare Hyperdrive instead of the Durable Object's SQLite (ADR-0065). `fabrika.config.ts` states it
 * in the `defineApp` argument with string literals: Control reads it statically, never by running the config.
 */
export interface CloudflarePostgresDatabase {
	readonly kind: 'postgres'
	/**
	 * The application secret, set in Control per environment, that holds the provisioning URL: a direct connection of a
	 * role that may create roles. The deploy reads it; the application never does, so it is in neither `pipeline.secrets`
	 * nor `pipeline.vars`. An upper-case name, not a platform one.
	 */
	readonly provisioningSecret: string
}

/** The upper-case name of an application secret, as Control's vault names one. */
const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/

const DATABASE_SHAPE = "`{ kind: 'postgres', provisioningSecret: '<SECRET>' }`"

/**
 * The application's database as its config states it, validated: a loaded config is checkout code, so its shape is not
 * trusted. Null for the Durable Object's SQLite (no `database`). The deploy reads the provisioning secret's name from
 * here, and compares it with the one Control read statically.
 */
export const configDatabase = (value: unknown, pipeline?: AppPipeline): CloudflarePostgresDatabase | null => {
	if (value === undefined) return null
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`cloudflare: \`database\` is not ${DATABASE_SHAPE}`)
	const keys = Object.keys(value).sort().join(',')
	const kind: unknown = Reflect.get(value, 'kind')
	const provisioningSecret: unknown = Reflect.get(value, 'provisioningSecret')
	if (keys !== 'kind,provisioningSecret' || kind !== 'postgres' || typeof provisioningSecret !== 'string') {
		throw new Error(`cloudflare: \`database\` is not ${DATABASE_SHAPE}`)
	}
	if (!SECRET_NAME.test(provisioningSecret) || provisioningSecret.startsWith('FABRIKA_') || isFrameworkVariableName(provisioningSecret)) {
		throw new Error(
			`cloudflare: \`database.provisioningSecret\` \`${provisioningSecret}\` is not an application secret name (upper-case letters, digits and _, not FABRIKA_*)`,
		)
	}
	const declared = [...(pipeline?.secrets ?? []), ...(pipeline?.vars ?? [])]
	if (declared.includes(provisioningSecret)) {
		throw new Error(
			`cloudflare: \`database.provisioningSecret\` \`${provisioningSecret}\` is declared in pipeline.secrets or pipeline.vars, which the application Worker receives; the provisioning URL is the deploy's alone, so name it in \`database\` only`,
		)
	}
	return { kind: 'postgres', provisioningSecret }
}

/** A Cloudflare app config as `fabrika.config.ts` writes it. */
export type CloudflareAppConfigInput =
	& AppConfigBase
	& {
		/** The database the application runs on; absent, its Durable Object's SQLite (ADR-0065). */
		readonly database?: CloudflarePostgresDatabase
	}
	& (
		| {
			/**
			 * The application Worker, for a config that composes its own. The deployer builds the proxy Worker in front of it
			 * from the contract (ADR-0048); never return one.
			 */
			readonly resources: (ctx: ResourceContext) => Worker
			readonly worker?: never
		}
		| {
			readonly resources?: never
			/** Without `resources`, `defineApp` builds the application Worker from these and the platform's fixed values. */
			readonly worker?: ApplicationWorkerOptions
		}
	)

/** A Cloudflare app config loaded from `fabrika.config.ts` inside the runner checkout. */
export interface CloudflareAppConfig extends AppConfigBase, ProviderAuthoredApp<'cloudflare'> {
	/** The application Worker. The deployer builds the proxy Worker in front of it from the contract (ADR-0048). */
	readonly resources: (ctx: ResourceContext) => Worker
	/** The database the application runs on; absent, its Durable Object's SQLite (ADR-0065). */
	readonly database?: CloudflarePostgresDatabase
}

/**
 * The application Worker of a config without `resources`: the values the bounds require of every application Worker
 * (the generated entry, no route, no public URL, IAM at its application entrypoint) and the Worker name `<app>`, so its
 * remote name is the deployment's own `<env>-<app>`.
 */
const applicationWorker = (id: string, options: ApplicationWorkerOptions = {}): Worker =>
	new Worker({
		dir: '.',
		name: id,
		main: `./${GENERATED_ENTRY_FILE}`,
		compatibility_date: options.compatibility_date ?? '2025-10-01',
		compatibility_flags: [...(options.compatibility_flags ?? ['nodejs_compat_v2'])],
		observability: { enabled: true },
		workers_dev: false,
		preview_urls: false,
		routes: [],
		bindings: { ...options.bindings, IAM: iamServiceReference() },
	})

/**
 * Validate the app id and the database, and fill in the application Worker when the config composes none. The result
 * always carries `resources`, because a runner narrows a loaded config with `isCloudflareAppConfig`, which requires it.
 */
export function defineApp(config: CloudflareAppConfigInput): CloudflareAppConfig {
	if (typeof config.id !== 'string' || config.id.trim() === '') {
		throw new Error('defineApp: `id` is required and must be a non-empty string')
	}
	const { resources, worker, database, ...rest } = config
	const postgres = configDatabase(database, config.pipeline)
	return {
		...rest,
		...(postgres === null ? {} : { database: postgres }),
		resources: resources ?? (() => applicationWorker(config.id, worker)),
		[APP_PROVIDER]: 'cloudflare',
	}
}

/** Narrow an imported module default without trusting code from the checkout. */
export const isCloudflareAppConfig = (value: unknown): value is CloudflareAppConfig =>
	isProviderAuthoredApp(value, 'cloudflare')
	&& typeof value === 'object'
	&& value !== null
	&& 'id' in value
	&& typeof value.id === 'string'
	&& value.id.trim() !== ''
	&& 'resources' in value
	&& typeof value.resources === 'function'
