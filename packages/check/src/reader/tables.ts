// Reads `src/db/tables.ts` into table policies without executing it: the arguments of
// `defineTables(vocabulary, columns)({ … })` are read as literals, then parsed by `@fabrika/db`'s own policy parse,
// which derives each table's containment from the vocabulary as `defineTables` does.

import { zodSchemaOf } from '@fabrika/app/schema'
import { PolicyError, readTables, type Tables } from '@fabrika/db/tables'
import { children, identifierName, type ParsedModule } from '../ast'
import type { Located, ModuleGraph } from '../graph'
import { TABLES_EXPORT, TABLES_FILE } from '../layout'
import { BUILDER_IMPORTS, decompose } from '../rules/literal'
import type { ReaderProblems } from './problems'
import { type LiteralValue, ValueReader } from './value'

const ALLOWED_CALL = `export const ${TABLES_EXPORT} = defineTables(vocabulary, columns)({ … })`
const ALLOWED_POLICY = 'a table policy defineTables accepts (packages/db/CLAUDE.md)'

/** The policies of `src/db/tables.ts`, as `defineTables` returns them; `null` after recording why not. */
export function readTablesValue(graph: ModuleGraph, module: ParsedModule, problems: ReaderProblems): Tables<unknown, unknown> | null {
	const binding = graph.exported(module, TABLES_EXPORT)
	if (binding.kind !== 'const' || binding.init === undefined) {
		problems.add({ module, node: module.program }, `${TABLES_FILE} exports no const '${TABLES_EXPORT}'`, ALLOWED_CALL)
		return null
	}
	const at: Located = { module: binding.module, node: binding.init }
	const { root, links } = decompose(binding.init)
	const imported = graph.index(binding.module).imports.get(identifierName(root) ?? '')
	const builder = imported === undefined ? undefined : BUILDER_IMPORTS[imported.specifier]?.[imported.imported]
	const [first, second] = links
	const [vocabularyNode, columnsNode] = first?.kind === 'call' ? tableArguments(first.node) : [undefined, undefined]
	const policiesNode = second?.kind === 'call' ? soleArgument(second.node) : undefined
	if (builder !== 'tables' || links.length !== 2 || vocabularyNode === undefined || columnsNode === undefined || policiesNode === undefined) {
		problems.add(at, `'${TABLES_EXPORT}' is not one call of defineTables with the vocabulary and the column list, then the policies`, ALLOWED_CALL)
		return null
	}
	const reader = new ValueReader(graph, problems)
	const vocabulary = reader.value({ module: binding.module, node: vocabularyNode })
	const columns = reader.value({ module: binding.module, node: columnsNode })
	const policies = reader.value({ module: binding.module, node: policiesNode })
	if (vocabulary === null || columns === null || policies === null) {
		return null
	}
	if (!isVocabulary(vocabulary)) {
		problems.add({ module: binding.module, node: vocabularyNode }, 'the first argument of defineTables is not the vocabulary', ALLOWED_CALL)
		return null
	}
	const plainVocabulary = plainOf(vocabulary, problems)
	const plainColumns = plainOf(columns, problems)
	const plainPolicies = plainOf(policies, problems)
	if (plainVocabulary === undefined || plainColumns === undefined || plainPolicies === undefined) {
		return null
	}
	try {
		return readTables(plainColumns, plainPolicies, plainVocabulary)
	} catch (error) {
		if (!(error instanceof PolicyError)) {
			throw error
		}
		problems.add(at, error.message, ALLOWED_POLICY)
		return null
	}
}

/** `(vocabulary, columns)`; anything else, the form that names the action union by hand included, is neither. */
function tableArguments(call: Located['node']): readonly [Located['node'] | undefined, Located['node'] | undefined] {
	const args = children(call, 'arguments')
	const [vocabulary, columns] = args
	const argument = (node: (typeof args)[number] | undefined) => node === null || node === undefined || node.type === 'SpreadElement' ? undefined : node
	return args.length === 2 ? [argument(vocabulary), argument(columns)] : [undefined, undefined]
}

/** What `defineVocabulary` returns, as the reader has it: an object with the vocabulary's sections. */
function isVocabulary(value: LiteralValue): boolean {
	return value.kind === 'object' && ['app', 'dimensions', 'actions', 'roles'].every((section) => value.entries.has(section))
}

function soleArgument(call: Located['node']): Located['node'] | undefined {
	const args = children(call, 'arguments')
	const [only] = args
	return args.length === 1 && only !== null && only !== undefined && only.type !== 'SpreadElement' ? only : undefined
}

/**
 * The value as `defineTables` would receive it at runtime; `undefined` after recording a value it cannot hold. A schema
 * stands only as a column's schema in a policy's `json` (`schema` is true there): the policy parse checks it, and the
 * artifact leaves it out.
 */
function plainOf(value: LiteralValue, problems: ReaderProblems, schema = false): unknown {
	switch (value.kind) {
		case 'string':
		case 'number':
		case 'boolean':
			return value.value
		case 'null':
			return null
		case 'array': {
			const items: unknown[] = []
			for (const item of value.items) {
				const plain = plainOf(item, problems)
				if (plain === undefined) {
					return undefined
				}
				items.push(plain)
			}
			return items
		}
		case 'object': {
			const entries: [string, unknown][] = []
			for (const [key, entry] of value.entries) {
				const plain = key === 'json' && entry.kind === 'object' ? jsonSchemasOf(entry.entries, problems) : plainOf(entry, problems)
				if (plain === undefined) {
					return undefined
				}
				entries.push([key, plain])
			}
			return Object.fromEntries(entries)
		}
		case 'schema':
			if (schema && value.data) {
				// Held as data at runtime, which `defineTables` refuses: it takes a zod schema only.
				problems.add(value.at, "a schema of @fabrika/app/schema's z in json", "z of 'zod/v4' for a JSON column's schema")
				return undefined
			}
			if (schema) {
				return zodSchemaOf(value.schema)
			}
			problems.add(value.at, 'a schema in a table policy', "a z.* schema only as a column's in json: { <column>: schema }")
			return undefined
		default:
			problems.add(value.at, `a ${value.kind} in a table policy`, 'strings, arrays and objects of them')
			return undefined
	}
}

/** A `json` entry: column → its schema, each read as the zod schema the module would hold. */
function jsonSchemasOf(entries: ReadonlyMap<string, LiteralValue>, problems: ReaderProblems): Record<string, unknown> | undefined {
	const schemas: [string, unknown][] = []
	for (const [column, entry] of entries) {
		const plain = plainOf(entry, problems, true)
		if (plain === undefined) {
			return undefined
		}
		schemas.push([column, plain])
	}
	return Object.fromEntries(schemas)
}
