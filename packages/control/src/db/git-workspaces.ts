import { type GitWorkspaceDto, type GitWorkspaceOperationDto, parseGitWorkspace, parseGitWorkspaceOperation } from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { uuidv7 } from '../uuid'

export interface WorkspaceRow {
	id: string
	binding_id: string
	owner_id: string
	app_id: string
	env: string
	namespace_id: string
	metadata_json: string
	registration_sha256: string
}

export interface WorkspaceOperationRow {
	operation_id: string
	workspace_id: string
	input_sha256: string
	authority_json: string
	kind: string
	run_id: string | null
	expected_head_sha: string | null
	result_json: string
}

export function workspaceDto(row: WorkspaceRow): GitWorkspaceDto {
	const value: unknown = JSON.parse(row.metadata_json)
	return parseGitWorkspace(value)
}

export function operationDto(row: WorkspaceOperationRow): GitWorkspaceOperationDto {
	const value: unknown = JSON.parse(row.result_json)
	return parseGitWorkspaceOperation(value)
}

export class GitWorkspaceRepository {
	constructor(private readonly db: SqlDatabase) {}

	get(id: string): Promise<WorkspaceRow | null> {
		return this.db.prepare('SELECT * FROM git_workspaces WHERE id = ?').bind(id).first<WorkspaceRow>()
	}

	byBinding(id: string): Promise<WorkspaceRow | null> {
		return this.db.prepare('SELECT * FROM git_workspaces WHERE binding_id = ?').bind(id).first<WorkspaceRow>()
	}

	async create(workspace: GitWorkspaceDto, digest: string, namespaceId: string): Promise<boolean> {
		const result = await this.db.prepare(`INSERT INTO git_workspaces
			(id, binding_id, owner_id, app_id, env, metadata_json, registration_sha256, namespace_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
			.bind(workspace.id, workspace.bindingId, workspace.ownerId, workspace.appId, workspace.env, JSON.stringify(workspace), digest, namespaceId).run()
		return (result.meta.changes ?? 0) > 0
	}

	operation(id: string): Promise<WorkspaceOperationRow | null> {
		return this.db.prepare('SELECT * FROM git_workspace_operations WHERE operation_id = ?').bind(id).first<WorkspaceOperationRow>()
	}

	forRun(id: string): Promise<WorkspaceOperationRow | null> {
		return this.db.prepare('SELECT * FROM git_workspace_operations WHERE run_id = ?').bind(id).first<WorkspaceOperationRow>()
	}

	async reserve(row: WorkspaceOperationRow): Promise<boolean> {
		const result = await this.db.prepare(`INSERT INTO git_workspace_operations
			(operation_id, workspace_id, input_sha256, authority_json, kind, result_json, run_id, expected_head_sha, state)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'indeterminate') ON CONFLICT DO NOTHING`)
			.bind(row.operation_id, row.workspace_id, row.input_sha256, row.authority_json, row.kind, row.result_json, row.run_id, row.expected_head_sha).run()
		return (result.meta.changes ?? 0) > 0
	}

	async finish(result: GitWorkspaceOperationDto, headSha?: string): Promise<GitWorkspaceOperationDto> {
		const token = uuidv7()
		const statements = [
			this.db.prepare(`UPDATE git_workspace_operations SET result_json = ?, state = ?, completion_token = ?
			WHERE operation_id = ? AND workspace_id = ? AND state IN ('pending', 'running', 'indeterminate')`)
				.bind(JSON.stringify(parseGitWorkspaceOperation(result)), result.state, token, result.operationId, result.workspaceId),
		]
		if (headSha !== undefined) {
			if (result.state !== 'completed') throw new Error('only completed source effects update cached heads')
			const row = await this.get(result.workspaceId)
			if (row === null) throw new Error('workspace disappeared')
			statements.push(
				this.db.prepare(`UPDATE git_workspaces SET metadata_json = ? WHERE id = ?
				AND EXISTS (SELECT 1 FROM git_workspace_operations WHERE operation_id = ? AND completion_token = ?)`)
					.bind(JSON.stringify({ ...workspaceDto(row), headSha }), result.workspaceId, result.operationId, token),
			)
		}
		await this.db.batch(statements)
		const stored = await this.operation(result.operationId)
		if (stored === null) throw new Error('operation disappeared')
		return operationDto(stored)
	}
}
