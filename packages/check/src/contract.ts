// @fabrika/check/contract — the static contract reader. It reads `fabrika.contract.ts` and the schema modules it imports
// from their text, as Control has them at a commit, and executes no application code. Browser- and Worker-safe: no
// Node or Bun API, so a Worker can bundle it.

import { type AnyContract, compileContract } from '@fabrika/app/contract'
import type { ContractArtifact, TablePolicyArtifact } from '@fabrika/auth-core'
import { type TablePolicies, tablePolicies, type Tables } from '@fabrika/db/tables'
import { child, children, nodeCount, nodeDepth, type ParsedModule, utf8Bytes } from './ast'
import { type Finding, formatFinding } from './finding'
import { type Located, ModuleGraph } from './graph'
import { sourceGraphInputs } from './inputs'
import {
	CONTRACT_EXPORT,
	CONTRACT_FILE,
	isRelativeSpecifier,
	isSourceFile,
	MIGRATIONS_DIR,
	resolveRelative,
	TABLES_EXPORT,
	TABLES_FILE,
} from './layout'
import { CONTRACT_LIMITS } from './limits'
import { ReaderProblems } from './reader/problems'
import { readContractValue } from './reader/surface'
import { readTablesValue } from './reader/tables'
import { ValueReader } from './reader/value'
import { importedSpecifiers } from './references'
import { checkLiteralGraph } from './rules/literal'
import { offsets, parseShellModule, type Range } from './slice'
import { checkTrustedResolution } from './trust'

export { ContractError } from '@fabrika/app/contract'
export { accessTables } from '@fabrika/db/tables'
// Control reads the database a Cloudflare application chose from `fabrika.config.ts` with the same static read.
export { type ApplicationTarget, applicationTarget, READABLE_DATABASE_SHAPE } from './dialect'
export { type Finding, formatFinding } from './finding'
export { CONFIG_FILE, CONTRACT_FILE, MIGRATIONS_DIR, TABLES_FILE } from './layout'
export { CONTRACT_LIMITS } from './limits'
export { lockedRegistryVersion, LOCKFILE } from './lockfile'
export { isSqlStatementSource, readSqlStatements, type SqlStatement, type SqlStatementsResult } from './sql-statements'
export { CHECKER_VERSION } from './version'

/** Every form the reader refuses, each with its file, line, column and the allowed form. */
export class ContractSourceError extends Error {
	override readonly name = 'ContractSourceError'
	readonly findings: readonly Finding[]

	constructor(findings: readonly Finding[]) {
		super(`the contract cannot be read from source:\n${findings.map(formatFinding).join('\n')}`)
		this.findings = findings
	}
}

/**
 * The contract artifact of an application, read from the text of its files (path relative to the application root →
 * text): `fabrika.contract.ts`, every module it imports and the configuration that applies to them (`readContract`),
 * and `src/db/tables.ts` with the modules it imports (`readTablesDefinition`). `tables`, when given, replaces what
 * `src/db/tables.ts` declares: its parsed policies, or the artifact form of each policy.
 *
 * Throws `ContractSourceError` for a form the reader refuses, and `ContractError` with the same problems
 * `compileContract` reports for a contract that does not compile.
 */
export function readContractSource(
	files: ReadonlyMap<string, string>,
	tables?: Tables<unknown, unknown> | Readonly<Record<string, TablePolicyArtifact>>,
): ContractArtifact {
	if (tables !== undefined) return compileContract(readContract(files), tables)
	return readContractSources(files).artifact
}

/** The contract artifact, and the table policies of `src/db/tables.ts` it was compiled with (`null` when none were read). */
export interface ContractSources {
	readonly artifact: ContractArtifact
	readonly tables: Tables<unknown, unknown> | null
}

/**
 * The contract artifact of an application and the table policies it was compiled with, read from source. Ownership is
 * decided from the contract first: a contract that owns its database (ADR-0098) is compiled without `src/db/tables.ts`,
 * which is not read even when present. Throws as `readContractSource` does.
 */
export function readContractSources(
	files: ReadonlyMap<string, string>,
	exists: (path: string) => boolean = (path) => files.has(path),
): ContractSources {
	const contract = readContract(files, exists)
	if (ownsDatabase(contract)) return { artifact: compileContract(contract, {}), tables: null }
	const tables = readTablesDefinition(files)
	return { artifact: compileContract(contract, tables ?? {}), tables }
}

/** Whether the contract declares that its application owns its database (`database: 'owned'`, ADR-0098). */
export function ownsDatabase(contract: AnyContract): boolean {
	return contract.vocabulary.database === 'owned'
}

/** The data layer an owned contract never reads, nor may import: `src/db/tables.ts` and the migrations (ADR-0098). */
export const isDataLayerPath = (path: string): boolean => path === TABLES_FILE || path.startsWith(MIGRATIONS_DIR)

/**
 * What the reader asks for next, and the phase of discovery it is in: 0 while the contract's ownership is not known yet,
 * 1 once it is. A caller that bounds its rounds bounds each phase on its own.
 */
export interface ContractReaderRequest {
	readonly paths: string[]
	readonly phase: 0 | 1
}

/**
 * The paths `readContractSources` reads that `files` does not hold yet, among the paths that `exists` at the commit
 * (`sourceGraphInputs`). Until the contract's source says whether it owns its database (`declaredOwnership`), only the
 * graph of `fabrika.contract.ts` is followed, never into the data layer (`isDataLayerPath`). A contract that owns it goes
 * on so; one that does not reads the graphs of `fabrika.contract.ts` and `src/db/tables.ts` together, as a release before
 * owned contracts did. A contract whose ownership its complete graph does not say reads the data layer only when it
 * imports it, as a vocabulary kept in `src/db/tables.ts` would be; a contract the reader refuses then reports its refusal.
 */
export function contractReaderRequest(files: ReadonlyMap<string, string>, exists: (path: string) => boolean): ContractReaderRequest {
	const parsed = files.has(CONTRACT_FILE) ? parseSourceGraph(files, CONTRACT_FILE) : undefined
	const ownership = parsed?.ok === true ? declaredOwnership(parsed.graph) : 'unknown'
	if (ownership === 'unowned') return { paths: sourceGraphInputs(files, exists, [CONTRACT_FILE, TABLES_FILE]), phase: 1 }
	const held = new Set<string>()
	const contract = sourceGraphInputs(files, exists, [CONTRACT_FILE], { holds: isDataLayerPath, held })
	if (ownership === 'owned') return { paths: contract, phase: 1 }
	if (contract.length > 0 || held.size === 0) return { paths: contract, phase: 0 }
	return { paths: sourceGraphInputs(files, exists, [CONTRACT_FILE, TABLES_FILE]), phase: 1 }
}

/** `contractReaderRequest`'s paths. */
export function contractReaderInputs(files: ReadonlyMap<string, string>, exists: (path: string) => boolean): string[] {
	return contractReaderRequest(files, exists).paths
}

/**
 * The table policies of `src/db/tables.ts` in their artifact form (`readTablesDefinition`); none when `files` has no
 * such file. Throws `ContractSourceError`.
 */
export function readTablesSource(files: ReadonlyMap<string, string>): TablePolicies {
	const tables = readTablesDefinition(files)
	return tables === null ? {} : tablePolicies(tables)
}

/**
 * The table policies of `src/db/tables.ts`, read from source and parsed by `@fabrika/db`'s own policy parse, as
 * `defineTables` returns them; `null` when `files` has no such file. `files` carries its imports (the generated
 * `src/db/schema.generated.ts`) and the configuration `readContract` names. Throws `ContractSourceError`.
 */
export function readTablesDefinition(files: ReadonlyMap<string, string>): Tables<unknown, unknown> | null {
	return readTablesDeclaration(files)?.tables ?? null
}

/** The policies `readTablesDefinition` reads, and where the `defineTables(…)(…)` call that declares them stands. */
export interface TablesDeclaration {
	readonly tables: Tables<unknown, unknown>
	/** The module of the call: `src/db/tables.ts`, or the module it re-exports `tables` from. */
	readonly file: string
	/** The call's offsets in that module's text, the same in its shell slice. */
	readonly call: Range
}

/** `readTablesDefinition` with the place of the call; `null` when `files` has no `src/db/tables.ts`. */
export function readTablesDeclaration(files: ReadonlyMap<string, string>): TablesDeclaration | null {
	if (!files.has(TABLES_FILE)) {
		return null
	}
	const trust = checkTrustedResolution(files)
	if (trust.length > 0) {
		throw new ContractSourceError(trust)
	}
	const parsed = parseSourceGraph(files, TABLES_FILE)
	if (!parsed.ok) {
		throw new ContractSourceError(parsed.findings)
	}
	const literal = checkLiteralGraph([TABLES_FILE], parsed.graph)
	const module = parsed.graph.module(TABLES_FILE)
	const budget = module === undefined ? [] : sourceBudget(contractModules(parsed.graph, module), TABLES_FILE)
	if (literal.length > 0 || budget.length > 0) {
		throw new ContractSourceError([...literal, ...budget])
	}
	if (module === undefined) {
		return null
	}
	const problems = new ReaderProblems()
	const tables = readTablesValue(parsed.graph, module, problems)
	if (tables === null || problems.findings.length > 0) {
		throw new ContractSourceError(problems.findings)
	}
	// readTablesValue read the policies from this binding's initializer, so it is a const with one.
	const binding = parsed.graph.exported(module, TABLES_EXPORT)
	const call = binding.kind === 'const' && binding.init !== undefined ? offsets(binding.init) : undefined
	if (binding.kind !== 'const' || call === undefined) {
		throw new Error(`${TABLES_FILE}: the policies were read, but not where their call stands`)
	}
	return { tables, file: binding.module.file, call }
}

/**
 * The contract `defineContract` returns in the evaluated module, read from source; throws `ContractSourceError`.
 * Besides the contract's modules, `files` carries every `package.json`, `tsconfig.json`, `jsconfig.json` and
 * `bunfig.toml` that applies to them (the root and each directory of a contract module): one of them can redirect the
 * packages the reader trusts by name, and the reader cannot tell a missing file from an absent one.
 */
export function readContract(files: ReadonlyMap<string, string>, exists: (path: string) => boolean = (path) => files.has(path)): AnyContract {
	const trust = checkTrustedResolution(files)
	if (trust.length > 0) {
		throw new ContractSourceError(trust)
	}
	const parsed = parseSourceGraph(files, CONTRACT_FILE)
	if (!parsed.ok) {
		throw new ContractSourceError(parsed.findings)
	}
	// Before the literal rule, which reports the data layer an owned contract imports only as a module it cannot resolve.
	const entry = parsed.graph.module(CONTRACT_FILE)
	const owned = entry !== undefined && declaredOwnership(parsed.graph) === 'owned'
	const reached = owned ? dataLayerImports(parsed.graph, entry, (path) => parsed.graph.module(path) !== undefined || exists(path)) : []
	if (reached.length > 0) {
		throw new ContractSourceError(reached)
	}
	const literal = checkLiteralGraph([CONTRACT_FILE], parsed.graph)
	if (literal.length > 0) {
		throw new ContractSourceError(literal)
	}
	const read = readContractModule(parsed.graph)
	if (!read.ok) {
		throw new ContractSourceError(read.findings)
	}
	return read.contract
}

export type ContractRead = { readonly ok: true; readonly contract: AnyContract } | { readonly ok: false; readonly findings: readonly Finding[] }

/** Reads the `contract` export of a graph whose contract modules already pass the literal rule. */
export function readContractModule(graph: ModuleGraph): ContractRead {
	const problems = new ReaderProblems()
	const module = graph.module(CONTRACT_FILE)
	if (module === undefined) {
		return { ok: false, findings: [missingFile(CONTRACT_FILE)] }
	}
	const budget = sourceBudget(contractModules(graph, module))
	if (budget.length > 0) {
		return { ok: false, findings: budget }
	}
	const value = new ValueReader(graph, problems).exported(module, CONTRACT_EXPORT, module.program)
	const contract = value === null ? null : readContractValue(value, problems)
	const owned = contract === null ? declaredOwnership(graph) === 'owned' : ownsDatabase(contract)
	const reached = owned ? dataLayerImports(graph, module, (path) => graph.module(path) !== undefined) : []
	if (reached.length > 0) return { ok: false, findings: reached }
	return contract === null || problems.findings.length > 0 ? { ok: false, findings: problems.findings } : { ok: true, contract }
}

/**
 * Whether the contract's source declares `database: 'owned'`, read from the syntax of its vocabulary alone: a property
 * of that object literal, or of an object it spreads, whatever the other properties' values. `unknown` until the
 * vocabulary's modules are read. A staged-kit contract (`app.contract(…)`) never owns its database. The reader refuses a
 * `database` of any other value, so a contract this calls owned is read as owned or refused.
 */
function declaredOwnership(graph: ModuleGraph): 'owned' | 'unowned' | 'unknown' {
	const module = graph.module(CONTRACT_FILE)
	const binding = module === undefined ? undefined : graph.exported(module, CONTRACT_EXPORT)
	if (binding?.kind !== 'const' || binding.init === undefined) return 'unknown'
	const call = graph.resolveValue({ module: binding.module, node: binding.init })
	if (call === undefined || call.node.type !== 'CallExpression') return 'unknown'
	const vocabulary = children(call.node, 'arguments')[0]
	if (vocabulary === undefined || vocabulary === null) return 'unknown'
	return objectOwnership(graph, { module: call.module, node: vocabulary }, 0)
}

function objectOwnership(graph: ModuleGraph, located: Located, depth: number): 'owned' | 'unowned' | 'unknown' {
	const object = depth > 32 ? undefined : graph.resolveValue(located)
	if (object === undefined) return 'unknown'
	if (object.node.type === 'ArrowFunctionExpression' || object.node.type === 'FunctionExpression') return 'unowned'
	if (object.node.type !== 'ObjectExpression') return 'unknown'
	let spreads: 'unowned' | 'unknown' = 'unowned'
	for (const property of children(object.node, 'properties')) {
		if (property === null) continue
		if (property.type === 'SpreadElement') {
			const argument = child(property, 'argument')
			const spread = argument === undefined ? 'unknown' : objectOwnership(graph, { module: object.module, node: argument }, depth + 1)
			if (spread === 'owned') return 'owned'
			if (spread === 'unknown') spreads = 'unknown'
			continue
		}
		if (property.type !== 'Property' || property['computed'] === true) continue
		const key = child(property, 'key')
		const name = key?.type === 'Identifier' ? key['name'] : key?.type === 'Literal' ? key['value'] : undefined
		if (name !== 'database') continue
		const value = child(property, 'value')
		const literal = value === undefined ? undefined : graph.resolveValue({ module: object.module, node: value })
		if (literal?.node.type === 'Literal' && literal.node['value'] === 'owned') return 'owned'
	}
	return spreads
}

/**
 * The imports of the contract's modules that name the data layer, which a contract that owns its database may not read,
 * resolved against the paths that `exists`: a sibling such as `src/db/tables.mts` is no data layer.
 */
function dataLayerImports(graph: ModuleGraph, entry: ParsedModule, exists: (path: string) => boolean): Finding[] {
	const problems = new ReaderProblems()
	for (const module of contractModules(graph, entry)) {
		for (const imported of graph.links(module)) {
			if (!isRelativeSpecifier(imported.specifier)) continue
			const resolution = resolveRelative(exists, module.file, imported.specifier)
			const targets = resolution.kind === 'file' ? [resolution.path] : resolution.kind === 'missing' ? [] : resolution.paths
			const named = targets.find(isDataLayerPath)
			if (named === undefined) continue
			problems.add(
				{ module, node: imported.node },
				`imports ${named}; an application that owns its database (database: 'owned') has no data layer the platform reads`,
				'the declarations the contract needs written in its own modules, outside src/db/tables.ts and db/migrations/',
			)
		}
	}
	return problems.findings
}

/** The contract module and every module its value imports and re-exports reach. */
export function contractModules(graph: ModuleGraph, entry: ParsedModule): ParsedModule[] {
	const reached = new Map<string, ParsedModule>()
	const queue = [entry]
	for (let module = queue.shift(); module !== undefined; module = queue.shift()) {
		if (reached.has(module.file)) {
			continue
		}
		reached.set(module.file, module)
		for (const imported of graph.links(module)) {
			const target = graph.resolve(module.file, imported.specifier)
			if (target !== undefined) {
				queue.push(target)
			}
		}
	}
	return [...reached.values()]
}

/** The source and syntax limits of `CONTRACT_LIMITS` over the modules of one entry (the contract or the tables). */
function sourceBudget(modules: readonly ParsedModule[], entry = CONTRACT_FILE): Finding[] {
	const findings: Finding[] = []
	const bytes = modules.reduce((total, module) => total + module.bytes, 0)
	if (bytes > CONTRACT_LIMITS.sourceBytes) {
		findings.push(overBudget(entry, `${entry} and its modules are ${bytes} bytes, over ${CONTRACT_LIMITS.sourceBytes}`))
	}
	let nodes = 0
	for (const module of modules) {
		if (module.bytes > CONTRACT_LIMITS.moduleBytes) {
			findings.push(overBudget(module.file, moduleTooLarge(module.bytes)))
		}
		if (nodeDepth(module.program) > CONTRACT_LIMITS.astDepth) {
			findings.push(overBudget(module.file, `the syntax nests deeper than ${CONTRACT_LIMITS.astDepth} levels`))
		}
		nodes += heldNodes(module)
	}
	if (nodes > CONTRACT_LIMITS.astNodes) {
		findings.push(overBudget(entry, `${entry} and its modules hold ${nodes} syntax nodes, over the budget of ${CONTRACT_LIMITS.astNodes}`))
	}
	return findings
}

const moduleTooLarge = (bytes: number): string => `the module is ${bytes} bytes, over ${CONTRACT_LIMITS.moduleBytes} for one module`

/** The syntax nodes the reader holds of a module: all but its top-level type declarations. */
const heldNodes = (module: ParsedModule): number => nodeCount(withoutTypeDeclarations(module).program)

function overBudget(file: string, message: string): Finding {
	return {
		file,
		line: 1,
		column: 1,
		severity: 'refusal',
		rule: 'contract',
		message,
		allowed: 'a contract within CONTRACT_LIMITS (packages/check/CLAUDE.md)',
	}
}

type ParsedGraph = { readonly ok: true; readonly graph: ModuleGraph } | { readonly ok: false; readonly findings: readonly Finding[] }

/**
 * Parses `entry` (`fabrika.contract.ts` or `src/db/tables.ts`) and the modules its imports reach among `files`, and
 * nothing else; each module as its shell slice, so an import only a handler uses is never followed. Every candidate of an import is parsed, so that `rules/literal.ts` sees an ambiguous or directory
 * import; the byte limits hold before a module is parsed, and the depth and node limits right after, before any
 * recursive rule walks it.
 */
function parseSourceGraph(files: ReadonlyMap<string, string>, entry: string): ParsedGraph {
	const modules = new Map<string, ParsedModule>()
	const findings: Finding[] = []
	if (!files.has(entry)) {
		return { ok: false, findings: [missingFile(entry)] }
	}
	let bytes = 0
	let nodes = 0
	const queue = [entry]
	for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
		const text = files.get(path)
		if (modules.has(path) || text === undefined || !isSourceFile(path)) {
			continue
		}
		const moduleBytes = utf8Bytes(text)
		if (moduleBytes > CONTRACT_LIMITS.moduleBytes) {
			return { ok: false, findings: [overBudget(path, moduleTooLarge(moduleBytes))] }
		}
		bytes += moduleBytes
		if (bytes > CONTRACT_LIMITS.sourceBytes) {
			return { ok: false, findings: [overBudget(path, `${entry} and its modules are over ${CONTRACT_LIMITS.sourceBytes} bytes`)] }
		}
		const { parsed, refusals } = parseShellModule(path, text)
		findings.push(...refusals)
		if (!parsed.ok) {
			findings.push({
				file: path,
				...parsed.position,
				severity: 'refusal',
				rule: 'parse-error',
				message: parsed.message,
				allowed: 'source the TypeScript parser accepts',
			})
			continue
		}
		if (nodeDepth(parsed.module.program) > CONTRACT_LIMITS.astDepth) {
			return { ok: false, findings: [overBudget(path, `the syntax nests deeper than ${CONTRACT_LIMITS.astDepth} levels`)] }
		}
		const held = withoutTypeDeclarations(parsed.module)
		nodes += nodeCount(held.program)
		if (nodes > CONTRACT_LIMITS.astNodes) {
			return { ok: false, findings: [overBudget(path, `${entry} and its modules hold over ${CONTRACT_LIMITS.astNodes} syntax nodes`)] }
		}
		modules.set(path, held)
		for (const specifier of importedSpecifiers(parsed.module)) {
			const resolution = isRelativeSpecifier(specifier) ? resolveRelative((candidate) => files.has(candidate), path, specifier) : undefined
			if (resolution?.kind === 'file') {
				queue.push(resolution.path)
			} else if (resolution?.kind === 'ambiguous' || resolution?.kind === 'directory') {
				queue.push(...resolution.paths)
			}
		}
	}
	return findings.length > 0 ? { ok: false, findings } : { ok: true, graph: new ModuleGraph(modules) }
}

/** Top-level type declarations: the module index binds no name to them, and the literal rule passes over them. */
const TYPE_DECLARATIONS = new Set(['TSTypeAliasDeclaration', 'TSInterfaceDeclaration'])

/** The module without its top-level type declarations, which the reader would otherwise hold until it is done. */
function withoutTypeDeclarations(module: ParsedModule): ParsedModule {
	const body = children(module.program, 'body').filter((statement) => {
		const declaration = statement?.type === 'ExportNamedDeclaration' ? child(statement, 'declaration') : statement
		return declaration === null || declaration === undefined || !TYPE_DECLARATIONS.has(declaration.type)
	})
	return { ...module, program: { ...module.program, body } }
}

function missingFile(file: string): Finding {
	return {
		file,
		line: 1,
		column: 1,
		severity: 'refusal',
		rule: 'contract',
		message: `the application has no ${file}`,
		allowed: `${file} with export const ${CONTRACT_EXPORT} = defineContract(…)`,
	}
}
