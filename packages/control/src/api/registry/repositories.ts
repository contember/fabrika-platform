import type {
	InspectOnboardingRepositoryRequest,
	OnboardingConnectionRepositoriesDto,
	OnboardingRepositoriesResponse,
	OnboardingRepositoryInspectionDto,
} from '@fabrika/control-contract'
import type { GitHubSourceConnection } from '../../github/connections/model'
import { ownerConnection } from '../../github/connections/owner-source'
import type { SourceConnectionPort } from '../../github/connections/port'
import { SourceFailure } from '../../github/source/failure'
import { normalizeRepoUrl } from '../../github/triggers/push-event'
import { fail } from '../domain'
import { newAppDefaultBranch, sourceRefusal } from './apps'
import type { RegistryUseCaseContext } from './context'

const CONFIG_FILE = 'fabrika.config.ts'
const CONNECTION_PAGE_SIZE = 100

export interface OnboardingRepositoriesContext extends RegistryUseCaseContext {
	readonly source: SourceConnectionPort
}

/**
 * Every repository the installations of the connected GitHub Apps can read, per connection. One installation GitHub
 * does not list is reported on its own entry and never fails the others.
 */
export async function listOnboardingRepositoriesUseCase(c: OnboardingRepositoriesContext): Promise<OnboardingRepositoriesResponse> {
	const connections: GitHubSourceConnection[] = []
	const unreadable: string[] = []
	for (let cursor: string | undefined;;) {
		const page = await c.repositories.githubConnections.listConnections({ limit: CONNECTION_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) })
		connections.push(...page.items)
		unreadable.push(...page.unreadable)
		if (page.nextCursor === null) break
		cursor = page.nextCursor
	}
	const registered = new Map<string, string[]>()
	for (const app of await c.repositories.registry.listApps()) {
		const key = app.repo_url.toLowerCase()
		registered.set(key, [...(registered.get(key) ?? []), app.id].sort())
	}
	const listed = await Promise.all(connections.map((connection) => connectionRepositories(c, connection, registered)))
	// A connection whose stored state cannot be read lists nothing, and says so: silently dropping it would offer a new setup.
	const broken = unreadable.map((connectionId) => ({
		connectionId,
		owner: `connection ${connectionId}`,
		repositories: [],
		truncated: false,
		error: 'Control cannot read this connection: repair it in Settings → Source',
	}))
	// The store's order (connection id), with each unreadable connection in its place.
	return { connections: [...listed, ...broken].sort((a, b) => a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0) }
}

async function connectionRepositories(
	c: OnboardingRepositoriesContext,
	connection: GitHubSourceConnection,
	registered: ReadonlyMap<string, readonly string[]>,
): Promise<OnboardingConnectionRepositoriesDto> {
	const entry = { connectionId: connection.connectionId, owner: connection.installationAccountLogin }
	if (connection.installationState !== 'active') {
		return { ...entry, repositories: [], truncated: false, error: INSTALLATION_STATE_FAILURES[connection.installationState] }
	}
	try {
		const listed = await c.source.listRepositories({
			credentialRef: connection.appCredentialRef,
			connectionId: connection.connectionId,
			installationId: connection.installationId,
			accountLogin: connection.installationAccountLogin,
			signal: c.signal,
		})
		const repositories = listed.repositories.map((repository) => {
			const repoUrl = `https://github.com/${repository.owner}/${repository.name}`
			return {
				owner: repository.owner,
				name: repository.name,
				repoUrl,
				private: repository.private,
				archived: repository.archived,
				defaultBranch: repository.defaultBranch,
				appIds: registered.get(normalizeRepoUrl(repoUrl).toLowerCase()) ?? [],
			}
		}).sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name))
		return { ...entry, repositories, truncated: listed.truncated, error: null }
	} catch (cause) {
		if (c.signal.aborted) throw cause
		return { ...entry, repositories: [], truncated: false, error: listingFailure(cause) }
	}
}

/** GitHub told Control the installation is gone or suspended, so asking it for repositories would only fail. */
const INSTALLATION_STATE_FAILURES = {
	suspended: 'GitHub reports this installation suspended: unsuspend the App on GitHub, then reconcile the connection in Settings → Source',
	deleted:
		'The App was uninstalled from this account: remove the connection in Settings → Source and connect the account again (refused while an application is bound to it)',
} as const

function listingFailure(cause: unknown): string {
	if (cause instanceof SourceFailure && cause.code === 'rate_limited') return 'GitHub is rate-limiting this installation; retry in a minute'
	if (cause instanceof SourceFailure && cause.code === 'credentials_invalid') {
		return "GitHub refused this connection's App key or installation: reconcile the connection in Settings → Source"
	}
	return 'GitHub did not list the repositories of this installation; retry'
}

/**
 * What registration derives from a repository: its default branch and the paths of its fabrika config modules, read
 * through the owner's connection at the head of that branch. Nothing is evaluated.
 */
export async function inspectOnboardingRepositoryUseCase(
	c: RegistryUseCaseContext,
	input: InspectOnboardingRepositoryRequest,
): Promise<OnboardingRepositoryInspectionDto> {
	const commits = c.commits
	if (commits === undefined) fail(503, 'Control has no source reader to inspect the repository with')
	const repoUrl = normalizeRepoUrl(`https://github.com/${input.owner}/${input.name}`)
	const binding = await ownerConnection(c.repositories.githubConnections, input.owner)
	if (binding === null) fail(409, `${input.owner} has no GitHub source connection: connect its GitHub App in Settings → Source`)
	const defaultBranch = await newAppDefaultBranch(c, undefined, repoUrl, {
		githubConnectionId: binding.connectionId,
		githubInstallationId: binding.installationId,
	})
	let paths: ReadonlySet<string>
	try {
		paths = await commits.branchPaths({ repoUrl, branch: defaultBranch, sourceBinding: binding, signal: c.signal })
	} catch (cause) {
		if (!(cause instanceof SourceFailure)) throw cause
		if (cause.code === 'ref_not_found') fail(409, `the default branch ${defaultBranch} of ${repoUrl} has no commit to inspect`)
		// A tree past the reader's bounds stays past them on a retry.
		if (cause.code === 'archive_rejected') fail(409, `${repoUrl} is too large to inspect: name its config path instead`)
		const refusal = sourceRefusal(cause, repoUrl)
		fail(refusal === null ? 502 : 409, refusal ?? `could not read ${repoUrl} from GitHub (${cause.code}); retry`)
	}
	return { owner: input.owner, name: input.name, defaultBranch, configPaths: configPaths(paths) }
}

/** The root's config module first, then by depth and path; a vendored copy under `node_modules` is no application's. */
function configPaths(paths: ReadonlySet<string>): string[] {
	return [...paths]
		.filter((path) => (path === CONFIG_FILE || path.endsWith(`/${CONFIG_FILE}`)) && !path.split('/').includes('node_modules'))
		.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
}
