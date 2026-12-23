// The Cloudflare rules beyond the rule table: which sites `cloudflare-held-call` reaches, and which migrations
// `cloudflare-current-timestamp` refuses. Over the two-slice application, whose deals.create is a mutation and
// deals.pipeline a query.

import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { checkApplication } from '../check'
import { readContractSource } from '../contract'
import type { RuleId } from '../finding'
import { checkCloudflareContract } from '../rules/cloudflare'
import { readTree } from './colocated-helpers'

const CLOUDFLARE_CONFIG =
	"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'notes', resources: () => [] })\n"
const DEALS = 'src/deals/endpoints.ts'
const CREATE_ACCESS = "access: { action: 'deals.write', in: 'company', from: 'companyId' } })"
const PIPELINE_ACCESS = "access: { action: 'crm.read', in: 'org', from: 'orgId' }, sql: 'read' })"
const MIGRATION = 'db/migrations/20261024120000_audit.sql'

/** The two-slice application, on Cloudflare when `cloudflare`, with `edit` applied to its deals endpoints. */
const application = (cloudflare: boolean, edit: (text: string) => string = (text) => text): Map<string, string> => {
	const files = readTree(join(import.meta.dir, 'fixtures', 'architecture-app'), ['.fixture', '.sql'])
	const text = files.get(DEALS) ?? ''
	files.set(DEALS, edit(text))
	if (cloudflare) files.set('fabrika.config.ts', CLOUDFLARE_CONFIG)
	return files
}

const findingsOf = async (rule: RuleId, files: ReadonlyMap<string, string>): Promise<string[]> =>
	(await checkApplication({ root: '/application', files }))
		.filter((finding) => finding.rule === rule)
		.map((finding) => `${finding.file}:${finding.line} ${finding.severity} ${finding.message}`)

describe('cloudflare-held-call', () => {
	test('hints on a mutation that declares egress, naming the origin and the paved route', async () => {
		const files = application(true, (text) => text.replace(CREATE_ACCESS, CREATE_ACCESS.replace(' })', ", egress: ['https://api.example.com'] })")))
		const found = await findingsOf('cloudflare-held-call', files)
		expect(found).toEqual([expect.stringContaining('fabrika.contract.ts:1 hint api.deals.create')])
		expect(found[0]).toContain('https://api.example.com')
		expect(found[0]).toContain('whole environment')
	})

	test('hints on a mutation that declares connect', () => {
		const artifact = readContractSource(application(true))
		if (artifact === null) throw new Error('the fixture compiles no contract')
		const declared = { ...artifact.declared, 'api.deals.create': { sql: null, unscoped: {}, connect: ['catalog'], issues: null } }
		const hints = checkCloudflareContract({ ...artifact, declared }).filter((finding) => finding.rule === 'cloudflare-held-call')
		expect(hints.map((finding) => [finding.severity, finding.message])).toEqual([['hint', expect.stringContaining('api.deals.create')]])
		expect(hints[0]?.message).toContain('catalog')
	})

	test('hints on a mutation that calls a private service', () => {
		const artifact = readContractSource(application(true))
		if (artifact === null) throw new Error('the fixture compiles no contract')
		const declared = { ...artifact.declared, 'api.deals.create': { sql: null, unscoped: {}, connect: [], services: ['render'], issues: null } }
		const hints = checkCloudflareContract({ ...artifact, declared }).filter((finding) => finding.rule === 'cloudflare-held-call')
		expect(hints.map((finding) => finding.message)).toEqual([expect.stringContaining('api.deals.create is a mutation that declares service render')])
	})

	test('no hint for a query that declares egress, nor for a mutation on Zerops', async () => {
		const query = application(true, (text) => text.replace(PIPELINE_ACCESS, PIPELINE_ACCESS.replace(' })', ", egress: ['https://api.example.com'] })")))
		expect(query.get(DEALS)).toContain("sql: 'read', egress:")
		expect(await findingsOf('cloudflare-held-call', query)).toEqual([])
		const zerops = application(false, (text) => text.replace(CREATE_ACCESS, CREATE_ACCESS.replace(' })', ", egress: ['https://api.example.com'] })")))
		expect(zerops.get(DEALS)).toContain('egress:')
		expect(await findingsOf('cloudflare-held-call', zerops)).toEqual([])
	})
})

describe('cloudflare-current-timestamp', () => {
	test('refuses DEFAULT CURRENT_TIMESTAMP in any case and parenthesized, at its line, naming the strftime default', async () => {
		const files = application(true)
		files.set(
			MIGRATION,
			'create table audit (\n\tid text primary key,\n\tat timestamp not null default current_timestamp,\n\tseen timestamp default (CURRENT_TIMESTAMP)\n);\n',
		)
		const found = await findingsOf('cloudflare-current-timestamp', files)
		expect(found).toEqual([expect.stringContaining(`${MIGRATION}:3 refusal`), expect.stringContaining(`${MIGRATION}:4 refusal`)])
		expect(found[0]).toContain('unexpected_row')
	})

	test('reads the migration as SQLite does: a default after a nested comment opener is found', async () => {
		const files = application(true)
		files.set(MIGRATION, '/* /* */ create table audit (at timestamp default current_timestamp); -- */\n')
		expect(await findingsOf('cloudflare-current-timestamp', files)).toEqual([expect.stringContaining(`${MIGRATION}:1 refusal`)])
	})

	test('no refusal on Postgres, nor for the strftime default', async () => {
		const postgres = application(false)
		postgres.set(MIGRATION, 'create table audit (id uuid primary key, at timestamptz not null default current_timestamp);\n')
		expect(await findingsOf('cloudflare-current-timestamp', postgres)).toEqual([])
		const cloudflare = application(true)
		cloudflare.set(MIGRATION, "create table audit (id text primary key, at timestamp not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));\n")
		expect(await findingsOf('cloudflare-current-timestamp', cloudflare)).toEqual([])
	})
})

describe("migration-refused: SQLite's table options", () => {
	const STRICT = 'CREATE TABLE audit (\n\tid TEXT PRIMARY KEY,\n\tat TEXT NOT NULL\n) STRICT, WITHOUT ROWID;\n'

	test('a Cloudflare application may write them; a Postgres application is refused as before', async () => {
		const cloudflare = application(true)
		cloudflare.set(MIGRATION, STRICT)
		expect(await findingsOf('migration-refused', cloudflare)).toEqual([])
		const postgres = application(false)
		postgres.set(MIGRATION, STRICT)
		expect(await findingsOf('migration-refused', postgres)).toEqual([
			`${MIGRATION}:1 refusal CREATE TABLE … STRICT is not allowed: Control refuses the deploy that brings this migration`,
		])
	})
})

describe('cloudflare-view-trigger', () => {
	const NOTES = 'CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL);\nCREATE VIEW open_notes AS SELECT id, body FROM notes;\n'

	test('refuses an INSTEAD OF trigger in any case, temporary, conditional or quoted, at the line of its timing', async () => {
		const files = application(true)
		files.set(
			MIGRATION,
			[
				NOTES,
				"create temp trigger if not exists 'open_notes_delete'",
				'\tinstead of delete on main.open_notes begin delete from notes where id = old.id; end;',
				'CREATE TEMPORARY TRIGGER "instead"',
				'\tINSTEAD OF UPDATE OF body ON [open_notes] BEGIN UPDATE notes SET body = NEW.body WHERE id = OLD.id; END;',
				'',
			].join('\n'),
		)
		const found = await findingsOf('cloudflare-view-trigger', files)
		expect(found).toEqual([expect.stringContaining(`${MIGRATION}:5 refusal`), expect.stringContaining(`${MIGRATION}:7 refusal`)])
		expect(found[0]).toContain('read-only (ADR-0072)')
	})

	test('not refused by this rule: a view, a table trigger (one named instead too), a trigger on Postgres', async () => {
		const cloudflare = application(true)
		cloudflare.set(
			MIGRATION,
			`${NOTES}CREATE TRIGGER instead BEFORE DELETE ON notes WHEN old.body = 'instead of' BEGIN SELECT RAISE(ABORT, 'kept'); END;\n`,
		)
		expect(await findingsOf('cloudflare-view-trigger', cloudflare)).toEqual([])
		const postgres = application(false)
		postgres.set(MIGRATION, 'create trigger open_notes_insert instead of insert on open_notes for each row execute function notes_insert();\n')
		expect(await findingsOf('cloudflare-view-trigger', postgres)).toEqual([])
	})
})

describe('cloudflare-job-segment', () => {
	test('refuses a job longer than one 14-minute segment, naming the job, its timeout, the cap and the chunking form', () => {
		const artifact = readContractSource(application(true))
		if (artifact === null) throw new Error('the fixture compiles no contract')
		const job = (timeoutMs: number) => ({ schedule: '0 3 * * *', actions: [], scope: { kind: 'app' as const }, timeoutMs, retries: 0 })
		const refusals = checkCloudflareContract({ ...artifact, jobs: { nightly: job(14 * 60_000 + 1), hourly: job(14 * 60_000) } })
			.filter((finding) => finding.rule === 'cloudflare-job-segment')
		expect(refusals.map((finding) => [finding.severity, finding.message])).toEqual([
			['refusal', 'the job nightly runs up to 840001 ms, and a job segment on Cloudflare runs at most 840000 ms'],
		])
		expect(refusals[0]?.allowed).toContain('claim')
		expect(refusals[0]?.allowed).toContain('backlog 230')
	})
})

describe('an application on Cloudflare that runs on Postgres through Hyperdrive', () => {
	const POSTGRES_CONFIG = CLOUDFLARE_CONFIG.replace(
		'resources: () => []',
		"resources: () => [], database: { kind: 'postgres', provisioningSecret: 'APP_DATABASE_URL' }",
	)
	const onPostgres = (edit?: (text: string) => string): Map<string, string> => {
		const files = application(true, edit)
		files.set('fabrika.config.ts', POSTGRES_CONFIG)
		return files
	}

	test('takes the Postgres migration rules and drops the SQLite ones and the backup plan', async () => {
		const strict = onPostgres()
		strict.set(MIGRATION, 'CREATE TABLE audit (\n\tid TEXT PRIMARY KEY,\n\tat TEXT NOT NULL\n) STRICT, WITHOUT ROWID;\n')
		expect(await findingsOf('migration-refused', strict)).toEqual([
			`${MIGRATION}:1 refusal CREATE TABLE … STRICT is not allowed: Control refuses the deploy that brings this migration`,
		])
		const timestamp = onPostgres()
		timestamp.set(MIGRATION, 'create table audit (id uuid primary key, at timestamptz not null default current_timestamp);\n')
		expect(await findingsOf('cloudflare-current-timestamp', timestamp)).toEqual([])
		// Alone, so the set applies to SQLite: a set that does not apply finds no backup refusal either way.
		const cycle = onPostgres()
		cycle.delete('db/migrations/20261011120000_crm.sql')
		cycle.set(
			MIGRATION,
			"CREATE TABLE invoices (\n\tid TEXT PRIMARY KEY,\n\tkind TEXT NOT NULL,\n\tproforma_id TEXT REFERENCES invoices (id),\n\tCHECK (proforma_id IS NULL OR kind = 'invoice')\n);\n",
		)
		expect(await findingsOf('backup-schema', cycle)).toEqual([])
		const sqliteCycle = application(true)
		sqliteCycle.delete('db/migrations/20261011120000_crm.sql')
		sqliteCycle.set(MIGRATION, cycle.get(MIGRATION) ?? '')
		expect(await findingsOf('backup-schema', sqliteCycle)).toHaveLength(1)
	})

	test('keeps cloudflare-scan and cloudflare-job-segment, and gives no held-call hint', async () => {
		const egress = onPostgres((text) => text.replace(CREATE_ACCESS, CREATE_ACCESS.replace(' })', ", egress: ['https://api.example.com'] })")))
		expect(await findingsOf('cloudflare-held-call', egress)).toEqual([])
		const artifact = readContractSource(onPostgres())
		if (artifact === null) throw new Error('the fixture compiles no contract')
		const job = { schedule: '0 3 * * *', actions: [], scope: { kind: 'app' as const }, timeoutMs: 14 * 60_000 + 1, retries: 0 }
		const fileKinds = { scans: { types: ['image/png'], maxBytes: 1024, scan: true as const } }
		const rules = checkCloudflareContract({ ...artifact, jobs: { nightly: job }, fileKinds }, 'postgres').map((finding) => finding.rule)
		expect(rules.sort()).toEqual(['cloudflare-job-segment', 'cloudflare-scan'])
	})

	test('cloudflare-database refuses a database the static read cannot settle, at the config', async () => {
		const files = application(true)
		files.set('fabrika.config.ts', CLOUDFLARE_CONFIG.replace('resources: () => []', "resources: () => [], database: { kind: 'mysql' }"))
		const found = await findingsOf('cloudflare-database', files)
		expect(found).toEqual([expect.stringContaining("fabrika.config.ts:1 refusal `database` states a `kind` other than the literal 'postgres'")])
		// A config that names no database, or names it readably, is not refused.
		expect(await findingsOf('cloudflare-database', application(true))).toEqual([])
		expect(await findingsOf('cloudflare-database', onPostgres())).toEqual([])
	})
})

describe('cloudflare-account-token', () => {
	const withConfig = (config: string): Map<string, string> => {
		const files = application(true)
		files.set('fabrika.config.ts', config)
		return files
	}
	const pipeline = (value: string, before = '') =>
		withConfig(`${before}${CLOUDFLARE_CONFIG.replace('resources: () => []', `resources: () => [], pipeline: ${value}`)}`)

	test('refuses CLOUDFLARE_API_TOKEN in pipeline.secrets or pipeline.vars, at the config', async () => {
		expect(await findingsOf('cloudflare-account-token', pipeline("{ secrets: ['CLOUDFLARE_API_TOKEN'] }"))).toEqual([
			'fabrika.config.ts:1 refusal pipeline.secrets of fabrika.config.ts names CLOUDFLARE_API_TOKEN, the account token the platform deploys with: every Cloudflare deploy refuses it',
		])
		expect(await findingsOf('cloudflare-account-token', pipeline("{ secrets: ['STRIPE_KEY'], vars: ['CLOUDFLARE_API_TOKEN'] }"))).toEqual([
			expect.stringContaining('pipeline.vars of fabrika.config.ts names CLOUDFLARE_API_TOKEN'),
		])
		expect(
			await findingsOf(
				'cloudflare-account-token',
				pipeline('{ ...shared, vars: [...names] }', "const names = ['CLOUDFLARE_API_TOKEN'] as const\nconst shared = { secrets: names }\n"),
			),
		).toEqual([expect.stringContaining('pipeline.secrets and pipeline.vars of fabrika.config.ts name CLOUDFLARE_API_TOKEN')])
	})

	test('leaves another name, a config off Cloudflare and what the read cannot follow to the deploy', async () => {
		expect(await findingsOf('cloudflare-account-token', pipeline("{ secrets: ['MY_CLOUDFLARE_API_TOKEN'], vars: ['CLOUDFLARE_ACCOUNT_ID'] }"))).toEqual(
			[],
		)
		expect(await findingsOf('cloudflare-account-token', application(true))).toEqual([])
		const zerops = application(false)
		zerops.set(
			'fabrika.config.ts',
			"import { defineApp } from '@fabrika/provider-zerops'\n\nexport default defineApp({ id: 'notes', pipeline: { secrets: ['CLOUDFLARE_API_TOKEN'] } })\n",
		)
		expect(await findingsOf('cloudflare-account-token', zerops)).toEqual([])
		expect(await findingsOf('cloudflare-account-token', pipeline("{ secrets: [process.env.NAME ?? ''] }"))).toEqual([])
	})
})
