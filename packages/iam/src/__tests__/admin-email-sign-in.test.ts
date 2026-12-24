// What an administrator decides about signing in by mail (ADR-0102), on both engines: a person's permission, given and taken
// with the sign-ins it opened, every external person's at once, and a link sent to a person, which works like the one they ask
// for themselves and carries no code.

import { SESSION_COOKIE } from '@fabrika/auth-core'
import { uuidv7 } from '@fabrika/platform'
import { describe, expect, setSystemTime, test } from 'bun:test'
import { AdminUseCaseError, adminUseCases } from '../admin/handlers'
import { SECOND_FACTOR_COOKIE } from '../auth/second-factor-challenge'
import { DataKeyring } from '../data-key'
import type { PrincipalRow } from '../db'
import { hashToken } from '../secret'
import type { Services } from '../services'
import { invitationWorld } from './helpers/mail-invitations'
import {
	APP,
	APP_ORIGIN,
	confirmSecondFactor,
	mailEngines,
	type MailWorld,
	mailWorld,
	readMail,
	secondFactorCode,
	setCookie,
	visit,
} from './helpers/mail-sign-in'

const NOTES = `${APP_ORIGIN}/`

/** A code as the mail and the pages show it, by four, or written together. */
const CODE = /(?<![\w-])\d{4} ?\d{4}(?![\w-])/

/** Run `work` so many seconds from now. */
async function after<T>(seconds: number, work: () => Promise<T>): Promise<T> {
	setSystemTime(new Date(Date.now() + seconds * 1000))
	try {
		return await work()
	} finally {
		setSystemTime()
	}
}

async function refusal(run: Promise<unknown>): Promise<[number, string]> {
	const cause = await run.then(() => null, (error: unknown) => error)
	if (cause instanceof AdminUseCaseError) return [cause.httpStatus, cause.message]
	throw cause ?? new Error('it was not refused')
}

/** The token of a link an administrator sent. */
function sentToken(world: MailWorld, address: string): string {
	const text = world.outbox.to(address).at(-1)?.text ?? ''
	const token = /https:\/\/iam\.example\.test\/auth\/email\/open\S*#token=([A-Za-z0-9_-]{43})/.exec(text)?.[1]
	if (token === undefined) throw new Error('no link in the mail')
	return token
}

for (const engine of mailEngines('admin-email-sign-in.test.ts')) {
	describe.skipIf(engine.skip)(`an administrator and signing in by mail (${engine.name})`, () => {
		const administrator = async (
			world: MailWorld,
			options: { services?: Services; administration?: Parameters<typeof adminUseCases.getEmailSignIn>[0]['administration'] } = {},
		) => {
			const admin = await world.repositories.principals.createUser(`sub-${uuidv7()}`, `admin-${uuidv7()}@example.test`)
			return {
				services: options.services ?? world.services,
				request: new Request('https://iam.example.test/admin/rpc', { method: 'POST' }),
				url: new URL('https://iam.example.test/admin/rpc'),
				admin: { id: admin.id, type: 'user' as const, label: 'Admin', permissions: [], session: true },
				administration: options.administration ?? { kind: 'installation' as const },
				app: 'fabrika-iam',
				requestId: uuidv7(),
				client: { ip: null, userAgent: null },
				ctx: { waitUntil() {} },
			}
		}
		const stateOf = async (world: MailWorld, person: PrincipalRow) =>
			(await adminUseCases.getPrincipal(await administrator(world), { principalId: person.id })).authentication.email.state
		const audited = (world: MailWorld, person: PrincipalRow) =>
			world.rows("SELECT action, metadata FROM audit_events WHERE resource_id = ? AND action LIKE 'iam.email_sign_in.%' ORDER BY id", person.id)
		const mayEnter = async (world: MailWorld, email: string): Promise<boolean> => {
			const before = world.outbox.to(email).length
			const browser = world.browser()
			await browser.ask(email)
			const mail = world.outbox.to(email)[before]
			if (mail === undefined || !mail.text.includes('#token=')) return false
			return setCookie(await browser.open(readMail(mail).token), SESSION_COOKIE) !== null
		}

		test('gives a person the permission once, and they sign in', async () => {
			const world = await mailWorld(engine)
			const person = await world.person('not-allowed')
			expect(await stateOf(world, person)).toBe('disabled')
			expect(await mayEnter(world, person.email)).toBe(false)
			for (let i = 0; i < 2; i += 1) {
				expect(await adminUseCases.enableEmailSignIn(await administrator(world), { principalId: person.id })).toEqual({ ok: true })
			}
			expect(await stateOf(world, person)).toBe('enabled')
			expect(await mayEnter(world, person.email)).toBe(true)
			expect(await audited(world, person)).toEqual([{ action: 'iam.email_sign_in.enable', metadata: null }])
		})

		test('takes it with the sign-ins and the mails it opened, and leaves the person’s other sign-ins', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const browser = world.browser()
			await browser.ask(person.email)
			await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
			const { session } = await browser.enter()
			const waiting = world.browser()
			await waiting.ask(person.email)
			const open = readMail(world.outbox.to(person.email).at(-1))
			await world.repositories.sessions.createSession({
				tokenHash: await hashToken(uuidv7()),
				principalId: person.id,
				authenticationMethod: 'password',
				expiresAt: Math.floor(Date.now() / 1000) + 3_600,
			})

			await adminUseCases.disableEmailSignIn(await administrator(world), { principalId: person.id })
			expect(await stateOf(world, person)).toBe('disabled')
			expect(await visit(world.services, session)).toBe(false)
			expect(
				await world.rows('SELECT DISTINCT authentication_method FROM sessions WHERE principal_id = ? AND revoked_at IS NULL', person.id),
			).toEqual([{ authentication_method: 'password' }])
			// Given back a moment later, the permission revives neither the mail nor a session.
			await adminUseCases.enableEmailSignIn(await administrator(world), { principalId: person.id })
			expect(setCookie(await waiting.open(open.token), SESSION_COOKIE)).toBeNull()
			expect(await visit(world.services, session)).toBe(false)

			await adminUseCases.disableEmailSignIn(await administrator(world), { principalId: person.id })
			await adminUseCases.disableEmailSignIn(await administrator(world), { principalId: person.id })
			expect((await audited(world, person)).map((event) => event['action'])).toEqual([
				'iam.email_sign_in.disable',
				'iam.email_sign_in.enable',
				'iam.email_sign_in.disable',
			])
		})

		test('given back, the permission revives no link, no code, no sent link and no sign-in that waited for its second factor', async () => {
			const keyring = new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))])
			const world = await mailWorld(engine, { dataKey: keyring })
			const person = await world.person()
			const secret = await confirmSecondFactor(world, keyring, person)
			const asked = async () => {
				const browser = world.browser()
				await browser.ask(person.email)
				return { browser, mail: readMail(world.outbox.to(person.email).at(-1)) }
			}
			const waiting = await asked()
			await waiting.browser.open(waiting.mail.token)
			expect(waiting.browser.cookies.has(SECOND_FACTOR_COOKIE)).toBe(true)
			const byLink = await asked()
			const byCode = await asked()
			await adminUseCases.sendSignInLink(await administrator(world), { principalId: person.id })
			const sent = sentToken(world, person.email)

			await adminUseCases.disableEmailSignIn(await administrator(world), { principalId: person.id })
			await adminUseCases.enableEmailSignIn(await administrator(world), { principalId: person.id })

			await waiting.browser.send('/auth/second-factor', { code: await secondFactorCode(secret) })
			await byLink.browser.open(byLink.mail.token)
			await byCode.browser.enterCode(person.email, byCode.mail.code)
			const reader = world.browser()
			await reader.open(sent)
			expect([byLink.browser, byCode.browser, reader].filter((browser) => browser.cookies.has(SECOND_FACTOR_COOKIE))).toEqual([])
			expect(await world.logins(person.id)).toBe(0)
			// A mail of its own signs them in again.
			const anew = await asked()
			await anew.browser.open(anew.mail.token)
			expect(anew.browser.cookies.has(SECOND_FACTOR_COOKIE)).toBe(true)
		})

		test('refuses it to whom the method does not serve, and says which', async () => {
			const world = await mailWorld(engine)
			const [internal, external] = [await world.person('internal'), await world.person('not-allowed')]
			const c = await administrator(world)
			expect(await stateOf(world, internal)).toBe('external_only')
			const only = 'this installation lets only external people sign in by e-mail'
			expect(await refusal(adminUseCases.enableEmailSignIn(c, { principalId: internal.id }))).toEqual([409, only])
			expect(await refusal(adminUseCases.sendSignInLink(c, { principalId: internal.id }))).toEqual([409, only])
			expect(await refusal(adminUseCases.sendSignInLink(c, { principalId: external.id }))).toEqual([409, 'the person may not sign in by e-mail yet'])
			expect(await refusal(adminUseCases.enableEmailSignIn(c, { principalId: uuidv7() }))).toEqual([404, 'principal not found'])
			const service = await world.repositories.principals.createService('machine')
			expect(await refusal(adminUseCases.enableEmailSignIn(c, { principalId: service.id }))).toEqual([
				400,
				'signing in by e-mail is available only for users',
			])
			await world.repositories.principals.disablePrincipal(external.id)
			expect(await refusal(adminUseCases.enableEmailSignIn(c, { principalId: external.id }))).toEqual([409, 'principal is disabled'])

			const everyone = await administrator(world, { services: world.configure({ mail: { audience: 'everyone' } }) })
			expect(await adminUseCases.enableEmailSignIn(everyone, { principalId: internal.id })).toEqual({ ok: true })

			const off = await administrator(world, { services: world.configure({ mail: { enabled: false } }) })
			const unavailable = 'signing in by e-mail is not available'
			expect(await refusal(adminUseCases.enableEmailSignIn(off, { principalId: internal.id }))).toEqual([409, unavailable])
			expect(await refusal(adminUseCases.sendSignInLink(off, { principalId: internal.id }))).toEqual([409, unavailable])
			expect(await refusal(adminUseCases.enableExternalsEmailSignIn(off, { expected: 1 }))).toEqual([409, unavailable])
			expect(await refusal(adminUseCases.invitePrincipal(off, { email: 'a@example.test', emailSignIn: true }))).toEqual([409, unavailable])
			expect((await adminUseCases.getPrincipal(off, { principalId: internal.id })).authentication.email.state).toBe('unavailable')
			// Taking it away narrows, so it waits for nothing.
			expect(await adminUseCases.disableEmailSignIn(off, { principalId: internal.id })).toEqual({ ok: true })
		})

		test('the permission is for the mailbox the administrator saw', async () => {
			const world = await mailWorld(engine)
			const person = await world.person('not-allowed')
			expect(await world.repositories.principals.enableEmailSignIn(person.id, 'another@example.test')).toBe(false)
			expect(await stateOf(world, person)).toBe('disabled')
		})

		test('gives it to every external person at once, when they are as many as were confirmed', async () => {
			const world = await mailWorld(engine)
			// The Postgres half shares its schema with the other tests.
			await world.db.prepare("UPDATE principals SET email_sign_in_at = 1 WHERE affiliation = 'external'").run()
			const people = [await world.person('not-allowed'), await world.person('not-allowed'), await world.person('not-allowed')]
			const allowed = await world.person()
			const internal = await world.repositories.principals.createUser(`sub-${uuidv7()}`, `internal-${uuidv7()}@example.test`)
			const disabled = await world.person('not-allowed')
			await world.repositories.principals.disablePrincipal(disabled.id)
			const c = await administrator(world)
			const before = await adminUseCases.getEmailSignIn(c)
			expect(before).toMatchObject({ enabled: true, audience: 'external', sessionDays: 90, people: { externalsWithout: 3 } })

			for (const expected of [2, 4]) {
				expect(await refusal(adminUseCases.enableExternalsEmailSignIn(c, { expected }))).toEqual([
					409,
					'the number of external people without it has changed',
				])
			}
			expect((await adminUseCases.getEmailSignIn(c)).people?.externalsWithout).toBe(3)
			expect(await adminUseCases.enableExternalsEmailSignIn(c, { expected: 3 })).toEqual({ enabled: 3 })
			for (const person of people) expect(await stateOf(world, person)).toBe('enabled')
			for (const person of [internal, disabled]) {
				expect((await world.repositories.principals.getPrincipalById(person.id))?.email_sign_in_at).toBeNull()
			}
			expect((await world.repositories.principals.getPrincipalById(allowed.id))?.email_sign_in_at).toBe(1)
			expect(await adminUseCases.getEmailSignIn(c)).toEqual({
				...before,
				people: { permitted: (before.people?.permitted ?? 0) + 3, externalsWithout: 0 },
			})
			expect(
				await world.rows("SELECT metadata FROM audit_events WHERE action = 'iam.email_sign_in.enable_externals' AND principal_id = ?", c.admin.id),
			).toEqual([{ metadata: '{"people":3}' }])
		})

		test('a person disabled at the same moment is counted by neither the number nor the write', async () => {
			const world = await mailWorld(engine)
			await world.db.prepare("UPDATE principals SET email_sign_in_at = 1 WHERE affiliation = 'external'").run()
			const people = [await world.person('not-allowed'), await world.person('not-allowed'), await world.person('not-allowed')]
			const [leaving] = people
			const c = await administrator(world)
			const disabling = world.db.batch([
				world.db.prepare('UPDATE principals SET disabled_at = 1 WHERE id = ?').bind(leaving?.id ?? ''),
				...(engine.name === 'Postgres' ? [world.db.prepare('SELECT pg_sleep(0.6)::text')] : []),
			])
			await new Promise((resolve) => setTimeout(resolve, 200))
			expect(await refusal(adminUseCases.enableExternalsEmailSignIn(c, { expected: 3 }))).toEqual([
				409,
				'the number of external people without it has changed',
			])
			await disabling
			expect(await adminUseCases.enableExternalsEmailSignIn(c, { expected: 2 })).toEqual({ enabled: 2 })
		})

		test('an invited person may have it from the start, and their first sign-in activates them', async () => {
			const world = await mailWorld(engine)
			const c = await administrator(world)
			const email = `invited-${uuidv7()}@example.test`
			const invited = await adminUseCases.invitePrincipal(c, { email, affiliation: 'external', emailSignIn: true })
			expect(invited.status).toBe('invited')
			expect(await mayEnter(world, email)).toBe(true)
			expect((await adminUseCases.getPrincipal(c, { principalId: invited.id })).status).toBe('active')
			expect(await world.value("SELECT metadata FROM audit_events WHERE action = 'iam.principal.invite' AND resource_id = ?", invited.id)).toBe(
				'{"affiliation":"external","emailSignIn":true}',
			)
			expect(await refusal(adminUseCases.invitePrincipal(c, { email: `x-${email}`, emailSignIn: true }))).toEqual([
				409,
				'this installation lets only external people sign in by e-mail',
			])
			const plain = await adminUseCases.invitePrincipal(c, { email: `y-${email}`, affiliation: 'external' })
			expect(await world.value('SELECT email_sign_in_at FROM principals WHERE id = ?', plain.id)).toBeNull()
		})

		test('sends a person a link that signs them in where they open it, once, and no code', async () => {
			const world = await invitationWorld(engine)
			const person = await world.person()
			await world.repositories.grants.createGrant({
				principalId: person.id,
				app: APP,
				roleKey: 'partner',
				scopeType: 'workspace',
				scopeValue: world.scope.value,
			})
			const c = await administrator(world)
			const own = world.browser()
			await own.ask(person.email)
			const asked = readMail(world.outbox.to(person.email).at(-1))

			const sent = await adminUseCases.sendSignInLink(c, { principalId: person.id, app: APP })
			expect(sent).toEqual({ email: person.email, expiresAt: sent.expiresAt })
			const message = world.outbox.to(person.email).at(-1)
			expect(message?.text).toContain('An administrator sent you this link')
			expect(message?.text.replace(/#token=\S+/, '')).not.toMatch(CODE)
			const token = sentToken(world, person.email)
			const browser = world.browser()
			const page = await (await browser.inspect(token)).text()
			expect(page).toContain(person.email)
			expect(page).toContain('name="ephemeral"')
			// No browser asked, so there is nowhere to type a code and nothing to say about who asked.
			expect(page).not.toMatch(CODE)
			expect(page).not.toContain('asked')
			const opened = await browser.open(token)
			expect([opened.status, opened.headers.get('Location')]).toEqual([302, NOTES])
			expect(setCookie(await world.browser().open(token), SESSION_COOKIE)).toBeNull()
			// It ended nothing the person asked for themselves.
			expect(setCookie(await own.open(asked.token), SESSION_COOKIE)).not.toBeNull()
			expect(await audited(world, person)).toEqual([{ action: 'iam.email_sign_in.send', metadata: JSON.stringify({ app: APP }) }])
		})

		test('a newer sent link ends the one before, and one opened too late offers a new mail without asking for the address', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const other = await world.person()
			const c = await administrator(world)
			const send = async (to: typeof person) => {
				await adminUseCases.sendSignInLink(c, { principalId: to.id })
				return sentToken(world, to.email)
			}
			const theirs = await send(other)
			const first = await send(person)
			const second = await send(person)
			expect(setCookie(await world.browser().open(first), SESSION_COOKIE)).toBeNull()
			await after(16 * 60, async () => {
				const browser = world.browser()
				const late = await browser.open(second)
				expect(setCookie(late, SESSION_COOKIE)).toBeNull()
				expect(await late.text()).toContain(`name="token" value="${second}"`)
				await browser.send('/auth/email/start', { token: second })
				expect(setCookie(await browser.open(readMail(world.outbox.to(person.email).at(-1)).token), SESSION_COOKIE)).not.toBeNull()
			})
			expect(setCookie(await world.browser().open(theirs), SESSION_COOKIE)).not.toBeNull()
		})

		test('five links in fifteen minutes to one person, whatever others asked for their address; a failed send is recorded', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const c = await administrator(world)
			for (let i = 0; i < 7; i += 1) await world.browser().ask(person.email)
			for (let i = 0; i < 5; i += 1) await adminUseCases.sendSignInLink(c, { principalId: person.id })
			expect(await refusal(adminUseCases.sendSignInLink(c, { principalId: person.id }))).toEqual([
				429,
				'too many sign-in links were sent; try again in 15 minutes',
			])

			const unlucky = await world.person()
			world.outbox.before = () => Promise.reject(new Error(`the provider refused ${unlucky.email}`))
			expect(await refusal(adminUseCases.sendSignInLink(c, { principalId: unlucky.id }))).toEqual([502, 'the sign-in link could not be sent'])
			expect(await audited(world, unlucky)).toEqual([{ action: 'iam.email_sign_in.delivery_failed', metadata: null }])
		})

		test('counts who the method lets in: external people, or everybody where it is for everybody', async () => {
			const world = await mailWorld(engine)
			const [external, everyone] = [
				await administrator(world),
				await administrator(world, { services: world.configure({ mail: { audience: 'everyone' } }) }),
			]
			const permitted = async () => [
				(await adminUseCases.getEmailSignIn(external)).people?.permitted ?? -1,
				(await adminUseCases.getEmailSignIn(everyone)).people?.permitted ?? -1,
			]
			const [externalBefore = 0, everyoneBefore = 0] = await permitted()
			await world.person('internal')
			expect(await permitted()).toEqual([externalBefore, everyoneBefore + 1])
			await world.person()
			expect(await permitted()).toEqual([externalBefore + 1, everyoneBefore + 2])
		})

		test("a sent link counts to the installation's mails, and a full installation sends none", async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const c = await administrator(world)
			const key = await hashToken('email-sign-in:installation')
			await world.db.prepare('DELETE FROM password_login_throttles WHERE login_key_hash = ?').bind(key).run()
			try {
				await adminUseCases.sendSignInLink(c, { principalId: person.id })
				expect(await world.value('SELECT attempt_count FROM password_login_throttles WHERE login_key_hash = ?', key)).toBe(1)
				await world.db.prepare('UPDATE password_login_throttles SET attempt_count = 1000 WHERE login_key_hash = ?').bind(key).run()
				expect((await refusal(adminUseCases.sendSignInLink(c, { principalId: person.id })))[0]).toBe(429)
				expect(world.outbox.to(person.email)).toHaveLength(1)
			} finally {
				await world.db.prepare('DELETE FROM password_login_throttles WHERE login_key_hash = ?').bind(key).run()
			}
		})

		test('a user administrator acts on the people of its applications, and never on the whole installation', async () => {
			const world = await invitationWorld(engine)
			const person = () => world.repositories.principals.createUser(`sub-${uuidv7()}`, `person-${uuidv7()}@example.test`)
			const [theirs, elsewhere] = [await person(), await person()]
			await world.repositories.grants.createGrant({ principalId: theirs.id, app: APP, roleKey: 'starter' })
			await world.repositories.grants.createGrant({ principalId: elsewhere.id, app: 'other', roleKey: 'viewer' })
			const services = world.configure({ mail: { audience: 'everyone' } })
			const c = await administrator(world, { services, administration: { kind: 'users', apps: [APP] } })
			expect(await adminUseCases.getEmailSignIn(c)).toEqual({ enabled: true, audience: 'everyone', sessionDays: 90, people: null })
			expect(await adminUseCases.enableEmailSignIn(c, { principalId: theirs.id })).toEqual({ ok: true })
			expect((await adminUseCases.sendSignInLink(c, { principalId: theirs.id, app: APP })).email).toBe(theirs.email ?? '')
			for (
				const refused of [
					() => adminUseCases.enableEmailSignIn(c, { principalId: elsewhere.id }),
					() => adminUseCases.disableEmailSignIn(c, { principalId: elsewhere.id }),
					() => adminUseCases.sendSignInLink(c, { principalId: elsewhere.id }),
					() => adminUseCases.sendSignInLink(c, { principalId: theirs.id, app: 'other' }),
					() => adminUseCases.enableExternalsEmailSignIn(c, { expected: 1 }),
				]
			) {
				expect((await refusal(refused()))[0]).toBe(403)
			}
		})
	})
}
