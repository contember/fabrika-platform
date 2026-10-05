import { PROXY_TOKEN_HEADER, type TokenVerifier } from '@fabrika/auth'
import { permits } from '@fabrika/auth-core'
import { type Notes, parseNoteInput } from './notes'
import { page } from './page'

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
const notFound = () => json({ error: 'Not found' }, 404)

export function createHandler(notes: Notes, verifier: TokenVerifier, publicOrigin: string): (request: Request) => Promise<Response> {
	return async request => {
		try {
			const url = new URL(request.url)
			if (request.method === 'GET' && url.pathname === '/healthz') return new Response('ok')
			const token = request.headers.get(PROXY_TOKEN_HEADER)
			if (!token) return json({ error: 'Authentication required' }, 401)
			const identity = await verifier.verify(token)
			if (!identity.ok) {
				return json(
					{ error: identity.reason === 'unavailable' ? 'Identity unavailable' : 'Invalid identity' },
					identity.reason === 'unavailable' ? 503 : 401,
				)
			}
			const claims = identity.claims
			if (claims.ptype !== 'user') return json({ error: 'A user identity is required' }, 403)
			const action = request.method === 'GET' ? 'notes.read' : 'notes.write'
			if (!permits(claims.perms, action)) return json({ error: 'Permission denied' }, 403)

			if (request.method === 'GET' && url.pathname === '/') {
				return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
			}
			const collection = url.pathname === '/api/notes'
			const match = /^\/api\/notes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(url.pathname)
			const id = match?.[1]
			if (!collection && !id) return notFound()
			if (request.method === 'GET') {
				if (collection) return json({ notes: await notes.list(claims.sub) })
				if (id) {
					const note = await notes.get(claims.sub, id)
					return note ? json({ note }) : notFound()
				}
			}
			if (request.method !== 'POST' && request.method !== 'PUT' && request.method !== 'DELETE') return json({ error: 'Method not allowed' }, 405)
			const origin = request.headers.get('origin')
			if (origin !== null && origin !== publicOrigin) return json({ error: 'Cross-origin mutation denied' }, 403)
			if (request.method === 'DELETE') {
				return id && await notes.remove(claims.sub, id) ? new Response(null, { status: 204 }) : notFound()
			}
			if ((request.method === 'POST' && !collection) || (request.method === 'PUT' && !id)) return json({ error: 'Method not allowed' }, 405)
			if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') return json({ error: 'JSON body required' }, 415)
			let body: unknown
			try {
				body = await request.json()
			} catch {
				return json({ error: 'Invalid JSON' }, 400)
			}
			const input = parseNoteInput(body)
			if (!input) return json({ error: 'Expected title (1–200 characters) and body (up to 10000 characters)' }, 400)
			if (request.method === 'POST') return json({ note: await notes.create(claims.sub, input) }, 201)
			if (id) {
				const note = await notes.update(claims.sub, id, input)
				return note ? json({ note }) : notFound()
			}
			return notFound()
		} catch {
			console.error('Notes request failed')
			return json({ error: 'Request failed' }, 500)
		}
	}
}
