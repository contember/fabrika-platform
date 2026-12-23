// The command-line client's OAuth half: `fabrika control auth device` asks IAM for an RFC 8628 device grant that a person
// approves in the browser, and every later Control call without FABRIKA_CONTROL_KEY refreshes an access token for the
// one console resource it calls (RFC 8707). `fabrika agent` runs the same grant at an application (`agent.ts`). The
// refresh token lives in the credential helper alone, never on stdout.
//
// IAM rotates the refresh token on every refresh and treats a second use of a spent one as a replay that revokes the
// grant. So a refresh runs under a file lock per stored grant (lock, `get`, refresh, `store`, unlock), and neither a device
// code nor a refresh token is sent again after an answer that did not arrive: IAM may have spent it.

import type { RpcFetch } from '@fabrika/app'
import { OAUTH_CLI_CLIENT_ID } from '@fabrika/auth-core'
import {
	CONTROL_CLI_PRESETS,
	CONTROL_OPERATIONS_RPC_PATH,
	CONTROL_RPC_PATH,
	type ControlCliPreset,
	controlCliPresetPaths,
} from '@fabrika/control-contract'
import { IAM_ADMIN_OAUTH_SCOPE, IAM_ADMIN_RPC_PATH, OAUTH_DEVICE_GRANT_LIFETIMES_SECONDS, type OAuthDeviceGrantLifetime } from '@fabrika/iam-contract'
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { credentialOriginOf } from './credential-origin.js'

export const CREDENTIAL_HELPER_VARIABLE = 'FABRIKA_CONTROL_CREDENTIAL_HELPER'

/** RFC 8628 §3.4. */
const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

/** One of IAM's built-in public clients, and the command that obtains a new grant for it, as its refusals name it. */
export interface GrantClient {
	readonly id: string
	readonly login: string
}

const CONSOLE_CLIENT: GrantClient = { id: OAUTH_CLI_CLIENT_ID, login: '`fabrika control auth device`' }

/** Where the refresh token lives between runs: a command with `get` and `store`, in the style of a git credential helper. */
export interface CredentialHelper {
	/** The refresh token stored under `origin`, a key the helper reads nothing into, or null when none is. */
	get(origin: string): Promise<string | null>
	store(origin: string, refreshToken: string): Promise<void>
}

/** Takes the one lock that serializes refresh-token rotation for `origin` on this machine; resolves to its release. */
export type CredentialLock = (origin: string) => Promise<() => Promise<void>>

export interface ControlOAuthDependencies {
	readonly fetch: RpcFetch
	readonly helper: CredentialHelper
	readonly lock: CredentialLock
	/** Milliseconds. */
	readonly now: () => number
	readonly sleep: (ms: number) => Promise<void>
	/** Guidance for the person running the command; it goes to stderr. */
	readonly note: (line: string) => void
}

const errorCode = (error: unknown): unknown => typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined

/**
 * `command` run by the shell with the action as its one argument, as git runs a credential helper. Its stdin carries
 * `origin=<origin>` and, for `store`, `refresh_token=<token>`; `get` prints `refresh_token=<token>`, or nothing.
 */
export function commandCredentialHelper(command: string): CredentialHelper {
	const run = async (action: 'get' | 'store', input: string): Promise<string> => {
		const child = Bun.spawn(['sh', '-c', `${command} "$@"`, CREDENTIAL_HELPER_VARIABLE, action], {
			stdin: new TextEncoder().encode(input),
			stdout: 'pipe',
			stderr: 'inherit',
		})
		const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
		// The output may hold the token, so a failure reports the exit code alone.
		if (code !== 0) throw new Error(`${CREDENTIAL_HELPER_VARIABLE} ${action} exited with ${code}`)
		return output
	}
	return {
		get: async (origin) => {
			for (const line of (await run('get', `origin=${origin}\n`)).split('\n')) {
				const matched = /^refresh_token=(\S+)$/.exec(line.trim())
				if (matched?.[1] !== undefined) return matched[1]
			}
			return null
		},
		store: async (origin, refreshToken) => {
			await run('store', `origin=${origin}\nrefresh_token=${refreshToken}\n`)
		},
	}
}

/** A lock file's text (its holder's pid and a nonce that tells this holding from a later one) and whether that pid lives. */
interface LockHolder {
	readonly text: string
	readonly stale: boolean
}

async function lockHolder(path: string): Promise<LockHolder | null> {
	const text = await readFile(path, 'utf8').catch(() => null)
	if (text === null) return null
	const pid = Number(text.split(' ')[0])
	if (!Number.isSafeInteger(pid) || pid <= 0) return { text, stale: false }
	try {
		process.kill(pid, 0)
		return { text, stale: false }
	} catch (error) {
		return { text, stale: errorCode(error) === 'ESRCH' }
	}
}

/** A takeover guard older than this was left by a process that died while it took a lock over, which takes milliseconds. */
const TAKEOVER_GUARD_MS = 10_000

/**
 * Removes a dead holder's lock file. Only the holder of the `.takeover` guard may, and only while the file still holds
 * the text it judged dead: that text names a dead process and a nonce, so no live holder's file matches it. Answers
 * whether this caller took the guard, so it retries at once instead of waiting.
 */
async function removeStale(path: string, judged: string): Promise<boolean> {
	const guard = `${path}.takeover`
	try {
		await (await open(guard, 'wx', 0o600)).close()
	} catch (error) {
		if (errorCode(error) !== 'EEXIST') throw error
		const since = await stat(guard).then((file) => Date.now() - file.mtimeMs, () => 0)
		if (since > TAKEOVER_GUARD_MS) await unlink(guard).catch(() => undefined)
		return false
	}
	try {
		if ((await readFile(path, 'utf8').catch(() => null)) === judged) await unlink(path).catch(() => undefined)
	} finally {
		await unlink(guard).catch(() => undefined)
	}
	return true
}

/**
 * An exclusive lock file per origin under `directory`, created whole by `link` so it never exists empty, and naming its
 * holder. A dead holder's file is taken over; release removes only this holding's own file.
 */
export function fileCredentialLock(directory: string, waitMs = 30_000): CredentialLock {
	return async (origin) => {
		await mkdir(directory, { recursive: true, mode: 0o700 })
		const path = join(directory, `${createHash('sha256').update(origin).digest('hex').slice(0, 32)}.lock`)
		const mine = `${process.pid} ${randomUUID()}\n`
		const prepared = `${path}.${randomUUID()}.new`
		await writeFile(prepared, mine, { mode: 0o600 })
		const deadline = Date.now() + waitMs
		try {
			for (;;) {
				try {
					await link(prepared, path)
					return async () => {
						if ((await readFile(path, 'utf8').catch(() => null)) === mine) await unlink(path).catch(() => undefined)
					}
				} catch (error) {
					if (errorCode(error) !== 'EEXIST') throw error
				}
				const holder = await lockHolder(path)
				if (holder === null) continue
				if (holder.stale) {
					if (await removeStale(path, holder.text)) continue
				} else if (Date.now() >= deadline) {
					throw new Error(
						`Another fabrika process holds ${path}; its refresh may be waiting on IAM. Remove the file only when no fabrika process runs`,
					)
				}
				await Bun.sleep(50)
			}
		} finally {
			await unlink(prepared).catch(() => undefined)
		}
	}
}

/** The helper `command` names, the lock under the user's cache directory, and the real clock. */
export function defaultControlOAuthDependencies(
	command: string,
	env: Readonly<Record<string, string | undefined>>,
	send: RpcFetch,
): ControlOAuthDependencies {
	const xdg = env['XDG_CACHE_HOME']?.trim()
	const cache = xdg !== undefined && isAbsolute(xdg) ? xdg : join(homedir(), '.cache')
	return {
		fetch: send,
		helper: commandCredentialHelper(command),
		lock: fileCredentialLock(join(cache, 'fabrika', 'control-credentials')),
		now: Date.now,
		sleep: (ms) => Bun.sleep(ms),
		note: (line) => console.warn(line),
	}
}

export interface AuthorizationServer {
	readonly issuer: string
	readonly tokenEndpoint: string
	readonly deviceEndpoint: string
	/** It cuts an agent's grant to named actions; an IAM from before that refuses such a request. */
	readonly agentActions: boolean
}

const protectedResourceSchema = z.object({ resource: z.string(), authorization_servers: z.array(z.string()).min(1) })
const serverMetadataSchema = z.object({
	issuer: z.string(),
	token_endpoint: z.string(),
	device_authorization_endpoint: z.string(),
	agent_action_scopes_supported: z.boolean().optional(),
})
const deviceStartSchema = z.object({
	device_code: z.string().min(1).max(256),
	user_code: z.string().regex(/^[A-Z0-9-]{4,16}$/),
	verification_uri: z.string(),
	verification_uri_complete: z.string().optional(),
	expires_in: z.number().int().positive().max(3600),
	interval: z.number().int().positive().max(60).optional(),
})
const tokensSchema = z.object({
	access_token: z.string().min(1),
	token_type: z.string().regex(/^bearer$/i),
	expires_in: z.number().int().nonnegative(),
	refresh_token: z.string().min(1).optional(),
	/** What the person approved, which may be less than the request. */
	scope: z.string().optional(),
})
/** What is left to keep of a 200 answer the CLI cannot otherwise read: IAM may have rotated the refresh token in it. */
const rotatedSchema = z.object({ refresh_token: z.string().min(1) })
type Tokens = z.infer<typeof tokensSchema>
/** Only an error code is ever repeated from IAM's answer. */
const errorSchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/) })

const sameOrigin = (raw: string, origin: string): boolean => {
	try {
		return new URL(raw).origin === origin
	} catch {
		return false
	}
}

/** A metadata document, or null for anything but a 200 JSON answer; a redirect is not followed. */
async function getJson(url: string, deps: ControlOAuthDependencies): Promise<unknown> {
	let response: Response
	try {
		response = await deps.fetch(url, { headers: { accept: 'application/json' }, redirect: 'manual' })
	} catch {
		throw new Error(`${new URL(url).origin} could not be reached`)
	}
	if (response.status !== 200) {
		await response.body?.cancel().catch(() => undefined)
		return null
	}
	return await response.json().catch(() => null)
}

/**
 * IAM's endpoints, found from Control's origin alone: the console's RPC resource names its authorization server
 * (RFC 9728), whose metadata names the endpoints (RFC 8414). Both answers decide where a credential goes, so both are
 * read without following a redirect, and every endpoint must be on the issuer's own origin.
 */
async function discover(origin: string, deps: ControlOAuthDependencies): Promise<AuthorizationServer> {
	return resourceServer(
		`${origin}${CONTROL_RPC_PATH}`,
		`${origin} publishes no OAuth resource for its RPC: this installation does not serve the command-line client's OAuth`,
		deps,
	)
}

/** The authorization server that `resource`'s RFC 9728 metadata names; `absent` is the whole message when it publishes none. */
export async function resourceServer(resource: string, absent: string, deps: ControlOAuthDependencies): Promise<AuthorizationServer> {
	const { origin, pathname } = new URL(resource)
	const metadata = `${origin}/.well-known/oauth-protected-resource${pathname === '/' ? '' : pathname}`
	const published = protectedResourceSchema.safeParse(await getJson(metadata, deps))
	if (!published.success || published.data.resource !== resource) throw new Error(absent)
	const issuer = published.data.authorization_servers[0]
	if (issuer === undefined || credentialOriginOf(issuer) !== issuer) {
		throw new Error(`${origin} names an authorization server that is not an https origin`)
	}
	return authorizationServer(issuer, deps)
}

/** The endpoints `issuer`'s RFC 8414 metadata names, each on the issuer's own origin; read without following a redirect. */
async function authorizationServer(issuer: string, deps: ControlOAuthDependencies): Promise<AuthorizationServer> {
	const server = serverMetadataSchema.safeParse(await getJson(`${issuer}/.well-known/oauth-authorization-server`, deps))
	if (
		!server.success || server.data.issuer !== issuer || !sameOrigin(server.data.token_endpoint, issuer)
		|| !sameOrigin(server.data.device_authorization_endpoint, issuer)
	) {
		throw new Error(`${issuer} publishes no OAuth metadata this CLI can use`)
	}
	return {
		issuer,
		tokenEndpoint: server.data.token_endpoint,
		deviceEndpoint: server.data.device_authorization_endpoint,
		agentActions: server.data.agent_action_scopes_supported === true,
	}
}

/** One form POST, never redirected and never retried; `lost` is the whole message when no answer arrives. */
async function postForm(url: string, form: URLSearchParams, deps: ControlOAuthDependencies, lost: string): Promise<Response> {
	try {
		return await deps.fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
			body: form.toString(),
			redirect: 'manual',
		})
	} catch {
		throw new Error(lost)
	}
}

type TokenAnswer =
	| { readonly kind: 'tokens'; readonly tokens: Tokens }
	| { readonly kind: 'error'; readonly error: string }
	| { readonly kind: 'unreadable'; readonly refreshToken?: string }

/** The token endpoint's answer: tokens, an OAuth error this CLI can read, or neither (with a rotated token it held). */
async function tokenAnswer(response: Response): Promise<TokenAnswer> {
	const body: unknown = await response.json().catch(() => null)
	if (response.status === 200) {
		const tokens = tokensSchema.safeParse(body)
		if (tokens.success) return { kind: 'tokens', tokens: tokens.data }
		const rotated = rotatedSchema.safeParse(body)
		return rotated.success ? { kind: 'unreadable', refreshToken: rotated.data.refresh_token } : { kind: 'unreadable' }
	}
	if (response.status === 400 || response.status === 401) {
		const error = errorSchema.safeParse(body)
		if (error.success) return { kind: 'error', error: error.data.error }
	}
	return { kind: 'unreadable' }
}

export interface DeviceGrantRequest {
	/** Control's origin, already checked. */
	readonly origin: string
	readonly preset: ControlCliPreset
	/** The application every preset but `create` holds its actions at. */
	readonly app?: string
	/** The lifetime asked for; the person may approve a shorter one. Absent, they pick from every lifetime. */
	readonly lifetime?: OAuthDeviceGrantLifetime
}

/** The preset `raw` names, or null. */
export const parseControlCliPreset = (raw: string): ControlCliPreset | null => CONTROL_CLI_PRESETS.find((preset) => preset === raw) ?? null

const lifetimeFlag = (seconds: number): string => seconds < 2 * 86_400 ? `${seconds / 3600}h` : `${seconds / 86_400}d`

/**
 * `--lifetime`: hours (`24h`) or days (`7d`) naming a lifetime IAM offers, `longest` seconds at most. IAM caps a longer
 * request itself; refusing it here says so before the person is asked.
 */
export function parseDeviceLifetime(raw: string, longest: number): OAuthDeviceGrantLifetime {
	const offered = OAUTH_DEVICE_GRANT_LIFETIMES_SECONDS.filter((seconds) => seconds <= longest)
	const match = /^([1-9][0-9]{0,3})([hd])$/.exec(raw)
	const seconds = match === null ? null : Number(match[1]) * (match[2] === 'd' ? 86_400 : 3600)
	const lifetime = offered.find((entry) => entry === seconds)
	if (lifetime === undefined) throw new Error(`--lifetime must be one of ${offered.map(lifetimeFlag).join(', ')}`)
	return lifetime
}

/** What the person running the command reads about the grant's lifetime. */
export function lifetimeNote(lifetime: OAuthDeviceGrantLifetime | undefined, fallback: string): string {
	if (lifetime === undefined) return fallback
	const shorter = OAUTH_DEVICE_GRANT_LIFETIMES_SECONDS.some((seconds) => seconds < lifetime)
	return shorter ? `It asks for ${lifetimeFlag(lifetime)}; the person who approves may pick a shorter time.` : `It asks for ${lifetimeFlag(lifetime)}.`
}

/**
 * The device grant: start it for the preset's resources, tell the person where to approve it, poll until they do, and
 * store the refresh token through the helper. The access token of the first resource is dropped; a call refreshes its own.
 */
export async function authorizeDevice(request: DeviceGrantRequest, deps: ControlOAuthDependencies): Promise<void> {
	const server = await discover(request.origin, deps)
	const resources = controlCliPresetPaths(request.preset).map((path) => `${request.origin}${path}`)
	const scope = request.app === undefined ? request.preset : `${request.preset}:${request.app}`
	await runDeviceGrant(
		CONSOLE_CLIENT,
		server,
		{ scope, resources, lifetime: request.lifetime },
		request.origin,
		lifetimeNote(request.lifetime, 'The person who approves picks how long the grant lasts.'),
		deps,
	)
	deps.note(`Approved. The refresh token is stored through ${CREDENTIAL_HELPER_VARIABLE}; Control calls without FABRIKA_CONTROL_KEY use it.`)
}

/**
 * The `admin` device grant (ADR-0049 rule 2): IAM's administration API as the approving person, `iam.admin` alone, for
 * one hour at most. IAM is found from Control's origin; the refresh token is stored under IAM's origin, so it sits beside
 * a console grant instead of replacing it.
 */
export async function authorizeAdminDevice(origin: string, deps: ControlOAuthDependencies, lifetime?: OAuthDeviceGrantLifetime): Promise<void> {
	const server = await discover(origin, deps)
	await runDeviceGrant(
		CONSOLE_CLIENT,
		server,
		{ scope: IAM_ADMIN_OAUTH_SCOPE, resources: [`${server.issuer}${IAM_ADMIN_RPC_PATH}`], lifetime },
		server.issuer,
		lifetimeNote(lifetime, 'The grant lasts one hour at most.'),
		deps,
	)
	deps.note(
		`Approved for one hour at most. The refresh token is stored through ${CREDENTIAL_HELPER_VARIABLE} under ${server.issuer}; `
			+ '`control external-apps` uses it without FABRIKA_IAM_PROVISIONING_KEY.',
	)
}

/** What a device start asks for. */
export interface DeviceGrantAsk {
	readonly scope: string
	readonly resources: readonly string[]
	readonly lifetime: OAuthDeviceGrantLifetime | undefined
	/** The name the person and the application see for the agent. */
	readonly label?: string
}

/**
 * Start a device grant, tell the person where to approve it, poll until they do, and store its refresh token under
 * `storeKey`. Answers the scope they approved, when IAM names it.
 */
export async function runDeviceGrant(
	client: GrantClient,
	server: AuthorizationServer,
	asked: DeviceGrantAsk,
	storeKey: string,
	lifetimeNote: string,
	deps: ControlOAuthDependencies,
): Promise<string | undefined> {
	const [first] = asked.resources
	if (first === undefined) throw new Error('a device grant names at least one resource')
	const form = new URLSearchParams({ client_id: client.id, scope: asked.scope })
	for (const resource of asked.resources) form.append('resource', resource)
	// An IAM older than the parameter ignores it and offers every lifetime, as without it.
	if (asked.lifetime !== undefined) form.set('lifetime', String(asked.lifetime))
	if (asked.label !== undefined) form.set('agent_label', asked.label)
	const response = await postForm(server.deviceEndpoint, form, deps, `${server.issuer} could not be reached to start the device grant`)
	if (response.status === 429) {
		await response.body?.cancel().catch(() => undefined)
		throw new Error('IAM refuses new device grants for a minute (HTTP 429); try again later')
	}
	const body: unknown = await response.json().catch(() => null)
	if (response.status !== 200) {
		const error = errorSchema.safeParse(body)
		throw new Error(`IAM refused the device grant: ${error.success ? error.data.error : `HTTP ${response.status}`}`)
	}
	const started = deviceStartSchema.safeParse(body)
	if (!started.success || !sameOrigin(started.data.verification_uri, server.issuer)) {
		throw new Error('IAM answered the device grant with a body this CLI cannot read')
	}
	const page = started.data.verification_uri_complete !== undefined && sameOrigin(started.data.verification_uri_complete, server.issuer)
		? started.data.verification_uri_complete
		: started.data.verification_uri
	deps.note(`Open ${page} and confirm the code ${started.data.user_code}.`)
	deps.note(`${lifetimeNote} The code expires in ${Math.ceil(started.data.expires_in / 60)} minutes.`)
	const approved = await pollDevice(client, server, started.data, first, deps)
	const release = await deps.lock(storeKey)
	try {
		await deps.helper.store(storeKey, approved.refreshToken)
	} finally {
		await release()
	}
	return approved.scope
}

async function pollDevice(
	client: GrantClient,
	server: AuthorizationServer,
	started: z.infer<typeof deviceStartSchema>,
	resource: string,
	deps: ControlOAuthDependencies,
): Promise<{ readonly refreshToken: string; readonly scope?: string }> {
	const restart = `run ${client.login} again`
	const form = new URLSearchParams({ grant_type: DEVICE_CODE_GRANT_TYPE, client_id: client.id, device_code: started.device_code, resource })
	let interval = started.interval ?? 5
	const deadline = deps.now() + started.expires_in * 1000
	while (deps.now() < deadline) {
		await deps.sleep(interval * 1000)
		const response = await postForm(
			server.tokenEndpoint,
			form,
			deps,
			`${server.issuer} did not answer the device code. It is not sent again, because IAM may have redeemed it; ${restart}`,
		)
		const answer = await tokenAnswer(response)
		// An answer this CLI cannot read still keeps the grant when it carries the refresh token.
		if (answer.kind === 'unreadable' && answer.refreshToken !== undefined) return { refreshToken: answer.refreshToken }
		if (answer.kind === 'unreadable') throw new Error(`IAM answered the device code with HTTP ${response.status}. It is not sent again; ${restart}`)
		if (answer.kind === 'tokens') {
			if (answer.tokens.refresh_token === undefined) throw new Error('IAM approved the grant but issued no refresh token')
			const { refresh_token: refreshToken, scope } = answer.tokens
			return { refreshToken, ...(scope === undefined ? {} : { scope }) }
		}
		if (answer.error === 'authorization_pending') continue
		if (answer.error === 'slow_down') {
			interval += 5
			continue
		}
		if (answer.error === 'access_denied') throw new Error('The grant was denied in the browser')
		if (answer.error === 'expired_token') break
		throw new Error(`IAM refused the device code: ${answer.error}`)
	}
	throw new Error(`The code expired before anyone approved it; ${restart}`)
}

/** The grant a bearer refreshes: the key the helper holds it under, its client, and how messages name it. */
export interface StoredGrant {
	readonly client: GrantClient
	readonly key: string
	readonly name: string
	/** What to do when IAM says the grant does not cover the resource. */
	readonly uncovered: string
}

const consoleGrant = (origin: string): StoredGrant => ({
	client: CONSOLE_CLIENT,
	key: origin,
	name: origin,
	uncovered: `approve a preset that does with ${CONSOLE_CLIENT.login}`,
})

/** Why IAM refused a refresh, as the person can act on it. */
function refreshRefusal(grant: StoredGrant, resource: string, error: string): string {
	if (error === 'invalid_grant') {
		return `The grant for ${grant.name} expired, was revoked, or its refresh token was used twice; run ${grant.client.login} again`
	}
	if (error === 'invalid_target') return `The grant for ${grant.name} does not cover ${resource}; ${grant.uncovered}`
	return `IAM refused the refresh: ${error}`
}

/** Stores the token IAM rotated; once it is lost, the stored one is spent. */
async function storeRotated(grant: StoredGrant, refreshToken: string, deps: ControlOAuthDependencies): Promise<void> {
	try {
		await deps.helper.store(grant.key, refreshToken)
	} catch (error) {
		const reason = error instanceof Error ? error.message : 'it failed'
		throw new Error(
			`IAM rotated the refresh token, but storing the new one failed (${reason}); the stored one is spent: run ${grant.client.login} again`,
		)
	}
}

/** A current access token for one of the console's resources. */
export type ControlBearer = (resource: string) => Promise<string>

/**
 * Access tokens for `origin`'s resources, refreshed through the helper's grant as a call needs them and kept in this
 * process's memory only. Concurrent calls for one resource share one refresh.
 */
export function controlOAuthBearer(origin: string, deps: ControlOAuthDependencies): ControlBearer {
	return grantBearer(consoleGrant(origin), () => discover(origin, deps), deps)
}

/**
 * Access tokens for IAM's administration API at `issuer`, refreshed through the `admin` grant the helper holds under
 * IAM's origin. IAM's own metadata names the endpoints, so this needs no Control origin.
 */
export function iamAdminOAuthBearer(issuer: string, deps: ControlOAuthDependencies): () => Promise<string> {
	const bearer = grantBearer(consoleGrant(issuer), () => authorizationServer(issuer, deps), deps)
	return () => bearer(`${issuer}${IAM_ADMIN_RPC_PATH}`)
}

/** Access tokens refreshed through the stored `grant`, kept in this process's memory only. */
export function grantBearer(grant: StoredGrant, locate: () => Promise<AuthorizationServer>, deps: ControlOAuthDependencies): ControlBearer {
	let server: Promise<AuthorizationServer> | undefined
	const held = new Map<string, { readonly token: string; readonly refreshAt: number }>()
	const pending = new Map<string, Promise<string>>()
	const refresh = async (resource: string): Promise<string> => {
		server ??= locate()
		const { issuer, tokenEndpoint } = await server
		const release = await deps.lock(grant.key)
		try {
			const stored = await deps.helper.get(grant.key)
			if (stored === null) throw new Error(`${CREDENTIAL_HELPER_VARIABLE} holds no grant for ${grant.name}; run ${grant.client.login} first`)
			const form = new URLSearchParams({ grant_type: 'refresh_token', client_id: grant.client.id, refresh_token: stored, resource })
			const response = await postForm(
				tokenEndpoint,
				form,
				deps,
				`${issuer} did not answer the refresh. If it arrived there, the stored refresh token is spent and the next call fails; then run ${grant.client.login} again`,
			)
			const answer = await tokenAnswer(response)
			if (answer.kind === 'unreadable') {
				if (answer.refreshToken !== undefined) await storeRotated(grant, answer.refreshToken, deps)
				throw new Error(`IAM answered the refresh with HTTP ${response.status}, in a shape this CLI cannot read`)
			}
			if (answer.kind === 'error') throw new Error(refreshRefusal(grant, resource, answer.error))
			if (answer.tokens.refresh_token !== undefined) await storeRotated(grant, answer.tokens.refresh_token, deps)
			// Refreshed 30 seconds early, so a token does not expire between this check and Control's.
			held.set(resource, { token: answer.tokens.access_token, refreshAt: deps.now() + Math.max(0, answer.tokens.expires_in - 30) * 1000 })
			return answer.tokens.access_token
		} finally {
			await release()
		}
	}
	return (resource) => {
		const token = held.get(resource)
		if (token !== undefined && deps.now() < token.refreshAt) return Promise.resolve(token.token)
		const running = pending.get(resource)
		if (running !== undefined) return running
		const started = refresh(resource).finally(() => pending.delete(resource))
		pending.set(resource, started)
		return started
	}
}

const onPath = (pathname: string, path: string): boolean => pathname === path || pathname.startsWith(`${path}/`)

/** The console resource a request needs: the Operations RPC, or Control's own. A bearer never leaves Control's origin. */
export function controlResourceFor(origin: string, input: RequestInfo | URL): string {
	const url = new URL(input instanceof Request ? input.url : input)
	if (url.origin !== origin) throw new Error(`A Control credential is sent to ${origin} only`)
	return `${origin}${onPath(url.pathname, CONTROL_OPERATIONS_RPC_PATH) ? CONTROL_OPERATIONS_RPC_PATH : CONTROL_RPC_PATH}`
}
