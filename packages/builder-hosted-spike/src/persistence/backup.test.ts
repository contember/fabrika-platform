import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { boundCreationSchema, boundStarterFiles } from '../bindings'
import { testBinding, testDefinition, testPlan } from '../consumer/test-harness'
import { type BuilderBackup, builderRestoreHasNoReplays, exportBuilderBackup, restoreBuilderBackup, validateBuilderBackup } from './backup'
import { type Operation, operationInputHash } from './contracts'
import { MemoryBlobs, sqliteHarness } from './test-harness'

function boundHarness() {
	const harness = sqliteHarness()
	harness.sqlite.exec(readFileSync(`${import.meta.dir}/migrations/0003_project_bindings.sql`, 'utf8'))
	return harness
}

async function boundBackup(appId = 'bound-backup-application') {
	const source = boundHarness()
	try {
		const binding = testBinding(appId)
		const input = boundCreationSchema.parse({
			bindingId: binding.id,
			name: 'Bound application',
			brief: 'Preserve the model.',
			plan: testPlan,
			definition: testDefinition(),
			idempotencyKey: `${appId}:create-bound`,
		})
		const files = boundStarterFiles(input.name, input.brief, input.definition)
		const project = await source.store.createBoundProject(input, binding, 'bound-creator', files)
		const root = await source.store.revision(project.currentRevision)
		const action = input.definition.actions[0]
		if (!action) throw new Error('Expected definition action')
		const definition = { ...input.definition, schemaRevisionId: Bun.randomUUIDv7(), actions: [{ ...action, permission: 'records.audit' }] }
		const latest = await source.store.applyChanges(project.id, root.id, [], testPlan, 'bound-creator', definition)
		const operation = await source.store.accept({
			projectId: project.id,
			revisionId: latest.id,
			kind: 'check',
			actor: 'bound-creator',
			idempotencyKey: `${appId}:queued-check`,
		})
		await source.store.claimExecution({
			operationId: operation.id,
			holder: Bun.randomUUIDv7(),
			ttlMs: 30_000,
			installationId: 'source-installation',
			target: binding.executionTarget,
		})
		const exported = await exportBuilderBackup(source.store, new MemoryBlobs(), 'sqlite')
		if (exported.format !== 2) throw new Error('Expected format-2 backup')
		return { backup: exported, binding, input, files, project, root, latest }
	} finally {
		source.sqlite.close()
	}
}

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

test('format-2 restore preserves full models, immutable binding coordinates and creation retries without replaying executions', async () => {
	const original = await boundBackup()
	const target = boundHarness()
	try {
		await restoreBuilderBackup(target.store, new MemoryBlobs(), original.backup)
		const project = await target.store.project(original.project.id)
		expect(project.currentRevision).toBe(original.latest.id)
		expect(project.createdBy).toBe('bound-creator')
		expect(await target.store.binding(project.id)).toEqual({
			formatVersion: 1,
			projectId: project.id,
			createdBy: 'bound-creator',
			binding: original.binding,
		})
		expect(await target.store.revision(original.root.id)).toEqual(original.root)
		expect(await target.store.revision(original.latest.id)).toEqual(original.latest)
		const retried = await target.store.createBoundProject(original.input, original.binding, 'bound-creator', original.files)
		expect(retried.id).toBe(original.project.id)
		expect(retried.currentRevision).toBe(original.latest.id)
		expect((await target.store.projects()).items).toHaveLength(1)
		await expect(
			target.store.createBoundProject(original.input, { ...original.binding, organizationId: 'different-authority' }, 'bound-creator', original.files),
		).rejects.toThrow('different input')
		expect(await builderRestoreHasNoReplays(target.db)).toBe(true)
		expect(await target.store.executionAttempts()).toEqual([])
		expect((await target.store.operations(project.id)).items.every((operation) => operation.status === 'failed')).toBe(true)
		const bytes = original.backup.revisions.reduce((sum, revision) => sum + Buffer.byteLength(JSON.stringify(revision)), 0)
			+ original.backup.projectBindings.reduce((sum, metadata) => sum + Buffer.byteLength(JSON.stringify(metadata)), 0)
		expect(target.sqlite.query('SELECT source_bytes FROM builder_quota').get()).toEqual({ source_bytes: bytes })
	} finally {
		target.sqlite.close()
	}
})

test('bound metadata, references and hidden-authority creation hashes are validated before any upload or SQL write', async () => {
	const { backup } = await boundBackup()
	const legacy = await checkedBackup()
	const valid = {
		...backup,
		projects: [...backup.projects, ...legacy.projects],
		revisions: [...backup.revisions, ...legacy.revisions],
		operations: [...backup.operations, ...legacy.operations],
		artifacts: legacy.artifacts,
	}
	const metadata = backup.projectBindings[0]
	const creation = backup.projectCreations[0]
	if (!metadata || !creation) throw new Error('Expected bound inventory')
	const invalid = [
		{ ...valid, projectBindings: [] },
		{ ...valid, projectCreations: [] },
		{ ...valid, projectBindings: [{ ...metadata, createdBy: 'forged-creator' }] },
		{ ...valid, projectBindings: [{ ...metadata, binding: { ...metadata.binding, organizationId: 'forged-organization' } }] },
		{
			...valid,
			projectBindings: [{
				...metadata,
				binding: { ...metadata.binding, application: { ...metadata.binding.application, appId: 'forged-application' } },
			}],
		},
		{
			...valid,
			projectBindings: [{
				...metadata,
				binding: { ...metadata.binding, executionTarget: { ...metadata.binding.executionTarget, payload: { preset: 'forged-target' } } },
			}],
		},
		{ ...valid, projectCreations: [{ ...creation, actor: 'forged-actor' }] },
		{ ...valid, projectCreations: [{ ...creation, inputHash: '0'.repeat(64) }] },
		{ ...valid, projectCreations: [{ ...creation, projectId: Bun.randomUUIDv7() }] },
	]
	const target = boundHarness()
	const blobs = new MemoryBlobs()
	const upload = spyOn(blobs, 'put')
	const writes = spyOn(target.db, 'batch')
	try {
		for (const value of invalid) {
			await expect(restoreBuilderBackup(target.store, blobs, value)).rejects.toThrow()
			expect(upload).not.toHaveBeenCalled()
			expect(writes).not.toHaveBeenCalled()
		}
		await restoreBuilderBackup(target.store, blobs, valid)
		expect(blobs.values.size).toBe(2)
	} finally {
		upload.mockRestore()
		writes.mockRestore()
		target.sqlite.close()
	}
})

test('binding and application/environment collisions are rejected before restoring any inventory', async () => {
	const first = await boundBackup()
	const second = await boundBackup('second-backup-application')
	const a = first.backup.projectBindings[0]
	const b = second.backup.projectBindings[0]
	if (!a || !b) throw new Error('Expected binding snapshots')
	const merged = {
		...first.backup,
		projects: [...first.backup.projects, ...second.backup.projects],
		revisions: [...first.backup.revisions, ...second.backup.revisions],
		operations: [...first.backup.operations, ...second.backup.operations],
		projectCreations: [...first.backup.projectCreations, ...second.backup.projectCreations],
	}
	for (const binding of [{ ...b.binding, id: a.binding.id }, { ...b.binding, application: a.binding.application }]) {
		expect(() => validateBuilderBackup({ ...merged, projectBindings: [a, { ...b, binding }] })).toThrow('Duplicate backup binding')
	}
	const target = boundHarness()
	const blobs = new MemoryBlobs()
	try {
		await target.store.createBoundProject(first.input, first.binding, 'existing-creator', first.files)
		const writes = spyOn(target.db, 'batch')
		const upload = spyOn(blobs, 'put')
		try {
			await expect(restoreBuilderBackup(target.store, blobs, first.backup)).rejects.toThrow('destination must be empty')
			expect(writes).not.toHaveBeenCalled()
			expect(upload).not.toHaveBeenCalled()
		} finally {
			writes.mockRestore()
			upload.mockRestore()
		}
	} finally {
		target.sqlite.close()
	}
})

test('format 1 remains an explicit legacy inventory and cannot silently adopt or strip format-2 fields', async () => {
	const legacy = await checkedBackup()
	expect(legacy.format).toBe(1)
	expect(validateBuilderBackup(JSON.parse(JSON.stringify(legacy)))).toEqual(legacy)
	expect(legacy).not.toHaveProperty('projectBindings')
	expect(legacy).not.toHaveProperty('projectCreations')
	const oldProject = legacy.projects[0]
	const oldRevision = legacy.revisions[0]
	if (!oldProject || !oldRevision) throw new Error('Expected legacy inventory')
	expect(() => validateBuilderBackup({ ...legacy, projects: [{ ...oldProject, unknownBindingMetadata: {} }] })).toThrow()
	expect(() => validateBuilderBackup({ ...legacy, revisions: [{ ...oldRevision, unknownDefinitionMetadata: {} }] })).toThrow()
	expect(() => validateBuilderBackup({ ...legacy, format: 2 })).toThrow()
	const { backup } = await boundBackup()
	expect(() => validateBuilderBackup({ ...backup, format: 1 })).toThrow()
	const { projectBindings, projectCreations, ...stripped } = backup
	expect(() => validateBuilderBackup({ ...stripped, format: 1 })).toThrow()
	const target = boundHarness()
	try {
		await restoreBuilderBackup(target.store, new MemoryBlobs(), legacy)
		expect(target.sqlite.query('SELECT COUNT(*) AS count FROM builder_project_bindings').get()).toEqual({ count: 0 })
		expect(target.sqlite.query('SELECT COUNT(*) AS count FROM builder_project_creations').get()).toEqual({ count: 0 })
	} finally {
		target.sqlite.close()
	}
})
