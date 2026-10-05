import { HttpIamDelegationRpc, type IamDelegationRpc, TokenVerifier } from '@fabrika/auth'
import { type DownstreamDelegationGrant, permits, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
	GIT_WORKSPACE_MAX_PR_BODY_BYTES,
	parseCreateGitWorkspacePullRequestRequest,
	parseCreateGitWorkspaceRequest,
	parseEditGitWorkspaceRequest,
	parseGetGitWorkspaceOperationRequest,
	parseGetGitWorkspaceRequest,
	parseListGitWorkspaceFilesRequest,
	parsePreviewGitWorkspaceRequest,
	parseReadGitWorkspaceFilesRequest,
} from '../../../control-contract/src/git-workspace'
import type { GitWorkspaceDto, GitWorkspaceOperationDto } from '../../../control-contract/src/git-workspace'
import { createIamDelegationRpc } from '../../../iam/src/delegation'
import { connectedAuth } from '../../e2e/connected-auth'
import { SqliteTestDatabase } from '../persistence/test-harness'
import { BUILDER_APP_ID } from '../schema'
import { GitDelegation } from './delegation'
import { createGitBuilderHandler } from './handler'
import { GitBuilderService } from './service'

const envelope = z.object({ method: z.string(), input: z.unknown() })
const toolResult = z.object({
	result: z.object({
		isError: z.boolean().optional(),
		content: z.array(z.object({ type: z.string(), text: z.string() })),
		structuredContent: z.unknown().optional(),
	}),
})

test('signed OAuth MCP creates two commits, previews, explicitly opens PR, and preserves delegation identity across retries and denial', async () => {
	const origin = 'https://git-builder.example.test'
	const resource = 'https://control.example.test/api/automation/rpc'
	const binding = { id: uuidv7(), label: 'Example application', appId: 'example-app', env: 'preview' }
	const actions = ['source.workspace.read', 'source.workspace.write', 'source.pull-request.create', 'deploy.trigger', 'deploy.read']
	const downstream: DownstreamDelegationGrant = {
		app: 'vozka',
		resource,
		permissions: actions.map(action => ({ action, scope: { type: 'app', value: binding.appId } })),
		targets: actions.map(action => ({ action, target: { appId: binding.appId, env: binding.env } })),
	}
	const auth = await connectedAuth(
		`${origin}/mcp`,
		['project.read', 'project.create', 'project.write', 'project.deploy', 'project.pull-request.create'].map(action => ({
			action,
			scope: { type: 'binding', value: binding.id },
		})),
		{ issuer: 'https://iam.example.test', downstream: [downstream] },
	)
	const sqlite = new Database(':memory:')
	sqlite.exec(readFileSync(`${import.meta.dir}/migrations/0001_delegations.sql`, 'utf8'))
	const db = new SqliteTestDatabase(sqlite)
	const issued = await auth.approve()
	let workspace: GitWorkspaceDto = {
		id: uuidv7(),
		bindingId: binding.id,
		ownerId: auth.fixture.principal.id,
		repository: { owner: 'example', name: 'app' },
		baseRef: 'refs/heads/main',
		workingRef: 'refs/heads/fabrika/workspace/test',
		appId: binding.appId,
		env: binding.env,
		previewOrigin: 'https://preview.example.test',
		headSha: 'a'.repeat(40),
	}
	const operations = new Map<string, GitWorkspaceOperationDto>()
	let writes = 0
	let lose = true
	const requests: string[] = []
	const verifier = new TokenVerifier(auth.rpc, auth.fixture.env.ISSUER, { kind: 'resource', app: 'vozka', resource })
	let live: IamDelegationRpc = new HttpIamDelegationRpc({ origin: auth.iamServer.url.origin, delegationKey: auth.delegationKey })
	const delegation = new GitDelegation({
		db,
		sourceApp: BUILDER_APP_ID,
		controlApp: 'vozka',
		resource,
		verifier,
		delegation: {
			delegateAccess: async input => {
				requests.push(input.requestId)
				const result = await live.delegateAccess(input)
				if (lose && input.permissions.some(permission => permission.action === 'source.workspace.write')) {
					lose = false
					throw new Error('Lost initial IAM response')
				}
				return result
			},
		},
		fetch: async (url, init) => {
			expect(url).toBe(resource)
			const request = new Request(url, init)
			expect(request.headers.has(PROXY_TOKEN_HEADER)).toBe(false)
			const verified = await verifier.verify(request.headers.get('authorization')?.slice(7) ?? '')
			if (!verified.ok) throw new Error('Missing signed delegation')
			const { method, input } = envelope.parse(await request.json())
			const requiredAction = method === 'gitWorkspaces.create' || method === 'gitWorkspaces.edit'
				? 'source.workspace.write'
				: method === 'gitWorkspaces.preview'
				? 'deploy.trigger'
				: method === 'gitWorkspaces.pullRequest'
				? 'source.pull-request.create'
				: method === 'runs.tail'
				? 'deploy.read'
				: 'source.workspace.read'
			expect(permits(verified.claims.perms, requiredAction, { type: 'app', value: binding.appId })).toBe(true)
			let result: unknown
			if (method === 'gitWorkspaces.binding') {
				result = {
					bindingId: binding.id,
					repository: workspace.repository,
					baseRef: workspace.baseRef,
					baseSha: 'a'.repeat(40),
					appId: binding.appId,
					env: binding.env,
					previewOrigin: workspace.previewOrigin,
				}
			} else if (method === 'gitWorkspaces.list') result = { items: [workspace], nextCursor: null }
			else if (method === 'gitWorkspaces.get') {
				if (parseGetGitWorkspaceRequest(input).workspaceId !== workspace.id) {
					return Response.json({ error: { type: 'not_found', message: 'Workspace not found' } }, { status: 404 })
				}
				result = workspace
			} else if (method === 'gitWorkspaces.readFiles') {
				const read = parseReadGitWorkspaceFilesRequest(input)
				result = { workspaceId: read.workspaceId, commitSha: read.commitSha, files: read.paths.map(path => ({ path, content: 'source' })) }
			} else if (method === 'gitWorkspaces.listFiles') {
				const tree = parseListGitWorkspaceFilesRequest(input)
				result = {
					workspaceId: tree.workspaceId,
					commitSha: tree.commitSha,
					entries: [{ path: 'src', kind: 'directory' }, { path: 'zerops.yml', kind: 'file' }],
				}
			} else if (method === 'runs.tail') {
				result = { lines: [{ ts: 1, stream: 'meta', text: 'Native build queued' }], cursor: 1, done: false, status: 'pending' }
			} else if (method === 'gitWorkspaces.operation') {
				const read = parseGetGitWorkspaceOperationRequest(input)
				result = operations.get(read.operationId) ?? { ...read, state: 'not-found' }
			} else {
				let operation: GitWorkspaceOperationDto
				if (method === 'gitWorkspaces.create') {
					const create = parseCreateGitWorkspaceRequest(input)
					operation = { workspaceId: workspace.id, operationId: create.operationId, state: 'completed', result: { kind: 'create', workspace } }
				} else if (method === 'gitWorkspaces.edit') {
					const edit = parseEditGitWorkspaceRequest(input)
					const existing = operations.get(edit.operationId)
					if (existing) {
						return Response.json({ result: existing })
					}
					if (edit.expectedHeadSha !== workspace.headSha) {
						return Response.json({ error: { type: 'conflict', message: 'Head changed' } }, { status: 409 })
					}
					writes++
					workspace = { ...workspace, headSha: (writes === 1 ? 'b' : 'c').repeat(40) }
					operation = {
						workspaceId: workspace.id,
						operationId: edit.operationId,
						state: 'completed',
						result: { kind: 'edit', headSha: workspace.headSha ?? '' },
					}
				} else if (method === 'gitWorkspaces.preview') {
					const preview = parsePreviewGitWorkspaceRequest(input)
					operation = {
						workspaceId: workspace.id,
						operationId: preview.operationId,
						state: 'completed',
						result: {
							kind: 'preview',
							preview: {
								workspaceId: workspace.id,
								requestedSha: preview.expectedHeadSha,
								activeSha: null,
								runId: uuidv7(),
								runStatus: 'pending',
								versionId: null,
								status: 'pending',
								previewOrigin: workspace.previewOrigin,
							},
						},
					}
				} else if (method === 'gitWorkspaces.pullRequest') {
					const pr = parseCreateGitWorkspacePullRequestRequest(input)
					operation = {
						workspaceId: workspace.id,
						operationId: pr.operationId,
						state: 'completed',
						result: { kind: 'pull-request', number: 12, url: 'https://github.com/example/app/pull/12', headSha: pr.expectedHeadSha },
					}
				} else throw new Error('Unexpected RPC')
				operations.set(operation.operationId, operation)
				result = operation
			}
			return Response.json({ result })
		},
	})
	const handler = createGitBuilderHandler({
		origin,
		issuer: auth.fixture.env.ISSUER,
		service: new GitBuilderService([binding], delegation),
		mcpIam: auth.mcpIam,
		browserIam: auth.builderIam,
	})
	const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler })
	let sequence = 0
	async function call(name: string, args: object) {
		const response = await fetch(
			new Request(new URL('/mcp', upstream.url), {
				method: 'POST',
				headers: {
					host: new URL(origin).host,
					origin,
					[PROXY_TOKEN_HEADER]: issued.access_token,
					'content-type': 'application/json',
					accept: 'application/json, text/event-stream',
					'mcp-protocol-version': '2026-07-28',
					'Mcp-Method': 'tools/call',
					'Mcp-Name': name,
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: ++sequence,
					method: 'tools/call',
					params: {
						name,
						arguments: args,
						_meta: {
							'io.modelcontextprotocol/protocolVersion': '2026-07-28',
							'io.modelcontextprotocol/clientInfo': { name: 'git-first-test', version: '1.0.0' },
							'io.modelcontextprotocol/clientCapabilities': {},
						},
					},
				}),
			}),
		)
		expect(response.status).toBe(200)
		return toolResult.parse(await response.json()).result
	}
	try {
		expect((await call('list_bindings', {})).isError).not.toBe(true)
		expect((await call('inspect_binding', { bindingId: binding.id })).structuredContent).toMatchObject({ baseSha: 'a'.repeat(40) })
		const create = { bindingId: binding.id, operationId: uuidv7(), expectedHeadSha: 'a'.repeat(40) }
		expect((await call('create_workspace', create)).isError).toBe(true)
		const initialRequestId = requests.at(-1)
		expect((await call('create_workspace', create)).isError).not.toBe(true)
		expect(requests.at(-1)).toBe(initialRequestId)
		const coordinates = { bindingId: binding.id, workspaceId: workspace.id }
		expect((await call('list_files', { ...coordinates, commitSha: 'a'.repeat(40) })).structuredContent).toMatchObject({
			entries: [{ path: 'src', kind: 'directory' }, { path: 'zerops.yml', kind: 'file' }],
		})
		expect((await call('read_files', { ...coordinates, commitSha: 'a'.repeat(40), paths: ['zerops.yml'] })).isError).not.toBe(true)
		const edit = {
			...coordinates,
			operationId: uuidv7(),
			expectedHeadSha: 'a'.repeat(40),
			message: 'First change',
			files: [{ kind: 'put', path: 'src/index.ts', content: 'first' }],
		}
		expect((await call('apply_changes', edit)).isError).not.toBe(true)
		expect((await call('apply_changes', edit)).isError).not.toBe(true)
		expect(writes).toBe(1)
		expect((await call('apply_changes', { ...edit, message: 'Changed immutable payload' })).isError).toBe(true)
		expect((await call('apply_changes', { ...edit, operationId: uuidv7() })).isError).toBe(true)
		expect((await call('apply_changes', { ...edit, operationId: uuidv7(), expectedHeadSha: 'b'.repeat(40), message: 'Second change' })).isError).not
			.toBe(true)
		expect(writes).toBe(2)
		const preview = { ...coordinates, operationId: uuidv7(), expectedHeadSha: 'c'.repeat(40) }
		expect((await call('start_preview', preview)).isError).not.toBe(true)
		expect((await call('get_operation', { ...coordinates, operationId: preview.operationId })).structuredContent).toMatchObject({
			result: { preview: { requestedSha: 'c'.repeat(40), activeSha: null } },
		})
		expect((await call('get_logs', { ...coordinates, operationId: preview.operationId })).structuredContent).toMatchObject({
			logs: { lines: [{ text: 'Native build queued' }] },
		})
		expect((await call('create_pull_request', { ...preview, operationId: uuidv7(), title: 'Explicit request', body: '' })).isError).not.toBe(true)
		const delegationsBeforeInvalid = requests.length
		const journalBeforeInvalid = JSON.stringify(sqlite.query('SELECT * FROM builder_git_delegations ORDER BY id').all())
		for (
			const files of [
				[{ kind: 'put', path: 'zerops.yml', content: 'unsafe' }],
				[{ kind: 'put', path: 'src/index.ts', content: 'é'.repeat(32769) }],
			]
		) {
			expect((await call('apply_changes', { ...edit, operationId: uuidv7(), files })).structuredContent).toEqual({
				error: 'Invalid request input.',
				status: 400,
			})
		}
		expect(
			(await call('create_pull_request', {
				...preview,
				operationId: uuidv7(),
				title: 'Oversized',
				body: 'é'.repeat(GIT_WORKSPACE_MAX_PR_BODY_BYTES / 2 + 1),
			})).structuredContent,
		).toEqual({ error: 'Invalid request input.', status: 400 })
		expect(requests).toHaveLength(delegationsBeforeInvalid)
		expect(JSON.stringify(sqlite.query('SELECT * FROM builder_git_delegations ORDER BY id').all())).toBe(journalBeforeInvalid)
		expect((await call('get_workspace', { ...coordinates, bindingId: uuidv7() })).isError).toBe(true)
		expect((await call('get_workspace', { ...coordinates, workspaceId: uuidv7() })).isError).toBe(true)
		sqlite.query("UPDATE builder_git_delegations SET expires_at = ? WHERE operation_id = ? AND purpose = 'mutation'").run(
			Math.floor(Date.now() / 1000) - 1,
			edit.operationId,
		)
		expect((await call('apply_changes', edit)).structuredContent).toMatchObject({ status: 403 })
		expect((await call('get_operation', { ...coordinates, operationId: edit.operationId })).isError).not.toBe(true)
		const browserToken = await auth.humanToken()
		const browserAuth = await auth.builderIam.authenticate(new Request(origin, { headers: { [PROXY_TOKEN_HEADER]: browserToken } }))
		if (!browserAuth.ok || browserAuth.context.authentication?.kind !== 'session') throw new Error('Session fixture missing')
		auth.fixture.config.nativeCeilings = [{
			sourceApp: BUILDER_APP_ID,
			principalId: auth.fixture.principal.id,
			authentication: browserAuth.context.authentication,
			downstream: [downstream],
		}]
		auth.fixture.env.OAUTH_CONFIG = JSON.stringify(auth.fixture.config)
		live = createIamDelegationRpc(auth.fixture.env)
		expect((await handler(new Request(`${origin}/`, { headers: { [PROXY_TOKEN_HEADER]: browserToken } }))).status).toBe(200)
		expect(
			(await handler(
				new Request(`${origin}/workspace?bindingId=${binding.id}&workspaceId=${uuidv7()}`, { headers: { [PROXY_TOKEN_HEADER]: browserToken } }),
			)).status,
		).toBe(404)
		expect((await handler(new Request(`${origin}/mcp`, { headers: { [PROXY_TOKEN_HEADER]: await auth.humanToken() } }))).status).not.toBe(200)
		expect(
			(await handler(new Request(`${origin}/mcp`, { headers: { [PROXY_TOKEN_HEADER]: issued.access_token, origin: 'https://foreign.example.test' } })))
				.status,
		).toBe(403)
		for (
			const [host, browserOrigin, expectedStatus] of [
				['foreign.example.test', origin, 400],
				[new URL(origin).host, 'https://foreign.example.test', 403],
			] satisfies [string, string, number][]
		) {
			const response = await fetch(new URL('/mcp', upstream.url), {
				headers: { host, origin: browserOrigin, [PROXY_TOKEN_HEADER]: issued.access_token },
			})
			expect(response.status).toBe(expectedStatus)
		}
		const metadata = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', upstream.url), { headers: { host: new URL(origin).host } })
		expect(await metadata.text()).toContain(`${origin}/mcp`)
		const journal = JSON.stringify(sqlite.query('SELECT * FROM builder_git_delegations').all())
		expect(journal).not.toContain(issued.access_token)
		expect(journal).not.toContain('refresh_token')
		await auth.revoke()
		expect((await call('get_workspace', coordinates)).isError).toBe(true)
	} finally {
		await upstream.stop(true)
		sqlite.close()
		await auth.close()
	}
}, 60000)
