import { type AnyContract, compileContract, ContractError } from '@fabrika/app/contract'
import { type ContractArtifact, egressAdmits, type EgressEntry, parseEgressEntry, PUBLIC_EGRESS, publicEgressRefusal } from '@fabrika/auth-core'
import { accessTables, type TablePolicies, tablePolicies, type Tables } from '@fabrika/db/tables'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type AstNode, type ParsedModule, parseModule, walk } from './ast'
import { contractModules, ownsDatabase, readContractModule } from './contract'
import { applicationTarget } from './dialect'
import { compareFindings, type Finding, reporter } from './finding'
import { ModuleGraph } from './graph'
import {
	CONTRACT_FILE,
	GENERATED_ENTRY_FILE,
	isCheckedFile,
	isGeneratedModule,
	isIgnoredSegment,
	isJsonFile,
	isServerModule,
	isSourceFile,
	isTestFile,
	isToolModule,
	TABLES_FILE,
} from './layout'
import type { PackedSet } from './packed'
import { ReaderProblems } from './reader/problems'
import { readTablesValue } from './reader/tables'
import { type ModuleReference, moduleReferences } from './references'
import { type ImportMappings, readImportMappings } from './resolution'
import { checkCloudflareContract, cloudflareDatabaseRefusal, cloudflareOwnedDatabaseRefusal } from './rules/cloudflare'
import { checkContractCompiles } from './rules/compile'
import { checkContractRead } from './rules/contract'
import { checkFrameworkWrite, trustedBindings } from './rules/framework'
import { checkClientIdentity } from './rules/identity'
import { checkJsonStrings } from './rules/json'
import { checkLiteralGraph } from './rules/literal'
import { checkMigrationHistory, type MigrationBase } from './rules/migration-history'
import {
	type AccessKey,
	checkAccessViewKeys,
	checkConflictIndexes,
	checkCurrentTimestampDefaults,
	checkFileColumnMigrations,
	checkMigrationNames,
	checkSqliteFrameworkNames,
	checkSqliteViewTriggers,
	type ConflictInsert,
	type FileColumn,
} from './rules/migrations'
import { checkModuleReferences } from './rules/modules'
import { checkAmbientModule, checkPackageReplacement } from './rules/packages'
import { checkBackupPlan, checkMigrationClassification } from './rules/platform-migrations'
import { checkKeyLiteralNode, checkRuntimeNode, crossAppFetchMessage, rawSqlBindings } from './rules/runtime'
import { checkSingleSliceQueries, checkStructureNode, checkStructureReferences, checkToolPackages, structurePlace } from './rules/structure'
import { checkMockModule, checkTestNode, checkTestSuiteConfig } from './rules/tests'
import { checkCapabilityNode, checkComments, checkTypeNode } from './rules/types'
import { moduleSlice, sliceFinding } from './slice'
import { BUNFIG_FILE, checkTrustedResolution } from './trust'

/** Every table that names an access view, with its key (ADR-0076). */
const accessKeys = (policies: TablePolicies): AccessKey[] =>
	Object.entries(policies).flatMap(([table, policy]) => {
		const views = Object.values(policy.access ?? {}).map((access) => access.view)
		const scope = policy.scope
		const key = scope.mode === 'dimension' || scope.mode === 'child' || scope.mode === 'app' ? scope.key : undefined
		return views.length === 0 || key === undefined ? [] : [{ table, key, views: [...new Set(views)].sort() }]
	})

/** Every file column the table policies declare, with its kind. */
const fileColumns = (policies: TablePolicies): FileColumn[] =>
	Object.entries(policies).flatMap(([table, policy]) => Object.entries(policy.files ?? {}).map(([column, kind]) => ({ table, column, kind })))

export interface CheckInput {
	/** The application's root directory. */
	readonly root: string
	/** The application's files keyed by path relative to `root` with `/` separators; read from disk under `root` when omitted. */
	readonly files?: ReadonlyMap<string, string>
	/** A local pack whose tarballs `package-replacement` accepts (`fabrika-check --packed`); a deploy build gives none. */
	readonly packed?: PackedSet
	/** The migrations of a shared branch the tree must still hold unchanged (`fabrika-check`, from git); a deploy build gives none. */
	readonly migrationBase?: MigrationBase
}

export interface ApplicationTree {
	readonly files: ReadonlyMap<string, string>
	/** Symbolic links outside the skipped directories; the checker does not follow them. */
	readonly links: readonly string[]
}

/** Every file the checker reads, by relative path, and the symbolic links it refuses to follow. */
export const readApplicationTree = async (root: string): Promise<ApplicationTree> => {
	const files = new Map<string, string>()
	const links: string[] = []
	const visit = async (relativeDirectory: string): Promise<void> => {
		const entries = await readdir(join(root, relativeDirectory), { withFileTypes: true })
		for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
			const path = relativeDirectory === '' ? entry.name : `${relativeDirectory}/${entry.name}`
			if (isIgnoredSegment(entry.name) && !isCheckedFile(path)) continue
			if (entry.isSymbolicLink()) links.push(path)
			else if (entry.isDirectory()) await visit(path)
			else if (entry.isFile() && isCheckedFile(path)) files.set(path, await readFile(join(root, path), 'utf8'))
		}
	}
	await visit('')
	return { files, links }
}

/** The findings a module rule leaves until the contract is read: they depend on what it declares. */
interface ContractDependent {
	/** Each `fetch` of an absolute URL, with its static prefix and its labelled authority (`absoluteFetch`). */
	readonly fetches: { readonly target: string; readonly labelled: string | undefined; readonly finding: Finding }[]
	/** Each `ctx.url` with a literal endpoint id. */
	readonly urls: { readonly endpoint: string; readonly finding: Finding }[]
	/** Each insert with literal `onConflict.columns`, checked against the migrations' unique indexes. */
	readonly inserts: ConflictInsert[]
}

/**
 * Whether `type-assertion`, `any-type` and `suppression-comment` (how a module's own source is written) apply: not to
 * a generated module, nor to a test file, which never ships and which `test-only-import` keeps out of shipped code.
 */
const isHeldToWriting = (file: string, generated: boolean): boolean => !generated && !isTestFile(file)

/**
 * A module under `tools/` runs on a developer's machine, never in the application: it is held to how its source is
 * written (`type-assertion`, `any-type` and `suppression-comment` outside its tests; `capability-widening`), `key-literal`
 * and the rules of its tests. Every other module rule guards code that runs in the
 * application.
 */
const checkToolModule = (module: ParsedModule, generated: boolean, findings: Finding[]): void => {
	const report = reporter(module.file, findings)
	const isTest = isTestFile(module.file)
	const writing = isHeldToWriting(module.file, generated)
	walk(module.program, (node, ancestors) => {
		checkKeyLiteralNode(node, report)
		if (writing) checkTypeNode(node, report)
		checkCapabilityNode(node, report)
		if (isTest) checkTestNode(node, ancestors, report)
		checkMockModule(node, report)
	})
	if (writing) checkComments(module.comments, report)
}

/** A generated module (`isGeneratedModule`) is not held to `type-assertion`, `any-type`, `suppression-comment` and the hints; a test file not to the first three. */
const checkSourceModule = (
	module: ParsedModule,
	generated: boolean,
	references: readonly ModuleReference[],
	mappings: ImportMappings,
	files: ReadonlyMap<string, string>,
	findings: Finding[],
	dependent: ContractDependent,
): void => {
	const exists = (path: string): boolean => files.has(path)
	const report = reporter(module.file, findings)
	const isGeneratedEntry = module.file === GENERATED_ENTRY_FILE
	const isTest = isTestFile(module.file)
	const writing = isHeldToWriting(module.file, generated)
	const deferred = (at: AstNode, rule: 'cross-app-fetch' | 'url-endpoint' | 'on-conflict-index', message: string, allowed: string): Finding[] => {
		const found: Finding[] = []
		reporter(module.file, found)(at, rule, message, allowed)
		return found
	}
	const context = {
		report,
		isGeneratedEntry,
		rawSql: rawSqlBindings(module.program),
		isServerModule: isServerModule(module.file),
		absoluteFetch: (node: AstNode, target: string, labelled: string | undefined) => {
			const { message, allowed } = crossAppFetchMessage(target)
			for (const finding of deferred(node, 'cross-app-fetch', message, allowed)) dependent.fetches.push({ target, labelled, finding })
		},
		appUrl: (node: AstNode, endpoint: string) => {
			const message = `ctx.url names '${endpoint}', which is no procedure of the contract`
			for (const finding of deferred(node, 'url-endpoint', message, URL_ENDPOINT_ALLOWED)) dependent.urls.push({ endpoint, finding })
		},
		conflictInsert: (node: AstNode, table: string, columns: readonly string[]) => {
			const message = `${table}.insert names onConflict columns (${columns.join(', ')}) that no unique index of a migration covers`
			const allowed = `a migration with create unique index ${table}_${columns.join('_')} on ${table} (${columns.join(', ')}), or the columns of one`
			for (const finding of deferred(node, 'on-conflict-index', message, allowed)) dependent.inserts.push({ table, columns, finding })
		},
	}
	const trusted = trustedBindings(module.file, module.program, mappings)
	const place = structurePlace(module.file, isGeneratedEntry, generated)
	walk(module.program, (node, ancestors) => {
		checkRuntimeNode(node, ancestors, context)
		checkFrameworkWrite(node, ancestors, trusted, report)
		if (writing) checkTypeNode(node, report)
		checkCapabilityNode(node, report)
		if (isTest) checkTestNode(node, ancestors, report)
		checkMockModule(node, report)
		checkStructureNode(place, node, report)
	})
	if (writing) checkComments(module.comments, report)
	checkModuleReferences(module.file, references, mappings, exists, report, isGeneratedEntry, isTest)
}

/** `module` as its shell slice (itself when it holds no colocated handler), and the `.handle(…)` forms it refused. */
const shellModule = (module: ParsedModule, text: string): { readonly module: ParsedModule; readonly refusals: readonly Finding[] } => {
	const slice = moduleSlice(module, text)
	const refusals = slice.refusals.map((refusal) => sliceFinding(module, refusal))
	const parsed = slice.text === text ? undefined : parseModule(module.file, slice.text)
	return { module: parsed?.ok === true ? parsed.module : module, refusals }
}

const URL_ENDPOINT_ALLOWED = "the id of a procedure of the contract: ctx.url('<mount>.<group>.<procedure>', { input?, query? })"

/** What the module rules that wait for the contract compare against: its procedure ids and every declared origin. */
interface CompiledReach {
	readonly procedures: ReadonlySet<string>
	readonly egress: readonly EgressEntry[]
	/** Some cron job declares `egress: 'public'`. */
	readonly publicEgress: boolean
}

/** The contract's artifact, or `null` when it does not compile, which its own rule reports. */
const compiledArtifact = (contract: AnyContract, tables: Tables<unknown, unknown> | null): ContractArtifact | null => {
	try {
		return compileContract(contract, tables ?? {})
	} catch (error) {
		if (error instanceof ContractError) return null
		throw error
	}
}

/** The contract's procedures and origins. */
const compiledReach = (artifact: ContractArtifact): CompiledReach => {
	const procedures = artifact.endpoints.filter((row) =>
		(row.kind === 'query' || row.kind === 'mutation' || row.kind === 'public') && row.source.kind === 'mount'
	)
	return {
		procedures: new Set(procedures.map((row) => row.id)),
		egress: Object.values(artifact.declared ?? {}).flatMap((reach) =>
			(reach.egress === undefined || reach.egress === PUBLIC_EGRESS ? [] : reach.egress).flatMap((value) => {
				const parsed = parseEgressEntry(value)
				return parsed.ok ? [parsed.entry] : []
			})
		),
		publicEgress: Object.values(artifact.declared ?? {}).some((reach) => reach.egress === PUBLIC_EGRESS),
	}
}

/**
 * A `fetch` of an absolute URL stands when no site declares its origin (a static prefix that ends inside the host is
 * not accepted, nor an interpolated label a pattern does not cover) and, where a cron job declares `egress: 'public'`,
 * when public egress would refuse it: another scheme, or a host its URL alone refuses (an IP address, a local or
 * internal name, a port). A prefix that ends inside the host is then the runtime's to judge. Every one stands when the
 * contract does not compile even without its tables. A `ctx.url` stands when it compiles and names no such procedure. The runtime
 * guard on `fetch` still checks the site that runs.
 */
const contractDependentFindings = (dependent: ContractDependent, reach: CompiledReach | null): Finding[] => [
	...dependent.fetches.filter((fetch) =>
		reach === null || (!isDeclaredFetch(fetch, reach.egress) && !(reach.publicEgress && isPublicTarget(fetch.target)))
	).map(({ finding }) => finding),
	...(reach === null ? [] : dependent.urls.filter(({ endpoint }) => !reach.procedures.has(endpoint)).map(({ finding }) => finding)),
]

/** The static prefix names its whole authority, which an entry admits, or the labelled authority is a pattern's own. */
const isDeclaredFetch = (fetch: { readonly target: string; readonly labelled: string | undefined }, egress: readonly EgressEntry[]): boolean => {
	const authority = /^https:\/\/[^/?#]+[/?#]/.exec(fetch.target)?.[0]
	const url = authority === undefined ? null : urlOf(authority)
	if (url !== null && egressAdmits(egress, url)) return true
	// The interpolated label as a placeholder one, so the authority normalizes as the runtime's URL will; exact
	// origins stay out, as no literal label is known.
	const labelled = fetch.labelled === undefined ? null : urlOf(`https://${fetch.labelled.replace('*', 'label')}/`)
	return labelled !== null && egressAdmits(egress.filter((entry) => entry.kind === 'pattern'), labelled)
}

const urlOf = (value: string): URL | null => {
	try {
		return new URL(value)
	} catch {
		return null
	}
}

/** A static prefix public egress may reach: http(s), and a host that is not yet complete or that its URL admits. */
const isPublicTarget = (target: string): boolean => {
	const scheme = /^(https?):\/\//i.exec(target)
	if (scheme === null) return false
	const rest = target.slice(scheme[0].length)
	if (!/[/?#]/.test(rest)) return true
	try {
		return publicEgressRefusal(new URL(target)) === null
	} catch {
		return false
	}
}

/**
 * Runs every rule over one application and returns the findings in file, line and column order. An application that owns
 * its database (ADR-0098 rule 9) runs on another runtime framework: the framework's rules over its modules, its tables
 * and its migrations do not apply to it, and only the trust, package-replacement and contract rules run.
 */
export const checkApplication = async (input: CheckInput): Promise<Finding[]> => {
	const tree: ApplicationTree = input.files === undefined ? await readApplicationTree(input.root) : { files: input.files, links: [] }
	const findings: Finding[] = []
	/** The findings of the framework's rules over the application's own modules, which an owned application is not held to. */
	const application: Finding[] = []
	const modules = new Map<string, ParsedModule>()
	const references = new Map<string, readonly ModuleReference[]>()
	const generated = new Set<string>()
	const dependent: ContractDependent = { fetches: [], urls: [], inserts: [] }
	const checkedPaths = [...tree.files.keys()].filter(isCheckedFile).sort()
	const mappings = readImportMappings(tree.files)
	const trust = checkTrustedResolution(tree.files)
	findings.push(...trust)
	findings.push(...checkPackageReplacement(tree.files, input.packed))

	for (const link of tree.links) {
		findings.push({
			file: link,
			line: 1,
			column: 1,
			severity: 'refusal',
			rule: 'unchecked-import',
			message: 'a symbolic link, which the checker does not follow',
			allowed: 'a regular file or directory inside the application',
		})
	}
	for (const path of checkedPaths) {
		const text = tree.files.get(path) ?? ''
		if (isJsonFile(path)) checkJsonStrings(text, reporter(path, application))
		if (!isSourceFile(path)) continue
		const parsed = parseModule(path, text)
		if (!parsed.ok) {
			reporter(path, application)(parsed.position, 'parse-error', parsed.message, 'source the TypeScript parser accepts')
			continue
		}
		modules.set(path, parsed.module)
		references.set(path, moduleReferences(parsed.module.program))
		if (isGeneratedModule(path, parsed.module)) generated.add(path)
	}
	// `package-replacement` (a `declare module` of a trusted package) holds every application, an owned one too (ADR-0098 rule 9).
	for (const module of modules.values()) {
		const report = reporter(module.file, findings)
		walk(module.program, (node) => checkAmbientModule(node, report))
	}
	// The contract rules read each module's shell slice: a colocated handler, and what only it uses, is application
	// code, which the other rules check in full.
	const shell = new Map([...modules].map(([path, module]) => [path, shellModule(module, tree.files.get(path) ?? '')]))
	const graph = new ModuleGraph(new Map([...shell].map(([path, slice]) => [path, slice.module])))
	const contract = graph.module(CONTRACT_FILE)
	const owned = contract !== undefined && contractOwnsDatabase(graph)
	const tables = owned ? undefined : graph.module(TABLES_FILE)
	const shellGraph = new Set(
		[contract, tables].flatMap((entry) => (entry === undefined ? [] : contractModules(graph, entry))).map((module) => module.file),
	)

	if (!owned) {
		for (const [path, module] of modules) {
			const isGenerated = generated.has(path)
			if (isToolModule(path)) checkToolModule(module, isGenerated, application)
			else checkSourceModule(module, isGenerated, references.get(path) ?? [], mappings, tree.files, application, dependent)
		}
		const structure = { files: tree.files, mappings, referencesOf: (path: string) => references.get(path) ?? [], shellModules: shellGraph }
		for (const path of modules.keys()) {
			checkStructureReferences(structure, structurePlace(path, path === GENERATED_ENTRY_FILE, generated.has(path)), reporter(path, application))
		}
		application.push(...checkSingleSliceQueries(structure, new Map([...modules].map(([path, module]) => [path, module.program]))))
		findings.push(...application)
	}

	const literal = [
		...[...shellGraph].flatMap((path) => shell.get(path)?.refusals ?? []),
		...checkLiteralGraph(owned ? [CONTRACT_FILE] : [CONTRACT_FILE, TABLES_FILE], graph),
	]
	findings.push(...literal)
	const contractRead = contract !== undefined && literal.length === 0 ? checkContractRead(graph) : []
	findings.push(...contractRead)
	for (const module of contract === undefined ? [] : contractModules(graph, contract)) findings.push(...checkClientIdentity(module, graph))
	findings.push(...checkContractCompiles(tree.files, literal.length === 0 && trust.length === 0 && contractRead.length === 0))
	// Where the application runs and on which database, as Control reads it from the same file to approve and deploy it.
	const target = applicationTarget(tree.files)
	if (target.unreadable !== undefined) findings.push(cloudflareDatabaseRefusal(target.unreadable))
	if (owned && target.cloudflare && target.dialect === 'postgres') findings.push(cloudflareOwnedDatabaseRefusal())
	if (owned) return findings.sort(compareFindings)

	findings.push(...checkMigrationNames(checkedPaths))
	if (input.migrationBase !== undefined) findings.push(...checkMigrationHistory(tree.files, input.migrationBase))
	findings.push(...checkToolPackages(checkedPaths))
	const read = contract !== undefined && literal.length === 0 && contractRead.length === 0 ? readContractModule(graph) : undefined
	const declaredTables = tables !== undefined && literal.length === 0 ? readTablesValue(graph, tables, new ReaderProblems()) : null
	const artifact = read?.ok === true ? compiledArtifact(read.contract, declaredTables) : null
	// Procedures and origins are the contract's own: one refused only against its tables still declares them.
	const reached = artifact ?? (read?.ok === true && declaredTables !== null ? compiledArtifact(read.contract, null) : null)
	findings.push(...contractDependentFindings(dependent, reached === null ? null : compiledReach(reached)))
	const dialect = target.dialect
	if (artifact !== null) {
		findings.push(...checkMigrationClassification(tree.files, artifact.app, declaredTables === null ? [] : accessTables(declaredTables), dialect))
	}
	if (target.cloudflare && artifact !== null) findings.push(...checkCloudflareContract(artifact, dialect))
	// The Durable Object's SQLite only: Postgres through Hyperdrive takes the Postgres rules, and its backups are the cluster operator's.
	if (target.cloudflare && dialect === 'sqlite') {
		findings.push(...checkCurrentTimestampDefaults(tree.files))
		findings.push(...checkSqliteFrameworkNames(tree.files))
		findings.push(...checkSqliteViewTriggers(tree.files))
		findings.push(...(await checkBackupPlan(tree.files)))
	}
	if (declaredTables !== null) {
		const policies = tablePolicies(declaredTables)
		findings.push(...checkFileColumnMigrations(tree.files, fileColumns(policies)))
		findings.push(...checkConflictIndexes(tree.files, new Set(Object.keys(policies)), dependent.inserts))
		findings.push(...checkAccessViewKeys(tree.files, accessKeys(policies)))
	}
	const bunfig = tree.files.get(BUNFIG_FILE)
	if (bunfig !== undefined) findings.push(...checkTestSuiteConfig(bunfig))
	return findings.sort(compareFindings)
}

/**
 * Whether the contract, read before any rule that depends on its form, owns its database. A contract the literal or the
 * contract rule refuses does not: every rule then runs, and those rules report it.
 */
const contractOwnsDatabase = (graph: ModuleGraph): boolean => {
	if (checkLiteralGraph([CONTRACT_FILE], graph).length > 0) return false
	const read = readContractModule(graph)
	return read.ok && ownsDatabase(read.contract)
}
