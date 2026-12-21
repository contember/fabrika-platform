import {
	gitHubAccountCallbackUrl,
	type GitHubSourceAppEvent,
	type GitHubSourceConnectionAppDto,
	type GitHubSourceConnectionConnectedDto,
	type GitHubSourceConnectionListInput,
	type GitHubSourceConnectionListItemDto,
	type GitHubSourceConnectionListResponse,
	type GitHubSourceConnectionRepairRequiredDto,
	type GitHubSourceConnectionSetupPendingDto,
	type GitHubSourceConnectionWorkflowDto,
	type GitHubSourceOwnerType,
} from '@fabrika/control-contract'
import { controlPublicOrigin } from '../../iam'
import { requireHuman, type SourceConnectionWorkflowDeps } from './context'
import { SourceConnectionWorkflowError } from './errors'
import {
	type GitHubSetupAttempt,
	type GitHubSetupErrorCode,
	type GitHubSetupPhase,
	type GitHubSourceConnection,
	type GitHubSourceConnectionPage,
} from './model'

export async function sourceConnectionList(
	deps: SourceConnectionWorkflowDeps,
	input: GitHubSourceConnectionListInput,
): Promise<GitHubSourceConnectionListResponse> {
	requireHuman(deps.auth)
	const [page, workflow] = await Promise.all([
		deps.env.REPOSITORIES.githubConnections.listConnections(input),
		deps.env.REPOSITORIES.githubConnections.getWorkflowAttempt(),
	])
	const publishedWorkflowConnection = workflow === null
		? null
		: await deps.env.REPOSITORIES.githubConnections.getConnectionById(workflow.id)
	let projectedWorkflow: GitHubSourceConnectionWorkflowDto | null = workflow === null || publishedWorkflowConnection !== null
		? null
		: workflowDto(deps.source.provider, workflow)
	if (projectedWorkflow === null) {
		const hasConnections = publishedWorkflowConnection !== null || listsAny(page)
			|| (input.cursor !== undefined && listsAny(await deps.env.REPOSITORIES.githubConnections.listConnections({ limit: 1 })))
		if (!hasConnections) projectedWorkflow = emptySourceStatus(deps)
	}
	const linking = new Set((await deps.env.REPOSITORIES.githubAccounts.listUserAuthorizations()).map((row) => row.connection_id))
	const origin = controlPublicOrigin(deps.env)
	const callbackUrl = origin === undefined ? null : gitHubAccountCallbackUrl(origin)
	const provider = deps.source.provider
	const items: GitHubSourceConnectionListItemDto[] = page.items.map((connection) => {
		const described = listedConnectionDto(provider, connection)
		return described.state === 'connected'
			? { ...described, accountLinking: { enabled: linking.has(connection.connectionId), callbackUrl } }
			: described
	})
	for (const connectionId of page.unreadable) items.push(storedStateInvalid(provider, connectionId))
	// The page's order (connection id), with each unreadable row back in its place.
	items.sort((a, b) => a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0)
	return {
		items,
		nextCursor: page.nextCursor,
		workflow: projectedWorkflow,
	}
}

function listsAny(page: GitHubSourceConnectionPage): boolean {
	return page.items.length > 0 || page.unreadable.length > 0
}

/** One connection the list cannot describe answers as its own repair entry, never as a failed list. */
function listedConnectionDto(provider: string, connection: GitHubSourceConnection): GitHubSourceConnectionListItemDto {
	try {
		return connectionDto(provider, connection)
	} catch (error) {
		if (!(error instanceof SourceConnectionWorkflowError)) throw error
		console.warn(`GitHub connection ${connection.connectionId}: stored state cannot be described`)
		return storedStateInvalid(provider, connection.connectionId)
	}
}

function storedStateInvalid(provider: string, connectionId: string): GitHubSourceConnectionRepairRequiredDto {
	return { provider, kind: 'github-app', state: 'repair-required', connectionId, reason: 'stored-state-invalid' }
}

function emptySourceStatus(deps: SourceConnectionWorkflowDeps): GitHubSourceConnectionWorkflowDto {
	return baseStatus(deps.source.provider, deps.env.FABRIKA_CONTROL_VAULT_KEY === undefined ? 'unavailable' : 'anonymous')
}

export const MANIFEST_PATH = '/api/source/github/manifest'

/** The App's setup URL; GitHub sends the installer here after an install or an installation update. */
export const SETUP_PATH = '/api/source/github/setup'

/**
 * The handoff link an administrator gives the GitHub account's owner: `<path>/<connectionId>#<token>`. The owner's browser
 * has no console session, so this route and the two below authenticate by the attempt's own secrets, not by a caller.
 */
export const HANDOFF_PATH = '/api/source/github/handoff'

/** The manifest's redirect URL when the page was opened through a handoff link. */
export const HANDOFF_CALLBACK_PATH = '/api/source/github/handoff-callback'

/** The App's setup URL when the manifest was posted through a handoff link. */
export const HANDOFF_SETUP_PATH = '/api/source/github/handoff-setup'

/** GitHub's installation page of a verified App, whose `htmlUrl` is `https://github.com/apps/<slug>`. */
export function installationUrl(appHtmlUrl: string): string {
	return `${appHtmlUrl}/installations/new`
}

export function workflowDto(provider: string, attempt: GitHubSetupAttempt): GitHubSourceConnectionWorkflowDto {
	if (attempt.status === 'repair_required') {
		const app = attemptAppDto(attempt)
		return {
			provider,
			kind: 'github-app',
			state: 'repair-required',
			connectionId: attempt.id,
			reason: repairReason(attempt.lastErrorCode),
			...(app === null ? {} : { app }),
		}
	}
	if (attempt.status !== 'active') throw new SourceConnectionWorkflowError(500)
	if (attempt.phase === 'installation_required') {
		const app = attemptAppDto(attempt)
		if (app === null || attempt.appHtmlUrl === null) throw new SourceConnectionWorkflowError(500)
		return {
			provider,
			kind: 'github-app',
			state: 'installation-required',
			connectionId: attempt.id,
			app,
			installationUrl: installationUrl(attempt.appHtmlUrl),
		}
	}
	if (attempt.phase === 'connected') throw new SourceConnectionWorkflowError(500)
	{
		const pending: GitHubSourceConnectionSetupPendingDto = {
			provider,
			kind: 'github-app',
			state: 'setup-pending',
			connectionId: attempt.id,
			phase: publicPhase(attempt.phase),
		}
		if (attempt.phase !== 'awaiting_manifest_callback') return pending
		return {
			...pending,
			continuePath: `${MANIFEST_PATH}/${encodeURIComponent(attempt.id)}`,
			...(attempt.handoffTokenHash === null ? {} : { handoff: { expiresAt: attempt.expiresAt } }),
		}
	}
}

export function connectionDto(provider: string, connection: GitHubSourceConnection): GitHubSourceConnectionConnectedDto {
	return {
		provider,
		kind: 'github-app',
		state: 'connected',
		connectionId: connection.connectionId,
		app: appDto(connection),
		installation: {
			id: connection.installationId,
			accountLogin: connection.installationAccountLogin,
			repositorySelection: connection.installationSelection,
			verifiedRepositories: connection.verifiedRepositories.map(splitRepository),
			state: connection.installationState,
		},
		checkRuns: connection.checkRuns,
	}
}

function baseStatus(provider: string, state: 'anonymous' | 'unavailable'): GitHubSourceConnectionWorkflowDto {
	return { provider, kind: 'github-app', state }
}

function attemptAppDto(attempt: GitHubSetupAttempt): GitHubSourceConnectionAppDto | null {
	if (attempt.appId === null || attempt.appSlug === null || attempt.appHtmlUrl === null) return null
	return appDto({
		appId: attempt.appId,
		appSlug: attempt.appSlug,
		appHtmlUrl: attempt.appHtmlUrl,
		appPublic: attempt.desiredPublic,
		appOwner: attempt.desiredOwner,
		appOwnerType: attempt.desiredOwnerType,
		appEvents: attempt.appEvents,
		appChecks: attempt.appChecks,
	})
}

function appDto(state: {
	readonly appId: string
	readonly appSlug: string
	readonly appHtmlUrl: string
	readonly appPublic: boolean
	readonly appOwner: string
	readonly appOwnerType: GitHubSourceOwnerType
	readonly appEvents: readonly GitHubSourceAppEvent[]
	readonly appChecks: boolean
}): GitHubSourceConnectionAppDto {
	const id = Number(state.appId)
	if (!Number.isSafeInteger(id) || id <= 0) throw new SourceConnectionWorkflowError(500)
	return {
		id,
		slug: state.appSlug,
		htmlUrl: state.appHtmlUrl,
		public: state.appPublic,
		owner: { login: state.appOwner, type: state.appOwnerType },
		permissions: state.appChecks ? { contents: 'read', checks: 'write' } : { contents: 'read' },
		events: state.appEvents,
	}
}

function publicPhase(phase: GitHubSetupPhase): 'starting' | 'awaiting-manifest-callback' | 'persisting' | 'activating' {
	if (phase === 'awaiting_manifest_callback') return 'awaiting-manifest-callback'
	if (phase === 'exchange_claimed') return 'starting'
	if (phase === 'credential_stored') return 'persisting'
	return 'activating'
}

function repairReason(
	error: GitHubSetupErrorCode | null,
): GitHubSourceConnectionRepairRequiredDto['reason'] {
	if (error === 'installation_verification') return 'installation-verification'
	if (error === 'rate_limited') return 'rate-limited'
	if (error === 'credential_activation' || error === 'credential_persistence' || error === 'configuration_conflict') return 'credential-activation'
	return 'interrupted-setup'
}

export function splitRepository(value: string): { readonly owner: string; readonly name: string } {
	const separator = value.indexOf('/')
	if (separator <= 0 || separator === value.length - 1) throw new SourceConnectionWorkflowError(500)
	return { owner: value.slice(0, separator), name: value.slice(separator + 1) }
}
