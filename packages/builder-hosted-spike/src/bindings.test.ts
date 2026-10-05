import type { VerifiedAuthContext } from '@fabrika/auth'
import { type PermissionEntry, permits, scopedValues, uuidv7 } from '@fabrika/auth-core'
import { type DataDefinition, type JsonObject, jsonObjectSchema } from '@fabrika/data-contract'
import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { bindingView, boundCreationSchema, boundStarterFiles, type BuilderBinding, builderBindingSchema, configuredBindings } from './bindings'
import { consumerHarness, testAuth, testPlan } from './consumer/test-harness'
import { canonicalDefinitionJson, definitionSchema, fileSchema, newRevisionSchema } from './model'
import { creationInputDigest, revisionDigest, sha256, validateRevision } from './persistence/contracts'
import { SqlBuilderStore } from './persistence/repository'
import { BuilderService } from './service'

function binding(appId: string): BuilderBinding {
	return {
		id: uuidv7(),
		organizationId: 'test-organization',
		repository: { owner: 'test-owner', name: appId, baseBranch: 'main', connectionId: 'source-connection' },
		application: { appId, environment: 'staging' },
		sourceBindingId: uuidv7(),
		executionTarget: { provider: 'consumer-test-execution', version: 1, payload: { preset: 'test' } },
		dataRegistrationId: uuidv7(),
		dataConstraintsDigest: sha256('operator constraints'),
	}
}

function domain(name: string): DataDefinition {
	const entityId = uuidv7()
	const nameId = uuidv7()
	const ownerId = uuidv7()
	return {
		formatVersion: 1,
		schemaRevisionId: uuidv7(),
		kernelVersion: 1,
		entities: [{
			id: entityId,
			name,
			fields: [
				{ id: nameId, name: 'name', scalar: { type: 'text', maxLength: 200 }, nullable: false },
				{ id: ownerId, name: 'owner', scalar: { type: 'text', maxLength: 200 }, nullable: false },
			],
			unique: [],
			indexes: [],
		}],
		relations: [],
		actions: [{
			id: uuidv7(),
			name: 'list',
			permission: 'records.read',
			mode: 'read',
			input: [],
			transitionIds: [],
			integrationIds: [],
			access: [{
				entityId,
				operations: ['read'],
				readFields: [nameId, ownerId],
				writeFields: [],
				filterFields: [ownerId],
				orderFields: [],
				where: { all: [{ fieldId: ownerId, op: 'eq', value: { type: 'actorId' } }] },
			}],
		}],
		workflows: [],
	}
}

function jsonWorkflow(literal: JsonObject): DataDefinition {
	const initial = domain('Asset')
	const entity = initial.entities[0]
	if (!entity) throw new Error('Expected domain entity')
	const stateId = uuidv7()
	const detailsId = uuidv7()
	const actionId = uuidv7()
	const transitionId = uuidv7()
	return {
		...initial,
		entities: [{
			...entity,
			fields: [...entity.fields, { id: stateId, name: 'state', scalar: { type: 'enum', values: ['draft', 'assigned'] }, nullable: false }, {
				id: detailsId,
				name: 'details',
				scalar: { type: 'json', maxBytes: 1_000, maxDepth: 6 },
				nullable: false,
			}],
		}],
		actions: [...initial.actions, {
			id: actionId,
			name: 'assign',
			permission: 'asset.assign',
			mode: 'write',
			input: [],
			transitionIds: [transitionId],
			integrationIds: [],
			access: [{
				entityId: entity.id,
				operations: ['read', 'update'],
				readFields: [...entity.fields.map((field) => field.id), stateId, detailsId],
				writeFields: [detailsId],
				filterFields: [stateId],
				orderFields: [],
				where: { all: [] },
			}],
		}],
		workflows: [{
			id: uuidv7(),
			entityId: entity.id,
			stateFieldId: stateId,
			initialState: 'draft',
			states: ['draft', 'assigned'],
			transitions: [{
				id: transitionId,
				name: 'assign',
				from: 'draft',
				to: 'assigned',
				actionId,
				guard: { all: [{ fieldId: stateId, op: 'eq', value: { type: 'literal', value: 'draft' } }] },
				assignments: [{ fieldId: detailsId, value: { type: 'literal', value: literal } }],
			}],
		}],
	}
}

function workflowLiteral(definition: DataDefinition, literal: JsonObject): DataDefinition {
	return {
		...definition,
		workflows: definition.workflows.map((workflow) => ({
			...workflow,
			transitions: workflow.transitions.map((transition) => ({
				...transition,
				assignments: transition.assignments.map((assignment) => ({ ...assignment, value: { type: 'literal', value: literal } })),
			})),
		})),
	}
}

function creator(preset: BuilderBinding, actor = 'employee'): VerifiedAuthContext {
	const entries: PermissionEntry[] = [
		{ action: 'project.create', scope: { type: 'binding', value: preset.id }, source: 'grant' },
		{ action: 'project.read', scope: null, source: 'grant' },
		{ action: 'project.write', scope: null, source: 'grant' },
	]
	return {
		...testAuth(),
		principal: { id: actor, type: 'user', label: actor },
		can: (action, scope) => permits(entries, action, scope),
		scopedTo: (action, dimension) => scopedValues(entries, action, dimension),
	}
}

function harness(presets: readonly BuilderBinding[]) {
	const h = consumerHarness()
	h.sqlite.exec(readFileSync(`${import.meta.dir}/persistence/migrations/0003_project_bindings.sql`, 'utf8'))
	return { ...h, service: new BuilderService(h.store, h.runtime, { bindings: presets }, 'http://builder.test') }
}

test('opaque selection filters by concrete IAM binding scope and exposes only consent coordinates', async () => {
	const equipment = binding('equipment')
	const training = binding('training')
	const h = harness([equipment, training])
	try {
		const auth = creator(equipment)
		expect(auth.can('project.create')).toBe(false)
		expect(h.service.listBindings(auth)).toEqual({ bindings: [bindingView(equipment)] })
		expect(h.service.listBindings(testAuth('oauth', []))).toEqual({ bindings: [] })
		const sql = spyOn(h.db, 'prepare')
		try {
			await expect(h.service.create(auth, 'Training', 'Brief', testPlan, training.id, domain('Course'), 'create')).rejects.toMatchObject({ status: 404 })
			await expect(h.service.create(auth, 'Unknown', 'Brief', testPlan, uuidv7(), domain('Unknown'), 'create')).rejects.toMatchObject({ status: 404 })
			expect(sql).not.toHaveBeenCalled()
		} finally {
			sql.mockRestore()
		}
		const serialized = JSON.stringify(h.service.listBindings(auth))
		for (const key of ['connectionId', 'sourceBindingId', 'executionTarget', 'dataRegistrationId', 'dataConstraintsDigest']) {
			expect(serialized).not.toContain(key)
		}
	} finally {
		h.sqlite.close()
	}
})

test('two arbitrary domains persist operator coordinates and verified creator across service restart', async () => {
	const equipment = binding('equipment')
	const training = binding('training')
	const h = harness([equipment, training])
	try {
		for (const [preset, name] of [[equipment, 'Equipment'], [training, 'Course']] satisfies [BuilderBinding, string][]) {
			const definition = domain(name)
			const auth = creator(preset, `${name}-creator`)
			if (!auth.principal) throw new Error('Expected fixture principal')
			const state = await h.service.create(auth, name, 'Build this application', testPlan, preset.id, definition, `create-${name}`)
			expect(state.project.createdBy).toBe(auth.principal.id)
			expect(state.project.organizationId).toBe(preset.organizationId)
			expect(state.project.bindingId).toBe(preset.id)
			expect(state.revision.definition).toEqual(definition)
			expect(state.binding).toEqual(bindingView(preset))
			const restarted = new SqlBuilderStore(h.db)
			expect(await restarted.binding(state.project.id)).toEqual({
				formatVersion: 1,
				projectId: state.project.id,
				createdBy: auth.principal.id,
				binding: preset,
			})
			const source = (await restarted.revision(state.revision.id)).files.map((file) => file.content).join('\n')
			expect(source).toContain(name)
			for (const text of ['requests.sqlite', 'bun:sqlite', 'CREATE TABLE', 'source-connection', 'dataRegistrationId']) expect(source).not.toContain(text)
		}
	} finally {
		h.sqlite.close()
	}
})

test('creation retries are atomic and cannot claim a binding twice or change the original request', async () => {
	const preset = binding('equipment')
	const h = harness([preset])
	try {
		const auth = creator(preset)
		const definition = domain('Equipment')
		const create = () => h.service.create(auth, 'Equipment', 'Brief', testPlan, preset.id, definition, 'create-equipment')
		const states = await Promise.all([create(), create()])
		expect(new Set(states.map((state) => state.project.id)).size).toBe(1)
		expect((await create()).project.id).toBe(states[0]?.project.id)
		await expect(h.service.create(auth, 'Changed', 'Brief', testPlan, preset.id, definition, 'create-equipment')).rejects.toThrow('different input')
		await expect(h.service.create(creator(preset, 'other-person'), 'Equipment', 'Brief', testPlan, preset.id, definition, 'other-create'))
			.rejects.toThrow('Binding unavailable')
		expect((await h.store.projects()).items).toHaveLength(1)
		expect(h.sqlite.query('SELECT projects FROM builder_quota').get()).toEqual({ projects: 1 })
		expect(h.sqlite.query('SELECT COUNT(*) AS count FROM builder_revisions').get()).toEqual({ count: 1 })
	} finally {
		h.sqlite.close()
	}
})

test('operator config is cloned and immutable; model inputs cannot forge authority or metadata', () => {
	const preset = binding('equipment')
	const configured = configuredBindings([preset])
	preset.repository.owner = 'changed-outside'
	expect(configured[0]?.repository.owner).toBe('test-owner')
	expect(Object.isFrozen(configured[0]?.executionTarget.payload)).toBe(true)
	const input = { bindingId: preset.id, name: 'Equipment', brief: 'Brief', plan: testPlan, definition: domain('Equipment'), idempotencyKey: 'create' }
	for (
		const forged of [
			{ organizationId: 'other-org' },
			{ createdBy: 'admin' },
			{ repository: preset.repository },
			{ application: preset.application },
			{ dataConstraintsDigest: sha256('forged') },
			{ executionTarget: preset.executionTarget },
			{ allowedCreators: [] },
		]
	) expect(boundCreationSchema.safeParse({ ...input, ...forged }).success).toBe(false)
	expect(builderBindingSchema.safeParse({ ...preset, allowedCreators: [] }).success).toBe(false)
	expect(() => configuredBindings([preset, { ...preset }])).toThrow('Duplicate')
	expect(() => configuredBindings([preset, { ...preset, id: uuidv7() }])).toThrow('application/environment')
})

test('data definitions reject broken graph references and source is bounded by UTF-8 bytes', async () => {
	const preset = binding('equipment')
	const h = harness([preset])
	try {
		const definition = domain('Equipment')
		const invalid = {
			...definition,
			relations: [{
				id: uuidv7(),
				name: 'missing',
				sourceEntityId: uuidv7(),
				targetEntityId: uuidv7(),
				cardinality: 'manyToOne',
				required: false,
				onDelete: 'restrict',
				join: null,
			}],
		}
		expect(definitionSchema.safeParse(invalid).success).toBe(false)
		const action = definition.actions[0]
		if (!action) throw new Error('Expected action')
		expect(definitionSchema.safeParse({ ...definition, actions: [{ ...action, permission: 'iam.admin' }] }).success).toBe(false)
		expect(definitionSchema.safeParse({ ...definition, actions: [{ ...action, permission: 'records.*' }] }).success).toBe(false)
		expect(fileSchema.safeParse({ path: 'src/app.ts', content: '界'.repeat(12_000) }).success).toBe(false)
		expect(fileSchema.safeParse({ path: 'src/app.ts', content: '\u0000' }).success).toBe(false)
		await expect(h.service.create(creator(preset), 'Equipment', 'Brief', testPlan, preset.id, undefined, 'create')).rejects.toThrow()
		expect((await h.store.projects()).items).toEqual([])
	} finally {
		h.sqlite.close()
	}
})

test('data-only edits change immutable revision identity and keep the binding and declared entity IDs', async () => {
	const preset = binding('equipment')
	const h = harness([preset])
	try {
		const auth = creator(preset)
		const definition = domain('Equipment')
		const original = await h.service.create(auth, 'Equipment', 'Brief', testPlan, preset.id, definition, 'create')
		const action = definition.actions[0]
		if (!action) throw new Error('Expected action')
		const policy = { ...definition, schemaRevisionId: uuidv7(), actions: [{ ...action, permission: 'equipment.read' }] }
		await expect(
			h.service.apply(auth, original.project.id, original.revision.id, [], testPlan, { ...policy, schemaRevisionId: definition.schemaRevisionId }),
		)
			.rejects.toThrow('new schemaRevisionId')
		const updated = await h.service.apply(auth, original.project.id, original.revision.id, [], testPlan, policy)
		expect(updated.revision.digest).not.toBe(original.revision.digest)
		expect(updated.revision.definition?.entities).toEqual(definition.entities)
		expect((await h.store.revision(updated.revision.id)).files).toEqual((await h.store.revision(original.revision.id)).files)
		expect(updated.project.createdBy).toBe(original.project.createdBy)
		expect(updated.binding).toEqual(original.binding)
		await expect(h.service.apply(auth, updated.project.id, updated.revision.id, [], testPlan)).rejects.toThrow('complete data definition')
		expect((await h.store.project(original.project.id)).currentRevision).toBe(updated.revision.id)
		await expect(h.service.apply(auth, original.project.id, original.revision.id, [], testPlan, definition)).rejects.toThrow('Revision conflict')
		const stored = await h.store.revision(updated.revision.id)
		expect(() => validateRevision({ ...stored, definition })).toThrow('digest mismatch')
		expect(stored.digest).toBe(revisionDigest(stored.files, stored.plan, stored.definition))
	} finally {
		h.sqlite.close()
	}
})

test('persisted binding prevents target substitution and project scopes remain independent of creation', async () => {
	const preset = binding('equipment')
	const h = harness([preset])
	try {
		const state = await h.service.create(creator(preset), 'Equipment', 'Brief', testPlan, preset.id, domain('Equipment'), 'create')
		await expect(h.service.get(testAuth('oauth', []), state.project.id)).rejects.toMatchObject({ status: 404 })
		const job = await h.service.check(creator(preset), state.project.id, state.revision.id, 'check')
		await expect(h.store.claimExecution({
			operationId: job.id,
			holder: uuidv7(),
			ttlMs: 30_000,
			installationId: uuidv7(),
			target: { ...preset.executionTarget, payload: { preset: 'different' } },
		})).rejects.toThrow('project binding')
		expect(await h.store.executionAttempts(job.id)).toEqual([])
		expect((await h.store.job(job.id)).status).toBe('queued')
	} finally {
		h.sqlite.close()
	}
})

test('legacy revision hashes retain their original identity', async () => {
	const h = consumerHarness()
	try {
		const project = await h.store.createProject('Legacy', 'Historical fixture', testPlan, 'creator')
		const revision = await h.store.revision(project.currentRevision)
		expect(revision).not.toHaveProperty('definition')
		expect(revision.digest).toBe(sha256(JSON.stringify({ files: revision.files, plan: revision.plan })))
		expect(validateRevision(revision)).toEqual(revision)
	} finally {
		h.sqlite.close()
	}
})

test('historical character-bounded and NUL source remains readable without relaxing new writes or bound reads', async () => {
	const h = consumerHarness()
	try {
		for (const content of ['//' + '界'.repeat(12_000), '// historical\u0000source']) {
			const project = await h.store.createProject('Legacy', 'Historical fixture', testPlan, 'creator')
			const original = await h.store.revision(project.currentRevision)
			const files = original.files.map((file) => file.path === 'src/app.ts' ? { ...file, content } : file)
			const stored = { ...original, files, digest: sha256(JSON.stringify({ files, plan: original.plan })) }
			const document = JSON.stringify(stored)
			await h.db.prepare('UPDATE builder_revisions SET document = ? WHERE id = ?').bind(document, stored.id).run()
			expect(await h.store.revision(stored.id)).toEqual(stored)
			expect(validateRevision(stored)).toEqual(stored)
			expect(newRevisionSchema.safeParse(stored).success).toBe(false)
			const definition = domain('Equipment')
			expect(() => validateRevision({ ...stored, definition, digest: revisionDigest(files, stored.plan, definition) })).toThrow()
			await expect(h.store.applyChanges(project.id, stored.id, [], testPlan, 'creator')).rejects.toThrow()
			await expect(h.store.applyChanges(project.id, stored.id, [{ path: 'src/app.ts', content }], testPlan, 'creator')).rejects.toThrow()
			expect(await h.db.prepare('SELECT document FROM builder_revisions WHERE id = ?').bind(stored.id).first<{ document: string }>()).toEqual({
				document,
			})
			const updated = await h.store.applyChanges(project.id, stored.id, [{ path: 'src/app.ts', content: '// corrected source' }], testPlan, 'creator')
			expect(newRevisionSchema.safeParse(updated).success).toBe(true)
			expect((await h.store.revision(stored.id)).digest).toBe(stored.digest)
		}
	} finally {
		h.sqlite.close()
	}
})

test('relations and workflow policy participate in the complete revision digest', async () => {
	const preset = binding('asset-training')
	const h = harness([preset])
	try {
		const initial = domain('Asset')
		const asset = initial.entities[0]
		const course = domain('Course').entities[0]
		const owner = asset?.fields[1]
		if (!asset || !course || !owner) throw new Error('Expected domain entities')
		const stateId = uuidv7()
		const actionId = uuidv7()
		const transitionId = uuidv7()
		const state = {
			id: stateId,
			name: 'state',
			nullable: false,
			scalar: { type: 'enum', values: ['available', 'assigned'] },
		} satisfies DataDefinition['entities'][number]['fields'][number]
		const graph: DataDefinition = {
			...initial,
			entities: [{ ...asset, fields: [...asset.fields, state] }, course],
			relations: [{
				id: uuidv7(),
				name: 'training',
				sourceEntityId: asset.id,
				targetEntityId: course.id,
				cardinality: 'manyToOne',
				required: false,
				onDelete: 'restrict',
				join: null,
			}],
			actions: [...initial.actions, {
				id: actionId,
				name: 'assign',
				permission: 'asset.assign',
				mode: 'write',
				input: [],
				transitionIds: [transitionId],
				integrationIds: [],
				access: [{
					entityId: asset.id,
					operations: ['read', 'update'],
					readFields: [...asset.fields.map((field) => field.id), stateId],
					writeFields: [owner.id],
					filterFields: [owner.id, stateId],
					orderFields: [],
					where: { all: [{ fieldId: owner.id, op: 'eq', value: { type: 'actorId' } }] },
				}],
			}],
			workflows: [{
				id: uuidv7(),
				entityId: asset.id,
				stateFieldId: stateId,
				initialState: 'available',
				states: ['available', 'assigned'],
				transitions: [{
					id: transitionId,
					name: 'assign',
					from: 'available',
					to: 'assigned',
					actionId,
					guard: { all: [{ fieldId: stateId, op: 'eq', value: { type: 'literal', value: 'available' } }] },
					assignments: [{ fieldId: owner.id, value: { type: 'actorId' } }],
				}],
			}],
		}
		const created = await h.service.create(creator(preset), 'Asset training', 'Brief', testPlan, preset.id, graph, 'create')
		const revision = await h.store.revision(created.revision.id)
		expect(revision.definition).toEqual(graph)
		const relation = graph.relations[0]
		const workflow = graph.workflows[0]
		if (!relation || !workflow) throw new Error('Expected graph policies')
		const relationChanged = { ...graph, relations: [{ ...relation, onDelete: 'unlink' }] } satisfies DataDefinition
		const workflowChanged = { ...graph, workflows: [{ ...workflow, initialState: 'assigned' }] }
		for (const changed of [relationChanged, workflowChanged]) {
			expect(revisionDigest(revision.files, revision.plan, changed)).not.toBe(revision.digest)
			expect(() => validateRevision({ ...revision, definition: changed })).toThrow('digest mismatch')
		}
	} finally {
		h.sqlite.close()
	}
})

test('canonical workflow JSON preserves prototype-like keys and makes reordered definitions identical', async () => {
	const preset = binding('asset-json')
	const h = harness([preset])
	try {
		const literal = jsonObjectSchema.parse(JSON.parse('{"b":{"z":2,"a":1},"__proto__":{"own":true},"constructor":{"kind":"literal"}}'))
		const reorderedLiteral = jsonObjectSchema.parse(JSON.parse('{"constructor":{"kind":"literal"},"__proto__":{"own":true},"b":{"a":1,"z":2}}'))
		const definition = jsonWorkflow(literal)
		const reordered = definitionSchema.parse({
			workflows: workflowLiteral(definition, reorderedLiteral).workflows,
			actions: definition.actions,
			relations: definition.relations,
			entities: definition.entities,
			kernelVersion: definition.kernelVersion,
			schemaRevisionId: definition.schemaRevisionId,
			formatVersion: definition.formatVersion,
		})
		expect(JSON.stringify(definition)).not.toBe(JSON.stringify(reordered))
		expect(canonicalDefinitionJson(reordered)).toBe(canonicalDefinitionJson(definition))
		expect(canonicalDefinitionJson(definition)).toContain('"__proto__":{"own":true}')
		expect(canonicalDefinitionJson(definition)).toContain('"constructor":{"kind":"literal"}')
		expect(Object.hasOwn(literal, '__proto__')).toBe(true)
		const auth = creator(preset)
		const created = await h.service.create(auth, 'Asset JSON', 'Brief', testPlan, preset.id, definition, 'create')
		const revision = await h.store.revision(created.revision.id)
		const retried = await h.service.create(auth, 'Asset JSON', 'Brief', testPlan, preset.id, reordered, 'create')
		expect(retried.project.id).toBe(created.project.id)
		expect(retried.revision.id).toBe(created.revision.id)
		expect(revisionDigest(revision.files, revision.plan, reordered)).toBe(revision.digest)
		expect(validateRevision({ ...revision, definition: reordered }).digest).toBe(revision.digest)
		const input = boundCreationSchema.parse({
			bindingId: preset.id,
			name: 'Asset JSON',
			brief: 'Brief',
			plan: testPlan,
			definition,
			idempotencyKey: 'create',
		})
		expect(creationInputDigest(input, preset, revision.files)).toBe(creationInputDigest({ ...input, definition: reordered }, preset, revision.files))
		const applied = await h.service.apply(auth, created.project.id, revision.id, [], testPlan, reordered)
		expect(applied.revision.digest).toBe(revision.digest)
		expect(applied.revision.definition?.schemaRevisionId).toBe(definition.schemaRevisionId)
		expect(Object.hasOwn(literal, '__proto__')).toBe(true)
		expect(JSON.stringify(literal)).toBe('{"b":{"z":2,"a":1},"__proto__":{"own":true},"constructor":{"kind":"literal"}}')
		const changedLiteral = jsonObjectSchema.parse(JSON.parse('{"b":{"z":3,"a":1},"__proto__":{"own":true},"constructor":{"kind":"literal"}}'))
		const changed = workflowLiteral(definition, changedLiteral)
		expect(revisionDigest(revision.files, revision.plan, changed)).not.toBe(revision.digest)
		await expect(h.service.apply(auth, created.project.id, applied.revision.id, [], testPlan, changed)).rejects.toThrow('new schemaRevisionId')
		await expect(h.service.create(auth, 'Asset JSON', 'Brief', testPlan, preset.id, changed, 'create')).rejects.toThrow('different input')
		const withoutKeys = workflowLiteral(definition, { b: { z: 2, a: 1 } })
		expect(revisionDigest(revision.files, revision.plan, withoutKeys)).not.toBe(revision.digest)
		expect(revisionDigest(revision.files, revision.plan, { ...definition, schemaRevisionId: uuidv7() })).not.toBe(revision.digest)
		expect(revisionDigest(revision.files, { ...revision.plan, summary: 'Different plan' }, definition)).not.toBe(revision.digest)
		expect(revisionDigest(revision.files.map((file) => ({ ...file, content: file.content + '\n' })), revision.plan, definition)).not.toBe(
			revision.digest,
		)
		const updated = await h.service.apply(auth, created.project.id, applied.revision.id, [], testPlan, { ...changed, schemaRevisionId: uuidv7() })
		expect(updated.revision.digest).not.toBe(revision.digest)
	} finally {
		h.sqlite.close()
	}
})

test('generated arbitrary-domain starter safely quotes model text', () => {
	const files = boundStarterFiles('Equipment </script>', 'A "quoted" brief', domain('Equipment'))
	expect(files.map((file) => file.path)).toHaveLength(4)
	for (const file of files) expect(fileSchema.safeParse(file).success).toBe(true)
	const source = files.find((file) => file.path === 'src/app.ts')?.content
	expect(source).toContain('replaceAll')
	expect(source).toContain('A \\"quoted\\" brief')
})

test('arbitrary-domain starter passes the real offline Bun test and build recipe', async () => {
	const directory = await mkdtemp('/tmp/opencode/builder-binding-')
	try {
		for (const file of boundStarterFiles('Equipment </script>', 'A "quoted" brief', domain('Equipment'))) {
			const path = join(directory, file.path)
			await mkdir(dirname(path), { recursive: true })
			await writeFile(path, file.content)
		}
		for (const args of [['test', 'src/app.test.ts'], ['build', 'src/server.ts', '--target=bun', '--outfile=server.js']]) {
			const child = Bun.spawn([process.execPath, ...args], { cwd: directory, stdout: 'pipe', stderr: 'pipe' })
			const [status, output] = await Promise.all([child.exited, new Response(child.stderr).text()])
			if (status !== 0) throw new Error(output)
			expect(status).toBe(0)
		}
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})
