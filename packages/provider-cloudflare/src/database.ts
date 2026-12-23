// An application on Postgres through Cloudflare Hyperdrive (ADR-0065 §10): the config field that chooses it, the
// environment's Hyperdrive config over Cloudflare's REST API, and the refusals that keep the provisioning credential in
// the runner. The provisioning URL and the runtime role's password are credentials: neither reaches a log line, an
// error, a generated config or the Worker. Oblaka-free and free of `@fabrika/platform-node`, because
// `environment-remains.ts` (the `./runner` entry, which Control's Worker bundles) lists the configs through it.

import { z } from 'zod'
import { applicationPrefix } from './platform-names'
import { CF_API, cloudflareList, cloudflareResult, type WorkerSecretsOptions } from './worker-secrets'

/** The binding the platform gives the application Worker of a Postgres environment: its Hyperdrive config. */
export const CLOUDFLARE_DATABASE_BINDING = 'FABRIKA_DATABASE'

/** The placement the platform gives that Worker: Smart Placement runs it near the database it reaches on every request. */
export const SMART_PLACEMENT: { readonly mode: 'smart' } = Object.freeze({ mode: 'smart' })

/** A Hyperdrive config's id, as Cloudflare hands it out and a Worker's binding names it. */
export const HYPERDRIVE_ID = /^[0-9a-f]{32}$/

/**
 * The id a generated config carries before `provision-database` wrote the environment's Hyperdrive config: in the
 * generation checked before the run, in the configs `provision-resources` writes, and through a whole dry run. The step
 * writes the real id into the application Worker's generated config, and `deploy-worker` refuses a config still carrying
 * this one.
 */
export const PENDING_HYPERDRIVE_ID = '0'.repeat(32)

/** What `defineApp({ database })` declares: the environment's data lives in Postgres, reached through Hyperdrive. */
export interface PostgresDatabaseConfig {
	readonly kind: 'postgres'
	/**
	 * The application secret (in Control's vault, never in `pipeline.secrets`) holding the provisioning URL: a superuser's
	 * or a CREATEROLE role's connection URL, which only the runner's own code connects with.
	 */
	readonly provisioningSecret: string
}

/** A secret's name as Control stores one and a Worker reads one. */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

const databaseSchema = z.object({ kind: z.literal('postgres'), provisioningSecret: z.string().regex(SECRET_NAME) }).strict()

/**
 * The database a loaded config declares, or null for the object's SQLite. A config is checkout code, so the field is read
 * without trusting its type: anything but exactly `{ kind: 'postgres', provisioningSecret }` is refused.
 */
export const configDatabase = (config: unknown): PostgresDatabaseConfig | null => {
	const declared: unknown = typeof config === 'object' && config !== null ? Reflect.get(config, 'database') : undefined
	if (declared === undefined) return null
	const parsed = databaseSchema.safeParse(declared)
	if (!parsed.success) {
		throw new Error(
			"cloudflare: the config's `database` is not `{ kind: 'postgres', provisioningSecret: '<SECRET_NAME>' }`; an application on SQLite declares none",
		)
	}
	return parsed.data
}

/** The environment's Hyperdrive config: `<prefix><env>-<app>-database`, a name of its own, as its other resources have. */
export const hyperdriveConfigName = (namePrefix: string, environment: { readonly app: string; readonly env: string }): string =>
	`${applicationPrefix(namePrefix, environment)}-database`

/** The origin a Hyperdrive config connects to: the application's runtime role. A credential: never log it. */
export interface HyperdriveOrigin {
	readonly host: string
	readonly port: number
	readonly database: string
	readonly user: string
	readonly password: string
}

const configsUrl = (options: WorkerSecretsOptions): string => `${CF_API}/accounts/${encodeURIComponent(options.accountId)}/hyperdrive/configs`

const listedSchema = z.array(z.object({ id: z.string(), name: z.string() }).passthrough())
const writtenSchema = z.object({
	id: z.string().regex(HYPERDRIVE_ID),
	name: z.string(),
	caching: z.object({ disabled: z.boolean().optional() }).passthrough().optional(),
}).passthrough()

/** The account's Hyperdrive configs, by id and name. A list answer carries no origin password. */
export async function hyperdriveConfigs(
	options: WorkerSecretsOptions,
	signal: AbortSignal,
): Promise<ReadonlyArray<{ readonly id: string; readonly name: string }>> {
	const what = 'listing the Hyperdrive configs'
	const listed = listedSchema.safeParse(await cloudflareList(options, what, configsUrl(options), signal))
	if (!listed.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return listed.data.map(({ id, name }) => ({ id, name }))
}

/** The id of the account's Hyperdrive config named `name`, or null; two of that name are refused, not guessed between. */
export async function findHyperdriveConfig(options: WorkerSecretsOptions, name: string, signal: AbortSignal): Promise<string | null> {
	const found = (await hyperdriveConfigs(options, signal)).filter((config) => config.name === name)
	if (found.length > 1) throw new Error(`cloudflare: the account holds ${found.length} Hyperdrive configs named \`${name}\`; delete all but one`)
	const [config] = found
	if (config === undefined) return null
	if (!HYPERDRIVE_ID.test(config.id)) throw new Error(`cloudflare: the Hyperdrive config \`${name}\` has an unreadable id`)
	return config.id
}

/**
 * Create (POST) or replace (PUT) the Hyperdrive config `name` over `origin`, with caching disabled, then read it back.
 * Every call refuses with the HTTP status and Cloudflare's error codes only: the body carries the origin's password, and
 * an error answer may echo it. A cached read would serve one request another's rows after a write, so a config that does
 * not read back with caching disabled fails the deploy before any Worker binds it.
 */
export async function writeHyperdriveConfig(
	options: WorkerSecretsOptions,
	input: { readonly name: string; readonly existing: string | null; readonly origin: HyperdriveOrigin },
	signal: AbortSignal,
): Promise<string> {
	const { name, existing, origin } = input
	const body = {
		name,
		origin: { scheme: 'postgres', host: origin.host, port: origin.port, database: origin.database, user: origin.user, password: origin.password },
		// Sent on every write: a PUT without `caching` resets it to Cloudflare's default, which caches reads.
		caching: { disabled: true },
	}
	const what = existing === null ? `creating the Hyperdrive config \`${name}\`` : `updating the Hyperdrive config \`${name}\``
	const result = await cloudflareResult(options, what, existing === null ? configsUrl(options) : `${configsUrl(options)}/${existing}`, {
		method: existing === null ? 'POST' : 'PUT',
		json: body,
		codesOnly: true,
		signal,
	})
	const written = writtenSchema.safeParse(result)
	if (!written.success || written.data.name !== name || (existing !== null && written.data.id !== existing)) {
		throw new Error(`cloudflare: ${what}: unexpected response`)
	}
	const id = written.data.id
	const readWhat = `reading back the Hyperdrive config \`${name}\``
	const read = writtenSchema.safeParse(
		await cloudflareResult(options, readWhat, `${configsUrl(options)}/${id}`, { method: 'GET', codesOnly: true, signal }),
	)
	if (!read.success || read.data.id !== id || read.data.name !== name) throw new Error(`cloudflare: ${readWhat}: unexpected response`)
	if (read.data.caching?.disabled !== true) {
		throw new Error(`cloudflare: the Hyperdrive config \`${name}\` does not read back with caching disabled`)
	}
	return id
}

/** A password this long is a generated credential; a shorter one could appear by chance inside an ordinary value. */
const CREDENTIAL_SUBSTRING_LENGTH = 16

/** A URL's password as it is written in the URL and percent-decoded; none when the URL does not parse. */
export const passwordForms = (url: string): readonly string[] => {
	let raw = ''
	try {
		raw = new URL(url).password
	} catch {
		return []
	}
	if (raw === '') return []
	let decoded = raw
	try {
		decoded = decodeURIComponent(raw)
	} catch {
		decoded = raw
	}
	return [...new Set([raw, decoded])]
}

/** Whether `value` carries the provisioning URL, or its password raw or percent-decoded. */
export const holdsProvisioningCredential = (value: unknown, provisioningUrl: string): boolean => {
	let text = ''
	try {
		text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
	} catch {
		text = ''
	}
	if (text === '') return false
	if (text.includes(provisioningUrl)) return true
	return passwordForms(provisioningUrl).some((password) =>
		text === password || (password.length >= CREDENTIAL_SUBSTRING_LENGTH && text.includes(password))
	)
}

/** What the provisioning refusals read: the config's declared names, the run's values and the Worker's authored vars. */
export interface ProvisioningExposure {
	readonly secret: string
	readonly provisioningUrl: string | undefined
	readonly declaredSecrets: readonly string[]
	readonly declaredVars: readonly string[]
	readonly secrets: Readonly<Record<string, string>>
	readonly vars: Readonly<Record<string, string>>
	readonly workerVars: Readonly<Record<string, unknown>>
	readonly bindings: readonly string[]
}

/**
 * The provisioning URL stays in the runner. Its secret is never declared for the Worker (`pipeline.secrets` or
 * `pipeline.vars`), nor named by a Worker variable or binding; and its value, or its password raw or percent-decoded,
 * is under no other secret, variable or Worker variable. Every refusal names the variable, never a value.
 */
export const assertProvisioningCredentialKept = (exposure: ProvisioningExposure): void => {
	const { secret } = exposure
	const named = [...exposure.declaredSecrets, ...exposure.declaredVars, ...Object.keys(exposure.workerVars), ...exposure.bindings]
	if (named.includes(secret)) {
		throw new Error(
			`cloudflare: \`${secret}\` holds the database's provisioning URL (\`database.provisioningSecret\`), which never reaches the Worker; drop it from \`pipeline.secrets\`, \`pipeline.vars\` and the Worker's variables and bindings`,
		)
	}
	const url = exposure.provisioningUrl
	if (url === undefined || url === '') return
	const values: ReadonlyArray<readonly [string, unknown]> = [
		...Object.entries(exposure.secrets),
		...Object.entries(exposure.vars),
		...Object.entries(exposure.workerVars),
	]
	const copy = values.find(([name, value]) => name !== secret && holdsProvisioningCredential(value, url))
	if (copy !== undefined) {
		throw new Error(
			`cloudflare: \`${copy[0]}\` holds the database's provisioning URL or its password (\`${secret}\`), which never reaches the Worker; drop it`,
		)
	}
}

/** The account's own credential in the executor's environment, which a local deploy reads declared values from. */
export const PLATFORM_ACCOUNT_TOKEN = 'CLOUDFLARE_API_TOKEN'

/**
 * No application declares the account's token as its own secret or variable: a local deploy reads declared values from
 * the process environment, where that name finds the operator's token, and would upload it into the Worker.
 */
export const assertNoAccountToken = (declared: { readonly secrets: readonly string[]; readonly vars: readonly string[] }): void => {
	if (declared.secrets.includes(PLATFORM_ACCOUNT_TOKEN) || declared.vars.includes(PLATFORM_ACCOUNT_TOKEN)) {
		throw new Error(
			`cloudflare: \`${PLATFORM_ACCOUNT_TOKEN}\` is the name of the account token the platform deploys with; an application's secret or variable takes another name`,
		)
	}
}
