// The operator's own tokens, from the Azure CLI they are signed in with (`az account get-access-token`): on their machine
// by `az login`, in a workflow by the federated sign-in of `azure/login`. So fabrika keeps no sign-in of its own and
// takes no client secret. A token is held in memory until shortly before it expires and is in no error or log.
//
// A run outlasts its sign-in in two cases, and then stops with an error that says so. A token lives about an hour. And
// in a workflow the CLI keeps GitHub's own assertion, valid for minutes, and needs it again for a resource it has no
// token for (`AADSTS700024`), so a command takes a token of each resource as it starts, before the images' long build.
//
// UNVERIFIED: the CLI's JSON (`accessToken`, `expires_on` in epoch seconds, `subscription`) follows its documentation; it
// was not run. How the CLI renews a token after a federated sign-in is known from reports of others only.

import type { AzureTokenSource } from '@fabrika/platform-node/azure-identity'
import { z } from 'zod'
import { AzureSignInError, SUBSCRIPTION_ID } from '../azure/arm'

/** How long before its expiry a token is replaced: the CLI may answer one it holds, valid for five minutes at least. */
const REPLACE_BEFORE_MS = 2 * 60_000
const RESOURCE = /^https:\/\/[a-z0-9.-]{1,253}\/?$/
const TOKEN = /^[A-Za-z0-9._~+/-]{16,16384}={0,2}$/

const answerSchema = z.object({
	accessToken: z.string().regex(TOKEN),
	expires_on: z.number().int().positive(),
	subscription: z.string(),
})

/** Runs the Azure CLI with `args`; its standard error is never read into a message. */
export type AzureCliRunner = (args: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string }>

const runAzureCli: AzureCliRunner = async (args) => {
	const child = Bun.spawn(['az', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
	const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
	return { exitCode, stdout }
}

export interface OperatorTokensOptions {
	/** The installation's subscription: a token of another one's tenant would be refused by every call. */
	readonly subscriptionId: string
	/** What the tokens are for: `ARM_TOKEN_RESOURCE` or `VAULT_TOKEN_RESOURCE`. */
	readonly resource: string
	readonly run?: AzureCliRunner
	readonly now?: () => number
}

/** The operator's tokens for one resource, in the installation's subscription. */
export type AzureOperatorTokenSource = (resource: string) => AzureTokenSource

/** The operator's tokens for one resource. Requests made at once share one call of the CLI. */
export function azureOperatorTokens(options: OperatorTokensOptions): AzureTokenSource {
	const { subscriptionId, resource, run = runAzureCli, now = Date.now } = options
	if (!SUBSCRIPTION_ID.test(subscriptionId)) throw new Error('azure: the subscription id is not a lowercase UUID')
	if (!RESOURCE.test(resource)) throw new Error("azure: a token's resource is an https origin")
	let held: { readonly token: string; readonly until: number } | undefined
	let reading: Promise<string> | undefined

	const read = async (): Promise<string> => {
		const args = ['account', 'get-access-token', '--subscription', subscriptionId, '--resource', resource, '--output', 'json']
		let result: Awaited<ReturnType<AzureCliRunner>>
		try {
			result = await run(args)
		} catch {
			throw new AzureSignInError('azure: the Azure CLI (az) could not be started: install it and sign in with `az login`')
		}
		if (result.exitCode !== 0) {
			throw new AzureSignInError('azure: the Azure CLI gave no token for the subscription: sign in with `az login` to its tenant')
		}
		let body: unknown
		try {
			body = JSON.parse(result.stdout)
		} catch {
			body = undefined
		}
		const answer = answerSchema.safeParse(body)
		if (!answer.success) {
			throw new AzureSignInError("azure: the Azure CLI's answer is no token: fabrika needs a version that answers `expires_on`")
		}
		if (answer.data.subscription.toLowerCase() !== subscriptionId) {
			throw new AzureSignInError('azure: the Azure CLI gave a token of another subscription')
		}
		const until = answer.data.expires_on * 1000 - REPLACE_BEFORE_MS
		if (until <= now()) throw new AzureSignInError('azure: the Azure CLI gave a token that is about to expire')
		held = { token: answer.data.accessToken, until }
		return answer.data.accessToken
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
