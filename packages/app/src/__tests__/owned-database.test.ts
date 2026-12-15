// An application on another runtime framework that owns its database (ADR-0098): its contract carries
// `database: 'owned'` and no data layer, its RPC mounts admit people only, and every other contract's artifact and
// digest stay what they were.

import { canonicalArtifactJson, canonicalJson, contractDigest } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { type AnyContract, buildArtifact, compileContract, ContractError, defineContract, describeContract } from '../contract'
import { contract as unownedCatalog } from './fixtures/connect-catalog/fabrika.contract'
import { contract as shop } from './fixtures/connect-shop/fabrika.contract'
import { contract as ownedCatalog } from './fixtures/owned-catalog/fabrika.contract'
import { contract as kit } from './kit-fixture/fabrika.contract'
import { tables as kitTables } from './kit-fixture/src/db/tables'

function problemsOf(compile: () => unknown): readonly string[] {
	try {
		compile()
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	throw new Error('the contract compiled')
}

const owned = <C extends AnyContract>(contract: C): AnyContract => ({ ...contract, vocabulary: { ...contract.vocabulary, database: 'owned' } })

const Ok = z.strictObject({ ok: z.boolean() })
const vocabulary = {
	app: 'catalog',
	database: 'owned',
	dimensions: { catalog: {}, product: {} },
	actions: { 'catalog.read': 'Read', 'catalog.write': 'Write', 'catalog.share': 'Share' },
	roles: { editor: { grants: ['catalog.read', 'catalog.write', 'catalog.share'] } },
} as const

describe("an owned contract's artifact", () => {
	test("carries database: 'owned', its RPC rows for people, its health row and its export rows for the consumer", () => {
		const artifact = compileContract(ownedCatalog, {})
		expect(artifact.database).toBe('owned')
		expect(artifact.tables).toEqual({})
		expect(artifact.endpoints.map((row) => [row.id, row.kind, row.callers])).toEqual([
			['api.products.get', 'query', ['human']],
			['api.products.rename', 'mutation', ['human']],
			['health', 'health', []],
			['products.v1', 'query', ['app:shop']],
			['products.v1.get', 'query', ['app:shop']],
		])
	})

	test('an unowned contract keeps its serialized artifact and its digest (ADR-0062)', () => {
		const artifact = compileContract(unownedCatalog, {})
		// Pinned from the release before `database` existed.
		const pinned: unknown = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'connect-catalog', 'artifact.pinned.json'), 'utf8'))
		expect('database' in artifact).toBe(false)
		expect(canonicalArtifactJson(artifact)).toBe(canonicalJson(pinned))
		expect(contractDigest(artifact)).toBe('sha256:a841148dd83fa0b614f874148b52a85c2adf5116d81f94dbc1b95d399c04e69e')
	})
})

describe('an owned contract declares no data layer, each refusal naming its field', () => {
	test('file kinds, jobs and private services', () => {
		const contract = defineContract(vocabulary, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, { ping: c.query({ output: Ok, access: { action: 'catalog.read', app: true } }) }),
			files: { documents: c.files({ types: ['application/pdf'], maxBytes: 1048576 }) },
			jobs: { nightly: c.cron('0 3 * * *', { actions: ['catalog.write'] }) },
		}))
		const problems = problemsOf(() => compileContract(contract, {}))
		expect(problems).toContain(
			"files: an application that owns its database (database: 'owned') declares no file kinds, whose files the framework keeps in its own tables",
		)
		expect(problems).toContain(
			"jobs: an application that owns its database (database: 'owned') declares no jobs, which the framework schedules in its own tables",
		)
		const declaration = {
			...describeContract(contract),
			files: {},
			jobs: {},
			services: { solver: { image: 'docker.io/a/b@sha256:' + '0'.repeat(64), port: 8080, maxInstances: 1 } },
		}
		expect(problemsOf(() => buildArtifact(declaration, {}))).toContain(
			"services: an application that owns its database (database: 'owned') declares no private services",
		)
	})

	test('table policies handed to it, and imports', () => {
		expect(problemsOf(() => compileContract(owned(kit), kitTables))).toContain(
			"tables: an application that owns its database (database: 'owned') declares no table policies (src/db/tables.ts is not read)",
		)
		expect(problemsOf(() => compileContract(owned(shop), {}))).toContain(
			"imports: an application that owns its database (database: 'owned') declares no imports",
		)
	})

	test('the staged kit and the framework procedures', () => {
		expect(problemsOf(() => compileContract(owned(kit), kitTables))).toContain(
			"declared: an application that owns its database (database: 'owned') declares no sites of the staged kit: it declares its contract with defineContract",
		)
		const notifying = defineContract({ ...vocabulary, notifications: true }, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, { ping: c.query({ output: Ok, access: { action: 'catalog.read', app: true } }) }),
		}))
		expect(problemsOf(() => compileContract(notifying, {}))).toContain(
			"procedures: an application that owns its database (database: 'owned') declares no procedure rules: public procedures, push notifications and rate buckets run on the framework",
		)
	})

	test('machine and agent callers, and a link mount', () => {
		const contract = defineContract(vocabulary, (c) => ({
			api: c.rpc('/api', { callers: ['human', 'machine', 'agent'] }, { ping: c.query({ output: Ok, access: { action: 'catalog.read', app: true } }) }),
			shared: c.link('/s', {
				spa: 'dist/share',
				dimension: 'product',
				grants: ['catalog.read'],
				issuedBy: 'catalog.share',
				maxDays: 7,
				procedures: (l) => ({ product: l.query({ output: Ok, access: { action: 'catalog.read' } }) }),
			}),
		}))
		const problems = problemsOf(() => compileContract(contract, {}))
		expect(problems).toContain(
			"mount 'api': admits 'machine' callers; an application that owns its database (database: 'owned') admits only 'human' callers on an RPC mount",
		)
		expect(problems).toContain(
			"mount 'api': admits 'agent' callers; an application that owns its database (database: 'owned') admits only 'human' callers on an RPC mount",
		)
		expect(problems).toContain("mount 'shared': is a link mount; an application that owns its database (database: 'owned') admits no link callers")
	})

	test("a database other than 'owned'", () => {
		const declaration = { ...describeContract(ownedCatalog), database: 'shared' }
		expect(problemsOf(() => buildArtifact(declaration, {}))).toContain(
			`database: "shared" is not 'owned' (allowed: database: 'owned', or no database field)`,
		)
	})
})
