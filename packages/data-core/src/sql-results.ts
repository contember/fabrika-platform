import {
	DATA_LIMITS,
	type JsonObject,
	type JsonValue,
	type MutationReceipt,
	mutationReceiptSchema,
	type QueryPage,
	queryPageSchema,
	stableIdSchema,
} from '@fabrika/data-contract'
import type { SqlQueryResult } from '@fabrika/platform'
import { signCursor } from './cursor.js'
import { decodeScalarValue } from './scalar.js'
import { cursorPosition } from './sql-query.js'
import { fail, integer, type PreparedMutationPlan, type PreparedQueryPlan, type QueryResultNode, text } from './sql-seam.js'

export type RawSqlResults = SqlQueryResult<Record<string, unknown>>[]

interface RowTree {
	rowId: string
	version: number
	values: { fieldId: string; value: JsonValue }[]
	relations: RelationTree[]
}

interface RelationTree {
	relationId: string
	direction: 'forward' | 'inverse'
	rows: RowTree[]
	count: number | null
	next: string | null
}

interface PageTree {
	rows: RowTree[]
	count: number | null
	next: string | null
}

function identifier(value: unknown): string {
	const parsed = stableIdSchema.safeParse(value)
	return parsed.success ? parsed.data : fail('unavailable')
}

function rawRows(results: RawSqlResults, index: number): Record<string, unknown>[] {
	return results[index]?.results ?? fail('unavailable')
}

async function page(layout: QueryResultNode, rows: Record<string, unknown>[], parents: string[], key: CryptoKey): Promise<PageTree> {
	const visible = rows.filter(({ row_id }) => row_id !== null)
	const selected = visible.slice(0, layout.query.page.limit)
	const last = selected.at(-1)
	const next = visible.length > selected.length && last !== undefined
		? await signCursor({
			version: 1,
			binding: layout.binding,
			parents,
			ancestorSelectors: layout.ancestorSelectors,
			position: cursorPosition(layout, last),
		}, key)
		: null
	const { total } = rows[0] ?? {}
	return {
		rows: selected.map(row => {
			const { row_id, version } = row
			return {
				rowId: identifier(row_id),
				version: integer(version),
				relations: [],
				values: layout.fields.map((field, index) => ({ fieldId: field.id, value: decodeScalarValue(field.scalar, field.nullable, row[`v${index}`]) })),
			}
		}),
		count: layout.query.count ? rows.length ? integer(total) : 0 : null,
		next,
	}
}

function jsonRow(row: RowTree): JsonObject {
	return {
		rowId: row.rowId,
		version: row.version,
		values: row.values,
		relations: row.relations.map(relation => ({
			relationId: relation.relationId,
			direction: relation.direction,
			rows: relation.rows.map(jsonRow),
			count: relation.count,
			next: relation.next,
		})),
	}
}

export function enforceResponseBudget(value: unknown): void {
	if (new TextEncoder().encode(JSON.stringify(value)).byteLength > DATA_LIMITS.maxResponseBytes) return fail('too_large')
}

export async function parseQueryResults(plan: PreparedQueryPlan, results: RawSqlResults, cursorKey: CryptoKey): Promise<QueryPage> {
	const root = plan.result.nodes[0]
	if (root === undefined) return fail('unavailable')
	const rootPage = await page(root, rawRows(results, root.statementIndex), [], cursorKey)
	const trees = new Map<number, Map<string, RowTree>>()
	trees.set(0, new Map(rootPage.rows.map(row => [JSON.stringify([row.rowId]), row])))
	for (let index = 1; index < plan.result.nodes.length; index++) {
		const layout = plan.result.nodes[index]
		if (layout === undefined || layout.parentIndex === null || layout.relationId === null || layout.direction === null) return fail('unavailable')
		const parents = trees.get(layout.parentIndex)
		if (parents === undefined) return fail('unavailable')
		const groups = new Map<string, Record<string, unknown>[]>()
		for (const row of rawRows(results, layout.statementIndex)) {
			const chain = Array.from({ length: layout.depth }, (_, depth) => identifier(row[`pid${depth}`]))
			const key = JSON.stringify(chain)
			const group = groups.get(key) ?? []
			group.push(row)
			groups.set(key, group)
		}
		const children = new Map<string, RowTree>()
		for (const [chainKey, parent] of parents) {
			const raw: unknown = JSON.parse(chainKey)
			if (!Array.isArray(raw)) return fail('unavailable')
			const chain: string[] = raw.map(identifier)
			const childPage = await page(layout, groups.get(chainKey) ?? [], chain, cursorKey)
			parent.relations.push({ relationId: layout.relationId, direction: layout.direction, ...childPage })
			for (const child of childPage.rows) children.set(JSON.stringify([...chain, child.rowId]), child)
		}
		trees.set(index, children)
	}
	const candidate = { rows: rootPage.rows.map(jsonRow), count: rootPage.count, next: rootPage.next }
	const parsed = queryPageSchema.safeParse(candidate)
	if (!parsed.success) return fail('unavailable')
	enforceResponseBudget({ type: 'query', page: parsed.data })
	return parsed.data
}

export function parseMutationResults(plan: PreparedMutationPlan, results: RawSqlResults): MutationReceipt {
	const rows = rawRows(results, plan.result.receiptIndex)
	const receipt = rows[0]
	if (rows.length !== 1 || receipt === undefined) return fail('unavailable')
	const { operation_id, request_digest } = receipt
	const candidate = {
		operationId: identifier(operation_id),
		requestDigest: text(request_digest),
		outboxIds: plan.result.outboxIndex === null ? [] : rawRows(results, plan.result.outboxIndex).map(({ id }) => identifier(id)),
		changes: rawRows(results, plan.result.changesIndex).map(({ create_key, entity_id, row_id, version }) => ({
			key: create_key === null ? null : text(create_key),
			entityId: identifier(entity_id),
			rowId: identifier(row_id),
			version: integer(version),
		})),
	}
	const parsed = mutationReceiptSchema.safeParse(candidate)
	if (!parsed.success) return fail('unavailable')
	enforceResponseBudget({ type: 'mutation', receipt: parsed.data })
	return parsed.data
}
