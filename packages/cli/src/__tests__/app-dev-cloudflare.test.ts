// `fabrika app dev` on an application on Cloudflare: its data layer is SQLite (ADR-0065), so it serves on an in-memory
// database of the SQLite kit and needs no FABRIKA_TEST_POSTGRES_URL, unless its config chooses Postgres through
// Hyperdrive: then it serves on a throwaway schema of that database, as on Zerops.

import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

setDefaultTimeout(60_000)

const CLI = join(import.meta.dir, '..', 'index.ts')
const DEV_APP = join(import.meta.dir, 'fixtures', 'dev-app')
const root = mkdtempSync(join(tmpdir(), 'fabrika-app-dev-cloudflare-'))
const postgresRoot = mkdtempSync(join(tmpdir(), 'fabrika-app-dev-cloudflare-postgres-'))
afterAll(() => {
	rmSync(root, { recursive: true, force: true })
	rmSync(postgresRoot, { recursive: true, force: true })
})

test('serves the application and its seed without a database URL', async () => {
	cpSync(DEV_APP, root, { recursive: true })
	symlinkSync(join(import.meta.dir, '..', '..', 'node_modules'), join(root, 'node_modules'))
	writeFileSync(
		join(root, 'fabrika.config.ts'),
		"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'cards', resources: () => [] })\n",
	)
	const child = Bun.spawn(['bun', CLI, 'app', 'dev', '--port=0'], {
		cwd: root,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: { PATH: process.env['PATH'] ?? '' },
	})
	try {
		let stdout = ''
		const reader = child.stdout.getReader()
		while (!stdout.includes('\n')) {
			const { value, done } = await reader.read()
			if (done) throw new Error(`app dev exited: ${await new Response(child.stderr).text()}`)
			stdout += new TextDecoder().decode(value)
		}
		const picker = await fetch(new URL('__fabrika/dev', stdout.trim()))
		expect(picker.status).toBe(200)
		expect(await picker.text()).toContain('<form')
	} finally {
		child.kill('SIGTERM')
		await child.exited
	}
})

const POSTGRES_URL = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? ''

/** Starts `app dev` in `cwd`, and answers its first line or, when it exits first, its exit and stderr. */
async function firstLine(cwd: string, env: Record<string, string>, use: (origin: string) => Promise<void>): Promise<string> {
	const child = Bun.spawn(['bun', CLI, 'app', 'dev', '--port=0'], { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env })
	try {
		let stdout = ''
		const reader = child.stdout.getReader()
		while (!stdout.includes('\n')) {
			const { value, done } = await reader.read()
			if (done) return `exited: ${await new Response(child.stderr).text()}`
			stdout += new TextDecoder().decode(value)
		}
		await use(stdout.trim())
		return stdout.trim()
	} finally {
		child.kill('SIGTERM')
		await child.exited
	}
}

test('an application on Postgres through Hyperdrive needs the database the tests use, and serves on it', async () => {
	cpSync(DEV_APP, postgresRoot, { recursive: true })
	symlinkSync(join(import.meta.dir, '..', '..', 'node_modules'), join(postgresRoot, 'node_modules'))
	writeFileSync(
		join(postgresRoot, 'fabrika.config.ts'),
		"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'cards', database: { kind: 'postgres', provisioningSecret: 'CARDS_DB' } })\n",
	)
	const PATH = process.env['PATH'] ?? ''
	expect(await firstLine(postgresRoot, { PATH }, () => Promise.resolve())).toContain('app dev needs FABRIKA_TEST_POSTGRES_URL')
	if (POSTGRES_URL === '') {
		console.info('app-dev-cloudflare.test.ts Postgres serve skipped: set FABRIKA_TEST_POSTGRES_URL to run it')
		return
	}
	const origin = await firstLine(postgresRoot, { PATH, FABRIKA_TEST_POSTGRES_URL: POSTGRES_URL }, async (served) => {
		const picker = await fetch(new URL('__fabrika/dev', served))
		expect(picker.status).toBe(200)
	})
	expect(origin).toStartWith('http://')
})
