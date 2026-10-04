import { describe, expect, test } from 'bun:test'
import {
	capabilitySchema,
	DATA_LIMITS,
	type DataRequest,
	dataRequestSchema,
	mutateCommandSchema,
	type Mutation,
	mutationSchema,
	type OutboxEffect,
	type Query,
	querySchema,
	targetRefSchema,
} from '../index.js'
import { id, query } from './fixtures.js'

const capability = 'A'.repeat(43)
const request = { version: 1, capability, requestId: id(1), command: { type: 'query', query: query() } } satisfies DataRequest
const create = {
	type: 'create',
	key: 'new-loan',
	entityId: id(20),
	values: [{ fieldId: id(21), value: 'Borrower' }],
	links: [{ relationId: id(30), targets: [{ rowId: id(10), expectedVersion: 2 }] }],
} satisfies Mutation

describe('query transport boundary', () => {
	test('defaults an omitted page limit without altering filters or cursor', () => {
		const input = { ...request, command: { type: 'query', query: { ...query(), page: { cursor: 'opaque-policy-bound-cursor' } } } }
		const parsed = dataRequestSchema.parse(input)
		if (parsed.command.type !== 'query') throw new Error('Expected query')
		expect(parsed.command.query.page).toEqual({ limit: 25, cursor: 'opaque-policy-bound-cursor' })
		expect(parsed.command.query.where).toEqual(query().where)
	})

	test('preserves absent ID selectors without adding defaults to existing queries', () => {
		const input = { ...query(), relations: [{ relationId: id(30), direction: 'forward', query: { ...query(), relations: [] } }] } satisfies Query
		const parsed = querySchema.parse(input)
		expect(parsed).toEqual(input)
		expect(Object.hasOwn(parsed, 'byIds')).toBe(false)
		for (const relation of parsed.relations) expect(Object.hasOwn(relation.query, 'byIds')).toBe(false)
		expect(JSON.stringify(parsed)).not.toContain('"byIds"')
	})

	test('preserves parent and nested target ID selectors alongside existing filters and cursors', () => {
		const input = {
			...request,
			command: {
				type: 'query',
				query: {
					...query(),
					byIds: [id(90)],
					relations: [{
						relationId: id(30),
						direction: 'forward',
						query: {
							...query(),
							byIds: [id(91)],
							page: { limit: 25, cursor: 'first-parent-next' },
							relations: [{
								relationId: id(31),
								direction: 'inverse',
								query: { ...query(), byIds: [id(92)], relations: [], page: { limit: 25, cursor: 'first-child-next' } },
							}],
						},
					}],
				},
			},
		} satisfies DataRequest
		expect(dataRequestSchema.parse(input)).toEqual(input)
	})

	test('accepts at most 100 unique row IDs without changing query node budgets', () => {
		const byIds = Array.from({ length: 100 }, (_, index) => id(1000 + index))
		expect(querySchema.parse({ ...query(), byIds }).byIds).toEqual(byIds)
		const nodes = {
			...query(),
			byIds: [id(90)],
			fields: [],
			relations: Array.from({ length: 64 }, (_, index) => ({
				relationId: id(100 + index),
				direction: 'forward',
				query: { ...query(), fields: [], byIds: [id(1000 + index)] },
			})),
		}
		expect(querySchema.safeParse(nodes).success).toBe(false)
	})

	test.each([
		{ label: 'empty selection', byIds: [] },
		{ label: 'duplicate IDs', byIds: [id(90), id(90)] },
		{ label: 'non-UUID ID', byIds: ['not-a-row-id'] },
		{ label: 'non-string ID', byIds: [90] },
		{ label: 'oversized selection', byIds: Array.from({ length: 101 }, (_, index) => id(1000 + index)) },
		{ label: 'null selection', byIds: null },
		{ label: 'non-array selection', byIds: id(90) },
	])('rejects $label at root and both relation query edges', ({ label, byIds }) => {
		const invalid = { ...query(), byIds }
		const inner = { ...query(), relations: [{ relationId: id(31), direction: 'inverse', query: invalid }] }
		expect(querySchema.safeParse(invalid).success).toBe(false)
		expect(querySchema.safeParse({ ...query(), relations: [{ relationId: id(30), direction: 'forward', query: invalid }] }).success).toBe(false)
		expect(querySchema.safeParse({ ...query(), relations: [{ relationId: id(30), direction: 'forward', query: inner }] }).success).toBe(false)
	})

	test('permits two relation edges including inverse traversal and rejects a third', () => {
		const leaf = query()
		const inner = { ...query(), relations: [{ relationId: id(31), direction: 'inverse', query: leaf }] }
		const root = { ...query(), relations: [{ relationId: id(30), direction: 'forward', query: inner }] }
		expect(querySchema.safeParse(root).success).toBe(true)
		expect(querySchema.safeParse({ ...root, relations: [{ relationId: id(32), direction: 'forward', query: root }] }).success).toBe(false)
	})

	test('bounds query nodes and selected fields across the tree', () => {
		const nodes = {
			...query(),
			fields: [],
			relations: Array.from({ length: 64 }, (_, index) => ({ relationId: id(100 + index), direction: 'forward', query: query() })),
		}
		expect(querySchema.safeParse(nodes).success).toBe(false)
		const fields = Array.from({ length: 65 }, (_, index) => id(100 + index))
		const selections = { ...query(), fields, relations: [{ relationId: id(30), direction: 'forward', query: { ...query(), fields } }] }
		expect(querySchema.safeParse(selections).success).toBe(false)
	})

	test.each([
		{ ...query(), page: { limit: 0, cursor: null } },
		{ ...query(), page: { limit: 101, cursor: null } },
		{ ...query(), page: { limit: '25', cursor: null } },
		{ ...query(), page: { limit: 25, cursor: '' } },
		{ ...query(), page: { limit: 25, cursor: 'x'.repeat(DATA_LIMITS.maxCursorLength + 1) } },
		{ ...query(), fields: [id(21), id(21)] },
		{ ...query(), orderBy: [{ fieldId: id(23), direction: 'asc' }, { fieldId: id(23), direction: 'desc' }] },
		{ ...query(), relations: [0, 1].map(() => ({ relationId: id(30), direction: 'forward', query: query() })) },
		{ ...query(), where: { all: [], expression: 'true' } },
	])('rejects invalid pagination or selections %j', input => {
		expect(querySchema.safeParse(input).success).toBe(false)
	})

	test('accepts canonical 32-byte capability encodings only', () => {
		expect(capabilitySchema.safeParse(capability).success).toBe(true)
		expect(capabilitySchema.safeParse(`${'z'.repeat(42)}8`).success).toBe(true)
		for (const value of ['A'.repeat(42), 'A'.repeat(44), `${capability}=`, `${'A'.repeat(42)}B`, `${'A'.repeat(42)}+`]) {
			expect(capabilitySchema.safeParse(value).success).toBe(false)
		}
	})

	test.each(['actor', 'actorId', 'app', 'environment', 'dataset', 'rawSQL', 'source', 'credential'])('rejects caller-supplied %s', field => {
		expect(dataRequestSchema.safeParse({ ...request, [field]: 'forged' }).success).toBe(false)
		expect(dataRequestSchema.safeParse({ ...request, command: { ...request.command, [field]: 'forged' } }).success).toBe(false)
		expect(querySchema.safeParse({ ...query(), [field]: 'forged' }).success).toBe(false)
	})

	test('rejects unsupported versions, malformed IDs and raw SQL commands', () => {
		expect(dataRequestSchema.safeParse({ ...request, version: 2 }).success).toBe(false)
		expect(dataRequestSchema.safeParse({ ...request, requestId: 'records; DROP TABLE records' }).success).toBe(false)
		expect(dataRequestSchema.safeParse({ ...request, command: { type: 'sql', query: 'SELECT * FROM records' } }).success).toBe(false)
	})
})

describe('mutation and workflow transport boundary', () => {
	test('preserves mutation and transition request identity when effects are omitted', () => {
		const inputs: DataRequest[] = [
			{ ...request, command: { type: 'mutate', idempotencyKey: 'loan:create:1', steps: [create] } },
			{ ...request, command: { type: 'transition', idempotencyKey: 'lend:1', transitionId: id(51), rowId: id(90), expectedVersion: 4 } },
		]
		for (const input of inputs) {
			const parsed = dataRequestSchema.parse(input)
			expect(parsed).toEqual(input)
			expect(Object.hasOwn(parsed.command, 'effects')).toBe(false)
			expect(JSON.stringify(parsed)).toBe(JSON.stringify(input))
		}
	})

	test('accepts multiple integration effects alongside domain writes and workflow transitions', () => {
		const effects: readonly OutboxEffect[] = [
			{ integrationId: id(160), payload: { kind: 'loan.lent', rowId: id(90), equipment: ['projector'], deadline: null } },
			{ integrationId: id(161), payload: { kind: 'training.complete', score: '92.50', attendance: { present: true } } },
		]
		const inputs: DataRequest[] = [
			{ ...request, command: { type: 'mutate', idempotencyKey: 'loan:create:1', steps: [create], effects } },
			{ ...request, command: { type: 'transition', idempotencyKey: 'lend:1', transitionId: id(51), rowId: id(90), expectedVersion: 4, effects } },
		]
		for (const input of inputs) {
			const parsed = dataRequestSchema.parse(input)
			expect(parsed).toEqual(input)
			if (parsed.command.type === 'query') throw new Error('Expected mutation or transition')
			expect(Object.isFrozen(parsed.command.effects)).toBe(true)
		}
		expect(Object.isFrozen(effects)).toBe(false)
	})

	test('accepts standalone effects through mutate but rejects an empty command', () => {
		const input = {
			...request,
			command: { type: 'mutate', idempotencyKey: 'notify:1', steps: [], effects: [{ integrationId: id(160), payload: { message: 'Ready' } }] },
		} satisfies DataRequest
		expect(dataRequestSchema.parse(input)).toEqual(input)
		expect(dataRequestSchema.safeParse({ ...request, command: { type: 'mutate', idempotencyKey: 'notify:1', steps: [] } }).success).toBe(false)
		expect(dataRequestSchema.safeParse({ ...input, command: { ...input.command, effects: [] } }).success).toBe(false)
		expect(
			dataRequestSchema.safeParse({
				...request,
				command: { type: 'mutate', idempotencyKey: 'notify:1', effects: input.command.effects },
			}).success,
		).toBe(false)
	})

	test('never admits effects on a read-only query or request envelope', () => {
		const effects = [{ integrationId: id(160), payload: { message: 'Ready' } }]
		expect(dataRequestSchema.safeParse({ ...request, effects }).success).toBe(false)
		expect(dataRequestSchema.safeParse({ ...request, command: { ...request.command, effects } }).success).toBe(false)
		expect(dataRequestSchema.safeParse({ ...request, command: { type: 'query', query: { ...query(), effects } } }).success).toBe(false)
	})

	test('accepts atomic batch-local references, explicit versions and structured JSON values', () => {
		const input = {
			...request,
			command: {
				type: 'mutate',
				idempotencyKey: 'loan:create:1',
				steps: [create, {
					type: 'update',
					entityId: id(10),
					rowId: id(90),
					expectedVersion: 3,
					values: [{ fieldId: id(113), value: { lessons: ['first', 'second'], enabled: true, score: null } }],
					links: [{ relationId: id(30), targets: [{ createdKey: 'new-loan' }] }],
				}],
			},
		} satisfies DataRequest
		expect(dataRequestSchema.parse(input)).toEqual(input)
		expect(
			dataRequestSchema.safeParse({
				...request,
				command: { type: 'transition', idempotencyKey: 'lend:1', transitionId: id(51), rowId: id(90), expectedVersion: 4 },
			}).success,
		).toBe(true)
	})

	test('requires positive expected versions for existing row targets and writes', () => {
		for (const expectedVersion of [undefined, 0, -1, 1.5]) {
			expect(targetRefSchema.safeParse({ rowId: id(90), expectedVersion }).success).toBe(false)
			expect(mutationSchema.safeParse({ type: 'delete', entityId: id(20), rowId: id(90), expectedVersion }).success).toBe(false)
		}
		expect(targetRefSchema.safeParse({ rowId: id(90), expectedVersion: 1, createdKey: 'other' }).success).toBe(false)
	})

	test('rejects ambiguous duplicate values, links, targets and batch keys', () => {
		expect(mutationSchema.safeParse({ ...create, values: [...create.values, ...create.values] }).success).toBe(false)
		expect(mutationSchema.safeParse({ ...create, links: [...create.links, ...create.links] }).success).toBe(false)
		expect(mutationSchema.safeParse({ ...create, links: [{ relationId: id(30), targets: [{ createdKey: 'same' }, { createdKey: 'same' }] }] }).success)
			.toBe(false)
		expect(mutateCommandSchema.safeParse({ type: 'mutate', idempotencyKey: 'key', steps: [create, create] }).success).toBe(false)
	})

	test('bounds batches and ASCII idempotency keys', () => {
		expect(mutateCommandSchema.safeParse({ type: 'mutate', idempotencyKey: 'key', steps: [] }).success).toBe(false)
		expect(
			mutateCommandSchema.safeParse({
				type: 'mutate',
				idempotencyKey: 'key',
				steps: Array.from({ length: 101 }, (_, index) => ({ ...create, key: `create-${index}` })),
			}).success,
		).toBe(false)
		for (const idempotencyKey of ['', 'a'.repeat(201), 'new\nkey', 'non-ASCII-é']) {
			expect(mutateCommandSchema.safeParse({ type: 'mutate', idempotencyKey, steps: [create] }).success).toBe(false)
		}
	})

	test('rejects non-JSON values and credential/SQL properties inside mutation payloads', () => {
		expect(mutationSchema.safeParse({ ...create, values: [{ fieldId: id(21), value: { secret: undefined } }] }).success).toBe(false)
		expect(mutationSchema.safeParse({ ...create, values: [{ fieldId: id(21), value: Number.POSITIVE_INFINITY }] }).success).toBe(false)
		expect(mutationSchema.safeParse({ ...create, actorId: id(1) }).success).toBe(false)
		expect(mutationSchema.safeParse({ ...create, values: [{ fieldId: id(21), value: 'valid', sql: 'SELECT secret' }] }).success).toBe(false)
	})
})
