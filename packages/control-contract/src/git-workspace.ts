import type { RpcProcedureContract } from '@fabrika/app'
import { deliveryJsonSha256 } from './delivery-digest.js'
import {
	deliveryCommit,
	deliveryRef,
	parseDeliveryDelegatedActor,
	parseDeliveryRegistrationIdentity,
	parseDeliverySourceBinding,
} from './delivery-evidence.js'
import type { DeliveryDelegatedActorDto, DeliveryRegistrationIdentityDto, DeliverySourceBindingDto } from './delivery-evidence.js'
import { deliveryIdentifier, deliveryInteger, deliveryObject, deliveryOrganization, deliveryString } from './delivery-policy.js'
import type { RunDto } from './index.js'
import type { ControlRpcContract } from './rpc.js'

export const GIT_WORKSPACE_MAX_PATHS = 100
export const GIT_WORKSPACE_MAX_FILE_BYTES = 64 * 1024
export const GIT_WORKSPACE_MAX_BATCH_BYTES = 256 * 1024
export const GIT_WORKSPACE_MAX_PR_BODY_BYTES = 16 * 1024

export interface GetGitWorkspaceBindingRequest {
	readonly bindingId: string
}

export interface GitWorkspaceBindingDto {
	readonly bindingId: string
	readonly repository: { readonly owner: string; readonly name: string }
	readonly baseRef: string
	readonly baseSha: string
	readonly appId: string
	readonly env: string
	readonly previewOrigin: string | null
}

/** Metadata only: file contents and their history belong to Git. */
export interface GitWorkspaceDto {
	readonly id: string
	readonly bindingId: string
	readonly ownerId: string
	readonly repository: { readonly owner: string; readonly name: string }
	readonly baseRef: string
	readonly workingRef: string
	readonly appId: string
	readonly env: string
	readonly previewOrigin: string | null
	readonly headSha: string | null
}

export interface ListGitWorkspacesRequest {
	readonly bindingId: string
	readonly cursor?: string
	readonly limit?: number
}

export interface GitWorkspaceListDto {
	readonly items: readonly GitWorkspaceDto[]
	readonly nextCursor: string | null
}

/** operationId is the idempotency key; changing its immutable payload must conflict. */
export interface CreateGitWorkspaceRequest {
	readonly bindingId: string
	readonly operationId: string
	/** The resolved base commit from which Control's chosen working branch is created. */
	readonly expectedHeadSha: string
}

export interface GetGitWorkspaceRequest {
	readonly workspaceId: string
}

export interface ReadGitWorkspaceFilesRequest extends GetGitWorkspaceRequest {
	readonly commitSha: string
	readonly paths: readonly string[]
}

export interface ListGitWorkspaceFilesRequest extends GetGitWorkspaceRequest {
	readonly commitSha: string
	/** Omit for the repository root; otherwise use a repository-relative directory. */
	readonly directory?: string
}

export interface GitWorkspaceTreeEntryDto {
	readonly path: string
	readonly kind: 'file' | 'directory' | 'unsupported'
}

/** Immediate children only. Refuse oversized or upstream-truncated listings; never slice them. */
export interface GitWorkspaceTreeDto {
	readonly workspaceId: string
	readonly commitSha: string
	readonly entries: readonly GitWorkspaceTreeEntryDto[]
}

export type GitWorkspaceFileEditDto =
	| { readonly kind: 'put'; readonly path: string; readonly content: string }
	| { readonly kind: 'delete'; readonly path: string }

export interface EditGitWorkspaceRequest extends GetGitWorkspaceRequest {
	readonly operationId: string
	readonly expectedHeadSha: string
	readonly message: string
	readonly files: readonly GitWorkspaceFileEditDto[]
}

export interface PreviewGitWorkspaceRequest extends GetGitWorkspaceRequest {
	readonly operationId: string
	readonly expectedHeadSha: string
}

export interface CreateGitWorkspacePullRequestRequest extends PreviewGitWorkspaceRequest {
	readonly title: string
	readonly body: string
}

export interface GetGitWorkspaceOperationRequest extends GetGitWorkspaceRequest {
	readonly operationId: string
}

export interface GitWorkspaceFilesDto {
	readonly workspaceId: string
	readonly commitSha: string
	/** Null means the path does not exist at this exact commit. */
	readonly files: readonly { readonly path: string; readonly content: string | null }[]
}

export interface GitWorkspacePreviewDto {
	readonly workspaceId: string
	readonly requestedSha: string
	readonly activeSha: string | null
	/** Standard Delivery run for requestedSha, not evidence of the active version. */
	readonly runId: RunDto['id'] | null
	readonly runStatus: RunDto['status'] | null
	/** Observed active provider version identity; independent of the requested run. */
	readonly versionId: string | null
	readonly status: 'pending' | 'building' | 'active' | 'failed' | 'indeterminate'
	readonly previewOrigin: string | null
}

export type GitWorkspaceResultDto =
	| { readonly kind: 'create'; readonly workspace: GitWorkspaceDto }
	| { readonly kind: 'edit'; readonly headSha: string }
	| { readonly kind: 'preview'; readonly preview: GitWorkspacePreviewDto }
	| { readonly kind: 'pull-request'; readonly number: number; readonly url: string; readonly headSha: string }

/** Indeterminate effects require reconciliation, never a timeout-based retry. */
export type GitWorkspaceOperationDto =
	& { readonly workspaceId: string; readonly operationId: string }
	& (
		| { readonly state: 'not-found' | 'pending' | 'running' | 'indeterminate' }
		| { readonly state: 'failed'; readonly failureCode: string }
		| { readonly state: 'completed'; readonly result: GitWorkspaceResultDto }
	)

/** Opt-in composition; inherited runs.get/log/tail expose the preview's standard Delivery run. */
export interface GitWorkspaceControlRpcContract extends ControlRpcContract {
	gitWorkspaces: {
		binding: RpcProcedureContract<GetGitWorkspaceBindingRequest, GitWorkspaceBindingDto>
		list: RpcProcedureContract<ListGitWorkspacesRequest, GitWorkspaceListDto>
		create: RpcProcedureContract<CreateGitWorkspaceRequest, GitWorkspaceOperationDto>
		get: RpcProcedureContract<GetGitWorkspaceRequest, GitWorkspaceDto>
		readFiles: RpcProcedureContract<ReadGitWorkspaceFilesRequest, GitWorkspaceFilesDto>
		listFiles: RpcProcedureContract<ListGitWorkspaceFilesRequest, GitWorkspaceTreeDto>
		edit: RpcProcedureContract<EditGitWorkspaceRequest, GitWorkspaceOperationDto>
		preview: RpcProcedureContract<PreviewGitWorkspaceRequest, GitWorkspaceOperationDto>
		pullRequest: RpcProcedureContract<CreateGitWorkspacePullRequestRequest, GitWorkspaceOperationDto>
		operation: RpcProcedureContract<GetGitWorkspaceOperationRequest, GitWorkspaceOperationDto>
	}
}

/** Private Control → Source authority, resolved from persisted bindings and verified IAM identity. */
export interface GitWorkspaceSourceBindingRequest {
	readonly bindingId: string
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly actor: DeliveryDelegatedActorDto
}

/** Workspace authority exists only after Control assigns a workspace and working ref. */
export interface GitWorkspaceSourceAuthorityDto {
	readonly workspaceId: string
	readonly bindingId: string
	readonly workingRef: string
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly actor: DeliveryDelegatedActorDto
}

export type GitWorkspaceSourceOperationDto =
	| { readonly kind: 'create'; readonly request: CreateGitWorkspaceRequest }
	| { readonly kind: 'get'; readonly request: GetGitWorkspaceRequest }
	| { readonly kind: 'read-files'; readonly request: ReadGitWorkspaceFilesRequest }
	| { readonly kind: 'list-files'; readonly request: ListGitWorkspaceFilesRequest }
	| { readonly kind: 'edit'; readonly request: EditGitWorkspaceRequest }
	| { readonly kind: 'pull-request'; readonly request: CreateGitWorkspacePullRequestRequest }
	| { readonly kind: 'status'; readonly request: GetGitWorkspaceOperationRequest }

export interface GitWorkspaceSourceRequestDto {
	readonly authority: GitWorkspaceSourceAuthorityDto
	readonly operation: GitWorkspaceSourceOperationDto
}

export type GitWorkspaceSourceRequest<K extends GitWorkspaceSourceOperationDto['kind']> =
	& { readonly authority: GitWorkspaceSourceAuthorityDto }
	& { readonly operation: Extract<GitWorkspaceSourceOperationDto, { readonly kind: K }> }

/** Source persists the complete mutation envelope, including immutable actor and binding authority. */
export interface GitWorkspaceSourcePort {
	inspectBinding(input: GitWorkspaceSourceBindingRequest): Promise<GitWorkspaceBindingDto>
	create(input: GitWorkspaceSourceRequest<'create'>): Promise<GitWorkspaceOperationDto>
	/** Observe the live working-ref head and verify workspace ancestry without mutating Git. */
	get(input: GitWorkspaceSourceRequest<'get'>): Promise<GitWorkspaceDto>
	readFiles(input: GitWorkspaceSourceRequest<'read-files'>): Promise<GitWorkspaceFilesDto>
	listFiles(input: GitWorkspaceSourceRequest<'list-files'>): Promise<GitWorkspaceTreeDto>
	edit(input: GitWorkspaceSourceRequest<'edit'>): Promise<GitWorkspaceOperationDto>
	pullRequest(input: GitWorkspaceSourceRequest<'pull-request'>): Promise<GitWorkspaceOperationDto>
	/** Compare the entire authority against the stored effect before returning its receipt. */
	status(input: GitWorkspaceSourceRequest<'status'>): Promise<GitWorkspaceOperationDto>
}

function safeGitWorkspacePath(value: unknown): string {
	const path = deliveryString({ path: value }, 'path', 1024)
	if (/[\\\s:%]/.test(path) || /[\uD800-\uDFFF]/u.test(path)) {
		throw new Error('invalid Git workspace path')
	}
	const parts = path.split('/')
	if (parts.some((part) => part === '' || part === '.' || part === '..' || part.endsWith('.') || part.endsWith(' '))) {
		throw new Error('invalid Git workspace path')
	}
	return path
}

export function parseGitWorkspaceReadPath(value: unknown): string {
	const path = safeGitWorkspacePath(value)
	if (
		path.split('/').some((part) => {
			const lower = part.toLowerCase()
			return ['.git', '.ssh', '.aws', '.netrc', '.npmrc', '.pypirc', '.git-credentials', 'credentials', 'credentials.json'].includes(lower)
				|| (lower === '.env' || (lower.startsWith('.env.') && !['.env.example', '.env.sample', '.env.template'].includes(lower)))
				|| /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/.test(lower)
				|| /\.(?:pem|key|p12|pfx|tfstate)(?:\.|$)/.test(lower)
		})
	) throw new Error('sensitive Git workspace read path')
	return path
}

export function parseGitWorkspacePath(value: unknown): string {
	const path = safeGitWorkspacePath(value)
	const lower = path.split('/').map((part) => part.toLowerCase())
	if (
		lower.some((part) =>
			['.git', '.gitmodules', '.gitattributes', '.github', '.fabrika', '.terraform', 'infrastructure', 'infra', 'terraform'].includes(part)
			|| /^(?:fabrika\.config|oblaka|wrangler|zerops(?:-import)?|docker-compose|compose)(?:\.|$)/.test(part)
			|| /^(?:dockerfile|containerfile|caddyfile)(?:\.|$)/.test(part)
			|| /\.(?:tf|tfvars)$/.test(part)
		)
	) throw new Error('protected Git workspace path')
	return path
}

function fileContent(value: unknown): string {
	if (
		typeof value !== 'string' || value.includes('\u0000') || /[\uD800-\uDFFF]/u.test(value)
		|| new TextEncoder().encode(value).byteLength > GIT_WORKSPACE_MAX_FILE_BYTES
	) {
		throw new Error('invalid Git workspace file content')
	}
	return value
}

function boundedFiles<T extends { readonly path: string; readonly content?: string | null }>(files: readonly T[]): readonly T[] {
	if (files.length === 0 || files.length > GIT_WORKSPACE_MAX_PATHS) throw new Error('invalid Git workspace path count')
	const paths = new Set<string>()
	let bytes = 0
	for (const file of files) {
		if (paths.has(file.path)) throw new Error('duplicate Git workspace path')
		paths.add(file.path)
		bytes += new TextEncoder().encode(file.path).byteLength + new TextEncoder().encode(file.content ?? '').byteLength
	}
	if (bytes > GIT_WORKSPACE_MAX_BATCH_BYTES) throw new Error('Git workspace batch too large')
	return files
}

function array(value: unknown): readonly unknown[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > GIT_WORKSPACE_MAX_PATHS) throw new Error('invalid Git workspace files')
	return value
}

export function parseGitWorkspaceFileEdit(value: unknown): GitWorkspaceFileEditDto {
	const data = deliveryObject(value, ['kind', 'path', 'content'])
	const kind: unknown = Reflect.get(data, 'kind')
	const path = parseGitWorkspacePath(Reflect.get(data, 'path'))
	if (kind === 'put') return { kind, path, content: fileContent(Reflect.get(data, 'content')) }
	if (kind === 'delete') {
		deliveryObject(data, ['kind', 'path'])
		return { kind, path }
	}
	throw new Error('invalid Git workspace edit kind')
}

export function parseListGitWorkspacesRequest(value: unknown): ListGitWorkspacesRequest {
	const data = deliveryObject(value, ['bindingId', 'cursor', 'limit'])
	const limit = Object.hasOwn(data, 'limit') ? deliveryInteger(data, 'limit', 1) : undefined
	if (limit !== undefined && limit > 100) throw new Error('invalid Git workspace list limit')
	return {
		bindingId: deliveryIdentifier(data, 'bindingId'),
		...(Object.hasOwn(data, 'cursor') ? { cursor: deliveryString(data, 'cursor', 512) } : {}),
		...(limit === undefined ? {} : { limit }),
	}
}

export function parseGetGitWorkspaceBindingRequest(value: unknown): GetGitWorkspaceBindingRequest {
	const data = deliveryObject(value, ['bindingId'])
	return { bindingId: deliveryIdentifier(data, 'bindingId') }
}

export function parseGitWorkspaceSourceBindingRequest(value: unknown): GitWorkspaceSourceBindingRequest {
	const data = deliveryObject(value, ['bindingId', 'source', 'registration', 'actor'])
	const source = parseDeliverySourceBinding(Reflect.get(data, 'source'))
	const registration = parseDeliveryRegistrationIdentity(Reflect.get(data, 'registration'))
	if (source.provider !== registration.provider) throw new Error('Git workspace source binding provider mismatch')
	return {
		bindingId: deliveryIdentifier(data, 'bindingId'),
		source,
		registration,
		actor: parseDeliveryDelegatedActor(Reflect.get(data, 'actor')),
	}
}

export function parseCreateGitWorkspaceRequest(value: unknown): CreateGitWorkspaceRequest {
	const data = deliveryObject(value, ['bindingId', 'operationId', 'expectedHeadSha'])
	return {
		bindingId: deliveryIdentifier(data, 'bindingId'),
		operationId: deliveryIdentifier(data, 'operationId'),
		expectedHeadSha: deliveryCommit(data, 'expectedHeadSha'),
	}
}

export function parseGetGitWorkspaceRequest(value: unknown): GetGitWorkspaceRequest {
	const data = deliveryObject(value, ['workspaceId'])
	return { workspaceId: deliveryIdentifier(data, 'workspaceId') }
}

export function parseReadGitWorkspaceFilesRequest(value: unknown): ReadGitWorkspaceFilesRequest {
	const data = deliveryObject(value, ['workspaceId', 'commitSha', 'paths'])
	const files = boundedFiles(array(Reflect.get(data, 'paths')).map((path) => ({ path: parseGitWorkspaceReadPath(path) })))
	return {
		workspaceId: deliveryIdentifier(data, 'workspaceId'),
		commitSha: deliveryCommit(data, 'commitSha'),
		paths: files.map((file) => file.path),
	}
}

export function parseListGitWorkspaceFilesRequest(value: unknown): ListGitWorkspaceFilesRequest {
	const data = deliveryObject(value, ['workspaceId', 'commitSha', 'directory'])
	return {
		workspaceId: deliveryIdentifier(data, 'workspaceId'),
		commitSha: deliveryCommit(data, 'commitSha'),
		...(Object.hasOwn(data, 'directory') ? { directory: parseGitWorkspaceReadPath(Reflect.get(data, 'directory')) } : {}),
	}
}

export function parseEditGitWorkspaceRequest(value: unknown): EditGitWorkspaceRequest {
	const data = deliveryObject(value, ['workspaceId', 'operationId', 'expectedHeadSha', 'message', 'files'])
	return {
		workspaceId: deliveryIdentifier(data, 'workspaceId'),
		operationId: deliveryIdentifier(data, 'operationId'),
		expectedHeadSha: deliveryCommit(data, 'expectedHeadSha'),
		message: deliveryString(data, 'message', 1024),
		files: boundedFiles(array(Reflect.get(data, 'files')).map(parseGitWorkspaceFileEdit)),
	}
}

export function parsePreviewGitWorkspaceRequest(value: unknown): PreviewGitWorkspaceRequest {
	const data = deliveryObject(value, ['workspaceId', 'operationId', 'expectedHeadSha'])
	return {
		workspaceId: deliveryIdentifier(data, 'workspaceId'),
		operationId: deliveryIdentifier(data, 'operationId'),
		expectedHeadSha: deliveryCommit(data, 'expectedHeadSha'),
	}
}

export function parseCreateGitWorkspacePullRequestRequest(value: unknown): CreateGitWorkspacePullRequestRequest {
	const data = deliveryObject(value, ['workspaceId', 'operationId', 'expectedHeadSha', 'title', 'body'])
	const title = deliveryString(data, 'title', 256)
	if (new TextEncoder().encode(title).byteLength > 256) throw new Error('Git workspace pull request title too large')
	const body = fileContent(Reflect.get(data, 'body'))
	if (new TextEncoder().encode(body).byteLength > GIT_WORKSPACE_MAX_PR_BODY_BYTES) throw new Error('Git workspace pull request body too large')
	return {
		workspaceId: deliveryIdentifier(data, 'workspaceId'),
		operationId: deliveryIdentifier(data, 'operationId'),
		expectedHeadSha: deliveryCommit(data, 'expectedHeadSha'),
		title,
		body,
	}
}

export function parseGetGitWorkspaceOperationRequest(value: unknown): GetGitWorkspaceOperationRequest {
	const data = deliveryObject(value, ['workspaceId', 'operationId'])
	return { workspaceId: deliveryIdentifier(data, 'workspaceId'), operationId: deliveryIdentifier(data, 'operationId') }
}

function branch(data: object, key: string): string {
	const ref = deliveryRef(data, key)
	if (!ref.startsWith('refs/heads/')) throw new Error('Git workspace requires a branch ref')
	return ref
}

function nullableSha(data: object, key: string): string | null {
	return Reflect.get(data, key) === null ? null : deliveryCommit(data, key)
}

function httpsUrl(data: object, key: string): string {
	const value = deliveryString(data, key, 2048)
	const url = new URL(value)
	if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('invalid Git workspace URL')
	return value
}

function previewOrigin(data: object): string | null {
	if (Reflect.get(data, 'previewOrigin') === null) return null
	const value = httpsUrl(data, 'previewOrigin')
	if (new URL(value).origin !== value) throw new Error('invalid Git workspace preview origin')
	return value
}

function parseRepository(value: unknown): GitWorkspaceDto['repository'] {
	const repository = deliveryObject(value, ['owner', 'name'])
	const name = deliveryString(repository, 'name', 100)
	if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') throw new Error('invalid Git workspace repository')
	return { owner: deliveryOrganization(repository, 'owner'), name: name.toLowerCase() }
}

export function parseGitWorkspaceBinding(value: unknown): GitWorkspaceBindingDto {
	const data = deliveryObject(value, ['bindingId', 'repository', 'baseRef', 'baseSha', 'appId', 'env', 'previewOrigin'])
	return {
		bindingId: deliveryIdentifier(data, 'bindingId'),
		repository: parseRepository(Reflect.get(data, 'repository')),
		baseRef: branch(data, 'baseRef'),
		baseSha: deliveryCommit(data, 'baseSha'),
		appId: deliveryIdentifier(data, 'appId'),
		env: deliveryIdentifier(data, 'env'),
		previewOrigin: previewOrigin(data),
	}
}

export function parseGitWorkspace(value: unknown): GitWorkspaceDto {
	const data = deliveryObject(value, ['id', 'bindingId', 'ownerId', 'repository', 'baseRef', 'workingRef', 'appId', 'env', 'previewOrigin', 'headSha'])
	const repository = parseRepository(Reflect.get(data, 'repository'))
	const baseRef = branch(data, 'baseRef')
	const workingRef = branch(data, 'workingRef')
	if (baseRef === workingRef) throw new Error('Git workspace branches must differ')
	return {
		id: deliveryIdentifier(data, 'id'),
		bindingId: deliveryIdentifier(data, 'bindingId'),
		ownerId: deliveryString(data, 'ownerId'),
		repository,
		baseRef,
		workingRef,
		appId: deliveryIdentifier(data, 'appId'),
		env: deliveryIdentifier(data, 'env'),
		previewOrigin: previewOrigin(data),
		headSha: nullableSha(data, 'headSha'),
	}
}

export function parseGitWorkspaceList(value: unknown): GitWorkspaceListDto {
	const data = deliveryObject(value, ['items', 'nextCursor'])
	const items: unknown = Reflect.get(data, 'items')
	if (!Array.isArray(items) || items.length > 100) throw new Error('invalid Git workspace list')
	return {
		items: items.map(parseGitWorkspace),
		nextCursor: Reflect.get(data, 'nextCursor') === null ? null : deliveryString(data, 'nextCursor', 512),
	}
}

export function parseGitWorkspaceFiles(value: unknown): GitWorkspaceFilesDto {
	const data = deliveryObject(value, ['workspaceId', 'commitSha', 'files'])
	const files = array(Reflect.get(data, 'files')).map((value) => {
		const file = deliveryObject(value, ['path', 'content'])
		return {
			path: parseGitWorkspaceReadPath(Reflect.get(file, 'path')),
			content: Reflect.get(file, 'content') === null ? null : fileContent(Reflect.get(file, 'content')),
		}
	})
	return { workspaceId: deliveryIdentifier(data, 'workspaceId'), commitSha: deliveryCommit(data, 'commitSha'), files: boundedFiles(files) }
}

export function parseGitWorkspaceTreeEntry(value: unknown): GitWorkspaceTreeEntryDto {
	const data = deliveryObject(value, ['path', 'kind'])
	const kind: unknown = Reflect.get(data, 'kind')
	if (kind !== 'file' && kind !== 'directory' && kind !== 'unsupported') throw new Error('invalid Git workspace tree entry kind')
	return { path: parseGitWorkspaceReadPath(Reflect.get(data, 'path')), kind }
}

function parentDirectory(path: string): string {
	return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

export function parseGitWorkspaceTree(value: unknown): GitWorkspaceTreeDto {
	const data = deliveryObject(value, ['workspaceId', 'commitSha', 'entries'])
	const values: unknown = Reflect.get(data, 'entries')
	if (!Array.isArray(values) || values.length > GIT_WORKSPACE_MAX_PATHS) throw new Error('invalid Git workspace tree entry count')
	const entries = values.map(parseGitWorkspaceTreeEntry)
	if (entries.length > 0) boundedFiles(entries)
	if (new Set(entries.map((entry) => parentDirectory(entry.path))).size > 1) throw new Error('Git workspace tree must contain immediate siblings')
	return { workspaceId: deliveryIdentifier(data, 'workspaceId'), commitSha: deliveryCommit(data, 'commitSha'), entries }
}

export function assertGitWorkspaceTree(request: ListGitWorkspaceFilesRequest, value: unknown): GitWorkspaceTreeDto {
	const input = parseListGitWorkspaceFilesRequest(request)
	const tree = parseGitWorkspaceTree(value)
	if (
		tree.workspaceId !== input.workspaceId || tree.commitSha !== input.commitSha
		|| tree.entries.some((entry) => parentDirectory(entry.path) !== (input.directory ?? ''))
	) throw new Error('Git workspace tree request mismatch')
	return tree
}

export function parseGitWorkspacePreview(value: unknown): GitWorkspacePreviewDto {
	const data = deliveryObject(value, ['workspaceId', 'requestedSha', 'activeSha', 'runId', 'runStatus', 'versionId', 'status', 'previewOrigin'])
	const status: unknown = Reflect.get(data, 'status')
	if (status !== 'pending' && status !== 'building' && status !== 'active' && status !== 'failed' && status !== 'indeterminate') {
		throw new Error('invalid Git workspace preview status')
	}
	const runStatus: unknown = Reflect.get(data, 'runStatus')
	if (runStatus !== null && runStatus !== 'pending' && runStatus !== 'running' && runStatus !== 'succeeded' && runStatus !== 'failed') {
		throw new Error('invalid Git workspace run status')
	}
	const runId = Reflect.get(data, 'runId') === null ? null : deliveryIdentifier(data, 'runId')
	if ((runId === null) !== (runStatus === null)) throw new Error('Git workspace run identity/status mismatch')
	const requestedSha = deliveryCommit(data, 'requestedSha')
	const activeSha = nullableSha(data, 'activeSha')
	const versionId = Reflect.get(data, 'versionId') === null ? null : deliveryString(data, 'versionId', 256)
	const origin = previewOrigin(data)
	if (status === 'active' && (activeSha !== requestedSha || versionId === null || origin === null)) {
		throw new Error('incomplete active Git workspace preview')
	}
	return { workspaceId: deliveryIdentifier(data, 'workspaceId'), requestedSha, activeSha, runId, runStatus, versionId, status, previewOrigin: origin }
}

export function parseGitWorkspaceResult(value: unknown): GitWorkspaceResultDto {
	const data = deliveryObject(value, ['kind', 'workspace', 'headSha', 'preview', 'number', 'url'])
	const kind: unknown = Reflect.get(data, 'kind')
	if (kind === 'create') {
		deliveryObject(data, ['kind', 'workspace'])
		return { kind, workspace: parseGitWorkspace(Reflect.get(data, 'workspace')) }
	}
	if (kind === 'edit') {
		deliveryObject(data, ['kind', 'headSha'])
		return { kind, headSha: deliveryCommit(data, 'headSha') }
	}
	if (kind === 'preview') {
		deliveryObject(data, ['kind', 'preview'])
		return { kind, preview: parseGitWorkspacePreview(Reflect.get(data, 'preview')) }
	}
	if (kind === 'pull-request') {
		deliveryObject(data, ['kind', 'number', 'url', 'headSha'])
		return { kind, number: deliveryInteger(data, 'number', 1), url: httpsUrl(data, 'url'), headSha: deliveryCommit(data, 'headSha') }
	}
	throw new Error('invalid Git workspace result kind')
}

export function parseGitWorkspaceOperation(value: unknown): GitWorkspaceOperationDto {
	const data = deliveryObject(value, ['workspaceId', 'operationId', 'state', 'failureCode', 'result'])
	const identity = { workspaceId: deliveryIdentifier(data, 'workspaceId'), operationId: deliveryIdentifier(data, 'operationId') }
	const state: unknown = Reflect.get(data, 'state')
	if (state === 'not-found' || state === 'pending' || state === 'running' || state === 'indeterminate') {
		deliveryObject(data, ['workspaceId', 'operationId', 'state'])
		return { ...identity, state }
	}
	if (state === 'failed') {
		deliveryObject(data, ['workspaceId', 'operationId', 'state', 'failureCode'])
		return { ...identity, state, failureCode: deliveryIdentifier(data, 'failureCode') }
	}
	if (state === 'completed') {
		deliveryObject(data, ['workspaceId', 'operationId', 'state', 'result'])
		const result = parseGitWorkspaceResult(Reflect.get(data, 'result'))
		if (
			(result.kind === 'create' && result.workspace.id !== identity.workspaceId)
			|| (result.kind === 'preview' && result.preview.workspaceId !== identity.workspaceId)
		) throw new Error('Git workspace operation result identity mismatch')
		return { ...identity, state, result }
	}
	throw new Error('invalid Git workspace operation state')
}

export function parseGitWorkspaceSourceAuthority(value: unknown): GitWorkspaceSourceAuthorityDto {
	const data = deliveryObject(value, ['workspaceId', 'bindingId', 'workingRef', 'source', 'registration', 'actor'])
	const source = parseDeliverySourceBinding(Reflect.get(data, 'source'))
	const registration = parseDeliveryRegistrationIdentity(Reflect.get(data, 'registration'))
	const workingRef = branch(data, 'workingRef')
	if (source.provider !== registration.provider || source.ref !== workingRef || source.baseRef === workingRef) {
		throw new Error('Git workspace source authority mismatch')
	}
	return {
		workspaceId: deliveryIdentifier(data, 'workspaceId'),
		bindingId: deliveryIdentifier(data, 'bindingId'),
		workingRef,
		source,
		registration,
		actor: parseDeliveryDelegatedActor(Reflect.get(data, 'actor')),
	}
}

export function parseGitWorkspaceSourceOperation(value: unknown): GitWorkspaceSourceOperationDto {
	const data = deliveryObject(value, ['kind', 'request'])
	const kind: unknown = Reflect.get(data, 'kind')
	const request: unknown = Reflect.get(data, 'request')
	if (kind === 'create') return { kind, request: parseCreateGitWorkspaceRequest(request) }
	if (kind === 'get') return { kind, request: parseGetGitWorkspaceRequest(request) }
	if (kind === 'read-files') return { kind, request: parseReadGitWorkspaceFilesRequest(request) }
	if (kind === 'list-files') return { kind, request: parseListGitWorkspaceFilesRequest(request) }
	if (kind === 'edit') return { kind, request: parseEditGitWorkspaceRequest(request) }
	if (kind === 'pull-request') return { kind, request: parseCreateGitWorkspacePullRequestRequest(request) }
	if (kind === 'status') return { kind, request: parseGetGitWorkspaceOperationRequest(request) }
	throw new Error('invalid Git workspace source operation')
}

export function parseGitWorkspaceSourceRequest(value: unknown): GitWorkspaceSourceRequestDto {
	const data = deliveryObject(value, ['authority', 'operation'])
	const authority = parseGitWorkspaceSourceAuthority(Reflect.get(data, 'authority'))
	const operation = parseGitWorkspaceSourceOperation(Reflect.get(data, 'operation'))
	if (operation.kind === 'create') {
		if (operation.request.bindingId !== authority.bindingId) throw new Error('Git workspace binding mismatch')
	} else if (operation.request.workspaceId !== authority.workspaceId) throw new Error('Git workspace source request identity mismatch')
	return { authority, operation }
}

/** Persist this digest with the effect intent; compare it before replaying an operationId. */
export async function gitWorkspaceSourceRequestSha256(value: GitWorkspaceSourceRequestDto): Promise<string> {
	return deliveryJsonSha256(parseGitWorkspaceSourceRequest(value))
}
