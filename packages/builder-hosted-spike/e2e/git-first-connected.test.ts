import { expect, test } from 'bun:test'
import { z } from 'zod'
import {
	parseGitWorkspace,
	parseGitWorkspaceBinding,
	parseGitWorkspaceFiles,
	parseGitWorkspaceList,
	parseGitWorkspaceOperation,
	parseGitWorkspaceTree,
} from '../../control-contract/src/git-workspace'
import { gitFirstConnected, recipe } from './helpers/git-first-connected'
import { baseSha } from './helpers/git-first-github'

test('Git-first MCP connects signed IAM, Control SQL, Source SQL, GitHub HTTP and two ordinary native preview deployments', async () => {
	const h = await gitFirstConnected()
	try {
		async function call(name: string, input: object) {
			const response = await h.call(name, input)
			expect(
				response.isError,
				`${JSON.stringify(response.content)} ${JSON.stringify(h.controlRequests.at(-1))} ${JSON.stringify(h.github.requests.slice(-4))}`,
			).not.toBe(true)
			return response.structuredContent
		}
		const bindingId = h.binding.id
		expect(await call('list_bindings', {})).toEqual({ items: [{ id: bindingId, label: h.binding.label }] })
		expect(parseGitWorkspaceList(await call('list_workspaces', { bindingId })).items).toEqual([])
		const inspected = parseGitWorkspaceBinding(await call('inspect_binding', { bindingId }))
		expect(inspected.baseSha).toBe(baseSha)
		expect(h.github.mutations()).toEqual([])
		const create = { bindingId, operationId: 'create', expectedHeadSha: inspected.baseSha }
		const created = parseGitWorkspaceOperation(await call('create_workspace', create))
		expect(created, JSON.stringify(h.github.requests)).toMatchObject({ state: 'completed' })
		if (created.state !== 'completed' || created.result.kind !== 'create') throw new Error('Workspace creation incomplete')
		const workspace = created.result.workspace, coordinates = { bindingId, workspaceId: workspace.id }
		expect(workspace.ownerId).toBe(h.auth.fixture.principal.id)
		expect(await call('create_workspace', create)).toEqual(created)
		expect((await h.call('create_workspace', { ...create, expectedHeadSha: 'f'.repeat(40) })).isError).toBe(true)
		expect(h.github.mutations()).toHaveLength(1)
		expect(parseGitWorkspaceTree(await call('list_files', { ...coordinates, commitSha: baseSha })).entries).toEqual([
			{ path: 'src', kind: 'directory' },
			{ path: 'zerops.yaml', kind: 'file' },
		])
		expect(parseGitWorkspaceFiles(await call('read_files', { ...coordinates, commitSha: baseSha, paths: ['src/app.ts', 'zerops.yaml'] })).files)
			.toEqual([{ path: 'src/app.ts', content: 'export const app = 1\n' }, { path: 'zerops.yaml', content: recipe }])
		expect(
			(await h.call('apply_changes', {
				...coordinates,
				operationId: 'recipe',
				expectedHeadSha: baseSha,
				message: 'Forbidden recipe',
				files: [{ kind: 'put', path: 'zerops.yaml', content: 'untrusted' }],
			})).isError,
		).toBe(true)
		expect((await h.call('get_workspace', { ...coordinates, workspaceId: 'foreign' })).isError).toBe(true)
		expect((await h.call('get_workspace', { ...coordinates, bindingId: 'foreign' })).isError).toBe(true)
		const foreign = await h.foreignToken(), foreignBefore = h.github.mutations().length
		expect((await h.call('get_workspace', coordinates, foreign)).isError).toBe(true)
		expect(h.controlRequests.at(-1)).toMatchObject({ method: 'gitWorkspaces.get', status: 404 })
		expect(
			(await h.call('apply_changes', {
				...coordinates,
				operationId: 'foreign-edit',
				expectedHeadSha: baseSha,
				message: 'Foreign user',
				files: [{ kind: 'put', path: 'src/app.ts', content: 'foreign' }],
			}, foreign)).isError,
		).toBe(true)
		expect(h.github.mutations()).toHaveLength(foreignBefore)
		let head = baseSha
		const edited: string[] = []
		for (const iteration of [1, 2]) {
			const edit = {
				...coordinates,
				operationId: `edit-${iteration}`,
				expectedHeadSha: head,
				message: `Edit ${iteration}`,
				files: [{ kind: 'put', path: 'src/app.ts', content: `export const app = ${iteration + 1}\n` }],
			}
			const receipt = parseGitWorkspaceOperation(await call('apply_changes', edit))
			if (receipt.state !== 'completed' || receipt.result.kind !== 'edit') throw new Error('Edit incomplete')
			head = receipt.result.headSha
			edited.push(head)
			expect(await call('apply_changes', edit)).toEqual(receipt)
			expect((await h.call('apply_changes', { ...edit, message: 'Conflicting retry' })).isError).toBe(true)
			expect(parseGitWorkspace(await call('get_workspace', coordinates)).headSha).toBe(head)
			expect(h.github.refs.get(workspace.workingRef.slice('refs/heads/'.length))).toBe(head)
			const preview = parseGitWorkspaceOperation(
				await call('start_preview', { ...coordinates, operationId: `preview-${iteration}`, expectedHeadSha: head }),
			)
			expect(preview).toMatchObject({
				state: 'completed',
				result: { kind: 'preview', preview: { requestedSha: head, activeSha: null, status: 'pending' } },
			})
			if (iteration === 2) {
				expect(parseGitWorkspaceOperation(await call('get_operation', { ...coordinates, operationId: 'preview-2' }))).toMatchObject({
					state: 'completed',
					result: { kind: 'preview', preview: { requestedSha: head, activeSha: edited[0], versionId: 'version-1', status: 'pending' } },
				})
			}
			if (preview.state !== 'completed' || preview.result.kind !== 'preview') throw new Error('Preview receipt missing')
			const runId = preview.result.preview.runId
			expect(runId).not.toBeNull()
			if (runId === null) throw new Error('Preview run ID missing')
			expect(h.queue).toEqual(iteration === 1 ? [{ runId }] : [{ runId }, { runId }])
			expect((await h.deployQueued()).map(run => run.status)).toEqual(iteration === 1 ? ['succeeded'] : ['succeeded', 'skipped'])
			const observed = parseGitWorkspaceOperation(await call('get_operation', { ...coordinates, operationId: `preview-${iteration}` }))
			expect(observed).toMatchObject({
				state: 'completed',
				result: {
					kind: 'preview',
					preview: { requestedSha: head, activeSha: head, versionId: `version-${iteration}`, status: 'active', runStatus: 'succeeded' },
				},
			})
			// Provider success and uploaded bytes are evidence of delivery plumbing, not a running application.
			expect(h.cloud.uploads).toHaveLength(iteration)
			expect(h.cloud.uploads[iteration - 1]?.files.get('src/app.ts')).toBe(`export const app = ${iteration + 1}\n`)
			expect(h.cloud.uploads[iteration - 1]?.files.get('zerops.yaml')).toContain('setup: app')
			const log = z.object({ logs: z.object({ done: z.boolean(), status: z.string(), lines: z.array(z.object({ text: z.string() })) }) }).parse(
				await call('get_logs', { ...coordinates, operationId: `preview-${iteration}` }),
			)
			expect(log.logs).toMatchObject({ done: true, status: 'succeeded' })
			expect(log.logs.lines.some(line => line.text.includes('trigger-deploy'))).toBe(true)
			expect(h.github.requests.filter(request => request.path.endsWith('/pulls') && request.method === 'POST')).toEqual([])
		}
		const beforeStale = h.github.mutations().length
		expect(parseGitWorkspaceFiles(await call('read_files', { ...coordinates, commitSha: baseSha, paths: ['src/app.ts'] })).files).toEqual([
			{ path: 'src/app.ts', content: 'export const app = 1\n' },
		])
		h.cloud.setActiveVersion('foreign-unrecorded-version')
		expect(parseGitWorkspaceOperation(await call('get_operation', { ...coordinates, operationId: 'preview-2' }))).toMatchObject({
			state: 'completed',
			result: { kind: 'preview', preview: { requestedSha: head, activeSha: null, versionId: null, status: 'indeterminate' } },
		})
		h.cloud.setActiveVersion('version-2')
		expect(
			(await h.call('apply_changes', {
				...coordinates,
				operationId: 'stale',
				expectedHeadSha: baseSha,
				message: 'Stale sibling',
				files: [{ kind: 'put', path: 'src/app.ts', content: 'stale' }],
			})).isError,
		).toBe(true)
		expect(h.github.mutations()).toHaveLength(beforeStale)
		const runs = await h.control.repositories.runs.listRuns({ limit: 10 })
		expect(runs).toHaveLength(2)
		expect(runs.map(run => run.commit_sha).sort()).toEqual([...edited].sort())
		expect(runs.map(run => run.external_run_id).sort()).toEqual(['version-1', 'version-2'])
		expect(
			runs.every(run => run.app_id === h.binding.appId && run.env === h.binding.env && run.ref === workspace.workingRef && run.status === 'succeeded'),
		).toBe(true)
		expect(h.cloud.requests.filter(request => request.path.endsWith('/import'))).toEqual([])
		expect(h.cloud.requests.filter(request => request.method === 'POST' && request.path.endsWith('/app-version')).map(request => request.path)).toEqual(
			['/service-stack/service-1/app-version', '/service-stack/service-1/app-version'],
		)
		const environment = await h.control.repositories.registry.getAppEnv(h.binding.appId, h.binding.env)
		expect(environment?.namespace_id).toBe('workspace-ns')
		expect(environment?.provider_target_json).toContain('service-1')
		expect(h.cloud.requests.some(request => request.path.endsWith('/user-data') && JSON.stringify(request.body).includes('FABRIKA_APP_ORIGIN'))).toBe(
			true,
		)
		h.restart()
		const prInput = {
			...coordinates,
			operationId: 'explicit-pr',
			expectedHeadSha: head,
			title: 'Application changes',
			body: 'Explicitly requested after both previews.',
		}
		const pr = parseGitWorkspaceOperation(await call('create_pull_request', prInput))
		expect(pr).toMatchObject({ state: 'completed', result: { kind: 'pull-request', number: 1, headSha: head } })
		expect(await call('create_pull_request', prInput)).toEqual(pr)
		expect(h.github.requests.filter(request => request.path.endsWith('/pulls') && request.method === 'POST')).toHaveLength(1)
		h.github.loseUpdate()
		const lost = {
			...coordinates,
			operationId: 'lost-response',
			expectedHeadSha: head,
			message: 'Recover durable receipt',
			files: [{ kind: 'put', path: 'src/app.ts', content: 'export const app = 4\n' }],
		}
		expect(parseGitWorkspaceOperation(await call('apply_changes', lost)).state).toBe('indeterminate')
		expect((await h.sourceDb.prepare("SELECT operation_id FROM source_mutation_intents WHERE state = 'unknown'").all()).results).toHaveLength(1)
		const effects = h.github.mutations().length
		h.restart()
		const recovered = parseGitWorkspaceOperation(await call('get_operation', { ...coordinates, operationId: lost.operationId }))
		expect(recovered).toMatchObject({
			state: 'completed',
			result: { kind: 'edit', headSha: h.github.refs.get(workspace.workingRef.slice('refs/heads/'.length)) },
		})
		expect(await call('apply_changes', lost)).toEqual(recovered)
		expect((await h.sourceDb.prepare("SELECT operation_id FROM source_mutation_intents WHERE state = 'unknown'").all()).results).toEqual([])
		const durable = await h.control.repositories.gitWorkspaces.operation(lost.operationId)
		expect(durable === null ? null : parseGitWorkspaceOperation(JSON.parse(durable.result_json))).toEqual(recovered)
		expect(h.github.mutations()).toHaveLength(effects)
		expect(h.github.requests.some(request => request.path.endsWith('/merge'))).toBe(false)
		expect(h.auth.harness.sqlite.query('SELECT id FROM iam_delegations').all().length).toBeGreaterThan(5)
	} finally {
		await h.close()
	}
}, 60000)
