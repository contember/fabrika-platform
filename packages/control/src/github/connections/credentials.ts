import {
	GitHubAppClient,
	type GitHubAppFetch,
	type GitHubAppIdentity,
	type GitHubAppInstallation,
	type GitHubAppWebhookConfig,
	type GitHubAppWebhookUpdate,
	type GitHubInstallationRepositories,
	type GitHubInstallationToken,
	type GitHubRepositoryTokenRequest,
	GitHubRequestError,
} from '@fabrika/github-app'
import { z } from 'zod'
import type { Env } from '../../env'
import { vault as openVault } from '../../services'
import type { Vault } from '../../vault'
import { cancelled, SourceFailure } from '../source/failure'
import type { SourcePrivateBinding, SourceRepository } from '../source/types'
import { anonymousSourceRefusal, ownerConnection } from './owner-source'
import { githubAppCredentialSecretLabel } from './secrets'

const MAX_APP_CREDENTIAL_BYTES = 72 * 1024
const MAX_PRIVATE_KEY_LENGTH = 64 * 1024

/** A connection's GitHub App id and private key, held only in Control's vault (ADR-0029). */
export interface GitHubAppCredential {
	readonly appId: string
	readonly privateKeyPem: string
}

const appCredentialSchema = z.object({
	appId: z.string().regex(/^[1-9][0-9]{0,31}$/),
	privateKeyPem: z.string().min(1).max(MAX_PRIVATE_KEY_LENGTH),
}).strict()

/** Canonical JSON: fixed key order, so the stored value has exactly one spelling. */
export function encodeGitHubAppCredential(credential: GitHubAppCredential): string {
	const parsed = appCredentialSchema.safeParse(credential)
	if (!parsed.success) throw new Error('GitHub App credential is invalid')
	const encoded = JSON.stringify({ appId: parsed.data.appId, privateKeyPem: parsed.data.privateKeyPem })
	if (new TextEncoder().encode(encoded).byteLength > MAX_APP_CREDENTIAL_BYTES) throw new Error('GitHub App credential is invalid')
	return encoded
}

/** Never echoes the value: a parse diagnostic would carry key material. */
export function decodeGitHubAppCredential(value: string): GitHubAppCredential {
	if (new TextEncoder().encode(value).byteLength > MAX_APP_CREDENTIAL_BYTES) throw new Error('GitHub App credential is invalid')
	let json: unknown
	try {
		json = JSON.parse(value)
	} catch {
		throw new Error('GitHub App credential is invalid')
	}
	const parsed = appCredentialSchema.safeParse(json)
	if (!parsed.success) throw new Error('GitHub App credential is invalid')
	return parsed.data
}

/** Decrypt one connection's App credential under the exact purpose it was sealed with. */
export async function readGitHubAppCredential(vault: Vault, credentialRef: string, connectionId: string): Promise<GitHubAppCredential> {
	const value = await vault.getSecretForPurpose(credentialRef, { scope: 'platform', label: githubAppCredentialSecretLabel(connectionId) })
	return decodeGitHubAppCredential(value)
}

/** The part of the GitHub App client that source handling uses. */
export interface SourceGitHubClient {
	getAuthenticatedApp(signal?: AbortSignal): Promise<GitHubAppIdentity>
	getWebhookConfig(signal?: AbortSignal): Promise<GitHubAppWebhookConfig>
	updateWebhookConfig(input: GitHubAppWebhookUpdate): Promise<GitHubAppWebhookConfig>
	resolveOrganizationInstallation(organization: string, signal?: AbortSignal): Promise<GitHubAppInstallation | null>
	resolveUserInstallation(user: string, signal?: AbortSignal): Promise<GitHubAppInstallation | null>
	resolveRepositoryInstallation(owner: string, repository: string, signal?: AbortSignal): Promise<GitHubAppInstallation | null>
	getInstallation(installationId: number, accountLogin: string, signal?: AbortSignal): Promise<GitHubAppInstallation | null>
	mintRepositoryToken(input: GitHubRepositoryTokenRequest): Promise<GitHubInstallationToken>
	listInstallationRepositories(installationId: number, accountLogin: string, signal?: AbortSignal): Promise<GitHubInstallationRepositories>
}

export type SourceGitHubClientFactory = (credential: GitHubAppCredential) => Promise<SourceGitHubClient>

/**
 * Production always talks to `api.github.com`; only the transport is injectable. `publicAppAttempts` is for a Worker,
 * whose anonymous reads leave from a cloud's shared egress (see `GitHubAppClientConfig`).
 */
export function gitHubAppClientFactory(fetch?: GitHubAppFetch, publicAppAttempts?: number): SourceGitHubClientFactory {
	return (credential) =>
		GitHubAppClient.create({
			appId: credential.appId,
			privateKeyPem: credential.privateKeyPem,
			...(fetch === undefined ? {} : { fetch }),
			...(publicAppAttempts === undefined ? {} : { publicAppAttempts }),
		})
}

export interface GitHubSourceCredentialRequest extends SourcePrivateBinding {
	readonly repository: SourceRepository
	readonly signal: AbortSignal
}

export interface GitHubSourceOwnerRequest {
	readonly repository: SourceRepository
	readonly signal: AbortSignal
}

export interface GitHubSourceCredentials {
	/** A repository-scoped installation token from exactly the bound connection; a failure fails the read. */
	repositoryToken(input: GitHubSourceCredentialRequest): Promise<string>
	/**
	 * For a read no binding names: a repository-scoped token from the connection of the account that owns the
	 * repository, when that connection's installation can read it. `undefined` leaves the read anonymous; with
	 * `anonymous: 'refused'` there is no anonymous read, and the failure is thrown instead.
	 */
	ownerConnectionToken(input: GitHubSourceOwnerRequest): Promise<string | undefined>
}

export interface VaultGitHubCredentialsOptions {
	readonly createClient?: SourceGitHubClientFactory
	/** The provider's `ProviderSourceCapabilities.anonymous`: `refused` turns every anonymous fallback into a failure. */
	readonly anonymous?: 'refused'
}

/**
 * The vault-held App credential of exactly the connection a binding names. The connection must own the
 * repository; a mismatch never falls back to another connection (ADR-0029).
 */
export async function readBoundAppCredential(
	env: Env,
	binding: SourcePrivateBinding,
	repository: SourceRepository,
): Promise<{ readonly installationId: number; readonly credential: GitHubAppCredential }> {
	const connection = await env.REPOSITORIES.githubConnections.getConnectionByBinding(binding.connectionId, binding.installationId)
	if (connection === null || connection.installationAccountLogin.toLowerCase() !== repository.owner.toLowerCase()) {
		throw new SourceFailure('installation_not_found', 'credentials')
	}
	try {
		const credential = await readGitHubAppCredential(await openVault(env), connection.appCredentialRef, connection.connectionId)
		if (credential.appId !== connection.appId) throw new Error('GitHub App credential does not match its connection')
		return { installationId: connection.installationId, credential }
	} catch {
		throw new SourceFailure('credentials_invalid', 'credentials')
	}
}

/** Reads the vault on every operation; there is no in-memory key cache to go stale or leak. */
export function vaultGitHubCredentials(env: Env, options: VaultGitHubCredentialsOptions = {}): GitHubSourceCredentials {
	const createClient = options.createClient ?? gitHubAppClientFactory()
	const credentials: GitHubSourceCredentials = {
		/**
		 * Minting a token scoped to the repository is the access check: GitHub refuses one for a repository the
		 * installation does not cover. It grants nothing a registrant could not take by binding the same connection.
		 */
		async ownerConnectionToken(input) {
			const { owner, name } = input.repository
			const refused = options.anonymous === 'refused'
			let binding: SourcePrivateBinding | null
			try {
				binding = await ownerConnection(env.REPOSITORIES.githubConnections, owner)
			} catch {
				if (refused) throw new SourceFailure('internal', 'credentials')
				return undefined
			}
			if (binding === null) {
				if (refused) throw new SourceFailure('connection_required', 'credentials', anonymousSourceRefusal(`github.com/${owner}/${name}`))
				return undefined
			}
			try {
				return await credentials.repositoryToken({ ...binding, repository: input.repository, signal: input.signal })
			} catch (error) {
				if (input.signal.aborted || (error instanceof SourceFailure && error.code === 'cancelled')) throw cancelled('credentials')
				if (refused) throw error
				console.warn(`GitHub connection ${binding.connectionId} cannot read ${owner}/${name}; reading it anonymously`)
				return undefined
			}
		},
		async repositoryToken(input) {
			const { installationId, credential } = await readBoundAppCredential(env, input, input.repository)
			let client: SourceGitHubClient
			try {
				client = await createClient(credential)
			} catch {
				throw new SourceFailure('credentials_invalid', 'credentials')
			}
			try {
				const token = await client.mintRepositoryToken({
					installationId,
					owner: input.repository.owner,
					repository: input.repository.name,
					signal: input.signal,
				})
				return token.token
			} catch (error) {
				if (input.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw cancelled('credentials')
				// GitHub answers 422 to a token for a repository the installation does not include, or a permission it lacks.
				if (error instanceof GitHubRequestError && error.status === 422) {
					const { owner, name } = input.repository
					throw new SourceFailure(
						'installation_not_found',
						'credentials',
						`the GitHub App installation of ${owner} does not include ${owner}/${name}, or does not grant it Contents read: `
							+ 'add the repository to that installation on GitHub, or accept the permission',
					)
				}
				throw new SourceFailure('internal', 'credentials')
			}
		},
	}
	return credentials
}
