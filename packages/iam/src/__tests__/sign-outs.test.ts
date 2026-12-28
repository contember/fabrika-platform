// An application signs a person out of the whole installation (`signOut`, ADR-0104 §6): once per request, for the person
// themselves on a live browser session or for a holder of the application's `members.signOut`, or later through the
// application's job when IAM did not answer the click. The suite runs on SQLite and, when FABRIKA_TEST_POSTGRES_URL is
// set, on Postgres.

import {
	type AccessTokenClaims,
	accessTokenPayload,
	type AppSchema,
	MAX_SIGN_OUTS_PER_HOUR,
	parseAccessClaims,
	SIGN_OUT_RECORD_SECONDS,
	SIGN_OUT_REQUEST_TTL_SECONDS,
	type SignOutInput,
	type SignOutRefusal,
	type SignOutResult,
	TERMINAL_AUTHENTICATION_METHOD,
} from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { uuidv7 } from '@fabrika/platform'
import { unusedDatabase } from '@fabrika/platform/testing'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { decodeJwt } from 'jose'
import { createIamRepositories, type SqlDialect } from '../db'
import { exchangeAuthCode, issueAuthCode } from '../handoff'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { pkceChallenge, randomToken } from '../oidc'
import { createIamRpc } from '../rpc'
import { hashToken } from '../secret'
import { signOut } from '../sign-outs'
import { getSigner } from '../signing'
import { mintFromKey, mintToken } from '../tokens'
import { PEOPLE_SCHEMA } from './helpers/app-people'
import { createHarness, TEST_SIGNING_ENV, TEST_SIGNING_KEYS, TestSqlDatabase } from './helpers/harness'
import { APP, CALLER_ENV, membershipFixture, ORIGIN } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'
import { pauseAt } from './helpers/postgres-pause'

if (!hasPostgres) {
	console.warn(`sign-outs.test.ts: the Postgres half ${skipReason}`)
}

const OTHER_APP = 'tasks@prod'
const HOUR = 60 * 60
const DAY = 24 * HOUR
const VERIFIER = 'browser-held-verifier-browser-held-verifier-1'

const SCHEMA: AppSchema = {
	...PEOPLE_SCHEMA,
	members: { manage: 'people.manage', list: 'people.list', signOut: 'people.manage' },
	workloads: [
		{ kind: 'job', name: 'finisher', actions: [], finishesSignOuts: true },
		{ kind: 'job', name: 'nightly', actions: ['people.manage', 'people.list'] },
	],
}

const NOT_ALLOWED = { ok: false, reason: 'not_allowed' } as const
const PENDING = { ok: true, state: 'pending' } as const
const refused = (reason: SignOutRefusal): SignOutResult => ({ ok: true, state: 'refused', reason })

const now = (): number => Math.floor(Date.now() / 1000)

function signOutSuite(backend: () => { db: SqlDatabase; dialect: SqlDialect }): void {
	async function world(schema: AppSchema = SCHEMA) {
		const { db, dialect } = backend()
		const repositories = createIamRepositories(db, {}, dialect)
		const f = await membershipFixture(repositories, { services: { authentication: { oidc: true, password: true } } })
		for (const [app, declared] of [[APP, schema], [OTHER_APP, SCHEMA]] as const) {
			const reconciled = await f.putSchema(declared, app)
			if (reconciled.status !== 200) throw new Error(`schema refused: ${await reconciled.text()}`)
		}

		/** A person, with `role` at the application. */
		const person = async (role: string | null = 'reader', scope: { type: string; value: string } | null = null, app = APP): Promise<string> => {
			const { id } = await repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)
			if (role !== null) {
				await repositories.grants.createGrant({ principalId: id, roleKey: role, app, scopeType: scope?.type ?? null, scopeValue: scope?.value ?? null })
			}
			return id
		}
		/** A sign-in at IAM and the session it opens in each application: one device. */
		const device = async (principalId: string, apps: readonly string[] = [APP]) => {
			const login = randomToken()
			const parentSessionId = await repositories.sessions.createSession({
				tokenHash: await hashToken(login),
				principalId,
				idpSub: uuidv7(),
				authenticationMethod: 'oidc',
				expiresAt: now() + DAY,
			})
			const cookies: string[] = []
			for (const app of apps) {
				const { code } = await issueAuthCode(f.services, {
					app,
					parentSessionId,
					returnUrl: 'https://notes.example.test/',
					challenge: await pkceChallenge(VERIFIER),
				})
				const { result } = await exchangeAuthCode(f.services, { app, code, verifier: VERIFIER, requestId: uuidv7() })
				if (!result.ok) throw new Error(`handoff refused: ${result.reason}`)
				cookies.push(result.session)
			}
			return { login, parentSessionId, cookies }
		}
		const mint = async (session: string, app = APP): Promise<string | null> => {
			const { result } = await mintToken(f.services, TEST_SIGNING_ENV, { app, session, requestId: uuidv7() })
			return result.ok ? result.token : null
		}
		/** The token a page of `principalId` calls the application with: a new device's. */
		const page = async (principalId: string, app = APP): Promise<string> => {
			const token = await mint((await device(principalId, [app])).cookies[0] ?? '', app)
			if (token === null) throw new Error('no session token')
			return token
		}
		const ask = (credential: string | null, request: Partial<SignOutInput> & Pick<SignOutInput, 'principalId' | 'requestedBy'>) =>
			signOut(f.services, CALLER_ENV, { app: APP, credential, requestId: uuidv7(), id: uuidv7(), requestedAt: now(), ...request })
		const revokeAll = async (principalId: string) =>
			(await repositories.audit.listAuditEvents({ action: 'iam.session.revoke_all', limit: 200 })).filter((event) => event.resource_id === principalId)
		/** The sign-outs of `principalId` so far happened `seconds` earlier. */
		const age = (principalId: string, seconds: number) =>
			db.prepare('UPDATE app_sign_outs SET confirmed_at = confirmed_at - ? WHERE principal_id = ?').bind(seconds, principalId).run()
		const finisher = await (await f.workload('job', 'finisher')).token()
		return { f, db, repositories, person, device, mint, page, ask, revokeAll, age, finisher }
	}

	test('ends every sign-in of the person in every application, and leaves their own key alone', async () => {
		const w = await world()
		const person = await w.person()
		await w.repositories.grants.createGrant({ principalId: person, roleKey: 'reader', app: OTHER_APP })
		const laptop = await w.device(person, [APP, OTHER_APP])
		const phone = await w.device(person, [APP, OTHER_APP])
		const bystander = await w.device(await w.person())
		const key = `px_${randomToken()}`
		await w.repositories.credentials.createCredential({ tokenHash: await hashToken(key), principalId: person, issuedBy: person, app: APP, grants: [] })

		// A sign-in that is under way: the login gave an application its code, and nobody traded it yet.
		const { code } = await issueAuthCode(w.f.services, {
			app: OTHER_APP,
			parentSessionId: phone.parentSessionId,
			returnUrl: 'https://notes.example.test/',
			challenge: await pkceChallenge(VERIFIER),
		})

		const id = uuidv7()
		const requestedAt = now()
		const answer = await w.ask(await w.mint(laptop.cookies[0] ?? ''), { id, principalId: person, requestedBy: person, requestedAt })
		if (!answer.ok || answer.state !== 'confirmed') throw new Error(`expected a confirmation: ${JSON.stringify(answer)}`)
		expect(Math.abs(answer.confirmedAt - now())).toBeLessThanOrEqual(2)
		// The proxies read this feed every 30 seconds and drop the tokens they hold for the person (ADR-0022).
		expect((await w.repositories.revocations.since(requestedAt, 200)).filter(({ subject }) => subject === person)).toHaveLength(1)
		for (const one of [laptop, phone]) {
			expect(await w.mint(one.cookies[0] ?? '')).toBeNull()
			expect(await w.mint(one.cookies[1] ?? '', OTHER_APP)).toBeNull()
			// The login at IAM opens no new session either.
			expect(await w.repositories.sessions.getActiveSessionByHash(await hashToken(one.login))).toBeNull()
		}
		expect((await exchangeAuthCode(w.f.services, { app: OTHER_APP, code, verifier: VERIFIER, requestId: uuidv7() })).result.ok).toBe(false)
		expect(await w.mint(bystander.cookies[0] ?? '')).not.toBeNull()
		expect((await mintFromKey(w.f.services, TEST_SIGNING_ENV, { app: APP, key, requestId: uuidv7() })).result.ok).toBe(true)

		const [recorded, ...more] = await w.revokeAll(person)
		expect(more).toEqual([])
		expect(recorded).toMatchObject({ principal_id: person, principal_label: person, app: APP, resource_type: 'principal', actor_id: null })
		expect(JSON.parse(recorded?.metadata ?? '')).toEqual({ requestId: id, requestedAt, via: 'procedure', revoked: 6 })
	})

	test("a person asks for themselves by any permission there, also by IAM's built-in administration, which the application cannot name", async () => {
		const w = await world()
		const manager = await w.person('administrator')
		for (const by of ['page', 'job'] as const) {
			const administrator = await w.person('admin')
			const single = await w.person(null)
			await w.repositories.grants.createGrant({ principalId: single, roleKey: null, permissions: ['notes.read'], app: APP })
			for (const person of [administrator, single]) {
				const { cookies } = await w.device(person)
				expect(await w.ask(w.finisher, { principalId: person, requestedBy: manager })).toEqual(refused('not_a_member'))
				expect(await w.mint(cookies[0] ?? '')).not.toBeNull()
				const credential = by === 'page' ? await w.page(person) : w.finisher
				expect(await w.ask(credential, { principalId: person, requestedBy: person })).toMatchObject({ state: 'confirmed' })
				expect(await w.mint(cookies[0] ?? '')).toBeNull()
			}
		}
	})

	test('a repeat answers the first time and ends nothing opened since', async () => {
		const w = await world()
		const person = await w.person()
		const request = { id: uuidv7(), principalId: person, requestedBy: person, requestedAt: now() }
		const first = await w.ask(await w.page(person), request)
		expect(first).toMatchObject({ ok: true, state: 'confirmed' })
		await w.db.prepare('UPDATE app_sign_outs SET confirmed_at = confirmed_at - 600 WHERE request_id = ?').bind(request.id).run()
		const again = await w.device(person)
		expect(await w.ask(w.finisher, request)).toEqual({
			ok: true,
			state: 'confirmed',
			confirmedAt: first.ok && first.state === 'confirmed' ? first.confirmedAt - 600 : 0,
		})
		expect(await w.mint(again.cookies[0] ?? '')).not.toBeNull()
		expect(await w.revokeAll(person)).toHaveLength(1)
	})

	test('the click and the job at the same moment end the sessions once', async () => {
		const w = await world()
		const person = await w.person()
		const request = { id: uuidv7(), principalId: person, requestedBy: person, requestedAt: now() }
		const token = await w.page(person)
		const [click, first, second] = await Promise.all([w.ask(token, request), w.ask(w.finisher, request), w.ask(w.finisher, request)])
		expect(first).toMatchObject({ ok: true, state: 'confirmed' })
		expect(second).toEqual(first)
		// The job may win before IAM looked at the click's own session, which it then ended.
		expect([first, { ok: false, reason: 'invalid_token' }]).toContainEqual(click)
		expect(await w.revokeAll(person)).toHaveLength(1)
	})

	test('the job finishes a request IAM never saw, recorded as the person who asked, also when nothing was left to end', async () => {
		const w = await world()
		const person = await w.person()
		const requestedAt = now() - 10 * 60
		const id = uuidv7()
		expect(await w.ask(w.finisher, { id, principalId: person, requestedBy: person, requestedAt })).toMatchObject({ ok: true, state: 'confirmed' })
		const [recorded] = await w.revokeAll(person)
		expect(recorded?.principal_id).toBe(person)
		expect(JSON.parse(recorded?.metadata ?? '')).toEqual({ requestId: id, requestedAt, via: 'job:finisher', revoked: 0 })
	})

	describe("another person's sessions", () => {
		test('end for a holder of members.signOut, whatever role the person holds and wherever', async () => {
			const w = await world()
			const manager = await w.person('administrator')
			const token = await w.page(manager)
			const people = [await w.person('reader'), await w.person('editor', { type: 'workspace', value: 'w1' })]
			// An installation administrator who is one of the application's people: a stolen phone of theirs is the worst case.
			const administrator = await w.person('reader')
			await w.repositories.grants.createGrant({ principalId: administrator, roleKey: 'admin' })
			for (const person of [...people, administrator]) {
				const { cookies } = await w.device(person)
				expect(await w.ask(token, { principalId: person, requestedBy: manager })).toMatchObject({ ok: true, state: 'confirmed' })
				expect(await w.mint(cookies[0] ?? '')).toBeNull()
				expect((await w.revokeAll(person)).map((event) => event.principal_id)).toEqual([manager])
			}
		})

		test('stay for whoever does not hold it, or holds it in one value only', async () => {
			const w = await world()
			const person = await w.person()
			const { cookies } = await w.device(person)
			const reader = await w.person('reader')
			const local = await w.person('reader')
			await w.repositories.grants.createGrant({ principalId: local, app: APP, permissions: ['people.manage'], scopeType: 'workspace', scopeValue: 'w1' })
			for (const by of [reader, local]) {
				expect(await w.ask(await w.page(by), { principalId: person, requestedBy: by })).toEqual(refused('not_allowed'))
				expect(await w.ask(w.finisher, { principalId: person, requestedBy: by })).toEqual(refused('not_allowed'))
			}
			expect(await w.mint(cookies[0] ?? '')).not.toBeNull()
		})

		test('stay in an application that names no action for it', async () => {
			const w = await world({ ...SCHEMA, members: { manage: 'people.manage', list: 'people.list' } })
			const manager = await w.person('administrator')
			const person = await w.person()
			expect(await w.ask(await w.page(manager), { principalId: person, requestedBy: manager })).toEqual(refused('not_allowed'))
			// Each may still sign themselves out.
			expect(await w.ask(await w.page(person), { principalId: person, requestedBy: person })).toMatchObject({ state: 'confirmed' })
		})

		test('are nobody the application may name when the person holds no role there, whether or not they exist', async () => {
			const w = await world()
			const manager = await w.person('administrator')
			const token = await w.page(manager)
			const stranger = await w.person('reader', null, OTHER_APP)
			const { cookies } = await w.device(stranger, [OTHER_APP])
			for (const principalId of [stranger, uuidv7()]) {
				expect(await w.ask(token, { principalId, requestedBy: manager })).toEqual(refused('not_a_member'))
				expect(await w.ask(w.finisher, { principalId, requestedBy: manager })).toEqual(refused('not_a_member'))
			}
			expect(await w.ask(w.finisher, { principalId: stranger, requestedBy: stranger })).toEqual(refused('not_a_member'))
			expect(await w.mint(cookies[0] ?? '', OTHER_APP)).not.toBeNull()
		})

		test('the job asks what the requester may do now', async () => {
			const w = await world()
			const person = await w.person()
			const demoted = await w.person('administrator')
			await w.repositories.grants.deleteGrantsForPrincipal(demoted)
			const disabled = await w.person('administrator')
			await w.repositories.principals.disablePrincipal(disabled)
			for (const by of [demoted, disabled, uuidv7()]) {
				expect(await w.ask(w.finisher, { principalId: person, requestedBy: by })).toEqual(refused('not_allowed'))
			}
			expect(await w.revokeAll(person)).toEqual([])
		})

		test('end at most ten times an hour, while the person who clicks is never held up', async () => {
			const w = await world()
			const manager = await w.person('administrator')
			const person = await w.person()
			for (let count = 0; count < MAX_SIGN_OUTS_PER_HOUR; count += 1) {
				expect(await w.ask(w.finisher, { principalId: person, requestedBy: manager })).toMatchObject({ state: 'confirmed' })
				await w.age(person, 60)
			}
			const eleventh = { id: uuidv7(), principalId: person, requestedBy: manager }
			expect(await w.ask(w.finisher, eleventh)).toEqual(PENDING)
			expect(await w.revokeAll(person)).toHaveLength(MAX_SIGN_OUTS_PER_HOUR)
			// Another person of the application, and the person's own request, are not counted.
			expect(await w.ask(w.finisher, { principalId: await w.person(), requestedBy: manager })).toMatchObject({ state: 'confirmed' })
			const { cookies } = await w.device(person)
			expect(await w.ask(await w.page(person), { principalId: person, requestedBy: person })).toMatchObject({ state: 'confirmed' })
			expect(await w.mint(cookies[0] ?? '')).toBeNull()
			// The hour over, the same request goes through.
			await w.age(person, HOUR + 1)
			expect(await w.ask(w.finisher, eleventh)).toMatchObject({ state: 'confirmed' })
		})
	})

	test("a job is held to the hour also where it says that the person asked for themselves: that is the application's word", async () => {
		const w = await world()
		const manager = await w.person('administrator')
		const person = await w.person()
		for (let count = 0; count < MAX_SIGN_OUTS_PER_HOUR; count += 1) {
			expect(await w.ask(w.finisher, { principalId: person, requestedBy: person })).toMatchObject({ state: 'confirmed' })
			await w.age(person, 60)
		}
		const { cookies } = await w.device(person)
		const eleventh = { id: uuidv7(), principalId: person, requestedBy: person }
		expect(await w.ask(w.finisher, eleventh)).toEqual(PENDING)
		expect(await w.ask(w.finisher, { principalId: person, requestedBy: manager })).toEqual(PENDING)
		expect(await w.mint(cookies[0] ?? '')).not.toBeNull()
		expect(await w.revokeAll(person)).toHaveLength(MAX_SIGN_OUTS_PER_HOUR)
		// Neither another application's hour nor the person's own click is used up by it.
		await w.repositories.grants.createGrant({ principalId: person, roleKey: 'reader', app: OTHER_APP })
		const elsewhere = await (await w.f.workload('job', 'finisher', OTHER_APP)).token()
		expect(await w.ask(elsewhere, { app: OTHER_APP, principalId: person, requestedBy: person })).toMatchObject({ state: 'confirmed' })
		await w.age(person, 60)
		expect(await w.ask(await w.page(person), { principalId: person, requestedBy: person })).toMatchObject({ state: 'confirmed' })
		// A click counts towards nothing, so once the hour is over the job is served although the click was a moment ago.
		await w.age(person, HOUR + 1)
		expect(await w.ask(await w.page(person), { principalId: person, requestedBy: person })).toMatchObject({ state: 'confirmed' })
		await w.age(person, 60)
		expect(await w.ask(w.finisher, eleventh)).toMatchObject({ state: 'confirmed' })
	})

	describe('a request a job brings late', () => {
		test('answers the first sign-out at or after the time it was asked, and leaves what was opened since', async () => {
			const w = await world()
			const person = await w.person()
			const manager = await w.person('administrator')
			const asked = now()
			const first = await w.ask(await w.page(manager), { principalId: person, requestedBy: manager })
			const second = await w.ask(await w.page(manager), { principalId: person, requestedBy: manager })
			if (!first.ok || first.state !== 'confirmed') throw new Error('not signed out')
			expect(second).toMatchObject({ state: 'confirmed' })
			const { cookies } = await w.device(person)
			for (const requestedBy of [person, manager]) {
				for (const requestedAt of [asked - HOUR, first.confirmedAt]) {
					const id = uuidv7()
					for (let time = 0; time < 2; time += 1) {
						expect(await w.ask(w.finisher, { id, principalId: person, requestedBy, requestedAt })).toEqual({
							ok: true,
							state: 'confirmed',
							confirmedAt: first.confirmedAt,
						})
					}
					expect(await w.repositories.signOuts.get(APP, id)).toBeNull()
				}
			}
			expect(await w.mint(cookies[0] ?? '')).not.toBeNull()
			expect(await w.revokeAll(person)).toHaveLength(2)
		})

		test('counts a sign-out another application asked for, which ended every session too', async () => {
			const w = await world()
			const person = await w.person()
			await w.repositories.grants.createGrant({ principalId: person, roleKey: 'reader', app: OTHER_APP })
			const requestedAt = now() - 60
			const elsewhere = await w.ask(await w.page(person, OTHER_APP), { app: OTHER_APP, principalId: person, requestedBy: person })
			const { cookies } = await w.device(person)
			expect(await w.ask(w.finisher, { principalId: person, requestedBy: person, requestedAt })).toEqual(elsewhere)
			expect(await w.mint(cookies[0] ?? '')).not.toBeNull()
		})

		test('ends the sessions where the person was signed out only before it, and never answers for whoever may not ask', async () => {
			const w = await world()
			const person = await w.person()
			const reader = await w.person()
			await w.ask(await w.page(person), { principalId: person, requestedBy: person })
			expect(await w.ask(w.finisher, { principalId: person, requestedBy: reader, requestedAt: now() - 60 })).toEqual(refused('not_allowed'))
			await w.age(person, 60)
			const { cookies } = await w.device(person)
			expect(await w.ask(w.finisher, { principalId: person, requestedBy: person, requestedAt: now() - 30 })).toMatchObject({ state: 'confirmed' })
			expect(await w.mint(cookies[0] ?? '')).toBeNull()
		})

		test("is not how a click is judged: a clock of the application's that runs behind keeps no session alive", async () => {
			const w = await world()
			const person = await w.person()
			await w.ask(await w.page(person), { principalId: person, requestedBy: person })
			const { cookies } = await w.device(person)
			expect(await w.ask(await w.page(person), { principalId: person, requestedBy: person, requestedAt: now() - HOUR })).toMatchObject({
				state: 'confirmed',
			})
			expect(await w.mint(cookies[0] ?? '')).toBeNull()
			expect(await w.revokeAll(person)).toHaveLength(2)
		})
	})

	describe('IAM refuses the caller', () => {
		test('that is no live browser session of the person: their key, an agent, a terminal, a token without its session, one that outlived it', async () => {
			const w = await world()
			const manager = await w.person('administrator')
			const { cookies } = await w.device(manager)
			const token = await w.mint(cookies[0] ?? '')
			if (token === null) throw new Error('no session token')
			const signer = await getSigner(TEST_SIGNING_ENV)
			const claims = parseAccessClaims(decodeJwt(token))
			if (claims === null) throw new Error('no claims')
			const sign = (changed: AccessTokenClaims) => signer.sign(accessTokenPayload(changed, 'entries'))
			const { session: _session, sid: _sid, ...held } = claims
			const { sid: _named, ...unnamed } = claims
			const key = `px_${randomToken()}`
			await w.repositories.credentials.createCredential({
				tokenHash: await hashToken(key),
				principalId: manager,
				issuedBy: manager,
				app: APP,
				grants: [],
			})
			const minted = await mintFromKey(w.f.services, TEST_SIGNING_ENV, { app: APP, key, requestId: uuidv7() })
			const agent = await sign({ ...held, act: { sub: 'agent-cli', grant: uuidv7(), scope: { mode: 'write', within: null } } })
			const terminal = await sign({ ...claims, amr: TERMINAL_AUTHENTICATION_METHOD, terminal: { id: uuidv7(), label: 'Front desk' } })
			const person = await w.person()
			for (const credential of [key, minted.result.ok ? minted.result.token : '', agent, terminal, await sign(held), await sign(unnamed)]) {
				for (const principalId of [manager, person]) {
					expect(await w.ask(credential, { principalId, requestedBy: manager })).toEqual(NOT_ALLOWED)
				}
			}
			expect(await w.mint(cookies[0] ?? '')).not.toBeNull()

			// The same claims with the session in them go through, until the session ends.
			expect(await w.ask(token, { principalId: person, requestedBy: manager })).toMatchObject({ state: 'confirmed' })
			await w.repositories.sessions.revokeSessionsForPrincipal(manager)
			expect(await w.ask(token, { principalId: person, requestedBy: manager })).toEqual({ ok: false, reason: 'invalid_token' })
			expect(await w.revokeAll(manager)).toEqual([])
			expect(await w.revokeAll(person)).toHaveLength(1)
		})

		test("that asks in another person's name, or carries no credential", async () => {
			const w = await world()
			const manager = await w.person('administrator')
			const person = await w.person()
			expect(await w.ask(await w.page(person), { principalId: person, requestedBy: manager })).toEqual(NOT_ALLOWED)
			expect(await w.ask(await w.page(person), { principalId: manager, requestedBy: manager })).toEqual(NOT_ALLOWED)
			expect(await w.ask(null, { principalId: person, requestedBy: person })).toEqual({ ok: false, reason: 'missing_token' })
			expect(await w.revokeAll(person)).toEqual([])
		})

		test('that is a job which does not declare it, or another application', async () => {
			const w = await world()
			const person = await w.person()
			const nightly = await (await w.f.workload('job', 'nightly')).token()
			expect(await w.ask(nightly, { principalId: person, requestedBy: person })).toEqual(NOT_ALLOWED)
			expect(await w.ask(w.finisher, { app: OTHER_APP, principalId: person, requestedBy: person })).toEqual({ ok: false, reason: 'invalid_token' })
			expect((await w.f.putSchema({ ...SCHEMA, members: PEOPLE_SCHEMA.members, workloads: [{ kind: 'job', name: 'finisher', actions: [] }] })).status)
				.toBe(200)
			// The token was signed before the reconcile and still verifies; IAM reads the declaration as it is now.
			expect(await w.ask(w.finisher, { principalId: person, requestedBy: person })).toEqual(NOT_ALLOWED)
			// Without a job to finish it, the application signs nobody out, not even the person who asks.
			expect(await w.ask(await w.page(person), { principalId: person, requestedBy: person })).toEqual(NOT_ALLOWED)
			expect(await w.revokeAll(person)).toEqual([])
		})
	})

	describe('a request', () => {
		test('of one id is one person, asked by one person', async () => {
			const w = await world()
			const manager = await w.person('administrator')
			const [person, other] = [await w.person(), await w.person()]
			const id = uuidv7()
			expect(await w.ask(w.finisher, { id, principalId: person, requestedBy: manager })).toMatchObject({ state: 'confirmed' })
			expect(await w.ask(w.finisher, { id, principalId: other, requestedBy: manager })).toMatchObject({ ok: false, reason: 'invalid_request' })
			expect(await w.ask(w.finisher, { id, principalId: person, requestedBy: person })).toMatchObject({ ok: false, reason: 'invalid_request' })
			expect(await w.revokeAll(other)).toEqual([])
			// Another application's request may carry the same id: its own.
			await w.repositories.grants.createGrant({ principalId: person, roleKey: 'reader', app: OTHER_APP })
			expect(await w.ask(await w.page(person, OTHER_APP), { app: OTHER_APP, id, principalId: person, requestedBy: person })).toMatchObject({
				state: 'confirmed',
			})
			expect(await w.revokeAll(person)).toHaveLength(2)
		})

		test('lives a week, by the time it was asked, which is never ahead of now', async () => {
			const w = await world()
			const person = await w.person()
			const asked = (requestedAt: number, id = uuidv7()) => w.ask(w.finisher, { id, principalId: person, requestedBy: person, requestedAt })
			expect(await asked(now() - 8 * DAY)).toEqual(refused('expired'))
			expect(await w.revokeAll(person)).toEqual([])
			expect(await asked(now() - SIGN_OUT_REQUEST_TTL_SECONDS + 60)).toMatchObject({ state: 'confirmed' })
			await w.age(person, 60)
			const ahead = uuidv7()
			expect(await asked(now() + 30 * DAY, ahead)).toMatchObject({ state: 'confirmed' })
			const stored = await w.repositories.signOuts.get(APP, ahead)
			expect(stored?.requested_at).toBeLessThanOrEqual(stored?.confirmed_at ?? Number.NaN)
		})

		test('is kept longer than it lives, then dropped', async () => {
			expect(SIGN_OUT_RECORD_SECONDS).toBeGreaterThan(SIGN_OUT_REQUEST_TTL_SECONDS)
			const w = await world()
			const person = await w.person()
			const [old, recent] = [uuidv7(), uuidv7()]
			for (const id of [old, recent]) {
				await w.ask(w.finisher, { id, principalId: person, requestedBy: person })
				await w.age(person, 60)
			}
			await w.db.prepare('UPDATE app_sign_outs SET confirmed_at = confirmed_at - ? WHERE request_id = ?').bind(SIGN_OUT_RECORD_SECONDS + 60, old).run()
			await w.repositories.signOuts.prune(now() - SIGN_OUT_RECORD_SECONDS)
			expect(await w.repositories.signOuts.get(APP, old)).toBeNull()
			expect(await w.repositories.signOuts.get(APP, recent)).not.toBeNull()
		})

		test('that names nobody, no id or no second is refused', async () => {
			const w = await world()
			const person = await w.person()
			const base = { principalId: person, requestedBy: person }
			for (const wrong of [{ id: '' }, { id: 'x'.repeat(201) }, { principalId: '' }, { requestedBy: '' }, { requestedAt: -1 }, { requestedAt: 1.5 }]) {
				expect(await w.ask(w.finisher, { ...base, ...wrong })).toMatchObject({ ok: false, reason: 'invalid_request' })
			}
		})
	})

	test('keeps the sessions when its record cannot be written, and says pending over the RPC', async () => {
		const w = await world()
		const person = await w.person()
		const { cookies } = await w.device(person)
		const token = await w.mint(cookies[0] ?? '')
		const rpc = createIamRpc({
			DB: unusedDatabase,
			REPOSITORIES: w.repositories,
			PASSWORD_HASHING: BUN_PASSWORD_HASHING,
			HUMAN_EMAIL_DOMAINS: '[]',
			HUMAN_EMAILS: '[]',
			IAM_BOOTSTRAP_ADMINS: '[]',
			ENVIRONMENT: 'stage',
			OIDC_ENABLED: 'false',
			PASSWORD_ENABLED: 'true',
			ISSUER: ORIGIN,
			FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
			FABRIKA_IAM_PROVISIONING_KEY: '',
		}, w.f.ctx)
		// The record itself fails: an audit row that breaks a NOT NULL rolls the whole batch back.
		const confirm = w.repositories.signOuts.confirm.bind(w.repositories.signOuts)
		const failing = spyOn(w.repositories.signOuts, 'confirm').mockImplementation((request, emailHash, audit) =>
			confirm(request, emailHash, { ...audit, action: JSON.parse('null') })
		)
		const logged = spyOn(console, 'error').mockImplementation(() => {})
		try {
			const id = uuidv7()
			expect(
				await rpc.signOut({ app: APP, credential: w.finisher, requestId: uuidv7(), id, principalId: person, requestedBy: person, requestedAt: now() }),
			)
				.toEqual(PENDING)
			expect(await w.repositories.signOuts.get(APP, id)).toBeNull()
		} finally {
			failing.mockRestore()
			logged.mockRestore()
		}
		expect(token).not.toBeNull()
		expect(await w.mint(cookies[0] ?? '')).not.toBeNull()
	})
}

describe('signing a person out everywhere — SQLite', () => {
	signOutSuite(() => ({ db: new TestSqlDatabase(createHarness().sqlite), dialect: 'sqlite' }))
})

let postgres: PostgresFixture | null = null

beforeAll(async () => {
	if (!hasPostgres) return
	postgres = await createPostgres('iam_sign_outs', { max: 6 })
})

afterAll(async () => {
	await postgres?.close()
})

describe.skipIf(!hasPostgres)('signing a person out everywhere — Postgres', () => {
	signOutSuite(() => {
		if (postgres === null) throw new Error('postgres backend not ready')
		return { db: postgres.db, dialect: 'postgres' }
	})

	test('two requests at one moment pass the hourly bound once, and the time is when the sessions ended, not when IAM was asked', async () => {
		if (postgres === null) throw new Error('postgres backend not ready')
		const fixture = postgres
		const repositories = createIamRepositories(fixture.db, {}, 'postgres')
		const person = (await repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)).id
		const manager = (await repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)).id
		const confirm = (principalId = person) => {
			const at = now()
			const request = {
				app: APP,
				request_id: uuidv7(),
				principal_id: principalId,
				requested_by: manager,
				requested_at: at,
				confirmed_at: at,
				by_job: 0,
			}
			return repositories.signOuts.confirm(request, null, {
				requestId: 'test',
				principalId: manager,
				principalLabel: 'test',
				app: APP,
				action: 'test.sign-out',
				resourceType: 'principal',
				resourceId: principalId,
			})
		}
		for (let count = 1; count < MAX_SIGN_OUTS_PER_HOUR; count += 1) expect(await confirm()).toBeNumber()
		const pause = await pauseAt(fixture, { table: 'app_sign_outs', when: `NEW.principal_id = '${person}'` }, 104_065)
		try {
			const first = confirm()
			await pause.reached()
			const second = confirm()
			await pause.blocked()
			await Bun.sleep(1_100)
			// Somebody signs the person in while the sign-out waits: it ends that session too, and never before it began.
			const signedIn = await repositories.sessions.createSession({
				tokenHash: await hashToken(randomToken()),
				principalId: person,
				idpSub: uuidv7(),
				authenticationMethod: 'oidc',
				expiresAt: now() + DAY,
			})
			const released = now()
			await pause.release()
			const ended = await first
			expect(ended).toBeGreaterThanOrEqual(released)
			expect(await second).toBeNull()
			const session = await fixture.db.prepare('SELECT revoked_at FROM sessions WHERE id = ?').bind(signedIn).first<{ revoked_at: number }>()
			expect(session?.revoked_at).toBeWithin(released, (ended ?? 0) + 1)
		} finally {
			await pause.release()
			await fixture.db.prepare('DROP TRIGGER race_pause ON app_sign_outs').run()
		}
		expect(await confirm()).toBeNull()
		expect(await confirm(manager)).toBeNumber()
	})

	test("of two late requests at one moment the second waits, answers the first one's time and ends no session", async () => {
		if (postgres === null) throw new Error('postgres backend not ready')
		const fixture = postgres
		const repositories = createIamRepositories(fixture.db, {}, 'postgres')
		const f = await membershipFixture(repositories, { services: { authentication: { oidc: true, password: true } } })
		const apps = [APP, OTHER_APP] as const
		for (const app of apps) await f.putSchema(SCHEMA, app)
		const person = (await repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)).id
		for (const app of apps) await repositories.grants.createGrant({ principalId: person, roleKey: 'reader', app })
		const tokens = await Promise.all(apps.map(async (app) => (await f.workload('job', 'finisher', app)).token()))
		const requestedAt = now() - 60
		// Two applications, whose requests share neither an id nor an hourly count: only the person's row makes them wait.
		const ask = (index: 0 | 1) =>
			signOut(f.services, CALLER_ENV, {
				app: apps[index],
				credential: tokens[index] ?? null,
				requestId: uuidv7(),
				id: uuidv7(),
				principalId: person,
				requestedBy: person,
				requestedAt,
			})
		const pause = await pauseAt(fixture, { table: 'app_sign_outs', when: `NEW.principal_id = '${person}'` }, 104_066)
		try {
			const first = ask(0)
			await pause.reached()
			const second = ask(1)
			await pause.blocked()
			await Bun.sleep(1_100)
			await pause.release()
			const ended = await first
			expect(ended).toMatchObject({ ok: true, state: 'confirmed' })
			// The time the sessions ended, which the first request learnt only at its end.
			expect(await second).toEqual(ended)
		} finally {
			await pause.release()
			await fixture.db.prepare('DROP TRIGGER race_pause ON app_sign_outs').run()
		}
		const recorded = (await repositories.audit.listAuditEvents({ action: 'iam.session.revoke_all', limit: 200 }))
			.filter((event) => event.resource_id === person)
		expect(recorded).toHaveLength(1)
	})
})
