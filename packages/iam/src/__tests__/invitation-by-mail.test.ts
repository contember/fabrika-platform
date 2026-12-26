// Invitations where people sign in by mail (ADR-0102), on both engines: one button enters without a password, reading the link
// spends nothing, a link never signs in an account that exists, and the invitation a person signs in from is accepted once
// they are in, after their second factor, under the inviter's authority at that moment.

import { SESSION_COOKIE } from '@fabrika/auth-core'
import { EmailDeliveryError } from '@fabrika/email'
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { SECOND_FACTOR_COOKIE } from '../auth/second-factor-challenge'
import { DataKeyring } from '../data-key'
import { INVITATION_TTL_SECONDS } from '../membership'
import { hashToken } from '../secret'
import { enterInvitation, inspectInvitation, type InvitationWorld, invitationWorld, openInvitation, readInvitation } from './helpers/mail-invitations'
import {
	APP,
	APP_ORIGIN,
	type Browser,
	confirmSecondFactor,
	DEVICE_COOKIE,
	mailEngines,
	readMail,
	secondFactorCode,
	setCookie,
	visit,
} from './helpers/mail-sign-in'

const LANDING = `${APP_ORIGIN}/`

/** Run `work` so many seconds from now. */
async function after<T>(seconds: number, work: () => Promise<T>): Promise<T> {
	setSystemTime(new Date(Date.now() + seconds * 1000))
	try {
		return await work()
	} finally {
		setSystemTime()
	}
}

const form = (html: string, action: string): string => {
	const start = html.indexOf(`action="${action}`)
	return start === -1 ? '' : html.slice(start, html.indexOf('</form>', start))
}

for (const engine of mailEngines('invitation-by-mail.test.ts')) {
	describe.skipIf(engine.skip)(`an invitation where people sign in by mail (${engine.name})`, () => {
		/** Ask for a sign-in mail from an invitation's page, and return the mail that came. */
		async function askFrom(world: InvitationWorld, browser: Browser, token: string, email: string) {
			const response = await browser.send('/auth/email/start', { invitation: token })
			expect(response.status).toBe(200)
			return readMail(world.outbox.to(email).at(-1))
		}

		test('opening the link a hundred times and reading it five change nothing; the first press enters, the second does not', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			const { token, row } = await world.invite(email, { recipientName: 'Ada <b>Lovelace</b>', label: 'Acme' })
			const scanner = world.browser()
			for (let i = 0; i < 100; i += 1) expect((await openInvitation(scanner)).status).toBe(200)
			// Without scripts nothing can read the link, so the page offers no button that would call it invalid.
			expect(await (await openInvitation(scanner)).text()).toContain('<button type="submit" hidden>')
			for (let i = 0; i < 5; i += 1) {
				const page = await inspectInvitation(scanner, token)
				expect(page.status).toBe(200)
				const html = await page.text()
				expect(html).toContain('Hello, Ada &lt;b&gt;Lovelace&lt;/b&gt;. Acme has access ready in Notes.')
				expect(html).toContain(email)
				expect(form(html, '/auth/invitations/accept')).toContain('>Enter</button>')
				expect(html).not.toContain('type="password"')
				expect(page.headers.get('Content-Security-Policy')).toContain(`form-action 'self' ${APP_ORIGIN};`)
			}
			expect(await world.invitation(row.id)).toEqual(row)
			expect(await world.personAt(email)).toBeNull()
			expect(scanner.cookies.size).toBe(0)

			const browser = world.browser()
			const entered = await enterInvitation(browser, token)
			expect(entered.status).toBe(302)
			expect(entered.headers.get('Location')).toBe(LANDING)
			expect(setCookie(entered, SESSION_COOKIE)).not.toBeNull()
			const again = world.browser()
			const second = await enterInvitation(again, token)
			expect(second.status).toBe(400)
			expect(setCookie(second, SESSION_COOKIE)).toBeNull()
		})

		test("on somebody else's computer the person enters for eight hours, and the browser keeps nothing", async () => {
			const world = await invitationWorld(engine)
			const { token, row } = await world.invite(world.address())
			const browser = world.browser()
			expect(form(await (await inspectInvitation(browser, token)).text(), '/auth/invitations/accept')).toContain('name="ephemeral"')
			const entered = await browser.send('/auth/invitations/accept', { token, ephemeral: '1' })
			expect(entered.status).toBe(302)
			expect(setCookie(entered, SESSION_COOKIE)).not.toContain('Max-Age')
			expect(setCookie(entered, DEVICE_COOKIE)).toBeNull()
			const personId = (await world.invitation(row.id)).accepted_by
			const ends = Number(await world.value('SELECT expires_at - created_at FROM sessions WHERE principal_id = ?', personId))
			expect(ends).toBe(8 * 3_600)
			// The mail this link offers from now on asks the same.
			const used = await (await inspectInvitation(world.browser(), token)).text()
			expect(form(used, '/auth/email/start')).toContain('name="ephemeral"')
			// Signed in here already, the button opens no login and asks nothing.
			expect(form(await (await inspectInvitation(browser, token)).text(), '/auth/invitations/accept')).not.toContain('name="ephemeral"')
		})

		test('entering creates an external person who signs in by mail, with the role and no password', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			const { token, row } = await world.invite(email, { recipientName: 'Ada Lovelace', locale: 'cs' })
			const browser = world.browser()
			const entered = await enterInvitation(browser, token)
			const person = await world.personAt(email)
			if (person === null) throw new Error('nobody was created')
			// The name stays with the invitation: it names no account.
			expect(person).toMatchObject({ affiliation: 'external', label: email, locale: 'cs' })
			expect(person.email_sign_in_at).not.toBeNull()
			expect(person.activated_at).not.toBeNull()
			for (const table of ['password_accounts', 'password_credentials']) {
				expect(await world.rows(`SELECT * FROM ${table} WHERE principal_id = ?`, person.id)).toEqual([])
			}
			expect(await world.roles(person.id)).toEqual(['partner'])
			expect((await world.invitation(row.id)).accepted_by).toBe(person.id)
			expect(await world.reasons(person.id)).toEqual(['invitation_email_login'])
			expect(await world.value('SELECT authentication_method FROM sessions WHERE principal_id = ?', person.id)).toBe('email')
			expect(setCookie(entered, DEVICE_COOKIE)).not.toBeNull()
			const actions = await world.rows('SELECT action, metadata FROM audit_events WHERE principal_id = ? ORDER BY action', person.id)
			expect(actions.map((event) => event['action'])).toEqual(['iam.member.accept', 'iam.principal.create'])
			expect(JSON.stringify(actions)).toContain('\\"emailSignIn\\":true')
			expect(await visit(world.services, (await browser.enter()).session)).toBe(true)

			// And the next time the mail lets them in.
			const later = world.browser()
			await later.ask(email)
			expect((await later.open(readMail(world.outbox.to(email).at(-1)).token)).status).toBe(302)
		})

		test('two presses at once create one person with one role', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			const { token } = await world.invite(email)
			const answers = await Promise.all(Array.from({ length: 6 }, () => enterInvitation(world.browser(), token)))
			expect(answers.filter((answer) => answer.status === 302)).toHaveLength(1)
			expect(answers.filter((answer) => setCookie(answer, SESSION_COOKIE) !== null)).toHaveLength(1)
			expect(await world.rows('SELECT id FROM principals WHERE email = ?', email)).toHaveLength(1)
			expect(await world.roles((await world.personAt(email))?.id ?? '')).toEqual(['partner'])
		})

		test('a used invitation signs nobody in and sends a sign-in mail instead', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			const { token } = await world.invite(email)
			await enterInvitation(world.browser(), token)
			const browser = world.browser()
			// Somebody else's browser learns no more from it than an anonymous one, and is not offered to enter as itself.
			const other = await world.person()
			const theirs = world.browser()
			await theirs.ask(other.email)
			await theirs.open(readMail(world.outbox.to(other.email).at(-1)).token)
			const answers = [
				await inspectInvitation(browser, token),
				await enterInvitation(browser, token),
				await inspectInvitation(theirs, token),
				await enterInvitation(theirs, token),
			]
			for (const response of answers) {
				expect(response.status).toBe(400)
				expect(setCookie(response, SESSION_COOKIE)).toBeNull()
				const html = await response.text()
				expect(html).toContain('You have already used this invitation')
				expect(form(html, '/auth/email/start')).toContain(`name="invitation" value="${token}"`)
			}
			const mail = await askFrom(world, browser, token, email)
			const signedIn = await browser.open(mail.token)
			expect(signedIn.status).toBe(302)
			expect(signedIn.headers.get('Location')).toBe(LANDING)
		})

		test('in the browser of the person who used it, the old mail is a way in', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			const { token } = await world.invite(email)
			const browser = world.browser()
			await enterInvitation(browser, token)
			expect(form(await (await inspectInvitation(browser, token)).text(), '/auth/invitations/accept')).toContain('>Enter</button>')
			const entered = await enterInvitation(browser, token)
			expect([entered.status, entered.headers.get('Location')]).toEqual([302, LANDING])
			expect(await world.logins((await world.personAt(email))?.id ?? '')).toBe(1)
		})

		test('an expired, a cancelled and an unknown link sign nobody in and offer a new mail', async () => {
			const world = await invitationWorld(engine)
			const expired = await world.invite(world.address())
			const cancelled = await world.invite(world.address())
			await world.db.prepare('UPDATE membership_invitations SET revoked_at = 1 WHERE id = ?').bind(cancelled.row.id).run()
			const cases = [
				{ token: expired.token, later: INVITATION_TTL_SECONDS + 1, field: `name="invitation" value="${expired.token}"` },
				{ token: cancelled.token, later: 0, field: `name="invitation" value="${cancelled.token}"` },
				// A link another replaced is unknown too: only the newest hash is kept. The page asks for the address.
				{ token: 'A'.repeat(43), later: 0, field: 'name="email" type="email"' },
				{ token: '"><script>', later: 0, field: 'name="email" type="email"' },
			]
			for (const { token, later, field } of cases) {
				await after(later, async () => {
					const browser = world.browser()
					for (const response of [await inspectInvitation(browser, token), await enterInvitation(browser, token)]) {
						expect(response.status).toBe(400)
						expect(setCookie(response, SESSION_COOKIE)).toBeNull()
						const html = await response.text()
						expect(html).toContain('or we sent a newer one')
						expect(form(html, '/auth/email/start')).toContain(field)
						expect(html).not.toContain('"><script>')
					}
				})
			}
			expect(await world.personAt(expired.row.email)).toBeNull()
			expect(await world.personAt(cancelled.row.email)).toBeNull()
		})

		test('an account that exists is not signed in by the link; the sign-in mail gives it the role, by the link and by the code', async () => {
			const world = await invitationWorld(engine)
			for (const proof of ['link', 'code'] as const) {
				const person = await world.person()
				const { token, row } = await world.invite(person.email)
				const browser = world.browser()
				for (const response of [await inspectInvitation(browser, token), await enterInvitation(browser, token)]) {
					expect(response.status).toBe(200)
					expect(setCookie(response, SESSION_COOKIE)).toBeNull()
					expect(form(await response.text(), '/auth/email/start')).toContain(`name="invitation" value="${token}"`)
				}
				expect(await world.roles(person.id)).toEqual([])
				const mail = await askFrom(world, browser, token, person.email)
				expect(await world.roles(person.id)).toEqual([])
				// The sign-in answers for the invitation's application, whatever another form says.
				const response = proof === 'link'
					? await browser.open(mail.token)
					: await browser.send('/auth/email/code', { app: APP, redirect: '', invitation: token, code: mail.code })
				expect([proof, response.status, response.headers.get('Location')]).toEqual([proof, 302, LANDING])
				expect(await world.roles(person.id)).toEqual(['partner'])
				expect(await world.invitation(row.id)).toMatchObject({ accepted_by: person.id })
			}
		})

		test('whoever holds the link gets a sign-in mail when strangers used the address up, five times', async () => {
			const world = await invitationWorld(engine)
			const person = await world.person()
			const { token } = await world.invite(person.email)
			for (let i = 0; i < 6; i += 1) await world.browser().ask(person.email)
			const before = world.outbox.to(person.email).length
			const ask = (invitation: string) => world.browser().send('/auth/email/start', { app: '', redirect: '', invitation })
			await ask('A'.repeat(43))
			expect(world.outbox.to(person.email)).toHaveLength(before)
			for (let i = 0; i < 6; i += 1) await ask(token)
			expect(world.outbox.to(person.email)).toHaveLength(before + 5)
		})

		test('a new mail in place of one that ran out is still for the invitation', async () => {
			const world = await invitationWorld(engine)
			const person = await world.person()
			const { token, row } = await world.invite(person.email)
			const browser = world.browser()
			const mail = await askFrom(world, browser, token, person.email)
			await after(16 * 60, async () => {
				expect(await (await browser.inspect(mail.token)).text()).toContain(`name="token" value="${mail.token}"`)
				expect((await browser.send('/auth/email/start', { token: mail.token })).status).toBe(200)
				const response = await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
				expect([response.status, response.headers.get('Location')]).toEqual([302, LANDING])
			})
			expect(await world.roles(person.id)).toEqual(['partner'])
			expect((await world.invitation(row.id)).accepted_by).toBe(person.id)
		})

		test("a code typed into another page's form gives the role and goes where that page may", async () => {
			const world = await invitationWorld(engine)
			const person = await world.person()
			const { token } = await world.invite(person.email)
			const browser = world.browser()
			const elsewhere = await browser.ask(person.email, { app: '', redirect: '' })
			const mail = await askFrom(world, browser, token, person.email)
			const response = await browser.send('/auth/email/code', { app: '', redirect: '', email: person.email, code: mail.code })
			expect(response.status).toBe(302)
			expect(elsewhere.headers.get('Content-Security-Policy')).not.toContain(APP_ORIGIN)
			expect(response.headers.get('Location')).not.toStartWith(APP_ORIGIN)
			expect(await world.roles(person.id)).toEqual(['partner'])
		})

		test('accepting with an account leaves what the person may do to sign in as it was', async () => {
			const world = await invitationWorld(engine)
			const person = await world.person('not-allowed')
			const { token } = await world.invite(person.email)
			const browser = world.browser()
			// They sign in with a password, so the page sends them there and offers no mail.
			const page = await inspectInvitation(browser, token)
			expect(page.status).toBe(401)
			expect(form(await page.text(), '/auth/email/start')).toBe('')
			const session = await world.repositories.sessions.createSession({
				tokenHash: await hashToken('a-password-login'),
				principalId: person.id,
				authenticationMethod: 'password',
				expiresAt: Math.floor(Date.now() / 1000) + 3_600,
			})
			browser.cookies.set(SESSION_COOKIE, 'a-password-login')
			expect((await enterInvitation(browser, token)).status).toBe(302)
			expect(session).not.toBe('')
			expect(await world.roles(person.id)).toEqual(['partner'])
			expect((await world.repositories.principals.getPrincipalById(person.id))?.email_sign_in_at).toBeNull()
		})

		test('the inviter who lost the right meanwhile gives nothing: the person is signed in and told', async () => {
			const world = await invitationWorld(engine)
			const person = await world.person()
			const newcomer = world.address()
			const { token, row } = await world.invite(person.email)
			const creating = await world.invite(newcomer)
			const browser = world.browser()
			const mail = await askFrom(world, browser, token, person.email)
			await world.dismissInviter()
			const response = await browser.open(mail.token)
			expect(response.status).toBe(403)
			const html = await response.text()
			expect(html).toContain('can no longer give this role')
			expect(html).toContain(`href="${LANDING}"`)
			expect(setCookie(response, SESSION_COOKIE)).not.toBeNull()
			expect(setCookie(response, DEVICE_COOKIE)).not.toBeNull()
			expect(await world.roles(person.id)).toEqual([])
			expect((await world.invitation(row.id)).accepted_at).toBeNull()
			expect(await world.logins(person.id)).toBe(1)

			// Nobody is created either.
			const refused = await enterInvitation(world.browser(), creating.token)
			expect([refused.status, setCookie(refused, SESSION_COOKIE)]).toEqual([403, null])
			expect(await world.personAt(newcomer)).toBeNull()
		})

		test('an invitation cancelled between the mail and the sign-in gives nothing, and one accepted meanwhile changes nothing', async () => {
			const world = await invitationWorld(engine)
			const cancelled = await world.person()
			const first = await world.invite(cancelled.email)
			const browser = world.browser()
			const mail = await askFrom(world, browser, first.token, cancelled.email)
			await world.db.prepare('UPDATE membership_invitations SET revoked_at = 1 WHERE id = ?').bind(first.row.id).run()
			const response = await browser.open(mail.token)
			expect([response.status, setCookie(response, SESSION_COOKIE) === null]).toEqual([400, false])
			expect(await world.roles(cancelled.id)).toEqual([])

			const accepted = await world.person()
			const second = await world.invite(accepted.email)
			const slow = world.browser()
			const slowMail = await askFrom(world, slow, second.token, accepted.email)
			const quick = world.browser()
			await quick.open((await askFrom(world, quick, second.token, accepted.email)).token)
			const late = await slow.open(slowMail.token)
			expect([late.status, late.headers.get('Location')]).toEqual([302, LANDING])
			expect(await world.roles(accepted.id)).toEqual(['partner'])
		})

		test('a fault while accepting leaves the person signed in and the invitation open', async () => {
			const world = await invitationWorld(engine)
			const person = await world.person()
			const { token } = await world.invite(person.email)
			const browser = world.browser()
			const mail = await askFrom(world, browser, token, person.email)
			const broken = spyOn(world.repositories.membership, 'acceptInvitation').mockRejectedValueOnce(new Error('injected fault'))
			try {
				const response = await browser.open(mail.token)
				expect(response.status).toBe(503)
				expect(await response.text()).toContain('Open the link in the invitation once more.')
				expect(setCookie(response, SESSION_COOKIE)).not.toBeNull()
			} finally {
				broken.mockRestore()
			}
			expect((await enterInvitation(browser, token)).headers.get('Location')).toBe(LANDING)
			expect(await world.roles(person.id)).toEqual(['partner'])
		})

		test('a confirmed second factor comes first: the role follows the code, not the mail', async () => {
			const keyring = new DataKeyring([new Uint8Array(32).fill(5)])
			const world = await invitationWorld(engine, { dataKey: keyring })
			const person = await world.person()
			const secret = await confirmSecondFactor(world, keyring, person)
			const { token, row } = await world.invite(person.email)
			const browser = world.browser()
			const asked = await browser.open((await askFrom(world, browser, token, person.email)).token)
			expect(setCookie(asked, SESSION_COOKIE)).toBeNull()
			expect(setCookie(asked, SECOND_FACTOR_COOKIE)).not.toBeNull()
			expect(await world.roles(person.id)).toEqual([])
			expect((await world.invitation(row.id)).accepted_at).toBeNull()

			const verified = await browser.send('/auth/second-factor', { code: await secondFactorCode(secret) })
			expect([verified.status, verified.headers.get('Location')]).toEqual([302, LANDING])
			expect(await world.roles(person.id)).toEqual(['partner'])
		})

		test('a browser signed in as somebody else is offered to sign out and go on', async () => {
			const world = await invitationWorld(engine)
			for (const kind of ['new', 'account'] as const) {
				const email = kind === 'new' ? world.address() : (await world.person()).email
				const { token, row } = await world.invite(email)
				const other = await world.person()
				const browser = world.browser()
				await browser.ask(other.email)
				await browser.open(readMail(world.outbox.to(other.email).at(-1)).token)
				const session = browser.cookies.get(SESSION_COOKIE)
				for (const response of [await inspectInvitation(browser, token), await enterInvitation(browser, token)]) {
					expect([kind, response.status]).toEqual([kind, 409])
					expect(form(await response.text(), '/auth/invitations/accept')).toContain('name="sign_out" value="1"')
				}
				expect(browser.cookies.get(SESSION_COOKIE)).toBe(session)
				expect((await world.invitation(row.id)).accepted_at).toBeNull()

				const signedOut = await enterInvitation(browser, token, { sign_out: '1' })
				expect(signedOut.status).toBe(200)
				expect(browser.cookies.has(SESSION_COOKIE)).toBe(false)
				expect(await world.value('SELECT COUNT(*) FROM sessions WHERE principal_id = ? AND revoked_at IS NULL', other.id).then(Number)).toBe(0)
				const next = await signedOut.text()
				expect(form(next, kind === 'new' ? '/auth/invitations/accept' : '/auth/email/start')).toContain(`value="${token}"`)
				// The page comes before the button: nothing was accepted by signing out.
				expect((await world.invitation(row.id)).accepted_at).toBeNull()
				expect(await world.roles(other.id)).toEqual([])
			}
		})

		test('a mailbox nobody here holds that asks to sign in gets its invitation again, for as long as it had left', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			const { token, row } = await world.invite(email, { recipientName: 'Ada', message: 'See you there' })
			const browser = world.browser()
			await after(3_600, () => browser.ask(email.toUpperCase()))
			expect(world.outbox.to(email)).toHaveLength(2)
			const message = world.outbox.to(email).at(-1)
			const fresh = readInvitation(message)
			expect(fresh).not.toBe(token)
			expect(message?.text).toContain('See you there')
			expect(await world.invitation(row.id)).toEqual({ ...row, token_hash: await hashToken(fresh) })
			expect(await world.personAt(email)).toBeNull()
			expect(
				await world.rows("SELECT principal_id, metadata FROM audit_events WHERE action = 'iam.member.reinvite' AND metadata LIKE ?", `%${row.id}%`),
			).toEqual([{
				principal_id: null,
				metadata: JSON.stringify({ invitationId: row.id, role: 'partner', reason: 'sign_in_requested' }),
			}])
			// The old link names nothing any more, and the page it opens asks for the address.
			expect((await enterInvitation(world.browser(), token)).status).toBe(400)
			expect((await enterInvitation(world.browser(), fresh)).status).toBe(302)

			// From an old link's own page, the invitation's address is asked for without typing it.
			const second = await world.invite(world.address())
			await world.browser().send('/auth/email/start', { invitation: second.token })
			expect(readInvitation(world.outbox.to(second.row.email).at(-1))).not.toBe(second.token)
		})

		test('the invitation sent again is one that lets the person in, and the one of the application that asked', async () => {
			const world = await invitationWorld(engine)
			const sent = async (email: string) => {
				const before = world.outbox.to(email).length
				await world.browser().ask(email)
				return world.outbox.to(email).length - before
			}
			const closed = await world.invite(world.address())
			await world.db.prepare('UPDATE membership_invitations SET revoked_at = 1 WHERE id = ?').bind(closed.row.id).run()
			expect(await sent(closed.row.email)).toBe(0)
			const expired = await world.invite(world.address())
			expect(await after(INVITATION_TTL_SECONDS + 1, () => sent(expired.row.email))).toBe(0)
			// A role for the organization's own people creates nobody, so its mail would promise what it cannot do.
			const internal = await world.invite(world.address(), {}, { role: 'editor' })
			expect(await sent(internal.row.email)).toBe(0)

			const twice = world.address()
			const elsewhere = await world.invite(twice, {}, { scope: await world.workspace() })
			const newest = await world.invite(twice)
			await world.db.prepare("UPDATE membership_invitations SET app = 'other-app' WHERE id = ?").bind(newest.row.id).run()
			// Nobody at that application may give the role, so its invitation is not the one to send.
			await world.db
				.prepare(
					"INSERT INTO roles (app, role_key, name, permissions, origin, created_at, external, member_scope) VALUES ('other-app', 'partner', 'Partner', '[]', 'app', 1, 1, 'workspace') ON CONFLICT DO NOTHING",
				)
				.run()
			expect(await sent(twice)).toBe(1)
			expect((await world.invitation(elsewhere.row.id)).token_hash).not.toBe(elsewhere.row.token_hash)
			expect((await world.invitation(newest.row.id)).token_hash).toBe(newest.row.token_hash)

			// The application that asked comes first, then the newest; closed ones take no place among the few that are looked at.
			// One that would create nobody takes none either.
			await world.invite(twice, {}, { role: 'editor' })
			const listed = async (app: string | null, limit = 5) =>
				(await world.repositories.membership.listOpenExternalInvitations(twice, app, limit)).map((invitation) => invitation.id)
			expect(await listed(APP)).toEqual([elsewhere.row.id, newest.row.id])
			expect(await listed('other-app')).toEqual([newest.row.id, elsewhere.row.id])
			expect(await listed(null)).toEqual([newest.row.id, elsewhere.row.id])
			await world.db.prepare('UPDATE membership_invitations SET accepted_at = 1 WHERE id = ?').bind(newest.row.id).run()
			expect(await listed(null, 1)).toEqual([elsewhere.row.id])

			const orphan = await world.invite(world.address())
			await world.dismissInviter()
			expect(await sent(orphan.row.email)).toBe(0)
			expect((await world.invitation(orphan.row.id)).token_hash).toBe(orphan.row.token_hash)
		})

		test('an invitation that could not be sent again leaves the link the person has working', async () => {
			const world = await invitationWorld(engine)
			const quiet = spyOn(console, 'error').mockImplementation(() => {})
			const failing = async (email: string, error: Error) => {
				world.outbox.before = () => Promise.reject(error)
				try {
					expect((await world.browser().ask(email)).status).toBe(200)
				} finally {
					world.outbox.before = () => Promise.resolve()
				}
			}
			try {
				const { token, row } = await world.invite(world.address())
				await failing(row.email, new EmailDeliveryError('refused', { code: 'provider_rejected' }))
				expect(await world.invitation(row.id)).toEqual(row)
				expect((await enterInvitation(world.browser(), token)).status).toBe(302)

				// One whose fate nobody knows may be in the mailbox, so the link it holds is the one that works.
				const lost = await world.invite(world.address())
				await failing(lost.row.email, new EmailDeliveryError('no answer', { code: 'request_timeout' }))
				expect((await world.invitation(lost.row.id)).token_hash).not.toBe(lost.row.token_hash)
			} finally {
				quiet.mockRestore()
			}
		})

		test('an invitation whose first mail fails late stays while another mail holds its link, and once accepted', async () => {
			const world = await invitationWorld(engine)
			const quiet = spyOn(console, 'error').mockImplementation(() => {})
			const email = world.address()
			const transport = Promise.withResolvers<void>()
			const sending = Promise.withResolvers<void>()
			world.outbox.before = () => {
				world.outbox.before = () => Promise.resolve()
				sending.resolve()
				return transport.promise
			}
			try {
				const first = world.invite(email)
				await sending.promise
				await world.browser().ask(email)
				const fresh = readInvitation(world.outbox.to(email).at(-1))
				transport.reject(new EmailDeliveryError('refused', { code: 'provider_rejected' }))
				await expect(first).rejects.toThrow('delivery_failed')
				expect((await enterInvitation(world.browser(), fresh)).status).toBe(302)
				const [row] = await world.rows('SELECT id, accepted_by FROM membership_invitations WHERE email = ?', email)
				expect(row?.['accepted_by']).toBe((await world.personAt(email))?.id)
				// Nor does an accepted one go under its own link.
				await world.repositories.membership.deleteInvitation(await world.invitation(String(row?.['id'])))
				expect(await world.rows('SELECT id FROM membership_invitations WHERE email = ?', email)).toHaveLength(1)
				expect(await world.rows("SELECT id FROM audit_events WHERE action = 'iam.member.uninvite' AND metadata LIKE ?", `%${row?.['id']}%`)).toEqual([])
			} finally {
				quiet.mockRestore()
			}
		})

		test('a mail over the installation’s limit is not sent and leaves the link the person has working', async () => {
			const world = await invitationWorld(engine)
			const { token, row } = await world.invite(world.address())
			// The limit is reached between the answer, which only reads it, and the mail, which spends it.
			const key = await hashToken('email-sign-in:installation')
			const now = Math.floor(Date.now() / 1000)
			const browser = world.browser()
			const refused = () => world.value("SELECT COUNT(*) FROM auth_log WHERE reason = 'email_start_throttled'")
			const before = Number(await refused())
			await browser.answer('/auth/email/start', { app: APP, email: row.email })
			await world.db
				.prepare(
					`INSERT INTO password_login_throttles (login_key_hash, window_started_at, attempt_count, blocked_until, updated_at) VALUES (?, ?, 1001, ?, ?)
					ON CONFLICT (login_key_hash) DO UPDATE SET attempt_count = 1001, blocked_until = excluded.blocked_until`,
				)
				.bind(key, now, now + 900, now)
				.run()
			try {
				await browser.work.settle()
				expect(world.outbox.to(row.email)).toHaveLength(1)
				expect(Number(await refused())).toBe(before + 1)
				expect((await enterInvitation(world.browser(), token)).status).toBe(302)
			} finally {
				await world.db.prepare('DELETE FROM password_login_throttles WHERE login_key_hash = ?').bind(key).run()
			}
		})

		test('the answer to an invited address is the answer to an unknown one, and so is what IAM does before it', async () => {
			const world = await invitationWorld(engine)
			const { row } = await world.invite(world.address())
			const ask = async (email: string) => {
				const browser = world.browser()
				const from = world.recording.statements.length
				const response = await browser.answer('/auth/email/start', { app: APP, email })
				const statements = world.recording.statements.slice(from)
				const html = (await response.text()).replaceAll(email, '<address>').replaceAll(/nonce(="|-)[0-9a-f]+/g, 'nonce')
				await browser.work.settle()
				return {
					status: response.status,
					html,
					statements,
					cookies: response.headers.getSetCookie().map((cookie) => cookie.replace(/=[^;]*/, '=')),
					headers: [...response.headers].filter(([name]) => name !== 'set-cookie').map((
						[name, value],
					) => [name, value.replaceAll(/nonce-[0-9a-f]+/g, 'nonce')]),
				}
			}
			expect(await ask(row.email)).toEqual(await ask(world.address()))
			expect(world.outbox.to(row.email)).toHaveLength(2)
		})

		test('an address of the organization is created by no invitation', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			const { token } = await world.invite(email)
			const now = world.configure({ human: { emailDomains: ['partner.test'], emails: [] } })
			const browser = world.browser({ services: now })
			// It is an address single sign-on admits now, so the page asks to sign in.
			for (const response of [await inspectInvitation(browser, token), await enterInvitation(browser, token)]) {
				expect([response.status, setCookie(response, SESSION_COOKIE)]).toEqual([401, null])
			}
			await browser.ask(email)
			expect(world.outbox.to(email)).toHaveLength(1)
			expect(await world.personAt(email)).toBeNull()
		})

		test('a post from another site is refused, and reads and spends nothing', async () => {
			const world = await invitationWorld(engine)
			const { token, row } = await world.invite(world.address())
			for (const path of ['/auth/invitations/accept', '/auth/invitations/inspect']) {
				for (const headers of [{ Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null', 'Sec-Fetch-Site': 'same-site' }]) {
					const response = await world.browser().send(path, { token, sign_out: '1' }, headers)
					expect([path, response.status]).toEqual([path, 403])
					expect(await response.text()).not.toContain(row.email)
				}
			}
			expect(await world.invitation(row.id)).toEqual(row)
			expect((await world.browser().send('/auth/invitations/inspect')).status).toBe(405)
		})

		test('with the method off its route is gone, and the invitation asks for a password', async () => {
			const world = await invitationWorld(engine)
			const { token } = await world.invite(world.address())
			const browser = world.browser({ services: world.configure({ mail: { enabled: false } }) })
			expect((await inspectInvitation(browser, token)).status).toBe(404)
			expect(await (await openInvitation(browser)).text()).not.toContain('/auth/invitations/inspect')
			expect(await (await enterInvitation(browser, token)).text()).toContain('type="password"')
		})

		test('the mail says how the person enters, and promises no password', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			await world.invite(email)
			expect(world.outbox.to(email).at(-1)?.text).toContain('You need no password.')
			expect(world.outbox.to(email).at(-1)?.text).not.toContain('choose a password')
		})

		test('the name of the person is one short line, kept by a resend that names none', async () => {
			const world = await invitationWorld(engine)
			const email = world.address()
			const { row } = await world.invite(email, { recipientName: 'Ada' })
			expect(row.recipient_name).toBe('Ada')
			expect((await world.invite(email, { resend: true })).row.recipient_name).toBe('Ada')
			expect((await world.invite(email, { resend: true, recipientName: 'Ada Lovelace' })).row.recipient_name).toBe('Ada Lovelace')
			for (const recipientName of ['x'.repeat(101), 'Ada\nLovelace', 'Ada\u0007']) {
				await expect(world.invite(world.address(), { recipientName })).rejects.toThrow('invalid')
			}
			expect((await world.invite(world.address(), { recipientName: 'x'.repeat(100) })).row.recipient_name).toHaveLength(100)
		})
	})
}
