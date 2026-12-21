import {
	GITHUB_SOURCE_APP_EVENTS,
	type GitHubCheckRunsState,
	type GitHubInstallationState,
	type GitHubSourceAppEvent,
	type GitHubSourceOwnerType,
} from '@fabrika/control-contract'
import { type GitHubAppIdentity, type GitHubAppInstallation, type GitHubInstallationRepositories, GitHubRateLimitError } from '@fabrika/github-app'
import type { Vault } from '../../vault'
import { cancelled, SourceFailure, SourceRateLimited, throwIfAborted } from '../source/failure'
import { readGitHubAppCredential, type SourceGitHubClient, type SourceGitHubClientFactory } from './credentials'

export interface SourceGitHubAppIdentity {
	readonly id: number
	readonly slug: string
	readonly htmlUrl: string
	readonly public: boolean
	readonly owner: { readonly login: string; readonly type: GitHubSourceOwnerType }
	readonly permissions: { readonly contents: 'read'; readonly checks?: 'write' }
	/** In `GITHUB_SOURCE_APP_EVENTS` order, without duplicates; always holds `push`. */
	readonly events: readonly GitHubSourceAppEvent[]
	/** The App's OAuth client id, which its user authorization names; absent when GitHub's answer carried none. */
	readonly clientId?: string
}

export type SourceInstallationScope =
	/** Every repository of the account that owns the App, an organization or a personal account. */
	| { readonly kind: 'account'; readonly owner: string; readonly ownerType: GitHubSourceOwnerType }
	| { readonly kind: 'repositories'; readonly repositories: readonly { readonly owner: string; readonly name: string }[] }

export type SourceInstallationVerification =
	| { readonly status: 'missing' }
	| {
		readonly status: 'installed'
		readonly installationId: number
		readonly accountLogin: string
		readonly repositorySelection: 'all' | 'selected'
		/** What the installation accepted, which lags the App until its owner accepts a change. */
		readonly checksWrite: boolean
		readonly events: readonly string[]
		/** The account's owner suspended the installation: GitHub mints no token for it. */
		readonly suspended: boolean
	}

/** One connection's vault-held App credential, named by its ref and the connection it was sealed for. */
export interface SourceConnectionCredential {
	readonly credentialRef: string
	readonly connectionId: string
	readonly signal: AbortSignal
}

export interface SourceWebhookConfigurationInput extends SourceConnectionCredential {
	readonly url: string
	readonly secret: string
}

export interface SourceInstallationVerificationInput extends SourceConnectionCredential {
	readonly scope: SourceInstallationScope
}

export interface SourceInstallationReadInput extends SourceConnectionCredential {
	readonly installationId: number
	/** The account that must own the installation. */
	readonly accountLogin: string
}

/** Privileged GitHub App administration for the authenticated setup and recovery workflows. */
export interface SourceConnectionPort {
	readonly provider: string
	verifyApp(input: SourceConnectionCredential): Promise<SourceGitHubAppIdentity>
	/** Applies the webhook and proves URL, JSON content type and TLS verification by readback; GitHub masks the secret. */
	configureWebhook(input: SourceWebhookConfigurationInput): Promise<void>
	verifyInstallations(input: SourceInstallationVerificationInput): Promise<SourceInstallationVerification>
	/** One installation by id, as GitHub holds it now: `missing` once it is gone; a throw when another account owns it. */
	readInstallation(input: SourceInstallationReadInput): Promise<SourceInstallationVerification>
	/** The repositories the installation can read, through a token that holds `metadata: read` only. */
	listRepositories(input: SourceInstallationReadInput): Promise<GitHubInstallationRepositories>
}

export interface SourceConnectionsOptions {
	readonly provider: string
	readonly vault: () => Promise<Vault>
	readonly createClient: SourceGitHubClientFactory
}

export function createSourceConnections(options: SourceConnectionsOptions): SourceConnectionPort {
	const withClient = async <T>(input: SourceConnectionCredential, use: (client: SourceGitHubClient, appId: string) => Promise<T>): Promise<T> => {
		throwIfAborted(input.signal, 'credentials')
		let client: SourceGitHubClient
		let appId: string
		try {
			const credential = await readGitHubAppCredential(await options.vault(), input.credentialRef, input.connectionId)
			appId = credential.appId
			client = await options.createClient(credential)
		} catch {
			throw new SourceFailure('credentials_invalid', 'credentials')
		}
		try {
			return await use(client, appId)
		} catch (error) {
			throw credentialFailure(error, input.signal)
		}
	}
	return {
		provider: options.provider,
		verifyApp: (input) =>
			withClient(input, async (client, appId) => verifiedIdentity(await abortable(client.getAuthenticatedApp(input.signal), input.signal), appId)),
		configureWebhook: (input) =>
			withClient(input, async (client) => {
				const updated = await abortable(client.updateWebhookConfig({ url: input.url, secret: input.secret, signal: input.signal }), input.signal)
				const verified = await abortable(client.getWebhookConfig(input.signal), input.signal)
				if (
					updated.url !== input.url || updated.contentType !== 'json' || updated.insecureSsl !== '0'
					|| verified.url !== input.url || verified.contentType !== 'json' || verified.insecureSsl !== '0'
				) throw new SourceFailure('credentials_invalid', 'credentials')
			}),
		verifyInstallations: (input) =>
			withClient(input, async (client) => {
				const installation = input.scope.kind === 'repositories'
					? await resolveRepositoryInstallations(client, input.scope.repositories, input.signal)
					: await abortable(
						input.scope.ownerType === 'User'
							? client.resolveUserInstallation(input.scope.owner, input.signal)
							: client.resolveOrganizationInstallation(input.scope.owner, input.signal),
						input.signal,
					)
				return installationVerification(installation)
			}),
		readInstallation: (input) =>
			withClient(
				input,
				async (client) =>
					installationVerification(await abortable(client.getInstallation(input.installationId, input.accountLogin, input.signal), input.signal)),
			),
		listRepositories: (input) =>
			withClient(
				input,
				(client) => abortable(client.listInstallationRepositories(input.installationId, input.accountLogin, input.signal), input.signal),
			),
	}
}

function installationVerification(installation: GitHubAppInstallation | null): SourceInstallationVerification {
	if (installation === null) return { status: 'missing' }
	return {
		status: 'installed',
		installationId: installation.id,
		accountLogin: installation.accountLogin,
		repositorySelection: installation.repositorySelection,
		checksWrite: installation.checksWrite,
		events: installation.events,
		suspended: installation.suspended,
	}
}

/** The installation state a verification read: a missing installation was uninstalled. */
export function verifiedInstallationState(installation: SourceInstallationVerification): GitHubInstallationState {
	if (installation.status === 'missing') return 'deleted'
	return installation.suspended ? 'suspended' : 'active'
}

/**
 * Whether the access check runs on a connection: the App must hold Checks write and `pull_request`, and the
 * installation must have accepted both. A missing installation reads as `off`.
 */
export function checkRunsState(
	app: { readonly appChecks: boolean; readonly appEvents: readonly GitHubSourceAppEvent[] },
	installation: { readonly status: 'missing' } | { readonly status: 'installed'; readonly checksWrite: boolean; readonly events: readonly string[] },
): GitHubCheckRunsState {
	if (!app.appChecks || !app.appEvents.includes('pull_request')) return 'off'
	if (installation.status === 'missing') return 'off'
	return installation.checksWrite && installation.events.includes('pull_request') ? 'on' : 'awaiting_acceptance'
}

/**
 * The App's events in canonical order, or null for a set Control refuses: one without `push`, or with an event Control
 * does not act on (a wider subscription would deliver data nothing here reads).
 */
export function acceptedAppEvents(events: readonly string[]): GitHubSourceAppEvent[] | null {
	if (!events.includes('push')) return null
	const accepted = GITHUB_SOURCE_APP_EVENTS.filter((event) => events.includes(event))
	return events.every((event) => accepted.some((known) => known === event)) ? accepted : null
}

async function resolveRepositoryInstallations(
	client: SourceGitHubClient,
	repositories: readonly { readonly owner: string; readonly name: string }[],
	signal: AbortSignal,
): Promise<GitHubAppInstallation | null> {
	let verified: GitHubAppInstallation | undefined
	for (const repository of repositories) {
		const installation = await abortable(client.resolveRepositoryInstallation(repository.owner, repository.name, signal), signal)
		if (installation === null) return null
		if (
			verified !== undefined
			&& (verified.id !== installation.id || verified.accountLogin.toLowerCase() !== installation.accountLogin.toLowerCase()
				|| verified.repositorySelection !== installation.repositorySelection)
		) throw new SourceFailure('credentials_invalid', 'credentials')
		verified = installation
	}
	return verified ?? null
}

/**
 * The App the vault key authenticates as must be the stored App, subscribed to `push` and at most the events of the
 * access check (`acceptedAppEvents`). Whether its owner is the one the setup asked for is the caller's check: it alone
 * knows which owner that was.
 */
function verifiedIdentity(identity: GitHubAppIdentity, expectedAppId: string): SourceGitHubAppIdentity {
	const events = acceptedAppEvents(identity.events)
	if (String(identity.id) !== expectedAppId || events === null) {
		throw new SourceFailure('credentials_invalid', 'credentials')
	}
	return {
		id: identity.id,
		slug: identity.slug,
		htmlUrl: identity.htmlUrl,
		public: identity.public,
		owner: { login: identity.owner.login, type: identity.owner.type },
		permissions: identity.permissions.checks === 'write' ? { contents: 'read', checks: 'write' } : { contents: 'read' },
		events,
		...(identity.clientId === null ? {} : { clientId: identity.clientId }),
	}
}

/** Settle on cancellation even when a client ignores its signal; GitHub may still finish the call. */
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(new DOMException('The GitHub App request was aborted', 'AbortError'))
	return new Promise((resolve, reject) => {
		const abort = (): void => reject(new DOMException('The GitHub App request was aborted', 'AbortError'))
		signal.addEventListener('abort', abort, { once: true })
		operation.then(
			(value) => {
				signal.removeEventListener('abort', abort)
				resolve(value)
			},
			(error: unknown) => {
				signal.removeEventListener('abort', abort)
				reject(error)
			},
		)
	})
}

function credentialFailure(error: unknown, signal: AbortSignal): SourceFailure {
	if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) return cancelled('credentials')
	if (error instanceof SourceFailure) return error
	if (error instanceof Error && error.name === 'TimeoutError') return new SourceFailure('internal', 'credentials')
	// GitHub's rate limit is no verdict on the credentials: the setup resumes once it passes.
	if (error instanceof GitHubRateLimitError) return new SourceRateLimited('credentials', error.anonymous, error.resetAt)
	return new SourceFailure('credentials_invalid', 'credentials')
}
