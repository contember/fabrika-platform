import { OAUTH_CLI_CLIENT_ID, parseAccessClaims } from '@fabrika/auth-core'
import { CONTROL_APP_ID, CONTROL_OPERATIONS_RPC_PATH, CONTROL_RPC_PATH } from '@fabrika/control-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { decodeJwt } from 'jose'
import type { OAuthConfig } from '../oauth-config'
import { handleOAuth } from '../oauth-http'
import { unixNow } from '../repositories/sql'
import { hashToken } from '../secret'
import type { Services } from '../services'
import { createHarness } from './helpers/harness'
import { ISSUER, oauthFixture, RESOURCE, SIGNING_ENV, tokenBody } from './helpers/oauth'

const SECOND_RESOURCE = 'https://control.example.test/api/rpc'
const OTHER_APP_RESOURCE = 'https://other.example.test/api/rpc'
const MANAGED_RESOURCE = 'https://control.example.test/managed'
const CONSOLE_RESOURCE = `https://console.example.test${CONTROL_RPC_PATH}`
const OPERATIONS_RESOURCE = `https://console.example.test${CONTROL_OPERATIONS_RPC_PATH}`
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/

type Fixture = Awaited<ReturnType<typeof oauthFixture>>
let active: Fixture | null = null

afterEach(() => {
	active?.restoreFetch()
	active = null
})

async function fixture() {
	const harness = createHarness()
	const f = await oauthFixture(harness.repositories)
	active = f
	// Beside the fixture's grants at app `alpha`, the person may create applications everywhere.
	await f.repositories.grants.createGrant({ principalId: f.principal.id, app: 'control', permissions: ['app.create'] })
	const scopeGrants = [
		{ scope: 'deploy', parameter: 'app', permissions: [{ action: 'source.workspace.read' }, { action: 'deploy.run' }] },
		{ scope: 'create', permissions: [{ action: 'app.create' }] },
		{ scope: 'any-app', permissions: [{ action: 'app.*' }] },
	]
	const config: OAuthConfig = {
		hosts: [],
		resources: [
			{
				app: 'control',
				resource: RESOURCE,
				scopeGrants: [...scopeGrants, { scope: 'first-only', permissions: [{ action: 'deploy.run' }] }],
				client: 'cli',
			},
			{ app: 'control', resource: SECOND_RESOURCE, scopeGrants, client: 'cli' },
			{ app: 'other', resource: OTHER_APP_RESOURCE, scopeGrants, client: 'cli' },
			// Served to the managed clients only, so never through the device grant.
			{ app: 'control', resource: MANAGED_RESOURCE, scopeGrants },
			// The console's own resources, which the consent page names as the console declares them.
			{ app: CONTROL_APP_ID, resource: CONSOLE_RESOURCE, scopeGrants, client: 'cli' },
			{ app: CONTROL_APP_ID, resource: OPERATIONS_RESOURCE, scopeGrants, client: 'cli' },
		],
	}
	const services: Services = { ...f.services, config: { ...f.services.config, oauth: config } }
	const call = (request: Request, clientAddress: string | null = null) => handleOAuth(request, services, SIGNING_ENV, 'req-device', clientAddress)
	const form = (path: string, body: URLSearchParams, headers: Record<string, string> = {}) =>
		call(new Request(`${ISSUER}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body }))

	function start(
		scope = 'deploy:alpha',
		resources: string[] = [RESOURCE, SECOND_RESOURCE],
		extra: [string, string][] = [],
		clientAddress: string | null = null,
	) {
		const body = new URLSearchParams([
			['client_id', OAUTH_CLI_CLIENT_ID],
			['scope', scope],
			...resources.map((r): [string, string] => ['resource', r]),
			...extra,
		])
		return call(
			new Request(`${ISSUER}/oauth/device_authorization`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body,
			}),
			clientAddress,
		)
	}

	async function started(
		scope?: string,
		extra: [string, string][] = [],
	): Promise<{ device_code: string; user_code: string; verification_uri_complete: string }> {
		const response = await start(scope, undefined, extra)
		expect(response.status).toBe(200)
		const body: unknown = await response.json()
		const deviceCode = Reflect.get(Object(body), 'device_code')
		const userCode = Reflect.get(Object(body), 'user_code')
		const complete = Reflect.get(Object(body), 'verification_uri_complete')
		if (typeof deviceCode !== 'string' || typeof userCode !== 'string' || typeof complete !== 'string') throw new Error('no device codes')
		return { device_code: deviceCode, user_code: userCode, verification_uri_complete: complete }
	}

	/** One poll; `onTime` first moves the attempt's next allowed poll to now, as if the interval had passed. */
	function poll(deviceCode: string, resource = RESOURCE, onTime = true, clientId = OAUTH_CLI_CLIENT_ID) {
		if (onTime) harness.sqlite.run('UPDATE oauth_device_authorizations SET next_poll_at = 0')
		return form('/oauth/token', new URLSearchParams({ grant_type: DEVICE_GRANT, client_id: clientId, device_code: deviceCode, resource }))
	}

	const page = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
		form('/oauth/device', new URLSearchParams(fields), { cookie: f.cookie, origin: 'null', 'sec-fetch-site': 'same-origin', ...headers })

	const refresh = (refreshToken: string, resource: string) =>
		form('/oauth/token', new URLSearchParams({ grant_type: 'refresh_token', client_id: OAUTH_CLI_CLIENT_ID, refresh_token: refreshToken, resource }))

	return { f, harness, services, call, start, started, poll, page, refresh }
}

async function userCode(started: Promise<Response>): Promise<string> {
	const code = Reflect.get(Object(await (await started).json()), 'user_code')
	if (typeof code !== 'string') throw new Error('no user code')
	return code
}

async function errorOf(response: Response): Promise<unknown> {
	return Reflect.get(Object(await response.json()), 'error')
}

describe('the device authorization endpoint', () => {
	test('answers RFC 8628 codes for the CLI client, and the device waits until a person decides', async () => {
		const { started, poll } = await fixture()
		const codes = await started()
		expect(codes.user_code).toMatch(USER_CODE)
		expect(codes.verification_uri_complete).toBe(`${ISSUER}/oauth/device?user_code=${codes.user_code}`)

		expect(await errorOf(await poll(codes.device_code))).toBe('authorization_pending')
		// Polling again before the interval has passed slows the device down.
		expect(await errorOf(await poll(codes.device_code, RESOURCE, false))).toBe('slow_down')
	})

	test('refuses another client, an assertion, an unknown or foreign resource, a scope one resource lacks, and repeated parameters', async () => {
		const { f, start } = await fixture()
		const managed = await start('deploy:alpha', [RESOURCE], [])
		expect(managed.status).toBe(200)
		const asManaged = await start('deploy:alpha', [RESOURCE], [['client_id', f.clientId]])
		expect(await errorOf(asManaged)).toBe('invalid_request')

		const body = new URLSearchParams([['client_id', f.clientId], ['scope', 'deploy:alpha'], ['resource', RESOURCE]])
		const other = await f.call(
			new Request(`${ISSUER}/oauth/device_authorization`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }),
		)
		expect(await errorOf(other)).toBe('unauthorized_client')

		const asserted = await start('deploy:alpha', [RESOURCE], [
			['client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'],
			['client_assertion', 'a.b.c'],
		])
		expect(asserted.status).toBe(401)
		expect(await errorOf(await start('deploy:alpha', ['https://control.example.test/unknown']))).toBe('invalid_target')
		expect(await errorOf(await start('deploy:alpha', [RESOURCE, OTHER_APP_RESOURCE]))).toBe('invalid_target')
		expect(await errorOf(await start('deploy:alpha', [MANAGED_RESOURCE]))).toBe('invalid_target')
		expect(await errorOf(await start('first-only'))).toBe('invalid_scope')
		expect(await errorOf(await start('deploy'))).toBe('invalid_scope')
		expect(await errorOf(await start('deploy:alpha', [RESOURCE, RESOURCE]))).toBe('invalid_request')
	})

	test('refuses a requested lifetime that is no lifetime a person picks between, and one sent twice', async () => {
		const { start } = await fixture()
		for (const lifetime of ['7200', 'abc', '1h', '-3600', '3600.5']) {
			const refused = await start('deploy:alpha', [RESOURCE], [['lifetime', lifetime]])
			expect(refused.status).toBe(400)
			expect(await errorOf(refused)).toBe('invalid_request')
		}
		expect(await errorOf(await start('deploy:alpha', [RESOURCE], [['lifetime', '3600'], ['lifetime', '3600']]))).toBe('invalid_request')
		expect((await start('deploy:alpha', [RESOURCE], [['lifetime', '86400']])).status).toBe(200)
	})

	test('gives the CLI five minutes to decide, polled every five seconds', async () => {
		const { harness, start } = await fixture()
		const body: unknown = await (await start()).json()
		expect(Reflect.get(Object(body), 'expires_in')).toBe(300)
		expect(Reflect.get(Object(body), 'interval')).toBe(5)
		const row = harness.sqlite.query<{ created_at: number; expires_at: number }, []>('SELECT created_at, expires_at FROM oauth_device_authorizations')
			.get()
		expect((row?.expires_at ?? 0) - (row?.created_at ?? 0)).toBe(300)
	})

	test('limits starts per client address, and a start refused there does not count against the shared bucket', async () => {
		const { f, start } = await fixture()
		for (let attempt = 0; attempt < 30; attempt++) expect((await start('deploy:alpha', [RESOURCE], [], '203.0.113.7')).status).toBe(200)
		const refused = await start('deploy:alpha', [RESOURCE], [], '203.0.113.7')
		expect(refused.status).toBe(429)
		expect(refused.headers.get('retry-after')).toBe('60')
		for (let attempt = 0; attempt < 10; attempt++) await start('deploy:alpha', [RESOURCE], [], '203.0.113.7')
		const shared = await f.repositories.passwords.getLoginThrottle(await hashToken(`oauth-device-start:client:${OAUTH_CLI_CLIENT_ID}`))
		expect(shared?.attempt_count).toBe(30)
		// Another address, and a composition that names none, are not held by that address's bucket.
		expect((await start('deploy:alpha', [RESOURCE], [], '203.0.113.8')).status).toBe(200)
		expect((await start('deploy:alpha', [RESOURCE], [], null)).status).toBe(200)
	})
})

describe('the device page', () => {
	test('sends a signed-out browser to sign in and back, and renders the entry form prefilled', async () => {
		const { f, started, call } = await fixture()
		const codes = await started()
		const signedOut = await call(new Request(codes.verification_uri_complete))
		expect(signedOut.status).toBe(302)
		expect(signedOut.headers.get('location')).toBe(`${ISSUER}/auth/login?redirect=${encodeURIComponent(codes.verification_uri_complete)}`)
		// A link on another site gets the entry form prefilled.
		const form = await call(new Request(codes.verification_uri_complete, { headers: { cookie: f.cookie, 'sec-fetch-site': 'cross-site' } }))
		expect(form.status).toBe(200)
		const html = await form.text()
		expect(html).toContain('<h1>Connect a device</h1>')
		expect(html).toContain(`value="${codes.user_code}"`)
	})

	test('decides on the Fetch Metadata headers alone which link goes to the decision and which keeps the entry form', async () => {
		const { f, started, call, page } = await fixture()
		const click = { 'sec-fetch-site': 'cross-site', 'sec-fetch-user': '?1', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
		const direct: [string, Record<string, string>][] = [
			['opened from the terminal or typed', {
				'sec-fetch-site': 'none',
				'sec-fetch-user': '?1',
				'sec-fetch-mode': 'navigate',
				'sec-fetch-dest': 'document',
			}],
			["sent back by IAM's own sign-in", { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
			["clicked on another site's page", click],
			["clicked on a sibling site's page (the console on the same registrable domain)", { ...click, 'sec-fetch-site': 'same-site' }],
		]
		for (const [, headers] of direct) {
			const codes = await started()
			const response = await call(new Request(codes.verification_uri_complete, { headers: { cookie: f.cookie, ...headers } }))
			expect(response.status).toBe(200)
			expect(await response.text()).toContain(`<p class="user-code">Check that your terminal shows this code: <code>${codes.user_code}</code></p>`)
		}
		const { 'sec-fetch-user': _user, ...scripted } = click
		const form: [string, Record<string, string>][] = [
			['no Fetch Metadata at all', {}],
			['another site, navigated by script (no ?1)', scripted],
			['another site, no mode or destination', { 'sec-fetch-site': 'cross-site', 'sec-fetch-user': '?1' }],
			['another site, not a navigation', { ...click, 'sec-fetch-mode': 'no-cors' }],
			['another site, a frame', { ...click, 'sec-fetch-dest': 'iframe' }],
			['a sibling site, navigated by script (no ?1)', { ...scripted, 'sec-fetch-site': 'same-site' }],
			['a sibling site, a frame', { ...click, 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'iframe' }],
			['user-activated without a site', { 'sec-fetch-user': '?1', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
		]
		const codes = await started()
		for (const [, headers] of form) {
			// More GETs than the budget holds: none of them spends an entry.
			for (let attempt = 0; attempt < 21; attempt++) {
				const response = await call(new Request(codes.verification_uri_complete, { headers: { cookie: f.cookie, ...headers } }))
				expect(response.status).toBe(200)
				const html = await response.text()
				expect(html).toContain('<h1>Connect a device</h1>')
				expect(html).toContain(`value="${codes.user_code}"`)
			}
		}
		expect((await page({ user_code: codes.user_code })).status).toBe(200)
		// Signed out, a click on another page's link sets the cookie that carries the link; a navigation without activation sets none.
		const clicked = await call(new Request(codes.verification_uri_complete, { headers: click }))
		expect(clicked.headers.get('set-cookie')).toStartWith('__Host-fabrika_device_link=')
		expect((await call(new Request(codes.verification_uri_complete, { headers: scripted }))).headers.get('set-cookie')).toBeNull()
		const siblingClick = await call(new Request(codes.verification_uri_complete, { headers: { ...click, 'sec-fetch-site': 'same-site' } }))
		expect(siblingClick.headers.get('set-cookie')).toStartWith('__Host-fabrika_device_link=')
		const siblingScript = await call(new Request(codes.verification_uri_complete, { headers: { ...scripted, 'sec-fetch-site': 'same-site' } }))
		expect(siblingScript.headers.get('set-cookie')).toBeNull()
	})

	test('opened from the terminal or after a password sign-in, goes straight to the decision and shows the code to compare', async () => {
		const { f, started, call, page } = await fixture()
		for (const site of ['none', 'same-origin']) {
			const codes = await started()
			const consent = await call(new Request(codes.verification_uri_complete, { headers: { cookie: f.cookie, 'sec-fetch-site': site } }))
			expect(consent.status).toBe(200)
			const html = await consent.text()
			expect(html).not.toContain('Connect a device')
			expect(html).toContain(`<p class="user-code">Check that your terminal shows this code: <code>${codes.user_code}</code></p>`)
			expect(html).toContain(`<input type="hidden" name="user_code" value="${codes.user_code}">`)
			expect(html).toContain('<button name="decision" value="approve">Allow</button>')
		}
		// An unknown code lands on the entry form with the refusal, prefilled with nothing.
		const unknown = await call(new Request(`${ISSUER}/oauth/device?user_code=BBBB-BBBB`, { headers: { cookie: f.cookie, 'sec-fetch-site': 'none' } }))
		expect(unknown.status).toBe(400)
		expect(await unknown.text()).toContain('That code is not valid, or it has expired.')
		// The link's lookup is an entry like a typed one: 2 lookups and 1 wrong code above, 17 more reach the block.
		for (let attempt = 0; attempt < 17; attempt++) expect((await page({ user_code: 'BBBB-BBBB' })).status).toBe(400)
		const blocked = await started()
		const refused = await call(new Request(blocked.verification_uri_complete, { headers: { cookie: f.cookie, 'sec-fetch-site': 'none' } }))
		expect(refused.status).toBe(429)
	})

	test('a link from another site, one without a well-formed code, and the bare page spend nothing', async () => {
		const { f, started, call, page } = await fixture()
		const codes = await started()
		const gets: [string, Record<string, string>][] = [
			[`${ISSUER}/oauth/device?user_code=not-a-code`, { cookie: f.cookie, 'sec-fetch-site': 'none' }],
			[`${ISSUER}/oauth/device`, { cookie: f.cookie, 'sec-fetch-site': 'none' }],
			[codes.verification_uri_complete, { cookie: f.cookie, 'sec-fetch-site': 'cross-site' }],
			[codes.verification_uri_complete, { cookie: f.cookie, 'sec-fetch-site': 'same-site' }],
			[codes.verification_uri_complete, { cookie: f.cookie }],
		]
		for (const [url, headers] of gets) {
			for (let attempt = 0; attempt < 25; attempt++) {
				const form = await call(new Request(url, { headers }))
				expect(form.status).toBe(200)
				expect(await form.text()).toContain('<h1>Connect a device</h1>')
			}
		}
		// 125 GETs above, and the person's first entry still finds the code.
		expect((await page({ user_code: codes.user_code })).status).toBe(200)
	})

	test("carries the person's own link across a sign-in that returns through another site, for that code only", async () => {
		const { f, started, call, page } = await fixture()
		const codes = await started()
		const other = await started()
		// Signed out, opened from the terminal or sent back by IAM's own page: the redirect to sign in carries the link.
		const signedOutLink = async (site: string): Promise<string> => {
			const signedOut = await call(new Request(codes.verification_uri_complete, { headers: { 'sec-fetch-site': site } }))
			expect(signedOut.status).toBe(302)
			const set = signedOut.headers.get('set-cookie') ?? ''
			expect(set).toMatch(/^__Host-fabrika_device_link=[^;]+; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/)
			return set.split(';')[0] ?? ''
		}
		await signedOutLink('same-origin')
		// A signed-out link from another site, or one without a well-formed code, carries nothing.
		for (const url of [codes.verification_uri_complete, `${ISSUER}/oauth/device?user_code=not-a-code`, `${ISSUER}/oauth/device`]) {
			const site = url === codes.verification_uri_complete ? 'cross-site' : 'none'
			expect((await call(new Request(url, { headers: { 'sec-fetch-site': site } }))).headers.get('set-cookie')).toBeNull()
		}
		// The cookie names one code: another code's link from another site gets the entry form, spends the cookie and no entry.
		const mismatch = await call(
			new Request(other.verification_uri_complete, {
				headers: { cookie: `${f.cookie}; ${await signedOutLink('none')}`, 'sec-fetch-site': 'cross-site' },
			}),
		)
		expect(await mismatch.text()).toContain('<h1>Connect a device</h1>')
		expect(mismatch.headers.get('set-cookie')).toStartWith('__Host-fabrika_device_link=; Path=/; Max-Age=0')
		for (let attempt = 0; attempt < 20; attempt++) expect((await page({ user_code: 'BBBB-BBBB' })).status).toBe(400)
		// Twenty wrong entries spent the budget exactly: the next entry, the link included, is refused.
		const back = await call(
			new Request(codes.verification_uri_complete, {
				headers: { cookie: `${f.cookie}; ${await signedOutLink('none')}`, 'sec-fetch-site': 'cross-site' },
			}),
		)
		expect(back.status).toBe(429)
	})

	test('back from an OIDC provider with the carried link, goes to the decision and spends the cookie', async () => {
		const { f, started, call } = await fixture()
		const codes = await started()
		const signedOut = await call(new Request(codes.verification_uri_complete, { headers: { 'sec-fetch-site': 'none' } }))
		const link = (signedOut.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
		const back = await call(
			new Request(codes.verification_uri_complete, { headers: { cookie: `${f.cookie}; ${link}`, 'sec-fetch-site': 'cross-site' } }),
		)
		expect(back.status).toBe(200)
		expect(await back.text()).toContain(`<p class="user-code">Check that your terminal shows this code: <code>${codes.user_code}</code></p>`)
		expect(back.headers.get('set-cookie')).toStartWith('__Host-fabrika_device_link=; Path=/; Max-Age=0')
	})

	test('shows what the device asks for, narrowed to what the person holds, and warns about a scope bound to no value', async () => {
		const { started, page } = await fixture()
		const narrow = await started('deploy:alpha')
		const consent = await (await page({ user_code: narrow.user_code.toLowerCase() })).text()
		expect(consent).toContain('<li><code>deploy.run</code> <span>app alpha</span></li>')
		expect(consent).toContain('<li><code>source.workspace.read</code> <span>app alpha</span></li>')
		expect(consent).not.toContain('Warning')

		const wide = await started('create')
		const warned = await (await page({ user_code: wide.user_code })).text()
		expect(warned).toContain('<strong>Warning:</strong> <code>create</code>')
		expect(warned).toContain('<li><code>app.create</code> <span>everywhere</span></li>')
	})

	test('names each resource above its address, sets each lifetime beside its radio, and puts both decisions in one row', async () => {
		const { start, page } = await fixture()
		const ownApp = await (await page({ user_code: await userCode(start('deploy:alpha', [RESOURCE, SECOND_RESOURCE])) })).text()
		// A resource the console does not declare is named by its path, which tells two resources of one app apart.
		expect(ownApp).toContain(`<h2>/mcp</h2><p class="uri">${RESOURCE}</p>`)
		expect(ownApp).toContain(`<h2>/api/rpc</h2><p class="uri">${SECOND_RESOURCE}</p>`)
		expect(ownApp).toContain(
			'<fieldset><legend>Access lasts</legend><label class="choice"><input type="radio" name="lifetime" value="3600" checked> 1 hour</label>',
		)
		expect(ownApp.match(/<label class="choice"><input type="radio" name="lifetime"/g)?.length).toBe(3)
		expect(ownApp.match(/ checked>/g)?.length).toBe(1)
		expect(ownApp).not.toContain('It asks for access')
		// Thirty days is an agent's choice at an application; the command-line client keeps a week at most.
		expect(ownApp).not.toContain('value="2592000"')
		expect(ownApp).toContain('Access ends earlier if this sign-in ends first')
		expect(ownApp).toMatch(
			/<div class="actions"><button name="decision" value="approve">Allow<\/button>\s*<button name="decision" value="deny">Deny<\/button><\/div>/,
		)

		const consoleRpc = await (await page({ user_code: await userCode(start('deploy:alpha', [CONSOLE_RESOURCE, OPERATIONS_RESOURCE])) })).text()
		expect(consoleRpc).toContain(`<h2>Console</h2><p class="uri">${CONSOLE_RESOURCE}</p>`)
		expect(consoleRpc).toContain(`<h2>Operations</h2><p class="uri">${OPERATIONS_RESOURCE}</p>`)
	})

	test('preselects the requested lifetime and offers nothing longer', async () => {
		const { started, page } = await fixture()
		const day = await started('deploy:alpha', [['lifetime', '86400']])
		const consent = await (await page({ user_code: day.user_code })).text()
		expect(consent).toContain('<p>It asks for access for <strong>24 hours</strong>. You can allow that or a shorter time.</p>')
		expect(consent).toContain(
			'<legend>Access lasts</legend><label class="choice"><input type="radio" name="lifetime" value="3600"> 1 hour</label>'
				+ '<label class="choice"><input type="radio" name="lifetime" value="86400" checked> 24 hours</label></fieldset>',
		)
		expect(consent).not.toContain('value="604800"')

		// An hour has no shorter choice, so the page offers none.
		const hour = await started('deploy:alpha', [['lifetime', '3600']])
		const only = await (await page({ user_code: hour.user_code })).text()
		expect(only).toContain('<p>It asks for access for <strong>1 hour</strong>.</p>')
		expect(only).toContain('<input type="radio" name="lifetime" value="3600" checked> 1 hour</label></fieldset>')
	})

	test('caps a requested lifetime above the longest the request may have, and says so', async () => {
		const { started, page } = await fixture()
		const month = await started('deploy:alpha', [['lifetime', '2592000']])
		const consent = await (await page({ user_code: month.user_code })).text()
		expect(consent).toContain('<p>It asks for access for <strong>30 days</strong>; this access lasts <strong>7 days</strong> at most.</p>')
		expect(consent.match(/<label class="choice"><input type="radio" name="lifetime"/g)?.length).toBe(3)
		expect(consent).toContain('<input type="radio" name="lifetime" value="604800" checked> 7 days</label>')
		expect(consent).not.toContain('value="2592000"')
	})

	test('refuses a cross-site submission and blocks code entry after twenty entries', async () => {
		const { started, page } = await fixture()
		const codes = await started()
		expect((await page({ user_code: codes.user_code }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
		for (let attempt = 0; attempt < 20; attempt++) expect((await page({ user_code: 'BBBB-BBBB' })).status).toBe(400)
		expect((await page({ user_code: 'BBBB-BBBB' })).status).toBe(429)
		// Blocked: even the right code is refused now.
		expect((await page({ user_code: codes.user_code })).status).toBe(429)
	})
})

describe('a device grant', () => {
	test('approved for a day, gives a token per resource bound to the approving session, and a replayed device code revokes it', async () => {
		const { f, harness, started, poll, page, refresh } = await fixture()
		const sessionEnd = unixNow() + 30 * 86_400
		harness.sqlite.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [sessionEnd, f.sessionId])
		const codes = await started()
		const approved = await page({ user_code: codes.user_code, decision: 'approve', lifetime: '86400' })
		expect(approved.status).toBe(200)

		// A resource the grant does not name is refused without spending the approval.
		expect(await errorOf(await poll(codes.device_code, OTHER_APP_RESOURCE))).toBe('invalid_grant')
		const first = await tokenBody(await poll(codes.device_code))
		const claims = parseAccessClaims(decodeJwt(first.access_token))
		expect(claims?.aud).toBe(RESOURCE)
		expect(claims?.perms.map((entry) => `${entry.action}@${entry.scope?.type}:${entry.scope?.value}`).sort()).toEqual([
			'deploy.run@app:alpha',
			'source.workspace.read@app:alpha',
		])
		const grantId = claims?.oauth?.grantId ?? ''
		const grant = await f.repositories.oauth.grant(grantId)
		expect(grant?.session_id).toBe(f.sessionId)
		expect(grant?.client_id).toBe(OAUTH_CLI_CLIENT_ID)
		expect(grant?.expires_at).toBeGreaterThanOrEqual(unixNow() + 86_400 - 5)
		expect(grant?.expires_at).toBeLessThanOrEqual(unixNow() + 86_400)
		const recorded = harness.sqlite.query<{ n: number }, [string]>(
			"SELECT COUNT(*) AS n FROM audit_events WHERE action = 'iam.oauth.grant.create' AND resource_id = ?",
		).get(grantId)
		expect(recorded?.n).toBe(1)

		const second = await tokenBody(await refresh(first.refresh_token ?? '', SECOND_RESOURCE))
		expect(parseAccessClaims(decodeJwt(second.access_token))?.aud).toBe(SECOND_RESOURCE)

		expect(await errorOf(await poll(codes.device_code))).toBe('invalid_grant')
		expect((await f.repositories.oauth.grant(grantId))?.revoked_at).not.toBeNull()
	})

	test('asks for each action the application wants named by a box of its own, and approves nothing without it', async () => {
		const { f, harness, started, poll, page } = await fixture()
		await f.repositories.appSchema.reconcileAppSchema({
			app: 'control',
			scopes: [],
			actions: [{ action: 'source.workspace.read' }, { action: 'deploy.run', description: 'Deploy an application', consent: 'explicit' }],
			roles: [],
			contract: true,
		})
		const codes = await started()
		const html = await (await page({ user_code: codes.user_code })).text()
		expect(html).toContain('<input type="checkbox" name="named:0" value="yes" required> <span><code>deploy.run</code> Deploy an application</span>')
		expect(html).toContain('value="deny" formnovalidate')
		const decision = { user_code: codes.user_code, decision: 'approve', lifetime: '3600' }
		expect((await page(decision)).status).toBe(400)
		expect(await errorOf(await poll(codes.device_code))).toBe('authorization_pending')
		const asked = /name="asked" value="([0-9a-f]{64})"/.exec(html)?.[1] ?? ''
		expect((await page({ ...decision, asked, 'named:0': 'yes' })).status).toBe(200)
		const claims = parseAccessClaims(decodeJwt((await tokenBody(await poll(codes.device_code))).access_token))
		expect(claims?.perms.map((entry) => entry.action).sort()).toEqual(['deploy.run', 'source.workspace.read'])
		const grant = await f.repositories.oauth.grant(claims?.oauth?.grantId ?? '')
		expect([grant?.named_actions, grant?.withheld_actions]).toEqual(['["deploy.run"]', null])
		const recorded = harness.sqlite.query<{ metadata: string }, []>("SELECT metadata FROM audit_events WHERE action = 'iam.oauth.grant.create'").get()
		expect(JSON.parse(recorded?.metadata ?? 'null')).toMatchObject({ namedActions: ['deploy.run'] })
	})

	test('says which action a scope covers by a pattern only, instead of saying the person does not hold it', async () => {
		const { f, started, page } = await fixture()
		await f.repositories.appSchema.reconcileAppSchema({
			app: 'control',
			scopes: [],
			actions: [{ action: 'app.create', consent: 'explicit' }, { action: 'app.remove', consent: 'explicit' }],
			roles: [],
			contract: true,
		})
		const html = await (await page({ user_code: (await started('any-app')).user_code })).text()
		expect(html).toMatch(/<p>None\.<\/p>\s*<p>It does not get these\.[^<]*<\/p>\s*<ul class="rows"><li><code>app\.create<\/code><\/li><\/ul>/)
		expect(html).not.toContain('you hold none of these permissions yourself')
		expect(html).not.toContain('app.remove')
	})

	test('writes nothing when the approving sign-in ended before the device redeemed it', async () => {
		const { f, harness, started, poll, page } = await fixture()
		const codes = await started()
		await page({ user_code: codes.user_code, decision: 'approve', lifetime: '3600' })
		harness.sqlite.run('UPDATE sessions SET revoked_at = ? WHERE id = ?', [unixNow(), f.sessionId])
		expect(await errorOf(await poll(codes.device_code))).toBe('invalid_grant')
		expect(await f.repositories.oauth.listForPrincipal(f.principal.id, undefined, 10)).toEqual([])
		const recorded = harness.sqlite.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'iam.oauth.grant.create'").get()
		expect(recorded?.n).toBe(0)
	})

	test('ends with the approving sign-in when that ends before the chosen lifetime', async () => {
		const { f, started, poll, page } = await fixture()
		const codes = await started()
		await page({ user_code: codes.user_code, decision: 'approve', lifetime: '604800' })
		const token = await tokenBody(await poll(codes.device_code))
		const grant = await f.repositories.oauth.grant(parseAccessClaims(decodeJwt(token.access_token))?.oauth?.grantId ?? '')
		// The fixture's sign-in ends in an hour.
		expect(grant?.expires_at).toBeLessThanOrEqual(unixNow() + 3600)
	})

	test('a command-line grant written for longer than a week refreshes nothing, however it was written', async () => {
		const { harness, started, poll, page, refresh } = await fixture()
		const codes = await started()
		await page({ user_code: codes.user_code, decision: 'approve', lifetime: '604800' })
		const first = await tokenBody(await poll(codes.device_code))
		const stretch = (seconds: number) => harness.sqlite.run('UPDATE oauth_grants SET expires_at = created_at + ?', [seconds])
		stretch(604_800)
		const week = await refresh(first.refresh_token ?? '', RESOURCE)
		expect(week.status).toBe(200)
		const next = await tokenBody(week)
		stretch(604_801)
		expect(await errorOf(await refresh(next.refresh_token ?? '', RESOURCE))).toBe('invalid_grant')
	})

	test('approved for the requested lifetime, lasts that long', async () => {
		const { f, harness, started, poll, page } = await fixture()
		harness.sqlite.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [unixNow() + 30 * 86_400, f.sessionId])
		const codes = await started('deploy:alpha', [['lifetime', '86400']])
		expect((await page({ user_code: codes.user_code, decision: 'approve', lifetime: '86400' })).status).toBe(200)
		const token = await tokenBody(await poll(codes.device_code))
		const grant = await f.repositories.oauth.grant(parseAccessClaims(decodeJwt(token.access_token))?.oauth?.grantId ?? '')
		expect(grant?.expires_at).toBeGreaterThanOrEqual(unixNow() + 86_400 - 5)
		expect(grant?.expires_at).toBeLessThanOrEqual(unixNow() + 86_400)
	})

	test('an approval longer than requested is refused and leaves the request pending; a shorter one is approved', async () => {
		const { f, harness, started, poll, page } = await fixture()
		harness.sqlite.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [unixNow() + 30 * 86_400, f.sessionId])
		const codes = await started('deploy:alpha', [['lifetime', '86400']])
		const longer = await page({ user_code: codes.user_code, decision: 'approve', lifetime: '604800' })
		expect(longer.status).toBe(400)
		expect(await longer.text()).toContain('This access lasts 24 hours at most.')
		expect(await errorOf(await poll(codes.device_code))).toBe('authorization_pending')

		expect((await page({ user_code: codes.user_code, decision: 'approve', lifetime: '3600' })).status).toBe(200)
		const token = await tokenBody(await poll(codes.device_code))
		const grant = await f.repositories.oauth.grant(parseAccessClaims(decodeJwt(token.access_token))?.oauth?.grantId ?? '')
		expect(grant?.expires_at).toBeLessThanOrEqual(unixNow() + 3600)
	})

	test('a capped request is approved up to the longest the request may have, never above it', async () => {
		const { started, page } = await fixture()
		const codes = await started('deploy:alpha', [['lifetime', '2592000']])
		const month = await page({ user_code: codes.user_code, decision: 'approve', lifetime: '2592000' })
		expect(month.status).toBe(400)
		expect(await month.text()).toContain('This access lasts 7 days at most.')
		expect((await page({ user_code: codes.user_code, decision: 'approve', lifetime: '604800' })).status).toBe(200)
	})

	test('an attempt whose stored lifetime does not parse is neither shown nor approved', async () => {
		const { harness, started, page } = await fixture()
		const codes = await started('deploy:alpha', [['lifetime', '86400']])
		harness.sqlite.run('UPDATE oauth_device_authorizations SET requested_lifetime_seconds = 7200')
		expect((await page({ user_code: codes.user_code })).status).toBe(409)
		expect((await page({ user_code: codes.user_code, decision: 'approve', lifetime: '3600' })).status).toBe(409)
	})

	test('is refused when denied, when it expired, for another lifetime, and for a client other than the CLI', async () => {
		const { f, harness, started, poll, page } = await fixture()
		const denied = await started()
		expect((await page({ user_code: denied.user_code, decision: 'approve', lifetime: '999' })).status).toBe(400)
		const month = await page({ user_code: denied.user_code, decision: 'approve', lifetime: '2592000' })
		expect(month.status).toBe(400)
		expect(await month.text()).toContain('7 days at most')
		expect((await page({ user_code: denied.user_code, decision: 'deny' })).status).toBe(200)
		expect(await errorOf(await poll(denied.device_code))).toBe('access_denied')

		const expired = await started()
		await page({ user_code: expired.user_code, decision: 'approve', lifetime: '3600' })
		harness.sqlite.run('UPDATE oauth_device_authorizations SET expires_at = ?', [unixNow() - 1])
		expect(await errorOf(await poll(expired.device_code))).toBe('expired_token')

		const foreign = await started()
		expect(await errorOf(await poll(foreign.device_code, RESOURCE, true, f.clientId))).toBe('unauthorized_client')
	})
})
