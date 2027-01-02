import { SESSION_COOKIE } from '@fabrika/auth-core'
import type { EmailMessage, EmailSender } from '@fabrika/email'
import { builtinEmailProviders } from '@fabrika/email/providers'
import type { PasswordActionDelivery } from '@fabrika/iam-contract'
import { unusedDatabase } from '@fabrika/platform/testing'
import { describe, expect, test } from 'bun:test'
import { type AdminContext, AdminUseCaseError, adminUseCases } from '../admin/handlers'
import { createIamApp } from '../app'
import { INSTALLATION_PRESENTATION } from '../app-presentation'
import type { Env } from '../env'
import { prop } from '../json'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { FIRST_ENROLLMENT_TTL_SECONDS, issuePasswordAction } from '../password-service'
import { hashToken } from '../secret'
import type { Services } from '../services'
import { mintToken } from '../tokens'
import { CONSOLE_APP, createHarness, type Harness, seedGrant, seedService, seedUser, TEST_SIGNING_ENV, TEST_SIGNING_KEYS } from './helpers/harness'

const ORIGIN = 'https://iam.example.com'
const APP = 'crm'
const APP_ORIGIN = 'https://crm.example.test'
const exec = { waitUntil() {} }

interface EnvOptions {
	oidc?: boolean
	password?: boolean
	provisioningKey?: string
	email?: boolean
	bootstrapAdmins?: string[]
}

function env(h: Harness, options: EnvOptions = {}): Env {
	return {
		DB: unusedDatabase,
		REPOSITORIES: h.repositories,
		PASSWORD_HASHING: BUN_PASSWORD_HASHING,
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: JSON.stringify(options.bootstrapAdmins ?? []),
		ENVIRONMENT: 'stage',
		OIDC_ENABLED: String(options.oidc ?? true),
		PASSWORD_ENABLED: String(options.password ?? true),
		EMAIL_CONFIG: options.email === true
			? { FABRIKA_EMAIL_PROVIDER: 'resend', FABRIKA_EMAIL_FROM: 'auth@example.com', FABRIKA_EMAIL_RESEND_API_KEY: 're_test_key' }
			: {},
		EMAIL_PROVIDERS: builtinEmailProviders,
		ISSUER: ORIGIN,
		FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
		FABRIKA_IAM_PROVISIONING_KEY: options.provisioningKey ?? '',
		OIDC_ISSUER: 'https://idp.test',
		OIDC_CLIENT_ID: 'client',
		OIDC_CLIENT_SECRET: 'secret',
		OIDC_SCOPES: '',
		OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
	}
}

function rpcRequest(method: string, input: unknown, options: { bearer?: string } = {}): Request {
	const headers = new Headers({ 'content-type': 'application/json' })
	if (options.bearer !== undefined) headers.set('authorization', `Bearer ${options.bearer}`)
	return new Request(`${ORIGIN}/admin/rpc`, { method: 'POST', headers, body: JSON.stringify({ method, input }) })
}

function actionToken(url: string): string | null {
	return new URLSearchParams(new URL(url).hash.slice(1)).get('token')
}

function cookieValue(response: Response, name: string): string | null {
	for (const header of response.headers.getSetCookie()) {
		if (!header.startsWith(`${name}=`)) continue
		return header.slice(name.length + 1).split(';')[0] ?? null
	}
	return null
}

function call(
	h: Harness,
	method: string,
	input: unknown,
	options: { bearer?: string; env?: EnvOptions } = {},
): Promise<Response> {
	return createIamApp().fetch(rpcRequest(method, input, options), env(h, options.env), exec)
}

async function admin(h: Harness): Promise<{ id: string; bearer: string }> {
	const id = seedUser(h.sqlite, { sub: 'sub-admin', email: 'admin@example.com' })
	seedGrant(h.sqlite, id, 'admin', null)
	return { id, bearer: await h.adminToken(id, { issuer: ORIGIN }) }
}

function passwordServices(h: Harness, email: EmailSender | null = null, oidc: boolean = true): Services {
	return h.makeServices({ authentication: { oidc, password: true }, email, issuer: ORIGIN })
}

function directContext(
	h: Harness,
	services: Services,
	adminId: string,
	administration: AdminContext['administration'] = { kind: 'installation' },
): AdminContext {
	return {
		services,
		request: new Request(`${ORIGIN}/admin/rpc`, { method: 'POST' }),
		url: new URL(`${ORIGIN}/admin/rpc`),
		admin: { id: adminId, type: 'user', label: 'Admin', permissions: [{ action: 'iam.admin', scope: null, source: 'grant' }], session: true },
		administration,
		app: 'fabrika-iam',
		requestId: 'request-password-admin',
		client: { ip: null, userAgent: null },
		ctx: exec,
	}
}

function storedActionApps(h: Harness, principalId: string): (string | null)[] {
	return h.sqlite.query<{ app: string | null }, [string]>('SELECT app FROM password_action_tokens WHERE principal_id = ? ORDER BY created_at, id')
		.all(principalId)
		.map((row) => row.app)
}

async function failureOf(run: () => Promise<unknown>): Promise<{ status: number; message: string }> {
	try {
		await run()
	} catch (cause) {
		if (cause instanceof AdminUseCaseError) return { status: cause.httpStatus, message: cause.message }
		throw cause
	}
	throw new Error('expected an admin use-case failure')
}

function storedPassword() {
	return {
		algorithm: 'test-password-hash',
		parameters: '{}',
		salt: 'test-salt',
		passwordHash: 'test-derived-value',
	}
}

describe('password administration RPC', () => {
	test('requires the existing global admin permission', async () => {
		const h = createHarness()
		const user = seedUser(h.sqlite, { sub: null, email: 'user@example.com' })

		const response = await call(h, 'passwords.issueEnrollment', { principalId: user })

		expect(response.status).toBe(401)
		expect(prop(prop(await response.json(), 'error'), 'type')).toBe('auth')
	})

	test('provisioning bearer can invite the first user and issue a manual enrollment link', async () => {
		const h = createHarness()
		const key = 'px_provisioning-password-bootstrap'
		const options = { bearer: key, env: { provisioningKey: key } }
		const invite = await call(h, 'principals.invite', { email: 'first-admin@example.com' }, options)
		const principalId = prop(prop(await invite.json(), 'result'), 'id')
		if (typeof principalId !== 'string') throw new Error('expected principal id')

		const enrollmentIssue = await call(h, 'passwords.issueEnrollment', { principalId: principalId }, options)
		const result = prop(await enrollmentIssue.json(), 'result')

		expect(invite.status).toBe(200)
		expect(enrollmentIssue.status).toBe(200)
		expect(prop(result, 'delivery')).toBe('manual')
		const actionUrl = prop(result, 'url')
		expect(actionUrl).toStartWith(`${ORIGIN}/auth/password/enroll#token=`)
		if (typeof actionUrl !== 'string') throw new Error('expected action URL')
		const plaintextToken = actionToken(actionUrl)
		if (plaintextToken === null) throw new Error('expected action token')
		expect((await h.repositories.passwords.getAccount(principalId))?.state).toBe('pending')
		const stored = h.sqlite.query<{ token_hash: string }, [string]>(
			'SELECT token_hash FROM password_action_tokens WHERE principal_id = ?',
		).get(principalId)
		expect(stored?.token_hash).not.toBe(plaintextToken)
		const audit = h.sqlite.query<{ metadata: string | null }, []>(
			"SELECT metadata FROM audit_events WHERE action = 'iam.password.enrollment.issue'",
		).get()
		expect(audit?.metadata).toBe('{"delivery":"manual"}')
		expect(JSON.stringify(audit)).not.toContain(plaintextToken)

		const enrollment = await createIamApp().fetch(
			new Request(`${ORIGIN}/auth/password/enroll`, {
				method: 'POST',
				headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ token: plaintextToken, password: 'a secure first administrator password' }),
			}),
			env(h, { oidc: false, password: true, bootstrapAdmins: [' First-Admin@Example.com '] }),
			exec,
		)
		const session = cookieValue(enrollment, SESSION_COOKIE)
		if (session === null) throw new Error('expected enrollment session')
		// The console reaches IAM admin with the token the proxy mints from that session.
		const services = h.makeServices({ environment: 'stage', issuer: ORIGIN, authentication: { oidc: false, password: true } })
		const minted = await mintToken(services, TEST_SIGNING_ENV, { app: CONSOLE_APP, session, requestId: 'r1' })
		if (!minted.result.ok) throw new Error(`console token mint failed: ${minted.result.reason}`)
		const me = await call(h, 'me', null, { bearer: minted.result.token, env: { bootstrapAdmins: [' First-Admin@Example.com '] } })
		expect(me.status).toBe(200)
		expect(prop(prop(await me.json(), 'result'), 'id')).toBe(principalId)
	})

	test('rejects case-variant admin invites, including concurrent attempts', async () => {
		const h = createHarness()
		const { bearer } = await admin(h)
		const [first, second] = await Promise.all([
			call(h, 'principals.invite', { email: 'Alice@example.com' }, { bearer }),
			call(h, 'principals.invite', { email: 'alice@example.com' }, { bearer }),
		])

		expect([first.status, second.status].sort()).toEqual([200, 409])
		expect((await h.repositories.passwords.lookupActionUser('alice@example.com')).status).toBe('found')
	})

	test('shows global and per-user method states and keeps reissued enrollment pending', async () => {
		const h = createHarness()
		const { bearer } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'pending@example.com' })

		const before = await call(h, 'principals.get', { principalId: user }, { bearer })
		const beforeAuth = prop(prop(await before.json(), 'result'), 'authentication')
		expect(prop(prop(beforeAuth, 'oidc'), 'state')).toBe('unlinked')
		expect(prop(prop(beforeAuth, 'password'), 'state')).toBe('disabled')

		const first = await call(h, 'passwords.issueEnrollment', { principalId: user }, { bearer })
		const firstUrl = prop(prop(await first.json(), 'result'), 'url')
		const second = await call(h, 'passwords.issueEnrollment', { principalId: user }, { bearer })
		const secondUrl = prop(prop(await second.json(), 'result'), 'url')

		expect(first.status).toBe(200)
		expect(second.status).toBe(200)
		expect(secondUrl).not.toBe(firstUrl)
		expect((await h.repositories.passwords.getAccount(user))?.state).toBe('pending')
		const after = await call(h, 'principals.get', { principalId: user }, { bearer })
		expect(prop(prop(prop(prop(await after.json(), 'result'), 'authentication'), 'password'), 'state')).toBe('pending')
		const tokens = h.sqlite.query<{ consumed_at: number | null }, [string]>(
			'SELECT consumed_at FROM password_action_tokens WHERE principal_id = ? ORDER BY created_at, id',
		).all(user)
		expect(tokens).toHaveLength(2)
		expect(tokens.filter((token) => token.consumed_at === null)).toHaveLength(1)
	})

	test('reports globally unavailable OIDC without linking or changing the stored identity', async () => {
		const h = createHarness()
		const { bearer } = await admin(h)
		const user = seedUser(h.sqlite, { sub: 'idp-subject', email: 'linked@example.com' })

		const response = await call(h, 'principals.get', { principalId: user }, { bearer, env: { oidc: false } })
		const result = prop(await response.json(), 'result')

		expect(prop(prop(prop(result, 'authentication'), 'oidc'), 'state')).toBe('unavailable')
		expect(prop(result, 'externalId')).toBe('idp-subject')
	})

	test('rejects service principals and reset before password enrollment completes', async () => {
		const h = createHarness()
		const { bearer } = await admin(h)
		const service = seedService(h.sqlite, { commonName: 'worker' })
		const user = seedUser(h.sqlite, { sub: null, email: 'not-enabled@example.com' })

		const serviceResponse = await call(h, 'passwords.issueEnrollment', { principalId: service }, { bearer })
		const resetResponse = await call(h, 'passwords.issueReset', { principalId: user }, { bearer })

		expect(serviceResponse.status).toBe(400)
		expect(resetResponse.status).toBe(409)
	})

	test('returns email delivery without a URL through the typed RPC', async () => {
		const h = createHarness()
		const { bearer } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'rpc-mail@example.com' })
		const originalFetch = globalThis.fetch
		let requestBody = ''
		globalThis.fetch = Object.assign(
			async (...args: Parameters<typeof fetch>) => {
				const init = args[1]
				requestBody = typeof init?.body === 'string' ? init.body : ''
				return Response.json({ id: 'email-message-id' })
			},
			{ preconnect: originalFetch.preconnect },
		)
		let response: Response
		try {
			response = await call(h, 'passwords.issueEnrollment', { principalId: user }, { bearer, env: { email: true } })
		} finally {
			globalThis.fetch = originalFetch
		}
		const result = prop(await response.json(), 'result')

		expect(response.status).toBe(200)
		expect(prop(result, 'delivery')).toBe('email')
		expect(prop(result, 'email')).toBe('rpc-mail@example.com')
		expect(prop(result, 'url')).toBeUndefined()
		expect(requestBody).toContain('/auth/password/enroll#token=')
	})

	test('maps failed email delivery to an opaque typed RPC error', async () => {
		const h = createHarness()
		const { bearer } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'rpc-failure@example.com' })
		const originalFetch = globalThis.fetch
		const originalError = console.error
		const logs: unknown[][] = []
		globalThis.fetch = Object.assign(
			async (..._args: Parameters<typeof fetch>) => Response.json({ name: 'internal_error', message: 'private provider body' }, { status: 500 }),
			{ preconnect: originalFetch.preconnect },
		)
		console.error = (...args: unknown[]) => {
			logs.push(args)
		}
		let response: Response
		try {
			response = await call(h, 'passwords.issueEnrollment', { principalId: user }, { bearer, env: { email: true } })
		} finally {
			globalThis.fetch = originalFetch
			console.error = originalError
		}

		expect(response.status).toBe(500)
		expect(prop(prop(await response.json(), 'error'), 'message')).toBe('internal error')
		expect(logs).toEqual([['Password action email delivery failed']])
	})
})

describe('password administration delivery and audit', () => {
	test('sends enrollment email without returning its URL and audits no secret material', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'mail-user@example.com' })
		const messages: EmailMessage[] = []
		const sender: EmailSender = {
			capabilities: { idempotent: true, confirmation: 'sync', maxBatch: 1 },
			async send(message) {
				messages.push(message)
				return { status: 'accepted', provider: 'test', messageId: 'message-1' }
			},
		}
		const c = directContext(h, passwordServices(h, sender), adminId)

		const result = await adminUseCases.issuePasswordEnrollment(c, { principalId: user })

		expect(result).toEqual({ delivery: 'email', email: 'mail-user@example.com', expiresAt: expect.any(Number) })
		expect(JSON.stringify(result)).not.toContain('token=')
		expect(messages).toHaveLength(1)
		expect(messages[0]?.to).toBe('mail-user@example.com')
		expect(messages[0]?.text).toContain('/auth/password/enroll#token=')
		const audit = h.sqlite.query<{ action: string; diff: string | null; metadata: string | null }, []>(
			"SELECT action, diff, metadata FROM audit_events WHERE action = 'iam.password.enrollment.issue'",
		).get()
		expect(audit?.metadata).toBe('{"delivery":"email"}')
		expect(JSON.stringify(audit)).not.toContain('token=')
		expect(JSON.stringify(audit)).not.toContain('test-derived-value')
	})

	test('a link an approval request asks for is mailed or refused, never answered, and its record names the request', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'asked@example.com' })
		const approvalRequest = { id: 'request-1', requester: { id: 'agent', label: 'agent' } }
		const manual = directContext(h, passwordServices(h, null), adminId)
		expect(await failureOf(() => adminUseCases.issuePasswordEnrollment(manual, { principalId: user, approvalRequest }))).toEqual({
			status: 409,
			message: 'no email sender is configured, so the link cannot be mailed',
		})
		expect(storedActionApps(h, user)).toEqual([])
		expect(await h.repositories.passwords.getAccount(user)).toBeNull()
		const sender: EmailSender = {
			capabilities: { idempotent: true, confirmation: 'sync', maxBatch: 1 },
			send: () => Promise.resolve({ status: 'accepted', provider: 'test', messageId: 'message-1' }),
		}
		const sent = await adminUseCases.issuePasswordEnrollment(directContext(h, passwordServices(h, sender), adminId), {
			principalId: user,
			approvalRequest,
		})
		expect(sent).toEqual({ delivery: 'email', email: 'asked@example.com', expiresAt: expect.any(Number) })
		const audit = h.sqlite.query<{ metadata: string }, []>("SELECT metadata FROM audit_events WHERE action = 'iam.password.enrollment.issue'").get()
		expect(JSON.parse(audit?.metadata ?? 'null')).toEqual({ delivery: 'email', approvalRequest })
	})

	test('returns an honest failure, leaves the action reissuable, and logs no sender error details', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'private-address@example.com' })
		const sender: EmailSender = {
			capabilities: { idempotent: true, confirmation: 'sync', maxBatch: 1 },
			send() {
				return Promise.reject(new Error('provider body with private-address@example.com and secret-token'))
			},
		}
		const c = directContext(h, passwordServices(h, sender), adminId)
		const logs: unknown[][] = []
		const originalError = console.error
		let failure: unknown
		console.error = (...args: unknown[]) => {
			logs.push(args)
		}
		try {
			await adminUseCases.issuePasswordEnrollment(c, { principalId: user })
		} catch (cause) {
			failure = cause
		} finally {
			console.error = originalError
		}

		expect(failure).toBeInstanceOf(AdminUseCaseError)
		if (!(failure instanceof AdminUseCaseError)) throw new Error('expected admin use-case failure')
		expect(failure.httpStatus).toBe(502)
		expect(logs).toEqual([['Password action email delivery failed']])
		expect(JSON.stringify(logs)).not.toContain('private-address@example.com')
		expect(JSON.stringify(logs)).not.toContain('secret-token')
		expect((await h.repositories.passwords.getAccount(user))?.state).toBe('pending')
		const token = h.sqlite.query<{ consumed_at: number | null }, [string]>(
			'SELECT consumed_at FROM password_action_tokens WHERE principal_id = ?',
		).get(user)
		expect(token?.consumed_at).toBeNull()
		const audit = h.sqlite.query<{ metadata: string | null }, []>(
			"SELECT metadata FROM audit_events WHERE action = 'iam.password.enrollment.issue'",
		).get()
		expect(audit?.metadata).toBe('{"delivery":"email"}')
		const failed = h.sqlite.query<{ n: number }, []>(
			"SELECT COUNT(*) AS n FROM audit_events WHERE action = 'iam.password.enrollment.delivery_failed'",
		).get()
		expect(failed?.n).toBe(1)
	})

	test('reset works only for enabled accounts', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: 'sub-reset', email: 'reset@example.com' })
		await h.repositories.passwords.upsertCredential(user, storedPassword())
		const c = directContext(h, passwordServices(h), adminId)

		const result = await adminUseCases.issuePasswordReset(c, { principalId: user })

		expect(result.delivery).toBe('manual')
		if (result.delivery !== 'manual') throw new Error('expected manual reset')
		expect(result.url).toStartWith(`${ORIGIN}/auth/password/reset#token=`)
	})

	test('an action without an application keeps none and names none in its link', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'no-app@example.com' })
		const c = directContext(h, passwordServices(h), adminId)

		const result = await adminUseCases.issuePasswordEnrollment(c, { principalId: user })

		if (result.delivery !== 'manual') throw new Error('expected manual enrollment')
		expect(result.url).toStartWith(`${ORIGIN}/auth/password/enroll#token=`)
		expect(storedActionApps(h, user)).toEqual([null])
	})

	test('an action for an application keeps it, names it in its link and lands on its registered origin', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'crm-person@example.com' })
		seedGrant(h.sqlite, user, 'viewer', null, APP)
		await h.repositories.handoff.setReturnOrigins(APP, [APP_ORIGIN])
		const c = directContext(h, passwordServices(h), adminId)

		const result = await adminUseCases.issuePasswordEnrollment(c, { principalId: user, app: APP })

		if (result.delivery !== 'manual') throw new Error('expected manual enrollment')
		expect(result.url).toStartWith(`${ORIGIN}/auth/password/enroll?app=${APP}#token=`)
		expect(storedActionApps(h, user)).toEqual([APP])
		const audit = h.sqlite.query<{ metadata: string | null }, []>(
			"SELECT metadata FROM audit_events WHERE action = 'iam.password.enrollment.issue'",
		).get()
		expect(audit?.metadata).toBe(`{"delivery":"manual","app":"${APP}"}`)

		const token = actionToken(result.url)
		if (token === null) throw new Error('expected action token')
		const complete = await createIamApp().fetch(
			new Request(`${ORIGIN}/auth/password/enroll?app=${APP}`, {
				method: 'POST',
				headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ token, password: 'a secure password for the application' }),
			}),
			env(h),
			exec,
		)
		expect(complete.status).toBe(302)
		expect(complete.headers.get('Location')).toBe(`${APP_ORIGIN}/`)
	})

	test('a reset for an application keeps it the same way', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'crm-reset@example.com' })
		await h.repositories.passwords.upsertCredential(user, storedPassword())
		seedGrant(h.sqlite, user, 'viewer', null, APP)
		await h.repositories.handoff.setReturnOrigins(APP, [APP_ORIGIN])
		const c = directContext(h, passwordServices(h), adminId)

		const result = await adminUseCases.issuePasswordReset(c, { principalId: user, app: APP })

		if (result.delivery !== 'manual') throw new Error('expected manual reset')
		expect(result.url).toStartWith(`${ORIGIN}/auth/password/reset?app=${APP}#token=`)
		expect(storedActionApps(h, user)).toEqual([APP])
	})

	test('an application without a registered origin is refused, and nothing is issued', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'no-origin@example.com' })
		seedGrant(h.sqlite, user, 'viewer', null, APP)
		const c = directContext(h, passwordServices(h), adminId)

		const failure = await failureOf(() => adminUseCases.issuePasswordEnrollment(c, { principalId: user, app: APP }))

		expect(failure).toEqual({ status: 409, message: 'application has no registered origin' })
		expect(storedActionApps(h, user)).toEqual([])
		expect((await h.repositories.passwords.getAccount(user))?.state ?? 'disabled').toBe('disabled')
	})

	test('a person without an active grant at the application is refused, a cross-app grant included', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		await h.repositories.handoff.setReturnOrigins(APP, [APP_ORIGIN])
		await h.repositories.handoff.setReturnOrigins('other-app', ['https://other.example.test'])
		const user = seedUser(h.sqlite, { sub: null, email: 'elsewhere@example.com' })
		seedGrant(h.sqlite, user, 'viewer', null, 'other-app')
		// A grant with no app is cross-app, which reaches only a platform audience, never an application's token.
		seedGrant(h.sqlite, user, 'viewer', null, null)
		const expired = seedGrant(h.sqlite, user, 'viewer', null, APP)
		h.sqlite.run('UPDATE grants SET expires_at = ? WHERE id = ?', [Math.floor(Date.now() / 1000) - 60, expired])
		const c = directContext(h, passwordServices(h), adminId)

		const failure = await failureOf(() => adminUseCases.issuePasswordEnrollment(c, { principalId: user, app: APP }))

		expect(failure).toEqual({ status: 409, message: 'principal holds no grant at the application' })
		expect(storedActionApps(h, user)).toEqual([])
	})

	test('a user administrator names only an application it administers, and learns nothing of any other', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		await h.repositories.handoff.setReturnOrigins(APP, [APP_ORIGIN])
		await h.repositories.handoff.setReturnOrigins('other-app', ['https://other.example.test'])
		const user = seedUser(h.sqlite, { sub: null, email: 'scoped-person@example.com' })
		seedGrant(h.sqlite, user, 'viewer', null, APP)
		const messages: EmailMessage[] = []
		const sender: EmailSender = {
			capabilities: { idempotent: true, confirmation: 'sync', maxBatch: 1 },
			async send(message) {
				messages.push(message)
				return { status: 'accepted', provider: 'test', messageId: `message-${messages.length}` }
			},
		}
		const c = directContext(h, passwordServices(h, sender), adminId, { kind: 'users', apps: [APP] })

		// A registered application outside the scope and an unknown id answer alike.
		for (const app of ['other-app', 'unknown-app']) {
			const failure = await failureOf(() => adminUseCases.issuePasswordEnrollment(c, { principalId: user, app }))
			expect(failure).toEqual({ status: 403, message: `'${app}' is outside the applications you administer` })
		}
		expect(storedActionApps(h, user)).toEqual([])
		expect(messages).toHaveLength(0)

		const result = await adminUseCases.issuePasswordEnrollment(c, { principalId: user, app: APP })

		expect(result).toEqual({ delivery: 'email', email: 'scoped-person@example.com', expiresAt: expect.any(Number) })
		expect(storedActionApps(h, user)).toEqual([APP])
		expect(messages[0]?.text).toContain(`/auth/password/enroll?app=${APP}#token=`)
	})

	test('an empty application id is a malformed request', async () => {
		const h = createHarness()
		const { bearer } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'empty-app@example.com' })

		const response = await call(h, 'passwords.issueEnrollment', { principalId: user, app: '' }, { bearer })

		expect(response.status).toBe(400)
		expect(storedActionApps(h, user)).toEqual([])
	})

	test('disable works for a soft-disabled user and revokes only password-origin sessions', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: 'sub-hybrid', email: 'hybrid@example.com', disabled: true })
		await h.repositories.passwords.upsertCredential(user, storedPassword())
		await h.repositories.passwords.issueActionToken({
			principalId: user,
			purpose: 'reset',
			tokenHash: 'reset-action-hash',
			issuedBy: adminId,
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
		})
		await h.signSession(user, { authenticationMethod: 'oidc', idpSub: 'sub-hybrid' })
		await h.repositories.sessions.createSession({
			tokenHash: 'password-session-hash',
			principalId: user,
			email: 'hybrid@example.com',
			authenticationMethod: 'password',
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
		})
		const c = directContext(h, passwordServices(h), adminId)

		await adminUseCases.disablePassword(c, { principalId: user })

		expect((await h.repositories.passwords.getAccount(user))?.state).toBe('disabled')
		expect(await h.repositories.passwords.getCredential(user)).toBeNull()
		const action = h.sqlite.query<{ consumed_at: number | null }, [string]>(
			'SELECT consumed_at FROM password_action_tokens WHERE principal_id = ?',
		).get(user)
		expect(action?.consumed_at).not.toBeNull()
		const sessions = await h.repositories.sessions.listSessionsForPrincipal(user, { limit: 50 })
		expect(sessions.find((session) => session.authentication_method === 'oidc')?.revoked_at).toBeNull()
		expect(sessions.find((session) => session.authentication_method === 'password')?.revoked_at).not.toBeNull()
		const audit = h.sqlite.query<{ action: string }, []>("SELECT action FROM audit_events WHERE action = 'iam.password.disable'").get()
		expect(audit?.action).toBe('iam.password.disable')
	})
})

describe("the lifetime of an administrator's enrollment link (ADR-0020)", () => {
	const HOUR = 60 * 60
	const DAY = 24 * HOUR

	function nowSeconds(): number {
		return Math.floor(Date.now() / 1000)
	}

	/** A manual link, as an installation without mail hands it to the administrator, and the hash its token is stored by. */
	async function issued(run: Promise<PasswordActionDelivery>): Promise<{ expiresAt: number; token: string; tokenHash: string }> {
		const result = await run
		if (result.delivery !== 'manual') throw new Error('expected a manual link')
		const token = actionToken(result.url)
		if (token === null) throw new Error('expected an action token')
		return { expiresAt: result.expiresAt, token, tokenHash: await hashToken(token) }
	}

	function complete(h: Harness, tokenHash: string, purpose: 'enrollment' | 'reset' = 'enrollment') {
		return h.repositories.passwords.completeAction({ tokenHash, purpose, password: storedPassword() })
	}

	/** Move an action's issuance and expiry into the past, as if `seconds` had gone by since it was issued. */
	function age(h: Harness, tokenHash: string, seconds: number): void {
		h.sqlite.run('UPDATE password_action_tokens SET created_at = created_at - ?, expires_at = expires_at - ? WHERE token_hash = ?', [
			seconds,
			seconds,
			tokenHash,
		])
	}

	test('an enrollment for a person who has never signed in lives seven days, names its administrator, and still works on day six', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'reads-mail-weekly@example.com' })
		const c = directContext(h, passwordServices(h), adminId)

		const before = nowSeconds()
		const link = await issued(adminUseCases.issuePasswordEnrollment(c, { principalId: user }))

		expect(FIRST_ENROLLMENT_TTL_SECONDS).toBe(7 * DAY)
		expect(link.expiresAt).toBeGreaterThanOrEqual(before + 7 * DAY)
		expect(link.expiresAt).toBeLessThanOrEqual(nowSeconds() + 7 * DAY)
		const row = h.sqlite.query<{ expires_at: number; issued_by: string | null }, [string]>(
			'SELECT expires_at, issued_by FROM password_action_tokens WHERE token_hash = ?',
		).get(link.tokenHash)
		expect(row).toEqual({ expires_at: link.expiresAt, issued_by: adminId })

		age(h, link.tokenHash, 6 * DAY)
		const enrollment = await createIamApp().fetch(
			new Request(`${ORIGIN}/auth/password/enroll`, {
				method: 'POST',
				headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ token: link.token, password: 'a first password chosen six days later' }),
			}),
			env(h),
			exec,
		)
		expect(cookieValue(enrollment, SESSION_COOKIE)).not.toBeNull()
		expect((await h.repositories.passwords.getAccount(user))?.state).toBe('enabled')
	})

	test('past its seven days the link is refused', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'too-late@example.com' })
		const link = await issued(adminUseCases.issuePasswordEnrollment(directContext(h, passwordServices(h), adminId), { principalId: user }))

		age(h, link.tokenHash, 7 * DAY + 1)

		expect(await h.repositories.passwords.inspectActionToken(link.tokenHash, 'enrollment')).toBeNull()
		expect(await complete(h, link.tokenHash)).toBeNull()
	})

	test('a reset still lives one hour', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'has-a-password@example.com' })
		await h.repositories.passwords.upsertCredential(user, storedPassword())

		const before = nowSeconds()
		const link = await issued(adminUseCases.issuePasswordReset(directContext(h, passwordServices(h), adminId), { principalId: user }))

		expect(link.expiresAt).toBeGreaterThanOrEqual(before + HOUR)
		expect(link.expiresAt).toBeLessThanOrEqual(nowSeconds() + HOUR)
	})

	test('an enrollment for a person who has signed in before lives one hour, and still adds a password beside the IdP', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: 'idp-subject', email: 'signed-in-by-idp@example.com', createdAt: nowSeconds() - DAY })

		const before = nowSeconds()
		const link = await issued(adminUseCases.issuePasswordEnrollment(directContext(h, passwordServices(h), adminId), { principalId: user }))

		expect(link.expiresAt).toBeGreaterThanOrEqual(before + HOUR)
		expect(link.expiresAt).toBeLessThanOrEqual(nowSeconds() + HOUR)
		expect(await complete(h, link.tokenHash)).toMatchObject({ principalId: user })
	})

	test("a recovery request's enrollment lives one hour", async () => {
		const h = createHarness()
		const services = passwordServices(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'asked-for-a-link@example.com' })
		await h.repositories.passwords.enableEnrollment(user)
		const principal = await h.repositories.principals.getPrincipalById(user)
		if (principal === null) throw new Error('missing seeded principal')

		const before = nowSeconds()
		const action = await issuePasswordAction(services, { principal, purpose: 'enrollment', presentation: INSTALLATION_PRESENTATION }, {
			audit: {
				requestId: 'recovery',
				principalId: null,
				principalLabel: 'password-recovery',
				app: 'propustka',
				action: 'iam.password.enrollment.issue',
				resourceType: 'principal',
			},
			enableEnrollment: false,
		})

		expect(action.expiresAt).toBeGreaterThanOrEqual(before + HOUR)
		expect(action.expiresAt).toBeLessThanOrEqual(nowSeconds() + HOUR)
	})

	test('a reissued link ends the earlier one', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'lost-the-first-mail@example.com' })
		const c = directContext(h, passwordServices(h), adminId)
		const first = await issued(adminUseCases.issuePasswordEnrollment(c, { principalId: user }))
		const second = await issued(adminUseCases.issuePasswordEnrollment(c, { principalId: user }))

		expect(await h.repositories.passwords.inspectActionToken(first.tokenHash, 'enrollment')).toBeNull()
		expect(await complete(h, first.tokenHash)).toBeNull()
		expect(await complete(h, second.tokenHash)).toMatchObject({ principalId: user })
		expect(await complete(h, second.tokenHash)).toBeNull()
	})

	test('the link stops working once the person has a password, whatever set it', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'enrolled-elsewhere@example.com' })
		const link = await issued(adminUseCases.issuePasswordEnrollment(directContext(h, passwordServices(h), adminId), { principalId: user }))

		await h.repositories.passwords.upsertCredential(user, { ...storedPassword(), passwordHash: 'the-person-s-own' })

		expect(await h.repositories.passwords.inspectActionToken(link.tokenHash, 'enrollment')).toBeNull()
		expect(await complete(h, link.tokenHash)).toBeNull()
		expect((await h.repositories.passwords.getCredential(user))?.password_hash).toBe('the-person-s-own')
	})

	test('the link stops working once the person signs in another way, in the same second as its issuance too', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'signed-in-by-idp-later@example.com' })
		const link = await issued(adminUseCases.issuePasswordEnrollment(directContext(h, passwordServices(h), adminId), { principalId: user }))

		expect(await h.repositories.principals.claimInvitedUser(user, 'idp-subject-later', 'Later')).not.toBeNull()

		expect(await h.repositories.passwords.inspectActionToken(link.tokenHash, 'enrollment')).toBeNull()
		expect(await complete(h, link.tokenHash)).toBeNull()
		expect(await h.repositories.passwords.getCredential(user)).toBeNull()
	})

	test('a long link stays refused when the first sign-in was recorded before its issuance, as a race leaves it', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'signed-in-while-issued@example.com' })
		const link = await issued(adminUseCases.issuePasswordEnrollment(directContext(h, passwordServices(h), adminId), { principalId: user }))
		// The administrator's read saw no sign-in, so the link got 7 days; the IdP claim committed before the token row.
		h.sqlite.run(
			"UPDATE principals SET external_id = 'idp-subject-racing', activated_at = (SELECT created_at - 10 FROM password_action_tokens WHERE token_hash = ?) WHERE id = ?",
			[link.tokenHash, user],
		)

		expect(await h.repositories.passwords.inspectActionToken(link.tokenHash, 'enrollment')).toBeNull()
		expect(await complete(h, link.tokenHash)).toBeNull()
		expect(await h.repositories.passwords.getCredential(user)).toBeNull()
	})

	test('disabling password login ends the link', async () => {
		const h = createHarness()
		const { id: adminId } = await admin(h)
		const user = seedUser(h.sqlite, { sub: null, email: 'sent-to-the-wrong-person@example.com' })
		const c = directContext(h, passwordServices(h), adminId)
		const link = await issued(adminUseCases.issuePasswordEnrollment(c, { principalId: user }))

		await adminUseCases.disablePassword(c, { principalId: user })

		expect(await complete(h, link.tokenHash)).toBeNull()
		expect(await h.repositories.passwords.getCredential(user)).toBeNull()
	})
})
