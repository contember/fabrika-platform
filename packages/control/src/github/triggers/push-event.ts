// GitHub webhooks: HMAC verification against one connection's secret, decoding of the `push` and `pull_request`
// payloads, and the repository URL normalization both the webhook and the registry match on. Public repositories have
// no webhook; their trigger is pulled by `src/github/triggers/poll.ts`.

import type { GitHubInstallationState } from '@fabrika/control-contract'
import { z } from 'zod'

export const GITHUB_WEBHOOK_MAX_BYTES = 1024 * 1024

/** The decoded, verified payload of a GitHub `push` webhook (only the fields we use). */
export interface PushEvent {
	/** The pushed git ref, e.g. `refs/heads/deploy/prod`. */
	ref: string
	/** The repo's clone URL (https), used to identify which app this push belongs to. */
	repoUrl: string
	/** The commit the push left on the ref, when present. */
	commitSha: string | null
	/** The push deleted the ref: there is nothing to deploy. */
	deleted: boolean
	/** The GitHub App installation id that delivered this event, when present. */
	installationId: number | null
}

/** The decoded, verified payload of a `pull_request` delivery whose head Control checks the access of. */
export interface PullRequestEvent {
	/** The base repository's clone URL: the repository the pull request merges into, which an app is registered for. */
	readonly repoUrl: string
	readonly installationId: number
	readonly pullNumber: number
	readonly headSha: string
	/** The branch the pull request merges into, without `refs/heads/`. */
	readonly baseRef: string
	/** The head lives in another repository (a fork); its commit is still read through the base repository by sha. */
	readonly fork: boolean
}

/** A closed pull request: Control forgets it, so no publication refreshes its check again. */
export interface PullRequestClosed {
	readonly repoUrl: string
	readonly installationId: number
	readonly pullNumber: number
}

/** A person asked GitHub to re-run one access check run: the head and the pull request it was posted for. */
export interface CheckRunRerequest {
	readonly repoUrl: string
	readonly installationId: number
	/** The GitHub App that created the check run; only a run of the connection's own App is recomputed. */
	readonly appId: string
	readonly pullNumber: number
	readonly headSha: string
	readonly baseRef: string
}

/** The installation's owner accepted the App's new permissions; what the installation holds now. */
export interface InstallationAcceptance {
	readonly installationId: number
	readonly checksWrite: boolean
	readonly events: readonly string[]
}

/** The App was uninstalled (`deleted`), suspended, or unsuspended (`active`) on the installation the delivery names. */
export interface InstallationStateChange {
	readonly installationId: number
	readonly state: GitHubInstallationState
}

/**
 * A verified delivery: a push, a pull request whose head Control checks or that was closed, a re-run of an access check,
 * an installation that accepted new permissions or changed state, or another event (a `ping`, a label) that Control
 * acknowledges and ignores.
 */
export type VerifiedDelivery =
	| { readonly kind: 'push'; readonly push: PushEvent }
	| { readonly kind: 'pull_request'; readonly pullRequest: PullRequestEvent }
	| { readonly kind: 'pull_request_closed'; readonly closed: PullRequestClosed }
	| { readonly kind: 'check_run'; readonly rerequest: CheckRunRerequest }
	| { readonly kind: 'installation'; readonly acceptance: InstallationAcceptance }
	| { readonly kind: 'installation_state'; readonly change: InstallationStateChange }
	| { readonly kind: 'ignored' }

export interface PushWebhookVerifier {
	/** `null` when the signature or the body does not verify. */
	verifyWebhook(request: Request): Promise<VerifiedDelivery | null>
}

/** Supplies the current webhook HMAC secret without exposing it through connection state. */
export interface WebhookSecretProvider {
	getSecret(signal?: AbortSignal): Promise<string | null>
}

// ── HMAC-SHA256 webhook signature verification (shared by real + fake) ─────────

/**
 * Verify a GitHub `X-Hub-Signature-256` header (`sha256=<hex>`) over the raw body using the webhook
 * secret. Constant-time compare via WebCrypto's `verify` (no manual string compare). Returns the raw
 * body string on success so the caller parses it once. `null` on any mismatch / malformed header.
 */
export async function verifyWebhookSignature(rawBody: string, signatureHeader: string | null, secret: string): Promise<boolean> {
	if (secret === '' || signatureHeader === null || !signatureHeader.startsWith('sha256=')) {
		return false
	}
	const provided = hexToBytes(signatureHeader.slice('sha256='.length))
	if (provided === null) {
		return false
	}
	const key = await crypto.subtle.importKey(
		'raw',
		utf8(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['verify'],
	)
	// `crypto.subtle.verify` does the constant-time comparison internally.
	return crypto.subtle.verify('HMAC', key, provided, utf8(rawBody))
}

/** Verify a push against one connection's webhook secret, read per delivery. */
export class ConnectionWebhookVerifier implements PushWebhookVerifier {
	constructor(private readonly webhookSecrets: WebhookSecretProvider) {}

	async verifyWebhook(request: Request): Promise<VerifiedDelivery | null> {
		const secret = await this.webhookSecrets.getSecret(request.signal)
		if (secret === null || secret === '') return null
		return verifyPushWebhook(request, secret)
	}
}

/**
 * UTF-8 encode a string into an `ArrayBuffer`-backed view. `TextEncoder().encode` is typed
 * `Uint8Array<ArrayBufferLike>`, which doesn't satisfy WebCrypto's `BufferSource` (ArrayBuffer-backed)
 * under the workers-types lib. Copying into a fresh `ArrayBuffer` fixes the type without a cast.
 */
function utf8(text: string): Uint8Array<ArrayBuffer> {
	const encoded = new TextEncoder().encode(text)
	const buffer = new ArrayBuffer(encoded.byteLength)
	const view = new Uint8Array(buffer)
	view.set(encoded)
	return view
}

/** Parse an even-length hex string to bytes; null on any non-hex / odd length. */
function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
	if (!/^[0-9a-f]{64}$/i.test(hex)) {
		return null
	}
	const out = new Uint8Array(hex.length / 2)
	for (let i = 0; i < out.length; i++) {
		const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
		if (Number.isNaN(byte)) {
			return null
		}
		out[i] = byte
	}
	return out
}

/**
 * Normalize a git repo URL for matching a push against a registered app. Lowercases the host, drops a
 * trailing `.git` and trailing slash, and ignores `https://` vs `git@`/`ssh` differences by reducing
 * to `host/owner/repo`. So `https://github.com/acme/App.git` and `git@github.com:acme/App` match the
 * registered `https://github.com/acme/App`. Same function applied to both sides at write + match time.
 */
export function normalizeRepoUrl(repoUrl: string): string {
	let s = repoUrl.trim()
	// scp-like syntax: git@host:owner/repo → host/owner/repo
	const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(s)
	if (scp) {
		s = `${scp[1]}/${scp[2]}`
	} else {
		// Drop the scheme (https://, ssh://, …) and any leading userinfo (git@…) it carried.
		s = s.replace(/^[a-z]+:\/\//i, '').replace(/^[^@/]+@/, '')
	}
	s = s.replace(/\/+$/, '').replace(/\.git$/i, '')
	const slash = s.indexOf('/')
	if (slash !== -1) {
		s = s.slice(0, slash).toLowerCase() + s.slice(slash)
	}
	return s
}

/**
 * Extract `{ owner, repo }` from a GitHub repo URL (any form `normalizeRepoUrl` accepts). Returns null
 * for a non-github.com host or a path that isn't `owner/repo` — the caller then can't resolve an
 * installation. Owner/repo case is preserved (the GitHub API is case-insensitive on them anyway).
 */
export function parseGitHubRepo(repoUrl: string): { owner: string; repo: string } | null {
	const [host, owner, repo, ...rest] = normalizeRepoUrl(repoUrl).split('/')
	if (host !== 'github.com' || owner === undefined || owner === '' || repo === undefined || repo === '' || rest.length > 0) {
		return null
	}
	return { owner, repo }
}

/** Decode a verified GitHub push payload into our `PushEvent` (structural, no casts). */
export function decodePushEvent(body: unknown): PushEvent | null {
	const parsed = pushPayloadSchema.safeParse(body)
	if (!parsed.success) return null
	const { ref, repository, after, head_commit, deleted, installation } = parsed.data
	const repoUrl = repository.clone_url ?? repository.html_url
	if (repoUrl === undefined) {
		return null
	}
	// An annotated tag's `after` is the tag object, which no commit lookup resolves; `head_commit` is the commit it tags.
	const commitSha = ref.startsWith('refs/tags/') ? head_commit?.id ?? null : after ?? null
	return {
		ref,
		repoUrl,
		commitSha,
		deleted: deleted === true || (after !== undefined && /^0+$/.test(after)),
		installationId: installation?.id ?? null,
	}
}

const pushPayloadSchema = z.object({
	ref: z.string(),
	repository: z.object({ clone_url: z.string().optional().catch(undefined), html_url: z.string().optional().catch(undefined) }),
	after: z.string().optional().catch(undefined),
	head_commit: z.object({ id: z.string() }).nullable().optional().catch(undefined),
	deleted: z.boolean().optional().catch(undefined),
	installation: z.object({ id: z.number().int().safe().positive().optional().catch(undefined) }).optional().catch(undefined),
})

/** The actions after which the head, or the base it merges into, may differ from what was checked last. */
const CHECKED_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'edited'])

/**
 * Decode a verified `pull_request` payload: a delivery that may change what was checked, or a close. `ignored` for an
 * action that changes neither the head nor the base (a label, a title edit); null for a payload that does not decode.
 */
export function decodePullRequestEvent(
	body: unknown,
): Extract<VerifiedDelivery, { kind: 'pull_request' | 'pull_request_closed' }> | 'ignored' | null {
	const parsed = pullRequestPayloadSchema.safeParse(body)
	if (!parsed.success) return null
	const { action, number, pull_request: pullRequest, repository, installation, changes } = parsed.data
	const closed = action === 'closed'
	if (!closed && (!CHECKED_ACTIONS.has(action) || (action === 'edited' && changes?.base === undefined))) return 'ignored'
	const repoUrl = repository.clone_url ?? repository.html_url
	if (repoUrl === undefined) return null
	// As a push without one: no installation can be matched to a connection's apps.
	if (installation === undefined) return 'ignored'
	if (closed) return { kind: 'pull_request_closed', closed: { repoUrl, installationId: installation.id, pullNumber: number } }
	const headRepository = pullRequest.head.repo?.id
	return {
		kind: 'pull_request',
		pullRequest: {
			repoUrl,
			installationId: installation.id,
			pullNumber: number,
			headSha: pullRequest.head.sha,
			baseRef: pullRequest.base.ref,
			// A deleted fork leaves the head without a repository.
			fork: headRepository !== repository.id,
		},
	}
}

const pullRequestPayloadSchema = z.object({
	action: z.string(),
	number: z.number().int().safe().positive(),
	pull_request: z.object({
		head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), repo: z.object({ id: z.number().int() }).nullable().optional() }),
		base: z.object({ ref: z.string().min(1).max(255) }),
	}),
	repository: z.object({
		id: z.number().int(),
		clone_url: z.string().optional().catch(undefined),
		html_url: z.string().optional().catch(undefined),
	}),
	installation: z.object({ id: z.number().int().safe().positive() }).optional().catch(undefined),
	changes: z.object({ base: z.unknown().optional() }).optional().catch(undefined),
})

/** The access check runs Control names `fabrika access (<env>)` (`checkRunName`). */
const ACCESS_CHECK_NAME = /^fabrika access \(.+\)$/

/**
 * Decode a verified `check_run` payload. Only `rerequested` on an access check run with a pull request is a re-run; GitHub
 * lists no pull request for a fork's head, so a re-run there is `ignored`, as is every other action and check.
 */
export function decodeCheckRunRerequest(body: unknown): CheckRunRerequest | 'ignored' | null {
	if (actionOf(body) !== 'rerequested') return 'ignored'
	const parsed = checkRunPayloadSchema.safeParse(body)
	if (!parsed.success) return null
	const { check_run: checkRun, repository, installation } = parsed.data
	if (!ACCESS_CHECK_NAME.test(checkRun.name) || installation === undefined) return 'ignored'
	const repoUrl = repository.clone_url ?? repository.html_url
	if (repoUrl === undefined) return null
	const pullRequest = checkRun.pull_requests.find((candidate) => candidate.base.repo?.id === undefined || candidate.base.repo.id === repository.id)
	if (pullRequest === undefined) return 'ignored'
	return {
		repoUrl,
		installationId: installation.id,
		appId: String(checkRun.app.id),
		pullNumber: pullRequest.number,
		headSha: checkRun.head_sha,
		baseRef: pullRequest.base.ref,
	}
}

const checkRunPayloadSchema = z.object({
	check_run: z.object({
		name: z.string(),
		head_sha: z.string().regex(/^[0-9a-f]{40}$/),
		app: z.object({ id: z.number().int().safe().positive() }),
		pull_requests: z.array(z.object({
			number: z.number().int().safe().positive(),
			base: z.object({ ref: z.string().min(1).max(255), repo: z.object({ id: z.number().int() }).optional() }),
		})),
	}),
	repository: z.object({
		id: z.number().int(),
		clone_url: z.string().optional().catch(undefined),
		html_url: z.string().optional().catch(undefined),
	}),
	installation: z.object({ id: z.number().int().safe().positive() }).optional().catch(undefined),
})

const INSTALLATION_STATES: ReadonlyMap<string, GitHubInstallationState> = new Map([
	['deleted', 'deleted'],
	['suspend', 'suspended'],
	['unsuspend', 'active'],
])

/** Decode a verified `installation` payload that changes the installation's state; any other action is `'ignored'`. */
export function decodeInstallationStateChange(body: unknown): InstallationStateChange | 'ignored' | null {
	const action = actionOf(body)
	const state = action === null ? undefined : INSTALLATION_STATES.get(action)
	if (state === undefined) return 'ignored'
	const parsed = installationIdSchema.safeParse(body)
	return parsed.success ? { installationId: parsed.data.installation.id, state } : null
}

const installationIdSchema = z.object({ installation: z.object({ id: z.number().int().safe().positive() }) })

/** Decode a verified `installation` payload; only `new_permissions_accepted` changes what Control records. */
export function decodeInstallationAcceptance(body: unknown): InstallationAcceptance | 'ignored' | null {
	if (actionOf(body) !== 'new_permissions_accepted') return 'ignored'
	const parsed = installationPayloadSchema.safeParse(body)
	if (!parsed.success) return null
	const { installation } = parsed.data
	return { installationId: installation.id, checksWrite: installation.permissions.checks === 'write', events: installation.events }
}

/** The action alone: an action Control does not act on is acknowledged whatever the rest of its payload holds. */
function actionOf(body: unknown): string | null {
	const parsed = z.object({ action: z.string() }).safeParse(body)
	return parsed.success ? parsed.data.action : null
}

const installationPayloadSchema = z.object({
	installation: z.object({
		id: z.number().int().safe().positive(),
		permissions: z.object({ checks: z.string().optional() }),
		events: z.array(z.string()),
	}),
})

const verifyPushWebhook = async (request: Request, secret: string): Promise<VerifiedDelivery | null> => {
	const rawBody = await readWebhookBody(request)
	if (rawBody === null || !(await verifyWebhookSignature(rawBody, request.headers.get('X-Hub-Signature-256'), secret))) {
		return null
	}
	const event = request.headers.get('X-GitHub-Event')
	if (event !== 'push' && event !== 'pull_request' && event !== 'check_run' && event !== 'installation') return { kind: 'ignored' }
	let body: unknown
	try {
		body = JSON.parse(rawBody)
	} catch {
		return null
	}
	if (event === 'pull_request') {
		const pullRequest = decodePullRequestEvent(body)
		return pullRequest === 'ignored' ? { kind: 'ignored' } : pullRequest
	}
	if (event === 'check_run') {
		const rerequest = decodeCheckRunRerequest(body)
		if (rerequest === 'ignored') return { kind: 'ignored' }
		return rerequest === null ? null : { kind: 'check_run', rerequest }
	}
	if (event === 'installation') {
		const change = decodeInstallationStateChange(body)
		if (change !== 'ignored') return change === null ? null : { kind: 'installation_state', change }
		const acceptance = decodeInstallationAcceptance(body)
		if (acceptance === 'ignored') return { kind: 'ignored' }
		return acceptance === null ? null : { kind: 'installation', acceptance }
	}
	const push = decodePushEvent(body)
	return push === null ? null : { kind: 'push', push }
}

const readWebhookBody = async (request: Request): Promise<string | null> => {
	const declaredLength = request.headers.get('content-length')
	if (declaredLength !== null) {
		const parsedLength = Number(declaredLength)
		if (Number.isFinite(parsedLength) && parsedLength > GITHUB_WEBHOOK_MAX_BYTES) {
			await request.body?.cancel().catch(() => {})
			return null
		}
	}
	if (request.body === null) return ''
	const reader = request.body.getReader()
	const chunks: Uint8Array[] = []
	let length = 0
	try {
		while (true) {
			const result = await reader.read()
			if (result.done) break
			length += result.value.byteLength
			if (length > GITHUB_WEBHOOK_MAX_BYTES) {
				await reader.cancel().catch(() => {})
				return null
			}
			chunks.push(result.value)
		}
	} catch {
		return null
	}
	const bytes = new Uint8Array(length)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		return null
	}
}
