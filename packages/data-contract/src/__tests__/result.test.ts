import { describe, expect, test } from 'bun:test'
import {
	DATA_FAULT_HTTP_STATUS,
	DATA_LIMITS,
	dataFaultSchema,
	type DataResult,
	dataResultSchema,
	mutationReceiptSchema,
	queryPageSchema,
	queryRowRelationSchema,
	queryRowSchema,
} from '../index.js'
import { id } from './fixtures.js'

const row = { rowId: id(90), version: 3, values: [{ fieldId: id(21), value: 'Borrower' }], relations: [] }
const receipt = {
	operationId: id(80),
	requestDigest: '0123456789abcdef'.repeat(4),
	changes: [{ key: 'new-loan', entityId: id(20), rowId: id(90), version: 1 }],
	outboxIds: [id(81)],
}

describe('result and fault boundaries', () => {
	test('round-trips paginated rows with null count and receipts without exposing authority', () => {
		const queryResult = { type: 'query', page: { rows: [row], count: null, next: 'opaque-next-cursor' } } satisfies DataResult
		const mutationResult = { type: 'mutation', receipt } satisfies DataResult
		expect(dataResultSchema.parse(queryResult)).toEqual(queryResult)
		expect(dataResultSchema.parse(mutationResult)).toEqual(mutationResult)
		expect(mutationReceiptSchema.safeParse({ ...receipt, dispatchAuthority: 'secret' }).success).toBe(false)
	})

	test('accepts two result relation edges and rejects deeper results', () => {
		const inner = { ...row, relations: [{ relationId: id(31), direction: 'inverse', rows: [row], count: 1, next: null }] }
		const root = { ...row, relations: [{ relationId: id(30), direction: 'forward', rows: [inner], count: 1, next: null }] }
		expect(queryRowSchema.safeParse(root).success).toBe(true)
		expect(queryRowSchema.safeParse({ ...root, relations: [{ relationId: id(32), direction: 'forward', rows: [root], count: 1, next: null }] }).success)
			.toBe(false)
	})

	test('retains independent pagination for each relation and parent at both edges', () => {
		const input = {
			type: 'query',
			page: {
				rows: [
					{
						...row,
						relations: [{
							relationId: id(30),
							direction: 'forward',
							rows: [{
								...row,
								rowId: id(91),
								values: [{ fieldId: id(21), value: 'First parent child' }],
								relations: [{ relationId: id(31), direction: 'inverse', rows: [{ ...row, rowId: id(92) }], count: 4, next: 'first-child-next' }],
							}],
							count: 26,
							next: 'first-parent-next',
						}],
					},
					{
						...row,
						rowId: id(93),
						relations: [{
							relationId: id(30),
							direction: 'forward',
							rows: [{
								...row,
								rowId: id(94),
								values: [{ fieldId: id(21), value: 'Second parent child' }],
								relations: [{ relationId: id(31), direction: 'inverse', rows: [], count: 0, next: null }],
							}],
							count: 73,
							next: 'second-parent-next',
						}],
					},
				],
				count: 2,
				next: 'root-next',
			},
		} satisfies DataResult
		const parsed = dataResultSchema.parse(input)
		expect(parsed).toEqual(input)
		if (parsed.type !== 'query') throw new Error('Expected query result')
		expect(parsed.page.rows.flatMap(parent => parent.relations.map(relation => ({ count: relation.count, next: relation.next })))).toEqual([
			{ count: 26, next: 'first-parent-next' },
			{ count: 73, next: 'second-parent-next' },
		])
	})

	test('requires explicit count and next on every relation page', () => {
		const relation = { relationId: id(30), direction: 'forward', rows: [row] }
		const incompletePages = [relation, { ...relation, count: null }, { ...relation, next: null }]
		for (const incomplete of incompletePages) {
			expect(queryRowSchema.safeParse({ ...row, relations: [incomplete] }).success).toBe(false)
			expect(
				queryRowSchema.safeParse({
					...row,
					relations: [{ ...relation, rows: [{ ...row, relations: [incomplete] }], count: 1, next: null }],
				}).success,
			).toBe(false)
		}
		expect(queryRowRelationSchema.safeParse({ ...relation, rows: [], count: null, next: null }).success).toBe(true)
	})

	test.each([
		{ label: 'negative count', count: -1, next: null },
		{ label: 'fractional count', count: 1.5, next: null },
		{ label: 'unsafe count', count: Number.MAX_SAFE_INTEGER + 1, next: null },
		{ label: 'coerced count', count: '1', next: null },
		{ label: 'empty cursor', count: null, next: '' },
		{ label: 'oversized cursor', count: null, next: 'x'.repeat(DATA_LIMITS.maxCursorLength + 1) },
	])('rejects $label on root and relation pages at both edges', ({ label, ...pagination }) => {
		const relation = { relationId: id(30), direction: 'forward', rows: [row], ...pagination }
		expect(queryPageSchema.safeParse({ rows: [row], ...pagination }).success).toBe(false)
		expect(queryRowSchema.safeParse({ ...row, relations: [relation] }).success).toBe(false)
		expect(
			queryRowSchema.safeParse({
				...row,
				relations: [{ relationId: id(31), direction: 'inverse', rows: [{ ...row, relations: [relation] }], count: null, next: null }],
			}).success,
		).toBe(false)
	})

	test('bounds each relation page to 100 rows while allowing larger total counts', () => {
		const rows = Array.from({ length: DATA_LIMITS.maxPageSize }, (_, index) => ({ ...row, rowId: id(1000 + index) }))
		const relation = { relationId: id(30), direction: 'forward', rows, count: Number.MAX_SAFE_INTEGER, next: 'opaque-cursor' }
		expect(queryRowRelationSchema.safeParse(relation).success).toBe(true)
		expect(queryRowSchema.safeParse({ ...row, relations: [{ ...relation, rows: [row, ...rows] }] }).success).toBe(false)
		expect(
			queryRowSchema.safeParse({
				...row,
				relations: [{ ...relation, rows: [{ ...row, relations: [{ ...relation, rows: [row, ...rows] }] }] }],
			}).success,
		).toBe(false)
	})

	test('rejects unknown properties and nested page wrappers at both relation edges', () => {
		const relation = { relationId: id(30), direction: 'forward', rows: [row], count: 1, next: null }
		for (
			const invalid of [
				{ ...relation, total: 1 },
				{ ...relation, page: { rows: [row], count: 1, next: null } },
				{ relationId: id(30), direction: 'forward', page: { rows: [row], count: 1, next: null } },
			]
		) {
			expect(queryRowSchema.safeParse({ ...row, relations: [invalid] }).success).toBe(false)
			expect(queryRowSchema.safeParse({ ...row, relations: [{ ...relation, rows: [{ ...row, relations: [invalid] }] }] }).success).toBe(false)
		}
		expect(queryPageSchema.safeParse({ rows: [row], count: 1, next: null, relationCursor: 'global' }).success).toBe(false)
	})

	test('rejects invalid digests, duplicate outbox IDs and malformed row versions', () => {
		for (const requestDigest of ['a'.repeat(63), 'g'.repeat(64), 'A'.repeat(64)]) {
			expect(mutationReceiptSchema.safeParse({ ...receipt, requestDigest }).success).toBe(false)
		}
		expect(mutationReceiptSchema.safeParse({ ...receipt, outboxIds: [id(81), id(81)] }).success).toBe(false)
		expect(queryRowSchema.safeParse({ ...row, version: 0 }).success).toBe(false)
		expect(queryRowSchema.safeParse({ ...row, values: [...row.values, ...row.values] }).success).toBe(false)
	})

	test('requires bounded rows and an explicit nullable count and next cursor', () => {
		expect(queryPageSchema.safeParse({ rows: [], count: 0, next: null }).success).toBe(true)
		expect(queryPageSchema.safeParse({ rows: [row], count: -1, next: null }).success).toBe(false)
		expect(queryPageSchema.safeParse({ rows: [row], count: null }).success).toBe(false)
		expect(queryPageSchema.safeParse({ rows: Array.from({ length: 101 }, () => row), count: null, next: null }).success).toBe(false)
	})

	test('publishes typed HTTP fault mappings and rejects raw metadata', () => {
		for (const [code, status] of Object.entries(DATA_FAULT_HTTP_STATUS)) {
			expect(dataFaultSchema.safeParse({ code, message: 'Data operation refused' }).success).toBe(true)
			expect(status).toBeGreaterThanOrEqual(400)
		}
		expect(DATA_FAULT_HTTP_STATUS).toEqual({
			invalid_input: 400,
			unauthenticated: 401,
			forbidden: 403,
			not_found: 404,
			conflict: 409,
			too_large: 413,
			quota: 429,
			unavailable: 503,
		})
		expect(dataFaultSchema.safeParse({ code: 'forbidden', message: 'Refused', metadata: { capability: 'secret' } }).success).toBe(false)
		expect(dataFaultSchema.safeParse({ code: 'sql_error', message: 'Refused' }).success).toBe(false)
		expect(dataFaultSchema.safeParse({ code: 'forbidden', message: 'x'.repeat(201) }).success).toBe(false)
	})
})
