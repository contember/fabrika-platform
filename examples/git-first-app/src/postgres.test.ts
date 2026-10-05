import { PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { randomUUIDv7, SQL } from 'bun'
import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { createHandler } from './app'
import { migrate, seed } from './migrate'
import { Notes } from './notes'
import { testIdentity } from './test-auth'

const { FABRIKA_TEST_POSTGRES_URL: databaseUrl } = process.env
if (!databaseUrl) {
	console.info(
		'git-first-app: Postgres tests skipped; set FABRIKA_TEST_POSTGRES_URL to a disposable test database (creates/drops an isolated schema).',
	)
}

test.skipIf(!databaseUrl)('real Postgres: owner isolation, restart-safe migrations/seeding, checksum and failure atomicity', async () => {
	if (!databaseUrl) throw new Error('Test database required')
	const schema = `notes_test_${randomUUIDv7().replaceAll('-', '')}`
	const admin = new SQL(databaseUrl)
	const sql = new SQL(databaseUrl, { max: 1 })
	const second = new SQL(databaseUrl, { max: 1 })
	const directory = await mkdtemp('/tmp/opencode/git-first-migrations-')
	const migrationDirectory = pathToFileURL(`${directory}/`)
	try {
		await admin.unsafe(`CREATE SCHEMA ${schema}`)
		await sql.unsafe(`SET search_path TO ${schema}`)
		await second.unsafe(`SET search_path TO ${schema}`)
		await Promise.all([migrate(sql), migrate(second)])
		await Promise.all([seed(sql, 'alice'), seed(second, 'alice')])
		const notes = new Notes(sql)
		const initial = await notes.list('alice')
		expect(initial).toHaveLength(1)
		const welcome = initial[0]
		if (!welcome) throw new Error('Missing welcome note')
		await notes.remove('alice', welcome.id)
		await migrate(sql)
		await seed(sql, 'alice')
		expect(await notes.list('alice')).toEqual([])

		const auth = await testIdentity()
		const publicOrigin = 'https://notes.example.test'
		const handler = createHandler(notes, auth.verifier, publicOrigin)
		const alice = await auth.token('alice')
		const bob = await auth.token('bob')
		const call = (token: string, path: string, method = 'GET', body?: unknown, origin = publicOrigin) =>
			handler(
				new Request(`http://notesapi:3000${path}`, {
					method,
					headers: {
						[PROXY_TOKEN_HEADER]: token,
						'content-type': 'application/json',
						origin,
						'forwarded': `host=${origin.slice(origin.indexOf('://') + 3)};proto=https`,
						'x-forwarded-host': origin.slice(origin.indexOf('://') + 3),
						'x-forwarded-proto': 'https',
					},
					body: body === undefined ? undefined : JSON.stringify(body),
				}),
			)
		expect((await call(alice, '/api/notes', 'POST', { title: 'Private', body: 'Alice only' })).status).toBe(201)
		for (
			const origin of [
				'https://foreign.test',
				'http://notesapi:3000',
				`${publicOrigin}/`,
				`${publicOrigin}.evil.test`,
				'null',
				`${publicOrigin} https://foreign.test`,
			]
		) {
			expect((await call(alice, '/api/notes', 'POST', { title: 'Rejected', body: '' }, origin)).status).toBe(403)
		}
		expect(await notes.list('alice')).toHaveLength(1)
		const note = (await notes.list('alice'))[0]
		if (!note) throw new Error('Missing created note')
		expect(await (await call(bob, '/api/notes')).json()).toEqual({ notes: [] })
		for (const method of ['GET', 'PUT', 'DELETE']) {
			const response = await call(bob, `/api/notes/${note.id}`, method, method === 'PUT' ? { title: 'Stolen', body: '' } : undefined)
			expect(response.status).toBe(404)
		}
		expect((await call(bob, '/api/notes', 'POST', { title: 'Injected owner', body: '', owner_id: 'alice' })).status).toBe(400)
		expect((await notes.get('alice', note.id))?.title).toBe('Private')
		expect((await call(alice, `/api/notes/${note.id}`, 'PUT', { title: 'Updated', body: 'Kept through restart' })).status).toBe(200)
		await migrate(sql)
		await seed(sql, 'alice')
		expect((await notes.get('alice', note.id))?.body).toBe('Kept through restart')

		const original = await readFile(new URL('../migrations/0001_notes.sql', import.meta.url), 'utf8')
		await writeFile(new URL('0001_notes.sql', migrationDirectory), `${original}\n-- changed`)
		await expect(migrate(sql, migrationDirectory)).rejects.toThrow('Applied migration changed')
		await writeFile(new URL('0001_notes.sql', migrationDirectory), original)
		await writeFile(new URL('0002_failure.sql', migrationDirectory), 'CREATE TABLE should_rollback (id TEXT); SELECT deliberately_missing_function();')
		await expect(migrate(sql, migrationDirectory)).rejects.toThrow()
		const rolledBack: unknown = await sql`SELECT to_regclass('should_rollback')::text AS name`
		expect(rolledBack).toEqual([{ name: null }])
		expect((await call(alice, `/api/notes/${note.id}`, 'DELETE')).status).toBe(204)
		expect(await notes.get('alice', note.id)).toBeNull()
	} finally {
		await sql.close()
		await second.close()
		await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
		await admin.close()
		await rm(directory, { recursive: true, force: true })
	}
}, 30_000)
