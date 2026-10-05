import {
	type CreateGitWorkspacePullRequestRequest,
	type CreateGitWorkspaceRequest,
	type EditGitWorkspaceRequest,
	type GetGitWorkspaceOperationRequest,
	type GitWorkspaceDto,
	type GitWorkspaceOperationDto,
	type GitWorkspaceSourceAuthorityDto,
	type ListGitWorkspaceFilesRequest,
	type ListGitWorkspacesRequest,
	parseDeliverySourceBinding,
	parseGitWorkspace,
	parseGitWorkspaceBinding,
	parseGitWorkspaceFiles,
	parseGitWorkspaceOperation,
	parseGitWorkspaceSourceAuthority,
	parseGitWorkspaceTree,
	type PreviewGitWorkspaceRequest,
	type ReadGitWorkspaceFilesRequest,
} from '@fabrika/control-contract'
import type { JobQueue } from '@fabrika/platform'
import type { ControlProvider } from '@fabrika/provider-contract'
import { ACTIONS } from '../actions'
import { operationDto, workspaceDto, type WorkspaceOperationRow, type WorkspaceRow } from '../db/git-workspaces'
import { deliveryDelegatedActor } from '../delivery-deploy-authorization'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { canAtCoordinates } from '../iam'
import { parseGitHubRepo } from '../repo-source'
import { type ControlJobMessage, providerEnvironment } from '../run-lifecycle'
import { uuidv7 } from '../uuid'
import type { DeliveryWorkflowContext } from './delivery-workflow'
import { fail } from './domain'

export interface GitWorkspaceContext extends DeliveryWorkflowContext {
	readonly provider?: ControlProvider
	readonly namespaceIds?: readonly string[]
	readonly queue: JobQueue<ControlJobMessage>
}

async function binding(c: GitWorkspaceContext, bindingId: string, action: string, workspaceId: string, workingRef: string, observation = false) {
	if (c.namespaceIds === undefined || c.source.gitWorkspaces === undefined) fail(503, 'Git workspaces are not configured')
	if (c.auth.principal?.type !== 'user') fail(403, 'Git workspace requires user authority')
	const actor = deliveryDelegatedActor(c.auth)
	const selected = await c.repositories.builderConnections.find(bindingId)
	if (selected === null || selected.creatorId !== actor.principalId) fail(404, 'source binding not found')
	const { app, environment } = selected.receipt
	if (!canAtCoordinates(c.auth, action, app.id, environment.env, c.resource)) fail(404, 'source binding not found')
	const liveApp = await c.repositories.registry.getApp(app.id)
	const liveEnv = await c.repositories.registry.getAppEnv(app.id, environment.env)
	if (
		liveApp === null || liveEnv === null || liveEnv.provider !== 'zerops' || liveEnv.namespace_id === null
		|| !c.namespaceIds.includes(liveEnv.namespace_id)
		|| liveApp.repo_url !== app.repoUrl || liveApp.default_branch !== app.defaultBranch
		|| liveApp.github_installation_id !== app.githubInstallationId || liveApp.github_connection_id !== app.githubConnectionId
		|| liveEnv.namespace_id !== environment.namespaceId
		|| (!observation && (liveApp.worker_dir !== app.workerDir || liveApp.build_cmd !== app.buildCmd || liveApp.config_path !== app.configPath
			|| liveEnv.domain !== environment.domain || liveEnv.public_origin !== environment.publicOrigin || liveEnv.trigger_ref !== environment.triggerRef))
	) fail(409, 'approved workspace binding changed')
	if (liveEnv.public_origin === null) fail(409, 'workspace public origin is required')
	const namespace = await c.repositories.registry.getDeploymentNamespace(liveEnv.namespace_id)
	if (namespace === null || namespace.state !== 'ready' || namespace.exclusive_app_id !== app.id || namespace.env !== liveEnv.env) {
		fail(409, 'dedicated workspace namespace required')
	}
	const repository = parseGitHubRepo(liveApp.repo_url)
	if (repository === null || liveApp.github_connection_id === null || liveApp.github_installation_id === null) fail(409, 'GitHub binding required')
	const connection = await c.repositories.githubConnections.getConnectionById(liveApp.github_connection_id)
	if (
		connection === null || connection.capability !== 'builder-write' || connection.installationId !== liveApp.github_installation_id
		|| !connection.verifiedRepositories.includes(`${repository.owner.toLowerCase()}/${repository.repo.toLowerCase()}`)
	) fail(409, 'verified builder-write source required')
	const registration = await deliveryRegistrationIdentity(c.repositories, app.id, environment.env)
	const authority: GitWorkspaceSourceAuthorityDto = {
		workspaceId,
		bindingId,
		workingRef,
		actor,
		registration,
		source: parseDeliverySourceBinding({
			provider: 'zerops',
			connectionId: liveApp.github_connection_id,
			installationId: liveApp.github_installation_id,
			owner: repository.owner,
			repository: repository.repo,
			ref: workingRef,
			baseRef: `refs/heads/${liveApp.default_branch}`,
		}),
	}
	return { authority, liveEnv, namespaceId: namespace.id, repository, port: c.source.gitWorkspaces }
}

async function owned(c: GitWorkspaceContext, id: string, action: string, observation = false) {
	const row = await c.repositories.gitWorkspaces.get(id)
	if (row === null || row.owner_id !== c.auth.principal?.id) fail(404, 'workspace not found')
	const workspace = workspaceDto(row)
	const resolved = await binding(c, workspace.bindingId, action, workspace.id, workspace.workingRef, observation)
	if (resolved.namespaceId !== row.namespace_id || (!observation && resolved.authority.registration.sha256 !== row.registration_sha256)) {
		fail(409, 'workspace recipe or coordinates changed')
	}
	return { ...resolved, workspace, row }
}

export async function getGitWorkspace(c: GitWorkspaceContext, id: string): Promise<GitWorkspaceDto> {
	const selected = await owned(c, id, ACTIONS.SOURCE_WORKSPACE_READ)
	return observeWorkspaceHead(c, selected.workspace, selected.authority)
}

async function observeWorkspaceHead(
	c: GitWorkspaceContext,
	expected: GitWorkspaceDto,
	authority: GitWorkspaceSourceAuthorityDto,
): Promise<GitWorkspaceDto> {
	if (c.source.gitWorkspaces === undefined) fail(503, 'Git workspace Source unavailable')
	const observed = parseGitWorkspace(
		await c.source.gitWorkspaces.get({ authority, operation: { kind: 'get', request: { workspaceId: expected.id } } }),
	)
	assertWorkspaceIdentity(observed, expected)
	return { ...expected, headSha: observed.headSha }
}

function assertWorkspaceIdentity(observed: GitWorkspaceDto, expected: GitWorkspaceDto): void {
	if (
		observed.id !== expected.id || observed.bindingId !== expected.bindingId || observed.ownerId !== expected.ownerId
		|| observed.repository.owner !== expected.repository.owner || observed.repository.name !== expected.repository.name
		|| observed.appId !== expected.appId || observed.env !== expected.env
		|| observed.baseRef !== expected.baseRef || observed.workingRef !== expected.workingRef
	) fail(502, 'source workspace response mismatch')
}

export async function authorizeGitWorkspacePreview(c: GitWorkspaceContext, workspaceId: string): Promise<void> {
	await owned(c, workspaceId, ACTIONS.DEPLOY_TRIGGER)
}

export async function getGitWorkspaceBinding(c: GitWorkspaceContext, bindingId: string) {
	const selected = await binding(c, bindingId, ACTIONS.SOURCE_WORKSPACE_READ, 'binding', 'refs/heads/fabrika/binding')
	const { source, registration, actor } = selected.authority
	const result = parseGitWorkspaceBinding(
		await selected.port.inspectBinding({ bindingId, source: { ...source, ref: source.baseRef }, registration, actor }),
	)
	if (
		result.bindingId !== bindingId || result.appId !== registration.appId || result.env !== registration.env
		|| result.baseRef !== source.baseRef || result.repository.owner !== source.owner || result.repository.name !== source.repository
	) fail(502, 'source binding response mismatch')
	return { ...result, previewOrigin: selected.liveEnv.public_origin }
}

export async function listGitWorkspaceFiles(c: GitWorkspaceContext, input: ListGitWorkspaceFilesRequest) {
	const selected = await owned(c, input.workspaceId, ACTIONS.SOURCE_WORKSPACE_READ)
	const result = parseGitWorkspaceTree(
		await selected.port.listFiles({ authority: selected.authority, operation: { kind: 'list-files', request: input } }),
	)
	if (result.workspaceId !== input.workspaceId || result.commitSha !== input.commitSha) fail(502, 'source tree response mismatch')
	return result
}

export async function listGitWorkspaces(c: GitWorkspaceContext, input: ListGitWorkspacesRequest) {
	await binding(c, input.bindingId, ACTIONS.SOURCE_WORKSPACE_READ, 'list', 'refs/heads/fabrika/list')
	const row = await c.repositories.gitWorkspaces.byBinding(input.bindingId)
	const items = row === null || input.cursor !== undefined ? [] : [await getGitWorkspace(c, row.id)]
	return { items, nextCursor: null }
}

async function reserve(
	c: GitWorkspaceContext,
	authority: GitWorkspaceSourceAuthorityDto,
	operationId: string,
	kind: string,
	input: { readonly expectedHeadSha: string },
): Promise<GitWorkspaceOperationDto | null> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ input, authority, kind })))
	const digest = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
	const existing = await c.repositories.gitWorkspaces.operation(operationId)
	if (existing !== null) {
		if (existing.workspace_id !== authority.workspaceId || existing.input_sha256 !== digest) fail(409, 'operation identity changed')
		return operationDto(existing)
	}
	const pending: GitWorkspaceOperationDto = { workspaceId: authority.workspaceId, operationId, state: 'indeterminate' }
	if (kind !== 'create') {
		const row = await c.repositories.gitWorkspaces.get(authority.workspaceId)
		if (row === null) fail(404, 'workspace not found')
		if ((await observeWorkspaceHead(c, workspaceDto(row), authority)).headSha !== input.expectedHeadSha) fail(409, 'workspace head changed')
	}
	const inserted = await c.repositories.gitWorkspaces.reserve({
		operation_id: operationId,
		workspace_id: authority.workspaceId,
		input_sha256: digest,
		authority_json: JSON.stringify(authority),
		run_id: kind === 'preview' ? uuidv7() : null,
		expected_head_sha: input.expectedHeadSha,
		kind,
		result_json: JSON.stringify(pending),
	})
	if (inserted) {
		const row = await c.repositories.gitWorkspaces.get(authority.workspaceId)
		const head = row === null ? null : workspaceDto(row).headSha
		if (kind === 'create' && head !== null) {
			await c.repositories.gitWorkspaces.finish({ ...pending, state: 'failed', failureCode: 'stale-head' })
			fail(409, 'workspace head changed')
		}
		return null
	}
	const previous = await c.repositories.gitWorkspaces.operation(operationId)
	if (previous === null) fail(409, 'workspace has an unresolved operation')
	if (previous.workspace_id !== authority.workspaceId || previous.input_sha256 !== digest) fail(409, 'operation identity changed')
	return operationDto(previous)
}

async function sourceEffect(
	c: GitWorkspaceContext,
	id: string,
	operationId: string,
	kind: 'create' | 'edit' | 'pull-request',
	effect: () => Promise<GitWorkspaceOperationDto>,
): Promise<GitWorkspaceOperationDto> {
	let result: GitWorkspaceOperationDto
	try {
		result = parseGitWorkspaceOperation(await effect())
		if (result.workspaceId !== id || result.operationId !== operationId || (result.state === 'completed' && result.result.kind !== kind)) {
			throw new Error('source response identity mismatch')
		}
		if (result.state === 'not-found') throw new Error('source effect not observed')
	} catch {
		const stored = await c.repositories.gitWorkspaces.operation(operationId)
		return stored === null ? { workspaceId: id, operationId, state: 'indeterminate' } : operationDto(stored)
	}
	let headSha: string | undefined
	if (result.state === 'completed') {
		if (result.result.kind === 'edit') headSha = result.result.headSha
		if (result.result.kind === 'create') {
			const row = await c.repositories.gitWorkspaces.get(id)
			if (row === null || result.result.workspace.headSha === null) throw new Error('workspace creation evidence missing')
			assertWorkspaceIdentity(result.result.workspace, workspaceDto(row))
			headSha = result.result.workspace.headSha
			result = { ...result, result: { kind: 'create', workspace: { ...workspaceDto(row), headSha: result.result.workspace.headSha } } }
		}
	}
	return c.repositories.gitWorkspaces.finish(result, headSha)
}

export async function createGitWorkspace(c: GitWorkspaceContext, input: CreateGitWorkspaceRequest): Promise<GitWorkspaceOperationDto> {
	let row: WorkspaceRow | null = await c.repositories.gitWorkspaces.byBinding(input.bindingId)
	const id = row?.id ?? uuidv7()
	const ref = `refs/heads/workspaces/${id}`
	const selected = await binding(c, input.bindingId, ACTIONS.SOURCE_WORKSPACE_WRITE, id, ref)
	if (row === null) {
		const workspace = parseGitWorkspace({
			id,
			bindingId: input.bindingId,
			ownerId: selected.authority.actor.principalId,
			repository: { owner: selected.repository.owner, name: selected.repository.repo },
			baseRef: selected.authority.source.baseRef,
			workingRef: ref,
			appId: selected.authority.registration.appId,
			env: selected.authority.registration.env,
			previewOrigin: selected.liveEnv.public_origin,
			headSha: null,
		})
		if (!await c.repositories.gitWorkspaces.create(workspace, selected.authority.registration.sha256, selected.namespaceId)) {
			fail(409, 'workspace binding already allocated')
		}
		row = await c.repositories.gitWorkspaces.get(id)
	}
	if (row === null || row.registration_sha256 !== selected.authority.registration.sha256) fail(409, 'workspace registration changed')
	const previous = await reserve(c, selected.authority, input.operationId, 'create', input)
	if (previous !== null) return previous
	return sourceEffect(
		c,
		id,
		input.operationId,
		'create',
		() => selected.port.create({ authority: selected.authority, operation: { kind: 'create', request: input } }),
	)
}

export async function readGitWorkspaceFiles(c: GitWorkspaceContext, input: ReadGitWorkspaceFilesRequest) {
	const selected = await owned(c, input.workspaceId, ACTIONS.SOURCE_WORKSPACE_READ)
	const result = parseGitWorkspaceFiles(
		await selected.port.readFiles({ authority: selected.authority, operation: { kind: 'read-files', request: input } }),
	)
	if (
		result.workspaceId !== input.workspaceId || result.commitSha !== input.commitSha
		|| JSON.stringify(result.files.map((file) => file.path)) !== JSON.stringify(input.paths)
	) {
		fail(502, 'source response mismatch')
	}
	return result
}

export async function editGitWorkspace(c: GitWorkspaceContext, input: EditGitWorkspaceRequest) {
	const selected = await owned(c, input.workspaceId, ACTIONS.SOURCE_WORKSPACE_WRITE)
	const previous = await reserve(c, selected.authority, input.operationId, 'edit', input)
	if (previous !== null) return previous
	return sourceEffect(
		c,
		input.workspaceId,
		input.operationId,
		'edit',
		() => selected.port.edit({ authority: selected.authority, operation: { kind: 'edit', request: input } }),
	)
}

export async function gitWorkspacePullRequest(c: GitWorkspaceContext, input: CreateGitWorkspacePullRequestRequest) {
	const selected = await owned(c, input.workspaceId, ACTIONS.SOURCE_PULL_REQUEST_CREATE)
	const previous = await reserve(c, selected.authority, input.operationId, 'pull-request', input)
	if (previous !== null) return previous
	return sourceEffect(
		c,
		input.workspaceId,
		input.operationId,
		'pull-request',
		() => selected.port.pullRequest({ authority: selected.authority, operation: { kind: 'pull-request', request: input } }),
	)
}

export async function previewGitWorkspace(c: GitWorkspaceContext, input: PreviewGitWorkspaceRequest): Promise<GitWorkspaceOperationDto> {
	if (c.auth.authentication?.kind !== 'delegation') fail(403, 'preview requires a refreshable downstream delegation')
	const selected = await owned(c, input.workspaceId, ACTIONS.DEPLOY_TRIGGER)
	const previous = await reserve(c, selected.authority, input.operationId, 'preview', input)
	if (previous?.state === 'failed') return previous
	const receipt = await c.repositories.gitWorkspaces.operation(input.operationId)
	if (receipt === null) throw new Error('preview receipt is missing')
	return recoverPreview(c, receipt, selected.authority, selected.workspace.previewOrigin)
}

async function recoverPreview(
	c: GitWorkspaceContext,
	receipt: WorkspaceOperationRow,
	authority: GitWorkspaceSourceAuthorityDto,
	previewOrigin: string | null,
): Promise<GitWorkspaceOperationDto> {
	if (receipt.run_id === null || receipt.expected_head_sha === null) return operationDto(receipt)
	const input = {
		id: receipt.run_id,
		appId: authority.registration.appId,
		env: authority.registration.env,
		ref: authority.workingRef,
		commitSha: receipt.expected_head_sha,
		registrationSha256: authority.registration.sha256,
	}
	let run = await c.repositories.runs.getRun(input.id)
	if (run === null) {
		try {
			run = await c.repositories.runs.createRun({ ...input, trigger: 'manual' })
		} catch (error) {
			run = await c.repositories.runs.getRun(input.id)
			if (run === null) throw error
		}
	}
	const evidence = await c.repositories.runs.getDeliveryEvidence(run.id)
	if (
		run.app_id !== input.appId || run.env !== input.env || run.ref !== input.ref || run.commit_sha !== input.commitSha
		|| evidence?.registrationSha256 !== input.registrationSha256 || run.trigger !== 'manual'
	) throw new Error('reserved preview run changed')
	const result: GitWorkspaceOperationDto = {
		workspaceId: receipt.workspace_id,
		operationId: receipt.operation_id,
		state: 'completed',
		result: {
			kind: 'preview',
			preview: {
				workspaceId: receipt.workspace_id,
				requestedSha: input.commitSha,
				activeSha: null,
				runId: run.id,
				runStatus: run.status,
				versionId: null,
				status: 'pending',
				previewOrigin,
			},
		},
	}
	const stored = await c.repositories.gitWorkspaces.finish(result)
	if (run.status === 'pending') await c.queue.send({ runId: run.id })
	return stored
}

export async function gitWorkspaceOperation(c: GitWorkspaceContext, input: GetGitWorkspaceOperationRequest): Promise<GitWorkspaceOperationDto> {
	const selected = await owned(c, input.workspaceId, ACTIONS.SOURCE_WORKSPACE_READ, true)
	const row = await c.repositories.gitWorkspaces.operation(input.operationId)
	if (row === null || row.workspace_id !== input.workspaceId) return { ...input, state: 'not-found' }
	const value: unknown = JSON.parse(row.authority_json)
	const originalAuthority = parseGitWorkspaceSourceAuthority(value)
	if (
		originalAuthority.actor.principalId !== selected.authority.actor.principalId
		|| originalAuthority.actor.actorId !== selected.authority.actor.actorId
		|| originalAuthority.workspaceId !== selected.authority.workspaceId || originalAuthority.bindingId !== selected.authority.bindingId
		|| originalAuthority.workingRef !== selected.authority.workingRef
		|| JSON.stringify(originalAuthority.source) !== JSON.stringify(selected.authority.source)
		|| originalAuthority.registration.appId !== selected.authority.registration.appId
		|| originalAuthority.registration.env !== selected.authority.registration.env
		|| originalAuthority.registration.provider !== selected.authority.registration.provider
	) fail(404, 'operation not found')
	const prior = operationDto(row)
	const result = row.kind === 'preview' && prior.state !== 'failed'
		? await recoverPreview(c, row, originalAuthority, selected.workspace.previewOrigin)
		: prior
	if (result.state === 'completed' && result.result.kind === 'preview') {
		const preview = result.result.preview
		const run = preview.runId === null ? null : await c.repositories.runs.getRun(preview.runId)
		const unresolved = await c.repositories.runs.hasUnresolvedEffect(selected.workspace.appId, selected.workspace.env)
		const active = await observeActiveWorkspace(c, selected.workspace, originalAuthority)
		return {
			...result,
			result: {
				kind: 'preview',
				preview: {
					...preview,
					activeSha: active.commitSha,
					versionId: active.externalId,
					runStatus: run?.status ?? null,
					status: run?.status === 'failed'
						? 'failed'
						: active.commitSha === preview.requestedSha && active.externalId !== null
						? 'active'
						: unresolved && run?.external_run_id === null
						? 'indeterminate'
						: run?.status === 'pending'
						? 'pending'
						: run?.status === 'running'
						? 'building'
						: 'indeterminate',
				},
			},
		}
	}
	if (result.state === 'completed' || result.state === 'failed' || row.kind === 'preview') return result
	if (row.kind !== 'create' && row.kind !== 'edit' && row.kind !== 'pull-request') fail(409, 'invalid operation kind')
	return sourceEffect(
		c,
		input.workspaceId,
		input.operationId,
		row.kind,
		() => selected.port.status({ authority: originalAuthority, operation: { kind: 'status', request: input } }),
	)
}

async function observeActiveWorkspace(c: GitWorkspaceContext, workspace: GitWorkspaceDto, authority: GitWorkspaceSourceAuthorityDto) {
	const unknown = { externalId: null, commitSha: null }
	const observe = c.provider?.observeDeployment
	if (observe === undefined) return unknown
	const app = await c.repositories.registry.getApp(workspace.appId)
	const environment = await c.repositories.registry.getAppEnv(workspace.appId, workspace.env)
	if (app === null || environment === null || environment.provider !== c.provider?.id) return unknown
	try {
		const observed = await observe({
			app: {
				id: app.id,
				source: {
					repoUrl: app.repo_url,
					ref: workspace.workingRef,
					...(app.worker_dir === null ? {} : { workerDir: app.worker_dir }),
					...(app.build_cmd === null ? {} : { buildCommand: app.build_cmd }),
					...(app.config_path === null ? {} : { configPath: app.config_path }),
					...(app.github_connection_id === null ? {} : { githubConnectionId: app.github_connection_id }),
					...(app.github_installation_id === null ? {} : { githubInstallationId: app.github_installation_id }),
				},
			},
			environment: await providerEnvironment(c.repositories.registry, environment),
			signal: c.signal,
		})
		if (observed.externalId === null) return unknown
		if ((await deliveryRegistrationIdentity(c.repositories, workspace.appId, workspace.env)).sha256 !== authority.registration.sha256) return unknown
		const commitSha = await c.repositories.runs.observedCommit({
			appId: workspace.appId,
			env: workspace.env,
			externalId: observed.externalId,
			registrationSha256: authority.registration.sha256,
			ref: workspace.workingRef,
		})
		return commitSha === null ? unknown : { externalId: observed.externalId, commitSha }
	} catch {
		return unknown
	}
}
