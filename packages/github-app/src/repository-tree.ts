import { responseError } from './errors'
import type { GitHubTreeEntry } from './repository-types'
import { boundedArray, decodeSha, validateReadPath } from './repository-validation'
import { objectField } from './validation'

export function decodeRepositoryTree(body: unknown, expectedSha: string): ReadonlyMap<string, GitHubTreeEntry> {
	if (objectField(body, 'sha') !== expectedSha || objectField(body, 'truncated') !== false) throw responseError()
	const entries = new Map<string, GitHubTreeEntry>()
	for (const value of boundedArray(objectField(body, 'tree'), 1000)) {
		const entry = decodeEntry(value)
		if (entries.has(entry.path)) throw responseError()
		entries.set(entry.path, entry)
	}
	for (const entry of entries.values()) {
		const separator = entry.path.lastIndexOf('/')
		if (separator !== -1 && entries.get(entry.path.slice(0, separator))?.type !== 'tree') throw responseError()
	}
	return entries
}

function decodeEntry(value: unknown): GitHubTreeEntry {
	const path = objectField(value, 'path')
	if (typeof path !== 'string') throw responseError()
	try {
		validateReadPath(path)
	} catch {
		throw responseError()
	}
	const sha = decodeSha(objectField(value, 'sha'))
	const type = objectField(value, 'type')
	const mode = objectField(value, 'mode')
	if (type === 'tree' && mode === '040000') return { path, sha, type, mode }
	if (type === 'commit' && mode === '160000') return { path, sha, type, mode }
	if (type === 'blob' && (mode === '100644' || mode === '100755' || mode === '120000')) {
		const size = objectField(value, 'size')
		if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw responseError()
		return { path, sha, type, mode, size }
	}
	throw responseError()
}
