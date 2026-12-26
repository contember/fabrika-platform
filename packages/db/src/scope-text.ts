// A scope predicate as text inside a hand-written statement (`ctx.sql.scope`). The predicate is the one `ctx.db` lists
// the table by; here it is placed over the statement's own alias and compiled by the compiler of every guarded tree.

import {
	AndNode,
	BinaryOperationNode,
	FromNode,
	type OperationNode,
	OrNode,
	ParensNode,
	ReferenceNode,
	SelectQueryNode,
	TableNode,
	UnaryOperationNode,
	ValueListNode,
	ValueNode,
	WhereNode,
} from 'kysely'
import { freeze } from './builtins'
import { compilePredicate, type Database } from './database'
import { CapabilityError, QueryRefusedError } from './errors'
import { assertAllowedTree, type GuardContext } from './guard'
import { column, selectionNode } from './nodes'

/** SQL text around bound values: `parts` holds one more item than `values`. */
export interface ScopeText {
	readonly parts: readonly string[]
	readonly values: readonly unknown[]
}

/** No row: what an empty `Within` reads. */
export const NO_ROWS: ScopeText = freeze({ parts: freeze(['(false)']), values: freeze([]) })

/**
 * `predicate`, the scope of a read of `context.table`, over the rows `alias` names in another statement. The guard first
 * admits it as the scope of the read `ctx.db` would send, which also proves the shape `placed` relies on.
 */
export function scopeText(database: Database, predicate: OperationNode, alias: string, key: string, context: GuardContext): ScopeText {
	assertAllowedTree(selectionNode(context.table, key, predicate), context)
	const compiled = compilePredicate(database, placed(predicate, alias, () => schemaOf(database)))
	const parts = compiled.sql.split(database.dialect === 'postgres' ? /\$\d+/ : /\?/)
	if (parts.length !== compiled.parameters.length + 1) {
		throw new QueryRefusedError('statement_shape', `the scope of ${context.table} compiled to a text whose values do not match its placeholders`)
	}
	parts[0] = `(${parts[0] ?? ''}`
	parts[parts.length - 1] += ')'
	return { parts, values: compiled.parameters }
}

/**
 * The schema every table of the predicate is named with. A bare name would first match a CTE of the statement around it,
 * so `with <the table that hands out access> as (…)` would decide who reaches what. Asked for only by a predicate that
 * reads another table: column tests need no schema.
 */
function schemaOf(database: Database): string {
	const schema = database.dialect === 'sqlite' ? 'main' : database.schema
	if (schema === undefined) {
		throw new CapabilityError(
			'unenforceable',
			'ctx.sql.scope names the tables a relation or a condition reads by their schema, and this connection has none',
		)
	}
	return schema
}

/**
 * `node` with each test of the statement table's own columns made on `alias`. A subquery keeps its columns as they are:
 * the guard admitted only those of the one table it reads, which is named with `schema` from here on.
 */
function placed(node: OperationNode, alias: string, schema: () => string): OperationNode {
	return rebuilt(node, (reference) => column(alias, reference.column.kind === 'ColumnNode' ? reference.column.column.name : refuse(reference)), schema)
}

function rebuilt(node: OperationNode, reference: (node: ReferenceNode) => OperationNode, schema: () => string): OperationNode {
	const inner = (child: OperationNode) => rebuilt(child, reference, schema)
	if (ReferenceNode.is(node)) return reference(node)
	if (ValueNode.is(node) || ValueListNode.is(node)) return node
	if (ParensNode.is(node)) return ParensNode.create(inner(node.node))
	if (AndNode.is(node)) return AndNode.create(inner(node.left), inner(node.right))
	if (OrNode.is(node)) return OrNode.create(inner(node.left), inner(node.right))
	if (UnaryOperationNode.is(node)) return UnaryOperationNode.create(node.operator, inner(node.operand))
	if (BinaryOperationNode.is(node)) return BinaryOperationNode.create(inner(node.leftOperand), node.operator, inner(node.rightOperand))
	if (SelectQueryNode.is(node)) return subquery(node, schema)
	return refuse(node)
}

function subquery(node: SelectQueryNode, schema: () => string): SelectQueryNode {
	const table = node.from?.froms[0]
	if (table === undefined || !TableNode.is(table)) return refuse(node)
	return freeze({
		...node,
		from: FromNode.create([TableNode.createWithSchema(schema(), table.table.identifier.name)]),
		...(node.where === undefined ? {} : { where: WhereNode.create(rebuilt(node.where.where, (own) => own, schema)) }),
	})
}

function refuse(node: OperationNode): never {
	throw new QueryRefusedError('statement_shape', `a scope predicate holds no ${node.kind}`)
}
