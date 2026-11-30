import { z } from 'zod'
import { configurationError, requestStatusError, responseError } from './errors'
import { createCancellation, GITHUB_ACCEPT, GITHUB_API_VERSION, GITHUB_USER_AGENT, readBoundedJson } from './transport'
import type { GitHubAppFetch, GitHubInstallationToken } from './types'
import { hasAsciiControl } from './validation'

/** GitHub's own bounds on a check run's fields. */
export const CHECK_RUN_LIMITS = { name: 100, title: 1000, summary: 65_535, text: 65_535 } as const

/** The check run echoes its output, so its answer may be as large as the summary and the text together. */
const MAX_CHECK_RUN_RESPONSE_BYTES = 512 * 1024
const SHA_PATTERN = /^[0-9a-f]{40}$/

export type GitHubCheckRunConclusion = 'success' | 'neutral' | 'failure'

/** A completed check run: Control posts the result, never a run in progress. */
export interface GitHubCheckRunInput {
	readonly name: string
	readonly headSha: string
	readonly conclusion: GitHubCheckRunConclusion
	readonly title: string
	readonly summary: string
	readonly text?: string
	readonly detailsUrl?: string
	readonly signal?: AbortSignal
}

export interface GitHubCheckRun {
	readonly id: number
}

/** A client bound to one repository's Checks write token; it can create and update check runs and nothing else. */
export interface GitHubChecksClient {
	createCheckRun(input: GitHubCheckRunInput): Promise<GitHubCheckRun>
	/** Replace a check run's result. A 404 (GitHub lost it) is `null`, so the caller creates it again. */
	updateCheckRun(id: number, input: GitHubCheckRunInput): Promise<GitHubCheckRun | null>
}

export interface GitHubChecksOpenRequest {
	readonly installationId: number
	readonly owner: string
	readonly repository: string
	readonly signal?: AbortSignal
}

export interface ChecksClientConfig {
	readonly owner: string
	readonly repository: string
	readonly token: GitHubInstallationToken
	readonly now: () => number
	readonly apiBaseUrl: string
	readonly fetch: GitHubAppFetch
	readonly timeoutMs: number
}

const checkRunSchema = z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), head_sha: z.string() })

export function createChecksClient(config: ChecksClientConfig): GitHubChecksClient {
	const request = async (method: 'POST' | 'PATCH', path: string, body: unknown, signal: AbortSignal | undefined): Promise<unknown | null> => {
		if (config.token.expiresAt <= config.now()) throw new Error('GitHub checks token expired')
		const cancellation = createCancellation(signal, config.timeoutMs)
		try {
			cancellation.throwIfCancelled()
			let response: Response
			try {
				response = await config.fetch(`${config.apiBaseUrl}/repos/${config.owner}/${config.repository}${path}`, {
					method,
					headers: {
						authorization: `Bearer ${config.token.token}`,
						accept: GITHUB_ACCEPT,
						'x-github-api-version': GITHUB_API_VERSION,
						'user-agent': GITHUB_USER_AGENT,
						'content-type': 'application/json',
					},
					body: JSON.stringify(body),
					// Workers refuse `redirect: 'error'`; a redirect is a response that is not `ok` and fails below.
					redirect: 'manual',
					signal: cancellation.signal,
				})
			} catch {
				cancellation.throwIfCancelled()
				throw new Error('GitHub checks request failed')
			}
			cancellation.throwIfCancelled()
			if (method === 'PATCH' && response.status === 404) {
				void response.body?.cancel().catch(() => {})
				return null
			}
			if (!response.ok) {
				void response.body?.cancel().catch(() => {})
				throw requestStatusError(response.status)
			}
			return await readBoundedJson(response, cancellation, MAX_CHECK_RUN_RESPONSE_BYTES)
		} finally {
			cancellation.dispose()
		}
	}
	const decode = (body: unknown, headSha: string): GitHubCheckRun => {
		const parsed = checkRunSchema.safeParse(body)
		if (!parsed.success || parsed.data.head_sha !== headSha) throw responseError()
		return { id: parsed.data.id }
	}
	const payload = (input: GitHubCheckRunInput) => ({
		name: input.name,
		status: 'completed',
		conclusion: input.conclusion,
		completed_at: new Date(config.now()).toISOString(),
		...(input.detailsUrl === undefined ? {} : { details_url: input.detailsUrl }),
		output: { title: input.title, summary: input.summary, ...(input.text === undefined ? {} : { text: input.text }) },
	})
	return {
		async createCheckRun(input) {
			validateCheckRun(input)
			return decode(await request('POST', '/check-runs', { ...payload(input), head_sha: input.headSha }, input.signal), input.headSha)
		},
		async updateCheckRun(id, input) {
			if (!Number.isSafeInteger(id) || id <= 0) throw configurationError()
			validateCheckRun(input)
			const body = await request('PATCH', `/check-runs/${id}`, payload(input), input.signal)
			return body === null ? null : decode(body, input.headSha)
		},
	}
}

function validateCheckRun(input: GitHubCheckRunInput): void {
	if (
		!SHA_PATTERN.test(input.headSha)
		|| input.name.length === 0 || input.name.length > CHECK_RUN_LIMITS.name || hasAsciiControl(input.name)
		|| input.title.length === 0 || input.title.length > CHECK_RUN_LIMITS.title || hasAsciiControl(input.title)
		|| input.summary.length > CHECK_RUN_LIMITS.summary
		|| (input.text !== undefined && input.text.length > CHECK_RUN_LIMITS.text)
	) throw configurationError()
	if (input.detailsUrl !== undefined) {
		let url: URL
		try {
			url = new URL(input.detailsUrl)
		} catch {
			throw configurationError()
		}
		if (url.protocol !== 'https:' && url.protocol !== 'http:') throw configurationError()
	}
}
