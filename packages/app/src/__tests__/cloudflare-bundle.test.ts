// A Worker runs on workerd, which has no `Bun` global: the code a Cloudflare application's bundle carries names none,
// except behind a `typeof Bun` guard. Lopata runs on Bun, so the runtime witness cannot see this. Nor does it use
// `AbortSignal.timeout`, whose timer nothing can clear: on workerd it keeps the Durable Object awake until it fires.
// And it loads in workerd, which refuses a module whose top level does what only a handler may (a timer, randomness,
// an `AbortController`). Both entries are checked: the object's SQLite, and Postgres through Hyperdrive, whose bundle
// resolves postgres.js under the `workerd` condition, as wrangler does, to its build over `cloudflare:sockets`.

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** `Bun.env`, read only where `typeof Bun` says it exists (`implement/environment.ts`). */
const GUARDED = ['env']

/**
 * A `Bun.` that is no global read: kysely-postgres-js names Bun.SQL in an error message of its streaming path, which the
 * Hyperdrive engine never takes.
 */
const MENTIONED: Readonly<Record<string, readonly string[]>> = { '/kysely-postgres-js/': ['SQL'] }

/** The modules outside `@fabrika/app` whose `AbortSignal.timeout` the bundle still carries: this list only shrinks. */
const UNCLEARED = ['../email/src/http.ts']

interface Fixture {
	readonly name: string
	/** The Worker module, relative to this directory. */
	readonly worker: string
	/** The export conditions the bundler resolves packages under, beside the target's own. */
	readonly conditions: readonly string[]
}

const SQLITE: Fixture = { name: "on the object's SQLite", worker: 'cloudflare-fixture/worker.ts', conditions: [] }
const POSTGRES: Fixture = { name: 'on Postgres through Hyperdrive', worker: 'cloudflare-postgres-fixture/worker.ts', conditions: ['workerd'] }

const built = new Map<string, string>()

/** The bundle of a fixture application, as `bun build` prints it, its module headers relative to this package. */
function bundle(fixture: Fixture): string {
	const cached = built.get(fixture.worker)
	if (cached !== undefined) {
		return cached
	}
	// The CLI, not `Bun.build`: inside `bun test` the API resolves no workspace package.
	const run = Bun.spawnSync(
		[
			'bun',
			'build',
			join(import.meta.dir, fixture.worker),
			'--target',
			'browser',
			...fixture.conditions.flatMap((condition) => ['--conditions', condition]),
			'--external',
			'node:*',
			'--external',
			'cloudflare:*',
		],
		{ cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe' },
	)
	expect(run.exitCode).toBe(0)
	const text = run.stdout.toString()
	built.set(fixture.worker, text)
	return text
}

/** Each line of the bundle with the module it belongs to, by the bundle's `// <path>` headers. */
function lines(fixture: Fixture): { readonly module: string; readonly line: string }[] {
	let module = ''
	return bundle(fixture).split('\n').map((line) => {
		module = /^\/\/ (\S+)$/.exec(line)?.[1] ?? module
		return { module, line }
	})
}

/** Whether `Bun.<name>` in `module` is a known mention, not a read of the global. */
const mentioned = (module: string, name: string): boolean =>
	Object.entries(MENTIONED).some(([where, names]) => module.includes(where) && names.includes(name))

/** The Worker settings an application gets by default (`@fabrika/provider-cloudflare`'s `defineApp`). */
const WORKER_CONFIG = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [(name = "main", worker = .worker)]);
const worker :Workerd.Worker = (
	modules = [(name = "load.mjs", esModule = embed "load.mjs"), (name = "worker.mjs", esModule = embed "worker.mjs")],
	compatibilityDate = "2025-10-01",
	compatibilityFlags = ["nodejs_compat_v2"],
);
`

for (const fixture of [SQLITE, POSTGRES]) {
	describe(`the bundle of a Cloudflare application ${fixture.name}`, () => {
		test('names no Bun global but the guarded one', () => {
			const named = new Set(
				lines(fixture).flatMap(({ module, line }) =>
					[...line.matchAll(/\bBun\.([A-Za-z0-9_$]+)/g)].flatMap((match) => {
						const name = match[1] ?? ''
						return mentioned(module, name) ? [] : [name]
					})
				),
			)
			expect([...named]).toEqual(GUARDED)
		})

		test('sets no deadline it cannot clear', () => {
			const uncleared = new Set(lines(fixture).filter(({ line }) => /\bAbortSignal\.timeout\b/.test(line)).map(({ module }) => module))
			expect([...uncleared].sort()).toEqual(UNCLEARED)
		})

		test('loads in workerd', () => {
			const dir = mkdtempSync(join(tmpdir(), 'fabrika-workerd-'))
			try {
				writeFileSync(join(dir, 'worker.mjs'), bundle(fixture))
				writeFileSync(join(dir, 'load.mjs'), "import './worker.mjs'\nexport default { test() {} }\n")
				writeFileSync(join(dir, 'config.capnp'), WORKER_CONFIG)
				const run = Bun.spawnSync([join(import.meta.dir, '..', '..', 'node_modules', '.bin', 'workerd'), 'test', 'config.capnp'], {
					cwd: dir,
					stdout: 'pipe',
					stderr: 'pipe',
				})
				const output = `${run.stdout.toString()}${run.stderr.toString()}`
				expect(output).not.toContain('Uncaught')
				expect(run.exitCode).toBe(0)
			} finally {
				rmSync(dir, { recursive: true, force: true })
			}
		})
	})
}

test('the Postgres bundle carries postgres.js over cloudflare:sockets, not its Node build', () => {
	const modules = new Set(lines(POSTGRES).map(({ module }) => module))
	expect([...modules].some((module) => module.includes('/postgres/cf/src/'))).toBe(true)
	expect([...modules].some((module) => /\/postgres\/(src|cjs)\//.test(module))).toBe(false)
	expect(bundle(POSTGRES)).toContain('cloudflare:sockets')
})
