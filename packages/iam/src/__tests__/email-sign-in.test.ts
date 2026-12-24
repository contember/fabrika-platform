// Signing in with an e-mailed link or code (ADR-0102), through IAM's routes on both engines: one attempt signs in once
// whatever races for it, the code belongs to the browser that asked, opening a link spends nothing, no answer says whether
// IAM knows an address, and the limits hold against a burst.

import { SESSION_COOKIE } from '@fabrika/auth-core'
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { LOGIN_ARRIVAL_COOKIE } from '../auth/login-arrival'
import { emailAddressHash } from '../email-identity'
import { hashToken } from '../secret'
import {
	APP,
	APP_ORIGIN,
	type Browser,
	DEVICE_COOKIE,
	mailEngines,
	type MailWorld,
	mailWorld,
	readMail,
	RETURN_URL,
	setCookie,
	visit,
} from './helpers/mail-sign-in'

const MINUTE = 60_000

/** Run `work` at `offset` milliseconds from now. */
async function later<T>(offset: number, work: () => Promise<T>): Promise<T> {
	setSystemTime(new Date(Date.now() + offset))
	try {
		return await work()
	} finally {
		setSystemTime()
	}
}

/** Everything of an answer a client can see, with the browser's own random id left out. */
async function visible(response: Response): Promise<{ status: number; headers: [string, string][]; body: string }> {
	const headers = [...response.headers].filter(([name]) => name !== 'set-cookie')
	for (const cookie of response.headers.getSetCookie()) headers.push(['set-cookie', cookie.replace(/=[^;]*/, '=')])
	const nonce = /'nonce-([^']+)'/.exec(response.headers.get('Content-Security-Policy') ?? '')?.[1] ?? 'no nonce'
	const plain = (text: string) => text.replaceAll(nonce, '')
	return { status: response.status, headers: headers.map(([name, value]) => [name, plain(value)]), body: plain(await response.text()) }
}

const signedIn = (response: Response): boolean => setCookie(response, SESSION_COOKIE) !== null

/** A code as the mail and the page write it. */
const byFour = (code: string): string => `${code.slice(0, 4)} ${code.slice(4)}`

/** A wrong code. */
const otherThan = (code: string): string => (code === '00000000' ? '00000001' : '00000000')

for (const engine of mailEngines('email-sign-in.test.ts')) {
	describe.skipIf(engine.skip)(`signing in by mail (${engine.name})`, () => {
		/** A person, the browser that asked for their mail, and the mail. */
		async function mailed(world: MailWorld) {
			const person = await world.person()
			const browser = world.browser()
			expect((await browser.ask(person.email)).status).toBe(200)
			return { person, browser, mail: readMail(world.outbox.to(person.email).at(-1)) }
		}

		describe('the link and the code', () => {
			test('a link signs its person in and lands on the page they came from', async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				const confirm = await browser.inspect(mail.token)
				expect(confirm.status).toBe(200)
				expect(await confirm.text()).toContain(person.email)
				const response = await browser.open(mail.token)
				expect(response.status).toBe(302)
				expect(response.headers.get('Location')).toBe(RETURN_URL)
				expect(signedIn(response)).toBe(true)
				expect(await world.reasons(person.id)).toEqual(['email_link_login'])
				expect((await browser.enter()).session).not.toBe('')
			})

			test('a code signs in the browser that asked', async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				const response = await browser.enterCode(person.email, mail.code)
				expect(response.status).toBe(302)
				expect(response.headers.get('Location')).toBe(RETURN_URL)
				expect(await world.reasons(person.id)).toEqual(['email_code_login'])
			})

			test('a hundred openings and five readings of a link spend nothing; the first use signs in, the second does not', async () => {
				const world = await mailWorld(engine)
				const { person, mail } = await mailed(world)
				const row = () => world.rows('SELECT * FROM email_sign_in_attempts WHERE principal_id = ?', person.id)
				const before = await row()
				// A scanner that runs the page's script comes from nowhere the person was.
				const scanner = world.browser()
				for (let i = 0; i < 100; i += 1) expect((await scanner.send(new URL(mail.link).pathname)).status).toBe(200)
				for (let i = 0; i < 5; i += 1) expect((await scanner.inspect(mail.token)).status).toBe(200)
				expect(await row()).toEqual(before)
				expect(await world.logins(person.id)).toBe(0)
				expect(scanner.cookies.size).toBe(0)

				expect(signedIn(await world.browser().open(mail.token))).toBe(true)
				const second = await world.browser().open(mail.token)
				expect(second.status).toBe(400)
				expect(signedIn(second)).toBe(false)
				expect(await world.reasons(person.id)).toEqual(['email_link_login', 'email_link_invalid'])
			})

			test('the page of a link holds no token and the link sends none', async () => {
				const world = await mailWorld(engine)
				const { mail } = await mailed(world)
				const link = new URL(mail.link)
				expect(link.search).not.toContain(mail.token)
				expect(link.hash).toBe(`#token=${mail.token}`)
				const page = await (await world.browser().send(`${link.pathname}${link.search}`)).text()
				expect(page).toContain('action="/auth/email/inspect')
				expect(page).not.toContain(mail.token)
				// Without scripts nothing can read the link, so the page offers no button that would call it invalid.
				expect(page).toContain('<noscript><p>The link cannot be read without JavaScript.')
				expect(page).toContain('<button type="submit" hidden>')
			})

			test('a link and a code racing for one attempt open one session, and so do two links', async () => {
				const world = await mailWorld(engine)
				for (const rivals of ['link and code', 'two links']) {
					const { person, browser, mail } = await mailed(world)
					const [first, second] = await Promise.all([
						world.browser().open(mail.token),
						rivals === 'two links' ? world.browser().open(mail.token) : browser.enterCode(person.email, mail.code),
					])
					expect([signedIn(first), signedIn(second)].filter(Boolean)).toHaveLength(1)
					expect(await world.logins(person.id)).toBe(1)
				}
			})

			test('a link works for fifteen minutes', async () => {
				const world = await mailWorld(engine)
				const late = await mailed(world)
				const refused = await later(15 * MINUTE + 1_000, () => world.browser().open(late.mail.token))
				expect(refused.status).toBe(400)
				expect(signedIn(refused)).toBe(false)
				// The application's own handoff lasts ten minutes, and the sign-in does not lean on it.
				const inTime = await mailed(world)
				const response = await later(11 * MINUTE, () => world.browser().open(inTime.mail.token))
				expect(response.headers.get('Location')).toBe(RETURN_URL)
				const code = await mailed(world)
				expect(signedIn(await later(15 * MINUTE + 1_000, () => code.browser.enterCode(code.person.email, code.mail.code)))).toBe(false)
			})

			test("a code is refused without the cookie, with another browser's, and on the sixth try; the link still works", async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				expect((await world.browser().enterCode(person.email, mail.code)).status).toBe(401)
				const other = world.browser()
				await other.ask((await world.person()).email)
				expect(signedIn(await other.enterCode(person.email, mail.code))).toBe(false)

				const wrong = otherThan(mail.code)
				for (let i = 0; i < 5; i += 1) expect((await browser.enterCode(person.email, wrong)).status).toBe(401)
				const sixth = await browser.enterCode(person.email, mail.code)
				expect(sixth.status).toBe(401)
				expect(signedIn(sixth)).toBe(false)
				expect(await world.reasons(person.id)).toEqual([...Array.from({ length: 5 }, () => 'email_code_invalid'), 'email_code_throttled'])
				expect(signedIn(await browser.open(mail.token))).toBe(true)
			})

			test('a burst of guesses gets five tries, not more', async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				const wrong = Array.from({ length: 40 }, (_, i) => String(i).padStart(8, '0')).filter((code) => code !== mail.code)
				await Promise.all(wrong.map((code) => browser.enterCode(person.email, code)))
				expect((await world.reasons(person.id)).filter((reason) => reason === 'email_code_invalid')).toHaveLength(5)
			})

			test('what is not eight digits costs no try', async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				for (const code of ['', '1234567', '123456789', 'abcdefgh', mail.token]) {
					expect((await browser.enterCode(person.email, code)).status).toBe(401)
				}
				expect(await world.value('SELECT code_attempts FROM email_sign_in_attempts WHERE principal_id = ?', person.id)).toBe(0)
				expect(signedIn(await browser.enterCode(person.email, mail.code))).toBe(true)
			})

			test('a code is copied and pasted as the mail and the page write it, by four', async () => {
				const world = await mailWorld(engine)
				for (const between of [' ', '\u00a0', '  ', '\t']) {
					const { person, browser, mail } = await mailed(world)
					expect(world.outbox.to(person.email)[0]?.html).toContain(`<strong>${byFour(mail.code)}</strong>`)
					expect(signedIn(await browser.enterCode(person.email, ` ${mail.code.slice(0, 4)}${between}${mail.code.slice(4)}\n`))).toBe(true)
				}
				// The field takes as much as such a paste has, and lets the browser submit it.
				const [, pattern = '', maxLength = ''] = /name="code"[^>]* pattern="([^"]+)" maxlength="(\d+)"/.exec(
					await (await world.browser().ask((await world.person()).email)).text(),
				) ?? []
				expect(' 1234 \u00a05678 ').toMatch(new RegExp(`^(?:${pattern})$`, 'v'))
				expect(Number(maxLength)).toBeGreaterThanOrEqual(' 1234 \u00a05678 '.length)
			})

			test("a newer request ends the same browser's earlier mail and nobody else's; a refused one ends none", async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				const elsewhere = world.browser()
				await elsewhere.ask(person.email)
				const theirs = readMail(world.outbox.to(person.email).at(-1))
				await browser.ask(person.email)
				const newer = readMail(world.outbox.to(person.email).at(-1))
				expect(signedIn(await world.browser().open(mail.token))).toBe(false)

				// Three mails went out; two more are admitted and the rest are not.
				for (let i = 0; i < 6; i += 1) await browser.ask(person.email)
				expect(world.outbox.to(person.email)).toHaveLength(5)
				expect(signedIn(await browser.open(newer.token))).toBe(false)
				expect(signedIn(await browser.open(readMail(world.outbox.to(person.email).at(-1)).token))).toBe(true)
				expect(signedIn(await elsewhere.open(theirs.token))).toBe(true)
			})

			test("signing in with another browser's link leaves a browser's own mail working, code and all", async () => {
				const world = await mailWorld(engine)
				const first = await mailed(world)
				const second = await mailed(world)
				expect(signedIn(await second.browser.open(first.mail.token))).toBe(true)
				expect(signedIn(await second.browser.enterCode(second.person.email, second.mail.code))).toBe(true)

				// So does an earlier link of its own that is answered after the newer request.
				const { person, browser, mail } = await mailed(world)
				const { sessions } = world.repositories
				const create = sessions.createMailSession.bind(sessions)
				const asked = Promise.withResolvers<void>()
				const held = spyOn(sessions, 'createMailSession').mockImplementation(async (...input) => {
					await asked.promise
					return create(...input)
				})
				try {
					const opening = browser.answer('/auth/email/open', { token: mail.token })
					while (held.mock.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1))
					await browser.ask(person.email)
					asked.resolve()
					expect(signedIn(await opening)).toBe(true)
				} finally {
					held.mockRestore()
				}
				expect(signedIn(await browser.enterCode(person.email, readMail(world.outbox.to(person.email).at(-1)).code))).toBe(true)
			})

			test('away from the browser that asked, the link says who asked and shows the code', async () => {
				const world = await mailWorld(engine)
				const { browser, mail } = await mailed(world)
				const own = await (await browser.inspect(mail.token)).text()
				expect(own).not.toContain(byFour(mail.code))
				const elsewhere = await later(2 * MINUTE, async () => (await world.browser().inspect(mail.token)).text())
				expect(elsewhere).toContain(`<strong>${byFour(mail.code)}</strong>`)
				expect(elsewhere).toContain('Chrome, Windows')
				expect(elsewhere).toContain('2 minutes')
			})

			test('every form is refused from another origin', async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				const forms: Record<string, Record<string, string>> = {
					'/auth/email/start': { email: person.email },
					'/auth/email/code': { email: person.email, code: mail.code },
					'/auth/email/inspect': { token: mail.token },
					'/auth/email/open': { token: mail.token },
				}
				for (const [path, form] of Object.entries(forms)) {
					for (
						const origin of [{ Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, { Origin: APP_ORIGIN, 'Sec-Fetch-Site': 'same-site' }]
					) {
						const response = await browser.send(path, form, origin)
						expect({ path, status: response.status, signedIn: signedIn(response) }).toEqual({ path, status: 403, signedIn: false })
					}
				}
				expect(world.outbox.to(person.email)).toHaveLength(1)
				expect(signedIn(await browser.open(mail.token))).toBe(true)
			})

			test("a sign-in lands on a registered origin or on IAM's own, whatever the form says", async () => {
				const world = await mailWorld(engine)
				for (const redirect of ['https://evil.example/', `${APP_ORIGIN}.evil.example/`, 'javascript:alert(1)', '//evil.example', '']) {
					const { person, browser } = await mailed(world)
					await browser.ask(person.email, { redirect })
					const mail = readMail(world.outbox.to(person.email).at(-1))
					const byCode = await browser.send('/auth/email/code', { app: APP, redirect, email: person.email, code: mail.code })
					expect(byCode.headers.get('Location')).toBe(`${APP_ORIGIN}/`)
				}
				// Two tabs: the newest mail's code, typed into the older one, lands where that mail was asked for.
				const { person, browser } = await mailed(world)
				await browser.ask(person.email, { redirect: `${APP_ORIGIN}/second` })
				const { code } = readMail(world.outbox.to(person.email).at(-1))
				expect((await browser.enterCode(person.email, code)).headers.get('Location')).toBe(`${APP_ORIGIN}/second`)
				// Of two applications: the page the code is typed into may go to its own origin alone, so it lands there.
				await world.repositories.handoff.setReturnOrigins('ledger', ['https://ledger.example.test'])
				const both = await mailed(world)
				const older = await both.browser.ask(both.person.email)
				expect(older.headers.get('Content-Security-Policy')).toContain(`form-action 'self' ${APP_ORIGIN};`)
				await both.browser.ask(both.person.email, { app: 'ledger', redirect: 'https://ledger.example.test/books' })
				const ledger = readMail(world.outbox.to(both.person.email).at(-1))
				expect((await both.browser.enterCode(both.person.email, ledger.code)).headers.get('Location')).toBe(RETURN_URL)
				// An origin the application no longer registers by the time the link is used.
				const { mail } = await mailed(world)
				await world.repositories.handoff.setReturnOrigins(APP, ['https://moved.example.test'])
				try {
					expect((await world.browser().open(mail.token)).headers.get('Location')).toBe('https://moved.example.test/')
				} finally {
					await world.repositories.handoff.setReturnOrigins(APP, [APP_ORIGIN])
				}
			})
		})

		describe('what an answer says about an address', () => {
			/** Addresses IAM treats differently, each asked for once from a fresh browser. */
			async function addresses(world: MailWorld): Promise<Record<string, string>> {
				const [known, internal, notAllowed, disabled, throttled] = await Promise.all([
					world.person(),
					world.person('internal'),
					world.person('not-allowed'),
					world.person(),
					world.person(),
				])
				await world.repositories.principals.disablePrincipal(disabled.id)
				for (let i = 0; i < 6; i += 1) await world.browser().ask(throttled.email)
				const nobody = `nobody-${known.id}@example.test`
				const invited = `invited-${known.id}@example.test`
				await world.db.prepare(
					`INSERT INTO membership_invitations (id, app, email, role_key, scope_type, scope_value, invited_by, token_hash, created_at, expires_at)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				).bind(`invitation-${known.id}`, APP, invited, 'client', 'company', 'c1', internal.id, `token-${known.id}`, 1, 2_000_000_000).run()
				return {
					known: known.email,
					internal: internal.email,
					notAllowed: notAllowed.email,
					disabled: disabled.email,
					throttled: throttled.email,
					nobody,
					invited,
				}
			}

			/** The page repeats the address the browser sent, which says nothing: it is left out of the comparison. */
			const withoutAddress = (answer: Awaited<ReturnType<typeof visible>>, email: string) => ({ ...answer, body: answer.body.replaceAll(email, '') })

			test('the answer is the same for a known, unknown, disabled, internal, invited and refused address', async () => {
				const world = await mailWorld(engine)
				const answers = []
				for (const [kind, email] of Object.entries(await addresses(world))) {
					answers.push({ kind, answer: withoutAddress(await visible(await world.browser().ask(email)), email) })
				}
				expect(answers).toHaveLength(7)
				for (const { kind, answer } of answers) expect({ kind, answer }).toEqual({ kind, answer: answers[0]!.answer })
			})

			test('a wrong code is refused the same way for every address', async () => {
				const world = await mailWorld(engine)
				const answers = []
				for (const [kind, email] of Object.entries(await addresses(world))) {
					const browser = world.browser()
					await browser.ask(email)
					const sent = world.outbox.to(email).at(-1)?.text ?? ''
					const code = sent.includes('3141 5926') ? '27182818' : '31415926'
					answers.push({ kind, answer: withoutAddress(await visible(await browser.enterCode(email, code)), email) })
				}
				for (const { kind, answer } of answers) expect({ kind, answer }).toEqual({ kind, answer: answers[0]!.answer })
			})

			test('before the answer, the database does the same for an address IAM knows and one it does not', async () => {
				const world = await mailWorld(engine)
				const { known, nobody, internal, disabled } = await addresses(world)
				const before = async (email: string | undefined, browser = world.browser()) => {
					world.recording.statements.length = 0
					await browser.answer('/auth/email/start', { app: APP, redirect: RETURN_URL, email: email ?? '' })
					const statements = [...world.recording.statements]
					await browser.work.settle()
					return statements
				}
				const statements = await before(nobody)
				expect(statements.join('\n')).toContain('email_sign_in_attempts')
				expect(statements.join('\n')).not.toMatch(/\b(principals|password_accounts)\b/)
				for (const email of [known, internal, disabled]) expect(await before(email)).toEqual(statements)

				// A browser that signed somebody in before reads that person, whatever address is typed.
				const { browser, person, mail } = await mailed(world)
				await browser.open(mail.token)
				const fromKnown = await before(nobody, browser)
				expect(fromKnown.join('\n')).toContain('email_sign_in_attempts')
				for (const email of [known, internal, disabled]) expect(await before(email, browser)).toEqual(fromKnown)
				expect(await before(person.email, browser)).not.toEqual(fromKnown)
			})

			test('the answer comes before the person is looked up and before the mail goes out', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				const lookup = Promise.withResolvers<void>()
				const transport = Promise.withResolvers<void>()
				const original = world.repositories.passwords.lookupActionUser.bind(world.repositories.passwords)
				const held = spyOn(world.repositories.passwords, 'lookupActionUser').mockImplementation(async (email) => {
					await lookup.promise
					return original(email)
				})
				world.outbox.before = () => transport.promise
				const browser = world.browser()
				try {
					expect((await browser.answer('/auth/email/start', { app: APP, redirect: RETURN_URL, email: person.email })).status).toBe(200)
					// Nobody is named yet, so not even the right code would do.
					expect(await world.rows('SELECT principal_id FROM email_sign_in_attempts WHERE email_hash = ?', await emailAddressHash(person.email)))
						.toEqual([{ principal_id: null }])
					lookup.resolve()
					expect((await world.browser().answer('/auth/email/start', { app: APP, redirect: RETURN_URL, email: person.email })).status).toBe(200)
					expect(world.outbox.messages).toHaveLength(0)
				} finally {
					lookup.resolve()
					transport.resolve()
					held.mockRestore()
				}
				await browser.work.settle()
				expect(world.outbox.to(person.email).length).toBeGreaterThan(0)
			})

			test('no token, code or unknown address stays in the database or the process log', async () => {
				const logged: unknown[] = []
				const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
					spyOn(console, level).mockImplementation((...values) => {
						logged.push(...values)
					})
				)
				try {
					const world = await mailWorld(engine)
					const { person, browser, mail } = await mailed(world)
					const nobody = `stranger-${person.id}@example.test`
					await world.browser().ask(nobody)
					const wrong = otherThan(mail.code)
					await browser.enterCode(person.email, wrong)
					await browser.inspect(mail.token)
					expect(signedIn(await browser.open(mail.token))).toBe(true)
					const failing = world.browser()
					world.outbox.before = () => Promise.reject(new Error(`could not send to ${person.email}`))
					await failing.ask(person.email)

					const kept = JSON.stringify([
						await world.rows('SELECT * FROM email_sign_in_attempts'),
						await world.rows('SELECT * FROM auth_log'),
						await world.rows('SELECT * FROM audit_events'),
						await world.rows('SELECT * FROM password_login_throttles'),
						logged.map(String),
					])
					for (const secret of [mail.token, mail.code, byFour(mail.code), nobody, person.email, browser.cookies.get(DEVICE_COOKIE) ?? 'a cookie']) {
						expect(kept).not.toContain(secret)
					}
					expect(await world.reasons(person.id)).toContain('email_send_failed')
				} finally {
					for (const spy of spies) spy.mockRestore()
				}
			})
		})

		describe('the limits', () => {
			test('fifty requests for one address send five mails, one after another and at once', async () => {
				const world = await mailWorld(engine)
				const one = await world.person()
				for (let i = 0; i < 50; i += 1) expect((await world.browser().ask(one.email)).status).toBe(200)
				expect(world.outbox.to(one.email)).toHaveLength(5)
				const burst = await world.person()
				await Promise.all(Array.from({ length: 50 }, () => world.browser().ask(burst.email)))
				expect(world.outbox.to(burst.email)).toHaveLength(5)
			})

			test('asking while refused does not make the refusal longer', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				for (const minute of [0, 1, 2, 3, 4, 10, 16]) await later(minute * MINUTE, () => world.browser().ask(person.email))
				expect(world.outbox.to(person.email)).toHaveLength(5)
				// The sixth request closed the address until the twenty-fifth minute, and nothing asked since moves that.
				await later(26 * MINUTE, () => world.browser().ask(person.email))
				expect(world.outbox.to(person.email)).toHaveLength(6)
			})

			test('an address gets twenty mails in a day', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				for (let round = 0; round < 6; round += 1) {
					await later(round * 31 * MINUTE, async () => {
						for (let i = 0; i < 6; i += 1) await world.browser().ask(person.email)
					})
				}
				expect(world.outbox.to(person.email)).toHaveLength(20)
			})

			test('one client gets thirty requests, whatever the addresses', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				const address = '198.51.100.7'
				for (let i = 0; i < 30; i += 1) await world.browser({ address }).ask(`stranger-${i}-${person.id}@example.test`)
				await world.browser({ address }).ask(person.email)
				expect(world.outbox.to(person.email)).toHaveLength(0)
				await world.browser().ask(person.email)
				expect(world.outbox.to(person.email)).toHaveLength(1)
			})

			test('one client asks for five mails a day to one address, and the ones it is refused cost the address none', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				const address = '198.51.100.8'
				const ask = (at: number, from: { address?: string } = {}) => later(at * MINUTE, () => world.browser(from).ask(person.email))
				for (let i = 0; i < 4; i += 1) await ask(0, { address })
				for (let round = 1; round < 9; round += 1) {
					for (let i = 0; i < 3; i += 1) await ask(round * 16, { address })
				}
				expect(world.outbox.to(person.email)).toHaveLength(5)
				// Fifteen of the address' twenty are left for everybody else, and the client may still ask for others.
				for (let round = 9; round < 13; round += 1) {
					for (let i = 0; i < 4; i += 1) await ask(round * 16)
				}
				expect(world.outbox.to(person.email)).toHaveLength(20)
				const other = await world.person()
				await later(13 * 16 * MINUTE, () => world.browser({ address }).ask(other.email))
				expect(world.outbox.to(other.email)).toHaveLength(1)
			})

			test('a request that the address refuses costs the client none of its five', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				const address = '198.51.100.9'
				for (let i = 0; i < 5; i += 1) await world.browser().ask(person.email)
				for (let i = 0; i < 6; i += 1) await world.browser({ address }).ask(person.email)
				expect(world.outbox.to(person.email)).toHaveLength(5)
				await later(31 * MINUTE, async () => {
					for (let i = 0; i < 5; i += 1) await world.browser({ address }).ask(person.email)
				})
				expect(world.outbox.to(person.email)).toHaveLength(10)
			})

			test('a link that arrived gets its reader a new mail when strangers used the address up, five times', async () => {
				const world = await mailWorld(engine)
				const { person, mail } = await mailed(world)
				await later(16 * MINUTE, async () => {
					for (let i = 0; i < 6; i += 1) await world.browser().ask(person.email)
					const sent = world.outbox.to(person.email).length
					const fromLink = (token: string) => world.browser().send('/auth/email/start', { app: APP, redirect: RETURN_URL, token })
					await fromLink('A'.repeat(43))
					expect(world.outbox.to(person.email)).toHaveLength(sent)
					await fromLink(mail.token)
					expect(world.outbox.to(person.email)).toHaveLength(sent + 1)
					// Every link to the address counts together, so following the newest one does not start again.
					for (let i = 0; i < 6; i += 1) await fromLink(readMail(world.outbox.to(person.email).at(-1)).token)
					expect(world.outbox.to(person.email)).toHaveLength(sent + 5)
				})
			})

			test('clients IAM does not see share three hundred requests, and no count that one of them could use up for an address or a code', async () => {
				const world = await mailWorld(engine)
				const key = await hashToken('email-sign-in:unseen-clients')
				const clear = () => world.db.prepare('DELETE FROM password_login_throttles WHERE login_key_hash = ?').bind(key).run()
				const unseen = () => world.browser({ address: null })
				await clear()
				try {
					const person = await world.person()
					for (let i = 0; i < 4; i += 1) await unseen().ask(person.email)
					await later(16 * MINUTE, async () => {
						for (let i = 0; i < 4; i += 1) await unseen().ask(person.email)
						expect(world.outbox.to(person.email)).toHaveLength(8)
						const browser = unseen()
						await browser.ask(person.email)
						await browser.enterCode(person.email, otherThan(readMail(world.outbox.to(person.email).at(-1)).code))
						expect((await world.reasons(person.id)).at(-1)).toBe('email_code_invalid')
						expect(await world.value('SELECT attempt_count FROM password_login_throttles WHERE login_key_hash = ?', `${key}:codes`)).toBeNull()

						await world.db.prepare('UPDATE password_login_throttles SET attempt_count = 299 WHERE login_key_hash = ?').bind(key).run()
						const [last, late] = [await world.person(), await world.person()]
						await unseen().ask(last.email)
						expect(world.outbox.to(last.email)).toHaveLength(1)
						await unseen().ask(late.email)
						expect(world.outbox.to(late.email)).toHaveLength(0)
						await world.browser().ask(late.email)
						expect(world.outbox.to(late.email)).toHaveLength(1)
					})
				} finally {
					await clear()
				}
			})

			test('a hundred wrong codes a day close the code to one client, whomever they are for, and not to others, a known browser or the link', async () => {
				const world = await mailWorld(engine)
				const address = '198.51.100.9'
				const key = `${await hashToken(`email-sign-in:client:${address}`)}:codes`
				const asked = async (from: string | undefined) => {
					const person = await world.person()
					const browser = world.browser(from === undefined ? {} : { address: from })
					await browser.ask(person.email)
					return { person, browser, mail: readMail(world.outbox.to(person.email).at(-1)) }
				}
				const known = await asked(address)
				expect(signedIn(await known.browser.enterCode(known.person.email, known.mail.code))).toBe(true)
				// A right one counts for nothing.
				expect(await world.value('SELECT attempt_count FROM password_login_throttles WHERE login_key_hash = ?', key)).toBeNull()

				const first = await asked(address)
				await first.browser.enterCode(first.person.email, otherThan(first.mail.code))
				await world.db.prepare('UPDATE password_login_throttles SET attempt_count = 99 WHERE login_key_hash = ?').bind(key).run()
				await first.browser.enterCode(first.person.email, otherThan(first.mail.code))
				expect(await world.reasons(first.person.id)).toEqual(['email_code_invalid', 'email_code_invalid'])
				const next = await asked(address)
				expect(signedIn(await next.browser.enterCode(next.person.email, next.mail.code))).toBe(false)
				expect(await world.reasons(next.person.id)).toEqual(['email_code_throttled'])
				// The refused try is the client's and not the address', and the link does not ask.
				expect(
					await world.value(
						'SELECT attempt_count FROM password_login_throttles WHERE login_key_hash = ?',
						`${await emailAddressHash(next.person.email)}:codes`,
					),
				).toBeNull()
				expect(signedIn(await next.browser.open(next.mail.token))).toBe(true)

				const elsewhere = await asked(undefined)
				expect(signedIn(await elsewhere.browser.enterCode(elsewhere.person.email, elsewhere.mail.code))).toBe(true)
				await known.browser.ask(known.person.email)
				const again = readMail(world.outbox.to(known.person.email).at(-1))
				expect(signedIn(await known.browser.enterCode(known.person.email, again.code))).toBe(true)
			})

			test('a code one too many looks like a wrong one, so it does not say that somebody else tried', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				const answer = async (at: number, spent: number) =>
					later(at * MINUTE, async () => {
						const browser = world.browser()
						await browser.ask(person.email)
						const { code } = readMail(world.outbox.to(person.email).at(-1))
						await world.db.prepare('UPDATE password_login_throttles SET attempt_count = ? WHERE login_key_hash = ?')
							.bind(spent, `${await emailAddressHash(person.email)}:codes`).run()
						return visible(await browser.enterCode(person.email, spent === 20 ? code : otherThan(code)))
					})
				const wrong = await answer(0, 0)
				const tooMany = await answer(1, 20)
				expect(await world.reasons(person.id)).toEqual(['email_code_invalid', 'email_code_throttled'])
				expect(tooMany).toEqual(wrong)
				expect(wrong.body).toContain('role="alert"')
			})

			test("made-up addresses do not spend the installation's mails, and a full installation sends none but to a known browser", async () => {
				const world = await mailWorld(engine)
				const key = await hashToken('email-sign-in:installation')
				const spent = () => world.value('SELECT attempt_count FROM password_login_throttles WHERE login_key_hash = ?', key)
				await world.db.prepare('DELETE FROM password_login_throttles WHERE login_key_hash = ?').bind(key).run()
				for (let i = 0; i < 3; i += 1) await world.browser().ask(`made-up-${i}@example.test`)
				expect(await spent()).toBeNull()
				const { person, browser, mail } = await mailed(world)
				expect(await spent()).toBe(1)
				await browser.open(mail.token)
				await world.db.prepare('UPDATE password_login_throttles SET attempt_count = 999 WHERE login_key_hash = ?').bind(key).run()
				try {
					// A browser that knows its person takes none of the mails the others share.
					await browser.ask(person.email)
					expect(world.outbox.to(person.email)).toHaveLength(2)
					expect(await spent()).toBe(999)
					await world.browser().ask(person.email)
					expect(world.outbox.to(person.email)).toHaveLength(3)
					// The thousandth went out. The next one is the first the installation does not send, and it ends no earlier mail.
					const other = await world.person()
					const waiting = world.browser()
					await world.db.prepare('UPDATE password_login_throttles SET attempt_count = 999 WHERE login_key_hash = ?').bind(key).run()
					await waiting.ask(other.email)
					await waiting.ask(other.email)
					expect(world.outbox.to(other.email)).toHaveLength(1)
					expect(signedIn(await waiting.open(readMail(world.outbox.to(other.email).at(-1)).token))).toBe(true)
					await browser.ask(person.email)
					expect(world.outbox.to(person.email)).toHaveLength(4)
				} finally {
					await world.db.prepare('DELETE FROM password_login_throttles WHERE login_key_hash = ?').bind(key).run()
				}
			})

			test('twenty wrong codes in a day close the code to a strange browser, not to a known one and not the link', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				const own = world.browser()
				await own.ask(person.email)
				expect(signedIn(await own.open(readMail(world.outbox.to(person.email).at(-1)).token))).toBe(true)

				const guess = async (browser: Browser) => {
					await browser.ask(person.email)
					const mail = readMail(world.outbox.to(person.email).at(-1))
					return { browser, mail, wrong: otherThan(mail.code) }
				}
				for (let i = 0; i < 4; i += 1) {
					const { browser, wrong } = await guess(world.browser())
					for (let n = 0; n < 5; n += 1) await browser.enterCode(person.email, wrong)
				}
				await later(16 * MINUTE, async () => {
					const stranger = await guess(world.browser())
					const refused = await stranger.browser.enterCode(person.email, stranger.mail.code)
					expect(signedIn(refused)).toBe(false)
					expect((await world.reasons(person.id)).at(-1)).toBe('email_code_throttled')
					expect(signedIn(await stranger.browser.open(stranger.mail.token))).toBe(true)
					const again = await guess(own)
					expect(signedIn(await own.enterCode(person.email, again.mail.code))).toBe(true)
				})
			})

			test('a right code spends none of the twenty wrong ones', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				const spent = async () =>
					world.value('SELECT attempt_count FROM password_login_throttles WHERE login_key_hash = ?', `${await emailAddressHash(person.email)}:codes`)
				const enter = async (wrongFirst: number) => {
					const browser = world.browser()
					// On somebody else's computer, so that no browser gets a count of its own.
					await browser.ask(person.email, { ephemeral: '1' })
					const { code } = readMail(world.outbox.to(person.email).at(-1))
					for (let n = 0; n < wrongFirst; n += 1) await browser.enterCode(person.email, code === '00000000' ? '00000001' : '00000000')
					return browser.enterCode(person.email, code)
				}
				expect(signedIn(await enter(0))).toBe(true)
				expect(await spent()).toBeNull()
				for (let i = 1; i <= 4; i += 1) {
					expect(signedIn(await enter(4))).toBe(true)
					expect(await spent()).toBe(4 * i)
				}
				await later(16 * MINUTE, async () => {
					expect(signedIn(await enter(3))).toBe(true)
					expect(await spent()).toBe(19)
					// The twentieth wrong one is the last try of the day.
					expect(signedIn(await enter(1))).toBe(false)
					expect((await world.reasons(person.id)).at(-1)).toBe('email_code_throttled')
				})
			})

			test("strangers who spend an address's mails leave the browser its person signed in before alone", async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				await browser.open(mail.token)
				for (let i = 0; i < 10; i += 1) await world.browser().ask(person.email)
				const sent = world.outbox.to(person.email).length
				await browser.send('/auth/email/start', { app: APP, redirect: RETURN_URL, known: '1' })
				expect(world.outbox.to(person.email)).toHaveLength(sent + 1)
				// Its own limit is five, too.
				for (let i = 0; i < 10; i += 1) await browser.ask(person.email)
				expect(world.outbox.to(person.email)).toHaveLength(sent + 5)
			})
		})

		describe('people and the method', () => {
			test('without the method its paths do not exist and its sessions are worth nothing', async () => {
				const world = await mailWorld(engine)
				const { browser, mail } = await mailed(world)
				expect(signedIn(await browser.open(mail.token))).toBe(true)
				const { session } = await browser.enter()
				const off = world.configure({ mail: { enabled: false } })
				const without = world.browser({ services: off })
				for (const path of ['/auth/email/start', '/auth/email/code', '/auth/email/inspect', '/auth/email/open']) {
					expect((await without.send(path, { email: 'a@example.test', token: mail.token })).status).toBe(404)
					expect((await without.send(path)).status).toBe(404)
				}
				for (const [name, value] of browser.cookies) without.cookies.set(name, value)
				await expect(without.enter()).rejects.toThrow('the sign-in page asked')
				expect(await visit(world.services, session)).toBe(true)
				expect(await visit(off, session)).toBe(false)
			})

			test("the mail speaks the person's language and the application's words", async () => {
				const world = await mailWorld(engine)
				const app = `portal-${(await world.person()).id}`
				await world.repositories.handoff.setReturnOrigins(app, [APP_ORIGIN])
				await world.repositories.appSchema.reconcileAppSchema({
					app,
					scopes: [],
					actions: [],
					roles: [],
					presentation: { locale: 'cs', displayName: 'Portál' },
					mail: [{ kind: 'signIn', locale: 'cs', subject: 'Vstup do {{displayName}}', text: 'Odkaz: {{actionUrl}}\nKód: {{code}}\nPlatí do {{expiry}}.' }],
				})
				const czech = await world.person()
				await world.browser().ask(czech.email, { app })
				const [message] = world.outbox.to(czech.email)
				expect(message?.subject).toBe('Vstup do Portál')
				expect(message?.text).toContain('Odkaz: https://iam.example.test/auth/email/open?app=')
				expect(message?.html).toContain('Přihlásit se')
				expect(readMail(message).code).toHaveLength(8)

				// The time it names is the attempt's, however long the work after the answer took.
				const asked = Math.ceil(Date.now() / MINUTE) * MINUTE
				const expiries: (string | undefined)[] = []
				for (const delay of [0, 3 * MINUTE]) {
					const slow = await world.person()
					const browser = world.browser()
					try {
						setSystemTime(new Date(asked))
						await browser.answer('/auth/email/start', { app, email: slow.email })
						setSystemTime(new Date(asked + delay))
						await browser.work.settle()
					} finally {
						setSystemTime()
					}
					expiries.push(/Platí do (.+)\./.exec(world.outbox.to(slow.email)[0]?.text ?? '')?.[1])
				}
				expect(expiries[0]).toBeDefined()
				expect(expiries[1]).toBe(expiries[0])

				// A person with a language of their own reads it in the mail and on the page the link opens.
				const ukrainian = await world.person()
				await world.db.prepare("UPDATE principals SET locale = 'uk' WHERE id = ?").bind(ukrainian.id).run()
				await world.browser().ask(ukrainian.email, { app })
				const mail = world.outbox.to(ukrainian.email).at(-1)
				expect(mail?.subject).toBe('Вхід до застосунку Portál')
				expect(await (await world.browser().inspect(readMail(mail).token)).text()).toContain('<html lang="uk">')

				// One without reads the language of the page that asked, as in a forgot-password mail (ADR-0077).
				await world.browser().send('/auth/email/start?locale=uk', { app, email: czech.email })
				expect(world.outbox.to(czech.email).at(-1)?.subject).toBe('Вхід до застосунку Portál')
			})

			test('who signs in another way is told so, with no link and no code', async () => {
				const world = await mailWorld(engine)
				for (const kind of ['internal', 'not-allowed'] as const) {
					const person = await world.person(kind)
					await world.browser().ask(person.email)
					const [message, ...more] = world.outbox.to(person.email)
					expect(more).toEqual([])
					expect(() => readMail(message)).toThrow()
					expect(`${message?.subject}${message?.text}${message?.html}`).not.toMatch(/token=|[0-9]{4} [0-9]{4}/)
					expect(message?.text.includes('single sign-on')).toBe(kind === 'internal')
				}
			})

			test('`everyone` lets a permitted internal person in too', async () => {
				const world = await mailWorld(engine, { mail: { audience: 'everyone' } })
				const person = await world.person('internal')
				await world.db.prepare('UPDATE principals SET email_sign_in_at = 1 WHERE id = ?').bind(person.id).run()
				const browser = world.browser()
				await browser.ask(person.email)
				expect(signedIn(await browser.open(readMail(world.outbox.to(person.email).at(-1)).token))).toBe(true)
				// Narrowed to external people, the login is no longer worth anything.
				const narrowed = world.browser({ services: world.configure({ mail: { audience: 'external' } }) })
				for (const [name, value] of browser.cookies) narrowed.cookies.set(name, value)
				expect(await browser.enter()).toBeDefined()
				await expect(narrowed.enter()).rejects.toThrow('the sign-in page asked')
				// Not even a code issued a moment before.
				await expect(browser.enter(APP, narrowed.services)).rejects.toThrow('the code was refused: invalid_code')
				await expect(browser.enter(APP, world.configure({ mail: { enabled: false } }))).rejects.toThrow('the code was refused: invalid_code')
			})

			test('a request that fails after its answer says so in the log', async () => {
				const world = await mailWorld(engine)
				const person = await world.person()
				const failed = () => world.value("SELECT COUNT(*) FROM auth_log WHERE reason = 'email_send_failed'")
				const before = Number(await failed())
				const failing = spyOn(world.repositories.emailSignIn, 'bindPrincipal').mockRejectedValue(new Error('the database is away'))
				const quiet = spyOn(console, 'error').mockImplementation(() => {})
				try {
					expect((await world.browser().ask(person.email)).status).toBe(200)
				} finally {
					failing.mockRestore()
					quiet.mockRestore()
				}
				expect(world.outbox.to(person.email)).toHaveLength(0)
				expect(Number(await failed())).toBe(before + 1)
			})

			test('nobody and a disabled person get no mail', async () => {
				const world = await mailWorld(engine)
				const disabled = await world.person()
				await world.repositories.principals.disablePrincipal(disabled.id)
				await world.browser().ask(disabled.email)
				await world.browser().ask(`nobody-${disabled.id}@example.test`)
				expect(world.outbox.messages).toEqual([])
			})

			test('a person disabled, moved to another address or refused the method after the mail went out does not come in with it', async () => {
				const world = await mailWorld(engine)
				const changes: Record<string, (id: string) => Promise<unknown>> = {
					disabled: (id) => world.db.prepare('UPDATE principals SET disabled_at = 1 WHERE id = ?').bind(id).run(),
					moved: (id) => world.db.prepare('UPDATE principals SET email = ? WHERE id = ?').bind(`moved-${id}@example.test`, id).run(),
					refused: (id) => world.db.prepare('UPDATE principals SET email_sign_in_at = NULL WHERE id = ?').bind(id).run(),
				}
				for (const [name, change] of Object.entries(changes)) {
					const { person, browser, mail } = await mailed(world)
					await change(person.id)
					expect({ name, code: signedIn(await browser.enterCode(person.email, mail.code)) }).toEqual({ name, code: false })
					expect({ name, link: signedIn(await browser.open(mail.token)) }).toEqual({ name, link: false })
				}
			})

			test('a used or old link offers a new mail without asking for the address, and never shows it', async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				await browser.open(mail.token)
				const elsewhere = world.browser()
				const page = await (await elsewhere.inspect(mail.token)).text()
				expect(page).not.toContain(person.email)
				expect(page).not.toContain('name="email"')
				await elsewhere.send('/auth/email/start', { app: APP, redirect: RETURN_URL, token: mail.token })
				expect(world.outbox.to(person.email)).toHaveLength(2)
				// A token nobody issued names nobody, and the page asks for the address.
				const unknown = await (await world.browser().inspect('A'.repeat(43))).text()
				expect(unknown).toContain('name="email"')
			})

			test('the sign-in page offers the address a browser signed in before, masked, and another one on request', async () => {
				const world = await mailWorld(engine)
				const { person, browser, mail } = await mailed(world)
				await browser.open(mail.token)
				// Weeks later: the login ended, and the browser still knows whose it was.
				browser.cookies.delete(SESSION_COOKIE)
				browser.cookies.delete(LOGIN_ARRIVAL_COOKIE)
				const page = await (await browser.send('/auth/login')).text()
				expect(page).toContain(`a•••@example.test`)
				expect(page).not.toContain(person.email)
				expect(page).toContain('name="known"')
				const other = await (await browser.send('/auth/login?another_address=1')).text()
				expect(other).not.toContain('•••')
				expect(other).toContain('type="email"')
				await browser.send('/auth/email/start', { known: '1' })
				expect(world.outbox.to(person.email)).toHaveLength(2)
			})

			test('what is no address asks again and sends nothing', async () => {
				const world = await mailWorld(engine)
				for (const email of ['', 'nobody', `${'a'.repeat(250)}@example.test`]) {
					const response = await world.browser().ask(email)
					expect(response.status).toBe(400)
					expect(await response.text()).toContain('role="alert"')
				}
				expect(await world.rows('SELECT id FROM email_sign_in_attempts WHERE email_hash = ?', await emailAddressHash('nobody'))).toEqual([])
				expect(world.outbox.messages).toEqual([])
			})
		})
	})
}
