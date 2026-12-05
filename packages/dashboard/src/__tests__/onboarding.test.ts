import { describe, expect, test } from 'bun:test'
import type { OnboardingConnectionRepositoriesDto } from '../lib/api'
import {
	deriveAppId,
	filterRepositories,
	parseGitHubRepository,
	pastedRepository,
	publicOriginFor,
	registerCommand,
	triggerRefFor,
} from '../lib/onboarding'

const repository = (owner: string, name: string, appIds: readonly string[] = []) => ({
	owner,
	name,
	repoUrl: `https://github.com/${owner}/${name}`,
	private: true,
	archived: false,
	defaultBranch: 'trunk',
	appIds,
})

const connections: OnboardingConnectionRepositoriesDto[] = [
	{
		connectionId: 'c1',
		owner: 'acme',
		repositories: [repository('acme', 'Store-Front'), repository('acme', 'notes', ['notes'])],
		truncated: false,
		error: null,
	},
	{ connectionId: 'c2', owner: 'jane', repositories: [repository('jane', 'blog')], truncated: false, error: null },
]

describe('onboarding from a repository', () => {
	test('derives an app id from the repository name, without a dash at either end, unique among the taken ones', () => {
		expect(deriveAppId('Store_Front.web', new Set())).toBe('store-front-web')
		expect(deriveAppId('--my..app--', new Set())).toBe('my-app')
		expect(deriveAppId('_.-', new Set())).toBe('app')
		expect(deriveAppId('notes', new Set(['notes', 'notes-2']))).toBe('notes-3')
	})

	test('reads owner and name from a github.com repository URL only', () => {
		expect(parseGitHubRepository(' https://github.com/acme/store.git/ ')).toEqual({ owner: 'acme', name: 'store' })
		expect(parseGitHubRepository('https://github.com/acme/my.site')).toEqual({ owner: 'acme', name: 'my.site' })
		expect(parseGitHubRepository('http://github.com/acme/store')).toBeNull()
		expect(parseGitHubRepository('https://gitlab.com/acme/store')).toBeNull()
		expect(parseGitHubRepository('https://github.com/acme/store/tree/main')).toBeNull()
		expect(parseGitHubRepository('https://github.com/acme/..')).toBeNull()
	})

	test('a pasted repository binds its owner connection, takes a listed one as listed, and is anonymous otherwise', () => {
		expect(pastedRepository('https://github.com/ACME/notes', connections)).toEqual({
			owner: 'acme',
			name: 'notes',
			repoUrl: 'https://github.com/acme/notes',
			defaultBranch: 'trunk',
			connected: true,
		})
		expect(pastedRepository('https://github.com/acme/unlisted', connections)).toMatchObject({ defaultBranch: null, connected: true })
		expect(pastedRepository('https://github.com/other/site', connections)).toMatchObject({
			repoUrl: 'https://github.com/other/site',
			defaultBranch: null,
			connected: false,
		})
		expect(pastedRepository('acme/notes', connections)).toBeNull()
	})

	test('filters repositories by owner and name and drops a connection with none left', () => {
		expect(filterRepositories(connections, ' STORE ').map((c) => [c.owner, c.repositories.map((r) => r.name)])).toEqual([['acme', ['Store-Front']]])
		expect(filterRepositories(connections, 'jane/').map((c) => c.owner)).toEqual(['jane'])
		expect(filterRepositories(connections, '')).toHaveLength(2)
	})

	test('deploys on a push to the default branch unless turned off or overridden', () => {
		expect(triggerRefFor(true, 'trunk', '')).toBe('refs/heads/trunk')
		expect(triggerRefFor(true, 'trunk', 'refs/tags/v*')).toBe('refs/tags/v*')
		expect(triggerRefFor(true, 'trunk', 'release')).toBe('refs/heads/release')
		expect(triggerRefFor(true, null, '')).toBeNull()
		expect(triggerRefFor(false, 'trunk', 'release')).toBeNull()
	})

	test('takes the public origin from the domain where the environment is served at it', () => {
		expect(publicOriginFor('cloudflare', 'store.acme.com', '', undefined)).toBe('https://store.acme.com')
		expect(publicOriginFor('cloudflare', '', '', undefined)).toBeNull()
		expect(publicOriginFor('zerops', 'store.acme.com', '', [{ host: 'other.acme.com', port: 443 }])).toBeNull()
		expect(publicOriginFor('zerops', 'store.acme.com', '', [{ host: 'store.acme.com', port: 443 }])).toBe('https://store.acme.com')
		expect(publicOriginFor('zerops', 'store.acme.com', 'https://www.acme.com', undefined)).toBe('https://www.acme.com')
	})

	test('builds the register command from what the form holds, quoting what the shell would split', () => {
		const base = {
			controlOrigin: 'https://console.example.com',
			appId: 'store',
			repoUrl: 'https://github.com/acme/store',
			env: 'prod',
			namespaceId: '',
			domain: '',
			publicOrigin: '',
			triggerRef: null,
			connected: true,
		}
		expect(registerCommand(base)).toBe(
			'fabrika app register --url=https://console.example.com --env=prod --app=store --repo=https://github.com/acme/store',
		)
		expect(registerCommand({ ...base, namespaceId: 'apps-prod', domain: 'store.acme.com', triggerRef: 'refs/tags/v*', connected: false })).toBe(
			"fabrika app register --url=https://console.example.com --env=prod --app=store --repo=https://github.com/acme/store --namespace=apps-prod --domain=store.acme.com '--trigger-ref=refs/tags/v*' --installation-id=none",
		)
		expect(registerCommand({ ...base, appId: "it's" })).toContain(`'--app=it'\\''s'`)
	})
})
