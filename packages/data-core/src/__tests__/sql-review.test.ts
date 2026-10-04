import type { DataDefinition, MutateCommand, QueryRelation } from '@fabrika/data-contract'
import { describe, expect, test } from 'bun:test'
import { PostgresDatabase } from '../../../platform-node/src/sql-postgres.js'
import { compileMutationPlan } from '../sql-mutation.js'
import { integer } from '../sql-seam.js'
import { columnName, relationName, tableName } from '../storage.js'
import {
	changedId,
	cursorKey,
	equipmentCreate,
	equipmentDefinition,
	fixture,
	id,
	KernelFixture,
	modelAccess,
	query,
	trainingDefinition,
} from './sql-harness.js'

const { FABRIKA_TEST_POSTGRES_URL: postgresUrl } = process.env

async function withKernel(dialect: 'sqlite' | 'postgres', definition: DataDefinition, run: (f: KernelFixture) => Promise<void>): Promise<void> {
	if (dialect === 'sqlite') {
		const f = await fixture(definition)
		try {
			await run(f)
		} finally {
			f.sqlite.close()
		}
		return
	}
	if (postgresUrl === undefined) throw new Error('Missing PostgreSQL test configuration')
	const schema = `review_${crypto.randomUUID().replaceAll('-', '')}`
	const admin = PostgresDatabase.connect(postgresUrl)
	let database: PostgresDatabase | null = null
	try {
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		database = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 4 })
		const f = new KernelFixture(definition, database, await cursorKey())
		await f.install('postgres')
		await run(f)
	} finally {
		await database?.close()
		await admin.prepare(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).run()
		await admin.close()
	}
}

async function number(f: KernelFixture, text: string): Promise<number> {
	const row = await f.database.prepare(text).first<{ n: unknown }>()
	return integer(row?.n)
}

async function controlState(f: KernelFixture): Promise<number[]> {
	return Promise.all([
		'SELECT calls_remaining AS n FROM data_invocations',
		'SELECT COUNT(*) AS n FROM data_audit',
		'SELECT COUNT(*) AS n FROM data_receipts',
		'SELECT COUNT(*) AS n FROM data_changes',
	].map(text => number(f, text)))
}

function trainingCreate(): MutateCommand {
	return {
		type: 'mutate',
		idempotencyKey: 'training',
		steps: [
			{ type: 'create', key: 'course-a', entityId: id(90), values: [{ fieldId: id(91), value: 'A' }], links: [] },
			{ type: 'create', key: 'course-b', entityId: id(90), values: [{ fieldId: id(91), value: 'B' }], links: [] },
			{ type: 'create', key: 'alice', entityId: id(110), values: [{ fieldId: id(111), value: 'Alice' }], links: [] },
			{ type: 'create', key: 'bob', entityId: id(110), values: [{ fieldId: id(111), value: 'Bob' }], links: [] },
			...['a', 'b', 'c'].map((
				key,
				index,
			) => ({
				type: 'create',
				key: `enrollment-${key}`,
				entityId: id(100),
				values: [{ fieldId: id(102), value: '80.00' }],
				links: [
					{ relationId: id(120), targets: [{ createdKey: index === 1 ? 'course-b' : 'course-a' }] },
					{ relationId: id(121), targets: [{ createdKey: index === 2 ? 'bob' : 'alice' }] },
				],
			} satisfies MutateCommand['steps'][number])),
		],
	}
}

function approvalDefinition(onDelete: 'restrict' | 'unlink'): DataDefinition {
	const definition = trainingDefinition()
	definition.entities.push({
		id: id(130),
		name: 'Approval',
		fields: [{ id: id(131), name: 'Decision', scalar: { type: 'text', maxLength: 200 }, nullable: false }],
		unique: [],
		indexes: [],
	})
	definition.relations.push({
		id: id(132),
		name: 'Enrollment',
		sourceEntityId: id(130),
		targetEntityId: id(100),
		cardinality: 'manyToOne',
		required: onDelete === 'restrict',
		onDelete,
		join: null,
	})
	const action = definition.actions[0]
	if (action === undefined) throw new Error('Missing fixture action')
	action.access.push(modelAccess(id(130), [id(131)]))
	return definition
}

function approvalCreate(): MutateCommand {
	return {
		type: 'mutate',
		idempotencyKey: 'four-rows',
		steps: [
			{ type: 'create', key: 'course', entityId: id(90), values: [{ fieldId: id(91), value: 'SQL' }], links: [] },
			{ type: 'create', key: 'learner', entityId: id(110), values: [{ fieldId: id(111), value: 'Alice' }], links: [] },
			{
				type: 'create',
				key: 'enrollment',
				entityId: id(100),
				values: [{ fieldId: id(102), value: '80.00' }],
				links: [
					{ relationId: id(120), targets: [{ createdKey: 'course' }] },
					{ relationId: id(121), targets: [{ createdKey: 'learner' }] },
				],
			},
			{
				type: 'create',
				key: 'approval',
				entityId: id(130),
				values: [{ fieldId: id(131), value: 'Pending' }],
				links: [{ relationId: id(132), targets: [{ createdKey: 'enrollment' }] }],
			},
		],
	}
}

type DeletionMode = 'explicit' | 'endpoint' | 'shorthand'
const deletionModes: DeletionMode[] = ['explicit', 'endpoint', 'shorthand']

function deletionCommand(mode: DeletionMode, course: string, enrollment: string, expectedVersion = 1): MutateCommand {
	return {
		type: 'mutate',
		idempotencyKey: `${mode}-${expectedVersion}`,
		steps: mode === 'shorthand'
			? [{ type: 'update', entityId: id(90), rowId: course, expectedVersion, values: [], links: [{ relationId: id(122), targets: [] }] }]
			: [{ type: 'delete', entityId: id(mode === 'explicit' ? 100 : 90), rowId: mode === 'explicit' ? enrollment : course, expectedVersion }],
	}
}

async function deletionState(f: KernelFixture, models = [90, 110, 100, 130]) {
	return Promise.all([
		...models.map(value => ({ table: tableName(id(value)), order: 'row_id' })),
		{ table: 'data_receipts', order: 'operation_id' },
		{ table: 'data_changes', order: 'operation_id, step_id, row_id' },
		{ table: 'data_audit', order: 'id' },
		{ table: 'data_invocations', order: 'id' },
		{ table: 'data_dataset_state', order: 'dataset_id' },
		{ table: 'data_assertions', order: 'token' },
	].map(async ({ table, order }) => {
		const result = await f.database.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all<Record<string, unknown>>()
		if (result.results === undefined) throw new Error('Missing deletion state')
		return { table, rows: result.results }
	}))
}

for (const dialect of ['sqlite', 'postgres']) {
	if (dialect !== 'sqlite' && dialect !== 'postgres') throw new Error('Invalid test dialect')
	describe.skipIf(dialect === 'postgres' && postgresUrl === undefined)(`SQL review repairs on ${dialect}`, () => {
		test('dependent deletion: required approval restricts explicit, endpoint and shorthand join deletion atomically', async () => {
			await withKernel(dialect, approvalDefinition('restrict'), async f => {
				const created = await f.execute(approvalCreate())
				const course = changedId(created, 'course')
				const enrollment = changedId(created, 'enrollment')
				const before = await deletionState(f)
				for (const mode of deletionModes) {
					await expect(f.execute(deletionCommand(mode, course, enrollment))).rejects.toMatchObject({ code: 'not_found' })
					expect(await deletionState(f)).toEqual(before)
				}
				const removed = await f.execute({
					type: 'mutate',
					idempotencyKey: 'remove-dependent-first',
					steps: [
						{ type: 'delete', entityId: id(130), rowId: changedId(created, 'approval'), expectedVersion: 1 },
						{ type: 'delete', entityId: id(90), rowId: course, expectedVersion: 1 },
					],
				})
				if (removed.type !== 'mutation') throw new Error('Expected mutation')
				expect(removed.receipt.changes.map(change => change.rowId).sort()).toEqual([course, enrollment, changedId(created, 'approval')].sort())
				expect(removed.receipt.changes.every(change => change.version === 2)).toBe(true)
				expect(await number(f, `SELECT version AS n FROM ${tableName(id(110))}`)).toBe(1)
			})
		})

		for (const mode of deletionModes) {
			test(`dependent deletion: ${mode} deletion authorizes and stamps optional approval unlink with CAS rollback`, async () => {
				await withKernel(dialect, approvalDefinition('unlink'), async f => {
					const created = await f.execute(approvalCreate())
					const course = changedId(created, 'course')
					const enrollment = changedId(created, 'enrollment')
					const before = await deletionState(f)
					await expect(f.execute(deletionCommand(mode, course, enrollment, 2))).rejects.toMatchObject({ code: 'conflict' })
					expect(await deletionState(f)).toEqual(before)
					await f.database.prepare(`UPDATE ${tableName(id(130))} SET owner_id = ?`).bind('bob').run()
					const hidden = await deletionState(f)
					await expect(f.execute(deletionCommand(mode, course, enrollment))).rejects.toMatchObject({ code: 'not_found' })
					expect(await deletionState(f)).toEqual(hidden)
					await f.database.prepare(`UPDATE ${tableName(id(130))} SET owner_id = ?`).bind('alice').run()
					const command = deletionCommand(mode, course, enrollment)
					const removed = await f.execute(command)
					if (removed.type !== 'mutation') throw new Error('Expected mutation')
					expect(removed.receipt.changes.map(change => change.rowId).sort()).toEqual(
						[enrollment, changedId(created, 'approval'), ...(mode === 'explicit' ? [] : [course])].sort(),
					)
					expect(removed.receipt.changes.every(change => change.version === 2)).toBe(true)
					expect(
						await number(
							f,
							`SELECT COUNT(*) AS n FROM ${tableName(id(130))} WHERE version = 2 AND deleted_at IS NULL AND ${relationName(id(132))} IS NULL`,
						),
					).toBe(1)
					expect(await number(f, `SELECT COUNT(*) AS n FROM ${tableName(id(100))} WHERE version = 2 AND deleted_at IS NOT NULL`)).toBe(1)
					expect(await number(f, `SELECT version AS n FROM ${tableName(id(110))}`)).toBe(1)
					expect(await f.execute(command)).toEqual(removed)
				})
			})
		}

		test('dependent deletion: optional approvals share the atomic 100-row mutation quota', async () => {
			await withKernel(dialect, approvalDefinition('unlink'), async f => {
				const created = await f.execute(approvalCreate())
				const enrollment = changedId(created, 'enrollment')
				for (let index = 0; index < 98; index++) {
					await f.database.prepare(
						`INSERT INTO ${tableName(id(130))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${columnName(id(131))}, ${
							relationName(id(132))
						}) VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
					)
						.bind(f.access.datasetId, id(10000 + index), f.access.actorId, id(998), id(999), 'Pending', enrollment).run()
				}
				const before = await deletionState(f)
				const command = deletionCommand('endpoint', changedId(created, 'course'), enrollment)
				await expect(f.execute(command)).rejects.toMatchObject({ code: 'quota' })
				expect(await deletionState(f)).toEqual(before)
				await f.database.prepare(`UPDATE ${tableName(id(130))} SET deleted_at = 99 WHERE row_id = ?`).bind(id(10000)).run()
				const removed = await f.execute(command)
				if (removed.type !== 'mutation') throw new Error('Expected mutation')
				expect(removed.receipt.changes).toHaveLength(100)
				expect(removed.receipt.changes.every(change => change.version === 2)).toBe(true)
				expect(
					await number(f, `SELECT COUNT(*) AS n FROM ${tableName(id(130))} WHERE version = 2 AND deleted_at IS NULL AND ${relationName(id(132))} IS NULL`),
				).toBe(98)
			})
		})

		test('dependent deletion: recursive join deletion applies restrict rules at the next join before committing', async () => {
			const definition = approvalDefinition('unlink')
			definition.entities.push(
				{ id: id(140), name: 'ApprovalLink', fields: [], unique: [], indexes: [] },
				{
					id: id(150),
					name: 'Review',
					fields: [{ id: id(151), name: 'Decision', scalar: { type: 'text', maxLength: 200 }, nullable: false }],
					unique: [],
					indexes: [],
				},
			)
			definition.relations.push(
				{
					id: id(141),
					name: 'Enrollment',
					sourceEntityId: id(140),
					targetEntityId: id(100),
					cardinality: 'manyToOne',
					required: true,
					onDelete: 'restrict',
					join: null,
				},
				{
					id: id(142),
					name: 'Approval',
					sourceEntityId: id(140),
					targetEntityId: id(130),
					cardinality: 'manyToOne',
					required: true,
					onDelete: 'restrict',
					join: null,
				},
				{
					id: id(143),
					name: 'Approvals',
					sourceEntityId: id(100),
					targetEntityId: id(130),
					cardinality: 'manyToMany',
					required: false,
					onDelete: 'unlink',
					join: { entityId: id(140), leftRelationId: id(141), rightRelationId: id(142) },
				},
				{
					id: id(152),
					name: 'Approval link',
					sourceEntityId: id(150),
					targetEntityId: id(140),
					cardinality: 'manyToOne',
					required: true,
					onDelete: 'restrict',
					join: null,
				},
			)
			const action = definition.actions[0]
			if (action === undefined) throw new Error('Missing fixture action')
			action.access.push(modelAccess(id(140), []), modelAccess(id(150), [id(151)]))
			await withKernel(dialect, definition, async f => {
				const create = approvalCreate()
				create.steps.push(
					{
						type: 'create',
						key: 'link',
						entityId: id(140),
						values: [],
						links: [{ relationId: id(141), targets: [{ createdKey: 'enrollment' }] }, { relationId: id(142), targets: [{ createdKey: 'approval' }] }],
					},
					{
						type: 'create',
						key: 'review',
						entityId: id(150),
						values: [{ fieldId: id(151), value: 'Pending' }],
						links: [{ relationId: id(152), targets: [{ createdKey: 'link' }] }],
					},
				)
				const created = await f.execute(create)
				const before = await deletionState(f, [90, 110, 100, 130, 140, 150])
				const command = deletionCommand('endpoint', changedId(created, 'course'), changedId(created, 'enrollment'))
				await expect(f.execute(command)).rejects.toMatchObject({ code: 'not_found' })
				expect(await deletionState(f, [90, 110, 100, 130, 140, 150])).toEqual(before)
				const removed = await f.execute({
					...command,
					steps: [
						{ type: 'delete', entityId: id(150), rowId: changedId(created, 'review'), expectedVersion: 1 },
						...command.steps,
					],
				})
				if (removed.type !== 'mutation') throw new Error('Expected mutation')
				expect(removed.receipt.changes.map(change => change.rowId).sort()).toEqual(
					['review', 'approval', 'link', 'enrollment', 'course'].map(key => changedId(created, key)).sort(),
				)
				expect(removed.receipt.changes.every(change => change.version === 2)).toBe(true)
				expect(await number(f, `SELECT COUNT(*) AS n FROM ${tableName(id(140))} WHERE version = 2 AND deleted_at IS NOT NULL`)).toBe(1)
			})
		})
		for (const endpoint of [90, 110]) {
			test(`root join queries and attribute writes intersect endpoint ${endpoint} authorization`, async () => {
				await withKernel(dialect, trainingDefinition(), async f => {
					const created = await f.execute(trainingCreate())
					const rowId = changedId(created, 'enrollment-a')
					await f.database.prepare(`UPDATE ${tableName(id(endpoint))} SET owner_id = ?`).bind('bob').run()
					const result = await f.execute({ type: 'query', query: query(id(100), [id(102)]) })
					if (result.type !== 'query') throw new Error('Expected query')
					expect(result.page).toEqual({ rows: [], count: 0, next: null })
					const before = await controlState(f)
					await expect(
						f.execute({
							type: 'mutate',
							idempotencyKey: 'attribute',
							steps: [{ type: 'update', entityId: id(100), rowId, expectedVersion: 1, values: [{ fieldId: id(102), value: '90.00' }], links: [] }],
						}),
					).rejects.toMatchObject({ code: 'not_found' })
					await expect(f.execute({ type: 'mutate', idempotencyKey: 'delete', steps: [{ type: 'delete', entityId: id(100), rowId, expectedVersion: 1 }] }))
						.rejects.toMatchObject({ code: 'not_found' })
					await expect(f.execute({ type: 'transition', transitionId: id(51), rowId, expectedVersion: 1, idempotencyKey: 'transition' })).rejects
						.toMatchObject({ code: 'not_found' })
					await expect(f.execute(trainingCreate())).rejects.toMatchObject({ code: 'forbidden' })
					expect(await controlState(f)).toEqual(before)
					expect(
						await number(f, `SELECT COUNT(*) AS n FROM ${tableName(id(100))} WHERE version = 1 AND ${columnName(id(102))} = 8000 AND deleted_at IS NULL`),
					).toBe(3)
				})
			})

			test(`many-to-many unlink stamps joins when endpoint ${endpoint} is deleted and rolls back stale CAS`, async () => {
				await withKernel(dialect, trainingDefinition(), async f => {
					const created = await f.execute(trainingCreate())
					const rowId = changedId(created, endpoint === 90 ? 'course-a' : 'alice')
					const command: MutateCommand = {
						type: 'mutate',
						idempotencyKey: 'delete-endpoint',
						steps: [{ type: 'delete', entityId: id(endpoint), rowId, expectedVersion: 1 }],
					}
					const before = await controlState(f)
					await expect(f.execute({ ...command, steps: [{ type: 'delete', entityId: id(endpoint), rowId, expectedVersion: 2 }] })).rejects.toMatchObject({
						code: 'conflict',
					})
					expect(await controlState(f)).toEqual(before)
					expect(await number(f, `SELECT COUNT(*) AS n FROM ${tableName(id(100))} WHERE version = 1 AND deleted_at IS NULL`)).toBe(3)
					const deleted = await f.execute(command)
					if (deleted.type !== 'mutation') throw new Error('Expected mutation')
					expect(deleted.receipt.changes).toHaveLength(3)
					expect(deleted.receipt.changes.every(change => change.version === 2)).toBe(true)
					expect(await number(f, `SELECT COUNT(*) AS n FROM ${tableName(id(100))} WHERE version = 2 AND deleted_at IS NOT NULL`)).toBe(2)
					expect(await f.execute(command)).toEqual(deleted)
				})
			})
		}

		test('join-only action cannot disclose or mutate joins without endpoint read authority', async () => {
			const definition = trainingDefinition()
			const action = definition.actions[0]
			if (action === undefined) throw new Error('Missing fixture action')
			action.access = action.access.filter(access => access.entityId === id(100))
			await withKernel(dialect, definition, async f => {
				for (const [entityId, fieldId] of [[90, 91], [110, 111]]) {
					if (entityId === undefined || fieldId === undefined) throw new Error('Missing endpoint')
					await f.database.prepare(
						`INSERT INTO ${tableName(id(entityId))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${
							columnName(id(fieldId))
						}) VALUES (?, ?, ?, 1, ?, ?, ?)`,
					)
						.bind(f.access.datasetId, id(1000 + entityId), f.access.actorId, id(998), id(999), 'Endpoint').run()
				}
				await f.database.prepare(
					`INSERT INTO ${tableName(id(100))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${columnName(id(101))}, ${
						relationName(id(120))
					}, ${relationName(id(121))}) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`,
				)
					.bind(f.access.datasetId, id(1000), f.access.actorId, id(998), id(999), 'enrolled', id(1090), id(1110)).run()
				const result = await f.execute({ type: 'query', query: query(id(100), [id(102)]) })
				if (result.type !== 'query') throw new Error('Expected query')
				expect(result.page.count).toBe(0)
				await expect(
					f.execute({
						type: 'mutate',
						idempotencyKey: 'join-only',
						steps: [{ type: 'update', entityId: id(100), rowId: id(1000), expectedVersion: 1, values: [], links: [] }],
					}),
				).rejects.toMatchObject({ code: 'not_found' })
				await expect(
					f.execute({
						type: 'mutate',
						idempotencyKey: 'join-only-delete',
						steps: [{ type: 'delete', entityId: id(100), rowId: id(1000), expectedVersion: 1 }],
					}),
				).rejects.toMatchObject({ code: 'not_found' })
				await expect(f.execute({ type: 'transition', transitionId: id(51), rowId: id(1000), expectedVersion: 1, idempotencyKey: 'join-only-transition' }))
					.rejects.toMatchObject({ code: 'not_found' })
			})
		})

		test('one hidden join or opposite endpoint rolls back the complete unlink deletion', async () => {
			await withKernel(dialect, trainingDefinition(), async f => {
				const created = await f.execute(trainingCreate())
				const rowId = changedId(created, 'course-a')
				const command: MutateCommand = {
					type: 'mutate',
					idempotencyKey: 'delete-hidden',
					steps: [{ type: 'delete', entityId: id(90), rowId, expectedVersion: 1 }],
				}
				const before = await controlState(f)
				for (const [entityId, key] of [[110, 'bob'], [100, 'enrollment-c']]) {
					if (typeof entityId !== 'number' || typeof key !== 'string') throw new Error('Missing fixture target')
					await f.database.prepare(`UPDATE ${tableName(id(entityId))} SET owner_id = ? WHERE row_id = ?`).bind('bob', changedId(created, key)).run()
					await expect(f.execute(command)).rejects.toMatchObject({ code: 'not_found' })
					expect(await controlState(f)).toEqual(before)
					expect(await number(f, `SELECT COUNT(*) AS n FROM ${tableName(id(100))} WHERE deleted_at IS NULL AND version = 1`)).toBe(3)
					await f.database.prepare(`UPDATE ${tableName(id(entityId))} SET owner_id = ? WHERE row_id = ?`).bind('alice', changedId(created, key)).run()
				}
			})
		})

		test('100 root and both-edge UUID selectors fit the unchanged prepared parameter limit', async () => {
			await withKernel(dialect, trainingDefinition(), async f => {
				const created = await f.execute(trainingCreate())
				const selected = query(id(90), [id(91)])
				const learners: QueryRelation['query'] = { ...query(id(110), [id(111)]), relations: [] }
				const enrollments = { ...query(id(100), [id(102)]), relations: [] }
				selected.byIds = [changedId(created, 'course-a'), ...Array.from({ length: 99 }, (_, index) => id(5000 + index))]
				learners.byIds = [changedId(created, 'alice'), ...Array.from({ length: 99 }, (_, index) => id(6000 + index))]
				enrollments.byIds = [changedId(created, 'enrollment-a'), ...Array.from({ length: 99 }, (_, index) => id(7000 + index))]
				learners.relations = [{ relationId: id(121), direction: 'inverse', query: enrollments }]
				selected.relations = [{ relationId: id(122), direction: 'forward', query: learners }]
				const result = await f.execute({ type: 'query', query: selected })
				if (result.type !== 'query') throw new Error('Expected query')
				expect(result.page.count).toBe(1)
				expect(result.page.rows[0]?.relations[0]?.count).toBe(1)
				expect(result.page.rows[0]?.relations[0]?.rows[0]?.relations[0]?.count).toBe(1)
			})
		})

		test('nested cursors accept exact-parent narrowing but refuse broadening and changed local selectors at either edge', async () => {
			await withKernel(dialect, trainingDefinition(), async f => {
				const created = await f.execute(trainingCreate())
				const course = changedId(created, 'course-a')
				const alice = changedId(created, 'alice')
				const selected = query(id(90), [id(91)])
				selected.byIds = [course, changedId(created, 'course-b')]
				const learners: QueryRelation['query'] = { ...query(id(110), [id(111)]), relations: [] }
				learners.byIds = [alice, changedId(created, 'bob')]
				const enrollments = { ...query(id(100), [id(102)]), page: { limit: 1, cursor: null }, relations: [] }
				learners.relations = [{ relationId: id(121), direction: 'inverse', query: enrollments }]
				selected.relations = [{ relationId: id(122), direction: 'forward', query: learners }]
				const result = await f.execute({ type: 'query', query: selected })
				if (result.type !== 'query') throw new Error('Expected query')
				const token = result.page.rows.find(row => row.rowId === course)?.relations[0]?.rows.find(row => row.rowId === alice)?.relations[0]?.next
				if (token === undefined || token === null) throw new Error('Missing second-edge cursor')
				const next = structuredClone(selected)
				const child = next.relations[0]?.query
				const leaf = child?.relations[0]?.query
				if (child === undefined || leaf === undefined) throw new Error('Missing child selection')
				next.byIds = [course]
				child.byIds = [alice]
				leaf.page.cursor = token
				const narrowed = await f.execute({ type: 'query', query: next })
				if (narrowed.type !== 'query') throw new Error('Expected query')
				expect(narrowed.page.rows.map(row => row.rowId)).toEqual([course])
				expect(narrowed.page.rows[0]?.relations[0]?.rows.map(row => row.rowId)).toEqual([alice])
				delete next.byIds
				await expect(f.execute({ type: 'query', query: next })).rejects.toMatchObject({ code: 'invalid_input' })
				next.byIds = [course]
				delete child.byIds
				await expect(f.execute({ type: 'query', query: next })).rejects.toMatchObject({ code: 'invalid_input' })
				child.byIds = [changedId(created, 'bob')]
				await expect(f.execute({ type: 'query', query: next })).rejects.toMatchObject({ code: 'invalid_input' })
				child.byIds = [alice]
				next.byIds = [course, changedId(created, 'course-b'), id(7777)]
				await expect(f.execute({ type: 'query', query: next })).rejects.toMatchObject({ code: 'invalid_input' })
				next.byIds = [changedId(created, 'course-b')]
				await expect(f.execute({ type: 'query', query: next })).rejects.toMatchObject({ code: 'invalid_input' })
				next.byIds = [course]
				for (
					const changed of [
						{ ...next, fields: [] },
						{ ...next, where: { all: [{ fieldId: id(91), op: 'eq', value: { type: 'literal', value: 'A' } }] } } satisfies typeof next,
						{ ...next, orderBy: [{ fieldId: id(91), direction: 'desc' }] } satisfies typeof next,
					]
				) {
					await expect(f.execute({ type: 'query', query: changed })).rejects.toMatchObject({ code: 'invalid_input' })
				}
				leaf.byIds = [changedId(created, 'enrollment-a')]
				await expect(f.execute({ type: 'query', query: next })).rejects.toMatchObject({ code: 'invalid_input' })
			})
		})

		test('oversized cursor positions roll back quota and audit while short values in the same large field work', async () => {
			const definition = equipmentDefinition()
			const field = definition.entities[0]?.fields[0]
			if (field === undefined) throw new Error('Missing fixture field')
			field.scalar = { type: 'text', maxLength: 4000 }
			await withKernel(dialect, definition, async f => {
				const created = await f.execute(equipmentCreate('large-a', 'a'.repeat(4000)))
				await f.execute(equipmentCreate('large-z', 'z'.repeat(4000)))
				const selected = query(id(10), [id(12)])
				selected.page.limit = 1
				selected.orderBy = [{ fieldId: id(11), direction: 'asc' }]
				const before = await controlState(f)
				await expect(f.execute({ type: 'query', query: selected })).rejects.toMatchObject({ code: 'too_large' })
				expect(await controlState(f)).toEqual(before)
				await f.database.prepare(`UPDATE ${tableName(id(10))} SET ${columnName(id(11))} = ? WHERE row_id = ?`).bind(
					'a😀"\\\n'.repeat(600),
					changedId(created, 'large-a'),
				).run()
				await expect(f.execute({ type: 'query', query: selected })).rejects.toMatchObject({ code: 'too_large' })
				expect(await controlState(f)).toEqual(before)
				await f.database.prepare(`UPDATE ${tableName(id(10))} SET ${columnName(id(11))} = ? WHERE row_id = ?`).bind(
					'a😀"\\\n',
					changedId(created, 'large-a'),
				).run()
				const page = await f.execute({ type: 'query', query: selected })
				if (page.type !== 'query' || page.page.next === null) throw new Error('Missing short-position cursor')
				expect(page.page.next.length).toBeLessThanOrEqual(2048)
				selected.page.cursor = page.page.next
				const last = await f.execute({ type: 'query', query: selected })
				if (last.type !== 'query') throw new Error('Expected query')
				expect(last.page.rows).toHaveLength(1)
				expect(last.page.next).toBeNull()
			})
		})

		test('64-entity definitions only check changed models and retain implicit unlink disclosure and CAS rollback', async () => {
			const definition = equipmentDefinition()
			definition.entities.push(
				...Array.from({ length: 62 }, (_, index) => ({ id: id(8000 + index), name: `Unrelated${index}`, fields: [], unique: [], indexes: [] })),
			)
			await withKernel(dialect, definition, async f => {
				const rowId = changedId(await f.execute(equipmentCreate()), 'item')
				const loanId = changedId(
					await f.execute({
						type: 'mutate',
						idempotencyKey: 'loan',
						steps: [{
							type: 'create',
							key: 'loan',
							entityId: id(20),
							values: [],
							links: [{ relationId: id(30), targets: [{ rowId, expectedVersion: 1 }] }],
						}],
					}),
					'loan',
				)
				const command: MutateCommand = {
					type: 'mutate',
					idempotencyKey: 'remove',
					steps: [{ type: 'delete', entityId: id(10), rowId, expectedVersion: 1 }],
				}
				const before = await controlState(f)
				await expect(f.execute({ ...command, steps: [{ type: 'delete', entityId: id(10), rowId, expectedVersion: 2 }] })).rejects.toMatchObject({
					code: 'conflict',
				})
				expect(await controlState(f)).toEqual(before)
				await f.database.prepare(`UPDATE ${tableName(id(20))} SET owner_id = ?`).bind('bob').run()
				await expect(f.execute(command)).rejects.toMatchObject({ code: 'not_found' })
				expect(await controlState(f)).toEqual(before)
				await f.database.prepare(`UPDATE ${tableName(id(20))} SET owner_id = ?`).bind('alice').run()
				const deleted = await f.execute(command)
				if (deleted.type !== 'mutation') throw new Error('Expected mutation')
				expect(deleted.receipt.changes.map(change => change.rowId).sort()).toEqual([rowId, loanId].sort())
				expect(deleted.receipt.changes.every(change => change.version === 2)).toBe(true)
			})
		})

		test('M2M unlink enforces 100 total changed rows, stamps existing versions, and stays within 64 statements', async () => {
			await withKernel(dialect, trainingDefinition(), async f => {
				const course = id(9000)
				await f.database.prepare(
					`INSERT INTO ${tableName(id(90))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${
						columnName(id(91))
					}) VALUES (?, ?, ?, 1, ?, ?, ?)`,
				)
					.bind(f.access.datasetId, course, f.access.actorId, id(998), id(999), 'Course').run()
				for (let index = 0; index < 100; index++) {
					const learner = id(9100 + index)
					await f.database.prepare(
						`INSERT INTO ${tableName(id(110))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${
							columnName(id(111))
						}) VALUES (?, ?, ?, 1, ?, ?, ?)`,
					)
						.bind(f.access.datasetId, learner, f.access.actorId, id(998), id(999), 'Learner').run()
					await f.database.prepare(
						`INSERT INTO ${tableName(id(100))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${columnName(id(101))}, ${
							relationName(id(120))
						}, ${relationName(id(121))}) VALUES (?, ?, ?, 7, ?, ?, ?, ?, ?)`,
					)
						.bind(f.access.datasetId, id(9300 + index), f.access.actorId, id(998), id(999), 'enrolled', course, learner).run()
				}
				const command: MutateCommand = {
					type: 'mutate',
					idempotencyKey: 'remove-many',
					steps: [{ type: 'delete', entityId: id(90), rowId: course, expectedVersion: 1 }],
				}
				const plan = await compileMutationPlan({
					definition: f.definition,
					operatorPolicy: f.policy,
					access: f.access,
					fence: f.fence,
					command,
					operationId: id(9700),
					uuid: () => crypto.randomUUID(),
				})
				expect(plan.statements.length).toBeLessThanOrEqual(64)
				expect(plan.statements.every(statement => statement.values.length <= 100)).toBe(true)
				const before = await controlState(f)
				await expect(f.execute(command)).rejects.toMatchObject({ code: 'quota' })
				expect(await controlState(f)).toEqual(before)
				expect(await number(f, `SELECT COUNT(*) AS n FROM ${tableName(id(100))} WHERE version = 7 AND deleted_at IS NULL`)).toBe(100)
				await f.database.prepare(`UPDATE ${tableName(id(100))} SET deleted_at = 99 WHERE row_id = ?`).bind(id(9300)).run()
				const deleted = await f.execute(command)
				if (deleted.type !== 'mutation') throw new Error('Expected mutation')
				expect(deleted.receipt.changes).toHaveLength(100)
				expect(deleted.receipt.changes.filter(change => change.entityId === id(100)).every(change => change.version === 8)).toBe(true)
			})
		})
	})
}
