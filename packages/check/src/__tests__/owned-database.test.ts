// An application that owns its database (ADR-0098): the reader decides ownership from the contract before it reads
// `src/db/tables.ts`, reads neither the tables nor the migrations of such an application, and the checker holds it to
// the trust, package-replacement and contract rules only (rule 9).

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contractReaderInputs, ContractSourceError, readContractSource, readContractSources, readTablesSource, TABLES_FILE } from '../contract'
import { fetchedByControl, readTree } from './colocated-helpers'
import { check, CLEAN_APPLICATION } from './helpers'

const OWNED_ROOT = join(import.meta.dir, '..', '..', '..', 'app', 'src', '__tests__', 'fixtures', 'owned-catalog')
const OWNED_CONTRACT = readFileSync(join(OWNED_ROOT, 'fabrika.contract.ts'), 'utf8')

/** A commit whose data layer fails on access: what the reader asks for, round by round, read until nothing is missing. */
function readRefusingDataLayer(commit: ReadonlyMap<string, string>): Map<string, string> {
	const files = new Map<string, string>()
	for (;;) {
		const missing = contractReaderInputs(files, (path) => commit.has(path))
		if (missing.length === 0) return files
		for (const path of missing) {
			if (path === TABLES_FILE || path.startsWith('db/migrations/')) throw new Error(`${path} was read`)
			files.set(path, commit.get(path) ?? '')
		}
	}
}

describe('the reader of an owned contract', () => {
	test('asks for neither src/db/tables.ts nor a migration, and reads the contract without them', () => {
		const commit = readTree(OWNED_ROOT, ['.ts', '.sql'])
		expect(commit.has(TABLES_FILE)).toBe(true)
		expect(commit.has('db/migrations/0001_products.sql')).toBe(true)

		const files = readRefusingDataLayer(commit)
		const { artifact, tables } = readContractSources(files)

		expect([artifact.database, tables, artifact.tables]).toEqual(['owned', null, {}])
		// Handed the whole commit, the reader still leaves the tables unread: they would not read.
		expect(readContractSource(commit).database).toBe('owned')
	})

	test('refuses an owned contract that imports src/db/tables.ts, without reading it', () => {
		const commit = new Map(readTree(OWNED_ROOT, ['.ts', '.sql']))
		commit.set(
			'fabrika.contract.ts',
			OWNED_CONTRACT.replace("import { z } from 'zod/v4'\n", "import { z } from 'zod/v4'\nimport { tables } from './src/db/tables'\n")
				.replace('output: Product,', 'output: tables,'),
		)
		const files = readRefusingDataLayer(commit)
		expect(files.has(TABLES_FILE)).toBe(false)
		expect(() => readContractSources(files, (path) => commit.has(path))).toThrow(
			"imports src/db/tables.ts; an application that owns its database (database: 'owned') has no data layer the platform reads",
		)
	})

	test('reports a contract it refuses without reading the tables', () => {
		const unowned = new Map(Object.entries(CLEAN_APPLICATION))
		const contract = unowned.get('fabrika.contract.ts') ?? ''
		unowned.set('fabrika.contract.ts', contract.replace('defineContract(', 'defineContract(undefined, '))
		for (
			const commit of [
				unowned,
				new Map([...readTree(OWNED_ROOT, ['.ts', '.sql']), ['fabrika.contract.ts', `${OWNED_CONTRACT}\nexport const other = 1 + 1\n`]]),
			]
		) {
			expect(commit.has(TABLES_FILE)).toBe(true)
			const files = readRefusingDataLayer(commit)
			expect(() => readContractSources(files)).toThrow(ContractSourceError)
		}
	})

	test('an unowned contract still has its tables read', () => {
		expect(fetchedByControl(new Map(Object.entries(CLEAN_APPLICATION))).has(TABLES_FILE)).toBe(true)
	})

	test('refuses table policies handed to it, naming the field', () => {
		const policies = readTablesSource(new Map(Object.entries(CLEAN_APPLICATION)))
		expect(() => readContractSource(readTree(OWNED_ROOT), policies)).toThrow(
			"tables: an application that owns its database (database: 'owned') declares no table policies",
		)
	})

	test("refuses a database other than 'owned' where it is written", () => {
		const files = new Map([['fabrika.contract.ts', OWNED_CONTRACT.replace("database: 'owned'", "database: 'shared'")]])
		expect(() => readContractSource(files)).toThrow(ContractSourceError)
		expect(() => readContractSource(files)).toThrow("database is 'shared'")
	})
})

describe('the checker of an owned application', () => {
	const application = {
		'fabrika.contract.ts': OWNED_CONTRACT,
		'src/server.ts': "import pg from 'pg'\n\nexport const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }) as unknown\n",
		'src/db/tables.ts': readFileSync(join(OWNED_ROOT, 'src', 'db', 'tables.ts'), 'utf8'),
		'db/migrations/0001_products.sql': readFileSync(join(OWNED_ROOT, 'db', 'migrations', '0001_products.sql'), 'utf8'),
	}

	test("applies none of the framework's rules over its modules, tables or migrations", async () => {
		expect(await check(application)).toEqual([])
	})

	test('still refuses a package that stands in for one the platform trusts by name', async () => {
		const findings = await check({ ...application, 'package.json': '{ "name": "@fabrika/app", "type": "module" }\n' })
		expect(findings.map((finding) => finding.rule)).toEqual(['package-replacement'])
	})

	test('still refuses a module declaration that retypes a trusted package', async () => {
		// The `package-replacement` case of rules.test.ts, under an owned contract.
		const findings = await check({ ...application, 'src/types.d.ts': "declare module '@fabrika/app' {\n\texport const app: number\n}\n" })
		expect(findings.map((finding) => `${finding.rule} ${finding.file}:${finding.line}:${finding.column}`)).toEqual([
			'package-replacement src/types.d.ts:1:1',
		])
	})

	test('still refuses what its contract may not declare', async () => {
		const findings = await check({
			...application,
			'fabrika.contract.ts': OWNED_CONTRACT.replace("callers: ['human']", "callers: ['human', 'machine']"),
		})
		expect(findings.map((finding) => [finding.rule, finding.message])).toEqual([
			[
				'contract',
				"mount 'api': admits 'machine' callers; an application that owns its database (database: 'owned') admits only 'human' callers on an RPC mount",
			],
		])
	})

	test('is refused on Cloudflare beside Postgres through Hyperdrive, and passes there without it as before (ADR-0098 rule 8)', async () => {
		const config = (database: string): string =>
			`import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'catalog'${database} })\n`
		const postgres = await check({
			...application,
			'fabrika.config.ts': config(", database: { kind: 'postgres', provisioningSecret: 'CATALOG_DB' }"),
		})
		expect(postgres.map((finding) => `${finding.rule} ${finding.file}`)).toEqual(['cloudflare-database fabrika.contract.ts'])
		// The checker runs at the platform's release, so a refusal here would stop an application its upgrade never touched.
		expect(await check({ ...application, 'fabrika.config.ts': config('') })).toEqual([])
		const zerops = {
			...application,
			'fabrika.config.ts': "import { defineApp } from '@fabrika/provider-zerops'\n\nexport default defineApp({ id: 'catalog' })\n",
		}
		expect(await check(zerops)).toEqual([])
	})

	test('an unowned application with the same module is held to them', async () => {
		const unowned = { ...application, 'fabrika.contract.ts': OWNED_CONTRACT.replace("\tdatabase: 'owned',\n", '') }
		const rules = new Set((await check(unowned)).map((finding) => finding.rule))
		expect(rules.has('type-assertion')).toBe(true)
	})
})
