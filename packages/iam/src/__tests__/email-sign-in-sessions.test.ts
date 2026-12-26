// The session a sign-in by mail opens (ADR-0102), on both engines: a confirmed second factor is still asked for, the end
// moves with the visits and never past a year, a sign-in on somebody else's computer does not move and leaves nothing on
// it, and whatever takes a person's access away takes the open mails with it.

import { SESSION_COOKIE } from '@fabrika/auth-core'
import { unusedDatabase } from '@fabrika/platform/testing'
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { createIamApp } from '../app'
import { openMailSignIns } from '../auth'
import { LOGIN_ARRIVAL_COOKIE } from '../auth/login-arrival'
import { SECOND_FACTOR_COOKIE } from '../auth/second-factor-challenge'
import { DataKeyring } from '../data-key'
import type { Env } from '../env'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import type { AuditEventInput, SqlChange } from '../repositories/audit'
import { resolveUserPrincipal } from '../resolve'
import { ScimError, stateOf } from '../scim/resource'
import { saveUser } from '../scim/users'
import { hashToken } from '../secret'
import { generateRecoveryCodes, recoveryCodeHash, totpCode, totpStep } from '../totp'
import { adminTokenFor, TEST_SIGNING_KEYS } from './helpers/harness'
import {
	type Browser,
	confirmSecondFactor,
	DEVICE_COOKIE,
	ISSUER,
	mailEngines,
	type MailWorld,
	mailWorld,
	readMail,
	RETURN_URL,
	secondFactorCode,
	setCookie,
	visit,
} from './helpers/mail-sign-in'

const HOUR = 3_600
const DAY = 24 * HOUR
const YEAR = 365 * DAY

/** Run `work` so many seconds from now. */
async function after<T>(seconds: number, work: () => Promise<T>): Promise<T> {
	setSystemTime(new Date(Date.now() + seconds * 1000))
	try {
		return await work()
	} finally {
		setSystemTime()
	}
}

const maxAge = (header: string | null): number | null => {
	const value = /; Max-Age=(\d+)/.exec(header ?? '')?.[1]
	return value === undefined ? null : Number(value)
}

for (const engine of mailEngines('email-sign-in-sessions.test.ts')) {
	describe.skipIf(engine.skip)(`sessions of a sign-in by mail (${engine.name})`, () => {
		async function signedIn(world: MailWorld, fields: Record<string, string> = {}, services = world.services) {
			const person = await world.person()
			const browser = world.browser({ services })
			await browser.ask(person.email, fields)
			const response = await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
			expect(response.status).toBe(302)
			return { person, browser, response }
		}

		const ends = async (world: MailWorld, session: string) => {
			const [row] = await world.rows(
				'SELECT c.expires_at AS child, p.expires_at AS parent, c.last_used_at AS used FROM sessions c JOIN sessions p ON p.id = c.parent_session_id WHERE c.token_hash = ?',
				await hashToken(session),
			)
			return row
		}

		test('visits on day 0, 29 and 95 keep the person signed in', async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			const { session, expiresAt } = await browser.enter()
			// The application's cookie outlives every move of the row that decides.
			expect(expiresAt - Math.floor(Date.now() / 1000)).toBeGreaterThan(YEAR - 60)
			expect(await visit(world.services, session)).toBe(true)
			expect(await after(29 * DAY, () => visit(world.services, session))).toBe(true)
			expect(await after(95 * DAY, () => visit(world.services, session))).toBe(true)
			expect(await after(95 * DAY, async () => (await browser.enter()).session)).not.toBe('')
		})

		test("an application's session opened in the login's last hours moves the end it took over at its first visit", async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			await browser.enter()
			const { session } = await after(89 * DAY + 12 * HOUR, () => browser.enter())
			expect(await after(89 * DAY + 12 * HOUR, () => visit(world.services, session))).toBe(true)
			const moved = await ends(world, session)
			expect(moved?.['parent']).toBe(moved?.['child'])
			expect(await after(120 * DAY, () => visit(world.services, session))).toBe(true)

			// A day's setting moves an end more than half a day behind, so the same holds within hours.
			const day = world.configure({ mail: { sessionSeconds: DAY } })
			const other = await signedIn(world, {}, day)
			await other.browser.enter()
			const second = await after(13 * HOUR, () => other.browser.enter())
			const before = await ends(world, second.session)
			expect(await after(13 * HOUR, () => visit(day, second.session))).toBe(true)
			const later = await ends(world, second.session)
			expect(Number(later?.['parent']) - Number(before?.['parent'])).toBeGreaterThan(12 * HOUR)
			expect(await after(36 * HOUR, () => visit(day, second.session))).toBe(true)
		})

		test("in the year's last months a new session still takes the whole of it", async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			const { session } = await browser.enter()
			// The last recorded visit leaves the end half a day short of the year.
			for (const day of [70, 140, 210, 274.5]) expect(await after(day * DAY, () => visit(world.services, session))).toBe(true)
			const last = await after(364.25 * DAY, () => browser.enter())
			expect(await after(364.25 * DAY, () => visit(world.services, last.session))).toBe(true)
			// At the year's end there is no further to move, so the next token writes nothing.
			const moved = await ends(world, last.session)
			expect(await after(364.5 * DAY, () => visit(world.services, last.session))).toBe(true)
			expect(await ends(world, last.session)).toEqual(moved)
			expect(await after(364.75 * DAY, () => visit(world.services, last.session))).toBe(true)
			expect(await after(YEAR + 60, () => visit(world.services, last.session))).toBe(false)
		})

		test("signing in where somebody else is signed in ends that person's login, and their application's session with it", async () => {
			const world = await mailWorld(engine)
			const first = await signedIn(world)
			const theirs = await first.browser.enter()
			const elsewhere = world.browser()
			const person = await world.person()
			await elsewhere.ask(person.email)
			const { token } = readMail(world.outbox.to(person.email).at(-1))
			// Reading the link leaves the login that is there alone, and says whose it is and who comes in its place.
			const warned = await (await first.browser.inspect(token)).text()
			expect(warned).toContain(`This browser is signed in as ${first.person.email}. That sign-in ends`)
			expect(warned).toContain(`You are signing in as <strong>${person.email}</strong>`)
			expect(await (await world.browser().inspect(token)).text()).not.toMatch(/signed in as|signed in here/)
			expect(await visit(world.services, theirs.session)).toBe(true)
			expect((await first.browser.open(token)).status).toBe(302)
			// The application finds its session ended and starts a sign-in, which enters as the person who signed in here.
			expect(await visit(world.services, theirs.session)).toBe(false)
			expect(await world.reasons(first.person.id)).toEqual(['email_link_login', 'handoff', 'replaced_by_email_login'])
			const mine = await first.browser.enter()
			expect(await world.value('SELECT principal_id FROM sessions WHERE token_hash = ?', await hashToken(mine.session))).toBe(person.id)

			// So does an earlier login of the same person, or the next one would end only the last: here on a computer that they
			// now say is not theirs.
			await elsewhere.ask(person.email)
			const again = readMail(world.outbox.to(person.email).at(-1)).token
			const own = await (await first.browser.inspect(again)).text()
			expect(own).toContain('You are signed in here already.')
			expect(own).not.toContain('This browser is signed in as')
			expect((await first.browser.open(again, { ephemeral: '1' })).status).toBe(302)
			expect(await visit(world.services, mine.session)).toBe(false)
			expect((await first.browser.enter()).ephemeral).toBe(true)
		})

		test('a login that cannot be opened leaves the one that is there', async () => {
			const world = await mailWorld(engine)
			const first = await signedIn(world)
			const theirs = await first.browser.enter()
			const person = await world.person()
			await first.browser.ask(person.email)
			const { token } = readMail(world.outbox.to(person.email).at(-1))
			const { sessions } = world.repositories
			const statements = sessions.createSessionStatements.bind(sessions)
			const failing = spyOn(sessions, 'createSessionStatements').mockImplementation((...input) => [
				...statements(...input),
				world.recording.prepare('INSERT INTO no_such_table (id) VALUES (1)'),
			])
			const quiet = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const refused = await first.browser.open(token)
				expect(refused.status).toBe(503)
				expect(setCookie(refused, SESSION_COOKIE)).toBeNull()
			} finally {
				failing.mockRestore()
				quiet.mockRestore()
			}
			expect(await world.logins(person.id)).toBe(0)
			expect(await visit(world.services, theirs.session)).toBe(true)
		})

		test('two sessions opened from a login near its end both go on after a visit', async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			await browser.enter()
			const [first, second] = await after(89.5 * DAY, async () => {
				const entered = [await browser.enter(), await browser.enter()] as const
				// The first visit moves the login too, and the second session must not take that for its own.
				for (const { session } of entered) expect(await visit(world.services, session)).toBe(true)
				return entered
			})
			for (const { session } of [first, second]) expect(await after(91 * DAY, () => visit(world.services, session))).toBe(true)
		})

		test('without a visit the session ends after ninety days, in the application and at IAM', async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			const { session } = await browser.enter()
			expect(await after(91 * DAY, () => visit(world.services, session))).toBe(false)
			await expect(after(91 * DAY, () => browser.enter())).rejects.toThrow('the sign-in page asked')
		})

		test('a year after the sign-in the session ends whatever the visits', async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			const { session } = await browser.enter()
			for (let day = 60; day < 365; day += 60) expect(await after(day * DAY, () => visit(world.services, session))).toBe(true)
			expect(await after(YEAR - HOUR, () => visit(world.services, session))).toBe(true)
			expect(await after(YEAR + 60, () => visit(world.services, session))).toBe(false)
			await expect(after(YEAR + 60, () => browser.enter())).rejects.toThrow('the sign-in page asked')
		})

		test('a shorter setting ends the sessions it finds, and a longer one does not bring them back', async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			const { session } = await browser.enter()
			const week = world.configure({ mail: { sessionSeconds: 7 * DAY } })
			expect(await after(6 * DAY, () => visit(week, session))).toBe(true)
			expect(await after(12 * DAY, () => visit(week, session))).toBe(true)
			expect(await after(20 * DAY, () => visit(week, session))).toBe(false)
			expect(await after(20 * DAY, () => visit(world.services, session))).toBe(false)
		})

		test('ten tokens within an hour move the end at most once, and so do ten at once', async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			const { session } = await browser.enter()
			const slides = spyOn(world.repositories.sessions, 'recordVisit')
			try {
				for (let i = 0; i < 10; i += 1) expect(await after(i * 360, () => visit(world.services, session))).toBe(true)
				expect(slides).toHaveBeenCalledTimes(0)
				for (let i = 0; i < 10; i += 1) await after(2 * DAY + i * 360, () => visit(world.services, session))
				expect(slides).toHaveBeenCalledTimes(1)
				const start = await ends(world, session)
				await after(4 * DAY, () => Promise.all(Array.from({ length: 10 }, () => visit(world.services, session))))
				// Several may ask at once; the statement moves the application's row and the login's once.
				const moves = await Promise.all(slides.mock.results.slice(1).map(({ value }) => value))
				expect(moves.reduce((sum: number, rows) => sum + Number(rows), 0)).toBe(2)
				const moved = await ends(world, session)
				expect(moved?.['parent']).toBe(moved?.['child'])
				expect(Number(moved?.['child']) - Number(start?.['child'])).toBeGreaterThan(DAY)
			} finally {
				slides.mockRestore()
			}
		})

		test('a visit whose write fails changes nothing, and the next one tries again', async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			const { session } = await browser.enter()
			const broken = spyOn(world.repositories.sessions, 'recordVisit').mockRejectedValueOnce(new Error('injected fault'))
			try {
				await expect(after(2 * DAY, () => visit(world.services, session))).rejects.toThrow('injected fault')
				await after(2 * DAY + 60, () => visit(world.services, session))
				expect((await ends(world, session))?.['used']).not.toBeNull()
			} finally {
				broken.mockRestore()
			}
		})

		test('an ended session is not moved back to life', async () => {
			const world = await mailWorld(engine)
			const { person, browser } = await signedIn(world)
			const { session } = await browser.enter()
			const now = Math.floor(Date.now() / 1000)
			const ids = (await world.rows('SELECT id FROM sessions WHERE principal_id = ?', person.id)).map((row) => String(row['id']))
			await world.repositories.sessions.revokeSessionsForPrincipal(person.id)
			await world.repositories.sessions.recordVisit({ ids, expiresAt: now + YEAR, usedBefore: now + DAY, endsBefore: now + YEAR, now })
			expect(await visit(world.services, session)).toBe(false)
			expect(Number((await ends(world, session))?.['child'])).toBeLessThan(now + 91 * DAY)
		})

		test('IAM keeps the login for the longest it may last and the device past it', async () => {
			const world = await mailWorld(engine)
			const { response } = await signedIn(world)
			expect(maxAge(setCookie(response, SESSION_COOKIE))).toBe(YEAR)
			expect(maxAge(setCookie(response, DEVICE_COOKIE))).toBe(395 * DAY)
		})

		test("on somebody else's computer: eight hours, no move, cookies that end with the browser, and nothing remembered", async () => {
			const world = await mailWorld(engine)
			const { browser, response } = await signedIn(world, { ephemeral: '1' })
			const cookie = setCookie(response, SESSION_COOKIE)
			expect(cookie).not.toBeNull()
			expect(cookie).not.toContain('Max-Age')
			expect(cookie).not.toContain('Expires')
			expect(setCookie(response, DEVICE_COOKIE)).toBeNull()
			// Nothing of the sign-in outlives the browser, or the next person to open it would be told of a lost login.
			for (const header of response.headers.getSetCookie()) expect(maxAge(header) ?? 0).toBe(0)
			const { session, ephemeral, expiresAt } = await browser.enter()
			expect(ephemeral).toBe(true)
			expect(expiresAt - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(8 * HOUR)
			const start = await ends(world, session)
			const slides = spyOn(world.repositories.sessions, 'recordVisit')
			try {
				expect(await after(7 * HOUR, () => visit(world.services, session))).toBe(true)
				expect(slides).not.toHaveBeenCalled()
			} finally {
				slides.mockRestore()
			}
			expect(await ends(world, session)).toEqual(start)
			expect(await after(8 * HOUR + 60, () => visit(world.services, session))).toBe(false)

			// It ends before a visit would ask to be recorded; the statement that records one keeps its end whoever asks.
			const now = Math.floor(Date.now() / 1000)
			const ids = (await world.rows('SELECT id FROM sessions')).map((row) => String(row['id']))
			await world.repositories.sessions.recordVisit({ ids, expiresAt: now + YEAR, usedBefore: now + DAY, endsBefore: now + YEAR, now })
			expect(await ends(world, session)).toEqual({ ...start, used: now })
		})

		test("on somebody else's computer a login that does not come back is reported for two minutes, as anywhere", async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world, { ephemeral: '1' })
			const marker = browser.cookies.get(LOGIN_ARRIVAL_COOKIE) ?? ''
			browser.cookies.delete(SESSION_COOKIE)
			expect((await browser.send('/auth/login')).status).toBe(500)
			expect((await browser.send('/auth/login')).status).toBe(200)
			browser.cookies.set(LOGIN_ARRIVAL_COOKIE, marker)
			expect((await after(3 * 60, () => browser.send('/auth/login'))).status).toBe(200)
		})

		test('a new mail asked for in place of an old one keeps what the person said of the computer', async () => {
			const world = await mailWorld(engine)
			const CHECKED = 'name="ephemeral" value="1" checked'
			for (const ephemeral of [true, false]) {
				const person = await world.person()
				const browser = world.browser()
				await browser.ask(person.email, ephemeral ? { ephemeral: '1' } : {})
				const { token } = readMail(world.outbox.to(person.email).at(-1))
				// Its cookie ended with the link, so the page goes by the attempt.
				browser.cookies.clear()
				const old = await after(16 * 60, async () => (await browser.inspect(token)).text())
				expect(old).toContain('name="ephemeral" value="1"')
				expect(old.includes(CHECKED)).toBe(ephemeral)
				// What is no address asks again, and the box stays as it was.
				expect((await (await browser.ask('nobody', ephemeral ? { ephemeral: '1' } : {})).text()).includes(CHECKED)).toBe(ephemeral)
			}
		})

		test("the choice is made where the login opens: by the request in its own browser, by the link's page elsewhere", async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			const asked = async (fields: Record<string, string>) => {
				const browser = world.browser()
				await browser.ask(person.email, fields)
				return { browser, mail: readMail(world.outbox.to(person.email).at(-1)) }
			}
			const ends = (response: Response) => maxAge(setCookie(response, SESSION_COOKIE)) === null

			const code = await asked({ ephemeral: '1' })
			expect(ends(await code.browser.enterCode(person.email, code.mail.code))).toBe(true)
			// A phone of the person's own, opened for a request made on a strange computer.
			const phone = await asked({ ephemeral: '1' })
			expect(ends(await world.browser().open(phone.mail.token))).toBe(false)
			const strange = await asked({})
			const page = await (await world.browser().inspect(strange.mail.token)).text()
			expect(page).toContain('name="ephemeral"')
			expect(ends(await world.browser().open(strange.mail.token, { ephemeral: '1' }))).toBe(true)
		})

		test('a confirmed second factor is asked for after the link and after the code, and the login keeps what was chosen', async () => {
			const keyring = new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))])
			const world = await mailWorld(engine, { dataKey: keyring })
			for (const proof of ['link', 'code'] as const) {
				const person = await world.person()
				const secret = await confirmSecondFactor(world, keyring, person)
				await world.db.prepare("UPDATE principals SET locale = 'uk' WHERE id = ?").bind(person.id).run()
				const browser = world.browser()
				await browser.ask(person.email, { ephemeral: '1' })
				const mail = readMail(world.outbox.to(person.email).at(-1))
				world.recording.statements.length = 0
				const first = proof === 'link' ? await browser.open(mail.token) : await browser.enterCode(person.email, mail.code)
				// The page takes the logo the request already read.
				expect(world.recording.statements.filter((sql) => sql.includes('installation_brand'))).toHaveLength(1)
				// In the language of the mail, on the first page and on the one after a wrong code.
				expect(await first.clone().text()).toContain('<html lang="uk">')
				expect(await (await browser.send('/auth/second-factor', { code: '000000' })).text()).toContain('<html lang="uk">')
				expect(setCookie(first, SESSION_COOKIE)).toBeNull()
				expect(setCookie(first, SECOND_FACTOR_COOKIE)).not.toBeNull()
				expect(await world.logins(person.id)).toBe(0)
				const second = await browser.send('/auth/second-factor', { code: await secondFactorCode(secret) })
				expect(second.headers.get('Location')).toBe(RETURN_URL)
				expect(setCookie(second, SESSION_COOKIE)).not.toBeNull()
				expect(maxAge(setCookie(second, SESSION_COOKIE))).toBeNull()
				expect(setCookie(second, DEVICE_COOKIE)).toBeNull()
				expect((await world.rows('SELECT authentication_method, ephemeral FROM sessions WHERE principal_id = ?', person.id))[0]).toEqual({
					authentication_method: 'email',
					ephemeral: 1,
				})
			}
		})

		test('once the mail is spent, neither the landing nor a language that cannot be read stops the sign-in', async () => {
			const world = await mailWorld(engine)
			const { emailSignIn, handoff, principals, secondFactors } = world.repositories
			const { browser } = await signedIn(world)
			const person = await world.person()
			const consume = emailSignIn.consume.bind(emailSignIn)
			const quiet = spyOn(console, 'error').mockImplementation(() => {})
			/** Open a mail that names no application, so it lands on the console, with `fail` in force once it is spent. */
			const openWhile = async (fail: () => { mockRestore(): void }) => {
				await browser.ask(person.email, { app: '', redirect: '' })
				const failing: { mockRestore(): void }[] = []
				const spending = spyOn(emailSignIn, 'consume').mockImplementation(async (...input) => {
					const spent = await consume(...input)
					failing.push(fail())
					return spent
				})
				try {
					return await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
				} finally {
					expect(failing).toHaveLength(1)
					spending.mockRestore()
					for (const work of failing) work.mockRestore()
				}
			}
			try {
				const landed = await openWhile(() => spyOn(handoff, 'listReturnOrigins').mockRejectedValue(new Error('unavailable')))
				expect(landed.status).toBe(302)
				expect(setCookie(landed, SESSION_COOKIE)).not.toBeNull()

				const confirmed = spyOn(secondFactors, 'isConfirmed').mockResolvedValue(true)
				try {
					const asked = await openWhile(() => spyOn(principals, 'getPrincipalById').mockRejectedValue(new Error('unavailable')))
					expect(setCookie(asked, SECOND_FACTOR_COOKIE)).not.toBeNull()
				} finally {
					confirmed.mockRestore()
				}
			} finally {
				quiet.mockRestore()
			}
		})

		test('a method switched off between the mail and the second factor opens no session', async () => {
			const keyring = new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))])
			const world = await mailWorld(engine, { dataKey: keyring })
			const person = await world.person()
			const secret = await confirmSecondFactor(world, keyring, person)
			const browser = world.browser()
			await browser.ask(person.email)
			await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
			const off = world.browser({ services: world.configure({ dataKey: keyring, mail: { enabled: false } }) })
			for (const [name, value] of browser.cookies) off.cookies.set(name, value)
			const response = await off.send('/auth/second-factor', { code: await secondFactorCode(secret) })
			expect(setCookie(response, SESSION_COOKIE)).toBeNull()
			expect(await world.logins(person.id)).toBe(0)
		})

		/** `/admin/rpc` as an installation administrator calls it. */
		const administration = async (world: MailWorld) => {
			const admin = await world.person('internal')
			await world.repositories.grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
			const bearer = await adminTokenFor(world.repositories, admin.id, { issuer: ISSUER })
			const env: Env = {
				DB: unusedDatabase,
				REPOSITORIES: world.repositories,
				PASSWORD_HASHING: BUN_PASSWORD_HASHING,
				HUMAN_EMAIL_DOMAINS: '[]',
				HUMAN_EMAILS: '[]',
				IAM_BOOTSTRAP_ADMINS: '[]',
				ENVIRONMENT: 'stage',
				ISSUER,
				FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
				FABRIKA_IAM_PROVISIONING_KEY: '',
				OIDC_ISSUER: 'https://idp.test',
				OIDC_CLIENT_ID: 'client',
				OIDC_CLIENT_SECRET: 'secret',
				OIDC_SCOPES: '',
				OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
			}
			return async (method: string, input: unknown) => {
				const response = await createIamApp().fetch(
					new Request(`${ISSUER}/admin/rpc`, {
						method: 'POST',
						headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
						body: JSON.stringify({ method, input }),
					}),
					env,
					{ waitUntil() {} },
				)
				expect({ method, status: response.status }).toEqual({ method, status: 200 })
				expect(await response.json()).toHaveProperty('result')
			}
		}

		test('disabling a person and signing them out everywhere end the open mails, named or not', async () => {
			const world = await mailWorld(engine)
			const call = await administration(world)
			const calls: Record<string, (id: string) => Promise<void>> = {
				'sign out everywhere': (id) => call('sessions.revokeAll', { principalId: id }),
				disable: (id) => call('principals.update', { principalId: id, disabled: true }),
			}
			for (const [name, end] of Object.entries(calls)) {
				const person = await world.person()
				const browser = world.browser()
				await browser.ask(person.email)
				const mail = readMail(world.outbox.to(person.email).at(-1))
				// Another request, whose person the work after its answer has not found yet.
				const waiting = world.browser()
				const gate = Promise.withResolvers<void>()
				const { passwords } = world.repositories
				const lookup = passwords.lookupActionUser.bind(passwords)
				const held = spyOn(passwords, 'lookupActionUser').mockImplementation(async (email) => {
					await gate.promise
					return lookup(email)
				})
				try {
					await waiting.answer('/auth/email/start', { email: person.email })
					await end(person.id)
				} finally {
					gate.resolve()
					await waiting.work.settle()
					held.mockRestore()
				}
				if (name === 'disable') await world.db.prepare('UPDATE principals SET disabled_at = NULL WHERE id = ?').bind(person.id).run()
				expect(world.outbox.to(person.email)).toHaveLength(1)
				expect({ name, code: setCookie(await browser.enterCode(person.email, mail.code), SESSION_COOKIE) }).toEqual({ name, code: null })
				expect({ name, link: setCookie(await browser.open(mail.token), SESSION_COOKIE) }).toEqual({ name, link: null })
				expect(await world.logins(person.id)).toBe(0)
			}
		})

		// SQLite and D1 run one writer at a time, so only Postgres has this moment.
		if (engine.name === 'Postgres') {
			test('a mail opened while the disabling of its person waits for their row leaves no session', async () => {
				const world = await mailWorld(engine)
				const call = await administration(world)
				const person = await world.person()
				// Another writer holds the person until the mail is spent and its session waits in line behind the disabling (the
				// ungranted tuple lock). Let go any sooner, the session could come first, and one opened before the disabling stays.
				const holding = world.db.batch([
					world.db.prepare('SELECT id FROM principals WHERE id = ? FOR NO KEY UPDATE').bind(person.id),
					world.db.prepare(`DO $$ BEGIN
						FOR i IN 1..500 LOOP
							EXIT WHEN EXISTS (SELECT 1 FROM email_sign_in_attempts WHERE principal_id = '${person.id}' AND consumed_at IS NOT NULL)
								AND EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'tuple' AND relation = 'principals'::regclass AND NOT granted);
							PERFORM pg_sleep(0.02);
						END LOOP;
					END $$`),
				])
				const until = async (sql: string) => {
					for (let tries = 0; tries < 200; tries += 1) {
						if ((await world.rows(sql, `%'${person.id}'%`)).length > 0) return
						await new Promise((resolve) => setTimeout(resolve, 20))
					}
					throw new Error('the other writer never came')
				}
				const holder = "SELECT h.pid FROM pg_stat_activity h WHERE h.pid <> pg_backend_pid() AND h.state = 'active' AND h.query LIKE ?"
				await until(holder)
				const disabling = call('principals.update', { principalId: person.id, disabled: true })
				await until(`${holder} AND EXISTS (SELECT 1 FROM pg_stat_activity w WHERE h.pid = ANY(pg_blocking_pids(w.pid)))`)

				const browser = world.browser()
				await browser.ask(person.email)
				const opened = await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
				await Promise.all([holding, disabling])
				expect(await world.value('SELECT disabled_at FROM principals WHERE id = ?', person.id)).not.toBeNull()
				expect(setCookie(opened, SESSION_COOKIE)).toBeNull()
				expect(await world.logins(person.id)).toBe(0)
			})
		}

		/** Sign a person out everywhere, as an administrator does. */
		/** End every sign-in of `person`, or every one but `keptId`. */
		const signOut = async (world: MailWorld, person: { id: string; email: string }, during: readonly SqlChange[] = [], keptId?: string) => {
			const { sessions } = world.repositories
			const audit: AuditEventInput = {
				requestId: 'sign-out',
				principalId: null,
				principalLabel: 'test',
				app: 'propustka',
				action: 'iam.session.revoke_all',
				resourceType: 'principal',
			}
			const ending = [...during, await openMailSignIns(world.services, person)]
			return keptId === undefined
				? sessions.revokeSessionsForPrincipal(person.id, audit, ending)
				: sessions.revokeOtherSessions(person.id, keptId, audit, ending)
		}

		test('a sign-out everywhere ends a sign-in whose second factor is still asked for', async () => {
			const keyring = new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))])
			const world = await mailWorld(engine, { dataKey: keyring })
			const person = await world.person()
			const secret = await confirmSecondFactor(world, keyring, person)
			const waiting = async () => {
				const browser = world.browser()
				await browser.ask(person.email)
				expect(setCookie(await browser.open(readMail(world.outbox.to(person.email).at(-1)).token), SECOND_FACTOR_COOKIE)).not.toBeNull()
				return browser
			}
			const finish = async (browser: Browser, step: number) =>
				browser.send('/auth/second-factor', { code: await totpCode(secret, totpStep(Date.now() / 1000) + step) })
			const browser = await waiting()
			const [recovery = ''] = generateRecoveryCodes()
			await world.db.prepare('INSERT INTO second_factor_recovery_codes (code_hash, principal_id, created_at) VALUES (?, ?, 0)')
				.bind(await recoveryCodeHash(person.id, recovery), person.id).run()
			await signOut(world, person)
			// A recovery code works once, so a sign-in that cannot open spends none.
			const early = await browser.answer('/auth/second-factor', { code: recovery })
			expect([early.status, (await world.repositories.secondFactors.status(person.id)).recoveryCodesLeft]).toEqual([400, 1])
			const refused = await finish(browser, 0)
			expect(refused.status).toBe(400)
			expect(await refused.text()).toContain('This sign-in was ended before it finished.')
			expect(setCookie(refused, SESSION_COOKIE)).toBeNull()
			expect(await world.logins(person.id)).toBe(0)
			expect((await world.reasons(person.id)).at(-1)).toBe('email_sign_in_ended')
			// One that starts after it is none of its business.
			expect(setCookie(await finish(await waiting(), 1), SESSION_COOKIE)).not.toBeNull()
		})

		test('a sign-out everywhere between a link and the session it opens leaves none, and the login of its browser as it was', async () => {
			const world = await mailWorld(engine)
			const { sessions, emailSignIn } = world.repositories
			const holder = await signedIn(world)
			const theirs = await holder.browser.enter()
			const person = await world.person()
			await holder.browser.ask(person.email)
			const consume = emailSignIn.consume.bind(emailSignIn)
			const spending = spyOn(emailSignIn, 'consume').mockImplementation(async (...input) => {
				const spent = await consume(...input)
				await signOut(world, person)
				return spent
			})
			try {
				world.recording.statements.length = 0
				const refused = await holder.browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
				expect(refused.status).toBe(400)
				expect(world.recording.statements.filter((sql) => sql.includes('installation_brand'))).toHaveLength(1)
				expect(setCookie(refused, SESSION_COOKIE)).toBeNull()
			} finally {
				spending.mockRestore()
			}
			expect(await world.logins(person.id)).toBe(0)
			expect(await world.reasons(person.id)).toEqual(['email_sign_in_ended'])
			expect(await visit(world.services, theirs.session)).toBe(true)

			// At the same moment: the sign-out has read the sessions there are, and is still at work when the login opens.
			const nap: SqlChange[] = engine.name === 'Postgres' ? [{ sql: 'SELECT pg_sleep(0.6)::text AS id', binds: [] }] : []
			for (const scope of ['all', 'others'] as const) {
				const kept = scope === 'all' ? null : await sessions.createSession({
					tokenHash: await hashToken('kept'),
					principalId: person.id,
					authenticationMethod: 'password',
					expiresAt: Math.floor(Date.now() / 1000) + 3_600,
				})
				const browser = world.browser()
				await browser.ask(person.email)
				const create = sessions.createMailSession.bind(sessions)
				let ending: Promise<number> | undefined
				const opening = spyOn(sessions, 'createMailSession').mockImplementation(async (...input) => {
					ending = signOut(world, person, nap, kept ?? undefined)
					await new Promise((resolve) => setTimeout(resolve, 200))
					return create(...input)
				})
				try {
					await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
					expect(ending).toBeDefined()
					await ending
				} finally {
					opening.mockRestore()
				}
				expect(await world.rows('SELECT id FROM sessions WHERE principal_id = ? AND revoked_at IS NULL', person.id)).toEqual(
					kept === null ? [] : [{ id: kept }],
				)
			}
		})

		test('a mailbox the identity provider moves ends what the old one opened, and the other sessions', async () => {
			const world = await mailWorld(engine, { mail: { audience: 'everyone' } })
			const { principals, sessions } = world.repositories
			const person = await world.person('internal')
			const permit = () => world.db.prepare('UPDATE principals SET email_sign_in_at = 1 WHERE id = ?').bind(person.id).run()
			const permitted = () => world.value('SELECT email_sign_in_at FROM principals WHERE id = ?', person.id)
			const signIn = (email: string) => resolveUserPrincipal(principals, `sub-${person.id}`, email, 'request', { ip: null, userAgent: null })
			await world.db.prepare('UPDATE principals SET external_id = ? WHERE id = ?').bind(`sub-${person.id}`, person.id).run()
			await permit()
			const byProvider = await sessions.createSession({
				tokenHash: `oidc-${person.id}`,
				principalId: person.id,
				idpSub: `sub-${person.id}`,
				email: person.email,
				authenticationMethod: 'oidc',
				expiresAt: Math.floor(Date.now() / 1000) + DAY,
			})
			const browser = world.browser()
			await browser.ask(person.email)
			await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
			const { session } = await browser.enter()
			const other = world.browser()
			await other.ask(person.email)
			const waiting = readMail(world.outbox.to(person.email).at(-1))

			// The same mailbox in another spelling is no move.
			await signIn(person.email.toUpperCase())
			expect(await permitted()).toBe(1)
			expect(await visit(world.services, session)).toBe(true)

			await signIn(`moved-${person.id}@example.test`)
			expect(await permitted()).toBeNull()
			// Back at the old address and permitted again, neither the session nor the mail comes back to life.
			await signIn(person.email)
			await permit()
			expect(await visit(world.services, session)).toBe(false)
			expect(setCookie(await other.open(waiting.token), SESSION_COOKIE)).toBeNull()
			expect(await world.value('SELECT revoked_at FROM sessions WHERE id = ?', byProvider)).not.toBeNull()
			expect(await world.rows("SELECT action FROM audit_events WHERE resource_id = ? AND action = 'iam.principal.refresh'", person.id)).toHaveLength(3)
		})

		test('an administrator named by both addresses keeps the password when their mailbox moves, and nothing of this method', async () => {
			const world = await mailWorld(engine, { mail: { audience: 'everyone' } })
			const { principals, passwords } = world.repositories
			const person = await world.person('internal')
			const moved = `moved-${person.id}@example.test`
			await world.db.prepare('UPDATE principals SET external_id = ?, email_sign_in_at = 1 WHERE id = ?').bind(`sub-${person.id}`, person.id).run()
			await passwords.enableEnrollment(person.id)
			await passwords.upsertCredential(person.id, { algorithm: 'test', parameters: '{}', salt: 'salt', passwordHash: 'hash' })
			const browser = world.browser()
			await browser.ask(person.email)
			await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
			const { session } = await browser.enter()
			const other = world.browser()
			await other.ask(person.email)
			const waiting = readMail(world.outbox.to(person.email).at(-1))

			await resolveUserPrincipal(principals, `sub-${person.id}`, moved, 'request', { ip: null, userAgent: null }, new Set([person.email, moved]))

			expect((await passwords.getAccount(person.id))?.state).toBe('enabled')
			expect(await passwords.getCredential(person.id)).not.toBeNull()
			expect(await world.value('SELECT email_sign_in_at FROM principals WHERE id = ?', person.id)).toBeNull()
			expect(await visit(world.services, session)).toBe(false)
			// Permitted again under the old address, so only the end of the mail itself keeps it closed.
			await principals.refreshUserLabel(person.id, person.email)
			await world.db.prepare('UPDATE principals SET email_sign_in_at = 1 WHERE id = ?').bind(person.id).run()
			expect(setCookie(await other.open(waiting.token), SESSION_COOKIE)).toBeNull()
		})

		test('a mailbox the identity provider names and another principal holds ends what the present one opened, once, or fails', async () => {
			const world = await mailWorld(engine, { mail: { audience: 'everyone' }, bootstrapAdmins: new Set(['root@example.test']) })
			const { principals, scim, sessions } = world.repositories
			const quiet = spyOn(console, 'warn').mockImplementation(() => {})
			const permit = (id: string) => world.db.prepare('UPDATE principals SET email_sign_in_at = 1 WHERE id = ?').bind(id).run()
			const write = async (id: string, change: { email: string; userName?: string }) => {
				const record = await scim.getRecord(id)
				if (record === null) throw new Error('no record')
				await saveUser(world.services, { tokenId: 'token', requestId: 'request' }, record, { ...stateOf(record), ...change })
			}
			const refused = async (work: Promise<void>): Promise<string> => {
				try {
					await work
				} catch (cause) {
					if (cause instanceof ScimError) return `${cause.status} ${cause.scimType}`
					throw cause
				}
				return 'written'
			}
			const holder = await world.person('internal')
			await write(holder.id, { email: holder.email, userName: holder.email })
			const names: Record<string, (id: string) => Promise<string>> = {
				'at a sign-in': async (id) => {
					const resolved = await resolveUserPrincipal(principals, `sub-${id}`, holder.email, 'request', { ip: null, userAgent: null })
					return resolved.ok && resolved.principal.id === id ? 'signed in' : 'refused'
				},
				'over SCIM': (id) => refused(write(id, { email: holder.email })),
				'over SCIM, as the userName too': (id) => refused(write(id, { email: holder.email, userName: holder.email })),
				'over SCIM, the bootstrap mailbox': (id) => refused(write(id, { email: 'root@example.test' })),
				// The holder took it after the write looked.
				'over SCIM, in a race': async (id) => {
					const looking = spyOn(scim, 'getByMailbox').mockResolvedValueOnce(null)
					try {
						return await refused(write(id, { email: holder.email }))
					} finally {
						looking.mockRestore()
					}
				},
			}
			try {
				for (const [way, name] of Object.entries(names)) {
					const person = await world.person('internal')
					await world.db.prepare('UPDATE principals SET external_id = ? WHERE id = ?').bind(`sub-${person.id}`, person.id).run()
					await permit(person.id)
					const byProvider = await sessions.createSession({
						tokenHash: `oidc-${person.id}`,
						principalId: person.id,
						idpSub: `sub-${person.id}`,
						email: person.email,
						authenticationMethod: 'oidc',
						expiresAt: Math.floor(Date.now() / 1000) + DAY,
					})
					const browser = world.browser()
					await browser.ask(person.email)
					await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
					const { session } = await browser.enter()
					const other = world.browser()
					await other.ask(person.email)
					const waiting = readMail(world.outbox.to(person.email).at(-1))
					const records = () => world.rows("SELECT metadata FROM audit_events WHERE resource_id = ? AND action = 'iam.email_sign_in.disable'", person.id)
					const permitted = () => world.value('SELECT email_sign_in_at FROM principals WHERE id = ?', person.id)

					// The end that cannot be written fails the sign-in or the request, and leaves nothing half done.
					const batch = world.recording.batch.bind(world.recording)
					const failure = new Error('the write failed')
					const failing = spyOn(world.recording, 'batch').mockImplementation((statements) =>
						statements.some((statement) => 'sql' in statement && String(statement.sql).includes('SET email_sign_in_at = NULL'))
							? Promise.reject(failure)
							: batch(statements)
					)
					try {
						expect([way, await name(person.id).catch((cause: unknown) => cause)]).toEqual([way, failure])
					} finally {
						failing.mockRestore()
					}
					expect([way, await permitted(), await visit(world.services, session)]).toEqual([way, 1, true])

					const answer = way === 'at a sign-in' ? 'signed in' : '409 uniqueness'
					expect([way, await name(person.id)]).toEqual([way, answer])
					expect([way, await permitted(), await world.value('SELECT email FROM principals WHERE id = ?', person.id)]).toEqual([way, null, person.email])
					expect([way, (await records()).map((row) => String(row['metadata']).includes('mailbox_move_refused'))]).toEqual([way, [true]])
					// The same again changes nothing and records nothing.
					expect([way, await name(person.id)]).toEqual([way, answer])
					expect([way, (await records()).length]).toEqual([way, 1])

					// Permitted again, none of it comes back to life, and the provider's own sign-in was never touched.
					await permit(person.id)
					expect([way, await visit(world.services, session)]).toEqual([way, false])
					expect([way, setCookie(await other.enterCode(person.email, waiting.code), SESSION_COOKIE)]).toEqual([way, null])
					expect([way, setCookie(await other.open(waiting.token), SESSION_COOKIE)]).toEqual([way, null])
					expect([way, await world.value('SELECT revoked_at FROM sessions WHERE id = ?', byProvider)]).toEqual([way, null])
				}
			} finally {
				quiet.mockRestore()
			}
		})

		test('a mailbox moved over SCIM and a promotion to internal end the permission, the session, the open mails and a sign-in under way', async () => {
			const keyring = new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))])
			const world = await mailWorld(engine, { dataKey: keyring, mail: { audience: 'everyone' } })
			const { principals, scim } = world.repositories
			const moveTo = async (id: string, email: string) => {
				const record = await scim.getRecord(id)
				if (record === null) throw new Error('no record')
				await saveUser(world.services, { tokenId: 'token', requestId: 'request' }, record, { ...stateOf(record), email })
			}
			const changes = [
				{
					kind: 'internal',
					change: async (person: { id: string; email: string }) => {
						await moveTo(person.id, `moved-${person.id}@example.test`)
						expect(await world.value('SELECT email_sign_in_at FROM principals WHERE id = ?', person.id)).toBeNull()
						// Back again, so the address of the open mails is the person's when they are tried.
						await moveTo(person.id, person.email)
					},
				},
				{ kind: 'allowed', change: async (person: { id: string }) => expect(await principals.promoteToInternal(person.id)).toBe(true) },
			] as const
			const permit = (id: string) => world.db.prepare('UPDATE principals SET email_sign_in_at = 1 WHERE id = ?').bind(id).run()
			for (const { kind, change } of changes) {
				const person = await world.person(kind)
				await permit(person.id)
				const mailTo = async (browser: Browser) => {
					await browser.ask(person.email)
					return readMail(world.outbox.to(person.email).at(-1))
				}
				const inside = world.browser()
				await inside.open((await mailTo(inside)).token)
				const { session } = await inside.enter()
				expect(await visit(world.services, session)).toBe(true)
				const secret = await confirmSecondFactor(world, keyring, person)
				const underWay = world.browser()
				expect(setCookie(await underWay.open((await mailTo(underWay)).token), SECOND_FACTOR_COOKIE)).not.toBeNull()
				const waiting = world.browser()
				const mail = await mailTo(waiting)

				await change(person)
				expect([kind, await world.value('SELECT email_sign_in_at FROM principals WHERE id = ?', person.id)]).toEqual([kind, null])
				// Permitted again, none of it comes back to life.
				await permit(person.id)
				expect([kind, await visit(world.services, session)]).toEqual([kind, false])
				const finished = await underWay.send('/auth/second-factor', { code: await secondFactorCode(secret) })
				expect([kind, setCookie(finished, SESSION_COOKIE)]).toEqual([kind, null])
				for (const answer of [await waiting.enterCode(person.email, mail.code), await waiting.open(mail.token)]) {
					expect([kind, setCookie(answer, SESSION_COOKIE), setCookie(answer, SECOND_FACTOR_COOKIE)]).toEqual([kind, null, null])
				}
			}
		})

		test('the first sign-in by mail activates the person', async () => {
			const world = await mailWorld(engine)
			const person = await world.person()
			await world.db.prepare('UPDATE principals SET activated_at = NULL WHERE id = ?').bind(person.id).run()
			const browser = world.browser()
			await browser.ask(person.email)
			await browser.open(readMail(world.outbox.to(person.email).at(-1)).token)
			expect(await world.value('SELECT activated_at FROM principals WHERE id = ?', person.id)).not.toBeNull()
			expect(await world.rows("SELECT action FROM audit_events WHERE resource_id = ? AND action = 'iam.principal.activate'", person.id)).toHaveLength(1)
		})

		test('a sign-out ends the login, and the browser is offered its address again', async () => {
			const world = await mailWorld(engine)
			const { browser } = await signedIn(world)
			const { session } = await browser.enter()
			await browser.send('/auth/logout', {})
			expect(await visit(world.services, session)).toBe(false)
			browser.cookies.delete(LOGIN_ARRIVAL_COOKIE)
			expect(await (await browser.send('/auth/login')).text()).toContain('name="known"')
		})
	})
}
