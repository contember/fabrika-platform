import { configurationError, GitHubRepositoryError, responseError } from './errors'
import type { GitHubCommit, GitHubPullRequest, GitHubRef } from './repository-types'
import { hasAsciiControl, isPositiveSafeInteger, objectField } from './validation'

export const MAX_FILE_BYTES = 64 * 1024
export const MAX_CHANGED_FILES = 256
export const MAX_CHANGED_FILE_BYTES = 256 * 1024
export const MAX_BLOB_RESPONSE_BYTES = 96 * 1024
export const MAX_READ_PATHS = 100
// Covers 256 maximum-length changed paths and native API metadata while bounding repository-wide trees.
export const MAX_GIT_METADATA_RESPONSE_BYTES = 1024 * 1024

export function validateSha(value: string): void {
	if (!/^[a-f0-9]{40}$/.test(value)) throw configurationError()
}

export function validateBranch(value: string): void {
	if (
		value.length === 0 || value.length > 200 || value === '@' || value.startsWith('-') || value.includes('..') || value.includes('@{')
		|| hasAsciiControl(value) || /[\s~^:?*[\\]/.test(value)
		|| value.split('/').some((part) => part.length === 0 || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))
	) throw configurationError()
}

export function validateReadPath(value: string): void {
	if (
		value.length === 0 || value.length > 1024 || hasAsciiControl(value) || /[\\\s:%\u0080-\u009F]/.test(value)
		|| /[\uD800-\uDFFF]/u.test(value)
		|| value.split('/').some((part) => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git')
	) throw configurationError()
}

export function validateFilePath(value: string): void {
	validateReadPath(value)
	if (value.toLowerCase() === '.github' || value.toLowerCase() === '.github/workflows' || value.toLowerCase().startsWith('.github/workflows/')) {
		throw configurationError()
	}
}

export function validateAllowedPaths(paths: readonly string[]): readonly string[] {
	if (paths.length === 0 || paths.length > MAX_CHANGED_FILES || new Set(paths).size !== paths.length) throw configurationError()
	for (const path of paths) validateFilePath(path)
	if (paths.some((path) => paths.some((other) => other.startsWith(`${path}/`)))) throw configurationError()
	return [...paths]
}

export function validateText(value: string, maxBytes: number, allowEmpty = false): void {
	if (
		(!allowEmpty && value.trim().length === 0) || new TextEncoder().encode(value).byteLength > maxBytes || value.includes('\0')
		|| /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
	) {
		throw configurationError()
	}
}

export function validateFileContent(value: string): void {
	validateText(value, MAX_FILE_BYTES, true)
	for (const character of value) {
		const code = character.charCodeAt(0)
		if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) throw configurationError()
	}
}

export function decodeBlobContent(body: unknown, expectedSha: string, expectedSize: number): string {
	const size = objectField(body, 'size')
	const content = objectField(body, 'content')
	if (
		objectField(body, 'sha') !== expectedSha || size !== expectedSize || objectField(body, 'encoding') !== 'base64'
		|| typeof content !== 'string' || content.length > MAX_BLOB_RESPONSE_BYTES
	) throw responseError()
	const encoded = content.replace(/\r?\n/g, '')
	if (encoded.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
		throw responseError()
	}
	let text: string
	try {
		const binary = atob(encoded)
		if (binary.length !== expectedSize || btoa(binary) !== encoded) throw responseError()
		const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
		text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
	} catch {
		throw responseError()
	}
	try {
		validateFileContent(text)
	} catch {
		throw new GitHubRepositoryError('rejected')
	}
	return text
}

export function validateNumber(value: number): void {
	if (!isPositiveSafeInteger(value)) throw configurationError()
}

export function decodeSha(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) throw responseError()
	return value
}

export function decodeBranch(value: unknown): string {
	if (typeof value !== 'string') throw responseError()
	try {
		validateBranch(value)
	} catch {
		throw responseError()
	}
	return value
}

export function decodeRef(body: unknown, branch: string): GitHubRef {
	if (objectField(body, 'ref') !== `refs/heads/${branch}` || objectField(objectField(body, 'object'), 'type') !== 'commit') throw responseError()
	return { branch, sha: decodeSha(objectField(objectField(body, 'object'), 'sha')) }
}

export function decodeCommit(body: unknown): GitHubCommit {
	const parents = boundedArray(objectField(body, 'parents'), 10)
	const message = objectField(body, 'message')
	if (typeof message !== 'string' || message.length > 16_384) throw responseError()
	return {
		sha: decodeSha(objectField(body, 'sha')),
		treeSha: decodeSha(objectField(objectField(body, 'tree'), 'sha')),
		parents: parents.map((parent) => decodeSha(objectField(parent, 'sha'))),
		message,
	}
}

export function decodePullRequest(body: unknown, owner: string, repository: string, repositoryId: number): GitHubPullRequest {
	const number = objectField(body, 'number')
	const state = objectField(body, 'state')
	const draft = objectField(body, 'draft')
	const merged = objectField(body, 'merged')
	const mergedAt = objectField(body, 'merged_at')
	const mergeCommitSha = objectField(body, 'merge_commit_sha')
	const url = objectField(body, 'html_url')
	const mergeable = objectField(body, 'mergeable')
	const mergeableState = objectField(body, 'mergeable_state')
	if (
		typeof number !== 'number' || !isPositiveSafeInteger(number) || (state !== 'open' && state !== 'closed') || typeof draft !== 'boolean'
		|| (merged !== undefined && typeof merged !== 'boolean')
		|| (mergeable !== undefined && mergeable !== null && typeof mergeable !== 'boolean')
		|| (mergeableState !== undefined && typeof mergeableState !== 'string')
		|| (mergedAt !== null && (typeof mergedAt !== 'string' || !Number.isFinite(Date.parse(mergedAt))))
		|| url !== `https://github.com/${owner}/${repository}/pull/${number}`
	) throw responseError()
	const isMerged = mergedAt !== null
	if ((merged !== undefined && merged !== isMerged) || (isMerged && (state !== 'closed' || mergeCommitSha === null))) throw responseError()
	const head = decodePullRequestRef(objectField(body, 'head'), owner, repository, repositoryId)
	const base = decodePullRequestRef(objectField(body, 'base'), owner, repository, repositoryId)
	return {
		number,
		url,
		state,
		draft,
		merged: isMerged,
		mergeable: typeof mergeable === 'boolean' ? mergeable : null,
		mergeableState: mergeableState === 'clean' || mergeableState === 'dirty' || mergeableState === 'blocked' || mergeableState === 'behind'
				|| mergeableState === 'unstable' || mergeableState === 'has_hooks' || mergeableState === 'draft'
			? mergeableState
			: 'unknown',
		mergeCommitSha: mergeCommitSha === null ? null : decodeSha(mergeCommitSha),
		head,
		base,
	}
}

function decodePullRequestRef(value: unknown, owner: string, repository: string, repositoryId: number): GitHubRef {
	const repo = objectField(value, 'repo')
	if (
		objectField(repo, 'id') !== repositoryId || objectField(repo, 'name') !== repository
		|| objectField(objectField(repo, 'owner'), 'login') !== owner || objectField(repo, 'full_name') !== `${owner}/${repository}`
	) throw responseError()
	return { branch: decodeBranch(objectField(value, 'ref')), sha: decodeSha(objectField(value, 'sha')) }
}

export function boundedArray(value: unknown, max = 100): unknown[] {
	if (!Array.isArray(value) || value.length > max) throw responseError()
	return value
}

export function decodeName(value: unknown): string {
	if (typeof value !== 'string' || value.length === 0 || value.length > 200 || hasAsciiControl(value)) throw responseError()
	return value
}
