// "Where you are signed in" on the person's own account page, on both engines: it lists the logins that still work, with
// what a person knows each by, and ends one, the others or all of them, with their app sessions and never another person's.

import { AGENT_CLIENT_ID, SESSION_COOKIE } from '@fabrika/auth-core'
import { uuidv7 } from '@fabrika/platform'
import { describe, expect, setSystemTime, test } from 'bun:test'
import { ACCOUNT_SIGN_INS_SHOWN } from '../auth/account-sign-ins'
import { hashToken } from '../secret'
import { INVITATIONS_SCHEMA, invitationWorld } from './helpers/mail-invitations'
import { APP, APP_ORIGIN, Browser, ISSUER, mailEngines, type MailWorld, mailWorld, readMail, setCookie, visit } from './helpers/mail-sign-in'

const DAY = 24 * 3_600
const FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15.0) Gecko/20100101 Firefox/140.0'
const IPHONE =
	'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1'
const PAGE = '/auth/account'

/** Run `work` so many seconds from now. */
async function after<T>(seconds: number, work: () => Promise<T>): Promise<T> {
	setSystemTime(new Date(Date.now() + seconds * 1000))
	try {
		return await work()
	} finally {
		setSystemTime()
	}
}

/** The section's rows, tags dropped. */
function rows(html: string): string[] {
	const section = html.slice(html.indexOf('id="sign-ins"'), html.indexOf('id="connections"'))
	return [...section.matchAll(/<tr><td>(.*?)<\/tr>/gs)].map(([, row = '']) => row.replaceAll(/<[^>]+>/g, ' ').replaceAll(/\s+/g, ' ').trim())
}

for (const engine of mailEngines('account-sign-ins.test.ts')) {
	describe.skipIf(engine.skip)(`where a person is signed in (${engine.name})`, () => {
		const signIn = async (world: MailWorld, email: string, userAgent?: string, country?: string): Promise<Browser> => {
			const browser = world.browser({ ...(userAgent === undefined ? {} : { userAgent }), ...(country === undefined ? {} : { country }) })
			await browser.ask(email)
			await browser.open(readMail(world.outbox.to(email).at(-1)).token)
			if (!browser.cookies.has(SESSION_COOKIE)) throw new Error('not signed in')
			return browser
		}
		const idOf = async (world: MailWorld, browser: Browser): Promise<string> =>
			String(await world.value('SELECT id FROM sessions WHERE token_hash = ?', await hashToken(browser.cookies.get(SESSION_COOKIE) ?? '')))
		const live = async (world: MailWorld, principalId: string): Promise<number> =>
			Number(await world.value('SELECT COUNT(*) FROM sessions WHERE principal_id = ? AND app IS NULL AND revoked_at IS NULL', principalId))
		const audit = (world: MailWorld, principalId: string) =>
			world.rows(
				"SELECT action, resource_type, resource_id, metadata FROM audit_events WHERE principal_id = ? AND action LIKE 'iam.session.%'",
				principalId,
			)

		test('lists the logins that work, this one first, by browser, day and nothing more', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const phone = await signIn(world, person.email, IPHONE)
			await phone.enter()
			const here = await signIn(world, person.email, FIREFOX)
			await signIn(world, (await world.person()).email)
			const ended = await signIn(world, person.email)
			await ended.send('/auth/logout', {})
			await world.repositories.sessions.createSession({
				tokenHash: await hashToken(uuidv7()),
				principalId: person.id,
				authenticationMethod: 'password',
				expiresAt: Math.floor(Date.now() / 1000) + 3_600,
			})
			// The method was switched off since: that login lets nobody in, so it is no place the person is signed in.
			const without = new Browser(world.configure({ authentication: { oidc: true, password: false } }), { userAgent: FIREFOX })
			without.cookies.set(SESSION_COOKIE, here.cookies.get(SESSION_COOKIE) ?? '')

			const html = await (await without.send(PAGE)).text()
			const today = new Date().toISOString().slice(0, 10)
			const listed = rows(html)
			expect(listed).toHaveLength(2)
			expect(listed[0]).toMatch(new RegExp(`^Firefox, macOS this device ${today} \\d\\d:\\d\\d UTC today Sign out$`))
			expect(listed[1]).toMatch(new RegExp(`^Safari, iPhone ${today} \\d\\d:\\d\\d UTC today Sign out$`))
			expect(html).not.toContain('Gecko')
			expect(html).toContain('<a href="#sign-ins">Where you are signed in <span class="count">2</span></a>')
			expect(rows(await (await here.send(PAGE)).text())).toHaveLength(3)
		})

		test('says the country where the edge knew it, in the language of the page, and what a sign-in from before does not say', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const browser = await signIn(world, person.email, undefined, 'CZ')
			const old = await world.repositories.sessions.createSession({
				tokenHash: await hashToken(uuidv7()),
				principalId: person.id,
				authenticationMethod: 'password',
				expiresAt: Math.floor(Date.now() / 1000) + 3_600,
			})
			await world.db.prepare('UPDATE sessions SET created_at = ? WHERE id = ?').bind(Math.floor(Date.now() / 1000) - 5 * DAY, old).run()
			const listed = rows(await (await browser.send(PAGE)).text())
			expect(listed[0]).toContain('Chrome, Windows this device Czechia')
			expect(listed[1]).toMatch(/^Unknown device \S+ \S+ UTC Not recorded Sign out$/)
			await world.repositories.principals.setLocale(person.id, 'cs')
			expect(rows(await (await browser.send(PAGE)).text())[0]).toContain('Česko')
		})

		test('a visit is recorded for every method, at most once a day, and moves the end of a mail sign-in only', async () => {
			const world = await mailWorld(engine)
			const person = await world.person('internal')
			const browser = world.browser()
			const expiresAt = Math.floor(Date.now() / 1000) + 30 * DAY
			await world.repositories.sessions.createSession({
				tokenHash: await hashToken(`login-${person.id}`),
				principalId: person.id,
				authenticationMethod: 'password',
				expiresAt,
			})
			browser.cookies.set(SESSION_COOKIE, `login-${person.id}`)
			const { session } = await browser.enter()
			const visits = () => world.rows('SELECT last_used_at, expires_at FROM sessions WHERE principal_id = ? ORDER BY id', person.id)
			await visit(world.services, session)
			expect((await visits()).map((row) => row['last_used_at'])).toEqual([null, null])
			await after(2 * DAY, () => visit(world.services, session))
			const recorded = await visits()
			expect(recorded.map((row) => Number(row['last_used_at']) > expiresAt - 29 * DAY)).toEqual([true, true])
			expect(recorded.map((row) => row['expires_at'])).toEqual([expiresAt, expiresAt])
			await after(2 * DAY + 3_600, () => visit(world.services, session))
			expect(await visits()).toEqual(recorded)
			// A session opened just now under a login last visited days ago is a visit of that login too.
			await after(6 * DAY, async () => {
				await visit(world.services, (await browser.enter()).session)
				const [login] = await visits()
				expect(login).toEqual({ last_used_at: Math.floor(Date.now() / 1000), expires_at: expiresAt })
			})
			await after(3 * DAY, async () => {
				const other = await signIn(world, (await world.person()).email)
				expect(rows(await (await other.send(PAGE)).text())[0]).toContain('today')
			})
		})

		test('ends one device with its app sessions and connections, and nothing else', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const here = await signIn(world, person.email)
			const lost = await signIn(world, person.email, IPHONE)
			const [mine, theirs] = [await here.enter(), await lost.enter()]
			const lostId = await idOf(world, lost)
			const now = Math.floor(Date.now() / 1000)
			await world.repositories.oauth.createGrant({
				id: uuidv7(),
				principal_id: person.id,
				session_id: lostId,
				client_id: AGENT_CLIENT_ID,
				app: `${APP}@prod`,
				resource: APP_ORIGIN,
				resources: null,
				scopes: '["read"]',
				created_at: now,
				expires_at: now + DAY,
				revoked_at: null,
				agent_label: null,
				passkey_confirmed_at: null,
				passkey_credential_id: null,
				named_actions: null,
				withheld_actions: null,
			}, { token_hash: await hashToken(uuidv7()), redirect_uri: 'urn:device', challenge: '', expires_at: now + 60 })
			expect(await world.repositories.oauth.listLiveForPrincipal(person.id, now, 10)).toHaveLength(1)

			const answer = await here.send(PAGE, { session: lostId })
			expect([answer.status, answer.headers.get('Location')]).toEqual([303, `${PAGE}?done=signed_out#sign-ins`])
			expect(await visit(world.services, theirs.session)).toBe(false)
			expect(await visit(world.services, mine.session)).toBe(true)
			expect(await world.repositories.oauth.listLiveForPrincipal(person.id, now, 10)).toEqual([])
			expect(rows(await (await here.send(`${PAGE}?done=signed_out`)).text())).toHaveLength(1)
			expect(await (await here.send(`${PAGE}?done=signed_out`)).text()).toContain('The device is signed out.')
			expect(await audit(world, person.id)).toEqual([{
				action: 'iam.session.revoke',
				resource_type: 'session',
				resource_id: lostId,
				metadata: JSON.stringify({ principalId: person.id, reason: 'owner' }),
			}])
			// Again: it had ended, and nothing more is written.
			expect((await here.send(PAGE, { session: lostId })).headers.get('Location')).toBe(`${PAGE}?done=sign_in_ended#sign-ins`)
			expect(await audit(world, person.id)).toHaveLength(1)
		})

		test('says of another person’s sign-in, an app session and an id of nothing that it has ended, and ends none', async () => {
			const world = await mailWorld(engine)
			const [person, stranger] = [await world.person(), await world.person()]
			const here = await signIn(world, person.email)
			await here.enter()
			const other = await signIn(world, stranger.email)
			const child = String(await world.value('SELECT id FROM sessions WHERE principal_id = ? AND app IS NOT NULL', person.id))
			for (const session of [await idOf(world, other), child, uuidv7(), '']) {
				const answer = await here.send(PAGE, { session })
				expect([answer.status, answer.headers.get('Location')]).toEqual([303, `${PAGE}?done=sign_in_ended#sign-ins`])
			}
			expect(
				await world.value('SELECT COUNT(*) FROM sessions WHERE revoked_at IS NOT NULL AND principal_id IN (?, ?)', person.id, stranger.id).then(Number),
			).toBe(0)
			expect(await audit(world, person.id)).toEqual([])
		})

		test('everywhere else: this browser stays, the others and the mails still open end', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const here = await signIn(world, person.email)
			const mine = await here.enter()
			const others = [await signIn(world, person.email), await signIn(world, person.email)]
			const theirs = await Promise.all(others.map((browser) => browser.enter()))
			const reader = world.browser()
			await reader.ask(person.email)
			const open = readMail(world.outbox.to(person.email).at(-1))
			const stranger = await signIn(world, (await world.person()).email)

			const answer = await here.send(PAGE, { sign_out: 'others' })
			expect([answer.status, answer.headers.get('Location')]).toEqual([303, `${PAGE}?done=signed_out_elsewhere#sign-ins`])
			expect(await visit(world.services, mine.session)).toBe(true)
			for (const { session } of theirs) expect(await visit(world.services, session)).toBe(false)
			expect(await live(world, person.id)).toBe(1)
			expect(setCookie(await reader.open(open.token), SESSION_COOKIE)).toBeNull()
			expect((await stranger.send(PAGE)).status).toBe(200)
			expect(await audit(world, person.id)).toEqual([{
				action: 'iam.session.revoke_all',
				resource_type: 'principal',
				resource_id: person.id,
				metadata: JSON.stringify({ reason: 'owner', scope: 'others' }),
			}])
			// One place to be signed in leaves nothing to end elsewhere.
			expect(await (await here.send(PAGE)).text()).not.toContain('value="others"')
		})

		test('everywhere, and this device itself: the browser is signed out and asked to sign in', async () => {
			const world = await mailWorld(engine)
			for (const kind of ['all', 'this one'] as const) {
				const person = await world.person()
				const here = await signIn(world, person.email)
				const other = await signIn(world, person.email)
				const answer = await here.send(PAGE, kind === 'all' ? { sign_out: 'all' } : { session: await idOf(world, here) })
				expect([kind, answer.status]).toEqual([kind, 302])
				expect(new URL(answer.headers.get('Location') ?? '').pathname).toBe('/auth/login')
				expect(here.cookies.has(SESSION_COOKIE)).toBe(false)
				expect(await live(world, person.id)).toBe(kind === 'all' ? 0 : 1)
				expect((await other.send(PAGE)).status).toBe(kind === 'all' ? 302 : 200)
			}
		})

		test('a post from another site ends nothing', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const here = await signIn(world, person.email)
			const forms: Record<string, string>[] = [{ sign_out: 'all' }, { sign_out: 'others' }, { session: await idOf(world, here) }]
			for (const fields of forms) {
				expect((await here.send(PAGE, fields, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
			}
			expect(await live(world, person.id)).toBe(1)
		})

		test('an application’s link picks its language and leads back, and the forms and the sign-in keep it', async () => {
			const world = await invitationWorld(engine)
			await world.reconcile({ ...INVITATIONS_SCHEMA, locale: 'cs' })
			try {
				const person = await world.person()
				const here = await signIn(world, person.email)
				const html = await (await here.send(`${PAGE}?app=${APP}`)).text()
				expect(html).toContain('<html lang="cs">')
				expect(html).toContain('Kde jste přihlášeni')
				expect(html).toContain(`<a href="${APP_ORIGIN}/">Zpět do aplikace Notes</a>`)
				expect(html).toContain(`<form method="post" action="${PAGE}?app=${APP}">`)
				const answer = await here.send(`${PAGE}?app=${APP}`, { sign_out: 'others' })
				expect(answer.headers.get('Location')).toBe(`${PAGE}?app=${APP}&done=signed_out_elsewhere#sign-ins`)

				// So do the passkey pages the account page leads to.
				const passkeys = `/auth/passkeys?app=${APP}`
				expect(html).toContain(`action="${passkeys}"`)
				const adding = await (await here.send(passkeys, { step: 'add', label: 'Laptop' })).text()
				expect(adding).toContain('<html lang="cs">')
				expect(adding).toContain(`action="${passkeys}"`)
				expect(adding).toContain(`<a href="${PAGE}?app=${APP}">`)
				// With a passkey to confirm with, adding another and removing one are pages of their own.
				await world.db.prepare(`INSERT INTO passkeys (id, principal_id, credential_id, public_key, sign_count, transports, label, created_at)
					VALUES (?, ?, ?, ?, 0, '[]', 'Laptop', 1700000000)`).bind(`pk-${person.id}`, person.id, `cred-${person.id}`, 'key').run()
				for (const [step, name, value] of [['add', 'label', 'Phone'], ['remove', 'passkey', `pk-${person.id}`]] as const) {
					expect(await (await here.send(passkeys, { step, [name]: value })).text()).toContain(`<a href="${PAGE}?app=${APP}">`)
				}
				expect((await here.send(passkeys, { step: 'add', label: ' ' })).headers.get('Location')).toBe(`${PAGE}?app=${APP}&done=passkey_label#passkeys`)

				const back = encodeURIComponent(`${ISSUER}${PAGE}?app=${APP}`)
				const signedOut = await world.browser().send(`${PAGE}?app=${APP}`)
				expect(signedOut.headers.get('Location')).toBe(`/auth/login?redirect=${back}&locale=cs`)
				// An application IAM does not know names nothing on the page.
				const unknown = await (await here.send(`${PAGE}?app=nowhere`)).text()
				expect(unknown).toContain('<html lang="en">')
				expect(unknown).not.toContain('nowhere')
			} finally {
				await world.reconcile(INVITATIONS_SCHEMA)
			}
		})

		test('a person with more sign-ins than the page shows still sees this one, and can end the rest', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const here = await signIn(world, person.email)
			await world.db.prepare('UPDATE sessions SET created_at = created_at - 100 WHERE principal_id = ?').bind(person.id).run()
			const expiresAt = Math.floor(Date.now() / 1000) + 3_600
			for (let i = 0; i < ACCOUNT_SIGN_INS_SHOWN; i += 1) {
				await world.repositories.sessions.createSession({
					tokenHash: await hashToken(uuidv7()),
					principalId: person.id,
					authenticationMethod: 'password',
					expiresAt,
				})
			}
			const html = await (await here.send(PAGE)).text()
			const listed = rows(html)
			expect(listed).toHaveLength(ACCOUNT_SIGN_INS_SHOWN)
			expect(listed[0]).toContain('this device')
			expect(html).toContain(`Showing the latest ${ACCOUNT_SIGN_INS_SHOWN}.`)
			// Sign-ins of a method the installation has switched off since take no place on the page.
			const second = await signIn(world, person.email, FIREFOX)
			await world.db.prepare('UPDATE sessions SET created_at = created_at - 100 WHERE token_hash = ?')
				.bind(await hashToken(second.cookies.get(SESSION_COOKIE) ?? '')).run()
			const without = world.browser({ services: world.configure({ authentication: { oidc: true, password: false, email: { enabled: true } } }) })
			for (const [name, value] of here.cookies) without.cookies.set(name, value)
			const working = await (await without.send(PAGE)).text()
			expect(rows(working)).toHaveLength(2)
			expect(rows(working)[1]).toContain('Firefox')
			expect(working).not.toContain('Showing the latest')

			await here.send(PAGE, { sign_out: 'others' })
			expect(await live(world, person.id)).toBe(1)
		})
	})
}
