import { isProvisioningSecretName } from '@fabrika/auth-core'
import { type AstNode, child, children, identifierName, type ParsedModule, parseModule, staticKey, stringField } from './ast'
import { type Located, ModuleGraph, objectEntries, unwrapValue } from './graph'
import { CONFIG_FILE } from './layout'

/** The database an application's data layer runs on: SQLite in its Durable Object on Cloudflare (ADR-0065), else Postgres. */
export type ApplicationDialect = 'postgres' | 'sqlite'

const CLOUDFLARE_PROVIDER = '@fabrika/provider-cloudflare'

/**
 * The shape of a Postgres choice the static read settles, named by every refusal that sends an author to it: the checker,
 * the CLI and Control.
 */
export const READABLE_DATABASE_SHAPE =
	"`export default defineApp({ …, database: { kind: 'postgres', provisioningSecret: '<SECRET>' } })`, its argument an object literal (directly or through a `const`) with no spread of a value the read cannot follow, and both values string literals"

/** What `fabrika.config.ts` says, read statically, about where an application runs and the database it runs on. */
export interface ApplicationTarget {
	/** The default export is a call of @fabrika/provider-cloudflare's `defineApp`. */
	readonly cloudflare: boolean
	/**
	 * `postgres` for every application that is not on Cloudflare, and for a Cloudflare one whose `defineApp` argument
	 * states `database: { kind: 'postgres', … }`; `sqlite` otherwise.
	 */
	readonly dialect: ApplicationDialect
	/**
	 * The application secret that holds the provisioning URL, as the Postgres choice names it. Present exactly when a
	 * Cloudflare config settles on Postgres.
	 */
	readonly provisioningSecret?: string
	/**
	 * A Cloudflare config that names `database` in a form the static read cannot settle (no object literal, a spread in
	 * it, a `kind` other than the literal `'postgres'`, a `provisioningSecret` that is no string literal). A refusal: the
	 * config names a database the read cannot see.
	 */
	readonly unreadable?: string
	/**
	 * A Cloudflare config whose `defineApp` argument the read cannot follow to its end (no static object literal, or a
	 * spread of a value it cannot read), so it cannot tell whether it names `database` at all. Not a refusal: it reads as
	 * SQLite, and what loads the config (the CLI, the deployer) refuses it when the loaded config names a database.
	 */
	readonly unsettled?: string
}

const NOT_CLOUDFLARE: ApplicationTarget = { cloudflare: false, dialect: 'postgres' }
const CLOUDFLARE_SQLITE: ApplicationTarget = { cloudflare: true, dialect: 'sqlite' }

/** The `database` property of an argument, followed through spreads of object literals; the last one wins. */
type DatabaseProperty =
	| { readonly kind: 'absent' }
	| { readonly kind: 'found'; readonly property: Located }
	| { readonly kind: 'unsettled'; readonly reason: string }

const MAX_SPREAD_DEPTH = 16

/**
 * Read statically from `fabrika.config.ts`. A Cloudflare application is one whose default export is a call of the
 * `defineApp` that `@fabrika/provider-cloudflare` exports (by name or through a namespace import), followed through
 * `const` bindings: the config every Cloudflare application writes. It runs on its Durable Object's SQLite (ADR-0065)
 * unless the call's argument states `database: { kind: 'postgres', provisioningSecret: '<SECRET>' }`. The argument, its
 * spreads and the `database` value are followed through `const` bindings to object literals. Any other config is
 * Postgres, including none and one whose call's origin is not static. What the read cannot follow is `unsettled`, and a
 * `database` it sees but cannot read is `unreadable`.
 */
export const applicationTarget = (files: ReadonlyMap<string, string>): ApplicationTarget => {
	const call = cloudflareDefineApp(files)
	if (call === undefined) return NOT_CLOUDFLARE
	const { graph, argument } = call
	if (argument === undefined) return CLOUDFLARE_SQLITE
	const database = databaseProperty(graph, argument, 0)
	if (database.kind === 'absent') return CLOUDFLARE_SQLITE
	if (database.kind === 'unsettled') return { ...CLOUDFLARE_SQLITE, unsettled: database.reason }
	const read = postgresChoice(graph, database.property)
	return 'secret' in read
		? { cloudflare: true, dialect: 'postgres', provisioningSecret: read.secret }
		: { ...CLOUDFLARE_SQLITE, unreadable: `\`database\` ${read.problem}; write it as ${READABLE_DATABASE_SHAPE}` }
}

/** The default export of `fabrika.config.ts` when it is a call of the Cloudflare `defineApp`, with its argument. */
const cloudflareDefineApp = (files: ReadonlyMap<string, string>): { readonly graph: ModuleGraph; readonly argument?: Located } | undefined => {
	const text = files.get(CONFIG_FILE)
	if (text === undefined) return undefined
	const parsed = parseModule(CONFIG_FILE, text)
	if (!parsed.ok) return undefined
	const graph = new ModuleGraph(new Map([[CONFIG_FILE, parsed.module]]))
	const call = defaultExport(graph, parsed.module)
	if (call === undefined || call.node.type !== 'CallExpression' || !isCloudflareDefineApp(graph, call.module, child(call.node, 'callee'))) {
		return undefined
	}
	const argument = children(call.node, 'arguments')[0]
	return argument === undefined || argument === null ? { graph } : { graph, argument: { module: call.module, node: argument } }
}

/** The account token the Cloudflare platform deploys with, which no application may declare as its own value. */
export const CLOUDFLARE_ACCOUNT_TOKEN = 'CLOUDFLARE_API_TOKEN'

/**
 * The lists of `pipeline` in a Cloudflare `fabrika.config.ts` that name `CLOUDFLARE_API_TOKEN`: `secrets`, `vars` or
 * both. Read statically, through `const` bindings, spreads of object literals and spreads of array literals; what the
 * read cannot follow names nothing here, and the deploy, which loads the config, refuses it all the same.
 */
export const declaredAccountToken = (files: ReadonlyMap<string, string>): readonly ('secrets' | 'vars')[] => {
	const call = cloudflareDefineApp(files)
	const config = call?.argument === undefined ? undefined : call.graph.resolveValue(call.argument)
	if (call === undefined || config === undefined) return []
	const pipelineValue = objectEntries(call.graph, config).get('pipeline')
	const pipeline = pipelineValue === undefined ? undefined : call.graph.resolveValue(pipelineValue)
	if (pipeline === undefined) return []
	const lists = objectEntries(call.graph, pipeline)
	return (['secrets', 'vars'] as const).filter((list) => {
		const value = lists.get(list)
		return value !== undefined && arrayStrings(call.graph, value, 0).includes(CLOUDFLARE_ACCOUNT_TOKEN)
	})
}

/** The fixed strings an array value holds, through `const` bindings and spreads of array literals. */
const arrayStrings = (graph: ModuleGraph, value: Located, depth: number): string[] => {
	const array = graph.resolveValue(value)
	if (array === undefined || array.node.type !== 'ArrayExpression' || depth > MAX_SPREAD_DEPTH) return []
	return children(array.node, 'elements').flatMap((element): string[] => {
		if (element === null) return []
		if (element.type === 'SpreadElement') {
			const spread = child(element, 'argument')
			return spread === undefined ? [] : arrayStrings(graph, { module: array.module, node: spread }, depth + 1)
		}
		const text = graph.resolveString({ module: array.module, node: element })
		return text === undefined ? [] : [text]
	})
}

/** The database an application's data layer runs on, read statically from `fabrika.config.ts` (`applicationTarget`). */
export const applicationDialect = (files: ReadonlyMap<string, string>): ApplicationDialect => applicationTarget(files).dialect

/** The expression the default export is written as, followed through `const` bindings. */
const defaultExport = (graph: ModuleGraph, module: ParsedModule): Located | undefined => {
	const exported = graph.exported(module, 'default')
	if (exported.kind === 'default') return graph.resolveValue({ module: exported.module, node: exported.expression })
	if (exported.kind === 'const' && exported.init !== undefined) return graph.resolveValue({ module: exported.module, node: exported.init })
	return undefined
}

/** `defineApp` or `<namespace>.defineApp` of @fabrika/provider-cloudflare. */
const isCloudflareDefineApp = (graph: ModuleGraph, module: ParsedModule, callee: AstNode | undefined): boolean => {
	if (callee === undefined) return false
	const node = unwrapValue(callee)
	const name = identifierName(node)
	if (name !== undefined) {
		const binding = graph.binding(module, name)
		return binding.kind === 'package' && binding.specifier === CLOUDFLARE_PROVIDER && binding.imported === 'defineApp'
	}
	if (node.type !== 'MemberExpression' || node['optional'] === true || node['computed'] === true || staticKey(node, 'property') !== 'defineApp') {
		return false
	}
	const namespace = identifierName(child(node, 'object'))
	if (namespace === undefined) return false
	const binding = graph.binding(module, namespace)
	return binding.kind === 'package' && binding.specifier === CLOUDFLARE_PROVIDER && binding.imported === '*'
}

const UNFOLLOWED_SPREAD = 'it spreads a value the read cannot follow'

/** The `database` property an object value names, through `const` bindings and spreads of object literals. */
const databaseProperty = (graph: ModuleGraph, value: Located, depth: number): DatabaseProperty => {
	const object = graph.resolveValue(value)
	if (object === undefined || object.node.type !== 'ObjectExpression') {
		return { kind: 'unsettled', reason: 'its argument is no object literal the read can follow' }
	}
	let found: DatabaseProperty = { kind: 'absent' }
	for (const property of children(object.node, 'properties')) {
		if (property === null) continue
		if (property.type === 'SpreadElement') {
			const spread = child(property, 'argument')
			const inner: DatabaseProperty = spread === undefined || depth >= MAX_SPREAD_DEPTH
				? { kind: 'unsettled', reason: UNFOLLOWED_SPREAD }
				: databaseProperty(graph, { module: object.module, node: spread }, depth + 1)
			// A spread the read cannot follow may name `database`, so what came before it no longer settles anything.
			if (inner.kind === 'unsettled') found = { kind: 'unsettled', reason: UNFOLLOWED_SPREAD }
			else if (inner.kind === 'found') found = inner
			continue
		}
		if (property.type !== 'Property') continue
		// A computed key may be `database`: the read cannot tell.
		if (property['computed'] === true) {
			found = { kind: 'unsettled', reason: 'it has a computed key the read cannot follow' }
			continue
		}
		if (staticKey(property, 'key') === 'database') found = { kind: 'found', property: { module: object.module, node: property } }
	}
	return found
}

/** The property `key` of an object literal holds: the last one of that name. */
const lastProperty = (object: AstNode, key: string): AstNode | undefined => {
	let found: AstNode | undefined
	for (const property of children(object, 'properties')) {
		if (property?.type === 'Property' && property['computed'] !== true && staticKey(property, 'key') === key) found = property
	}
	return found
}

/** The keys of a Postgres choice, as `configDatabase` in @fabrika/provider-cloudflare takes them. */
const DATABASE_KEYS: ReadonlySet<string> = new Set(['kind', 'provisioningSecret'])

/** The secret a `database` property names when it states `{ kind: 'postgres', provisioningSecret: '<SECRET>' }`, else why not. */
const postgresChoice = (graph: ModuleGraph, located: Located): { readonly secret: string } | { readonly problem: string } => {
	const property = located.node
	const value = child(property, 'value')
	if (property['method'] === true || stringField(property, 'kind') !== 'init' || value === undefined) return { problem: 'is not an object literal' }
	const database = graph.resolveValue({ module: located.module, node: value })
	if (database === undefined || database.node.type !== 'ObjectExpression') return { problem: 'is not an object literal' }
	const properties = children(database.node, 'properties')
	if (properties.some((item) => item?.type !== 'Property' || item['computed'] === true)) {
		return { problem: 'spreads another object or has a computed key' }
	}
	// The deploy's own read (`configDatabase`) takes exactly these two keys: any other would publish a storage the deploy
	// then refuses. The key is the checkout's text, which stays out of Control's run log, so the problem does not quote it.
	if (properties.some((item) => item === null || !DATABASE_KEYS.has(staticKey(item, 'key') ?? ''))) {
		return { problem: 'has a key other than `kind` and `provisioningSecret`' }
	}
	const kind = lastProperty(database.node, 'kind')
	const named = kind === undefined ? undefined : child(kind, 'value')
	if (named === undefined) return { problem: 'names no `kind`' }
	if (graph.resolveString({ module: database.module, node: named }) !== 'postgres') {
		return { problem: "states a `kind` other than the literal 'postgres'" }
	}
	const secret = lastProperty(database.node, 'provisioningSecret')
	const secretValue = secret === undefined ? undefined : child(secret, 'value')
	const name = secretValue === undefined ? undefined : graph.resolveString({ module: database.module, node: secretValue })
	if (name === undefined) return { problem: 'names no `provisioningSecret` as a string literal' }
	if (!isProvisioningSecretName(name)) {
		return { problem: 'names a `provisioningSecret` that is no application secret name (upper-case letters, digits and _, at most 128, not FABRIKA_*)' }
	}
	return { secret: name }
}
