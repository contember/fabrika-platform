import { z } from 'zod'
import { configurationError } from './errors'
import type { GitHubAppIdentity, GitHubAppWebhookConfig } from './types'

const REPOSITORY_COMPONENT_PATTERN = /^[A-Za-z0-9_.-]+$/
export const APP_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/
/** A GitHub App's OAuth client id (`Iv1.…`, `Iv23…`); it is also a path segment of the token revocation endpoint. */
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9.]{1,100}$/
const MAX_CLIENT_SECRET_LENGTH = 256

export const appReferenceSchema = z.object({
	id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	slug: z.string().regex(APP_SLUG_PATTERN),
	html_url: z.string(),
})

const appIdentitySchema = appReferenceSchema.extend({
	// Strict for least privilege: anything beyond contents, pull requests, checks and metadata is refused.
	permissions: z.object({
		contents: z.enum(['read', 'write']),
		pull_requests: z.enum(['read', 'write']).optional(),
		checks: z.enum(['read', 'write']).optional(),
		metadata: z.literal('read').optional(),
	}).strict(),
	events: z.array(z.string().min(1).max(100)).max(100).refine((events) => events.includes('push')),
	owner: z.object({ login: z.string().min(1).max(100).regex(REPOSITORY_COMPONENT_PATTERN), type: z.enum(['Organization', 'User']) }),
	client_id: z.string().regex(CLIENT_ID_PATTERN).optional(),
})

export const clientSecretSchema = z.string().refine(isClientSecret)

const webhookConfigSchema = z.object({
	url: z.string(),
	content_type: z.enum(['json', 'form']),
	insecure_ssl: z.union([z.literal('0'), z.literal('1'), z.literal(0), z.literal(1)]),
})

export const installationSchema = z.object({
	id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	app_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	target_type: z.enum(['Organization', 'User']),
	account: z.object({ login: z.string(), type: z.enum(['Organization', 'User']) }),
	repository_selection: z.enum(['all', 'selected']),
	// What the installation accepted, which lags the App's own permissions until its owner accepts a change.
	permissions: z.object({ checks: z.string().optional().catch(undefined) }).optional().catch(undefined),
	events: z.array(z.string().max(100)).max(100).optional().catch(undefined),
	// Set while the account's owner has the installation suspended; GitHub mints no token for it then.
	suspended_at: z.string().nullable().optional(),
})

export const installationRepositoriesSchema = z.object({
	total_count: z.number().int().min(0),
	repositories: z.array(z.object({
		name: z.string().min(1).max(100),
		owner: z.object({ login: z.string().min(1).max(39) }),
		private: z.boolean(),
		archived: z.boolean(),
		default_branch: z.string().min(1).max(255).regex(/^[^\s\p{Cc}~^:?*[\\]+$/u),
	})).max(100),
})

export const installationTokenSchema = z.object({
	token: z.string().min(1).max(4096).refine((token) => !/\s/.test(token)),
	expires_at: z.string().transform((value) => Date.parse(value)),
})

export function normalizeApiBaseUrl(value: string): string {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw configurationError()
	}
	if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
		throw configurationError()
	}
	return url.toString().replace(/\/$/, '')
}

export function validateRepositoryComponent(value: string): void {
	if (value.length === 0 || value.length > 100 || !REPOSITORY_COMPONENT_PATTERN.test(value) || value === '.' || value === '..') {
		throw configurationError()
	}
}

export function normalizeWebhookUrl(value: string): string {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw configurationError()
	}
	if (
		url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.hostname === ''
	) {
		throw configurationError()
	}
	return url.toString()
}

export function validateWebhookSecret(value: string): void {
	if (value.length === 0 || value.length > 4096 || hasAsciiControl(value)) throw configurationError()
}

export function decodeAppIdentity(value: unknown): Omit<GitHubAppIdentity, 'public'> | null {
	const result = appIdentitySchema.safeParse(value)
	if (!result.success) return null
	const {
		id,
		slug,
		html_url: htmlUrl,
		permissions: { contents, pull_requests: pullRequests, checks },
		events,
		owner: { login, type },
		client_id: clientId,
	} = result.data
	let parsedHtmlUrl: URL
	try {
		parsedHtmlUrl = new URL(htmlUrl)
	} catch {
		return null
	}
	if (
		parsedHtmlUrl.protocol !== 'https:' || parsedHtmlUrl.hostname !== 'github.com' || parsedHtmlUrl.port !== ''
		|| parsedHtmlUrl.username !== '' || parsedHtmlUrl.password !== '' || parsedHtmlUrl.search !== '' || parsedHtmlUrl.hash !== ''
		|| parsedHtmlUrl.pathname !== `/apps/${slug}`
	) {
		return null
	}
	const permissions = {
		contents,
		...(pullRequests === undefined ? {} : { pull_requests: pullRequests }),
		...(checks === undefined ? {} : { checks }),
	}
	return { id, slug, htmlUrl, clientId: clientId ?? null, permissions, events, owner: { login, type } }
}

export function sameAppIdentity(
	left: Omit<GitHubAppIdentity, 'public'>,
	right: Omit<GitHubAppIdentity, 'public'>,
): boolean {
	return left.id === right.id && left.slug === right.slug && left.htmlUrl === right.htmlUrl
		&& left.owner.login === right.owner.login && left.owner.type === right.owner.type
		&& left.permissions.contents === right.permissions.contents && left.permissions.pull_requests === right.permissions.pull_requests
		&& left.permissions.checks === right.permissions.checks
		&& left.events.length === right.events.length && left.events.every((event, index) => event === right.events[index])
}

export function decodeWebhookConfig(value: unknown): GitHubAppWebhookConfig | null {
	const result = webhookConfigSchema.safeParse(value)
	if (!result.success) return null
	const { url, content_type: contentType, insecure_ssl: insecureSsl } = result.data
	let normalized: string
	try {
		normalized = normalizeWebhookUrl(url)
	} catch {
		return null
	}
	if (normalized !== url) return null
	return { url, contentType, insecureSsl: String(insecureSsl) === '0' ? '0' : '1' }
}

export function isClientSecret(value: string): boolean {
	return value.length > 0 && value.length <= MAX_CLIENT_SECRET_LENGTH && !hasAsciiControl(value)
}

/** An absolute https URL with a host and no credentials or fragment, as GitHub accepts for an App's URLs. */
export function isHttpsUrl(value: string, maxLength: number): boolean {
	if (value.length === 0 || value.length > maxLength || hasAsciiControl(value)) return false
	let parsed: URL
	try {
		parsed = new URL(value)
	} catch {
		return false
	}
	return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.hash === '' && parsed.hostname !== ''
}

export function hasAsciiControl(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code < 32 || code === 127) return true
	}
	return false
}

export function isPositiveSafeInteger(value: number): boolean {
	return Number.isSafeInteger(value) && value > 0
}
