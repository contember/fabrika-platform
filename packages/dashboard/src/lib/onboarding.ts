import type { DeploymentNamespaceHostDto, OnboardingConnectionRepositoriesDto, OnboardingRepositoryDto } from './api'
import type { FormProvider } from './provider-registration'

/** The repository a registration starts from: picked from a connection's list, or pasted. */
export interface PickedRepository {
	readonly owner: string
	readonly name: string
	readonly repoUrl: string
	/** GitHub's default branch, when the listing named it; a pasted repository has none until it is inspected. */
	readonly defaultBranch: string | null
	/** A connected GitHub App of the owner covers it, so registration binds that connection. */
	readonly connected: boolean
}

/**
 * An application id from a repository name: lowercased, each run of other characters a dash, no dash at either end,
 * and a numeric suffix when the id is taken.
 */
export function deriveAppId(repositoryName: string, taken: ReadonlySet<string>): string {
	const base = repositoryName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app'
	if (!taken.has(base)) return base
	for (let suffix = 2;; suffix++) {
		const candidate = `${base}-${suffix}`
		if (!taken.has(candidate)) return candidate
	}
}

/** `owner/name` of a github.com repository URL (`https://github.com/<owner>/<name>[.git][/]`), or `null`. */
export function parseGitHubRepository(url: string): { readonly owner: string; readonly name: string } | null {
	const match = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(url.trim())
	if (match === null) return null
	const [, owner, name] = match
	if (owner === undefined || name === undefined || name === '.' || name === '..') return null
	return { owner, name }
}

/** A pasted repository binds its owner's connection when there is one, and is an anonymous public source otherwise. */
export function pastedRepository(url: string, connections: readonly OnboardingConnectionRepositoriesDto[]): PickedRepository | null {
	const parsed = parseGitHubRepository(url)
	if (parsed === null) return null
	const owner = parsed.owner.toLowerCase()
	const listed = connections.flatMap((connection) => connection.repositories).find((repository) =>
		repository.owner.toLowerCase() === owner && repository.name.toLowerCase() === parsed.name.toLowerCase()
	)
	if (listed !== undefined) return listedRepository(listed)
	return {
		...parsed,
		repoUrl: `https://github.com/${parsed.owner}/${parsed.name}`,
		defaultBranch: null,
		connected: connections.some((connection) => connection.owner.toLowerCase() === owner),
	}
}

export function listedRepository(repository: OnboardingRepositoryDto): PickedRepository {
	return { owner: repository.owner, name: repository.name, repoUrl: repository.repoUrl, defaultBranch: repository.defaultBranch, connected: true }
}

/** The connections with only the repositories whose `owner/name` holds the query; a connection with none left is dropped. */
export function filterRepositories(
	connections: readonly OnboardingConnectionRepositoriesDto[],
	query: string,
): OnboardingConnectionRepositoriesDto[] {
	const q = query.trim().toLowerCase()
	if (q === '') return [...connections]
	return connections
		.map((connection) => ({
			...connection,
			repositories: connection.repositories.filter((repository) => `${repository.owner}/${repository.name}`.toLowerCase().includes(q)),
		}))
		.filter((connection) => connection.repositories.length > 0)
}

/** The ref a push to which deploys the environment: the override, else the branch; nothing when deploy on push is off. */
export function triggerRefFor(deployOnPush: boolean, branch: string | null, override: string): string | null {
	if (!deployOnPush) return null
	const ref = override.trim() === '' ? (branch ?? '').trim() : override.trim()
	if (ref === '') return null
	return ref.startsWith('refs/') ? ref : `refs/heads/${ref}`
}

/**
 * The origin Operations and IAM's sign-in return to: the override, else `https://<domain>` where the environment is
 * served at that host — on Cloudflare always, on Zerops only when its namespace lists the host (as `fabrika app register`
 * decides).
 */
export function publicOriginFor(
	provider: FormProvider,
	domain: string,
	override: string,
	namespaceHosts: readonly DeploymentNamespaceHostDto[] | undefined,
): string | null {
	if (override.trim() !== '') return override.trim()
	const host = domain.trim()
	if (host === '') return null
	if (provider === 'zerops' && !(namespaceHosts ?? []).some((entry) => entry.host === host)) return null
	return `https://${host}`
}

export interface RegisterCommandInput {
	readonly controlOrigin: string
	readonly appId: string
	readonly repoUrl: string
	readonly env: string
	readonly namespaceId: string
	readonly domain: string
	readonly publicOrigin: string
	/** As the form holds it: a branch or a full ref; empty for no trigger. */
	readonly triggerRef: string | null
	readonly connected: boolean
}

/**
 * The `fabrika app register` command a checkout of the repository runs to build the manifest and register it. Only
 * what the person set is passed; the command derives the rest as the form does.
 */
export function registerCommand(input: RegisterCommandInput): string {
	const flags: [string, string][] = [
		['url', input.controlOrigin],
		['env', input.env.trim()],
		['app', input.appId.trim()],
		['repo', input.repoUrl],
	]
	if (input.namespaceId !== '') flags.push(['namespace', input.namespaceId])
	if (input.domain.trim() !== '') flags.push(['domain', input.domain.trim()])
	if (input.publicOrigin.trim() !== '') flags.push(['public-origin', input.publicOrigin.trim()])
	if (input.triggerRef !== null) flags.push(['trigger-ref', input.triggerRef])
	if (!input.connected) flags.push(['installation-id', 'none'])
	return ['fabrika app register', ...flags.map(([flag, value]) => shellWord(`--${flag}=${value}`))].join(' ')
}

/** One shell word: as it is when it holds only safe characters, single-quoted otherwise. */
function shellWord(value: string): string {
	return /^[A-Za-z0-9_\-./:=@,+]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}
