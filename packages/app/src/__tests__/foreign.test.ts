// `@fabrika/app/foreign`: the proxy hop as a foreign runtime checks it, with the framework's own checks and answers.
// A stand-in IAM serves its key set on a loopback port, as the issuer does; the requests carry what the proxy adds.

import {
	accessTokenPayload,
	buildAccessClaims,
	compileEndpointTable,
	contractDigest,
	ENDPOINT_HEADER,
	endpointDigest,
	formatEndpointHeader,
	type Jwks,
	type PermissionEntry,
	planEndpoint,
	PROXY_SECRET_HEADER,
	PROXY_TOKEN_HEADER,
} from '@fabrika/auth-core'
import { afterAll, describe, expect, test } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { compileContract } from '../contract'
import { type ForeignAdmission, foreignHost, ForeignHostError } from '../foreign'
import { contract } from './fixtures/owned-catalog/fabrika.contract'

const APP_ID = 'catalog@prod'
const PROXY_SECRET = 'proxy-secret-of-catalog-at-prod-0123456789'
const artifact = compileContract(contract, {})

const signingKeys = generateKeyPair('ES256')
const JWKS: Promise<Jwks> = signingKeys.then(async ({ publicKey }) => {
	const exported = await exportJWK(publicKey)
	return { keys: [{ kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y, kid: 'k1', alg: 'ES256', use: 'sig' }] }
})
const iam = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	fetch: async (request) =>
		new URL(request.url).pathname === '/.well-known/jwks.json' ? Response.json(await JWKS) : new Response('not found', { status: 404 }),
})
const ISSUER = `http://127.0.0.1:${iam.port}`
afterAll(() => iam.stop(true))

const ENV = {
	FABRIKA_IAM_ISSUER: ISSUER,
	FABRIKA_IAM_APP_ID: APP_ID,
	FABRIKA_CONTRACT_DIGEST: contractDigest(artifact),
	FABRIKA_PROXY_SECRET: PROXY_SECRET,
}

const grant = (action: string): PermissionEntry => ({ action, scope: null, source: 'grant' })

/** What a test changes of a token IAM would mint: its issuer, its audience, or when it expires (seconds from now). */
interface Minted {
	readonly iss?: string
	readonly app?: string
	readonly expiresIn?: number
}

async function signed(
	subject: string,
	perms: PermissionEntry[],
	kind: { readonly type: 'user' } | { readonly type: 'app'; readonly workload: string },
	minted: Minted = {},
) {
	const now = Math.floor(Date.now() / 1000)
	const expiresAt = now + (minted.expiresIn ?? 300)
	const claims = buildAccessClaims({
		iss: minted.iss ?? ISSUER,
		app: minted.app ?? APP_ID,
		subject,
		...kind,
		label: kind.type === 'user' ? 'ada@catalog.test' : null,
		...(kind.type === 'user' ? { email: 'ada@catalog.test' } : {}),
		permissions: perms,
		issuedAt: Math.min(now - 10, expiresAt - 60),
		expiresAt,
	})
	return new SignJWT({ ...accessTokenPayload(claims, 'entries') }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).sign((await signingKeys).privateKey)
}

/** The decision the proxy names for `method` and `path`: the endpoint its table selects, with that endpoint's digest. */
function decisionFor(method: string, path: string): string {
	const plan = planEndpoint(compileEndpointTable(artifact), method, path)
	if (plan.outcome !== 'endpoint') throw new Error(`no endpoint serves ${method} ${path}`)
	return formatEndpointHeader(plan.endpoint.id, endpointDigest(artifact, plan.endpoint))
}

interface Hop {
	readonly method?: 'GET' | 'POST'
	readonly decision?: string | null
	readonly secret?: string | null
	readonly token?: string
	readonly contentType?: string
	readonly fetchSite?: string
}

/** A request as the proxy forwards it: its secret, the endpoint it decided and the token, unless a test leaves one out. */
function forwarded(path: string, hop: Hop = {}): Request {
	const method = hop.method ?? 'POST'
	const headers = new Headers({ 'Sec-Fetch-Site': hop.fetchSite ?? 'same-origin' })
	const decision = hop.decision === undefined ? decisionFor(method, path) : hop.decision
	if (decision !== null) headers.set(ENDPOINT_HEADER, decision)
	const secret = hop.secret === undefined ? PROXY_SECRET : hop.secret
	if (secret !== null) headers.set(PROXY_SECRET_HEADER, secret)
	if (hop.token !== undefined) headers.set(PROXY_TOKEN_HEADER, hop.token)
	if (method === 'POST') headers.set('Content-Type', hop.contentType ?? 'application/json')
	return new Request(`http://catalog.internal${path}`, { method, headers, ...(method === 'POST' ? { body: '{"sku":"a-1"}' } : {}) })
}

async function refusal(answer: Promise<ForeignAdmission | Response>): Promise<{ readonly status: number; readonly body: unknown }> {
	const response = await answer
	if (!(response instanceof Response)) throw new Error(`admitted '${response.endpoint}'`)
	return { status: response.status, body: await response.json() }
}

async function admitted(answer: Promise<ForeignAdmission | Response>): Promise<ForeignAdmission> {
	const response = await answer
	if (response instanceof Response) throw new Error(`refused with ${response.status}: ${await response.text()}`)
	return response
}

describe('foreignHost starts', () => {
	test('only with the approved contract: a digest mismatch refuses the start', () => {
		expect(() => foreignHost(contract, { ...ENV, FABRIKA_CONTRACT_DIGEST: `sha256:${'0'.repeat(64)}` })).toThrow(
			'this build is not the contract the deploy was approved with',
		)
	})

	test('with every framework variable, each one missing named in one error, never the secret', () => {
		let thrown: unknown
		try {
			foreignHost(contract, { FABRIKA_PROXY_SECRET: 'tiny-s3cret' })
		} catch (error) {
			thrown = error
		}
		expect(thrown).toBeInstanceOf(ForeignHostError)
		const problems = thrown instanceof ForeignHostError ? thrown.problems : []
		expect(problems).toEqual([
			'FABRIKA_IAM_APP_ID is not set; it is the audience every token must carry, <app>@<env>',
			'FABRIKA_IAM_ISSUER is not set; the platform writes it into every deploy',
			'FABRIKA_PROXY_SECRET is shorter than 32 characters',
			'FABRIKA_CONTRACT_DIGEST is not set; it is the digest of the contract the deploy was approved with',
		])
		expect(String(thrown)).not.toContain('tiny-s3cret')
	})

	test('only for a contract that owns its database', () => {
		const unowned = {
			...contract,
			vocabulary: {
				app: contract.vocabulary.app,
				dimensions: contract.vocabulary.dimensions,
				actions: contract.vocabulary.actions,
				roles: contract.vocabulary.roles,
			},
		}
		expect(() => foreignHost(unowned, { ...ENV, FABRIKA_CONTRACT_DIGEST: contractDigest(compileContract(unowned, {})) })).toThrow(
			"the contract does not declare database: 'owned'",
		)
	})
})

describe('host.admit answers what the framework answers', () => {
	const host = foreignHost(contract, ENV)

	test('503 without the endpoint decision, and on a wrong endpoint digest', async () => {
		const token = await signed('user-1', [grant('catalog.product.read')], { type: 'user' })
		expect((await refusal(host.admit(forwarded('/api/products.get', { decision: null, token })))).status).toBe(503)
		const wrong = formatEndpointHeader('api.products.get', `sha256:${'1'.repeat(64)}`)
		expect(await refusal(host.admit(forwarded('/api/products.get', { decision: wrong, token })))).toEqual({
			status: 503,
			body: { error: { type: 'unavailable', message: 'Service unavailable' } },
		})
	})

	test('503 on a valid decision for another route', async () => {
		const token = await signed('user-1', [grant('catalog.product.write')], { type: 'user' })
		const other = decisionFor('POST', '/api/products.get')
		expect((await refusal(host.admit(forwarded('/api/products.rename', { decision: other, token })))).status).toBe(503)
	})

	test('403 without the proxy secret or with another one, before the path is even looked up', async () => {
		expect((await refusal(host.admit(forwarded('/api/products.get', { secret: null })))).status).toBe(403)
		expect((await refusal(host.admit(forwarded('/nowhere', { secret: `${PROXY_SECRET}-other`, decision: null })))).status).toBe(403)
	})

	test('a direct probe of the health endpoint is admitted without either header, anonymously', async () => {
		const probe = await admitted(host.admit(forwarded('/health', { method: 'GET', decision: null, secret: null })))
		expect([probe.endpoint, probe.principal]).toEqual(['health', null])
	})

	test('404 where no endpoint serves the method and path', async () => {
		expect((await refusal(host.admit(forwarded('/api/products.unknown', { decision: null })))).status).toBe(404)
	})

	test('401 without a token, and on a token that does not verify', async () => {
		expect((await refusal(host.admit(forwarded('/api/products.get')))).status).toBe(401)
		const foreign = await signed('user-1', [grant('catalog.product.read')], { type: 'user' })
		const tampered = `${foreign.slice(0, -4)}AAAA`
		expect((await refusal(host.admit(forwarded('/api/products.get', { token: tampered })))).status).toBe(401)
	})

	test('403 on a caller the endpoint does not admit, or a permission the caller lacks; 400 on a refused content type', async () => {
		const shop = await signed('app-shop', [grant('catalog.product.read')], { type: 'app', workload: 'shop' })
		expect((await refusal(host.admit(forwarded('/api/products.get', { token: shop })))).status).toBe(403)
		const reader = await signed('user-1', [grant('catalog.product.read')], { type: 'user' })
		expect((await refusal(host.admit(forwarded('/api/products.rename', { token: reader })))).status).toBe(403)
		expect((await refusal(host.admit(forwarded('/api/products.get', { token: reader, contentType: 'text/plain' })))).status).toBe(400)
	})

	test('401 on a token of another issuer, of another audience, or expired', async () => {
		const read = [grant('catalog.product.read')]
		for (
			const minted of [
				{ iss: 'https://iam.elsewhere.test' },
				{ app: 'catalog@stage' },
				{ expiresIn: -120 },
			]
		) {
			const token = await signed('user-1', read, { type: 'user' }, minted)
			expect({ minted, status: (await refusal(host.admit(forwarded('/api/products.get', { token })))).status }).toEqual({ minted, status: 401 })
		}
	})

	test('403 on a session request another site sends', async () => {
		const token = await signed('user-1', [grant('catalog.product.read')], { type: 'user' })
		expect((await refusal(host.admit(forwarded('/api/products.get', { token, fetchSite: 'cross-site' })))).status).toBe(403)
	})

	test('403 on either export route for a person, or an application the export does not list, holding the permission', async () => {
		const read = [grant('catalog.product.read')]
		const callers = [
			await signed('user-1', read, { type: 'user' }),
			await signed('app-warehouse', read, { type: 'app', workload: 'warehouse' }),
		]
		for (const path of ['/__fabrika/connect/products.v1.get', '/__fabrika/connect/products.v1']) {
			for (const token of callers) {
				expect({ path, status: (await refusal(host.admit(forwarded(path, { token })))).status }).toEqual({ path, status: 403 })
			}
		}
	})

	test('503 when IAM publishes no key set', async () => {
		const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('down', { status: 502 }) })
		const offline = foreignHost(contract, { ...ENV, FABRIKA_IAM_ISSUER: `http://127.0.0.1:${closed.port}` })
		const token = await signed('user-1', [grant('catalog.product.read')], { type: 'user' })
		expect((await refusal(offline.admit(forwarded('/api/products.get', { token })))).status).toBe(503)
		await closed.stop(true)
	})

	test("a person's request is admitted with the token's subject, permissions and caller kind", async () => {
		const perms = [grant('catalog.product.read')]
		const request = await admitted(host.admit(forwarded('/api/products.get', { token: await signed('user-1', perms, { type: 'user' }) })))
		expect(request.endpoint).toBe('api.products.get')
		expect(request.row.method).toBe('POST')
		expect(request.principal).toEqual({ sub: 'user-1', perms, caller: 'human' })
	})

	test('a consumer reads the export: its description and its procedure, in the { result } envelope', async () => {
		const token = await signed('app-shop', [grant('catalog.product.read')], { type: 'app', workload: 'shop' })
		const call = await admitted(host.admit(forwarded('/__fabrika/connect/products.v1.get', { token })))
		expect([call.endpoint, call.principal?.caller]).toEqual(['products.v1.get', 'app:shop'])
		const described = await admitted(host.admit(forwarded('/__fabrika/connect/products.v1', { token, contentType: 'application/json' })))
		expect(described.endpoint).toBe('products.v1')
		const description: unknown = await host.exportDescription('products').json()
		expect(description).toMatchObject({ result: { app: 'catalog', export: 'products', version: 1, procedures: { get: {} } } })
		const answer = host.connectorAnswer({ sku: 'a-1', name: 'Anvil', price: 12 })
		expect([answer.status, await answer.json()]).toEqual([200, { result: { sku: 'a-1', name: 'Anvil', price: 12 } }])
	})
})
