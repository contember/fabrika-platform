// How the operator's command signs in: with the tokens of the Google Cloud CLI they are signed in with (`gcloud auth login`
// on their machine, a federated sign-in in a workflow), to Google's APIs and to the cluster alike. So fabrika keeps no
// sign-in of its own and takes no key. A token is held in memory until shortly before it expires and is in no error or log.
//
// The cluster is reached by its DNS endpoint, whose certificate is from Google's public authority, so it is checked against
// the public roots and not the cluster's own.
//
// UNVERIFIED: the CLI's JSON (`credential.access_token` and `token_expiry`), which `kubectl` once took its tokens from,
// follows reports and was not run, neither for a person nor for a workflow's federated sign-in; and that the endpoint takes
// a call as another user (`Impersonate-User`), which `apply.ts` makes.

import type { KubernetesCredentials } from '@fabrika/kubernetes'
import type { GoogleTokenSource } from '@fabrika/platform-node/google-identity'
import { rootCertificates } from 'node:tls'
import { z } from 'zod'

/** How long before its expiry a token is replaced. The CLI is asked for one that is valid longer. */
const REPLACE_BEFORE_MS = 2 * 60_000
const TOKEN = /^[A-Za-z0-9._~+/-]{16,16384}={0,2}$/
const ARGUMENTS = ['config', 'config-helper', '--format=json', '--min-expiry=5m'] as const

const answerSchema = z.object({ credential: z.object({ access_token: z.string().regex(TOKEN), token_expiry: z.string().datetime() }) })

/** Runs the Google Cloud CLI with `args`; its standard error is never read into a message. */
export type GcloudRunner = (args: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string }>

const runGcloud: GcloudRunner = async (args) => {
	const child = Bun.spawn(['gcloud', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
	const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
	return { exitCode, stdout }
}

/** The operator's tokens. Requests made at once share one call of the CLI. */
export function gcpOperatorTokens(
	{ run = runGcloud, now = Date.now }: { readonly run?: GcloudRunner; readonly now?: () => number } = {},
): GoogleTokenSource {
	let held: { readonly token: string; readonly until: number } | undefined
	let reading: Promise<string> | undefined

	const read = async (): Promise<string> => {
		let result: Awaited<ReturnType<GcloudRunner>>
		try {
			result = await run(ARGUMENTS)
		} catch {
			throw new Error('gcp: the Google Cloud CLI (gcloud) could not be started: install it and sign in with `gcloud auth login`')
		}
		if (result.exitCode !== 0) throw new Error('gcp: the Google Cloud CLI gave no token: sign in with `gcloud auth login`')
		let body: unknown
		try {
			body = JSON.parse(result.stdout)
		} catch {
			body = undefined
		}
		const answer = answerSchema.safeParse(body)
		if (!answer.success) throw new Error("gcp: the Google Cloud CLI's answer is no token with its expiry: update it with `gcloud components update`")
		const { access_token: token, token_expiry: expiry } = answer.data.credential
		const until = Date.parse(expiry) - REPLACE_BEFORE_MS
		if (until <= now()) throw new Error('gcp: the Google Cloud CLI gave a token that is about to expire')
		held = { token, until }
		return token
	}

	return {
		token() {
			if (held !== undefined && now() < held.until) return Promise.resolve(held.token)
			reading ??= read().finally(() => {
				reading = undefined
			})
			return reading
		},
	}
}

/**
 * `tokens`, whose failure is also told to `log`: a client says only that it had no credentials, and a run long enough to
 * need a second token has to say what to do about it. The same failure is told once.
 */
export function toldTokens(tokens: GoogleTokenSource, log: (line: string) => void): GoogleTokenSource {
	let told = ''
	return {
		token: () =>
			tokens.token().catch((error: unknown) => {
				const message = error instanceof Error ? error.message : 'gcp: there is no token'
				if (message !== told) log(message)
				told = message
				throw error
			}),
	}
}

/** The API server at `endpoint` (`gkeDnsEndpoint`), called with the operator's own tokens. */
export const gcpClusterCredentials = (endpoint: string, tokens: GoogleTokenSource): KubernetesCredentials => ({
	origin: () => `https://${endpoint}`,
	token: () => tokens.token(),
	ca: () => Promise.resolve(rootCertificates.join('\n')),
})
