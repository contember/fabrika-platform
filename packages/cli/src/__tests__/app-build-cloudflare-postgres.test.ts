// `fabrika app build --provider=cloudflare --database=postgres`, as the deployer runs it, on the kit application the
// Postgres runtime's own suites serve (`@fabrika/app`'s `cloudflare-postgres-fixture`): the build writes the real
// `cloudflare-postgres` entry and the compiled contract, no migrations module, and that entry bundles for workerd with
// postgres.js resolved under the `workerd` condition, as wrangler resolves it.

import { generatedEntry } from '@fabrika/app/build'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '..'

const FIXTURE = join(import.meta.dir, '..', '..', '..', 'app', 'src', '__tests__', 'cloudflare-postgres-fixture')

/** The fixture exports a factory for its suites; an application default-exports its implementation. */
const APP = [
	"import { serve } from '@fabrika/app/implement'",
	"import { scoped } from '@fabrika/db'",
	"import { contract } from '../fabrika.contract'",
	"import { tables } from './db/tables'",
	"import { cfpgDeps } from './world'",
	'',
	'export default serve(contract, { database: scoped(tables), deps: cfpgDeps })',
	'',
].join('\n')

const CONFIG = [
	"import { defineApp } from '@fabrika/provider-cloudflare'",
	'',
	"export default defineApp({ id: 'cfpg', database: { kind: 'postgres', provisioningSecret: 'CFPG_DATABASE_URL' } })",
	'',
].join('\n')

describe('app build of a Cloudflare application on Postgres', () => {
	// Under this package, so the build's compile of the contract resolves `@fabrika/app` and `@fabrika/db`.
	let root = ''
	beforeAll(async () => {
		root = mkdtempSync(join(import.meta.dir, '.tmp-cfpg-'))
		cpSync(FIXTURE, root, { recursive: true })
		writeFileSync(join(root, 'src', 'app.ts'), APP)
		writeFileSync(join(root, 'fabrika.config.ts'), CONFIG)
		const stderr = console.error
		console.error = () => {}
		try {
			await runCli(['app', 'build', '--provider=cloudflare', `--config=${join(root, 'fabrika.config.ts')}`, '--database=postgres'])
		} finally {
			console.error = stderr
		}
	})
	afterAll(() => {
		if (root !== '') rmSync(root, { recursive: true, force: true })
	})

	test('writes the Postgres entry and the compiled contract, and no migrations module', () => {
		const entry = readFileSync(join(root, 'fabrika', 'entry.generated.ts'), 'utf8')
		expect(entry).toBe(generatedEntry('cloudflare-postgres'))
		expect(entry).toContain('@fabrika/app/cloudflare-postgres')
		expect(readFileSync(join(root, 'fabrika', 'contract.generated.ts'), 'utf8')).toContain('export const approvedContract: string = ')
		expect(existsSync(join(root, 'fabrika', 'migrations.generated.ts'))).toBe(false)
	})

	test('the entry bundles for workerd, exporting the job object as the class the platform binds', () => {
		// The CLI, not `Bun.build`: inside `bun test` the API resolves no workspace package.
		const run = Bun.spawnSync(
			[
				'bun',
				'build',
				join(root, 'fabrika', 'entry.generated.ts'),
				'--target',
				'browser',
				'--conditions',
				'workerd',
				'--external',
				'node:*',
				'--external',
				'cloudflare:*',
			],
			{ cwd: root, stdout: 'pipe', stderr: 'pipe' },
		)
		expect(run.stderr.toString()).toBe('')
		expect(run.exitCode).toBe(0)
		const bundle = run.stdout.toString()
		expect(bundle).toMatch(/FabrikaJobObject as FabrikaApplication/)
		expect(bundle).toContain('cloudflare:sockets')
	})
})
