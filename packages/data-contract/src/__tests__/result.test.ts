import { describe, expect, test } from 'bun:test'
import {
	DATA_FAULT_HTTP_STATUS,
	dataFaultSchema,
	type DataResult,
	dataResultSchema,
	mutationReceiptSchema,
	queryPageSchema,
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
		const inner = { ...row, relations: [{ relationId: id(31), direction: 'inverse', rows: [row] }] }
		const root = { ...row, relations: [{ relationId: id(30), direction: 'forward', rows: [inner] }] }
		expect(queryRowSchema.safeParse(root).success).toBe(true)
		expect(queryRowSchema.safeParse({ ...root, relations: [{ relationId: id(32), direction: 'forward', rows: [root] }] }).success).toBe(false)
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
