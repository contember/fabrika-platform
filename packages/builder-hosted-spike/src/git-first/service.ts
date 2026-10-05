import type { AuthContext } from '@fabrika/auth'
import { z } from 'zod'
import { RpcError } from '../../../app/src/client'
import {
	parseCreateGitWorkspacePullRequestRequest,
	parseCreateGitWorkspaceRequest,
	parseEditGitWorkspaceRequest,
	parseGetGitWorkspaceBindingRequest,
	parseGetGitWorkspaceOperationRequest,
	parseGetGitWorkspaceRequest,
	parseGitWorkspace,
	parseGitWorkspaceBinding,
	parseGitWorkspaceFiles,
	parseGitWorkspaceList,
	parseGitWorkspaceOperation,
	parseGitWorkspaceTree,
	parseListGitWorkspaceFilesRequest,
	parseListGitWorkspacesRequest,
	parsePreviewGitWorkspaceRequest,
	parseReadGitWorkspaceFilesRequest,
} from '../../../control-contract/src/git-workspace'
import type { GitWorkspaceDto } from '../../../control-contract/src/git-workspace'
import { type GitBinding, GitBuilderError } from './config'
import type { GitDelegation } from './delegation'

const runTailSchema = z.object({
	lines: z.array(z.object({ ts: z.number(), stream: z.enum(['stdout', 'stderr', 'meta']), text: z.string() }).strict()).max(10000),
	cursor: z.number().int().nonnegative(),
	done: z.boolean(),
	status: z.enum(['pending', 'running', 'succeeded', 'failed']),
}).strict()

function parseInput<T>(parser: (value: unknown) => T, value: unknown): T {
	try {
		return parser(value)
	} catch {
		throw new GitBuilderError('Invalid request input.', 400)
	}
}

export class GitBuilderService {
	constructor(readonly bindings: readonly GitBinding[], readonly delegation: GitDelegation) {}
	private binding(auth: AuthContext, bindingId: string, action = 'project.read') {
		const binding = this.bindings.find(binding => binding.id === bindingId)
		if (!binding || auth.principal?.type !== 'user' || !auth.can(action, { type: 'binding', value: binding.id })) {
			throw new GitBuilderError('Binding not found.', 404)
		}
		return binding
	}
	private owned(auth: AuthContext, binding: GitBinding, workspace: GitWorkspaceDto) {
		if (
			workspace.bindingId !== binding.id || workspace.appId !== binding.appId || workspace.env !== binding.env
			|| workspace.ownerId !== auth.principal?.id
		) throw new GitBuilderError('Workspace not found.', 404)
		return workspace
	}
	async listBindings(auth: AuthContext, credential: string) {
		const items: { id: string; label: string }[] = []
		for (const candidate of this.bindings) {
			if (!auth.can('project.read', { type: 'binding', value: candidate.id })) continue
			try {
				await this.inspectBinding(auth, credential, { bindingId: candidate.id })
				items.push({ id: candidate.id, label: candidate.label })
			} catch (error) {
				if (error instanceof GitBuilderError && (error.status === 403 || error.status === 404)) continue
				if (error instanceof RpcError && (error.httpStatus === 403 || error.httpStatus === 404)) continue
				throw error
			}
		}
		return { items }
	}
	async inspectBinding(auth: AuthContext, credential: string, raw: unknown) {
		const input = parseInput(parseGetGitWorkspaceBindingRequest, raw)
		const binding = this.binding(auth, input.bindingId)
		const { rpc } = await this.delegation.connect(
			auth,
			credential,
			binding,
			`binding-${binding.id}`,
			'source.workspace.read',
			{ kind: 'binding' },
			true,
		)
		const result = parseGitWorkspaceBinding(await rpc.gitWorkspaces.binding(input))
		if (result.bindingId !== binding.id || result.appId !== binding.appId || result.env !== binding.env) {
			throw new GitBuilderError('Binding not found.', 404)
		}
		return result
	}
	async list(auth: AuthContext, credential: string, raw: unknown) {
		const input = parseInput(parseListGitWorkspacesRequest, raw)
		const binding = this.binding(auth, input.bindingId)
		const { rpc } = await this.delegation.connect(auth, credential, binding, `list-${binding.id}`, 'source.workspace.read', { kind: 'list' }, true)
		const result = parseGitWorkspaceList(await rpc.gitWorkspaces.list(input))
		return { ...result, items: result.items.map(workspace => this.owned(auth, binding, workspace)) }
	}
	private async observer(auth: AuthContext, credential: string, bindingId: string, workspaceId: string) {
		const binding = this.binding(auth, bindingId)
		const { rpc } = await this.delegation.connect(auth, credential, binding, `read-${workspaceId}`, 'source.workspace.read', { workspaceId }, true)
		const workspace = parseGitWorkspace(await rpc.gitWorkspaces.get({ workspaceId }))
		this.owned(auth, binding, workspace)
		return { binding, rpc, workspace }
	}
	async get(auth: AuthContext, credential: string, bindingId: string, raw: unknown) {
		const input = parseInput(parseGetGitWorkspaceRequest, raw)
		return (await this.observer(auth, credential, bindingId, input.workspaceId)).workspace
	}
	async read(auth: AuthContext, credential: string, bindingId: string, raw: unknown) {
		const input = parseInput(parseReadGitWorkspaceFilesRequest, raw)
		const { rpc } = await this.observer(auth, credential, bindingId, input.workspaceId)
		const result = parseGitWorkspaceFiles(await rpc.gitWorkspaces.readFiles(input))
		if (
			result.workspaceId !== input.workspaceId || result.commitSha !== input.commitSha
			|| JSON.stringify(result.files.map(file => file.path)) !== JSON.stringify(input.paths)
		) throw new GitBuilderError('Control file identity mismatch.', 503)
		return result
	}
	async listFiles(auth: AuthContext, credential: string, bindingId: string, raw: unknown) {
		const input = parseInput(parseListGitWorkspaceFilesRequest, raw)
		const { rpc } = await this.observer(auth, credential, bindingId, input.workspaceId)
		const result = parseGitWorkspaceTree(await rpc.gitWorkspaces.listFiles(input))
		if (result.workspaceId !== input.workspaceId || result.commitSha !== input.commitSha) {
			throw new GitBuilderError('Control tree identity mismatch.', 503)
		}
		return result
	}
	async create(auth: AuthContext, credential: string, raw: unknown) {
		const input = parseInput(parseCreateGitWorkspaceRequest, raw)
		const binding = this.binding(auth, input.bindingId, 'project.create')
		this.binding(auth, input.bindingId)
		const { rpc } = await this.delegation.connect(auth, credential, binding, input.operationId, 'source.workspace.write', { kind: 'create', input })
		const result = this.result(input.operationId, await rpc.gitWorkspaces.create(input))
		if (result.state === 'completed' && result.result.kind === 'create') this.owned(auth, binding, result.result.workspace)
		return result
	}
	async edit(auth: AuthContext, credential: string, bindingId: string, raw: unknown) {
		const input = parseInput(parseEditGitWorkspaceRequest, raw)
		const { binding } = await this.observer(auth, credential, bindingId, input.workspaceId)
		this.binding(auth, bindingId, 'project.write')
		const { rpc } = await this.delegation.connect(auth, credential, binding, input.operationId, 'source.workspace.write', { kind: 'edit', input })
		return this.result(input.operationId, await rpc.gitWorkspaces.edit(input), input.workspaceId)
	}
	async preview(auth: AuthContext, credential: string, bindingId: string, raw: unknown) {
		const input = parseInput(parsePreviewGitWorkspaceRequest, raw)
		const { binding } = await this.observer(auth, credential, bindingId, input.workspaceId)
		this.binding(auth, bindingId, 'project.deploy')
		const { rpc } = await this.delegation.connect(auth, credential, binding, input.operationId, 'deploy.trigger', { kind: 'preview', input })
		return this.result(input.operationId, await rpc.gitWorkspaces.preview(input), input.workspaceId)
	}
	async pullRequest(auth: AuthContext, credential: string, bindingId: string, raw: unknown) {
		const input = parseInput(parseCreateGitWorkspacePullRequestRequest, raw)
		const { binding } = await this.observer(auth, credential, bindingId, input.workspaceId)
		this.binding(auth, bindingId, 'project.pull-request.create')
		const { rpc } = await this.delegation.connect(auth, credential, binding, input.operationId, 'source.pull-request.create', {
			kind: 'pull-request',
			input,
		})
		return this.result(input.operationId, await rpc.gitWorkspaces.pullRequest(input), input.workspaceId)
	}
	async operation(auth: AuthContext, credential: string, bindingId: string, raw: unknown) {
		const input = parseInput(parseGetGitWorkspaceOperationRequest, raw)
		const { binding } = await this.observer(auth, credential, bindingId, input.workspaceId)
		const { rpc } = await this.delegation.connect(auth, credential, binding, input.operationId, 'source.workspace.read', {
			kind: 'operation',
			workspaceId: input.workspaceId,
		}, true)
		return this.result(input.operationId, await rpc.gitWorkspaces.operation(input), input.workspaceId)
	}
	async logs(auth: AuthContext, credential: string, bindingId: string, raw: unknown, after?: number) {
		const input = parseInput(parseGetGitWorkspaceOperationRequest, raw)
		const operation = await this.operation(auth, credential, bindingId, input)
		if (operation.state !== 'completed' || operation.result.kind !== 'preview' || !operation.result.preview.runId) return { operation, logs: null }
		const binding = this.binding(auth, bindingId)
		const { rpc } = await this.delegation.connect(auth, credential, binding, input.operationId, 'deploy.read', {
			kind: 'logs',
			workspaceId: input.workspaceId,
		}, true)
		return {
			operation,
			logs: runTailSchema.parse(await rpc.runs.tail({ runId: operation.result.preview.runId, ...(after === undefined ? {} : { after }) })),
		}
	}
	private result(operationId: string, value: unknown, workspaceId?: string) {
		const result = parseGitWorkspaceOperation(value)
		if (result.operationId !== operationId || workspaceId !== undefined && result.workspaceId !== workspaceId) {
			throw new GitBuilderError('Control operation identity mismatch.', 503)
		}
		return result
	}
}
