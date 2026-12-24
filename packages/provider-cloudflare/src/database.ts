// An application on Postgres through Cloudflare Hyperdrive (ADR-0065 §10): the environment's Hyperdrive config over
// Cloudflare's REST API, and the refusals that keep the provisioning credential in
// the runner. The provisioning URL and the runtime role's password are credentials: neither reaches a log line, an
// error, a generated config or the Worker. Oblaka-free and free of `@fabrika/platform-node`, because
// `environment-remains.ts` (the `./runner` entry, which Control's Worker bundles) lists the configs through it.

import { z } from 'zod'
import { applicationPrefix } from './platform-names'
import { CF_API, cloudflareEnvelope, cloudflareList, cloudflareResult, type WorkerSecretsOptions } from './worker-secrets'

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

/**
 * The environment's Hyperdrive config: `<prefix><env>-<app>-database`, a name of its own, as its other resources have.
 * Only the platform writes Hyperdrive configs (an authored one is refused), so a config of this exact name is this
 * environment's: an application `<app>-database` writes `…-database-database`, and a registered deployment that shares
 * the environment's prefix is refused with its Worker name before any step. Read it by the exact name, never by prefix.
 */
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

/** A read's origin: every part but the user is ignored, and a user Cloudflare does not answer is absent, not an error. */
const readSchema = writtenSchema.extend({ origin: z.object({ user: z.string().min(1) }).optional().catch(undefined) })

/** The account's Hyperdrive configs, by id and name. A list answer carries no origin password. */
export async function hyperdriveConfigs(
	options: WorkerSecretsOptions,
	signal: AbortSignal,
): Promise<ReadonlyArray<{ readonly id: string; readonly name: string }>> {
	const what = 'listing the Hyperdrive configs'
	const listed = listedSchema.safeParse(await cloudflareList(options, what, configsUrl(options), signal, { codesOnly: true }))
	if (!listed.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return listed.data.map(({ id, name }) => ({ id, name }))
}

/** Cloudflare's answer to a token without the permission an endpoint needs. */
const NOT_PERMITTED = 403

/**
 * The account's Hyperdrive configs, or null when the token holds no Hyperdrive permission (403): a token that cannot
 * read Hyperdrive could not have written a config through a deploy either. Every other failure throws.
 */
export async function permittedHyperdriveConfigs(
	options: WorkerSecretsOptions,
	signal: AbortSignal,
): Promise<ReadonlyArray<{ readonly id: string; readonly name: string }> | null> {
	const permitted = await cloudflareEnvelope(options, 'reading the Hyperdrive configs', `${configsUrl(options)}?per_page=1`, {
		method: 'GET',
		nullOn: NOT_PERMITTED,
		codesOnly: true,
		signal,
	})
	return permitted === null ? null : await hyperdriveConfigs(options, signal)
}

/** The id of the config named `name` among `configs`, or null; two of that name are refused, not guessed between. */
export function configNamed(configs: ReadonlyArray<{ readonly id: string; readonly name: string }>, name: string): string | null {
	const found = configs.filter((config) => config.name === name)
	if (found.length > 1) throw new Error(`cloudflare: the account holds ${found.length} Hyperdrive configs named \`${name}\`; delete all but one`)
	const [config] = found
	if (config === undefined) return null
	if (!HYPERDRIVE_ID.test(config.id)) throw new Error(`cloudflare: the Hyperdrive config \`${name}\` has an unreadable id`)
	return config.id
}

/**
 * The id of the account's Hyperdrive config named `name`, or null; two of that name are refused, not guessed between. The
 * first call of a Postgres deploy, so it is where a token without the permission is told apart: Cloudflare's own answer
 * is a bare "Authentication error".
 */
export async function findHyperdriveConfig(options: WorkerSecretsOptions, name: string, signal: AbortSignal): Promise<string | null> {
	const configs = await permittedHyperdriveConfigs(options, signal)
	if (configs === null) {
		throw new Error(
			`cloudflare: the account token may not read Hyperdrive configs (HTTP ${NOT_PERMITTED}); an environment on Postgres needs the permission "Hyperdrive Edit" on it`,
		)
	}
	return configNamed(configs, name)
}

/**
 * What the Hyperdrive config `id` (named `name`) logs in to the database as: its origin's user, which is no credential.
 * Cloudflare answers it as it was written (verified 2026-12-24); null should an answer ever name none.
 */
export async function hyperdriveConfigUser(
	options: WorkerSecretsOptions,
	input: { readonly id: string; readonly name: string },
	signal: AbortSignal,
): Promise<string | null> {
	const what = `reading the Hyperdrive config \`${input.name}\``
	const read = readSchema.safeParse(
		await cloudflareResult(options, what, `${configsUrl(options)}/${input.id}`, { method: 'GET', codesOnly: true, signal }),
	)
	if (!read.success || read.data.id !== input.id || read.data.name !== input.name) throw new Error(`cloudflare: ${what}: unexpected response`)
	return read.data.origin?.user ?? null
}

/**
 * Delete the Hyperdrive config `id` (named `name`, for the messages): `deleted`, or `gone` when it no longer exists (404,
 * a removal that ran twice), or `forbidden` when the token holds no permission to (403). Every other answer throws with
 * the status and Cloudflare's error codes only, as every Hyperdrive call does; no redirect is followed.
 */
export async function deleteHyperdriveConfig(
	options: WorkerSecretsOptions,
	input: { readonly id: string; readonly name: string },
	signal: AbortSignal,
): Promise<'deleted' | 'gone' | 'forbidden'> {
	if (!HYPERDRIVE_ID.test(input.id)) throw new Error(`cloudflare: the Hyperdrive config \`${input.name}\` has an unreadable id`)
	const response = await options.fetch(`${configsUrl(options)}/${input.id}`, {
		method: 'DELETE',
		headers: { authorization: `Bearer ${options.apiToken}` },
		redirect: 'manual',
		signal,
	})
	if (response.status === NOT_PERMITTED || response.status === NOT_FOUND) {
		await response.body?.cancel()
		return response.status === NOT_FOUND ? 'gone' : 'forbidden'
	}
	const parsed = deleteAnswerSchema.safeParse(await response.json().catch(() => null))
	if (response.ok && parsed.success && parsed.data.success) return 'deleted'
	const codes = parsed.success ? (parsed.data.errors ?? []).flatMap((error) => error.code === undefined ? [] : [error.code]) : []
	throw new Error(
		`cloudflare: deleting the Hyperdrive config \`${input.name}\` failed (HTTP ${response.status}${
			codes.length === 0 ? '' : `, Cloudflare error ${codes.join(', ')}`
		})`,
	)
}

const NOT_FOUND = 404
const deleteAnswerSchema = z.object({ success: z.boolean(), errors: z.array(z.object({ code: z.number().optional() })).optional() })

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
const passwordForms = (url: string): readonly string[] => {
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

/** What the provisioning refusals read: the run's values and the Worker's composed vars and bindings. */
export interface ProvisioningExposure {
	readonly secret: string
	readonly provisioningUrl: string | undefined
	readonly secrets: Readonly<Record<string, string>>
	readonly vars: Readonly<Record<string, string>>
	readonly workerVars: Readonly<Record<string, unknown>>
	readonly bindings: readonly string[]
}

/**
 * The provisioning URL stays in the runner. Its secret is named by no Worker variable or binding (a name in
 * `pipeline.secrets` or `pipeline.vars` is refused with the config's `database`, `configDatabase`); and its value, or its
 * password raw or percent-decoded, is under no other secret, variable or Worker variable. Every refusal names the
 * variable, never a value.
 */
export const assertProvisioningCredentialKept = (exposure: ProvisioningExposure): void => {
	const { secret } = exposure
	const named = [...Object.keys(exposure.workerVars), ...exposure.bindings]
	if (named.includes(secret)) {
		throw new Error(
			`cloudflare: \`${secret}\` holds the database's provisioning URL (\`database.provisioningSecret\`), which never reaches the Worker; drop it from the Worker's variables and bindings`,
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
