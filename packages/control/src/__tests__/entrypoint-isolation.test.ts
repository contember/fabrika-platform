// The two entrypoints must not be able to load each other's runtime. This test proves it rather than
// trusting it.
//
// Why it needs proving: nothing in the type system stops someone adding `import { X } from
// 'cloudflare:workers'` to a file that `src/zerops/server.ts` reaches, or reaching for `node:fs` inside
// `src/app.ts`. Both compile. Both typecheck. The first one fails at Bun startup with an
// unresolvable module; the second fails on Workers — and neither failure shows up in any other test
// here, because the suite runs under Bun and never loads the Worker entrypoint at all.
//
// So this walks the import graph from each entrypoint, following FIRST-PARTY relative imports only,
// and asserts what each closure is allowed to name. External packages are judged by their specifier
// (`@fabrika/platform-node` is Bun-only by construction and is listed as such); their own internals are
// not this package's business.
//
// ONE THING THE SPECIFIER RULE CANNOT SEE, and which is therefore asserted by FILE instead:
// `platform-cf.ts` names `D1Database` / `R2Bucket` / `Queue` / `Service` / `Fetcher`, which are AMBIENT
// globals from `@cloudflare/workers-types` — no import, so no specifier to catch. It is Cloudflare-only
// all the same (its whole job is adapting those bindings), and the Bun graph must not reach it.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const SRC = resolve(import.meta.dir, '..')

/** Every module specifier that appears in `source` — static, type-only, side-effect and dynamic alike. */
function specifiersOf(source: string): string[] {
	const found: string[] = []
	// `import … from 'x'`, `export … from 'x'`, bare `import 'x'`, and `import('x')`.
	const patterns = [/\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s*['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g]
	for (const pattern of patterns) {
		for (const match of source.matchAll(pattern)) {
			const specifier = match[1]
			if (specifier !== undefined) {
				found.push(specifier)
			}
		}
	}
	return found
}

/** What loads with the module itself: neither a type-only import nor one a request asks for. */
function startupSpecifiersOf(source: string): string[] {
	return specifiersOf(source.replace(/\b(?:import|export)\s+type\b[^'"=;]*\bfrom\s*['"][^'"]+['"]/g, '').replace(/\bimport\s*\([^)]*\)/g, ''))
}

/** Resolve a relative specifier to a real file under `src/`, or null when it does not name one. */
function resolveLocal(fromFile: string, specifier: string): string | null {
	if (!specifier.startsWith('.')) {
		return null
	}
	const base = resolve(dirname(fromFile), specifier)
	for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
		try {
			readFileSync(candidate, 'utf8')
			return candidate
		} catch {
			// Not this shape; try the next.
		}
	}
	throw new Error(`unresolvable local import '${specifier}' in ${relative(SRC, fromFile)}`)
}

interface Graph {
	/** Every first-party file reachable from the entry, including the entry itself. */
	files: string[]
	/** Every EXTERNAL specifier named anywhere in that closure. */
	externals: Set<string>
}

function walk(entry: string, specifiers = specifiersOf): Graph {
	const seen = new Set<string>()
	const externals = new Set<string>()
	const queue = [resolve(SRC, entry)]
	while (queue.length > 0) {
		const file = queue.pop()
		if (file === undefined || seen.has(file)) {
			continue
		}
		seen.add(file)
		for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
			const local = resolveLocal(file, specifier)
			if (local === null) {
				externals.add(specifier)
			} else if (!seen.has(local)) {
				queue.push(local)
			}
		}
	}
	return { files: [...seen].map((f) => relative(SRC, f)).sort(), externals }
}

/** Specifiers only a Cloudflare Worker can resolve. */
const CLOUDFLARE_ONLY = (specifier: string): boolean => specifier.startsWith('cloudflare:') || specifier === '@cloudflare/containers'

/**
 * The one `node:` module both runtimes serve and the shared layer may import: a stored contract is unpacked where rows
 * are read without a promise, and `CompressionStream` has only the asynchronous form. workerd provides it under
 * `nodejs_compat`, which `fabrika.config.ts` sets; `packed-contract.test.ts` runs the module in workerd.
 */
const SHARED_NODE_MODULES = new Set(['node:zlib'])

/** Specifiers only a Bun/Node process can resolve (or that pull one in). */
const PROCESS_ONLY = (specifier: string): boolean =>
	(specifier.startsWith('node:') && !SHARED_NODE_MODULES.has(specifier)) || specifier.startsWith('bun:') || specifier === '@fabrika/platform-node'

const PROVIDERS = new Set([
	'@fabrika/provider-aws',
	'@fabrika/provider-azure',
	'@fabrika/provider-cloudflare',
	'@fabrika/provider-gcp',
	'@fabrika/provider-zerops',
])

/** The package a specifier names, so a subpath import (`@fabrika/provider-cloudflare/runner`) still counts. */
const packageOf = (specifier: string): string => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
const packagesOf = (graph: Graph): string[] => [...graph.externals].map(packageOf)

/** The layer both entrypoints sit on — every shared module either one enters through. */
const SHARED = [
	'app.ts',
	'consumer.ts',
	'cron.ts',
	'services.ts',
	'db.ts',
	'env.ts',
	'iam.ts',
	'control-rpc.ts',
	'github/triggers/webhook.ts',
	'github/triggers/poll.ts',
]

describe('entrypoint isolation', () => {
	test('the Worker entrypoint reaches no Bun/Node-only module', () => {
		const graph = walk('index.ts')
		expect([...graph.externals].filter(PROCESS_ONLY)).toEqual([])
		// Not vacuous: it really did walk the graph, and it really is the Cloudflare side.
		expect(graph.files).toContain('index.ts')
		expect(graph.files).toContain('app.ts')
		expect(graph.files).toContain('consumer.ts')
		expect(graph.files).toContain('cron.ts')
		expect(graph.files).toContain('services.ts')
		expect(graph.files).toContain('db.ts')
		expect(graph.files).toContain('platform-cf.ts')
		expect([...graph.externals]).toContain('cloudflare:workers')
		// The approval classifies a commit's migrations in the Worker, through the runtime-neutral subpath only.
		expect([...graph.externals]).toContain('@fabrika/platform-node/sql')
		expect(packagesOf(graph)).toContain('@fabrika/provider-cloudflare')
		expect(packagesOf(graph)).not.toContain('@fabrika/provider-zerops')
		expect(packagesOf(graph)).not.toContain('@fabrika/provider-aws')
		expect(packagesOf(graph)).not.toContain('@fabrika/provider-azure')
		expect(packagesOf(graph)).not.toContain('@fabrika/provider-gcp')
	})

	test('a new isolate of the Worker starts without the MCP library, which only `/mcp` needs', () => {
		const startup = walk('index.ts', startupSpecifiersOf)
		expect(packagesOf(startup).filter((name) => name.startsWith('@modelcontextprotocol/'))).toEqual([])
		expect(startup.files).not.toContain('mcp/handler.ts')
		// Not vacuous: the startup graph is walked, and the library is in the Worker.
		expect(startup.files).toContain('mcp/worker.ts')
		expect(packagesOf(walk('index.ts')).filter((name) => name.startsWith('@modelcontextprotocol/'))).not.toEqual([])
	})

	test('no module of the Worker graph reaches for the Bun global, which workerd does not define', () => {
		// The specifier rule cannot see a global. This package's files only; a `Bun.X` in backticks is a comment's reference.
		const usesBun = /(?<![`\w])Bun\.\w/
		const offenders = walk('index.ts').files.filter((file) => usesBun.test(readFileSync(join(SRC, file), 'utf8')))
		expect(offenders).toEqual([])
		// Not vacuous: the pattern sees a real use.
		expect(usesBun.test('const glob = new Bun.Glob(pattern)')).toBe(true)
	})

	test('the Bun host names no provider: the composition root passes it in', () => {
		for (const entry of ['bun/server.ts', 'bun/cron.ts', 'bun/migrate.ts']) {
			const graph = walk(entry)
			expect({ entry, zerops: graph.files.filter((file) => file.startsWith('zerops/')) }).toEqual({ entry, zerops: [] })
			expect({ entry, aws: graph.files.filter((file) => file.startsWith('aws/')) }).toEqual({ entry, aws: [] })
			expect({ entry, azure: graph.files.filter((file) => file.startsWith('azure/')) }).toEqual({ entry, azure: [] })
			expect({ entry, gcp: graph.files.filter((file) => file.startsWith('gcp/')) }).toEqual({ entry, gcp: [] })
			expect({ entry, providers: packagesOf(graph).filter((name) => name.startsWith('@fabrika/provider-') && name !== '@fabrika/provider-contract') })
				.toEqual({ entry, providers: [] })
		}
	})

	test('the Bun entrypoint reaches no Cloudflare-only module', () => {
		const graph = walk('zerops/server.ts')
		expect([...graph.externals].filter(CLOUDFLARE_ONLY)).toEqual([])
		// …and in particular it must never pull in `index.ts` (the only file importing the Worker API) or
		// `platform-cf.ts` (whose Cloudflare coupling is ambient types, invisible to the specifier rule).
		expect(graph.files).not.toContain('index.ts')
		expect(graph.files).not.toContain('platform-cf.ts')
		// Not vacuous: it walked the graph, it is the process side, and it shares the whole handler layer.
		expect(graph.files).toContain('zerops/server.ts')
		expect(graph.files).toContain('zerops/runtime.ts')
		expect(graph.files).toContain('app.ts')
		expect(graph.files).toContain('consumer.ts')
		expect(graph.files).toContain('services.ts')
		expect(graph.files).toContain('db.ts')
		expect([...graph.externals]).toContain('@fabrika/platform-node')
		expect(packagesOf(graph)).toContain('@fabrika/provider-zerops')
		expect(packagesOf(graph)).not.toContain('@fabrika/provider-cloudflare')
		expect(packagesOf(graph)).not.toContain('@fabrika/provider-aws')
		expect(packagesOf(graph)).not.toContain('@fabrika/provider-azure')
		expect(packagesOf(graph)).not.toContain('@fabrika/provider-gcp')
	})

	test('the AWS entrypoints reach neither the Worker nor another provider', () => {
		for (const entry of ['aws/server.ts', 'aws/cron.ts', 'aws/migrate.ts']) {
			const graph = walk(entry)
			expect([...graph.externals].filter(CLOUDFLARE_ONLY)).toEqual([])
			expect(graph.files).not.toContain('index.ts')
			expect(graph.files).not.toContain('platform-cf.ts')
			expect({ entry, zerops: graph.files.filter((file) => file.startsWith('zerops/')) }).toEqual({ entry, zerops: [] })
			expect({ entry, providers: packagesOf(graph).filter((name) => PROVIDERS.has(name) && name !== '@fabrika/provider-aws') })
				.toEqual({ entry, providers: [] })
		}
		// Not vacuous: the server and the maintenance pass compose the AWS provider over the shared layer.
		const server = walk('aws/server.ts')
		expect(server.files).toEqual(expect.arrayContaining(['aws/server.ts', 'aws/runtime.ts', 'aws/provider.ts', 'app.ts', 'services.ts']))
		expect(packagesOf(server)).toContain('@fabrika/provider-aws')
		expect(walk('aws/cron.ts').files).toContain('cron.ts')
	})

	test('the Azure entrypoints reach neither the Worker nor another provider', () => {
		for (const entry of ['azure/server.ts', 'azure/cron.ts', 'azure/migrate.ts']) {
			const graph = walk(entry)
			expect([...graph.externals].filter(CLOUDFLARE_ONLY)).toEqual([])
			expect(graph.files).not.toContain('index.ts')
			expect(graph.files).not.toContain('platform-cf.ts')
			expect({ entry, others: graph.files.filter((file) => file.startsWith('zerops/') || file.startsWith('aws/')) }).toEqual({ entry, others: [] })
			expect({ entry, providers: packagesOf(graph).filter((name) => PROVIDERS.has(name) && name !== '@fabrika/provider-azure') })
				.toEqual({ entry, providers: [] })
		}
		// Not vacuous: the server and the maintenance pass compose the Azure provider over the shared layer.
		const server = walk('azure/server.ts')
		expect(server.files).toEqual(expect.arrayContaining(['azure/server.ts', 'azure/runtime.ts', 'azure/provider.ts', 'app.ts', 'services.ts']))
		expect(packagesOf(server)).toContain('@fabrika/provider-azure')
		expect(walk('azure/cron.ts').files).toContain('cron.ts')
	})

	test('the Google Cloud entrypoints reach neither the Worker nor another provider', () => {
		for (const entry of ['gcp/server.ts', 'gcp/cron.ts', 'gcp/migrate.ts']) {
			const graph = walk(entry)
			expect([...graph.externals].filter(CLOUDFLARE_ONLY)).toEqual([])
			expect(graph.files).not.toContain('index.ts')
			expect(graph.files).not.toContain('platform-cf.ts')
			expect({ entry, others: graph.files.filter((file) => /^(zerops|aws|azure)\//.test(file)) }).toEqual({ entry, others: [] })
			expect({ entry, providers: packagesOf(graph).filter((name) => PROVIDERS.has(name) && name !== '@fabrika/provider-gcp') })
				.toEqual({ entry, providers: [] })
		}
		// Not vacuous: the server and the maintenance pass compose the Google Cloud provider over the shared layer.
		const server = walk('gcp/server.ts')
		expect(server.files).toEqual(expect.arrayContaining(['gcp/server.ts', 'gcp/runtime.ts', 'gcp/provider.ts', 'app.ts', 'services.ts']))
		expect(packagesOf(server)).toContain('@fabrika/provider-gcp')
		expect(walk('gcp/cron.ts').files).toContain('cron.ts')
	})

	test('the cron command and the migration runner stay on the process side too', () => {
		for (const entry of ['zerops/cron.ts', 'zerops/migrate.ts']) {
			const graph = walk(entry)
			expect([...graph.externals].filter(CLOUDFLARE_ONLY)).toEqual([])
			expect(graph.files).not.toContain('index.ts')
			expect(graph.files).not.toContain('platform-cf.ts')
		}
		// The maintenance work itself is shared — `scheduled()` on Workers calls the same function.
		expect(walk('zerops/cron.ts').files).toContain('cron.ts')
		expect(walk('index.ts').files).toContain('cron.ts')
	})

	test('the SHARED layer names neither runtime', () => {
		// If any of these ever needs a runtime-specific import, the dependency belongs behind a port in
		// `env.ts`, not inlined here.
		for (const entry of SHARED) {
			const graph = walk(entry)
			expect(`${entry}: ${[...graph.externals].filter(CLOUDFLARE_ONLY).join(',')}`).toBe(`${entry}: `)
			expect(`${entry}: ${[...graph.externals].filter(PROCESS_ONLY).join(',')}`).toBe(`${entry}: `)
		}
	})

	test('the shared layer never reaches the Cloudflare adapter either', () => {
		// `platform-cf.ts` is where the Cloudflare binding types are allowed to appear. Only `index.ts`
		// may import it; a shared module that did would compile on Bun and fail only at typecheck time on
		// a machine without workers-types.
		for (const entry of SHARED) {
			expect(`${entry} → ${walk(entry).files.filter((f) => f === 'platform-cf.ts').join('')}`).toBe(`${entry} → `)
		}
	})

	test('the shared layer reaches no concrete provider package', () => {
		for (const entry of SHARED) {
			expect(`${entry}: ${packagesOf(walk(entry)).filter((name) => PROVIDERS.has(name)).join(',')}`).toBe(`${entry}: `)
		}
	})

	test('both entrypoints mount MCP, and the workspace use cases stay provider-neutral', () => {
		// ADR-0049 rule 9: the Worker serves `/mcp` through the same handler as the process.
		const worker = walk('index.ts')
		expect([...worker.externals]).toContain('@modelcontextprotocol/server')
		expect(worker.files).toEqual(expect.arrayContaining(['mcp/handler.ts', 'mcp/route.ts', 'mcp/worker.ts']))
		// Reading the skill from the package's files and Bun's semver stay on the process side.
		expect(worker.files).not.toContain('bun/app-rules.ts')
		expect([...worker.externals]).not.toContain('@fabrika/app/agent-skill')
		expect(
			[...walk('mcp/route.ts').externals].filter((specifier) =>
				PROVIDERS.has(packageOf(specifier)) || PROCESS_ONLY(specifier) || CLOUDFLARE_ONLY(specifier)
			),
		)
			.toEqual([])
		expect([...walk('zerops/server.ts').externals]).toContain('@modelcontextprotocol/server')
		expect(walk('zerops/server.ts').files).toContain('bun/app-rules.ts')
		const workspaces = walk('api/workspaces.ts')
		expect([...workspaces.externals].filter((specifier) => PROVIDERS.has(specifier) || PROCESS_ONLY(specifier) || CLOUDFLARE_ONLY(specifier)))
			.toEqual([])
	})

	test('the Worker and the shared layer never reach the process-only source modules', () => {
		const processOnly = ['github/source/archive.ts', 'github/source/repository.ts', 'github/source/transport.ts', 'github/source/index.ts']
		for (const entry of ['index.ts', ...SHARED]) {
			expect(`${entry} → ${walk(entry).files.filter((file) => processOnly.includes(file)).join(',')}`).toBe(`${entry} → `)
		}
		// Not vacuous: the shared workflows do reach the vault-backed connection port, and the process reaches the rest.
		expect(walk('control-rpc.ts').files).toContain('github/connections/port.ts')
		expect(walk('zerops/server.ts').files).toEqual(expect.arrayContaining(processOnly))
		// The Worker resolves commits through the runtime-neutral metadata client and mints tokens from the vault.
		expect(walk('index.ts').files).toEqual(
			expect.arrayContaining(['github/source/metadata.ts', 'github/source/tree.ts', 'github/connections/credentials.ts', 'github/connections/port.ts']),
		)
	})

	test('no GitHub module names a provider package', () => {
		const sourceFiles = walk('zerops/server.ts').files.filter((file) => file.startsWith('github/'))
		expect(sourceFiles.length).toBeGreaterThan(5)
		for (const file of sourceFiles) {
			const named = specifiersOf(readFileSync(resolve(SRC, file), 'utf8')).map(packageOf).filter((name) => PROVIDERS.has(name))
			expect(`${file}: ${named.join(',')}`).toBe(`${file}: `)
		}
	})

	test('neither entrypoint graph reads GitHub App credentials from its environment', () => {
		for (const file of [...walk('zerops/server.ts').files, ...walk('index.ts').files]) {
			const source = readFileSync(resolve(SRC, file), 'utf8')
			expect(`${file}: ${/GITHUB_(APP_ID|APP_PRIVATE_KEY|WEBHOOK_SECRET)/.test(source)}`).toBe(`${file}: false`)
		}
	})
})
