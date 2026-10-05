import {
	assertGitWorkspaceTree,
	parseGitWorkspace,
	parseGitWorkspaceBinding,
	parseGitWorkspaceFiles,
	parseGitWorkspaceOperation,
	parseGitWorkspaceSourceBindingRequest,
	parseGitWorkspaceSourceRequest,
} from '@fabrika/control-contract'
import type {
	GitWorkspaceDto,
	GitWorkspaceFilesDto,
	GitWorkspaceOperationDto,
	GitWorkspaceSourceAuthorityDto,
	GitWorkspaceSourcePort,
	GitWorkspaceSourceRequest,
	GitWorkspaceSourceRequestDto,
} from '@fabrika/control-contract'
import type { GitWorkspaceBindingDto, GitWorkspaceSourceBindingRequest, GitWorkspaceTreeDto } from '@fabrika/control-contract'
import type { GitHubAppFetch } from '@fabrika/github-app'
import { sourceAbortable } from './kernel-repository'
import { SourceMutationError } from './mutation-store'
import { readSourcePrivateJson, sourcePrivateKeyDigest, sourcePrivateOrigin } from './private-http'
import { SOURCE_GIT_WORKSPACE_BINDING_PATH, SOURCE_GIT_WORKSPACE_MAX_BYTES, SOURCE_GIT_WORKSPACE_PATH } from './workspace-http'

export interface HttpGitWorkspaceSourceClientOptions {
	readonly baseUrl: string
	readonly rpcKey: string
	readonly fetch?: GitHubAppFetch
}

/** No automatic retries: a lost mutation response must be reconciled through status. */
export class HttpGitWorkspaceSourceClient implements GitWorkspaceSourcePort {
	private readonly baseUrl: string
	private readonly fetchImplementation: GitHubAppFetch
	constructor(private readonly options: HttpGitWorkspaceSourceClientOptions) {
		this.baseUrl = sourcePrivateOrigin(options.baseUrl)
		sourcePrivateKeyDigest(options.rpcKey)
		this.fetchImplementation = options.fetch ?? fetch
	}
	create(input: GitWorkspaceSourceRequest<'create'>): Promise<GitWorkspaceOperationDto> {
		return this.mutation(input)
	}
	edit(input: GitWorkspaceSourceRequest<'edit'>): Promise<GitWorkspaceOperationDto> {
		return this.mutation(input)
	}
	pullRequest(input: GitWorkspaceSourceRequest<'pull-request'>): Promise<GitWorkspaceOperationDto> {
		return this.mutation(input)
	}
	status(input: GitWorkspaceSourceRequest<'status'>): Promise<GitWorkspaceOperationDto> {
		return this.mutation(input)
	}
	async get(input: GitWorkspaceSourceRequest<'get'>): Promise<GitWorkspaceDto> {
		const result = parseGitWorkspace(await this.request(input))
		if (!workspaceMatchesAuthority(result, input.authority) || result.headSha === null) throw new SourceMutationError('unavailable')
		return result
	}
	async inspectBinding(raw: GitWorkspaceSourceBindingRequest): Promise<GitWorkspaceBindingDto> {
		const input = parseGitWorkspaceSourceBindingRequest(raw)
		const result = parseGitWorkspaceBinding(await this.send(input, SOURCE_GIT_WORKSPACE_BINDING_PATH, true))
		if (
			result.bindingId !== input.bindingId || result.repository.owner !== input.source.owner || result.repository.name !== input.source.repository
			|| result.baseRef !== input.source.baseRef || result.appId !== input.registration.appId || result.env !== input.registration.env
		) throw new SourceMutationError('unavailable')
		return result
	}
	async listFiles(input: GitWorkspaceSourceRequest<'list-files'>): Promise<GitWorkspaceTreeDto> {
		return assertGitWorkspaceTree(input.operation.request, await this.request(input))
	}

	async readFiles(input: GitWorkspaceSourceRequest<'read-files'>): Promise<GitWorkspaceFilesDto> {
		const result = parseGitWorkspaceFiles(await this.request(input))
		if (
			result.workspaceId !== input.authority.workspaceId || result.commitSha !== input.operation.request.commitSha
			|| result.files.length !== input.operation.request.paths.length
			|| result.files.some((file, index) => file.path !== input.operation.request.paths[index])
		) throw new SourceMutationError('unavailable')
		return result
	}

	private async mutation(input: GitWorkspaceSourceRequest<'create' | 'edit' | 'pull-request' | 'status'>): Promise<GitWorkspaceOperationDto> {
		const raw = await this.request(input)
		let result: GitWorkspaceOperationDto
		try {
			result = parseGitWorkspaceOperation(raw)
		} catch {
			throw new SourceMutationError('outcome-unknown')
		}
		if (result.workspaceId !== input.authority.workspaceId || result.operationId !== input.operation.request.operationId) {
			throw new SourceMutationError('outcome-unknown')
		}
		if (result.state === 'completed' && input.operation.kind !== 'status' && result.result.kind !== input.operation.kind) {
			throw new SourceMutationError('outcome-unknown')
		}
		if (result.state === 'completed' && result.result.kind === 'create') {
			const workspace = result.result.workspace
			if (
				!workspaceMatchesAuthority(workspace, input.authority)
				|| (input.operation.kind === 'create' && workspace.headSha !== input.operation.request.expectedHeadSha)
			) throw new SourceMutationError('outcome-unknown')
		}
		return result
	}

	private async request(raw: GitWorkspaceSourceRequestDto): Promise<unknown> {
		const input = parseGitWorkspaceSourceRequest(raw)
		return this.send(
			input,
			SOURCE_GIT_WORKSPACE_PATH,
			input.operation.kind === 'get' || input.operation.kind === 'read-files' || input.operation.kind === 'list-files'
				|| input.operation.kind === 'status',
		)
	}

	private async send(input: unknown, path: string, readOnly: boolean): Promise<unknown> {
		const body = JSON.stringify(input)
		if (Buffer.byteLength(body) > SOURCE_GIT_WORKSPACE_MAX_BYTES) throw new SourceMutationError('refused')
		const signal = AbortSignal.timeout(125_000)
		let response: Response
		let result: unknown
		try {
			response = await sourceAbortable(
				this.fetchImplementation(`${this.baseUrl}${path}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${this.options.rpcKey}`, 'content-type': 'application/json' },
					body,
					redirect: 'error',
					signal,
				}),
				signal,
			)
			result = await readSourcePrivateJson(response.body, signal, SOURCE_GIT_WORKSPACE_MAX_BYTES)
		} catch {
			throw new SourceMutationError(readOnly ? 'unavailable' : 'outcome-unknown')
		}
		if (!response.ok) {
			const error: unknown = typeof result === 'object' && result !== null ? Reflect.get(result, 'error') : undefined
			const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
			if (code === 'forbidden' || code === 'conflict' || code === 'busy' || code === 'refused' || code === 'unavailable') {
				throw new SourceMutationError(code)
			}
			throw new SourceMutationError(readOnly ? 'unavailable' : 'outcome-unknown')
		}
		return result
	}
}

function workspaceMatchesAuthority(workspace: GitWorkspaceDto, authority: GitWorkspaceSourceAuthorityDto): boolean {
	return workspace.id === authority.workspaceId && workspace.bindingId === authority.bindingId && workspace.ownerId === authority.actor.principalId
		&& workspace.repository.owner === authority.source.owner && workspace.repository.name === authority.source.repository
		&& workspace.workingRef === authority.workingRef && workspace.baseRef === authority.source.baseRef
		&& workspace.appId === authority.registration.appId && workspace.env === authority.registration.env
}
