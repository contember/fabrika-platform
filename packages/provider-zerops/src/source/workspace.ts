import { z } from 'zod'
import { ZEROPS_SOURCE_PROTOCOL_VERSION_V2 } from './constants'
import type { ZeropsSourcePrivateBindingV2, ZeropsSourceRepository } from './types'
import { commitShaSchema, parseSourceWire, privateBindingV2Schema, repositorySchema } from './validation'

/** One private endpoint for every Git workspace operation; `operation.kind` selects it. */
export const ZEROPS_SOURCE_WORKSPACE_PATH_V2 = '/v2/source/workspace'

/** Source writes only branches under this prefix; the default branch is never a write target. */
export const WORKSPACE_BRANCH_PREFIX = 'fabrika/'

export const WORKSPACE_MAX_REQUEST_BYTES = 6 * 1024 * 1024
export const WORKSPACE_MAX_FILE_BYTES = 1024 * 1024
export const WORKSPACE_MAX_CHANGES = 100
export const WORKSPACE_MAX_READ_PATHS = 50
export const WORKSPACE_MAX_TREE_ENTRIES = 5000
export const WORKSPACE_MAX_PATH_LENGTH = 512
export const WORKSPACE_MAX_COMMIT_MESSAGE_BYTES = 8 * 1024
export const WORKSPACE_MAX_PR_TITLE_LENGTH = 256
export const WORKSPACE_MAX_PR_BODY_LENGTH = 65_536

const branchSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/).refine(
	(branch) => !branch.includes('..') && !branch.includes('//') && !branch.endsWith('/') && !branch.endsWith('.lock'),
	'invalid branch name',
)
const workspaceBranchSchema = branchSchema.refine((branch) => branch.startsWith(WORKSPACE_BRANCH_PREFIX), 'not a workspace branch')

/** Repository-relative, forward slashes, no `.`/`..`/empty segments, no leading slash. */
export const workspacePathSchema = z.string().min(1).max(WORKSPACE_MAX_PATH_LENGTH).refine(
	(path) =>
		!path.startsWith('/') && !path.includes('\\') && ![...path].some((character) => character.charCodeAt(0) <= 0x1f || character.charCodeAt(0) === 0x7f)
		&& path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
	'invalid repository path',
)

const target = { binding: privateBindingV2Schema, repository: repositorySchema }

const operationSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('read-branch'), branch: branchSchema }).strict(),
	z.object({ kind: z.literal('create-branch'), branch: workspaceBranchSchema, fromSha: commitShaSchema }).strict(),
	z.object({ kind: z.literal('list-tree'), commitSha: commitShaSchema, directory: workspacePathSchema.optional() }).strict(),
	z.object({ kind: z.literal('read-files'), commitSha: commitShaSchema, paths: z.array(workspacePathSchema).min(1).max(WORKSPACE_MAX_READ_PATHS) })
		.strict(),
	z.object({
		kind: z.literal('commit'),
		branch: workspaceBranchSchema,
		expectedHeadSha: commitShaSchema,
		message: z.string().min(1).refine((message) => new TextEncoder().encode(message).byteLength <= WORKSPACE_MAX_COMMIT_MESSAGE_BYTES),
		author: z.object({ name: z.string().min(1).max(200), email: z.string().min(3).max(320).regex(/^[^\s<>@]+@[^\s<>@]+$/) }).strict(),
		changes: z.array(
			z.object({
				path: workspacePathSchema,
				content: z.string().refine((content) => new TextEncoder().encode(content).byteLength <= WORKSPACE_MAX_FILE_BYTES).nullable(),
			}).strict(),
		).min(1).max(WORKSPACE_MAX_CHANGES).refine((changes) => new Set(changes.map((change) => change.path)).size === changes.length, 'duplicate path'),
	}).strict(),
	z.object({
		kind: z.literal('pull-request'),
		head: workspaceBranchSchema,
		base: branchSchema,
		title: z.string().min(1).max(WORKSPACE_MAX_PR_TITLE_LENGTH),
		body: z.string().max(WORKSPACE_MAX_PR_BODY_LENGTH),
	}).strict(),
])

const requestSchema = z.object({
	protocolVersion: z.literal(ZEROPS_SOURCE_PROTOCOL_VERSION_V2),
	...target,
	operation: operationSchema,
}).strict()

export type ZeropsSourceWorkspaceOperation = z.infer<typeof operationSchema>
export type ZeropsSourceWorkspaceRequest = z.infer<typeof requestSchema>

const treeEntrySchema = z.object({
	path: workspacePathSchema,
	kind: z.enum(['file', 'directory', 'other']),
	size: z.number().int().nonnegative().optional(),
}).strict()

const resultSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('read-branch'), sha: commitShaSchema.nullable() }).strict(),
	z.object({ kind: z.literal('create-branch'), sha: commitShaSchema }).strict(),
	z.object({
		kind: z.literal('list-tree'),
		commitSha: commitShaSchema,
		entries: z.array(treeEntrySchema).max(WORKSPACE_MAX_TREE_ENTRIES),
		truncated: z.boolean(),
	}).strict(),
	z.object({
		kind: z.literal('read-files'),
		commitSha: commitShaSchema,
		files: z.array(z.object({ path: workspacePathSchema, content: z.string().nullable() }).strict()).max(WORKSPACE_MAX_READ_PATHS),
	}).strict(),
	z.object({ kind: z.literal('commit'), sha: commitShaSchema }).strict(),
	z.object({
		kind: z.literal('pull-request'),
		number: z.number().int().positive(),
		url: z.string().url().max(2048),
		created: z.boolean(),
	}).strict(),
])

const responseSchema = z.object({ protocolVersion: z.literal(ZEROPS_SOURCE_PROTOCOL_VERSION_V2), result: resultSchema }).strict()

export type ZeropsSourceWorkspaceResult = z.infer<typeof resultSchema>
export type ZeropsSourceWorkspaceResultOf<K extends ZeropsSourceWorkspaceOperation['kind']> = Extract<ZeropsSourceWorkspaceResult, { kind: K }>
export type ZeropsSourceWorkspaceResponse = z.infer<typeof responseSchema>

export interface ZeropsSourceWorkspaceTarget {
	binding: ZeropsSourcePrivateBindingV2
	repository: ZeropsSourceRepository
}

export function buildZeropsSourceWorkspaceRequest(
	target: ZeropsSourceWorkspaceTarget,
	operation: ZeropsSourceWorkspaceOperation,
): ZeropsSourceWorkspaceRequest {
	return decodeZeropsSourceWorkspaceRequest({ protocolVersion: ZEROPS_SOURCE_PROTOCOL_VERSION_V2, ...target, operation })
}

export function decodeZeropsSourceWorkspaceRequest(value: unknown): ZeropsSourceWorkspaceRequest {
	return parseSourceWire(requestSchema, value, 'source workspace request')
}

export function buildZeropsSourceWorkspaceResponse(result: ZeropsSourceWorkspaceResult): ZeropsSourceWorkspaceResponse {
	return decodeZeropsSourceWorkspaceResponse({ protocolVersion: ZEROPS_SOURCE_PROTOCOL_VERSION_V2, result })
}

export function decodeZeropsSourceWorkspaceResponse(value: unknown): ZeropsSourceWorkspaceResponse {
	return parseSourceWire(responseSchema, value, 'source workspace response')
}

/** Narrow a decoded response to the result of the operation that was sent; a different kind is a protocol error. */
export function workspaceResultOf<K extends ZeropsSourceWorkspaceOperation['kind']>(
	kind: K,
	response: ZeropsSourceWorkspaceResponse,
): ZeropsSourceWorkspaceResultOf<K> {
	if (!isResultOf(kind, response.result)) throw new Error('source workspace response kind mismatch')
	return response.result
}

function isResultOf<K extends ZeropsSourceWorkspaceOperation['kind']>(
	kind: K,
	result: ZeropsSourceWorkspaceResult,
): result is ZeropsSourceWorkspaceResultOf<K> {
	return result.kind === kind
}
