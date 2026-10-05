import { PROXY_TOKEN_HEADER, PublicJwksReader, TokenVerifier } from '@fabrika/auth'
import { SQL } from 'bun'
import { expect, test } from 'bun:test'
import { createHandler } from './app'
import { readDatabaseUrl, readServerEnv } from './env'
import { Notes, parseNoteInput } from './notes'
import { page } from './page'
import { testIdentity } from './test-auth'

test('input rejects owner assignment, missing fields and oversized notes', () => {
	expect(parseNoteInput({ title: ' hello ', body: 'text' })).toEqual({ title: 'hello', body: 'text' })
	for (
		const value of [null, [], { title: 'x' }, { title: '', body: '' }, { title: 'x', body: '', owner_id: 'victim' }, {
			title: 'x',
			body: 'x'.repeat(10_001),
		}]
	) {
		expect(parseNoteInput(value)).toBeNull()
	}
})

test('configuration has no default identity or database', () => {
	expect(() => readDatabaseUrl({})).toThrow('required')
	expect(() => readDatabaseUrl({ NOTES_DATABASE_URL: 'https://example.test/db' })).toThrow('Postgres')
	expect(() => readServerEnv({ NOTES_DATABASE_URL: 'postgres://localhost/notes' })).toThrow('required')
})

test('every embedded page script parses as browser JavaScript', () => {
	const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
	expect(scripts).toHaveLength(1)
	const parser = new Bun.Transpiler({ loader: 'js', target: 'browser' })
	for (const script of scripts) {
		const source = script[1]
		if (source === undefined) throw new Error('Missing script contents')
		expect(() => parser.transformSync(source)).not.toThrow()
	}
})

test('public origin is required and must be canonical HTTPS or actual HTTP loopback', () => {
	const env = { NOTES_DATABASE_URL: 'postgres://localhost/notes', FABRIKA_IAM_ISSUER: 'https://iam.test', NOTES_APP_ID: 'git-first-notes' }
	expect(() => readServerEnv(env)).toThrow('FABRIKA_APP_ORIGIN is required')
	for (
		const origin of [
			'https://notes.example.test',
			'https://notes.example.test:8443',
			'http://localhost:3000',
			'http://127.0.0.1:3000',
			'http://[::1]:3000',
		]
	) {
		expect(readServerEnv({ ...env, FABRIKA_APP_ORIGIN: origin }).publicOrigin).toBe(origin)
	}
	for (
		const origin of [
			'null',
			'http://notes.example.test',
			'http://notes.localhost',
			'http://127.0.0.1.evil.test',
			'https://notes.example.test/',
			'https://notes.example.test/path',
			'https://notes.example.test?x=1',
			'https://notes.example.test#x',
			'https://user:pass@notes.example.test',
			'https://NOTES.example.test',
			'https://notes.example.test:443',
			'file:///tmp/notes',
		]
	) {
		expect(() => readServerEnv({ ...env, FABRIKA_APP_ORIGIN: origin })).toThrow('canonical HTTPS origin')
	}
})

test('signed wrong-audience/expired tokens and forged/missing headers deny before accessing the DB', async () => {
	const auth = await testIdentity()
	const sql = new SQL('postgres://localhost:1/unreachable')
	try {
		const handler = createHandler(new Notes(sql), auth.verifier, 'https://notes.example.test')
		expect((await handler(new Request('http://notes.test/healthz'))).status).toBe(200)
		for (const token of ['', 'forged', await auth.token('alice', { app: 'another-app' }), await auth.token('alice', { expiresAt: 1 })]) {
			expect((await handler(new Request('http://notes.test/api/notes', { headers: { [PROXY_TOKEN_HEADER]: token } }))).status).toBe(401)
		}
		const denied = await handler(
			new Request('http://notes.test/api/notes', {
				method: 'POST',
				headers: { [PROXY_TOKEN_HEADER]: await auth.token('alice', { write: false }) },
			}),
		)
		expect(denied.status).toBe(403)
		const unavailable = new TokenVerifier(
			new PublicJwksReader({ origin: 'https://iam.test', fetch: async () => new Response(null, { status: 503 }) }),
			'https://iam.test',
			'git-first-notes',
		)
		expect(
			(await createHandler(new Notes(sql), unavailable, 'https://notes.example.test')(
				new Request('http://notes.test/api/notes', { headers: { [PROXY_TOKEN_HEADER]: await auth.token('alice') } }),
			)).status,
		).toBe(503)
	} finally {
		await sql.close()
	}
})
