import type { SourceFile } from './model'

export { compileTrustedSource, createSourceSnapshot } from './templates/compiler'
export type { CompiledSourceBundle, SourceSnapshot } from './templates/compiler'
export { providerBindingSchema } from './templates/contracts'
export type { CloudflareProviderBinding, ProviderBinding, RepositoryFile, ZeropsProviderBinding } from './templates/contracts'
export { trustedStarterFiles, trustedStarterFiles as cloudflareStarterFiles, trustedStarterFiles as zeropsStarterFiles } from './templates/starter'

export function starterFiles(brief: string): SourceFile[] {
	return [
		{ path: '.fabrika/intent/brief.md', content: brief },
		{
			path: 'src/app.ts',
			content: `import { Database } from 'bun:sqlite'

export const title = 'Team requests'
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

export function createApplication(databasePath = '/data/requests.sqlite') {
	const db = new Database(databasePath, { create: true })
	db.run('CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
	return {
		close: () => db.close(),
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url)
			const basePath = escape(request.headers.get('x-fabrika-base-path') ?? '')
			if (url.pathname === '/healthz') return Response.json({ status: 'ok' })
			if (url.pathname === '/requests' && request.method === 'POST') {
				const data = await request.formData()
				const value = data.get('title')
				if (typeof value !== 'string' || value.trim() === '' || value.length > 200) return new Response('A request title is required', { status: 400 })
				db.run('INSERT INTO requests (id, title) VALUES (?, ?)', [crypto.randomUUID(), value.trim()])
				return new Response(null, { status: 303, headers: { location: '/' } })
			}
			if (url.pathname !== '/' || request.method !== 'GET') return new Response('Not found', { status: 404 })
			const rows = db.query<{ title: string }, []>('SELECT title FROM requests ORDER BY rowid DESC').all()
			return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + escape(title) + '</title>'
				+ '<style>body{font:16px system-ui;max-width:760px;margin:60px auto;padding:24px;color:#24302a;background:#f8faf8}h1{font-size:32px}input,button{font:inherit;padding:12px;border:1px solid #a8b6ac;border-radius:4px}button{background:#244d36;color:white}li{padding:12px 0}label{display:block;margin:24px 0 8px}</style></head><body>'
				+ '<h1>' + escape(title) + '</h1><p>Track requests from your team.</p>'
				+ '<form method="post" action="' + basePath + '/requests"><label for="request-title">New request</label><input id="request-title" name="title" required maxlength="200"> <button>Add request</button></form>'
				+ '<ul>' + rows.map(row => '<li>' + escape(row.title) + '</li>').join('') + '</ul></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8' } })
		},
	}
}
`,
		},
		{
			path: 'src/server.ts',
			content: `import { createApplication } from './app'

const application = createApplication()
Bun.serve({ hostname: '0.0.0.0', port: 3000, fetch: request => application.fetch(request) })
`,
		},
		{
			path: 'src/app.test.ts',
			content: `import { expect, test } from 'bun:test'
import { createApplication, title } from './app'

test('requests persist and HTML is escaped', async () => {
	const app = createApplication(':memory:')
	try {
		const form = new FormData()
		form.set('title', '<script>alert(1)</script>')
		const created = await app.fetch(new Request('http://app/requests', { method: 'POST', body: form }))
		expect(created.status).toBe(303)
		const page = await (await app.fetch(new Request('http://app/'))).text()
		expect(page).toContain(title)
		expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
		expect(page).not.toContain('<script>alert(1)</script>')
	} finally {
		app.close()
	}
})

test('empty request is refused', async () => {
	const app = createApplication(':memory:')
	try {
		const response = await app.fetch(new Request('http://app/requests', { method: 'POST', body: new FormData() }))
		expect(response.status).toBe(400)
	} finally {
		app.close()
	}
})
`,
		},
	]
}
