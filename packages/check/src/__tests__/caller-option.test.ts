// `caller` of `defineApp`'s options and a procedure's `caller: false` in the static reader: both are the runtime's alone
// (`ctx.caller`), so Control reads them from source without a refusal into the artifact the evaluated modules compile
// to, and that artifact is the one the same contract without them compiles to. With `realtime` alone it says whom a row
// gives access, for the triggers a deploy installs, and the digest is still the same (ADR-0106).

import { canonicalArtifactJson, contractDigest } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { readContractSource } from '../contract'
import { KIT_ROOT, readTree } from './colocated-helpers'

const appKit = (caller: string): string =>
	`import { defineApp } from '@fabrika/app/contract'
import { catalogProductsV1 } from '../fabrika/connect/catalog.products.v1'
import { tables } from './db/tables'
import { vocabulary } from './vocabulary'

export const app = defineApp(vocabulary, tables, {
	imports: { catalog: { snapshot: catalogProductsV1, procedures: ['get'], timeoutMs: 400 } },${caller}
})
`

const CALLER = `
	caller: {
		table: 'orgs',
		principal: 'created_by',
		missing: 'No organisation belongs to this account.',
		refuse: [{ column: 'name', equals: 'archived', message: 'The organisation is archived.' }],
	},`

const meSource = (optOut: string): string =>
	`import { app } from '../app-kit'
import { ById } from '../schemas'

export const me = app.group({ callers: ['human'] }, (r) => ({
	read: r.query({ input: ById, output: ById, access: { action: 'crm.read', on: 'deal', from: 'id' } })
		.handle(({ ctx }) => ({ id: ctx.target.value })),
	bind: r.mutation({ input: ById, output: ById, access: { action: 'deals.write', on: 'deal', from: 'id' }${optOut} })
		.handle(({ ctx }) => ({ id: ctx.target.value })),
}))
`

const CONTRACT = `import { app } from './src/app-kit'
import { companies } from './src/companies/endpoints'
import { deals } from './src/deals/endpoints'
import { pipeline } from './src/exports'
import { github, ledger, ledgers } from './src/hooks'
import { close } from './src/jobs'
import { me } from './src/me/endpoints'
import { shared } from './src/shared'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { deals, companies, ledgers, me }),
	shared,
	github,
	ledger,
	health: c.health('/healthz'),
	jobs: { close },
	exports: { pipeline },
}))
`

const source = (caller: string, optOut: string): Map<string, string> =>
	new Map([
		...readTree(KIT_ROOT),
		['src/app-kit.ts', appKit(caller)],
		['fabrika.contract.ts', CONTRACT],
		['src/me/endpoints.ts', meSource(optOut)],
	])

describe("defineApp's caller in the static reader", () => {
	test('is read without a refusal and adds nothing to the artifact, nor does caller: false', () => {
		const declared = readContractSource(source(CALLER, ', caller: false'))
		const plain = readContractSource(source('', ''))
		expect(canonicalArtifactJson(declared)).toBe(canonicalArtifactJson(plain))
	})

	test('says with realtime whom a row of its table gives access, outside the digest', () => {
		const live = (caller: string) => {
			const files = source(caller, '')
			const vocabulary = files.get('src/vocabulary.ts') ?? ''
			files.set('src/vocabulary.ts', vocabulary.replace(/defineVocabulary\(\{/, '$&\n\trealtime: true,'))
			const page = "web: c.spa('/', { dir: 'dist/web', access: { member: true } }),"
			return readContractSource(files.set('fabrika.contract.ts', CONTRACT.replace('=> ({', `$&\n\t${page}`)))
		}
		const [declared, plain] = [live(CALLER), live('')]
		const given = { person: 'created_by', through: null, when: null, columns: ['name'], tells: ['id', 'version'], expires: null }
		expect(declared.tables['orgs']?.live?.access).toEqual([given])
		expect(plain.tables['orgs']?.live).not.toHaveProperty('access')
		expect(contractDigest(declared)).toBe(contractDigest(plain))
	})

	test('reads `live` of a query without a refusal, and it adds nothing either', () => {
		const query = (live: string) => {
			const files = source('', '')
			const me = files.get('src/me/endpoints.ts') ?? ''
			files.set('src/me/endpoints.ts', me.replace(/(r\.query\(\{[^\n]*) \}\)/, `$1${live} })`))
			return canonicalArtifactJson(readContractSource(files))
		}
		const plain = query('')
		expect([query(', live: false'), query(", live: { reads: ['deals'] }")]).toEqual([plain, plain])
		expect(() => query(', alive: false')).toThrow(/alive/)
	})

	test('refuses a caller the kit would refuse', () => {
		expect(() => readContractSource(source("\n\tcaller: { table: 'orgs', principal: 'created_by' },", ''))).toThrow(/caller\.missing/)
	})

	test('still refuses a caller that is not a literal', () => {
		expect(() => readContractSource(source('\n\tcaller: { table: String(1), principal: "created_by", missing: "x" },', ''))).toThrow(/literal/)
	})
})
