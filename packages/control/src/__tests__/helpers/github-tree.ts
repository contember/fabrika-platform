import { createHash } from 'node:crypto'

interface TreeEntry {
	path: string
	sha: string
	mode: string
	type: string
	size?: number
}

export function githubTreeResponse(rootSha: string, files: readonly TreeEntry[], requestedSha: string, recursive: boolean): Response {
	if (recursive && requestedSha === rootSha) return Response.json({ sha: rootSha, tree: files, truncated: false })
	const directories = new Map<string, string>([['', rootSha]])
	for (const file of files) {
		const parts = file.path.split('/')
		for (let length = 1; length < parts.length; length++) {
			const path = parts.slice(0, length).join('/')
			directories.set(path, createHash('sha1').update(`directory:${path}`).digest('hex'))
		}
	}
	const directory = [...directories].find(([, sha]) => sha === requestedSha)?.[0]
	if (directory === undefined) throw new Error(`Unknown fixture tree ${requestedSha}`)
	const prefix = directory === '' ? '' : `${directory}/`
	const tree: TreeEntry[] = []
	for (const [path, sha] of directories) {
		if (path === directory || !path.startsWith(prefix)) continue
		const name = path.slice(prefix.length)
		if (!name.includes('/')) tree.push({ path: name, sha, mode: '040000', type: 'tree' })
	}
	for (const file of files) {
		if (!file.path.startsWith(prefix)) continue
		const path = file.path.slice(prefix.length)
		if (!path.includes('/')) tree.push({ ...file, path })
	}
	return Response.json({ sha: requestedSha, tree, truncated: false })
}
