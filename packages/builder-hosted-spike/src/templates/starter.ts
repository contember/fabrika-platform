import type { SourceFile } from '../model'

export function trustedStarterFiles(brief: string): SourceFile[] {
	return [
		{ path: '.fabrika/intent/brief.md', content: brief },
		{
			path: 'src/server.ts',
			content: `export { createApplication } from './app'
`,
		},
		{
			path: 'src/app.ts',
			content: `import type { RequestStore } from '../.fabrika/runtime/contracts'

export const title = 'Team requests'
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

export function createApplication(store: RequestStore) {
	return {
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url)
			if (url.pathname === '/requests' && request.method === 'POST') {
				let data: FormData
				try { data = await request.formData() } catch { return new Response('Invalid form', { status: 400 }) }
				const value = data.get('title')
				if (typeof value !== 'string' || value.trim() === '' || value.length > 200) return new Response('A request title is required', { status: 400 })
				await store.add(value.trim())
				return new Response(null, { status: 303, headers: { location: '/' } })
			}
			if (url.pathname !== '/' || request.method !== 'GET') return new Response('Not found', { status: 404 })
			const rows = await store.list()
			return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + escape(title) + '</title></head><body>'
				+ '<h1>' + escape(title) + '</h1><p>Track requests from your team.</p>'
				+ '<form method="post" action="/requests"><label for="request-title">New request</label><input id="request-title" name="title" required maxlength="200"> <button>Add request</button></form>'
				+ '<ul>' + rows.map(row => '<li>' + escape(row.title) + '</li>').join('') + '</ul></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff' } })
		},
	}
}
`,
		},
		{
			path: 'src/app.test.ts',
			content: `import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createApplication } from './app'

test('requests persist and HTML is escaped', async () => {
	const db = new Database(':memory:')
	db.run('CREATE TABLE requests (title TEXT NOT NULL)')
	const app = createApplication({
		async add(title) { db.run('INSERT INTO requests (title) VALUES (?)', [title]) },
		async list() { return db.query<{ title: string }, []>('SELECT title FROM requests').all() },
	})
	try {
		const form = new FormData()
		form.set('title', '<script>alert(1)</script>')
		expect((await app.fetch(new Request('https://app.test/requests', { method: 'POST', body: form }))).status).toBe(303)
		const html = await (await app.fetch(new Request('https://app.test/'))).text()
		expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
		expect(html).not.toContain('<script>alert(1)</script>')
		for (const title of ['', ' '.repeat(3), 'x'.repeat(201)]) {
			const invalid = new FormData()
			invalid.set('title', title)
			expect((await app.fetch(new Request('https://app.test/requests', { method: 'POST', body: invalid }))).status).toBe(400)
		}
		expect(db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM requests').get()?.count).toBe(1)
	} finally { db.close() }
})
`,
		},
	]
}
