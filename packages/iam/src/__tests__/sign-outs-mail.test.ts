// What an application's sign-out (ADR-0104 §6) does to sign-ins by mail (ADR-0102), on both engines: a mail already sent
// signs nobody in after it, one asked for later does, and only the call that signed the person out ends any.

import { MAX_SIGN_OUTS_PER_HOUR, SESSION_COOKIE, type SignOutInput } from '@fabrika/auth-core'
import { uuidv7 } from '@fabrika/platform'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { SECOND_FACTOR_COOKIE } from '../auth/second-factor-challenge'
import { DataKeyring } from '../data-key'
import { emailAddressHash } from '../email-identity'
import { signOut } from '../sign-outs'
import { PEOPLE_SCHEMA } from './helpers/app-people'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import {
	type Browser,
	confirmSecondFactor,
	type MailEngine,
	type MailWorld,
	mailWorld,
	readMail,
	secondFactorCode,
	setCookie,
} from './helpers/mail-sign-in'
import { APP, CALLER_ENV, membershipFixture } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'
import { pauseAt } from './helpers/postgres-pause'

if (!hasPostgres) console.warn(`sign-outs-mail.test.ts: the Postgres half ${skipReason}`)

let postgres: PostgresFixture | null = null
beforeAll(async () => {
	if (hasPostgres) postgres = await createPostgres('iam_sign_outs_mail', { max: 8 })
})
afterAll(async () => {
	await postgres?.close()
})

const fixture = (): PostgresFixture => {
	if (postgres === null) throw new Error('postgres backend not ready')
	return postgres
}

const engines: readonly MailEngine[] = [
	{ name: 'SQLite', skip: false, open: () => ({ db: new TestSqlDatabase(createHarness().sqlite), dialect: 'sqlite' }) },
	{ name: 'Postgres', skip: !hasPostgres, open: () => ({ db: fixture().db, dialect: 'postgres' }) },
]

const now = (): number => Math.floor(Date.now() / 1000)

for (const engine of engines) {
	describe.skipIf(engine.skip)(`an application's sign-out and sign-ins by mail (${engine.name})`, () => {
		async function world(dataKey?: DataKeyring) {
			const mail = await mailWorld(engine, { mail: { audience: 'everyone' }, ...(dataKey === undefined ? {} : { dataKey }) })
			const f = await membershipFixture(mail.repositories, {})
			const reconciled = await f.putSchema({
				...PEOPLE_SCHEMA,
				members: { manage: 'people.manage', list: 'people.list', signOut: 'people.manage' },
				workloads: [{ kind: 'job', name: 'finisher', actions: [], finishesSignOuts: true }],
			})
			if (reconciled.status !== 200) throw new Error(`schema refused: ${await reconciled.text()}`)
			const credential = await (await f.workload('job', 'finisher')).token()
			const member = async (roleKey = 'reader') => {
				const person = await mail.person('internal')
				await mail.db.prepare('UPDATE principals SET email_sign_in_at = 1 WHERE id = ?').bind(person.id).run()
				await mail.repositories.grants.createGrant({ principalId: person.id, roleKey, app: APP })
				return person
			}
			const ask = (request: Partial<SignOutInput> & Pick<SignOutInput, 'principalId' | 'requestedBy'>) =>
				signOut(f.services, CALLER_ENV, { app: APP, credential, requestId: uuidv7(), id: uuidv7(), requestedAt: now(), ...request })
			return { mail, member, ask }
		}

		/** A browser that asked for a mail to `person`, and what the mail holds. */
		const mailed = async (mail: MailWorld, person: { email: string }) => {
			const browser = mail.browser()
			await browser.ask(person.email)
			return { browser, ...readMail(mail.outbox.to(person.email).at(-1)) }
		}
		const signsIn = async (response: Promise<Response>) => setCookie(await response, SESSION_COOKIE) !== null

		test('a link and a code already sent open nothing, and ones asked for later do; whoever asked keeps theirs', async () => {
			const { mail, member, ask } = await world()
			const person = await member()
			const manager = await member('administrator')
			const link = await mailed(mail, person)
			const code = await mailed(mail, person)
			const own = await mailed(mail, manager)
			expect(await ask({ principalId: person.id, requestedBy: manager.id })).toMatchObject({ state: 'confirmed' })

			expect(await signsIn(link.browser.open(link.token))).toBe(false)
			expect(await signsIn(code.browser.enterCode(person.email, code.code))).toBe(false)
			expect(await mail.logins(person.id)).toBe(0)
			expect(await signsIn(own.browser.open(own.token))).toBe(true)

			const later = await mailed(mail, person)
			expect(await signsIn(later.browser.open(later.token))).toBe(true)
		})

		test('a request whose person IAM has not found yet sends no mail', async () => {
			const { mail, member, ask } = await world()
			const person = await member()
			const waiting = mail.browser()
			const gate = Promise.withResolvers<void>()
			const { passwords } = mail.repositories
			const lookup = passwords.lookupActionUser.bind(passwords)
			const held = spyOn(passwords, 'lookupActionUser').mockImplementation(async (email) => {
				await gate.promise
				return lookup(email)
			})
			try {
				await waiting.answer('/auth/email/start', { email: person.email })
				expect(await ask({ principalId: person.id, requestedBy: person.id })).toMatchObject({ state: 'confirmed' })
			} finally {
				gate.resolve()
				await waiting.work.settle()
				held.mockRestore()
			}
			expect(mail.outbox.to(person.email)).toEqual([])
		})

		test('a sign-in by mail that waits for its second factor opens nothing', async () => {
			const keyring = new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))])
			const { mail, member, ask } = await world(keyring)
			const person = await member()
			const secret = await confirmSecondFactor(mail, keyring, person)
			const waiting = async (): Promise<Browser> => {
				const { browser, token } = await mailed(mail, person)
				expect(setCookie(await browser.open(token), SECOND_FACTOR_COOKIE)).not.toBeNull()
				return browser
			}
			const finish = async (browser: Browser) => signsIn(browser.send('/auth/second-factor', { code: await secondFactorCode(secret) }))
			const before = await waiting()
			expect(await ask({ principalId: person.id, requestedBy: person.id })).toMatchObject({ state: 'confirmed' })
			expect(await finish(before)).toBe(false)
			expect(await finish(await waiting())).toBe(true)
		})

		test('a sign-in by password that waits for its second factor opens nothing, unless the call signed nobody out', async () => {
			const keyring = new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))])
			const { mail, member, ask } = await world(keyring)
			const person = await member()
			const secret = await confirmSecondFactor(mail, keyring, person)
			const { passwords } = mail.repositories
			await passwords.enableEnrollment(person.id)
			const password = 'a long passphrase of words'
			await passwords.upsertCredential(person.id, await mail.services.passwordHasher.hash(password))
			const waiting = async (): Promise<Browser> => {
				const browser = mail.browser()
				expect(setCookie(await browser.send('/auth/login', { email: person.email, password }), SECOND_FACTOR_COOKIE)).not.toBeNull()
				return browser
			}
			const finish = async (browser: Browser) => signsIn(browser.send('/auth/second-factor', { code: await secondFactorCode(secret) }))
			const id = uuidv7()
			const before = await waiting()
			expect(await ask({ id, principalId: person.id, requestedBy: person.id })).toMatchObject({ state: 'confirmed' })
			expect(await finish(before)).toBe(false)
			// The same request asked again ended nothing that began since.
			const since = await waiting()
			expect(await ask({ id, principalId: person.id, requestedBy: person.id })).toMatchObject({ state: 'confirmed' })
			expect(await finish(since)).toBe(true)
		})

		test('a call that signs nobody out leaves the mails asked for since and what waits for a code: a refusal, a repeat, a late job, one over the hour', async () => {
			const { mail, member, ask } = await world()
			const person = await member()
			const request = { id: uuidv7(), principalId: person.id, requestedBy: person.id, requestedAt: now() - 60 }
			const first = await ask(request)
			expect(first).toMatchObject({ state: 'confirmed' })
			const { browser, token } = await mailed(mail, person)
			const revision = async () => (await mail.repositories.principals.getPrincipalById(person.id))?.sign_in_revision
			const signedOut = await revision()

			const stranger = await member()
			expect(await ask({ principalId: person.id, requestedBy: stranger.id })).toEqual({ ok: true, state: 'refused', reason: 'not_allowed' })
			expect(await ask(request)).toEqual(first)
			expect(await ask({ ...request, id: uuidv7() })).toEqual(first)
			// The repeat at the moment of the first call, which finds no record of it before its batch.
			const recorded = await mail.repositories.signOuts.get(APP, request.id)
			if (recorded === null) throw new Error('the request was not recorded')
			const audit = { requestId: 'test', principalId: person.id, principalLabel: 'test', app: APP, action: 'test.sign-out', resourceType: 'principal' }
			expect(await mail.repositories.signOuts.confirm(recorded, await emailAddressHash(person.email), audit)).toBeNull()
			expect(await revision()).toBe(signedOut)
			expect(await signsIn(browser.open(token))).toBe(true)

			const age = () => mail.db.prepare('UPDATE app_sign_outs SET confirmed_at = confirmed_at - 60 WHERE principal_id = ?').bind(person.id).run()
			for (let count = 1; count < MAX_SIGN_OUTS_PER_HOUR; count += 1) {
				await age()
				expect(await ask({ principalId: person.id, requestedBy: person.id })).toMatchObject({ state: 'confirmed' })
			}
			await age()
			const last = await mailed(mail, person)
			const throttled = await revision()
			expect(await ask({ principalId: person.id, requestedBy: person.id })).toEqual({ ok: true, state: 'pending' })
			expect(await revision()).toBe(throttled)
			expect(await signsIn(last.browser.open(last.token))).toBe(true)
		})

		// SQLite and D1 run one writer at a time, so only Postgres has this moment.
		if (engine.name === 'Postgres') {
			test('a link opened while the sign-out is at work waits for it and opens nothing', async () => {
				const { mail, member, ask } = await world()
				const person = await member()
				const { browser, token } = await mailed(mail, person)
				const pause = await pauseAt(fixture(), { table: 'app_sign_outs', when: `NEW.principal_id = '${person.id}'` }, 104_067)
				try {
					const ending = ask({ principalId: person.id, requestedBy: person.id })
					await pause.reached()
					const opening = signsIn(browser.open(token))
					await pause.blocked()
					// The link is spent by now, and only its session waits.
					expect(await mail.value('SELECT consumed_by FROM email_sign_in_attempts WHERE principal_id = ?', person.id)).toBe('link')
					await pause.release()
					expect(await ending).toMatchObject({ state: 'confirmed' })
					expect(await opening).toBe(false)
				} finally {
					await pause.release()
					await fixture().db.prepare('DROP TRIGGER race_pause ON app_sign_outs').run()
				}
				expect(await mail.logins(person.id)).toBe(0)
			})
		}
	})
}
