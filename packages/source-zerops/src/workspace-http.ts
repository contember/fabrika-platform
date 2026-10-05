import { parseGitWorkspaceSourceBindingRequest, parseGitWorkspaceSourceRequest } from '@fabrika/control-contract'
import type { GitWorkspaceSourceBindingRequest, GitWorkspaceSourcePort, GitWorkspaceSourceRequestDto } from '@fabrika/control-contract'
import { SourceMutationError } from './mutation-store'
import { readSourcePrivateJson, sourcePrivateResponse } from './private-http'

export const SOURCE_GIT_WORKSPACE_PATH = '/v1/git-workspaces'
export const SOURCE_GIT_WORKSPACE_BINDING_PATH = '/v1/git-workspaces/binding'
// JSON escaping can expand a bounded UTF-8 file batch by six times.
export const SOURCE_GIT_WORKSPACE_MAX_BYTES = 2 * 1024 * 1024

/** Invoked only inside the existing Source RPC-key gate. */
export async function sourceGitWorkspaceHttp(request: Request, port: GitWorkspaceSourcePort | undefined): Promise<Response> {
	try {
		if (port === undefined) throw new SourceMutationError('unavailable')
		let raw: unknown
		try {
			raw = await readSourcePrivateJson(request.body, request.signal, SOURCE_GIT_WORKSPACE_MAX_BYTES)
		} catch {
			return sourcePrivateResponse({ error: { code: 'refused' } }, 1024, 400)
		}
		if (new URL(request.url).pathname === SOURCE_GIT_WORKSPACE_BINDING_PATH) {
			let binding: GitWorkspaceSourceBindingRequest
			try {
				binding = parseGitWorkspaceSourceBindingRequest(raw)
			} catch {
				return sourcePrivateResponse({ error: { code: 'refused' } }, 1024, 400)
			}
			return sourcePrivateResponse(await port.inspectBinding(binding), SOURCE_GIT_WORKSPACE_MAX_BYTES)
		}
		let input: GitWorkspaceSourceRequestDto
		try {
			input = parseGitWorkspaceSourceRequest(raw)
		} catch {
			return sourcePrivateResponse({ error: { code: 'refused' } }, 1024, 400)
		}
		const { authority, operation } = input
		const result = operation.kind === 'create'
			? await port.create({ authority, operation })
			: operation.kind === 'edit'
			? await port.edit({ authority, operation })
			: operation.kind === 'pull-request'
			? await port.pullRequest({ authority, operation })
			: operation.kind === 'read-files'
			? await port.readFiles({ authority, operation })
			: operation.kind === 'get'
			? await port.get({ authority, operation })
			: operation.kind === 'list-files'
			? await port.listFiles({ authority, operation })
			: await port.status({ authority, operation })
		return sourcePrivateResponse(result, SOURCE_GIT_WORKSPACE_MAX_BYTES)
	} catch (error) {
		const code = error instanceof SourceMutationError ? error.code : 'outcome-unknown'
		const status = code === 'forbidden' ? 403 : code === 'unavailable' ? 503 : code === 'outcome-unknown' ? 502 : 409
		return sourcePrivateResponse({ error: { code } }, 1024, status)
	}
}
