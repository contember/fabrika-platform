// The application architecture (docs/reference/application-architecture.md) as the checker reports it: a step out of
// the structure is a hint, which never fails the check; a break of platform integrity is a refusal.

import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { readApplicationTree } from '../check'
import { STRUCTURE_RULE_IDS } from '../rules/structure'
import { check, CLEAN_APPLICATION } from './helpers'

const FIXTURE = join(import.meta.dir, 'fixtures', 'architecture-app')
const CLI = join(import.meta.dir, '..', 'cli.ts')

/** The fixture's files by path; a `.fixture` suffix keeps a source file out of this repository's own typecheck. */
const readFixture = (root: string): Readonly<Record<string, string>> => {
	const files: Record<string, string> = {}
	for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue
		const path = join(entry.parentPath, entry.name)
		files[relative(root, path).replace(/\.fixture$/, '')] = readFileSync(path, 'utf8')
	}
	return files
}

const ARCHITECTURE_APP = readFixture(FIXTURE)

const fileOf = (path: string): string => {
	const text = ARCHITECTURE_APP[path]
	if (text === undefined) throw new Error(`the architecture fixture has no ${path}`)
	return text
}

const withImport = (path: string, line: string): string => `${line}\n${fileOf(path)}`

/** The findings of the architecture's rules, as `file:line:column severity rule`. */
const structureFindings = async (files: Readonly<Record<string, string>>): Promise<string[]> =>
	(await check(files))
		.filter((finding) => STRUCTURE_RULE_IDS.some((rule) => rule === finding.rule))
		.map((finding) => `${finding.file}:${finding.line}:${finding.column} ${finding.severity} ${finding.rule}`)

describe('the clean layout', () => {
	test('a two-slice application in the architecture reports nothing', async () => {
		expect(await structureFindings(ARCHITECTURE_APP)).toEqual([])
	})
})

describe('shared pure code', () => {
	test('a function under src/shared/ that a slice and the SPA both use reports nothing', async () => {
		const files = {
			...ARCHITECTURE_APP,
			'src/shared/stage.ts': "import { z } from 'zod/v4'\nimport { titled } from './text'\n\n"
				+ "export const Stage = z.enum(['open', 'won', 'lost'])\n"
				+ 'export const stageLabel = (stage: z.infer<typeof Stage>): string => titled(stage)\n',
			'src/shared/text.ts': 'export const titled = (word: string): string => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`\n',
			'src/deals/logic.ts': withImport('src/deals/logic.ts', "import { stageLabel } from '../shared/stage'")
				+ "export const reopenedLabel = (stage: string): string => (canReopen(stage) ? stageLabel('open') : stage)\n",
			'web/view.ts': withImport('web/view.ts', "import { stageLabel } from '../src/shared/stage'")
				+ "export const label = (): string => stageLabel('won')\n",
		}
		expect(await check(files)).toEqual([])
	})
})

describe('a step out of the structure is a hint', () => {
	test('logic that reaches data', async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'src/deals/logic.ts': "import { fromRow } from '@fabrika/db'\n"
				+ "import { lockedStage } from './queries'\n"
				+ "import { columns } from '../db/schema.generated'\n"
				+ "import type { DB } from '../db/schema.generated'\n"
				+ "import { Deal } from '../schemas'\n\n"
				+ 'export const load = async ({ ctx }) => fromRow(Deal, await ctx.db.target.get())\n'
				+ 'export const rows = async ({ ctx }) => ctx.sql(Deal)`select * from deals`\n'
				+ "export const known = (row: DB['deals']) => [lockedStage, columns, row]\n",
		})
		expect(findings).toEqual([
			'src/deals/logic.ts:1:1 hint logic-data-access',
			'src/deals/logic.ts:2:1 hint logic-data-access',
			'src/deals/logic.ts:3:1 hint logic-data-access',
			'src/deals/logic.ts:7:60 hint logic-data-access',
			'src/deals/logic.ts:8:40 hint logic-data-access',
		])
	})

	test("a slice that imports another slice's queries", async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'src/companies/endpoints.ts': withImport('src/companies/endpoints.ts', "import { lockedStage } from '../deals/queries'"),
			// A type, a slice's own queries and another slice's logic are not data access across slices.
			'src/companies/queries.ts': withImport(
				'src/companies/queries.ts',
				"import type { lockedStage } from '../deals/queries'\nimport { canReopen } from '../deals/logic'",
			),
		})
		expect(findings).toEqual(['src/companies/endpoints.ts:1:1 hint cross-slice-queries'])
	})

	describe("a function of a slice's queries.ts that one other slice alone uses", () => {
		/** `src/deals/queries.ts` with `dealCount`, which reads through the handle its caller passes in. */
		const withDealCount = (extra = ''): string =>
			`${
				fileOf('src/deals/queries.ts')
			}\nexport const dealCount = async (deals: { list: () => Promise<unknown[]> }) => (await deals.list()).length\n${extra}`
		const companiesCalling = (line: string): string => withImport('src/companies/endpoints.ts', line)

		test('one caller: the function belongs in that slice; a test of the owning slice is no caller', async () => {
			const findings = await structureFindings({
				...ARCHITECTURE_APP,
				'src/deals/queries.ts': withDealCount(),
				'src/companies/endpoints.ts': companiesCalling("import { dealCount } from '../deals/queries'"),
				'src/deals/__tests__/count.test.ts': "import { expect, test } from 'bun:test'\nimport { dealCount } from '../queries'\n\n"
					+ "test('counts', async () => expect(await dealCount({ list: async () => [1] })).toBe(1))\n",
			})
			expect(findings).toEqual([
				'src/companies/endpoints.ts:1:1 hint cross-slice-queries',
				'src/deals/queries.ts:8:14 hint single-slice-queries',
			])
		})

		test('two slices: the function stays where both reach it', async () => {
			const findings = await structureFindings({
				...ARCHITECTURE_APP,
				'src/deals/queries.ts': withDealCount(),
				'src/companies/endpoints.ts': companiesCalling("import { dealCount } from '../deals/queries'"),
				'src/reports/queries.ts': "import { dealCount } from '../deals/queries'\n\nexport const total = dealCount\n",
			})
			expect(findings).toEqual([
				'src/companies/endpoints.ts:1:1 hint cross-slice-queries',
				'src/reports/queries.ts:1:1 hint cross-slice-queries',
			])
		})

		test("the owning slice and one other: its own module's use counts, its own recursion does not", async () => {
			const helper = 'export const pages = async (read: (page: number) => Promise<unknown[]>, page = 0): Promise<number> =>\n'
				+ '\t(await read(page)).length === 0 ? page : pages(read, page + 1)\n'
			const findings = await structureFindings({
				...ARCHITECTURE_APP,
				'src/deals/queries.ts': withDealCount(
					`${helper}export const counted = async (read: (page: number) => Promise<unknown[]>) => dealCount({ list: () => read(0) })\n`,
				),
				'src/companies/endpoints.ts': companiesCalling("import { dealCount, pages } from '../deals/queries'"),
			})
			expect(findings).toEqual([
				'src/companies/endpoints.ts:1:1 hint cross-slice-queries',
				'src/deals/queries.ts:9:14 hint single-slice-queries',
			])
		})

		test('an export list, an alias, a whole-module load and a caller outside every slice', async () => {
			const queries =
				`${fileOf('src/deals/queries.ts')}\nconst countOf = async (deals: { list: () => Promise<unknown[]> }) => (await deals.list()).length\n`
				+ 'export { countOf as dealCount }\n'
			const listed = await structureFindings({
				...ARCHITECTURE_APP,
				'src/deals/queries.ts': queries,
				'src/companies/endpoints.ts': companiesCalling("import { dealCount } from '../deals/queries'"),
			})
			expect(listed).toEqual(['src/companies/endpoints.ts:1:1 hint cross-slice-queries', 'src/deals/queries.ts:9:10 hint single-slice-queries'])
			const whole = await structureFindings({
				...ARCHITECTURE_APP,
				'src/deals/queries.ts': queries,
				'src/companies/endpoints.ts': companiesCalling("import * as deals from '../deals/queries'"),
			})
			// A whole-module load from another slice names no function, so it blames that slice for none.
			expect(whole).toEqual(['src/companies/endpoints.ts:1:1 hint cross-slice-queries'])
			const aliased = await structureFindings({
				...ARCHITECTURE_APP,
				'src/deals/queries.ts': `${queries}export { countOf as countDeals }\n`,
				'src/deals/endpoints.ts': withImport('src/deals/endpoints.ts', "import { countDeals } from './queries'"),
				'src/companies/endpoints.ts': companiesCalling("import { dealCount } from '../deals/queries'"),
			})
			// One function under two names, used by two slices.
			expect(aliased).toEqual(['src/companies/endpoints.ts:1:1 hint cross-slice-queries'])
			const outside = await structureFindings({
				...ARCHITECTURE_APP,
				'src/deals/queries.ts': queries,
				'src/companies/endpoints.ts': companiesCalling("import { dealCount } from '../deals/queries'"),
				'tools/count.ts': "import { dealCount } from '../src/deals/queries'\n\nexport const count = dealCount\n",
			})
			expect(outside).toEqual(['src/companies/endpoints.ts:1:1 hint cross-slice-queries'])
		})
	})

	test("a handler outside a slice's endpoints.ts", async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'src/deals/reports.ts': "import { app } from '../app-kit'\n"
				+ "import { OrgInput, Pipeline } from '../schemas'\n\n"
				+ "export const reports = app.group({ callers: ['human'] }, (r) => ({\n"
				+ "\tpipeline: r.query({ input: OrgInput, output: Pipeline, access: { action: 'crm.read', in: 'org', from: 'orgId' } })\n"
				+ '\t\t.handle(async () => ({ rows: [] })),\n'
				+ '}))\n',
			'fabrika.contract.ts': fileOf('fabrika.contract.ts').replace(
				"health: c.health('/healthz'),",
				"health: c.health('/healthz'),\n\tjobs: { purge: c.cron('0 3 * * *', { actions: ['deals.write'] }).handle(async () => {}) },",
			),
		})
		expect(findings).toEqual([
			'fabrika.contract.ts:9:67 hint handler-location',
			'src/deals/reports.ts:6:4 hint handler-location',
		])
	})

	test('data access outside endpoints.ts and queries.ts', async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'src/deals/format.ts': 'export const titles = async ({ ctx }) => (await ctx.db.within.deals.list()).map((deal) => deal.title)\n'
				+ 'export const count = async ({ ctx }) => ctx.sql(Count)`select count(*) from deals`\n',
			// A test reaches data as it likes.
			'src/deals/format.test.ts': "import { expect, test } from 'bun:test'\n\n"
				+ "test('lists', async () => expect(await ctx.db.within.deals.list()).toEqual([]))\n",
		})
		expect(findings).toEqual([
			'src/deals/format.ts:1:49 hint data-access-location',
			'src/deals/format.ts:2:41 hint data-access-location',
		])
	})
})

describe('a break of platform integrity is a refusal', () => {
	test('the SPA imports no server module', async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'web/main.ts': withImport(
				'web/main.ts',
				"import { lockedStage } from '../src/deals/queries'\n"
					+ "import { scoped } from '@fabrika/db'\n"
					+ "import { ConflictError } from '@fabrika/app'\n"
					+ "import { serve } from 'bun'\n"
					+ "import { app } from '../src/app-kit'\n"
					+ "import type { canReopen } from '../src/deals/logic'\n"
					+ "import { z } from 'zod/v4'",
			),
			// A test of the SPA is not bundled into it.
			'web/__tests__/main.test.ts': "import { expect, test } from 'bun:test'\nimport { tables } from '../../src/db/tables'\n\n"
				+ "test('tables', () => expect(tables).toBeDefined())\n",
		})
		expect(findings).toEqual([
			'web/main.ts:1:1 refusal spa-server-import',
			'web/main.ts:2:1 refusal spa-server-import',
			'web/main.ts:3:1 refusal spa-server-import',
			'web/main.ts:4:1 refusal spa-server-import',
			'web/main.ts:5:1 refusal spa-server-import',
		])
	})

	test('a group client loads the endpoints.ts of a group the contract mounts, and no other module of a slice', async () => {
		expect(fileOf('web/group.ts')).toContain("import { deals } from '../src/deals/endpoints'")
		const handler = ".handle(async ({ ctx }) => ctx.db.target.notes.insert({ body: 'x' }))"
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'src/deals/handlers.ts': 'export const reopen = async () => ({})\n',
			'src/deals/views.ts': "export const pipelineView = 'deal_pipeline'\n",
			// In the shell graph, but not a slice's own endpoints.ts.
			'src/deals/stages/endpoints.ts': "export const stages = ['lead']\n",
			'src/deals/endpoints.ts': withImport('src/deals/endpoints.ts', "import { stages } from './stages/endpoints'"),
			// No group of the contract: a bundle would load it whole, its handlers included.
			'src/notes/endpoints.ts': "import { app } from '../app-kit'\nimport { Saved } from '../schemas'\n\n"
				+ "export const notes = app.group({ callers: ['human'] }, (r) => ({\n"
				+ `\tadd: r.mutation({ output: Saved, access: { action: 'crm.read', on: 'company', from: 'id' } })${handler},\n`
				+ '}))\n',
			'web/main.ts': withImport(
				'web/main.ts',
				"import { companies } from '../src/companies/endpoints'\n"
					+ "import { deals as alsoDeals } from '../src/deals/endpoints.ts'\n"
					+ "import { reopen } from '../src/deals/handlers'\n"
					+ "import { lockedStage } from '../src/deals/queries'\n"
					+ "import { pipelineView } from '../src/deals/views'\n"
					+ "import { canReopen } from '../src/deals/logic'\n"
					+ "import { tables } from '../src/db/tables'\n"
					+ "import { stages } from '../src/deals/stages/endpoints'\n"
					+ "import { notes } from '../src/notes/endpoints'\n"
					+ "export const loaded = () => import('../src/deals/queries')\n",
			),
		})
		expect(findings).toEqual([
			'web/main.ts:3:1 refusal spa-server-import',
			'web/main.ts:4:1 refusal spa-server-import',
			'web/main.ts:5:1 refusal spa-server-import',
			'web/main.ts:6:1 refusal spa-server-import',
			'web/main.ts:7:1 refusal spa-server-import',
			'web/main.ts:8:1 refusal spa-server-import',
			'web/main.ts:9:1 refusal spa-server-import',
			'web/main.ts:10:29 refusal spa-server-import',
		])
	})

	test('the SPA loads the paved road: the client, its React hooks, the component kit and React; nothing else of the framework', async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'web/start.tsx': "import '@fabrika/ui/styles.css'\n"
				+ "import { createClient } from '@fabrika/app/client'\n"
				+ "import { FabrikaProvider, useQuery } from '@fabrika/app/react'\n"
				+ "import { AppShell, Button } from '@fabrika/ui'\n"
				+ "import { createRoot } from 'react-dom/client'\n"
				+ "import { serve } from '@fabrika/app/implement'\n"
				+ "import { compileContract } from '@fabrika/app/contract'\n"
				+ 'export const parts = [createClient, FabrikaProvider, useQuery, AppShell, Button, createRoot, serve, compileContract]\n',
		})
		expect(findings).toEqual(['web/start.tsx:6:1 refusal spa-server-import', 'web/start.tsx:7:1 refusal spa-server-import'])
	})

	test('src/schemas.ts marks a text untrusted() and stays a module the SPA, logic and shared code may load', async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'src/schemas.ts': withImport('src/schemas.ts', "import { untrusted } from '@fabrika/app/schema'")
				+ "export const Brief = z.strictObject({ text: untrusted(z.string(), 'email') })\n",
			'src/shared/note.ts': "import { untrusted } from '@fabrika/app/schema'\nimport { z } from 'zod/v4'\n\n"
				+ "export const Note = untrusted(z.string(), 'chat')\n",
			'src/deals/logic.ts': withImport('src/deals/logic.ts', "import { Brief } from '../schemas'")
				+ 'export const briefOf = (value: unknown) => Brief.parse(value)\n',
			'web/view.ts': withImport('web/view.ts', "import { Brief } from '../src/schemas'")
				+ 'export const shown = (value: unknown) => Brief.parse(value)\n',
		})
		expect(findings).toEqual([])
	})

	test('a shared module imports nothing but zod/v4 and other shared modules', async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'src/shared/greeting.ts': "import { lockedStage } from '../deals/queries'\n"
				+ "import { scoped } from '@fabrika/db'\n"
				+ "import { canReopen } from '../deals/logic'\n"
				+ "import { readFileSync } from 'node:fs'\n"
				+ "import type { DB } from '../db/schema.generated'\n"
				+ "import { z } from 'zod/v4'\n"
				+ "import { fill } from './template'\n\n"
				+ 'export const greeting = (name: string) => fill(name)\n',
			'src/shared/template.ts': 'export const fill = (name: string) => `Hello, ${name}`\n',
			// A test of shared code imports what it likes.
			'src/shared/__tests__/greeting.test.ts': "import { expect, test } from 'bun:test'\nimport { tables } from '../../db/tables'\n\n"
				+ "test('tables', () => expect(tables).toBeDefined())\n",
		})
		expect(findings).toEqual([
			'src/shared/greeting.ts:1:1 refusal shared-import',
			'src/shared/greeting.ts:2:1 refusal shared-import',
			'src/shared/greeting.ts:3:1 refusal shared-import',
			'src/shared/greeting.ts:4:1 refusal shared-import',
		])
	})

	test('a shared module reaches no global object', async () => {
		const findings = (await check({
			...ARCHITECTURE_APP,
			'src/shared/viewport.ts': 'export const width = () => window.innerWidth\n',
		})).filter((finding) => finding.file === 'src/shared/viewport.ts').map((finding) => `${finding.line}:${finding.column} ${finding.rule}`)
		expect(findings).toEqual(['1:28 forbidden-global'])
	})

	test('logic and queries import no framework internal', async () => {
		const findings = await structureFindings({
			...ARCHITECTURE_APP,
			'src/deals/logic.ts': withImport('src/deals/logic.ts', "import { describeContract } from '@fabrika/app/contract'"),
			'src/deals/queries.ts': withImport(
				'src/deals/queries.ts',
				"import { generateSchema } from '@fabrika/db/codegen'\nimport { ConflictError } from '@fabrika/app'\nimport type { Ref } from '@fabrika/db/capability'",
			),
			// An endpoints module composes the framework; the layer rule is for logic and queries.
			'src/deals/endpoints.ts': withImport('src/deals/endpoints.ts', "import { compileContract } from '@fabrika/app/contract'"),
		})
		expect(findings).toEqual([
			'src/deals/logic.ts:1:1 refusal layer-import',
			'src/deals/queries.ts:1:1 refusal layer-import',
		])
	})
})

describe('a refusal follows the import as Bun resolves it', () => {
	/** The refusals among the findings, as `file:line:column rule`. */
	const refusals = async (files: Readonly<Record<string, string>>, rules: readonly string[]): Promise<string[]> =>
		(await check(files))
			.filter((finding) => finding.severity === 'refusal' && rules.includes(finding.rule))
			.map((finding) => `${finding.file}:${finding.line}:${finding.column} ${finding.rule}`)

	test("through the importing module's own package scope", async () => {
		expect(
			await refusals({
				...ARCHITECTURE_APP,
				'src/deals/package.json': '{ "imports": { "#kit": "@fabrika/app/testing" } }\n',
				'src/deals/queries.ts': withImport('src/deals/queries.ts', "import { testKit } from '#kit'"),
			}, ['test-only-import']),
		).toEqual([
			'src/deals/queries.ts:1:1 test-only-import',
		])
	})

	test("the screen tests' DOM kit is test-only: a test file of web/ loads it, a page does not", async () => {
		expect(
			await refusals({
				...ARCHITECTURE_APP,
				'web/__tests__/dom.ts': "import { installDom } from '@fabrika/app/react/testing'\ninstallDom()\n",
				'web/main.ts': withImport('web/main.ts', "import { type } from '@fabrika/app/react/testing'"),
			}, ['test-only-import', 'spa-server-import']),
		).toEqual(['web/main.ts:1:1 spa-server-import', 'web/main.ts:1:1 test-only-import'])
	})

	test('through the nearest tsconfig.json, its extends and targets relative to the file that declares them', async () => {
		const inherited = {
			...ARCHITECTURE_APP,
			'tsconfig.base.json': '{ "compilerOptions": { "paths": { "~server": ["./src/db/tables.ts"] } } }\n',
			'web/tsconfig.json': '{ "extends": "../tsconfig.base.json" }\n',
			'web/main.ts': withImport('web/main.ts', "import { tables } from '~server'"),
		}
		expect(await refusals(inherited, ['spa-server-import'])).toEqual(['web/main.ts:1:1 spa-server-import'])

		const nested = {
			...ARCHITECTURE_APP,
			'web/tsconfig.json': '{ "compilerOptions": { "paths": { "@db": ["../src/db/tables.ts"] } } }\n',
			'web/main.ts': withImport('web/main.ts', "import { tables } from '@db'"),
		}
		expect(await refusals(nested, ['spa-server-import'])).toEqual(['web/main.ts:1:1 spa-server-import'])

		// A nearer tsconfig.json without the mapping hides the root's: Bun no longer resolves '~server' to the file.
		const shadowed = {
			...inherited,
			'tsconfig.json': '{ "compilerOptions": { "paths": { "~server": ["./src/db/tables.ts"] } } }\n',
			'web/tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
		}
		expect(await refusals(shadowed, ['spa-server-import'])).toEqual([])
	})

	test('through the exact or most specific mapping, whatever the order', async () => {
		expect(
			await refusals({
				...ARCHITECTURE_APP,
				'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./web/*"], "@/server": ["./src/db/tables.ts"] } } }\n',
				'package.json': '{ "imports": { "#q/*": "./web/*", "#q/db/*": "./src/db/*" } }\n',
				'web/server.ts': 'export const shown = true\n',
				'web/main.ts': withImport('web/main.ts', "import { tables } from '@/server'\nimport { columns } from '#q/db/schema.generated.ts'"),
			}, ['spa-server-import']),
		).toEqual(['web/main.ts:1:1 spa-server-import', 'web/main.ts:2:1 spa-server-import'])
	})

	test('a Node builtin, with or without node:, subpaths included', async () => {
		expect(
			await refusals({
				...ARCHITECTURE_APP,
				'web/main.ts': withImport('web/main.ts', "export { readFileSync } from 'fs'\nimport { readFile } from 'fs/promises'\nimport 'node:path'"),
			}, ['spa-server-import']),
		).toEqual(['web/main.ts:1:1 spa-server-import', 'web/main.ts:2:1 spa-server-import', 'web/main.ts:3:1 spa-server-import'])
	})

	const WRITE = "import { ConflictError } from '#app'\n\nConflictError.patched = true\nReflect.set(ConflictError, 'x', 1)\n"

	test('a paths mapping whose targets are all missing falls back to imports and to the package', async () => {
		const files = {
			...ARCHITECTURE_APP,
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					paths: { '#kit': ['./missing.ts'], '#s': ['./missing.ts'], '#net': ['./missing.ts'], '#app': ['./missing.ts'] },
				},
			}),
			'package.json': JSON.stringify({
				imports: { '#kit': '@fabrika/app/testing', '#s': './src/db/tables.ts', '#net': 'node:http', '#app': '@fabrika/app' },
			}),
			'src/deals/queries.ts': withImport('src/deals/queries.ts', "import { testKit } from '#kit'\nexport const later = () => import('#kit')"),
			'web/main.ts': withImport('web/main.ts', "export { tables } from '#s'"),
			'src/deals/net.ts': "export { createServer } from '#net'\n",
			'src/deals/patch.ts': WRITE,
		}
		expect(await refusals(files, ['test-only-import', 'spa-server-import', 'forbidden-import', 'framework-write'])).toEqual([
			'src/deals/net.ts:1:1 forbidden-import',
			'src/deals/patch.ts:3:1 framework-write',
			'src/deals/patch.ts:4:1 framework-write',
			'src/deals/queries.ts:1:1 test-only-import',
			'src/deals/queries.ts:2:28 test-only-import',
			'web/main.ts:1:1 spa-server-import',
		])
	})

	test('of two package-import patterns with one prefix, the longer key wins', async () => {
		const files = {
			...ARCHITECTURE_APP,
			'package.json': JSON.stringify({
				imports: {
					'#x/*': './web/*',
					'#x/*.ts': './src/db/*.ts',
					'#n/*': './web/*',
					'#n/*.js': 'node:http',
					'#a/*': './web/*',
					'#a/*.js': '@fabrika/app',
				},
			}),
			'web/server.ts': 'export const shown = true\n',
			'web/http.js': 'export const createServer = () => undefined\n',
			'web/app.js': 'export const ConflictError = class {}\n',
			'src/db/server.ts': "export { tables } from './tables'\n",
			'web/main.ts': withImport('web/main.ts', "import { shown } from '#x/server.ts'\nexport const later = () => import('#x/server.ts')"),
			'src/deals/net.ts': "export { createServer } from '#n/http.js'\n",
			'src/deals/patch.ts': WRITE.replace("'#app'", "'#a/app.js'"),
		}
		expect(await refusals(files, ['spa-server-import', 'forbidden-import', 'framework-write'])).toEqual([
			'src/deals/net.ts:1:1 forbidden-import',
			'src/deals/patch.ts:3:1 framework-write',
			'src/deals/patch.ts:4:1 framework-write',
			'web/main.ts:1:1 spa-server-import',
			'web/main.ts:2:28 spa-server-import',
		])
	})

	test('a builtin is loaded before any mapping of its name', async () => {
		const files = {
			...ARCHITECTURE_APP,
			'tsconfig.json': JSON.stringify({
				compilerOptions: { paths: { fs: ['./web/fs.ts'], 'fs/promises': ['./web/fs.ts'], 'node:http': ['./web/fs.ts'] } },
			}),
			'web/fs.ts': "export const readFileSync = 'browser'\n",
			'web/main.ts': withImport('web/main.ts', "import { readFileSync } from 'fs'\nexport const later = () => import('fs/promises')"),
			'src/deals/net.ts': "export { createServer } from 'node:http'\n",
		}
		expect(await refusals(files, ['spa-server-import', 'forbidden-import'])).toEqual([
			'src/deals/net.ts:1:1 forbidden-import',
			'web/main.ts:1:1 spa-server-import',
			'web/main.ts:2:28 spa-server-import',
		])
	})

	test("logic and queries keep their layer's restriction through local modules", async () => {
		const support = { ...ARCHITECTURE_APP, 'src/deals/support.ts': "export { compileContract } from '@fabrika/app/contract'\n" }
		const named = { ...support, 'src/deals/queries.ts': withImport('src/deals/queries.ts', "import { compileContract } from './support'") }
		expect(await refusals(named, ['layer-import'])).toEqual(['src/deals/queries.ts:1:1 layer-import'])

		const star = {
			...ARCHITECTURE_APP,
			'src/deals/support.ts': "export * from '@fabrika/app/contract'\n",
			'src/deals/logic.ts': withImport('src/deals/logic.ts', "export * from './support'"),
		}
		expect(await refusals(star, ['layer-import'])).toEqual(['src/deals/logic.ts:1:1 layer-import'])

		const dynamic = { ...support, 'src/deals/queries.ts': withImport('src/deals/queries.ts', "export const load = () => import('./support')") }
		expect(await refusals(dynamic, ['layer-import'])).toEqual(['src/deals/queries.ts:1:27 layer-import'])

		const cycle = {
			...ARCHITECTURE_APP,
			'src/deals/support.ts': "import './queries'\nexport * from './deeper'\n",
			'src/deals/deeper.ts': "import './support'\nexport { serve } from '@fabrika/app/implement'\n",
			'src/deals/queries.ts': withImport('src/deals/queries.ts', "import './support'"),
		}
		expect(await refusals(cycle, ['layer-import'])).toEqual(['src/deals/queries.ts:1:1 layer-import'])
	})

	test("the SPA's schema modules are held to the SPA's imports", async () => {
		const files = {
			...ARCHITECTURE_APP,
			'src/schemas/server.ts': "export * from '@fabrika/app/implement'\n",
			'src/schemas/shared.ts': "export * from './server'\n",
			'web/main.ts': withImport(
				'web/main.ts',
				"import { serve } from '../src/schemas/shared'\nexport const later = () => import('../src/schemas/server')",
			),
		}
		expect(await refusals(files, ['spa-server-import'])).toEqual(['web/main.ts:1:1 spa-server-import', 'web/main.ts:2:28 spa-server-import'])
	})
})

describe('fabrika-check', () => {
	const roots: string[] = []

	afterEach(async () => {
		await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
	})

	const run = async (
		files: Readonly<Record<string, string>>,
		...args: string[]
	): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> => {
		const root = await mkdtemp(join(tmpdir(), 'fabrika-check-structure-'))
		roots.push(root)
		for (const [path, text] of Object.entries(files)) {
			await mkdir(dirname(join(root, path)), { recursive: true })
			await writeFile(join(root, path), text)
		}
		const child = Bun.spawn(['bun', CLI, ...args, root], { stdout: 'pipe', stderr: 'pipe' })
		const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
		return { code, stdout, stderr }
	}

	const HINTED = { ...CLEAN_APPLICATION, 'src/notes/format.ts': 'export const titles = async ({ ctx }) => ctx.db.within.notes.list()\n' }

	test('exits 0 with hints only, and counts them without listing them', async () => {
		const result = await run(HINTED)

		expect(result.code).toBe(0)
		expect(result.stdout).toBe('1 hint not listed (hints do not fail the check): fabrika-check --hints lists them\n')
		expect(result.stderr).toBe('fabrika-check: 0 refusals, 1 hint\n')
	})

	test('--hints lists them under their own heading', async () => {
		const result = await run(HINTED, '--hints')

		expect(result.code).toBe(0)
		expect(result.stdout).toBe(
			'Hints — the application architecture; they do not fail the check:\n'
				+ "src/notes/format.ts:1:42 data-access-location data access outside a slice's endpoints.ts and queries.ts "
				+ '(allowed form: ctx.db and ctx.sql in a handler of src/<slice>/endpoints.ts; reusable data access in src/<slice>/queries.ts, over the handle the handler passes in)\n',
		)
		expect(result.stderr).toBe('fabrika-check: 0 refusals, 1 hint\n')
	})

	test('exits 1 on each integrity break that only Bun-like resolution sees', async () => {
		const breaks: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
			['src/notes/queries.ts:1:1 test-only-import', {
				'src/notes/package.json': '{ "imports": { "#kit": "@fabrika/app/testing" } }\n',
				'src/notes/queries.ts': "import { testKit } from '#kit'\n\nexport const kit = testKit\n",
			}],
			['src/notes/queries.ts:1:1 test-only-import', {
				'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '#kit': ['./missing.ts'] } } }),
				'src/notes/package.json': JSON.stringify({ imports: { '#kit': '@fabrika/app/testing' } }),
				'src/notes/queries.ts': "import { testKit } from '#kit'\n\nexport const kit = testKit\n",
			}],
			['web/main.ts:1:1 spa-server-import', {
				'package.json': JSON.stringify({ imports: { '#x/*': './web/*', '#x/*.ts': './src/db/*.ts' } }),
				'web/server.ts': 'export const shown = true\n',
				'src/db/server.ts': "export { tables } from './tables'\n",
				'web/main.ts': "import { shown } from '#x/server.ts'\n\nexport const seen = shown\n",
			}],
			['web/main.ts:1:1 spa-server-import', {
				'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { fs: ['./web/fs.ts'] } } }),
				'web/fs.ts': "export const readFileSync = 'browser'\n",
				'web/main.ts': "import { readFileSync } from 'fs'\n\nexport const read = readFileSync\n",
			}],
			['web/main.ts:1:1 spa-server-import', {
				'tsconfig.base.json': '{ "compilerOptions": { "paths": { "~server": ["./src/db/tables.ts"] } } }\n',
				'web/tsconfig.json': '{ "extends": "../tsconfig.base.json" }\n',
				'web/main.ts': "import { tables } from '~server'\n\nexport const shown = tables\n",
			}],
		]
		for (const [expected, files] of breaks) {
			const result = await run({ ...CLEAN_APPLICATION, ...files })
			expect(result.code).toBe(1)
			expect(result.stdout.split('\n').map((line) => line.split(' ').slice(0, 2).join(' '))).toContain(expected)
		}
	})

	test('exits 1 with a refusal, and prints the refusals before the hints', async () => {
		const result = await run({ ...HINTED, 'web/main.ts': "import { tables } from '../src/db/tables'\n\nexport const shown = tables\n" }, '--hints')

		expect(result.code).toBe(1)
		expect(result.stdout.split('\n').map((line) => line.split(' ')[0])).toEqual([
			'web/main.ts:1:1',
			'Hints',
			'src/notes/format.ts:1:42',
			'',
		])
		expect(result.stderr).toBe('fabrika-check: 1 refusal, 1 hint\n')
	})
})

describe('the staged SPA files of a Cloudflare deploy', () => {
	test('fabrika/assets/ is build output the checker never reads; fabrika/ itself is', async () => {
		const root = await mkdtemp(join(tmpdir(), 'fabrika-staged-'))
		try {
			await mkdir(join(root, 'fabrika', 'assets', 'cli'), { recursive: true })
			await writeFile(join(root, 'fabrika', 'assets', 'chunk.js'), 'eval("bundled")\n')
			await writeFile(join(root, 'fabrika', 'assets', 'cli', 'manifest.json'), '{}')
			await writeFile(join(root, 'fabrika', 'entry.generated.ts'), 'export {}\n')
			const { files } = await readApplicationTree(root)
			expect([...files.keys()]).toEqual(['fabrika/entry.generated.ts'])
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
})
