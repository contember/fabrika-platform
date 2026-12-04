/**
 * Where a request came from, on the rows it writes (`src/client-address.ts`): the Bun root stores the address the
 * platform proxy wrote in `X-Fabrika-Client-Ip` only where the provider names that header and only beside the proxy's
 * secret, and never a forwarding header a caller writes. The user agent is the caller's own word, bounded.
 */

import { CLIENT_ADDRESS_HEADER, PROXY_SECRET_HEADER } from '@fabrika/auth-core'
import { unusedDatabase } from '@fabrika/platform/testing'
import { describe, expect, test } from 'bun:test'
import { MAX_USER_AGENT_LENGTH, readRequestClient } from '../client-address'
import type { Env, RequestContext } from '../env'
import { prop } from '../json'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { clientAddressHeader } from '../node/runtime'
import { createFetchHandler } from '../node/server'
import { PasswordHashing } from '../password-crypto'
import { resolveUserPrincipal } from '../resolve'
import { createHarness, type Harness, seedGrant, seedUser, TEST_SIGNING_KEYS } from './helpers/harness'

const ISSUER = 'https://iam.example.test'
const PROXY_SECRET = 'installation-proxy-secret-0123456789abcdef'
const PASSWORD = 'a valid long password for the client test'
const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) Test/1.0'

class TestContext implements RequestContext {
	readonly pending: Promise<unknown>[] = []
	readonly waitUntil = (promise: Promise<unknown>): void => {
		this.pending.push(promise)
	}
}

function env(h: Harness): Env {
	return {
		DB: unusedDatabase,
		REPOSITORIES: h.repositories,
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ENVIRONMENT: 'stage',
		OIDC_ENABLED: 'false',
		PASSWORD_ENABLED: 'true',
		PASSWORD_HASHING: BUN_PASSWORD_HASHING,
		ISSUER,
		FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
		FABRIKA_IAM_PROVISIONING_KEY: '',
	}
}

/** The Bun root as a provider composes it: AWS names the proxy's header, Zerops names none. */
function bunRoot(h: Harness, ctx: RequestContext, header: string | undefined): (request: Request) => Promise<Response> {
	return createFetchHandler({
		env: env(h),
		ctx,
		config: { port: 0, rpcKey: '', proxyKey: '', proxySecret: PROXY_SECRET, clientAddressHeader: header, auditExport: null },
		shutdown: () => Promise.resolve(),
	})
}

function login(email: string, password: string, headers: Record<string, string>): Request {
	return new Request(`${ISSUER}/auth/login`, {
		method: 'POST',
		headers: {
			Origin: ISSUER,
			'Sec-Fetch-Site': 'same-origin',
			'Content-Type': 'application/x-www-form-urlencoded',
			...headers,
		},
		body: new URLSearchParams({ email, password }),
	})
}

/** What the platform proxy sends after a client forged `X-Forwarded-For`: its own address header and its secret. */
const PROXIED = {
	[PROXY_SECRET_HEADER]: PROXY_SECRET,
	[CLIENT_ADDRESS_HEADER]: '198.51.100.23',
	'X-Forwarded-For': '203.0.113.99, 198.51.100.23',
	'User-Agent': BROWSER,
}

async function seedPasswordUser(h: Harness, email: string): Promise<string> {
	const { id } = await h.repositories.principals.createUser(email, email)
	await h.repositories.passwords.upsertCredential(id, await new PasswordHashing(BUN_PASSWORD_HASHING).hash(PASSWORD))
	return id
}

function authLog(h: Harness): { decision: string; reason: string | null; client_ip: string | null; user_agent: string | null }[] {
	return h.sqlite
		.query<{ decision: string; reason: string | null; client_ip: string | null; user_agent: string | null }, []>(
			'SELECT decision, reason, client_ip, user_agent FROM auth_log ORDER BY id',
		)
		.all()
}

describe('a sign-in records where it came from', () => {
	test("the proxy's address, never the forwarded one a caller wrote, on an accepted and a refused sign-in", async () => {
		const h = createHarness()
		const ctx = new TestContext()
		const handle = bunRoot(h, ctx, CLIENT_ADDRESS_HEADER)
		await seedPasswordUser(h, 'person@example.test')

		const accepted = await handle(login('person@example.test', PASSWORD, PROXIED))
		const refused = await handle(login('person@example.test', 'a wrong but long password', PROXIED))
		await Promise.all(ctx.pending)

		expect(accepted.status).toBe(302)
		expect(refused.status).toBe(401)
		expect(authLog(h)).toEqual([
			{ decision: 'allow', reason: 'password_login', client_ip: '198.51.100.23', user_agent: BROWSER },
			{ decision: 'deny', reason: 'password_invalid', client_ip: '198.51.100.23', user_agent: BROWSER },
		])
	})

	test('a request without the proxy secret is attributed to no address, whatever it claims', async () => {
		const h = createHarness()
		const ctx = new TestContext()
		const { [PROXY_SECRET_HEADER]: _secret, ...unproven } = PROXIED
		await bunRoot(h, ctx, CLIENT_ADDRESS_HEADER)(login('nobody@example.test', 'a wrong but long password', unproven))
		await Promise.all(ctx.pending)

		expect(authLog(h)).toEqual([{ decision: 'deny', reason: 'password_invalid', client_ip: null, user_agent: BROWSER }])
	})

	test('a composition that names no header (Zerops) stores no address', async () => {
		const h = createHarness()
		const ctx = new TestContext()
		await bunRoot(h, ctx, undefined)(login('nobody@example.test', 'a wrong but long password', PROXIED))
		await Promise.all(ctx.pending)

		expect(authLog(h)).toEqual([{ decision: 'deny', reason: 'password_invalid', client_ip: null, user_agent: BROWSER }])
	})

	test('an IPv6 client is stored whole, not as the /64 its bucket counts', async () => {
		const h = createHarness()
		const ctx = new TestContext()
		const headers = { ...PROXIED, [CLIENT_ADDRESS_HEADER]: '2001:DB8:1:2:0:0:0:7' }
		await bunRoot(h, ctx, CLIENT_ADDRESS_HEADER)(login('nobody@example.test', 'a wrong but long password', headers))
		await Promise.all(ctx.pending)

		expect(authLog(h)[0]?.client_ip).toBe('2001:db8:1:2::7')
	})

	test('a sign-out records the address too', async () => {
		const h = createHarness()
		const ctx = new TestContext()
		const handle = bunRoot(h, ctx, CLIENT_ADDRESS_HEADER)
		await seedPasswordUser(h, 'person@example.test')
		const accepted = await handle(login('person@example.test', PASSWORD, PROXIED))
		const cookie = (accepted.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

		const out = await handle(
			new Request(`${ISSUER}/auth/logout`, { method: 'POST', headers: { Origin: ISSUER, 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, ...PROXIED } }),
		)
		await Promise.all(ctx.pending)

		expect(out.status).toBe(302)
		const logout = h.sqlite.query<{ client_ip: string | null }, []>("SELECT client_ip FROM auth_log WHERE kind = 'logout'").all()
		expect(logout).toEqual([{ client_ip: '198.51.100.23' }])
	})

	test('the account a first sign-in creates records where that sign-in came from', async () => {
		const h = createHarness()
		const client = { ip: '198.51.100.23', userAgent: BROWSER }
		const resolved = await resolveUserPrincipal(h.repositories.principals, 'sub-first', 'first@example.test', 'req-first', client)
		expect(resolved.ok).toBe(true)
		const rows = h.sqlite
			.query<{ client_ip: string | null; user_agent: string | null }, []>(
				"SELECT client_ip, user_agent FROM audit_events WHERE action = 'iam.principal.create'",
			)
			.all()
		expect(rows).toEqual([{ client_ip: '198.51.100.23', user_agent: BROWSER }])
	})
})

describe('an administrator request records where it came from', () => {
	test('the access row and the change it makes carry the address, and audit.list answers it', async () => {
		const h = createHarness()
		const ctx = new TestContext()
		const handle = bunRoot(h, ctx, CLIENT_ADDRESS_HEADER)
		const admin = seedUser(h.sqlite, { sub: 'sub-admin', email: 'admin@example.test' })
		seedGrant(h.sqlite, admin, 'admin', null)
		const bearer = await h.adminToken(admin, { issuer: ISSUER })
		const rpc = (method: string, input: unknown) =>
			handle(
				new Request(`${ISSUER}/admin/rpc`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}`, ...PROXIED },
					body: JSON.stringify({ method, input }),
				}),
			)

		const invited = await rpc('principals.invite', { email: 'invited@example.test' })
		expect(invited.status).toBe(200)
		const listed = await rpc('audit.list', { limit: 50 })
		await Promise.all(ctx.pending)

		const rows = h.sqlite
			.query<{ action: string; client_ip: string | null; user_agent: string | null }, []>(
				"SELECT action, client_ip, user_agent FROM audit_events WHERE action IN ('iam.admin.access', 'iam.principal.invite') ORDER BY id",
			)
			.all()
		expect(rows.map((row) => row.action)).toContain('iam.principal.invite')
		for (const row of rows) {
			expect(row).toMatchObject({ client_ip: '198.51.100.23', user_agent: BROWSER })
		}
		const items = prop(prop(await listed.json(), 'result'), 'items')
		expect(Array.isArray(items) && items.length > 0).toBe(true)
		for (const item of Array.isArray(items) ? items : []) {
			expect(prop(item, 'clientIp')).toBe('198.51.100.23')
			expect(prop(item, 'userAgent')).toBe(BROWSER)
		}
	})
})

describe('the client a request names', () => {
	test('the user agent loses control characters and is bounded', () => {
		const request = new Request(ISSUER, { headers: { 'User-Agent': `agent\u0001 ${'x'.repeat(MAX_USER_AGENT_LENGTH * 2)}` } })
		const { userAgent } = readRequestClient(request, undefined, false)
		expect(userAgent?.startsWith('agent x')).toBe(true)
		expect(userAgent).toHaveLength(MAX_USER_AGENT_LENGTH)
		expect(readRequestClient(new Request(ISSUER), undefined, false)).toEqual({ ip: null, userAgent: null })
	})

	test('the Bun root accepts only the platform proxy header, or none, and the header only beside the proxy secret', () => {
		expect(clientAddressHeader(undefined, PROXY_SECRET)).toBeUndefined()
		expect(clientAddressHeader(' ', PROXY_SECRET)).toBeUndefined()
		expect(clientAddressHeader(undefined, '')).toBeUndefined()
		expect(clientAddressHeader('x-fabrika-client-ip', PROXY_SECRET)).toBe(CLIENT_ADDRESS_HEADER)
		expect(() => clientAddressHeader('X-Forwarded-For', PROXY_SECRET)).toThrow(/only X-Fabrika-Client-Ip or none/)
		expect(() => clientAddressHeader(CLIENT_ADDRESS_HEADER, '')).toThrow(/FABRIKA_INSTALLATION_PROXY_SECRET_IAM/)
	})
})
