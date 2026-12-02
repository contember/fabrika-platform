// The `/mcp` endpoint over the Bun composition's fetch handler: OAuth resource-token authentication,
// the MCP wire protocol, and the tools reaching the workspace use cases.

import { readAppAgentSkill } from '@fabrika/app/agent-skill'
import { PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { CONTROL_ACTIONS, STRICT_POLICY, STRICT_SETTINGS } from '@fabrika/control-contract'
import { SqlDeployLocks } from '@fabrika/platform'
import type { ControlProvider, ProviderDevSandboxes } from '@fabrika/provider-contract'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { controlMcpResource, controlMcpResourceMetadata } from '../../fabrika.service'
import type { DeployQueue } from '../api/runs'
import { storedPolicy, storedSettings } from '../approval/categories'
import { processAppRules } from '../bun/app-rules'
import { createFetchHandler } from '../bun/server'
import { DevSignals } from '../dev/signals'
import type { Env } from '../env'
import { controlMcpRoute } from '../mcp/route'
import { createHarness, type Harness, harnessDatabase } from './helpers/harness'
import { allowAllAuth } from './helpers/iam'
import { fixtureProtect } from './helpers/lock'
import { proxiedRequest } from './helpers/proxy'
import { unusedSourceConnection } from './helpers/source-connection'
import { adminToken, TEST_ISSUER, testIamEnv, testResourceToken } from './helpers/tokens'
import { testVaultKey } from './helpers/vault'
import { AUTHOR_ACTIONS, seedWorkspaceWorld, sha, type WorkspaceWorld, zeropsProvider } from './helpers/workspaces'

const ORIGIN = 'https://console.example.com'
const RESOURCE = controlMcpResource(ORIGIN)

let harness: Harness | null = null
afterEach(() => {
	harness?.sqlite.close()
	harness = null
})

async function fixture(
	queue?: DeployQueue,
	options: { dev?: boolean; provider?: ControlProvider; iamProvisioningKey?: string } = {},
): Promise<{ world: WorkspaceWorld; fetch: (request: Request) => Promise<Response> }> {
	const provider = options.provider ?? zeropsProvider
	harness = createHarness()
	const world = await seedWorkspaceWorld(harness.repositories, harness.d1)
	// The world's queue and log reader stand in for the process ports.
	const context = world.context(allowAllAuth())
	const env: Env = {
		...testIamEnv,
		DB: harness.d1,
		REPOSITORIES: harness.repositories,
		ASSETS: { fetch: () => Promise.resolve(new Response('spa')) },
		RUN_LOGS: {
			get: (key) => context.logs.get(key),
			put: () => Promise.reject(new Error('unused')),
			delete: () => Promise.reject(new Error('unused')),
		},
		DEPLOY_QUEUE: queue ?? context.queue,
		WAIT_UNTIL: () => {},
		ENVIRONMENT: 'stage',
		FABRIKA_CONTROL_DOMAIN: ORIGIN,
		...(options.dev === true ? { DEV_SOURCE: { source: world.source, signals: new DevSignals() } } : {}),
		FABRIKA_CONTROL_VAULT_KEY: testVaultKey(),
		...(options.iamProvisioningKey === undefined ? {} : { FABRIKA_IAM_PROVISIONING_KEY: options.iamProvisioningKey }),
	}
	const mcp = controlMcpRoute(env, world.source, provider, processAppRules())
	const served = createFetchHandler(env, provider, unusedSourceConnection('zerops'), mcp, true)
	return { world, fetch: (request) => served(proxiedRequest(request, { mcp: true })) }
}

function mcpRequest(body: unknown, token?: string): Request {
	const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' })
	if (token !== undefined) headers.set(PROXY_TOKEN_HEADER, token)
	return new Request(`${ORIGIN}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) })
}

async function rpc(fetch: (request: Request) => Promise<Response>, token: string, method: string, params: object): Promise<unknown> {
	const response = await fetch(mcpRequest({ jsonrpc: '2.0', id: 1, method, params }, token))
	expect(response.status).toBe(200)
	return readMessage(response)
}

/** A 2025-era client is answered over SSE; the JSON-RPC response is the last `data:` frame. */
async function readMessage(response: Response): Promise<unknown> {
	const text = await response.text()
	if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) return JSON.parse(text)
	const frames = text.split('\n').filter((line) => line.startsWith('data:'))
	const last = frames.at(-1)
	if (last === undefined) throw new Error('expected an SSE data frame')
	return JSON.parse(last.slice('data:'.length))
}

describe('the MCP endpoint', () => {
	test('a missing token gets 401 with the resource metadata challenge', async () => {
		const { fetch } = await fixture()
		const response = await fetch(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
		expect(response.status).toBe(401)
		expect(response.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${controlMcpResourceMetadata(ORIGIN)}"`)
	})

	test('a console token or a token for another resource is invalid here', async () => {
		const { fetch } = await fixture()
		const foreign = await testResourceToken({ resource: 'https://other.example.com/mcp', label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		for (const token of [adminToken, foreign, 'not-a-jwt']) {
			const response = await fetch(mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, token))
			expect(response.status).toBe(401)
			expect(response.headers.get('www-authenticate')).toBe(
				`Bearer resource_metadata="${controlMcpResourceMetadata(ORIGIN)}", error="invalid_token"`,
			)
		}
	})

	test('initialize answers the workspace flow and the critical rules within 2,000 characters', async () => {
		const { fetch } = await fixture()
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const initialized = await rpc(fetch, token, 'initialize', {
			protocolVersion: '2025-06-18',
			capabilities: {},
			clientInfo: { name: 'test', version: '1.0.0' },
		})
		const instructions = String(field(field(initialized, 'result'), 'instructions'))
		expect(instructions.length).toBeLessThanOrEqual(2000)
		expect(instructions).toStartWith('Edit applications on Fabrika. A workspace is a Git branch')
		expect(instructions).toContain('Before editing an application, call get_app_rules and follow it.')
	})

	test('get_app_rules is read-only and answers the skill of @fabrika/app under its version, or one reference file by topic', async () => {
		const { fetch, world } = await fixture()
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const skill = readAppAgentSkill()
		const listed = field(field(await rpc(fetch, token, 'tools/list', {}), 'result'), 'tools')
		const tool = Array.isArray(listed) ? listed.find((entry) => field(entry, 'name') === 'get_app_rules') : undefined
		expect(field(tool, 'annotations')).toEqual({ readOnlyHint: true, openWorldHint: false })
		const properties = field(field(tool, 'inputSchema'), 'properties')
		expect(typeof properties === 'object' && properties !== null ? Object.keys(properties).sort() : []).toEqual(['topic', 'workspaceId'])

		const answered = field(await rpc(fetch, token, 'tools/call', { name: 'get_app_rules', arguments: {} }), 'result')
		expect(field(answered, 'isError')).not.toBe(true)
		expect(field(answered, 'content')).toEqual([{ type: 'text', text: `fabrika-app ${skill.version}\n\n${skill.body}` }])
		const endpoint = skill.references.find((reference) => reference.topic === 'endpoint')
		const byTopic = field(await rpc(fetch, token, 'tools/call', { name: 'get_app_rules', arguments: { topic: 'endpoint' } }), 'result')
		expect(field(byTopic, 'content')).toEqual([{ type: 'text', text: `fabrika-app ${skill.version}\n\n${endpoint?.text}` }])
		for (const refusedArguments of [{ path: 'x' }, { topic: 'unknown' }]) {
			const refused = field(await rpc(fetch, token, 'tools/call', { name: 'get_app_rules', arguments: refusedArguments }), 'result')
			expect(JSON.stringify(refused)).toContain('"isError":true')
		}
		expect(world.source.kinds()).toEqual([])
	})

	test("get_app_rules warns when the workspace's package.json pins another @fabrika/app", async () => {
		const { fetch, world } = await fixture()
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const version = readAppAgentSkill().version
		const workspace = toolJson(
			await rpc(fetch, token, 'tools/call', { name: 'create_workspace', arguments: { appId: 'shop', env: 'stage', title: 'Rules' } }),
		)
		const rulesFor = async (range: string): Promise<string> => {
			world.source.contents.set('package.json', JSON.stringify({ dependencies: { '@fabrika/app': range } }))
			const answered = field(
				await rpc(fetch, token, 'tools/call', { name: 'get_app_rules', arguments: { workspaceId: field(workspace, 'id') } }),
				'result',
			)
			return JSON.stringify(field(answered, 'content'))
		}
		expect(await rulesFor(`^${version}`)).not.toContain('Warning:')
		expect(await rulesFor('^99.0.0')).toContain(`Warning: this workspace pins @fabrika/app ^99.0.0, and these rules describe ${version}.`)
	})

	test('every tool tells the client whether it only reads, and how a write behaves', async () => {
		const { fetch } = await fixture()
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const tools = field(field(await rpc(fetch, token, 'tools/list', {}), 'result'), 'tools')
		if (!Array.isArray(tools)) throw new Error('expected a tool list')
		const annotations = Object.fromEntries(tools.map((tool) => [String(field(tool, 'name')), field(tool, 'annotations')]))
		const read = { readOnlyHint: true, openWorldHint: false }
		const write = (destructiveHint: boolean, idempotentHint: boolean) => ({
			readOnlyHint: false,
			destructiveHint,
			idempotentHint,
			openWorldHint: false,
		})
		expect(annotations).toEqual({
			get_app_rules: read,
			list_targets: read,
			create_workspace: write(false, false),
			list_workspaces: read,
			get_workspace: read,
			get_workspace_diff: read,
			list_files: read,
			read_files: read,
			search_files: read,
			apply_changes: write(true, true),
			deploy_stage: write(true, false),
			get_deployment: read,
			get_run: read,
			get_approval_request: read,
			request_change: write(false, false),
			bind_dev: write(true, false),
			get_dev_status: read,
			run_checks: write(false, false),
			reset_dev: write(true, false),
			create_pull_request: write(false, true),
			delete_workspace: write(true, true),
		})
	})

	test('a resource token lists the tools and calls a read and a write tool', async () => {
		const { fetch, world } = await fixture()
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })

		const listed = await rpc(fetch, token, 'tools/list', {})
		expect(toolNames(listed)).toEqual([
			'apply_changes',
			'bind_dev',
			'create_pull_request',
			'create_workspace',
			'delete_workspace',
			'deploy_stage',
			'get_app_rules',
			'get_approval_request',
			'get_deployment',
			'get_dev_status',
			'get_run',
			'get_workspace',
			'get_workspace_diff',
			'list_files',
			'list_targets',
			'list_workspaces',
			'read_files',
			'request_change',
			'reset_dev',
			'run_checks',
			'search_files',
		])

		const targets = await rpc(fetch, token, 'tools/call', { name: 'list_targets', arguments: {} })
		expect(toolJson(targets)).toEqual({
			items: [{
				appId: 'shop',
				env: 'stage',
				kind: 'standard',
				repository: 'acme/shop',
				defaultBranch: 'main',
				publicOrigin: 'https://shop-stage.example.com',
				deployed: null,
				dev: null,
			}],
		})

		const created = await rpc(fetch, token, 'tools/call', { name: 'create_workspace', arguments: { appId: 'shop', env: 'stage', title: 'Banner' } })
		const workspace = toolJson(created)
		expect(workspace).toMatchObject({ appId: 'shop', env: 'stage', headSha: sha('a') })
		expect(world.source.kinds()).toEqual(['read-branch', 'create-branch'])

		world.source.contents.set('src/app.ts', 'title = "Old"')
		const edited = await rpc(fetch, token, 'tools/call', {
			name: 'apply_changes',
			arguments: {
				workspaceId: field(workspace, 'id'),
				expectedHeadSha: sha('a'),
				message: 'Retitle',
				changes: [{ path: 'src/app.ts', oldString: '"Old"', newString: '"New"' }],
			},
		})
		expect(toolJson(edited)).toEqual({ commitSha: sha('1') })
		expect(world.source.calls.at(-1)).toMatchObject({ kind: 'commit', commit: { changes: [{ path: 'src/app.ts', content: 'title = "New"' }] } })

		const deployed = toolJson(await rpc(fetch, token, 'tools/call', { name: 'deploy_stage', arguments: { workspaceId: field(workspace, 'id') } }))
		expect(field(deployed, 'runId')).toBe(field(deployed, 'id'))
		const deployment = toolJson(await rpc(fetch, token, 'tools/call', { name: 'get_deployment', arguments: { runId: field(deployed, 'runId') } }))
		expect(deployment).toMatchObject({ finished: false, summary: 'Queued and not started yet; poll again.', log: { lines: [], total: 0 } })

		const searched = await rpc(fetch, token, 'tools/call', { name: 'search_files', arguments: { workspaceId: field(workspace, 'id'), text: 'Old' } })
		expect(toolJson(searched)).toEqual({
			commitSha: sha('1'),
			paths: [],
			matches: [{ path: 'src/app.ts', line: 1, text: 'title = "Old"' }],
			incomplete: [],
		})
	})

	test("get_approval_request reads a request its caller made, with the console link, and no one else's", async () => {
		const { fetch, world } = await fixture()
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const ask = (id: string, requesterId: string, clientId: string | null = 'https://claude.ai/oauth/client.json') =>
			world.repositories.approvalRequests.create({
				id,
				kind: 'notes.put',
				inputJson: '{}',
				inputDigest: `sha256:${'a'.repeat(64)}`,
				appId: 'shop',
				env: 'stage',
				category: 'secrets',
				requester: { id: requesterId, type: 'user', label: 'author@acme.test', credential: 'oauth', clientId, grantId: null, issuerId: null },
				beforeJson: '{}',
				beforeDigest: `sha256:${'b'.repeat(64)}`,
				ttlSeconds: 3600,
			})
		await ask('01900000-0000-7000-8000-00000000a001', 'user-author@acme.test')
		await ask('01900000-0000-7000-8000-00000000a002', 'user-someone-else')
		// The same person's request through another agent is that agent's.
		await ask('01900000-0000-7000-8000-00000000a003', 'user-author@acme.test', 'https://other-agent.example.test/client.json')

		const own = toolJson(
			await rpc(fetch, token, 'tools/call', { name: 'get_approval_request', arguments: { id: '01900000-0000-7000-8000-00000000a001' } }),
		)
		expect(own).toMatchObject({
			id: '01900000-0000-7000-8000-00000000a001',
			state: 'pending',
			url: `${ORIGIN}/approvals/requests/01900000-0000-7000-8000-00000000a001`,
		})

		for (const id of ['01900000-0000-7000-8000-00000000a002', '01900000-0000-7000-8000-00000000a003']) {
			const foreign = await rpc(fetch, token, 'tools/call', { name: 'get_approval_request', arguments: { id } })
			expect(field(foreign, 'result')).toEqual({ isError: true, content: [{ type: 'text', text: 'approval request not found' }] })
		}
	})

	test('request_change stores the change as an approval request and answers its link; it never makes the change', async () => {
		const { fetch, world } = await fixture()
		const token = await testResourceToken({
			resource: RESOURCE,
			label: 'author@acme.test',
			actions: [...AUTHOR_ACTIONS, CONTROL_ACTIONS.APP_MANAGE, CONTROL_ACTIONS.SECRET_MANAGE],
		})
		const tools = field(field(await rpc(fetch, token, 'tools/list', {}), 'result'), 'tools')
		const tool = Array.isArray(tools) ? tools.find((entry) => field(entry, 'name') === 'request_change') : undefined
		const description = String(field(tool, 'description'))
		expect(description).toContain('hand the person the url')
		expect(description).toContain('Never loosen')

		const call = (args: object) => rpc(fetch, token, 'tools/call', { name: 'request_change', arguments: args })
		const variable = { appId: 'shop', variable: { env: 'stage', name: 'GREETING', value: 'hello' } }
		const asked = toolJson(await call({ kind: 'apps.variables.put', input: variable }))
		const id = String(field(asked, 'id'))
		expect(asked).toEqual({ id, url: `${ORIGIN}/approvals/requests/${id}`, state: 'pending' })
		const row = await world.repositories.approvalRequests.get(id)
		expect(row).toMatchObject({ kind: 'apps.variables.put', app_id: 'shop', env: 'stage', category: 'variables', requester_credential: 'oauth' })
		expect(await world.repositories.registry.listAppVars('shop')).toEqual([])

		const secret = 'n0t-for-any-log'
		const sealed = toolJson(
			await call({ kind: 'apps.secrets.put', input: { appId: 'shop', secret: { env: 'stage', name: 'API_KEY', value: secret } } }),
		)
		expect(field(sealed, 'fingerprint')).toBe(new Bun.CryptoHasher('sha256').update(secret).digest('hex').slice(0, 8))

		const unknownKind = field(await call({ kind: 'apps.deleteEverything', input: {} }), 'result')
		expect(field(unknownKind, 'isError')).toBe(true)
		expect(JSON.stringify(unknownKind)).toContain('is not requestable yet')
		const authorOnly = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const withoutRight = field(
			await rpc(fetch, authorOnly, 'tools/call', { name: 'request_change', arguments: { kind: 'apps.variables.put', input: variable } }),
			'result',
		)
		expect(withoutRight).toEqual({ isError: true, content: [{ type: 'text', text: 'app env not found' }] })
	})

	test('request_change asks for a data operation and an agent grant through the same context as the RPC', async () => {
		const { fetch, world } = await fixture(undefined, { iamProvisioningKey: 'px_provisioning-key-of-the-mcp-suite' })
		const repositories = world.repositories
		await fixtureProtect(
			repositories.registry,
			new SqlDeployLocks(harnessDatabase(repositories)),
			{ appId: 'shop', env: 'prod' },
			true,
			Date.now,
			storedPolicy(STRICT_POLICY),
			storedSettings(STRICT_SETTINGS),
		)
		const snapshot = JSON.stringify({ version: 1, contract: notesArtifact, migrations: [], checker: '0.9.0' })
		await harnessDatabase(repositories)
			.prepare('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ? WHERE app_id = ? AND env = ?')
			.bind('run-published', snapshot, 'shop', 'prod')
			.run()
		// IAM's admin RPC, which the grant kind reads with the provisioning key: it knows no such principal.
		const iamCalls: string[] = []
		const passThrough = globalThis.fetch
		const iam = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init)
			if (!request.url.startsWith(`${TEST_ISSUER}/admin/rpc`)) return passThrough(request)
			iamCalls.push(String(field(await request.json(), 'method')))
			return Response.json({ error: { type: 'not_found', message: 'principal not found' } }, { status: 404 })
		}
		const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(iam, { preconnect: passThrough.preconnect }))
		try {
			const token = await testResourceToken({
				resource: RESOURCE,
				label: 'author@acme.test',
				actions: [...AUTHOR_ACTIONS, CONTROL_ACTIONS.DATA_MANAGE, CONTROL_ACTIONS.ACCESS_REQUEST],
			})
			const call = (kind: string, input: object) => rpc(fetch, token, 'tools/call', { name: 'request_change', arguments: { kind, input } })

			const maintenance = toolJson(await call('data.start', { appId: 'shop', env: 'prod', kind: 'maintenance', mode: 'read-only' }))
			const maintenanceRow = await repositories.approvalRequests.get(String(field(maintenance, 'id')))
			expect(maintenanceRow).toMatchObject({ kind: 'data.start', category: 'data', app_id: 'shop', env: 'prod', state: 'pending' })

			const expiresAt = Math.floor(Date.now() / 1000) + 3600
			const grant = toolJson(
				await call('iam.grants.create', { appId: 'shop', env: 'prod', principalId: 'p-bob', role: 'support', scope: null, expiresAt }),
			)
			const grantRow = await repositories.approvalRequests.get(String(field(grant, 'id')))
			expect(grantRow).toMatchObject({ kind: 'iam.grants.create', category: 'agent-grants', app_id: 'shop', env: 'prod', state: 'pending' })
			expect(iamCalls).toEqual(['principals.get'])
		} finally {
			spy.mockRestore()
		}
	})

	test('a refused tool call is a tool error with a short message, and invalid input never reaches Source', async () => {
		const { fetch, world } = await fixture()
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const created = toolJson(
			await rpc(fetch, token, 'tools/call', {
				name: 'create_workspace',
				arguments: { appId: 'shop', env: 'stage', title: 'Banner' },
			}),
		)
		const workspaceId = typeof created === 'object' && created !== null && 'id' in created ? created.id : null
		const refused = await rpc(fetch, token, 'tools/call', {
			name: 'apply_changes',
			arguments: { workspaceId, expectedHeadSha: sha('a'), message: 'm', changes: [{ path: 'zerops.yaml', content: 'x' }] },
		})
		expect(refused).toMatchObject({
			result: { isError: true, content: [{ type: 'text', text: 'protected paths cannot be changed through a workspace: zerops.yaml' }] },
		})
		const pinned = await rpc(fetch, token, 'tools/call', { name: 'deploy_stage', arguments: { workspaceId, commitSha: sha('b') } })
		expect(JSON.stringify(pinned)).toContain('"isError":true')
		for (const change of [{ path: 'a.ts', oldString: '', newString: 'x' }, { path: 'a.ts', oldString: 'x', content: 'y' }]) {
			const malformed = await rpc(fetch, token, 'tools/call', {
				name: 'apply_changes',
				arguments: { workspaceId, expectedHeadSha: sha('a'), message: 'm', changes: [change] },
			})
			expect(JSON.stringify(malformed)).toContain('"isError":true')
		}
		const oversized = await rpc(fetch, token, 'tools/call', {
			name: 'apply_changes',
			arguments: { workspaceId, expectedHeadSha: sha('a'), message: 'm', changes: [{ path: 'big.txt', content: 'é'.repeat(256 * 1024 + 1) }] },
		})
		expect(JSON.stringify(oversized)).toContain('"isError":true')
		expect(world.source.kinds()).toEqual(['read-branch', 'create-branch'])
		expect(world.queued).toEqual([])
	})

	test('an unclassified failure names no upstream detail but a reference, and a queue failure names the queue', async () => {
		const { fetch, world } = await fixture({ send: () => Promise.reject(new Error('queue down')) })
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const errorLog = spyOn(console, 'error').mockImplementation(() => {})
		try {
			const workspace = toolJson(
				await rpc(fetch, token, 'tools/call', { name: 'create_workspace', arguments: { appId: 'shop', env: 'stage', title: 'Failing' } }),
			)
			world.source.failure = new Error('https://x-access-token:ghs_secret@github.com/acme/shop')
			const failed = JSON.stringify(
				await rpc(fetch, token, 'tools/call', { name: 'get_workspace', arguments: { workspaceId: field(workspace, 'id') } }),
			)
			expect(failed).toContain('"isError":true')
			expect(failed).toMatch(
				/your input did not cause it\. Retry in a minute\. If it keeps failing, tell the operator and quote reference [0-9a-f-]{36}\./,
			)
			expect(failed).not.toContain('ghs_')
			const deploy = JSON.stringify(
				await rpc(fetch, token, 'tools/call', { name: 'deploy_stage', arguments: { workspaceId: field(workspace, 'id') } }),
			)
			expect(deploy).toContain('Control created the run but could not queue it: the deploy queue is unavailable.')
			expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ghs_')
		} finally {
			errorLog.mockRestore()
		}
	})

	test('apply_changes answers a persisted commit even when following the dev environment fails', async () => {
		const unused = () => Promise.reject(new Error('unused'))
		const host: ProviderDevSandboxes = { admit: () => {}, ensure: unused, park: unused, wake: unused, remove: unused }
		const { fetch, world } = await fixture(undefined, { dev: true, provider: { ...zeropsProvider, devSandboxes: host } })
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const errorLog = spyOn(console, 'error').mockImplementation(() => {})
		const failing = spyOn(world.repositories.devSandboxes, 'get').mockRejectedValue(new Error('cached plan must not change result type'))
		try {
			const workspace = toolJson(
				await rpc(fetch, token, 'tools/call', { name: 'create_workspace', arguments: { appId: 'shop', env: 'stage', title: 'Banner' } }),
			)
			const applied = toolJson(
				await rpc(fetch, token, 'tools/call', {
					name: 'apply_changes',
					arguments: {
						workspaceId: field(workspace, 'id'),
						expectedHeadSha: sha('a'),
						message: 'm',
						changes: [{ path: 'src/a.ts', content: 'export {}' }],
					},
				}),
			)
			expect(field(applied, 'commitSha')).toBe(sha('1'))
			const dev = field(applied, 'dev')
			expect(field(dev, 'state')).toBe('unavailable')
			expect(String(field(dev, 'summary'))).toContain(`quote reference ${String(field(dev, 'reference'))}`)
			expect(JSON.stringify(errorLog.mock.calls)).toContain(`reference ${String(field(dev, 'reference'))}`)
			expect(JSON.stringify(errorLog.mock.calls)).not.toContain('cached plan')
		} finally {
			failing.mockRestore()
			errorLog.mockRestore()
		}
	})

	test('bind_dev gives the workspace its own sandbox at its own URL, and delete_workspace removes it', async () => {
		const calls: string[] = []
		const host: ProviderDevSandboxes = {
			admit: () => {},
			ensure: (input) => {
				calls.push(`ensure ${input.workspaceId}`)
				return Promise.resolve({ sandboxId: `sbx-${input.workspaceId}`, baseDigest: 'sha256:base', upstreamHost: 'upstream.box.test' })
			},
			park: () => Promise.reject(new Error('unused')),
			wake: (input) => {
				calls.push(`wake ${input.sandbox.sandboxId}`)
				return Promise.resolve()
			},
			remove: (input) => {
				calls.push(`remove ${input.sandbox?.sandboxId ?? input.workspaceId}`)
				return Promise.resolve()
			},
		}
		const { fetch, world } = await fixture(undefined, { dev: true, provider: { ...zeropsProvider, devSandboxes: host } })
		const envelope = JSON.stringify({ provider: 'zerops', version: 1, payload: {} })
		await world.repositories.registry.createDeploymentNamespaceWithResourceClaims({
			id: 'apps-dev',
			env: 'dev',
			provider: 'zerops',
			exclusiveAppId: null,
			providerTargetJson: envelope,
			state: 'ready',
		}, [])
		await world.repositories.registry.upsertAppEnv({
			appId: 'shop',
			env: 'dev',
			kind: 'dev',
			domain: 'dev.shop.test',
			namespaceId: 'apps-dev',
			provider: 'zerops',
			providerTargetJson: envelope,
			providerArtifactJson: envelope,
		})
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: AUTHOR_ACTIONS })
		const call = async (name: string, args: object) => toolJson(await rpc(fetch, token, 'tools/call', { name, arguments: args }))
		const workspaceId = String(field(await call('create_workspace', { appId: 'shop', env: 'stage', title: 'Banner' }), 'id'))

		const bound = await call('bind_dev', { workspaceId })
		expect(field(bound, 'url')).toBe(`https://${workspaceId}.dev.shop.test`)
		expect(field(bound, 'state')).toBe('bootstrapping')
		expect((await world.repositories.devSandboxes.get(workspaceId))?.sandbox_id).toBe(`sbx-${workspaceId}`)

		await call('delete_workspace', { workspaceId })
		expect(calls).toEqual([`ensure ${workspaceId}`, `wake sbx-${workspaceId}`, `remove sbx-${workspaceId}`])
		expect(await world.repositories.devSandboxes.get(workspaceId)).toBeNull()
	})

	test('an OAuth resource token is refused on the console RPC surface', async () => {
		const { fetch } = await fixture()
		const token = await testResourceToken({ resource: RESOURCE, label: 'author@acme.test', actions: ['*'] })
		const response = await fetch(
			new Request(`${ORIGIN}/api/rpc`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', [PROXY_TOKEN_HEADER]: token },
				body: JSON.stringify({ method: 'apps.list', input: null }),
			}),
		)
		expect(response.status).toBe(401)
	})

	test('other paths still reach the console application', async () => {
		const { fetch } = await fixture()
		const health: unknown = await (await fetch(new Request(`${ORIGIN}/healthz`))).json()
		expect(health).toEqual({ status: 'ok' })
	})
})

function toolNames(response: unknown): string[] {
	const tools = field(field(response, 'result'), 'tools')
	if (!Array.isArray(tools)) throw new Error('expected a tool list')
	return tools.map((tool) => String(field(tool, 'name'))).sort()
}

function toolJson(response: unknown): unknown {
	const result = field(response, 'result')
	expect(field(result, 'isError')).not.toBe(true)
	const content = field(result, 'content')
	if (!Array.isArray(content)) throw new Error('expected tool content')
	return JSON.parse(String(field(content[0], 'text')))
}

function field(value: unknown, name: string): unknown {
	if (typeof value !== 'object' || value === null || !(name in value)) return undefined
	return Object.entries(value).find(([key]) => key === name)?.[1]
}
