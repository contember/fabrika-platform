// A person's GitHub account, linked to their IAM principal (ADR-0083): a GitHub review of a linked person who holds
// `access.approve` may count as plan evidence. Control proves the account through a source connection's GitHub App
// user authorization, with a one-use state bound to the person's console session and PKCE, and writes the proven link to
// IAM with the provisioning key; nothing a person sends names a GitHub account by itself. GitHub's user token is read
// once for the account's id and login, then revoked.

import { RpcError } from '@fabrika/app'
import type { AuthContext } from '@fabrika/auth'
import {
	type CompleteGitHubAccountLinkInput,
	CONTROL_ACTIONS,
	gitHubAccountCallbackUrl,
	type GitHubAccountLinkDto,
	type SetGitHubUserAuthorizationInput,
	type StartGitHubAccountLinkResponse,
} from '@fabrika/control-contract'
import {
	createPkcePair,
	exchangeGitHubUserCode,
	GitHubUserAuthorizationError,
	gitHubUserAuthorizationUrl,
	readGitHubUser,
	revokeGitHubUserToken,
} from '@fabrika/github-app'
import {
	GITHUB_ACCOUNT_LINKED_ELSEWHERE_ERROR,
	GITHUB_ACCOUNT_NOT_A_PERSON_ERROR,
	type GitHubAccountDto as IamGitHubAccountDto,
} from '@fabrika/iam-contract'
import { fail } from '../api/domain'
import { type ConsoleAdmission, isConsolePerson } from '../approval/human'
import type { ControlRepositories } from '../db'
import type { GitHubUserAuthorizationRow } from '../db/github-accounts'
import type { Vault } from '../vault'
import { randomToken, sha256 } from './connections/context'
import type { SourceConnectionPort } from './connections/port'
import { githubUserAuthorizationSecretLabel } from './connections/secrets'
import { SourceFailure, SourceRateLimited } from './source/failure'

/** How long a started link waits for GitHub's return. */
export const LINK_STATE_TTL_SECONDS = 600
const STATE_BYTES = 32
const GITHUB_TIMEOUT_MS = 15_000

/** IAM's links, written and read with the provisioning key. */
export interface GitHubAccountLinks {
	link(input: { readonly principalId: string; readonly githubUserId: number; readonly login: string }): Promise<IamGitHubAccountDto>
	unlink(principalId: string): Promise<void>
	of(principalId: string): Promise<IamGitHubAccountDto | null>
}

/** GitHub's user authorization, injectable for tests. */
export interface GitHubUserAuthorization {
	exchange: typeof exchangeGitHubUserCode
	readUser: typeof readGitHubUser
	revoke: typeof revokeGitHubUserToken
}

const githubUserAuthorization: GitHubUserAuthorization = {
	exchange: exchangeGitHubUserCode,
	readUser: readGitHubUser,
	revoke: revokeGitHubUserToken,
}

export interface GitHubAccountContext {
	readonly repositories: Pick<ControlRepositories, 'githubAccounts' | 'githubConnections'>
	readonly auth: AuthContext
	readonly admission: ConsoleAdmission
	/** IAM's links; absent where Control has no provisioning key, and then nobody links an account. */
	readonly links?: GitHubAccountLinks
	readonly vault: () => Promise<Vault>
	/** The console's public origin, which the callback URL is built from; absent, nobody links an account. */
	readonly consoleOrigin?: string
	readonly github?: GitHubUserAuthorization
	readonly now?: () => number
	readonly randomBytes?: (length: number) => Uint8Array
}

function nowOf(c: Pick<GitHubAccountContext, 'now'>): number {
	return (c.now ?? (() => Math.floor(Date.now() / 1000)))()
}

/** The caller, a person in a console session: a key, a token of an agent or a delegation never links an account. */
function consolePerson(c: GitHubAccountContext): string {
	const principal = c.auth.principal
	if (principal === null || !isConsolePerson(c.auth, c.admission)) {
		fail(403, 'only a person signed in to the console links their own GitHub account')
	}
	return principal.id
}

function dtoOf(account: IamGitHubAccountDto | null, available: boolean): GitHubAccountLinkDto {
	return {
		account: account === null ? null : { githubUserId: account.githubUserId, login: account.login, linkedAt: account.linkedAt },
		available,
	}
}

async function availability(c: GitHubAccountContext): Promise<boolean> {
	if (c.links === undefined || c.consoleOrigin === undefined) return false
	return (await c.repositories.githubAccounts.listUserAuthorizations()).length > 0
}

function requireLinks(c: GitHubAccountContext): GitHubAccountLinks {
	if (c.links === undefined) fail(503, 'Control cannot reach IAM with its provisioning key, so no GitHub account can be linked here')
	return c.links
}

async function iamCall<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call()
	} catch (error) {
		if (error instanceof RpcError && error.type === GITHUB_ACCOUNT_LINKED_ELSEWHERE_ERROR) {
			fail(409, 'this GitHub account is linked to another person; they unlink it first')
		}
		if (error instanceof RpcError && error.type === GITHUB_ACCOUNT_NOT_A_PERSON_ERROR) {
			fail(403, "your IAM account is disabled or is not a person's, so it links no GitHub account")
		}
		console.error('IAM did not answer a GitHub account link call')
		fail(503, 'IAM did not answer; try again')
	}
}

/** The caller's own linked account, and whether this installation can link one. */
export async function getGitHubAccountUseCase(c: GitHubAccountContext): Promise<GitHubAccountLinkDto> {
	const principalId = consolePerson(c)
	const available = await availability(c)
	if (c.links === undefined) return dtoOf(null, available)
	const links = c.links
	return dtoOf(await iamCall(() => links.of(principalId)), available)
}

/**
 * Start a link: a one-use state bound to the caller, with the PKCE verifier kept here, and GitHub's authorization page
 * for the earliest connection whose App can prove an account. GitHub returns the person to the console's callback page.
 */
export async function startGitHubAccountLinkUseCase(c: GitHubAccountContext): Promise<StartGitHubAccountLinkResponse> {
	const principalId = consolePerson(c)
	requireLinks(c)
	if (c.consoleOrigin === undefined) fail(503, 'this installation does not say where its console is, so GitHub cannot return there')
	const authorization = (await c.repositories.githubAccounts.listUserAuthorizations())[0]
	if (authorization === undefined) {
		fail(409, "no GitHub source connection links accounts yet: its administrator stores the App's client secret first")
	}
	const state = randomToken(STATE_BYTES, c.randomBytes)
	const pkce = await createPkcePair(c.randomBytes)
	await c.repositories.githubAccounts.createState({
		state_hash: await sha256(state),
		principal_id: principalId,
		connection_id: authorization.connection_id,
		code_verifier: pkce.verifier,
		expires_at: nowOf(c) + LINK_STATE_TTL_SECONDS,
	})
	return {
		url: gitHubUserAuthorizationUrl({
			clientId: authorization.client_id,
			redirectUri: gitHubAccountCallbackUrl(c.consoleOrigin),
			state,
			codeChallenge: pkce.challenge,
		}),
	}
}

/**
 * Finish a link from the callback page: the state is consumed first, and holds only for the person whose session started
 * it, before its deadline. Control exchanges the code with the App's client secret and the verifier, reads the account
 * with the token, revokes the token and writes the link to IAM. An organization or a bot account is refused.
 */
export async function completeGitHubAccountLinkUseCase(
	c: GitHubAccountContext,
	input: CompleteGitHubAccountLinkInput,
): Promise<GitHubAccountLinkDto> {
	const principalId = consolePerson(c)
	const links = requireLinks(c)
	if (c.consoleOrigin === undefined) fail(503, 'this installation does not say where its console is, so GitHub cannot return there')
	const started = await c.repositories.githubAccounts.consumeState(await sha256(input.state))
	if (started === null || started.expires_at <= nowOf(c)) {
		fail(409, 'this link was not started here, or it expired or was used already; start it again')
	}
	if (started.principal_id !== principalId) fail(403, 'this link was started by another person; start your own')
	const authorization = await c.repositories.githubAccounts.getUserAuthorization(started.connection_id)
	if (authorization === null) fail(409, 'the GitHub connection this link started with no longer links accounts; start it again')
	const clientSecret = await readClientSecret(c, authorization)
	const github = c.github ?? githubUserAuthorization
	const account = await provedAccount(github, {
		clientId: authorization.client_id,
		clientSecret,
		code: input.code,
		redirectUri: gitHubAccountCallbackUrl(c.consoleOrigin),
		codeVerifier: started.code_verifier,
	})
	const linked = await iamCall(() => links.link({ principalId, githubUserId: account.id, login: account.login }))
	return dtoOf(linked, true)
}

/** Remove the caller's own link; a person without one gets the same answer. */
export async function unlinkGitHubAccountUseCase(c: GitHubAccountContext): Promise<GitHubAccountLinkDto> {
	const principalId = consolePerson(c)
	const links = requireLinks(c)
	await iamCall(() => links.unlink(principalId))
	return dtoOf(null, await availability(c))
}

async function readClientSecret(c: GitHubAccountContext, authorization: GitHubUserAuthorizationRow): Promise<string> {
	try {
		return await (await c.vault()).getSecretForPurpose(authorization.secret_ref, {
			scope: 'platform',
			label: githubUserAuthorizationSecretLabel(authorization.connection_id),
		})
	} catch {
		console.error("a GitHub connection's client secret could not be read from the vault")
		fail(503, "the GitHub App's client secret cannot be read; its administrator stores it again")
	}
}

/** Exchange the code, read the account, revoke the token (best effort). Never logs the code, the secret or the token. */
async function provedAccount(
	github: GitHubUserAuthorization,
	input: { clientId: string; clientSecret: string; code: string; redirectUri: string; codeVerifier: string },
): Promise<{ readonly id: number; readonly login: string }> {
	let token: string
	try {
		token = await github.exchange(input, { timeoutMs: GITHUB_TIMEOUT_MS })
	} catch (error) {
		if (error instanceof GitHubUserAuthorizationError && error.code === 'code_rejected') {
			fail(409, 'GitHub did not accept the authorization; start the link again')
		}
		if (error instanceof GitHubUserAuthorizationError && error.code === 'client_rejected') {
			fail(409, "GitHub refused the App's client secret; its administrator stores the current one")
		}
		fail(502, 'GitHub did not answer the authorization; try again')
	}
	let user: Awaited<ReturnType<GitHubUserAuthorization['readUser']>>
	try {
		user = await github.readUser(token, { timeoutMs: GITHUB_TIMEOUT_MS })
	} catch {
		fail(502, 'GitHub did not answer who signed in; try again')
	} finally {
		await github.revoke({ clientId: input.clientId, clientSecret: input.clientSecret, token }, { timeoutMs: GITHUB_TIMEOUT_MS }).catch(() => {
			console.warn('a GitHub user token Control no longer needs was not revoked; it expires by itself')
		})
	}
	if (user.type !== 'User') fail(409, 'only a personal GitHub account is linked, never a bot or an organization')
	return { id: user.id, login: user.login }
}

export interface SetGitHubUserAuthorizationContext {
	readonly repositories: Pick<ControlRepositories, 'githubAccounts' | 'githubConnections'>
	readonly auth: AuthContext
	readonly admission: ConsoleAdmission
	readonly source: SourceConnectionPort
	readonly vault: () => Promise<Vault>
}

const CLIENT_SECRET_PATTERN = /^[A-Za-z0-9]{20,255}$/

/**
 * Store a connected App's client secret, which its owner generates in the App's settings: a person in the console who
 * manages source connections. Control reads the App's client id from GitHub with the App's own key, so the pair cannot
 * name another App, and seals the secret in the vault under the connection's purpose.
 */
export async function setGitHubUserAuthorizationUseCase(
	c: SetGitHubUserAuthorizationContext,
	input: SetGitHubUserAuthorizationInput,
): Promise<{ readonly ok: true }> {
	const principal = c.auth.principal
	if (principal === null || !c.auth.can(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE) || !isConsolePerson(c.auth, c.admission)) {
		fail(403, "only a person in the console who manages source connections stores an App's client secret")
	}
	if (!CLIENT_SECRET_PATTERN.test(input.clientSecret)) fail(400, "that is not a GitHub App client secret; copy it from the App's settings")
	const connection = await c.repositories.githubConnections.getConnectionById(input.connectionId)
	if (connection === null) fail(404, 'source connection not found')
	let clientId: string | undefined
	try {
		const identity = await c.source.verifyApp({
			credentialRef: connection.appCredentialRef,
			connectionId: connection.connectionId,
			signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
		})
		clientId = identity.clientId
	} catch (error) {
		if (error instanceof SourceRateLimited) fail(503, 'GitHub rate-limited the read of the App; try again once it resets')
		if (error instanceof SourceFailure) fail(409, `the App could not be read with its key (${error.code}); reconcile the connection first`)
		throw error
	}
	if (clientId === undefined) fail(502, "GitHub did not name the App's client id")
	const label = githubUserAuthorizationSecretLabel(connection.connectionId)
	const vault = await c.vault()
	const held = await c.repositories.githubAccounts.getUserAuthorization(connection.connectionId)
	let secretRef: string
	if (held === null) {
		secretRef = await vault.putSecret('platform', label, input.clientSecret)
	} else {
		// The ref the row holds is followed only under the connection's own purpose, as every vault follow is.
		await vault.getSecretForPurpose(held.secret_ref, { scope: 'platform', label })
		await vault.rotate(held.secret_ref, input.clientSecret)
		secretRef = held.secret_ref
	}
	await c.repositories.githubAccounts.putUserAuthorization({
		connection_id: connection.connectionId,
		client_id: clientId,
		secret_ref: secretRef,
		set_by: principal.id,
	})
	await c.auth.audit({
		action: CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE,
		resourceType: 'source_connection',
		resourceId: connection.connectionId,
		metadata: { change: 'user-authorization', clientId },
	})
	return { ok: true }
}
