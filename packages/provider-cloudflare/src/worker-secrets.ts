// Managed credentials written to an application Worker without a deploy (`ControlProvider.managedCredentials`): the
// version the environment runs, with the named secrets replaced and every other binding inherited, as
// `wrangler secret bulk` writes them. Cloudflare deploys that version at once; the application's object takes it up when
// it restarts on it. The values and the account token are secrets: never log one, nor an error object that holds them.

import { isRefusalForGood, ProviderFilesRefusedError, type ProviderManagedCredentialsInput } from '@fabrika/provider-contract'
import { z } from 'zod'
import type { DataJurisdiction } from './data-jurisdiction'
import { remoteEnvironment } from './platform-names'
import { isWorkerName } from './runner-protocol'

export const CF_API = 'https://api.cloudflare.com/client/v4'

/** The one request shape this module sends; the global `fetch` in production, a fake in tests. */
export type CloudflareApiFetch = (url: string, init: RequestInit) => Promise<Response>

export interface WorkerSecretsOptions {
	readonly accountId: string
	readonly apiToken: string
	readonly fetch: CloudflareApiFetch
	/** The installation's resource-name prefix (`NAME_PREFIX_ENV`): an environment's Workers are `<prefix><env>-<app>…`. */
	readonly namePrefix?: string
	/**
	 * A 4xx other than 408 and 429 throws `ProviderFilesRefusedError` with its status and no code, so Control does not retry
	 * it (the files relocation's requests, ADR-0070 §12); otherwise every failure is a plain error.
	 */
	readonly refusesForGood?: true
	/**
	 * The jurisdictions the installation's buckets may lie in beside none (ADR-0113). R2 shows only those of the one it is
	 * asked for, so a caller that finds a bucket by name asks each. Absent on an installation that never stated one.
	 */
	readonly bucketJurisdictions?: readonly DataJurisdiction[]
	/** The jurisdiction the caller already knows its bucket lies in, `null` for outside every one: nothing is looked up. */
	readonly bucketJurisdiction?: DataJurisdiction | null
}

/** The binding the platform's proxy Worker reaches its application Worker through (`createCloudflareProxyWorker`). */
const APPLICATION_BINDING = 'APP'

const envelopeSchema = z.object({
	success: z.boolean(),
	result: z.unknown(),
	// Some Cloudflare endpoints answer a success with `"errors": null` (the Workers Custom Domains list does).
	errors: z.array(z.object({ code: z.number().optional(), message: z.string() }).passthrough()).nullish(),
	result_info: z.unknown(),
})
const resultInfoSchema = z.object({
	page: z.number().int().min(1),
	per_page: z.number().int().min(1),
	total_count: z.number().int().min(0),
	total_pages: z.number().int().min(0).optional(),
})
	.passthrough()

/** The page size a paged list is asked for; the answer's own `result_info.per_page` decides where its pages end. */
const LIST_PAGE_SIZE = 100
const bindingSchema = z.object({ type: z.string(), name: z.string() }).passthrough()
const settingsSchema = z.object({ bindings: z.array(bindingSchema) }).passthrough()
type WorkerSettings = z.infer<typeof settingsSchema>
const serviceBindingSchema = z.object({ type: z.literal('service'), name: z.string(), service: z.string() }).passthrough()

/** The remote name of the platform's proxy Worker of an application environment, in the env oblaka provisions it into. */
export const proxyScriptName = (appId: string, remoteEnv: string): string => `${remoteEnv}-${appId}-proxy`

/**
 * Write `values` as secrets of the environment's application Worker, in one new version. The Worker is the one its
 * platform proxy binds as `APP`, and only a name of the environment's own (`<env>-<app>` or below it) is written to.
 */
export async function writeApplicationSecrets(options: WorkerSecretsOptions, input: ProviderManagedCredentialsInput): Promise<void> {
	const { environment, values, signal } = input
	if (environment.kind === 'dev') throw new Error('Cloudflare runs no dev environment (ADR-0049)')
	const names = Object.keys(values)
	if (names.length === 0) return
	const script = await applicationScript(options, environment, signal)
	const current = await readSettings(options, script, signal)
	// Every binding but the secrets written here is inherited from the version that runs, by its type and name.
	const inherited = current.bindings
		.filter((binding) => !(binding.type === 'secret_text' && Object.hasOwn(values, binding.name)))
		.map((binding) => ({ type: binding.type, name: binding.name }))
	const written = Object.entries(values).map(([name, text]) => ({ type: 'secret_text', name, text }))
	const body = new FormData()
	body.set('settings', JSON.stringify({ bindings: [...inherited, ...written] }))
	await cloudflareResult(options, `writing the secrets ${names.join(', ')} of ${script}`, settingsUrl(options, script), {
		method: 'PATCH',
		body,
		signal,
	})
}

/**
 * The remote name of the environment's application Worker: the one its platform proxy binds as `APP`, and only a name of
 * the environment's own (`<env>-<app>` or below it).
 */
export async function applicationScript(
	options: WorkerSecretsOptions,
	environment: { readonly appId: string; readonly env: string },
	signal: AbortSignal,
): Promise<string> {
	const names = environmentScripts(options, environment)
	return applicationBoundBy(await readSettings(options, names.proxy, signal), names)
}

/** `applicationScript`, or null when the account holds no proxy Worker of the environment: nothing of it is deployed. */
export async function findApplicationScript(
	options: WorkerSecretsOptions,
	environment: { readonly appId: string; readonly env: string },
	signal: AbortSignal,
): Promise<string | null> {
	const names = environmentScripts(options, environment)
	const settings = await findSettings(options, names.proxy, signal)
	return settings === null ? null : applicationBoundBy(settings, names)
}

/**
 * The Worker the environment's proxy binds as `APP`, whatever its config named it, or null when the account holds no
 * proxy. For reading only: a write goes to `applicationScript`, whose name is the environment's own.
 */
export async function findBoundApplication(
	options: WorkerSecretsOptions,
	environment: { readonly appId: string; readonly env: string },
	signal: AbortSignal,
): Promise<string | null> {
	const { proxy } = environmentScripts(options, environment)
	const settings = await findSettings(options, proxy, signal)
	return settings === null ? null : boundApplication(settings, proxy)
}

interface EnvironmentScripts {
	/** The name every Worker of the environment is, or starts with. */
	readonly own: string
	readonly proxy: string
}

const environmentScripts = (options: WorkerSecretsOptions, environment: { readonly appId: string; readonly env: string }): EnvironmentScripts => {
	const env = remoteEnvironment(options.namePrefix ?? '', environment.env)
	return { own: `${env}-${environment.appId}`, proxy: proxyScriptName(environment.appId, env) }
}

/** The Workers a proxy Worker with `bindings` fronts, by remote name: one, unless something else wrote its bindings. */
export const boundApplications = (bindings: Readonly<WorkerSettings['bindings']>): string[] =>
	bindings
		.map((binding) => serviceBindingSchema.safeParse(binding))
		.flatMap((parsed) => parsed.success && parsed.data.name === APPLICATION_BINDING ? [parsed.data.service] : [])

function boundApplication(proxySettings: WorkerSettings, proxy: string): string {
	const application = boundApplications(proxySettings.bindings)
	const script = application[0]
	if (application.length !== 1 || script === undefined) {
		throw new Error(`cloudflare: the proxy Worker ${proxy} binds no single application Worker as ${APPLICATION_BINDING}; deploy the environment`)
	}
	return script
}

function applicationBoundBy(proxySettings: WorkerSettings, { own, proxy }: EnvironmentScripts): string {
	const script = boundApplication(proxySettings, proxy)
	if (!isWorkerName(script) || script === proxy || (script !== own && !script.startsWith(`${own}-`))) {
		throw new Error(`cloudflare: the proxy Worker ${proxy} binds ${APPLICATION_BINDING} to a Worker outside ${own}; deploy the environment`)
	}
	return script
}

export const scriptUrl = (options: WorkerSecretsOptions, script: string): string =>
	`${CF_API}/accounts/${encodeURIComponent(options.accountId)}/workers/scripts/${encodeURIComponent(script)}`

export const settingsUrl = (options: WorkerSecretsOptions, script: string): string => `${scriptUrl(options, script)}/settings`

/** The bindings of the version `script` runs, each by its type and name, its other fields as Cloudflare answers them. */
export async function readSettings(options: WorkerSecretsOptions, script: string, signal: AbortSignal): Promise<WorkerSettings> {
	return parseSettings(
		script,
		await cloudflareResult(options, settingsRead(script), settingsUrl(options, script), { method: 'GET', codesOnly: true, signal }),
	)
}

/** `readSettings`, or null when the account holds no Worker `script`. */
export async function findSettings(options: WorkerSecretsOptions, script: string, signal: AbortSignal): Promise<WorkerSettings | null> {
	const result = await cloudflareResult(options, settingsRead(script), settingsUrl(options, script), {
		method: 'GET',
		nullOn: 404,
		codesOnly: true,
		signal,
	})
	return result === null ? null : parseSettings(script, result)
}

const settingsRead = (script: string): string => `reading the settings of ${script}`

function parseSettings(script: string, result: unknown): WorkerSettings {
	const settings = settingsSchema.safeParse(result)
	if (!settings.success) throw new Error(`cloudflare: ${settingsRead(script)}: unexpected response`)
	return settings.data
}

/**
 * One API call with the account token, no redirect followed; the envelope's `result`, or a refusal naming `what`. With
 * `nullOn`, an answer of that status is `null` instead of a refusal (a missing bucket, an existing one); with
 * `nullOnCode`, a refusal with that error code of Cloudflare's is. A success whose result is `null` is refused then.
 */
export async function cloudflareResult(
	options: WorkerSecretsOptions,
	what: string,
	url: string,
	init: {
		readonly method: string
		readonly body?: FormData
		readonly json?: unknown
		readonly nullOn?: number
		readonly nullOnCode?: number
		readonly codesOnly?: true
		readonly bucketJurisdiction?: string | null
		readonly signal: AbortSignal
	},
): Promise<unknown> {
	const envelope = await cloudflareEnvelope(options, what, url, init)
	if (envelope === null) return null
	if (init.nullOnCode !== undefined && (envelope.result === null || envelope.result === undefined)) {
		throw new Error(`cloudflare: ${what}: unexpected response (no result)`)
	}
	return envelope.result
}

/**
 * Every item of a paged list. With `result_info`, its pages are followed as it describes them, since the API may answer
 * fewer per page than asked. Without it, a page shorter than the size asked for is the last; a full one cannot tell
 * whether another follows, so it fails: a check that missed a later page would read its items as absent. `codesOnly` is
 * `cloudflareEnvelope`'s.
 */
export async function cloudflareList(
	options: WorkerSecretsOptions,
	what: string,
	url: string,
	signal: AbortSignal,
	refusal: { readonly codesOnly?: true } = {},
): Promise<unknown[]> {
	const items: unknown[] = []
	for (let page = 1;; page++) {
		const paged = new URL(url)
		paged.searchParams.set('page', String(page))
		paged.searchParams.set('per_page', String(LIST_PAGE_SIZE))
		const envelope = await cloudflareEnvelope(options, what, paged.toString(), { method: 'GET', ...refusal, signal })
		if (envelope === null || !Array.isArray(envelope.result)) throw new Error(`cloudflare: ${what}: unexpected response (page ${page} of the list)`)
		items.push(...envelope.result)
		if (envelope.result_info === undefined || envelope.result_info === null) {
			if (envelope.result.length < LIST_PAGE_SIZE) return items
			throw new Error(`cloudflare: ${what}: page ${page} of the list is full and does not say whether another page follows`)
		}
		const info = resultInfoSchema.safeParse(envelope.result_info)
		if (!info.success || info.data.page !== page) throw new Error(`cloudflare: ${what}: unexpected response (page ${page} of the list)`)
		if (info.data.page * info.data.per_page >= info.data.total_count) {
			if (info.data.total_pages !== undefined && info.data.total_pages > page) {
				throw new Error(`cloudflare: ${what}: the list counts ${info.data.total_pages} pages, but its items end on page ${page}`)
			}
			if (items.length < info.data.total_count) {
				throw new Error(`cloudflare: ${what}: the list counts ${info.data.total_count} items, its pages hold ${items.length}`)
			}
			return items
		}
		if (envelope.result.length === 0) throw new Error(`cloudflare: ${what}: page ${page} is empty, though the list counts more items`)
	}
}

/** `cloudflareResult` with the whole envelope, for a list whose `result_info` carries a cursor. */
export async function cloudflareEnvelope(
	options: WorkerSecretsOptions,
	what: string,
	url: string,
	init: {
		readonly method: string
		readonly body?: FormData
		readonly json?: unknown
		readonly nullOn?: number
		readonly nullOnCode?: number
		/**
		 * A refusal names the HTTP status and Cloudflare's error codes only, never a message: an answer to a request whose
		 * body carries a credential (a Hyperdrive origin's password) may echo it, and a refusal Control answers or logs (a
		 * suspension, an environment's removal) carries no text of the provider's.
		 */
		readonly codesOnly?: true
		/** R2 keeps the buckets of each jurisdiction apart: without it a request sees only those in none. */
		readonly bucketJurisdiction?: string | null
		readonly signal: AbortSignal
	},
): Promise<z.infer<typeof envelopeSchema> | null> {
	const response = await options.fetch(url, {
		method: init.method,
		headers: {
			authorization: `Bearer ${options.apiToken}`,
			...(init.json === undefined ? {} : { 'content-type': 'application/json' }),
			...(init.bucketJurisdiction === undefined || init.bucketJurisdiction === null ? {} : { 'cf-r2-jurisdiction': init.bucketJurisdiction }),
		},
		...(init.body === undefined ? {} : { body: init.body }),
		...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
		redirect: 'manual',
		signal: init.signal,
	})
	if (init.nullOn !== undefined && response.status === init.nullOn) {
		await response.body?.cancel()
		return null
	}
	if (options.refusesForGood === true && isRefusalForGood(response.status)) {
		await response.body?.cancel()
		throw new ProviderFilesRefusedError(`cloudflare: ${what} answered HTTP ${response.status}`, response.status, null)
	}
	const parsed = envelopeSchema.safeParse(await response.json().catch(() => null))
	if (!parsed.success) throw new Error(`cloudflare: ${what}: unexpected response (HTTP ${response.status})`)
	if (!response.ok || !parsed.data.success) {
		const first = parsed.data.errors?.[0]
		if (init.nullOnCode !== undefined && first?.code === init.nullOnCode) return null
		if (init.codesOnly === true) {
			const codes = (parsed.data.errors ?? []).flatMap((error) => error.code === undefined ? [] : [error.code])
			throw new Error(`cloudflare: ${what} failed (HTTP ${response.status}${codes.length === 0 ? '' : `, Cloudflare error ${codes.join(', ')}`})`)
		}
		const reason = first === undefined ? `HTTP ${response.status}` : `${first.code === undefined ? '' : `${first.code} `}${first.message}`
		throw new Error(`cloudflare: ${what} failed: ${reason}`)
	}
	return parsed.data
}
