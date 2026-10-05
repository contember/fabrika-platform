import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256 } from '../persistence/contracts'
import { restoreApplicationState, validateApplicationState } from './state'

test('application restore verifies every file before creating a destination and never traverses paths', async () => {
	const root = await mkdtemp('/tmp/opencode/builder-restore-')
	try {
		const sourcePath = join(root, 'source.sqlite')
		const source = new Database(sourcePath)
		source.run('CREATE TABLE requests (title TEXT NOT NULL)')
		source.run('INSERT INTO requests VALUES (?)', ['Saved request'])
		source.close()
		const bytes = Buffer.from(await Bun.file(sourcePath).arrayBuffer())
		const snapshot = {
			format: 1,
			projectId: Bun.randomUUIDv7(),
			kind: 'preview',
			revisionId: Bun.randomUUIDv7(),
			createdAt: new Date().toISOString(),
			files: [{ path: 'requests.sqlite', digest: sha256(bytes), bytes: bytes.byteLength, base64: bytes.toString('base64') }],
		}
		expect(() => validateApplicationState({ ...snapshot, files: [{ ...snapshot.files[0], path: '../platform.env' }] })).toThrow()
		await expect(
			restoreApplicationState(
				root,
				{ ...snapshot, files: [{ ...snapshot.files[0], digest: '0'.repeat(64) }] },
				process.getuid?.() ?? 1000,
				process.getgid?.() ?? 1000,
			),
		).rejects.toThrow('inventory')
		expect(await Bun.file(join(root, 'application-data', snapshot.projectId, 'preview', 'requests.sqlite')).exists()).toBe(false)
		await restoreApplicationState(root, snapshot, process.getuid?.() ?? 1000, process.getgid?.() ?? 1000)
		const restored = new Database(join(root, 'application-data', snapshot.projectId, 'preview', 'requests.sqlite'), { readonly: true })
		try {
			expect(restored.query<{ title: string }, []>('SELECT title FROM requests').get()?.title).toBe('Saved request')
		} finally {
			restored.close()
		}
		await expect(restoreApplicationState(root, snapshot, process.getuid?.() ?? 1000, process.getgid?.() ?? 1000)).rejects.toThrow()
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test('ancestor file paths reject in either order before mkdir and a corrected restore can retry the untouched destination', async () => {
	const root = await mkdtemp('/tmp/opencode/builder-overlap-')
	try {
		const bytes = Buffer.from('valid backed-up file')
		const file = { digest: sha256(bytes), bytes: bytes.byteLength, base64: bytes.toString('base64') }
		const ancestor = { ...file, path: 'a' }
		const descendant = { ...file, path: 'a/b' }
		const snapshot = {
			format: 1,
			projectId: Bun.randomUUIDv7(),
			kind: 'preview',
			revisionId: Bun.randomUUIDv7(),
			createdAt: new Date().toISOString(),
			files: [{ ...file, path: 'first.sqlite' }, ancestor, descendant],
		}
		for (const files of [snapshot.files, [snapshot.files[0], descendant, ancestor]]) {
			await expect(restoreApplicationState(root, { ...snapshot, files }, process.getuid?.() ?? 1000, process.getgid?.() ?? 1000)).rejects.toThrow(
				'paths overlap',
			)
			expect(await readdir(root)).toEqual([])
		}
		const corrected = { ...snapshot, files: [descendant, { ...file, path: 'ab/c' }] }
		await restoreApplicationState(root, corrected, process.getuid?.() ?? 1000, process.getgid?.() ?? 1000)
		for (const item of corrected.files) {
			expect(await Bun.file(join(root, 'application-data', snapshot.projectId, snapshot.kind, item.path)).text()).toBe(bytes.toString())
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
