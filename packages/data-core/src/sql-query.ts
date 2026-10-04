import { DATA_LIMITS, type JsonValue, type Query, querySchema, type Relation } from '@fabrika/data-contract'
import { cursorBodyLimit, type CursorPayload, digest, verifyCursor } from './cursor.js'
import { decodeScalarValue, encodeScalarValue } from './scalar.js'
import {
	admissionStatements,
	auditStatement,
	authorizeFields,
	entity,
	field,
	finishStatements,
	predicate,
	rowPolicy,
	validateAdmission,
	validateOperatorPolicy,
} from './sql-policy.js'
import {
	assertion,
	combine,
	enforcePlanLimits,
	fail,
	type PreparedQueryPlan,
	type QueryCompilation,
	type QueryResultNode,
	sql,
	type SqlPlanStatement,
	sqlUuidList,
} from './sql-seam.js'
import { columnName, relationName, tableName } from './storage.js'

interface QueryNode {
	layout: QueryResultNode
	parent: QueryNode | null
	relation: Relation | null
	cursor: CursorPayload | null
	index: number
	restrictId: string | null
	ancestryBinding: string
	selector: string | null
}

function queryIdentity(query: Query) {
	return { entityId: query.entityId, fields: query.fields, where: query.where, orderBy: query.orderBy }
}

function order(node: QueryNode, alias: string): string {
	return [
		...node.layout.query.orderBy.flatMap(item => {
			const name = `${alias}.${columnName(item.fieldId)}`
			return [`CASE WHEN ${name} IS NULL THEN 0 ELSE 1 END ASC`, `${name} ${item.direction.toUpperCase()}`]
		}),
		`${alias}.row_id ASC`,
	].join(', ')
}

function afterCursor(node: QueryNode, alias: string): SqlPlanStatement {
	if (node.cursor === null) return sql('1 = 1')
	const query = node.layout.query
	if (node.cursor.position.length !== query.orderBy.length + 1) return fail('invalid_input')
	const equal: SqlPlanStatement[] = []
	const greater: SqlPlanStatement[] = []
	for (let index = 0; index <= query.orderBy.length; index++) {
		const item = query.orderBy[index]
		const value = node.cursor.position[index]
		if (value === undefined) return fail('invalid_input')
		let name: string
		let encoded: string | number | null
		if (item === undefined) {
			if (typeof value !== 'string') return fail('invalid_input')
			name = `${alias}.row_id`
			encoded = value
		} else {
			const target = node.layout.orderFields[index]
			if (target === undefined) return fail('invalid_input')
			name = `${alias}.${columnName(item.fieldId)}`
			encoded = encodeScalarValue(target.scalar, target.nullable, value)
		}
		const comparison = encoded === null
			? sql(`${name} IS NOT NULL`)
			: sql(`${name} ${item?.direction === 'desc' ? '<' : '>'} ?`, encoded)
		greater.push(combine([...equal, comparison]))
		equal.push(encoded === null ? sql(`${name} IS NULL`) : sql(`${name} = ?`, encoded))
	}
	return combine(greater, ' OR ')
}

function relationJoin(context: QueryCompilation, node: QueryNode): SqlPlanStatement {
	const relation = node.relation
	if (relation === null) return fail('invalid_input')
	const forward = node.layout.direction === 'forward'
	if (relation.join === null) {
		return sql(forward ? `e.row_id = p.${relationName(relation.id)}` : `e.${relationName(relation.id)} = p.row_id`)
	}
	const join = relation.join
	const policy = rowPolicy(context, entity(context, join.entityId), 'j', 'read')
	const left = relationName(forward ? join.leftRelationId : join.rightRelationId)
	const right = relationName(forward ? join.rightRelationId : join.leftRelationId)
	return sql(
		`EXISTS (SELECT 1 FROM ${tableName(join.entityId)} j WHERE j.${left} = p.row_id AND j.${right} = e.row_id AND ${policy.text})`,
		...policy.values,
	)
}

function nodeCtes(context: QueryCompilation, node: QueryNode): SqlPlanStatement[] {
	const model = entity(context, node.layout.query.entityId)
	const query = node.layout.query
	const parent = node.parent
	const restrictions = [rowPolicy(context, model, 'e', 'read'), predicate(context, model, 'e', query.where)]
	if (query.byIds !== undefined) restrictions.push(sql(`e.row_id IN (${sqlUuidList(query.byIds)})`))
	if (node.restrictId !== null) restrictions.push(sql('e.row_id = ?', node.restrictId))
	let from = `${tableName(model.id)} e`
	const parents: string[] = []
	if (parent !== null) {
		from += ` JOIN q${parent.index} p ON p.rn <= ${parent.layout.query.page.limit}`
		restrictions.push(relationJoin(context, node))
		for (let depth = 0; depth < parent.layout.depth; depth++) parents.push(`p.pid${depth} AS pid${depth}`)
		parents.push(`p.row_id AS pid${parent.layout.depth}`)
	}
	const partition = Array.from({ length: node.layout.depth }, (_, index) => `pid${index}`).join(', ')
	const where = combine(restrictions)
	const cursor = afterCursor(node, 'b')
	return [
		sql(`b${node.index} AS (SELECT e.*${parents.length ? `, ${parents.join(', ')}` : ''} FROM ${from} WHERE ${where.text})`, ...where.values),
		sql(
			`r${node.index} AS (SELECT b.*, ROW_NUMBER() OVER (${partition ? `PARTITION BY ${partition} ` : ''}ORDER BY ${
				order(node, 'b')
			}) AS rn FROM b${node.index} b WHERE ${cursor.text})`,
			...cursor.values,
		),
		sql(`q${node.index} AS (SELECT * FROM r${node.index} WHERE rn <= ?)`, query.page.limit + 1),
	]
}

function selectNode(context: QueryCompilation, node: QueryNode): SqlPlanStatement {
	const chain: QueryNode[] = []
	let ancestor: QueryNode | null = node
	while (ancestor !== null) {
		chain.unshift(ancestor)
		ancestor = ancestor.parent
	}
	const ctes = chain.flatMap(item => nodeCtes(context, item))
	const columns = [
		'q.row_id',
		'q.version',
		'q.rn',
		...node.layout.fields.map((item, index) =>
			`CASE WHEN q.rn <= ${node.layout.query.page.limit} THEN q.${columnName(item.id)} ELSE NULL END AS v${index}`
		),
		...node.layout.orderFields.map((item, index) =>
			`CASE WHEN q.rn <= ${node.layout.query.page.limit} THEN q.${columnName(item.id)} ELSE NULL END AS o${index}`
		),
	]
	let from: string
	let countFilter = ''
	const parent = node.parent
	if (parent === null) {
		from = `(SELECT 1 AS anchor) a LEFT JOIN q${node.index} q ON 1 = 1`
	} else {
		const parentMatches: string[] = []
		for (let depth = 0; depth < node.layout.depth; depth++) {
			const expression = depth === node.layout.depth - 1 ? 'p.row_id' : `p.pid${depth}`
			columns.push(`${expression} AS pid${depth}`)
			parentMatches.push(`q.pid${depth} = ${expression}`)
		}
		from = `q${parent.index} p LEFT JOIN q${node.index} q ON ${parentMatches.join(' AND ')} WHERE p.rn <= ${parent.layout.query.page.limit}`
		countFilter = ` WHERE ${parentMatches.map(item => item.replaceAll('q.', 'b.')).join(' AND ')}`
	}
	columns.push(node.layout.query.count ? `(SELECT COUNT(*) FROM b${node.index} b${countFilter}) AS total` : 'NULL AS total')
	return sql(
		`WITH ${ctes.map(item => item.text).join(', ')} SELECT ${columns.join(', ')} FROM ${from} ORDER BY ${
			node.layout.depth ? `${Array.from({ length: node.layout.depth }, (_, depth) => `pid${depth}`).join(', ')}, ` : ''
		}q.rn`,
		...ctes.flatMap(item => [...item.values]),
	)
}

function responseBudget(context: QueryCompilation, nodes: QueryNode[]): SqlPlanStatement {
	const ctes = nodes.flatMap(node => nodeCtes(context, node))
	const costs = nodes.map(node => {
		const fieldCosts = node.layout.fields.map(item => `(COALESCE(length(CAST(q.${columnName(item.id)} AS TEXT)), 0) + 3) * 6`)
		const rowCost = [String(200 + node.layout.fields.length * 60), ...fieldCosts].join(' + ')
		const rows = `(SELECT COALESCE(SUM(${rowCost}), 0) FROM q${node.index} q WHERE q.rn <= ${node.layout.query.page.limit})`
		const parents = node.parent === null ? '1' : `(SELECT COUNT(*) FROM q${node.parent.index} WHERE rn <= ${node.parent.layout.query.page.limit})`
		return `${rows} + ${parents} * 2048`
	})
	const cursorChecks = nodes.map(node => {
		const fixedBytes = new TextEncoder().encode(JSON.stringify({
			version: 1,
			binding: node.layout.binding,
			parents: Array.from({ length: node.layout.depth }, () => '00000000-0000-4000-8000-000000000000'),
			ancestorSelectors: node.layout.ancestorSelectors,
			position: [],
		})).byteLength
		const positions = node.layout.orderFields.map(item => {
			const value = `q.${columnName(item.id)}`
			const length = `length(CAST(${value} AS TEXT))`
			const scalar = item.scalar
			const cost = scalar.type === 'boolean' ? '5' : scalar.type === 'integer'
				? length
				: scalar.type === 'decimal'
				? `${length} + ${scalar.scale + 4}`
				: `${length} * 6 + 2`
			return `CASE WHEN ${value} IS NULL THEN 4 ELSE ${cost} END`
		})
		const parentMatch = Array.from({ length: node.layout.depth }, (_, depth) => `next.pid${depth} = q.pid${depth}`)
		const lookahead = `EXISTS (SELECT 1 FROM q${node.index} next WHERE next.rn = ${node.layout.query.page.limit + 1}${
			parentMatch.length ? ` AND ${parentMatch.join(' AND ')}` : ''
		})`
		// Six bytes per Unicode scalar bounds UTF-8 and JSON escapes; metadata, commas and UUID bytes are exact.
		const bodyBytes = [String(fixedBytes + 38 + positions.length), ...positions].join(' + ')
		return `NOT EXISTS (SELECT 1 FROM q${node.index} q WHERE q.rn = ${node.layout.query.page.limit} AND ${lookahead} AND (${bodyBytes}) > ${
			cursorBodyLimit(context.cursorKey)
		})`
	})
	// Six bytes per character covers JSON escaping and UTF-8; cursor space is reserved per parent page.
	return assertion(
		sql(
			`(WITH ${ctes.map(item => item.text).join(', ')} SELECT (${costs.join(' + ')}) <= ? AND ${cursorChecks.join(' AND ')})`,
			...ctes.flatMap(item => [...item.values]),
			DATA_LIMITS.maxResponseBytes,
		),
		context.operationId,
		'too_large',
	)
}

export async function compileQueryPlan(context: QueryCompilation): Promise<PreparedQueryPlan> {
	validateAdmission(context, false)
	validateOperatorPolicy(context)
	const parsed = querySchema.safeParse(context.query)
	if (!parsed.success) return fail('invalid_input')
	const nodes: QueryNode[] = []
	const authorityBinding = await digest({
		definition: context.definition,
		policy: context.operatorPolicy,
		access: context.access,
	})
	async function visit(query: Query, parent: QueryNode | null, relation: Relation | null, direction: QueryResultNode['direction']): Promise<void> {
		const model = entity(context, query.entityId)
		authorizeFields(context, model.id, 'readFields', query.fields)
		authorizeFields(context, model.id, 'filterFields', query.where.all.map(item => item.fieldId))
		authorizeFields(context, model.id, 'orderFields', query.orderBy.map(item => item.fieldId))
		const path = parent === null ? 'root' : `${parent.layout.path}/${relation?.id}:${direction}`
		const ancestryBinding = await digest({ authorityBinding, path, parentBinding: parent?.ancestryBinding ?? null, query: queryIdentity(query) })
		const selector = query.byIds === undefined ? null : await digest([...query.byIds].sort())
		const binding = await digest({ ancestryBinding, selector })
		const cursor = query.page.cursor === null ? null : await verifyCursor(query.page.cursor, binding, context.cursorKey)
		const depth = parent === null ? 0 : parent.layout.depth + 1
		if (cursor !== null && cursor.parents.length !== depth) return fail('invalid_input')
		const node: QueryNode = {
			index: nodes.length,
			parent,
			relation,
			cursor,
			restrictId: null,
			ancestryBinding,
			selector,
			layout: {
				statementIndex: 0,
				parentIndex: parent?.index ?? null,
				path,
				relationId: relation?.id ?? null,
				direction,
				query,
				fields: query.fields.map(id => field(model, id)),
				orderFields: query.orderBy.map(item => field(model, item.fieldId)),
				binding,
				ancestorSelectors: parent === null ? [] : [...parent.layout.ancestorSelectors, parent.selector],
				depth,
			},
		}
		nodes.push(node)
		for (const selection of query.relations) {
			const linked = context.definition.relations.find(item => item.id === selection.relationId)
			if (linked === undefined) return fail('invalid_input')
			const source = selection.direction === 'forward' ? linked.sourceEntityId : linked.targetEntityId
			const target = selection.direction === 'forward' ? linked.targetEntityId : linked.sourceEntityId
			if (source !== query.entityId || target !== selection.query.entityId) return fail('invalid_input')
			await visit(selection.query, node, linked, selection.direction)
		}
	}
	await visit(parsed.data, null, null, null)
	for (const node of nodes) {
		let parent = node.parent
		for (let index = (node.cursor?.parents.length ?? 0) - 1; index >= 0; index--) {
			const id = node.cursor?.parents[index]
			if (parent === null || id === undefined || (parent.restrictId !== null && parent.restrictId !== id)) return fail('invalid_input')
			const originalSelector = node.cursor?.ancestorSelectors[index]
			const currentIds = parent.layout.query.byIds
			if (originalSelector === undefined || (currentIds !== undefined && !currentIds.includes(id))) return fail('invalid_input')
			// A signed parent proves initial selector membership; only that exact parent may replace the original selector.
			if (parent.selector !== originalSelector && (currentIds?.length !== 1 || currentIds[0] !== id)) return fail('invalid_input')
			parent.restrictId = id
			parent = parent.parent
		}
	}
	const statements = admissionStatements(context, await digest(context.definition))
	statements.push(responseBudget(context, nodes))
	for (const node of nodes) {
		node.layout.statementIndex = statements.length
		statements.push(selectNode(context, node))
	}
	statements.push(auditStatement(context, 'query'), ...finishStatements(context))
	enforcePlanLimits(statements)
	return { type: 'query', statements, result: { nodes: nodes.map(node => node.layout) } }
}

export function cursorPosition(layout: QueryResultNode, row: Record<string, unknown>): JsonValue[] {
	const { row_id } = row
	return [
		...layout.orderFields.map((item, index) => decodeScalarValue(item.scalar, item.nullable, row[`o${index}`])),
		typeof row_id === 'string' ? row_id : fail('unavailable'),
	]
}
