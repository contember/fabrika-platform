// The module rules that wait for the contract: `cross-app-fetch` accepts an absolute URL whose origin a site declares in
// `egress`, exactly or by a one-label pattern, and `url-endpoint` refuses a literal `ctx.url` id that names no procedure.
// Over the signed-token fixture, a kit whose job builds an unsubscribe link with `ctx.url`.

import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { checkApplication } from '../check'
import type { RuleId } from '../finding'
import { readTree } from './colocated-helpers'

const ROOT = join(import.meta.dir, '..', '..', '..', 'app', 'src', '__tests__', 'token-fixture')
const ENDPOINTS = 'src/mail/endpoints.ts'
const NEWSLETTER = "egress: ['https://lists.example.com'],"
const LINK = "ctx.url('api.mail.unsubscribe', { query: { t } })"

/** The fixture, with `edit` applied to its endpoints module when given, checked; the findings of `rule`. */
const findingsOf = async (rule: RuleId, edit?: (text: string) => string): Promise<string[]> => {
	const files = readTree(ROOT)
	const text = files.get(ENDPOINTS) ?? ''
	if (edit !== undefined) {
		const edited = edit(text)
		expect(edited).not.toBe(text)
		files.set(ENDPOINTS, edited)
	}
	const findings = await checkApplication({ root: '/application', files })
	return findings.filter((finding) => finding.rule === rule).map((finding) => `${finding.line}:${finding.column} ${finding.message}`)
}

/** The newsletter job, declaring `egress` and calling `urls` before it sends. */
const calling = (egress: string, ...urls: string[]) => (text: string): string =>
	text.replace(NEWSLETTER, `egress: [${egress}],`).replace(
		'const t = ctx.tokens.sign(',
		`${urls.map((url) => `await fetch('${url}')\n\t\t`).join('')}const t = ctx.tokens.sign(`,
	)

describe('cross-app-fetch', () => {
	test('accepts a URL within a declared origin, and refuses another origin and a host that only starts like one', async () => {
		const found = await findingsOf(
			'cross-app-fetch',
			calling("'https://api.example.com'", 'https://api.example.com/v1/lists', 'https://other.example.com/x', 'https://api.example.com.evil.net/'),
		)
		expect(found).toHaveLength(2)
		expect(found[0]).toContain("'https://other.example.com/x'")
		expect(found[1]).toContain("'https://api.example.com.evil.net/'")
	})

	test('accepts a URL one label under a declared pattern, and refuses deeper, bare and look-alike hosts', async () => {
		const found = await findingsOf(
			'cross-app-fetch',
			calling(
				"'https://*.tenants.example.com'",
				'https://acme.tenants.example.com/v1',
				'https://ACME.tenants.example.com/v1',
				'https://a.b.tenants.example.com/',
				'https://tenants.example.com/',
				'https://evil-tenants.example.com/',
				'https://acme.tenants.example.com:8443/',
			),
		)
		expect(found).toHaveLength(4)
		expect(found[0]).toContain("'https://a.b.tenants.example.com/'")
		expect(found[1]).toContain("'https://tenants.example.com/'")
		expect(found[2]).toContain("'https://evil-tenants.example.com/'")
		expect(found[3]).toContain("'https://acme.tenants.example.com:8443/'")
	})

	test('accepts a template whose first label alone is interpolated under a declared pattern', async () => {
		const templated = (egress: string, ...templates: string[]) => (text: string): string =>
			text.replace(NEWSLETTER, `egress: [${egress}],`).replace(
				'const t = ctx.tokens.sign(',
				`const tenant = 'acme'\n\t\t${templates.map((url) => `await fetch(\`${url}\`)\n\t\t`).join('')}const t = ctx.tokens.sign(`,
			)
		const found = await findingsOf(
			'cross-app-fetch',
			templated(
				"'https://*.tenants.example.com'",
				'https://${tenant}.tenants.example.com/v1',
				'https://${tenant}.tenants.example.com?x=1',
				'https://${tenant}.Tenants.Example.com:443/v1',
				'https://${tenant}.tenants.example.com./v1',
				'https://${tenant}.other.example.com/v1',
				'https://${tenant}.tenants.example.com${tenant}/',
				'https://${tenant}.tenants.example.com:8443/',
			),
		)
		expect(found).toHaveLength(3)
		expect(await findingsOf('cross-app-fetch', templated("'https://*.xn--bcher-kva.de'", 'https://${tenant}.bücher.de/v1'))).toEqual([])
		expect(await findingsOf('cross-app-fetch', templated("'https://acme.tenants.example.com'", 'https://${tenant}.tenants.example.com/v1')))
			.toHaveLength(1)
	})

	test("accepts a public host of http(s) where a cron job declares egress: 'public', and refuses what public egress refuses", async () => {
		const found = await findingsOf('cross-app-fetch', (text) =>
			text.replace(NEWSLETTER, "egress: 'public',").replace(
				'const t = ctx.tokens.sign(',
				[
					'https://www.example.com/robots.txt',
					'http://shop.example.org/',
					'http://localhost/admin',
					'http://169.254.169.254/latest',
					'https://crm.acme.workers.dev/x',
					'ftp://files.example.com/x',
				].map((url) => `await fetch('${url}')\n\t\t`).join('') + 'await fetch(`https://${ctx.url}/`)\n\t\tconst t = ctx.tokens.sign(',
			))
		expect(found).toHaveLength(4)
		expect(found[0]).toContain("'http://localhost/admin'")
		expect(found[1]).toContain("'http://169.254.169.254/latest'")
		expect(found[2]).toContain("'https://crm.acme.workers.dev/x'")
		expect(found[3]).toContain("'ftp://files.example.com/x'")
	})

	test('refuses every absolute URL where no site declares egress', async () => {
		expect(
			await findingsOf(
				'cross-app-fetch',
				(text) => text.replace('const t = ctx.tokens.sign(', "await fetch('https://api.example.com/v1')\n\t\tconst t = ctx.tokens.sign("),
			),
		)
			.toHaveLength(1)
	})
})

describe('url-endpoint', () => {
	test('accepts the id of a procedure, and refuses one that names none', async () => {
		expect(await findingsOf('url-endpoint')).toEqual([])
		expect(await findingsOf('url-endpoint', (text) => text.replace(LINK, "ctx.url('api.mail.unsubscrbe', { query: { t } })"))).toEqual([
			expect.stringContaining("ctx.url names 'api.mail.unsubscrbe', which is no procedure of the contract"),
		])
	})
})

describe('a contract only its tables refuse', () => {
	const TABLES = 'src/db/tables.ts'
	/** The fixture with `clicks` naming a file kind the contract does not declare, and `edit` applied to its endpoints. */
	const refusedByTables = async (edit: (text: string) => string): Promise<Map<RuleId, string[]>> => {
		const files = readTree(ROOT)
		const tables = files.get(TABLES) ?? ''
		const undeclaredKind = tables.replace("insert: ['campaign'],", "insert: ['campaign'],\n\t\tfiles: { campaign: 'receipts' },")
		expect(undeclaredKind).not.toBe(tables)
		files.set(TABLES, undeclaredKind)
		const endpoints = files.get(ENDPOINTS) ?? ''
		files.set(ENDPOINTS, edit(endpoints))
		const byRule = new Map<RuleId, string[]>()
		for (const finding of await checkApplication({ root: '/application', files })) {
			byRule.set(finding.rule, [...(byRule.get(finding.rule) ?? []), finding.message])
		}
		return byRule
	}

	test('still matches its declared egress and its procedures, beside the refusal', async () => {
		// The fixture's own link stays beside a misspelled one, so an empty set of procedures would refuse both.
		const found = await refusedByTables((text) =>
			calling("'https://api.example.com'", 'https://api.example.com/v1/lists', 'https://other.example.com/x')(text).replace(
				'await ctx.mail.send({',
				"const typo = ctx.url('api.mail.unsubscrbe', { query: { t } })\n\t\tawait ctx.mail.send({",
			)
		)
		expect(found.get('contract')).toEqual([expect.stringContaining("names the file kind 'receipts', which the contract does not declare")])
		expect(found.get('cross-app-fetch')).toEqual([expect.stringContaining("'https://other.example.com/x'")])
		expect(found.get('url-endpoint')).toEqual([expect.stringContaining("ctx.url names 'api.mail.unsubscrbe'")])
	})
})
