import type { ProviderBinding, RepositoryFile } from './contracts'

const migration = `CREATE TABLE IF NOT EXISTS requests (
	id TEXT PRIMARY KEY,
	organization_id TEXT NOT NULL,
	created_by TEXT NOT NULL,
	title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS requests_organization_created ON requests (organization_id, created_at);
`

const contracts = `import type { AccessTokenClaims } from '@fabrika/auth-core'

export interface RequestRow { title: string }
export interface RequestStore {
	list(): Promise<RequestRow[]>
	add(title: string): Promise<void>
}
export interface BoundIdentity { claims: AccessTokenClaims; organizationId: string; mutationAllowed: boolean }
export interface D1Statement {
	bind(...values: string[]): D1Statement
	all<T>(): Promise<{ results: T[] }>
	run(): Promise<unknown>
}
export interface D1Binding { prepare(query: string): D1Statement }
export interface IdentityEnv { FABRIKA_IAM_ISSUER?: string }
export interface RuntimeEnv extends IdentityEnv { DB: D1Binding }
`

const authorize = `import { permits, PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import { createApplication } from '../../src/server'
import { organizationId, appId, publicOrigin } from './identity'
import type { BoundIdentity, IdentityEnv, RequestStore } from './contracts'
import { authenticate, RuntimeError } from './verify'

export async function serve(request: Request, env: IdentityEnv, store: (identity: BoundIdentity) => RequestStore): Promise<Response> {
	if (new URL(request.url).pathname === '/healthz' && request.method === 'GET') return Response.json({ status: 'ok' })
	try {
		const claims = await authenticate(request, env.FABRIKA_IAM_ISSUER, appId)
		if (claims.ptype !== 'user') return new Response('Human identity required', { status: 403 })
		if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.get('origin') !== publicOrigin) return new Response('Invalid origin', { status: 403 })
		const identity: BoundIdentity = { claims, organizationId, mutationAllowed: request.method === 'POST' }
		const headers = new Headers(request.headers)
		headers.delete('authorization')
		headers.delete('cookie')
		headers.delete(PROXY_TOKEN_HEADER)
		const applicationRequest = new Request(request.url, {
			method: request.method,
			headers,
			body: request.method === 'GET' || request.method === 'HEAD' ? null : request.body,
			signal: request.signal,
		})
		return await createApplication(store(identity)).fetch(applicationRequest)
	} catch (error) {
		if (error instanceof RuntimeError) return new Response(error.message, { status: error.status })
		return new Response('Application unavailable', { status: 503 })
	}
}

export function requireAction(identity: BoundIdentity, action: 'requests.list' | 'requests.create'): string {
	if (identity.claims.ptype !== 'user' || !permits(identity.claims.perms, action, { type: 'organization', value: identity.organizationId })) throw new RuntimeError('Permission denied', 403)
	if (action === 'requests.create' && !identity.mutationAllowed) throw new RuntimeError('Mutation requires POST', 403)
	return identity.claims.sub
}

export function validateTitle(title: string): string {
	if (typeof title !== 'string' || title.trim() === '' || title.length > 200) throw new RuntimeError('Invalid request title', 400)
	return title.trim()
}
`

const verify = `import { parseAccessClaims, PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import type { AccessTokenClaims } from '@fabrika/auth-core'
import { createRemoteJWKSet, errors, jwtVerify } from 'jose'

export class RuntimeError extends Error {
	constructor(message: string, readonly status: 400 | 401 | 403 | 503) { super(message) }
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

export async function authenticate(request: Request, configuredIssuer: string | undefined, appId: string): Promise<AccessTokenClaims> {
	const token = request.headers.get(PROXY_TOKEN_HEADER)
	if (!token) throw new RuntimeError('Authentication required', 401)
	if (!configuredIssuer) throw new RuntimeError('Identity binding unavailable', 503)
	const issuer = new URL(configuredIssuer).origin
	if (!issuer.startsWith('https://')) throw new RuntimeError('Identity binding unavailable', 503)
	let keys = keySets.get(issuer)
	if (!keys) {
		keys = createRemoteJWKSet(new URL('/.well-known/jwks.json', issuer))
		keySets.set(issuer, keys)
	}
	try {
		const { payload } = await jwtVerify(token, keys, { issuer, audience: appId, algorithms: ['ES256'] })
		const claims = parseAccessClaims(payload)
		if (!claims) throw new RuntimeError('Invalid identity', 401)
		return claims
	} catch (error) {
		if (error instanceof RuntimeError) throw error
		if (error instanceof errors.JWTExpired || error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWSSignatureVerificationFailed || error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid || error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JOSEAlgNotAllowed) throw new RuntimeError('Invalid identity', 401)
		throw new RuntimeError('Identity service unavailable', 503)
	}
}
`

const d1Store = `import { uuidv7 } from '@fabrika/auth-core'
import type { BoundIdentity, D1Binding, RequestRow, RequestStore } from './contracts'
import { requireAction, validateTitle } from './authorize'

export function createStore(db: D1Binding, identity: BoundIdentity): RequestStore {
	return {
		async list() {
			requireAction(identity, 'requests.list')
			const result = await db.prepare('SELECT title FROM requests WHERE organization_id = ? ORDER BY created_at DESC, id DESC').bind(identity.organizationId).all<RequestRow>()
			return result.results
		},
		async add(title) {
			const principalId = requireAction(identity, 'requests.create')
			await db.prepare('INSERT INTO requests (id, organization_id, created_by, title, created_at) VALUES (?, ?, ?, ?, ?)')
				.bind(uuidv7(), identity.organizationId, principalId, validateTitle(title), new Date().toISOString()).run()
		},
	}
}
`

const postgresStore = `import type { SQL } from 'bun'
import type { BoundIdentity, RequestRow, RequestStore } from './contracts'
import { requireAction, validateTitle } from './authorize'

export function createStore(sql: SQL, identity: BoundIdentity): RequestStore {
	return {
		async list() {
			requireAction(identity, 'requests.list')
			return await sql<RequestRow[]>\`SELECT title FROM requests WHERE organization_id = \${identity.organizationId} ORDER BY created_at DESC, id DESC\`
		},
		async add(title) {
			const principalId = requireAction(identity, 'requests.create')
			await sql\`INSERT INTO requests (id, organization_id, created_by, title, created_at)
				VALUES (\${Bun.randomUUIDv7()}, \${identity.organizationId}, \${principalId}, \${validateTitle(title)}, \${new Date().toISOString()})\`
		},
	}
}
`

const cfEntry = `import { serve } from './authorize'
import { createStore } from './store'
import type { RuntimeEnv } from './contracts'

export default {
	fetch(request: Request, env: RuntimeEnv): Promise<Response> {
		return serve(request, env, identity => createStore(env.DB, identity))
	},
}
`

const zeropsEntry = `import { SQL } from 'bun'
import { serve } from './authorize'
import { createStore } from './store'

const databaseUrl = process.env.FABRIKA_DATABASE_URL
if (!databaseUrl) throw new Error('Database binding is required')
const sql = new SQL(databaseUrl)
const env = { FABRIKA_IAM_ISSUER: process.env.FABRIKA_IAM_ISSUER }
Bun.serve({ hostname: '0.0.0.0', port: 3000, fetch: request => serve(request, env, identity => createStore(sql, identity)) })
`

const migrate = `import { SQL } from 'bun'

const databaseUrl = process.env.FABRIKA_DATABASE_URL
if (!databaseUrl) throw new Error('Database binding is required')
const sql = new SQL(databaseUrl)
const migration = await Bun.file(new URL('../../migrations/0001_requests.sql', import.meta.url)).text()
try {
	await sql.begin(async transaction => {
		await transaction\`SELECT pg_advisory_xact_lock(8143220100411001)\`
		await transaction.unsafe(migration)
	})
} finally { await sql.close() }
`

export function runtimeFiles(binding: ProviderBinding): RepositoryFile[] {
	return [
		{ path: 'migrations/0001_requests.sql', content: migration },
		{ path: '.fabrika/runtime/contracts.ts', content: contracts },
		{
			path: '.fabrika/runtime/identity.ts',
			content: `export const appId = ${JSON.stringify(binding.appId)}\nexport const organizationId = ${
				JSON.stringify(binding.organizationId)
			}\nexport const publicOrigin = ${JSON.stringify(`https://${binding.publicHost}`)}\n`,
		},
		{ path: '.fabrika/runtime/authorize.ts', content: authorize },
		{ path: '.fabrika/runtime/verify.ts', content: verify },
		{ path: '.fabrika/runtime/store.ts', content: binding.provider === 'cloudflare' ? d1Store : postgresStore },
		{ path: '.fabrika/runtime/entry.ts', content: binding.provider === 'cloudflare' ? cfEntry : zeropsEntry },
		...(binding.provider === 'zerops' ? [{ path: '.fabrika/runtime/migrate.ts', content: migrate }] : []),
	]
}
