import { expect, spyOn, test } from 'bun:test'
import { type BuilderBackup, exportBuilderBackup, restoreBuilderBackup } from './backup'
import { type Operation, operationInputHash } from './contracts'
import { MemoryBlobs, sqliteHarness } from './test-harness'

async function checkedBackup(): Promise<BuilderBackup> {
	const { store, sqlite } = sqliteHarness()
	const blobs = new MemoryBlobs()
	try {
		const project = await store.createProject('Requests', 'Track requests.', {
			summary: 'Requests.',
			decisions: [],
			acceptance: ['Requests persist.'],
		}, 'creator')
		for (const [index, text] of ['first checked artifact', 'second checked artifact'].entries()) {
			const operation = await store.accept({
				projectId: project.id,
				revisionId: project.currentRevision,
				kind: 'check',
				actor: 'creator',
				idempotencyKey: `check-${index}`,
			})
			const claim = await store.claim(operation.id, Bun.randomUUIDv7(), 30_000)
			if (!claim) throw new Error('Expected check claim')
			const bytes = new TextEncoder().encode(text)
			const artifact = await store.reserveArtifact(claim, bytes)
			await blobs.put(artifact.key, new Uint8Array(bytes).buffer)
			await store.finishCheck(claim, blobs, artifact.id)
		}
		return await exportBuilderBackup(store, blobs, 'sqlite')
	} finally {
		sqlite.close()
	}
}

async function rejectedInventoriesLeaveRestoreUntouched(valid: BuilderBackup, invalid: BuilderBackup[], message: string): Promise<void> {
	const target = sqliteHarness()
	const blobs = new MemoryBlobs()
	const upload = spyOn(blobs, 'put')
	const writes = spyOn(target.db, 'batch')
	try {
		for (const inventory of invalid) {
			await expect(restoreBuilderBackup(target.store, blobs, inventory)).rejects.toThrow(message)
			expect(upload).not.toHaveBeenCalled()
			expect(writes).not.toHaveBeenCalled()
			expect(blobs.values.size).toBe(0)
			expect((await target.store.projects()).items).toHaveLength(0)
		}
		await restoreBuilderBackup(target.store, blobs, valid)
		for (const { binding, base64 } of valid.artifacts) {
			expect(await target.store.readArtifact(blobs, binding.id)).toEqual(new Uint8Array(Buffer.from(base64, 'base64')))
		}
	} finally {
		upload.mockRestore()
		writes.mockRestore()
		target.sqlite.close()
	}
}

test('restore rejects duplicate object keys and noncanonical keys with valid artifact bytes before any destination write', async () => {
	const backup = await checkedBackup()
	const [first, second] = backup.artifacts
	if (!first || !second) throw new Error('Expected two checked artifacts')
	await rejectedInventoriesLeaveRestoreUntouched(backup, [{
		...backup,
		artifacts: backup.artifacts.map((item) =>
			item.binding.id === second.binding.id ? { ...item, binding: { ...item.binding, key: first.binding.key } } : item
		),
	}], 'Duplicate backup artifact object key')
	await rejectedInventoriesLeaveRestoreUntouched(backup, [{
		...backup,
		artifacts: backup.artifacts.map((item) =>
			item.binding.id === second.binding.id
				? { ...item, binding: { ...item.binding, key: `builder/artifacts/${first.binding.id}/${second.binding.digest}` } }
				: item
		),
	}], 'artifact inventory mismatch')
})

test('restore rejects same-revision artifacts borrowed by another check or noncheck operation before upload', async () => {
	const backup = await checkedBackup()
	const [first, second] = backup.artifacts
	const original = backup.operations[0]
	if (!first || !second || !original) throw new Error('Expected checked backup inventory')
	const borrowed: BuilderBackup = {
		...backup,
		operations: backup.operations.map((item) =>
			item.operation.id === first.binding.operationId ? { ...item, operation: { ...item.operation, artifactId: second.binding.id } } : item
		),
	}
	const preview: Operation = { ...original.operation, id: Bun.randomUUIDv7(), kind: 'preview', artifactId: second.binding.id }
	const noncheck: BuilderBackup = {
		...backup,
		operations: [...backup.operations, { operation: preview, idempotencyKey: 'preview', inputHash: operationInputHash(preview) }],
	}
	await rejectedInventoriesLeaveRestoreUntouched(backup, [borrowed, noncheck], 'operation artifact reference mismatch')
})
