// The generated entrypoint passes the checker that refuses `process.env` everywhere else, and lands where the checker
// expects it.

import {
	CONTRACT_FILE as BUILT_CONTRACT_FILE,
	type EntryRuntime,
	GENERATED_CONTRACT_FILE,
	GENERATED_ENTRY_FILE,
	GENERATED_MIGRATIONS_FILE,
	generatedEntry,
	writeGeneratedEntry,
} from '@fabrika/app/build'
import { compileContract, parseEncodedArtifact } from '@fabrika/app/contract'
import { isContractImplementation } from '@fabrika/app/implement'
import { canonicalArtifactDigest, contractDigest } from '@fabrika/auth-core'
import { checkApplication, CONTRACT_FILE, GENERATED_ENTRY_FILE as CHECKED_ENTRY_FILE } from '@fabrika/check'
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const fixtures = join(import.meta.dir, 'fixtures', 'implement')

/** The digests of the Bun and SQLite entrypoints as v0.9.0-dev.110 writes them: the Postgres runtime changes neither, and the hub's class only adds itself. */
const BUN_ENTRY_SHA256 = 'adb82cec884ccd53a4604364015e81cdc72bdb7503bb2ef65cb7742116100e98'
const CLOUDFLARE_ENTRY_SHA256 = '8839b409f6dcb7cc21f4e1f22115e6fe5b9c6ae5441000519193ddf58a058a60'

/** A kit application without tables, laid out as an application root, with the entrypoint for `runtime`. */
function applicationFiles(runtime: EntryRuntime): Map<string, string> {
	return new Map([
		[
			'src/vocabulary.ts',
			"import { defineVocabulary } from '@fabrika/app/contract'\n\nexport const vocabulary = defineVocabulary({ app: 'notes', dimensions: { workspace: {} }, actions: { 'notes.read': 'Read notes' }, roles: { reader: { grants: ['notes.read'] } } })\n",
		],
		[
			'src/app-kit.ts',
			"import { defineApp } from '@fabrika/app/contract'\nimport { vocabulary } from './vocabulary'\n\nexport const app = defineApp(vocabulary)\n",
		],
		[
			'src/notes/endpoints.ts',
			"import { z } from 'zod/v4'\nimport { app } from '../app-kit'\n\nexport const notes = app.group({ callers: ['human'] }, (r) => ({\n\treadable: r.query({ output: z.strictObject({ all: z.boolean() }), access: { action: 'notes.read', over: 'workspace' } })\n\t\t.handle(({ ctx }) => ({ all: ctx.within.values === 'all' })),\n}))\n",
		],
		[
			CONTRACT_FILE,
			"import { app } from './src/app-kit'\nimport { notes } from './src/notes/endpoints'\n\nexport const contract = app.contract((c) => ({ api: c.rpc('/api', { notes }), health: c.health('/healthz') }))\n",
		],
		[
			'src/app.ts',
			"import { serve } from '@fabrika/app/implement'\nimport { contract } from '../fabrika.contract'\n\nexport default serve(contract, { database: null })\n",
		],
		[GENERATED_ENTRY_FILE, generatedEntry(runtime)],
	])
}

describe('the generated entrypoint', () => {
	test('is the file the checker exempts from the environment rule', () => {
		expect(GENERATED_ENTRY_FILE).toBe(CHECKED_ENTRY_FILE)
		expect(BUILT_CONTRACT_FILE).toBe(CONTRACT_FILE)
	})

	const runtimes: readonly EntryRuntime[] = ['bun', 'cloudflare', 'cloudflare-postgres']
	for (const runtime of runtimes) {
		test(`an application with the ${runtime} entrypoint has no finding`, async () => {
			expect(await checkApplication({ root: fixtures, files: applicationFiles(runtime) })).toEqual([])
		})
	}

	test('the same process.env read anywhere else is a finding', async () => {
		const files = applicationFiles('bun')
		files.set('src/server.ts', generatedEntry('bun'))
		const findings = await checkApplication({ root: fixtures, files })
		expect(findings.map((finding) => `${finding.file} ${finding.rule}`)).toContain('src/server.ts env-read')
	})

	/** An application root under this package, so the build's compile of its contract resolves `@fabrika/app`. */
	const withRoot = async (files: ReadonlyMap<string, string>, run: (root: string) => Promise<void>): Promise<void> => {
		const root = mkdtempSync(join(import.meta.dir, '.tmp-entry-'))
		try {
			for (const [path, text] of files) {
				if (path === GENERATED_ENTRY_FILE) continue
				mkdirSync(dirname(join(root, path)), { recursive: true })
				writeFileSync(join(root, path), text)
			}
			await run(root)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	}

	test('is written under the application root, with the contract compiled to the approved digest on Cloudflare', async () => {
		await withRoot(applicationFiles('cloudflare'), async (root) => {
			const path = await writeGeneratedEntry(root, 'cloudflare')
			expect(path).toBe(join(root, 'fabrika', 'entry.generated.ts'))
			expect(readFileSync(path, 'utf8')).toBe(generatedEntry('cloudflare'))
			const generated: unknown = await import(join(root, GENERATED_CONTRACT_FILE))
			const text = typeof generated === 'object' && generated !== null ? Reflect.get(generated, 'approvedContract') : undefined
			const served: unknown = await import(join(root, 'src', 'app.ts')).then((module: unknown) =>
				typeof module === 'object' && module !== null ? Reflect.get(module, 'default') : undefined
			)
			if (typeof text !== 'string' || !isContractImplementation(served)) throw new Error('the generated modules are not what the build writes')
			expect(canonicalArtifactDigest(parseEncodedArtifact(JSON.parse(text)))).toBe(contractDigest(compileContract(served.contract, {})))
		})
	})

	test('the Postgres entrypoint writes the compiled contract and no migrations module: the deploy applies db/migrations', async () => {
		await withRoot(applicationFiles('cloudflare-postgres'), async (root) => {
			const path = await writeGeneratedEntry(root, 'cloudflare-postgres')
			expect(readFileSync(path, 'utf8')).toBe(generatedEntry('cloudflare-postgres'))
			expect(existsSync(join(root, GENERATED_CONTRACT_FILE))).toBe(true)
			expect(existsSync(join(root, GENERATED_MIGRATIONS_FILE))).toBe(false)
		})
	})

	test('both Cloudflare entrypoints export the hub of live connections, whether or not the contract has any', () => {
		for (const runtime of ['cloudflare', 'cloudflare-postgres'] as const) {
			expect(generatedEntry(runtime)).toContain(`export { FabrikaLiveObject } from '@fabrika/app/${runtime}'`)
		}
	})

	test('the Postgres entrypoint exports the job object under the class name the platform binds, and the service classes', () => {
		const entry = generatedEntry('cloudflare-postgres')
		expect(entry).toContain("export { FabrikaJobObject as FabrikaApplication } from '@fabrika/app/cloudflare-postgres'")
		expect(entry).toContain('export const { FabrikaService, FabrikaServiceEgress } = serviceClasses(approvedContract)')
		// The test kits refuse to load before the Worker is created, as in the SQLite entry.
		expect(entry.indexOf('markProductionProcess()')).toBeLessThan(entry.indexOf('export default createPostgresContractWorker('))
	})

	test('the Bun and SQLite entrypoints are byte for byte what they were before the Postgres one, but for the hub', () => {
		const withoutHub = (entry: string) => entry.split('\n').filter((line) => !/FabrikaLiveObject|ADR-0105/.test(line)).join('\n')
		const digest = (runtime: EntryRuntime) => createHash('sha256').update(withoutHub(generatedEntry(runtime))).digest('hex')
		expect({ bun: digest('bun'), cloudflare: digest('cloudflare') }).toEqual({ bun: BUN_ENTRY_SHA256, cloudflare: CLOUDFLARE_ENTRY_SHA256 })
	})

	test('a contract that does not compile fails the build', async () => {
		const files = applicationFiles('cloudflare')
		files.set('src/app.ts', 'export default {}\n')
		await withRoot(files, async (root) => {
			await expect(writeGeneratedEntry(root, 'cloudflare')).rejects.toThrow('does not default-export serve(contract, { … })')
		})
	})

	test('the Bun entrypoint keeps no compiled contract: its boot compiles again', async () => {
		await withRoot(applicationFiles('bun'), async (root) => {
			await writeGeneratedEntry(root, 'bun')
			expect(existsSync(join(root, GENERATED_CONTRACT_FILE))).toBe(false)
		})
	})

	test('a contract serve refuses fails the Bun build too, not every boot', async () => {
		const files = applicationFiles('bun')
		files.set(
			CONTRACT_FILE,
			"import { defineContract } from '@fabrika/app/contract'\n\nexport const contract = defineContract({ app: 'notes', dimensions: {}, actions: {}, roles: {} }, (c) => ({ health: c.health('/healthz') }))\n",
		)
		await withRoot(files, async (root) => {
			await expect(writeGeneratedEntry(root, 'bun')).rejects.toThrow('serve: takes the contract app.contract(…) returned, itself')
		})
	})
})

describe('a process the generated entrypoint serves from', () => {
	const root = join(import.meta.dir, 'production-load')

	for (const kit of ['@fabrika/db/testing', '@fabrika/app/testing', '@fabrika/app/testing/isolation']) {
		test(`refuses ${kit} although the framework scrubbed FABRIKA_RELEASE`, async () => {
			mkdirSync(join(root, 'fabrika'), { recursive: true })
			writeFileSync(join(root, GENERATED_ENTRY_FILE), generatedEntry('bun'))
			try {
				const child = Bun.spawn(['bun', GENERATED_ENTRY_FILE], {
					cwd: root,
					env: { PATH: process.env['PATH'] ?? '', FABRIKA_RELEASE: 'r1', PRODUCTION_LOAD_KIT: kit },
					stdout: 'pipe',
					stderr: 'pipe',
				})
				const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
				expect(code).not.toBe(0)
				expect(stderr).toContain('is a test helper; this process serves an application')
			} finally {
				rmSync(join(root, 'fabrika'), { recursive: true, force: true })
			}
		})
	}
})
