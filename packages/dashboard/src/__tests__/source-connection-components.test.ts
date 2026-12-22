import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
	ApiError,
	type GitHubSourceConnectionConnectedDto,
	type GitHubSourceConnectionListItemDto,
	type GitHubSourceConnectionWorkflowDto,
	type GitHubSourceOwnerType,
} from '../lib/api'
import { ConnectedConnections, removeConnectionError, SourceWorkflow } from '../routes/settings/source'

const connection = (
	connectionId: string,
	owner: string,
	isPublic = false,
	ownerType: GitHubSourceOwnerType = 'Organization',
): GitHubSourceConnectionConnectedDto => ({
	provider: 'zerops',
	kind: 'github-app',
	state: 'connected',
	connectionId,
	app: {
		id: connectionId.length,
		slug: `${owner}-fabrika`,
		htmlUrl: `https://github.com/apps/${owner}-fabrika`,
		public: isPublic,
		owner: { login: owner, type: ownerType },
		permissions: { contents: 'read' },
		events: ['push'],
	},
	installation: {
		id: connectionId.length,
		accountLogin: owner,
		repositorySelection: 'selected',
		verifiedRepositories: [{ owner, name: 'api' }],
	},
	checkRuns: 'off',
})

// The setup form reaches for the router to hand the GitHub handoff to the browser, so it needs a
// provider. A memory adapter keeps that out of the DOM.
const withRouter = (element: React.ReactElement): React.ReactElement =>
	createElement(BuzolaProvider, {
		router: new Router({
			routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
			adapter: createMemoryNavigationAdapter(),
			pageRegistry: {},
		}),
	}, element)

const workflowMarkup = (
	workflow: GitHubSourceConnectionWorkflowDto | null,
	connectionCount: number,
	adding = false,
	setupOutcome?: string,
): string =>
	renderToStaticMarkup(withRouter(createElement(SourceWorkflow, {
		workflow,
		...(setupOutcome === undefined ? {} : { setupOutcome }),
		connectionCount,
		adding,
		onAdd: () => undefined,
		onCancelAdd: () => undefined,
		invalidate: () => undefined,
	})))

const connectedMarkup = (connections: readonly GitHubSourceConnectionListItemDto[]): string =>
	renderToStaticMarkup(createElement(ConnectedConnections, { connections, invalidate: () => undefined }))

describe('source connection collection components', () => {
	test('renders the zero-connection private setup without a public-App control', () => {
		const collection = connectedMarkup([])
		const workflow = workflowMarkup({ provider: 'zerops', kind: 'github-app', state: 'anonymous' }, 0)
		expect(collection).toContain('No accounts connected')
		expect(workflow).toContain('The new App is private')
		expect(workflow).toContain('Connect GitHub source')
		expect(workflow).not.toContain('value="public"')
		expect(workflow).toContain('<option value="Organization"')
		expect(workflow).toContain('<option value="User"')
	})

	test('lists a connection Control cannot describe as repair-required beside the connected ones', () => {
		const markup = connectedMarkup([
			connection('connection-1', 'acme'),
			{ provider: 'zerops', kind: 'github-app', state: 'repair-required', connectionId: 'connection-2', reason: 'stored-state-invalid' },
		])
		expect(markup).toContain('GitHub source connection for acme')
		expect(markup).toContain('GitHub source connection connection-2')
		expect(markup).toContain('Repair required')
		expect(markup).toContain('cannot read this connection&#x27;s stored record')
		expect(markup).toContain('Account linking through acme-fabrika')
		expect(markup).not.toContain('Account linking through connection-2')
	})

	test('a suspended or uninstalled installation reads as repair required, with how to repair each', () => {
		const withState = (id: string, owner: string, state: 'active' | 'suspended' | 'deleted') => {
			const base = connection(id, owner)
			return { ...base, installation: { ...base.installation, state } }
		}
		const markup = connectedMarkup([withState('connection-1', 'acme', 'suspended'), withState('connection-2', 'beta', 'deleted')])
		expect(markup.match(/Repair required/g)).toHaveLength(2)
		expect(markup).not.toContain('>Connected<')
		expect(markup).toContain('installation suspended')
		expect(markup).toContain('Unsuspend it in the account&#x27;s GitHub settings')
		expect(markup).toContain('GitHub reports the App uninstalled')
		expect(markup).toContain('Remove the connection and connect the account again')
		// Reconcile stays offered: it is how a lifted suspension is read again.
		expect(markup).toContain('Reconcile GitHub source connection acme')
		expect(markup).toContain('Remove GitHub source connection beta')

		expect(connectedMarkup([withState('connection-3', 'gamma', 'active')])).toContain('Connected')
	})

	test('every connection offers its removal under its account, a broken one too', () => {
		const broken: GitHubSourceConnectionListItemDto = {
			provider: 'zerops',
			kind: 'github-app',
			state: 'repair-required',
			connectionId: 'connection-9',
			reason: 'stored-state-invalid',
		}
		const markup = connectedMarkup([connection('connection-1', 'acme'), broken])
		expect(markup).toContain('aria-label="Remove GitHub source connection acme"')
		expect(markup).toContain('aria-label="Remove GitHub source connection connection-9"')
	})

	test('a refused removal says an application still builds from the connection', () => {
		const refused = (httpStatus: number) => new ApiError({ type: 'source_connection', message: 'source connection request failed', httpStatus })
		expect(removeConnectionError(refused(409))).toContain('An application still builds from this connection')
		expect(removeConnectionError(refused(404))).toContain('already gone')
	})

	test('keeps a migrated connection readable, including legacy public state', () => {
		const markup = connectedMarkup([connection('legacy-1', 'Acme', true)])
		expect(markup).toContain('GitHub source connection for Acme')
		expect(markup).toContain('Acme-fabrika')
		expect(markup).toContain('legacy public App')
		expect(markup).toContain('Connected')
	})

	test('says linking needs the callback URL in the App settings as well as a stored client secret', () => {
		const callbackUrl = 'https://console.example.test/account/github/callback'
		const markup = connectedMarkup([
			{ ...connection('connection-1', 'acme'), accountLinking: { enabled: true, callbackUrl } },
			{ ...connection('connection-2', 'beta'), accountLinking: { enabled: false, callbackUrl } },
		])
		expect(markup).toContain('id="source-account-linking"')
		expect(markup).toContain('the App&#x27;s settings on GitHub list the callback URL below')
		expect(markup).toContain(callbackUrl)
		expect(markup).toContain('Client secret stored')
		expect(markup).toContain('No client secret stored')
		expect(markup).toContain('Replace the client secret')
		expect(markup).toContain('<form class="form inline">')
	})

	test("shows each connection's access check state", () => {
		const markup = connectedMarkup([
			{ ...connection('connection-1', 'acme'), checkRuns: 'on' },
			{ ...connection('connection-2', 'beta'), checkRuns: 'awaiting_acceptance' },
			connection('connection-3', 'gamma'),
		])
		expect(markup).toContain('Access check on pull requests')
		expect(markup).toContain('Access check waits for the owner&#x27;s acceptance on GitHub')
		expect(markup).toContain('No access check on pull requests')
	})

	test('an App in setup shows the permissions and events GitHub verified, not fixed words', () => {
		const markup = workflowMarkup({
			provider: 'zerops',
			kind: 'github-app',
			state: 'installation-required',
			connectionId: 'connection-2',
			app: {
				...connection('connection-2', 'acme').app,
				permissions: { contents: 'read', checks: 'write' },
				events: ['push', 'pull_request', 'check_run'],
			},
			installationUrl: 'https://github.com/apps/acme-fabrika/installations/new',
		}, 1)
		expect(markup).toContain('contents: read, checks: write')
		expect(markup).toContain('push, pull_request, check_run events')
	})

	test('distinguishes several organizations and offers an additive connection action', () => {
		const markup = connectedMarkup([connection('connection-1', 'acme'), connection('connection-2', 'beta')])
		expect(markup).toContain('GitHub source connection for acme')
		expect(markup).toContain('GitHub source connection for beta')
		expect(markup).toContain('aria-label="Reconcile GitHub source connection acme"')
		expect(markup).toContain('data-connection-id="connection-2"')
		expect(workflowMarkup(null, 2)).toContain('Add connection')
	})

	test('renders pending setup separately without hiding stable rows and preserves callback resume', () => {
		const stable = connectedMarkup([connection('connection-1', 'acme')])
		const pending = workflowMarkup({
			provider: 'zerops',
			kind: 'github-app',
			state: 'setup-pending',
			connectionId: 'connection-2',
			phase: 'awaiting-manifest-callback',
			continuePath: '/api/source/github/manifest/connection-2',
		}, 1)
		expect(stable).toContain('GitHub source connection for acme')
		expect(pending).toContain('Setup is in progress')
		expect(pending).toContain('href="/api/source/github/manifest/connection-2"')
	})

	test("names a personal account's App as one while it waits for its installation", () => {
		const installation = (ownerType: GitHubSourceOwnerType): string =>
			workflowMarkup({
				provider: 'zerops',
				kind: 'github-app',
				state: 'installation-required',
				connectionId: 'connection-3',
				app: connection('connection-3', 'octocat', false, ownerType).app,
				installationUrl: 'https://github.com/apps/octocat-fabrika/installations/new',
			}, 0)
		expect(installation('User')).toContain('octocat · personal account')
		expect(installation('Organization')).toContain('octocat · organization')
	})

	test('names installation and repair actions for their exact organization', () => {
		const app = connection('connection-2', 'beta').app
		const install = workflowMarkup({
			provider: 'zerops',
			kind: 'github-app',
			state: 'installation-required',
			connectionId: 'connection-2',
			app,
			installationUrl: 'https://github.com/apps/beta-fabrika/installations/new',
		}, 1)
		const repair = workflowMarkup({
			provider: 'zerops',
			kind: 'github-app',
			state: 'repair-required',
			connectionId: 'connection-2',
			reason: 'credential-activation',
			app,
		}, 1)
		expect(install).toContain('Install the App on GitHub')
		expect(install).toContain('Verify the installation')
		expect(install).toContain('href="https://github.com/apps/beta-fabrika/installations/new"')
		expect(install).toContain('aria-label="Open GitHub installation for beta"')
		expect(install).toContain('aria-label="Verify GitHub installation for beta"')
		expect(install).toContain('data-connection-id="connection-2"')
		expect(repair).toContain('aria-label="Repair GitHub source connection beta"')
		expect(repair).toContain('data-connection-id="connection-2"')
		expect(`${install}${repair}`).not.toContain('privateKey')
	})

	test("reports GitHub's return only where the connection state agrees with it", () => {
		const app = connection('connection-2', 'beta').app
		const installation: GitHubSourceConnectionWorkflowDto = {
			provider: 'zerops',
			kind: 'github-app',
			state: 'installation-required',
			connectionId: 'connection-2',
			app,
			installationUrl: 'https://github.com/apps/beta-fabrika/installations/new',
		}
		expect(workflowMarkup(null, 1, false, 'connected')).toContain('GitHub is connected.')
		expect(workflowMarkup(installation, 1, false, 'connected')).not.toContain('GitHub is connected.')
		expect(workflowMarkup(installation, 1, false, 'unverified')).toContain('could not verify the installation yet')
		expect(workflowMarkup(installation, 1, false, 'approval-requested')).toContain('an owner of beta for approval')
		expect(workflowMarkup(null, 1, false, 'unverified')).not.toContain('could not verify')
		expect(workflowMarkup(installation, 1, false, 'anything')).not.toContain('role="status"')
	})
})
