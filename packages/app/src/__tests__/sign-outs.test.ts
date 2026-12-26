// `signsOut` and `ctx.signOuts` (ADR-0104 §6) in the framework: which sites may declare it, what a mutation and the job
// that finishes it hand their handlers, and how a request survives an outage of IAM. The kit's IAM stands in; the
// decision itself is IAM's (`packages/iam/src/__tests__/sign-outs.test.ts`). On SQLite and on Postgres.

import { createClient, type RpcFetch } from '@fabrika/app/client'
import { type TestCaller, testKit } from '@fabrika/app/testing'
import { IamMembership, IamTransportError } from '@fabrika/auth'
import { contractDigest, type IamMembershipRpc, type MembershipFailure, type SignOutResult } from '@fabrika/auth-core'
import type { Database } from '@fabrika/db'
import { frameworkTablesOf } from '@fabrika/db/framework'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { z } from 'zod/v4'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import {
	type AnyContract,
	compileContract,
	ContractError,
	defineApp,
	defineContract,
	defineVocabulary,
	parseContractArtifact,
	schemaFromContract,
} from '../contract'
import { type SignOutFinish, signOutFinish } from '../implement/sign-outs'
import { endpointAccessKit } from '../testing/endpoint-access'
import { bootApp } from './fixtures/implement/harness'
import { RecordingMembership } from './fixtures/multi-tenant/iam'
import { contract } from './fixtures/sign-outs/fabrika.contract'
import { office } from './fixtures/sign-outs/src/app'
import { tables } from './fixtures/sign-outs/src/db/tables'
import { followed } from './fixtures/sign-outs/src/jobs'
import { vocabulary } from './fixtures/sign-outs/src/vocabulary'

const label = 'sign-outs.test.ts'
const artifact = compileContract(contract, tables)

function problemsOf(evaluated: () => AnyContract): readonly string[] {
	try {
		compileContract(evaluated(), {})
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

describe('the declaration', () => {
	test('stands on the sites that carry it, reaches IAM with the job and the action, and changes no other digest', () => {
		expect(Object.entries(artifact.declared ?? {}).map(([site, reach]) => [site, reach.signsOut])).toEqual([
			['api.account.signOutEverywhere', 'self'],
			['api.account.fail', 'self'],
			['api.people.signOut', 'members'],
			['job:follow', 'finish'],
		])
		const schema = schemaFromContract(artifact)
		expect(schema.members).toEqual({ manage: 'people.manage', list: 'people.read', signOut: 'people.manage' })
		expect(schema.workloads).toEqual([
			{ kind: 'job', name: 'follow', actions: ['people.follow', 'people.read'], finishesSignOuts: true },
			{ kind: 'job', name: 'idle', actions: ['people.read'] },
		])
		const { declared: _declared, ...silent } = artifact
		expect(contractDigest(silent)).not.toBe(contractDigest(artifact))
		expect(JSON.stringify(silent)).not.toContain('signsOut')
	})

	test('survives the stored artifact, whose reader refuses an edited one', () => {
		const stored = JSON.parse(JSON.stringify(artifact))
		expect(parseContractArtifact(stored)).toEqual(stored)
		const reach = { sql: null, unscoped: {}, connect: [], issues: null }
		// The reach the edits change is a whole one: with the job's own word the artifact is read.
		const whole = { ...stored, declared: { ...stored.declared, 'job:follow': { ...reach, signsOut: 'finish' } } }
		expect(parseContractArtifact(whole)).toEqual(whole)
		const edits: readonly object[] = [
			{ declared: { ...stored.declared, 'job:follow': { ...reach, signsOut: 'self' } } },
			{ declared: { ...stored.declared, 'job:gone': { ...reach, signsOut: 'finish' } } },
			{ declared: { ...stored.declared, 'job:follow': { ...reach, signsOut: 'anybody' } } },
			{ declared: { ...stored.declared, 'api.account.whoami': { ...reach, signsOut: 'self' } } },
			{ declared: { ...stored.declared, 'api.people.signOut': { ...reach, signsOut: 'finish' } } },
			{ members: { manage: 'people.manage', list: 'people.read' } },
			{ members: { manage: 'people.manage', list: 'people.read', signOut: 'people.follow' } },
			{ endpoints: artifact.endpoints.map(({ session: _session, ...row }) => row) },
		]
		for (const edit of edits) expect(() => parseContractArtifact({ ...stored, ...edit })).toThrow()
	})
})

describe('the contract refuses', () => {
	const kit = defineApp(vocabulary)
	const output = z.strictObject({ ok: z.boolean() })
	const handler = () => ({ ok: true })
	const own = { action: 'account.use', app: true } as const
	const others = { action: 'people.manage', app: true } as const
	const finish = kit.cron('* * * * *', { actions: ['people.read'], signsOut: 'finish' }).handle(() => {})
	const jobs = { finish }
	const allowed = "(allowed: signsOut: 'self' or 'members' on a mutation with session: 'live'; signsOut: 'finish' on a cron job)"

	test("a sign-out without session: 'live': a key never signs anybody out", () => {
		const account = kit.group({ callers: ['human'] }, (r) => ({
			// @ts-expect-error signing a person out needs a live session
			leave: r.mutation({ signsOut: 'self', output, access: own }).handle(handler),
		}))
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { account }), jobs })))).toEqual([
			"procedure 'api.account.leave': declares signsOut: 'self' without session: 'live': only a person at a browser signs anybody out, never a key",
		])
	})

	test("another person's under an action that is not members.signOut, or held in one value only", () => {
		const people = kit.group({ callers: ['human'] }, (r) => ({
			// @ts-expect-error another action than members.signOut
			wrong: r.mutation({ session: 'live', signsOut: 'members', output, access: own }).handle(handler),
			// @ts-expect-error holding a role names no action
			any: r.mutation({ session: 'live', signsOut: 'members', output, access: { member: true } }).handle(handler),
			team: r.mutation({
				session: 'live',
				// @ts-expect-error held in one team, not in the whole application
				signsOut: 'members',
				input: z.strictObject({ id: z.string() }),
				output,
				access: { action: 'people.manage', in: 'team', from: 'id' },
			}).handle(handler),
		}))
		const problem = (name: string) =>
			`procedure 'api.people.${name}': declares signsOut: 'members' under another access than members.signOut (allowed: access: { action: 'people.manage', app: true })`
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { people }), jobs })))).toEqual([
			problem('wrong'),
			problem('any'),
			problem('team'),
		])
	})

	test("another person's where the vocabulary names no action for it, or an unknown one", () => {
		const silent = defineApp({ ...vocabulary, members: { manage: 'people.manage', list: 'people.read' } })
		const people = silent.group({ callers: ['human'] }, (r) => ({
			// @ts-expect-error the vocabulary names no action that signs another person out
			signOut: r.mutation({ session: 'live', signsOut: 'members', output, access: others }).handle(handler),
		}))
		expect(problemsOf(() => silent.contract((c) => ({ api: c.rpc('/api', { people }), jobs })))).toEqual([
			"procedure 'api.people.signOut': declares signsOut: 'members', and the vocabulary names no action for it (allowed: members: { manage, list, signOut: '<action>' })",
		])
		const unknown = defineVocabulary({
			app: 'notes',
			dimensions: {},
			actions: { 'people.manage': 'Manage the people' },
			roles: { manager: { grants: ['people.manage'] } },
			// @ts-expect-error not an action of the vocabulary
			members: { manage: 'people.manage', list: 'people.manage', signOut: 'people.expel' },
		})
		expect(problemsOf(() => defineApp(unknown).contract((c) => ({ health: c.health('/healthz') })))).toContain(
			"members.signOut: 'people.expel' is not an action of the contract",
		)
	})

	test('a query, a job that starts one and a procedure that finishes one', () => {
		const account = kit.group({ callers: ['human'] }, (r) => ({
			// @ts-expect-error a query signs nobody out
			look: r.query({ session: 'live', signsOut: 'self', output, access: own }).handle(handler),
			// @ts-expect-error only a job finishes a sign-out
			finish: r.mutation({ session: 'live', signsOut: 'finish', output, access: own }).handle(handler),
			// @ts-expect-error not a reach
			all: r.mutation({ session: 'live', signsOut: 'everybody', output, access: own }).handle(handler),
		}))
		// @ts-expect-error a job starts no sign-out
		const sweep = kit.cron('* * * * *', { actions: ['people.read'], signsOut: 'members' }).handle(() => {})
		const problems = problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { account }), jobs: { finish, sweep } })))
		expect(problems).toHaveLength(4)
		expect(problems.join('\n')).toContain(`procedure 'api.account.all': signsOut "everybody" is no reach ${allowed}`)
		expect(problems.join('\n')).toContain(`procedure 'api.account.finish': declares signsOut: 'finish' ${allowed}`)
		expect(problems.join('\n')).toContain(`job 'sweep': declares signsOut: 'members' ${allowed}`)
	})

	test('an application whose requests nothing would finish', () => {
		const account = kit.group({ callers: ['human'] }, (r) => ({
			leave: r.mutation({ session: 'live', signsOut: 'self', output, access: own }).handle(handler),
		}))
		const needs = "needs a cron job that finishes what IAM did not answer (allowed: app.cron('* * * * *', { signsOut: 'finish', … }))"
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { account }) })))).toEqual([
			`procedure 'api.account.leave': declares signsOut, which ${needs}`,
			`members.signOut: ${needs}`,
		])
	})

	test('a job that finishes what nothing in the contract starts', () => {
		const account = kit.group({ callers: ['human'] }, (r) => ({ look: r.query({ output, access: own }).handle(handler) }))
		expect(problemsOf(() => kit.contract((c) => ({ api: c.rpc('/api', { account }), jobs })))).toEqual([
			"job 'finish': declares signsOut: 'finish', and nothing in the contract starts a sign-out (allowed: beside a mutation with signsOut: 'self' or 'members')",
		])
	})

	test('it on a defineContract procedure, whose handler has no such context', () => {
		const evaluated = () =>
			defineContract(vocabulary, (c) => ({
				// @ts-expect-error only a procedure of the staged kit signs anybody out
				api: c.rpc('/api', { callers: ['human'] }, { leave: c.mutation({ signsOut: 'self', output, access: own }) }),
			}))
		expect(problemsOf(evaluated)).toContain(
			"procedure 'api.leave': 'signsOut' is not an option of c.query and c.mutation (allowed: input, output, access, actions, admission, limits, http, session)",
		)
	})

	test('a handler that signs out more than its site declares', () => {
		kit.group({ callers: ['human'] }, (r) => ({
			self: r.mutation({ session: 'live', signsOut: 'self', output, access: own }).handle(async ({ ctx }) => {
				// @ts-expect-error a person names nobody: their own sessions end
				await ctx.signOuts.start({ principalId: 'user:klara' })
				return { ok: true }
			}),
			members: r.mutation({ session: 'live', signsOut: 'members', output, access: others }).handle(async ({ ctx }) => {
				// @ts-expect-error whose sessions end is named
				await ctx.signOuts.start()
				// @ts-expect-error a procedure finishes nothing
				await ctx.signOuts.finish('request')
				return { ok: true }
			}),
			neither: r.mutation({ session: 'live', output, access: own }).handle(async ({ ctx }) => {
				// @ts-expect-error the procedure declares no sign-out
				await ctx.signOuts.start()
				return { ok: true }
			}),
		}))
		kit.cron('* * * * *', { actions: ['people.read'], signsOut: 'finish' }).handle(async ({ ctx }) => {
			// @ts-expect-error a job starts none
			await ctx.signOuts.start({ principalId: 'user:klara' })
		})
		kit.cron('* * * * *', { actions: ['people.read'] }).handle(async ({ ctx }) => {
			// @ts-expect-error the job declares no sign-out
			await ctx.signOuts.finish('request')
		})
	})
})

const postgres = await postgresDatabase({ migrations: new URL('./fixtures/sign-outs/db/migrations-postgres/', import.meta.url), label })
afterAll(() => postgres?.close())

interface Fresh {
	readonly database: Database
	close(): Promise<void>
}

const drivers: readonly { readonly name: string; readonly enabled: boolean; readonly open: () => Promise<Fresh> }[] = [
	{ name: 'SQLite', enabled: true, open: () => testDatabase({ migrations: new URL('./fixtures/sign-outs/db/migrations/', import.meta.url), label }) },
	{
		name: 'Postgres',
		enabled: postgres !== null,
		open() {
			if (postgres === null) throw new Error('no Postgres')
			return Promise.resolve({ database: postgres.database, close: () => Promise.resolve() })
		},
	},
]

const refused = (): Promise<MembershipFailure> => Promise.resolve({ ok: false, reason: 'not_allowed' })
/** A transport, or an application's own double of one, written before IAM signed anybody out. */
const OLDER: IamMembershipRpc = {
	requestDelegation: refused,
	createScope: refused,
	assignMember: refused,
	revokeMember: refused,
	listMembers: refused,
	listAppMembers: refused,
	findMember: refused,
	issueLink: refused,
	revokeLink: refused,
}

/** A script with a person's own key: no page and no cookie. */
const withKey = (kit: { readonly fetch: RpcFetch }, person: TestCaller): RpcFetch => (input, init) => {
	const headers = new Headers(init?.headers)
	headers.set('authorization', `Bearer ${person.key}`)
	return kit.fetch(input, { ...init, headers })
}

const EVA = { id: 'user:eva', email: 'eva@example.test' }
const KLARA = { id: 'user:klara', email: 'klara@example.test' }

for (const driver of drivers) {
	describe.skipIf(!driver.enabled)(`ctx.signOuts on ${driver.name}`, () => {
		let fresh: Fresh

		beforeEach(async () => {
			fresh = await driver.open()
			for (const table of ['departures', 'fabrika_sign_outs']) {
				await runFixedStatement(sessionOf({ database: fresh.database }), `delete from ${table}`, [])
			}
			followed.answers = []
			followed.ask = null
			followed.inTransaction = null
			followed.offered = null
		})

		afterEach(async () => {
			setSystemTime()
			await fresh.close()
		})

		function world(options: Partial<Parameters<typeof testKit<typeof contract>>[1]> = {}) {
			const served = office()
			const kit = testKit(served, { database: fresh.database, ...options })
			const api = (caller: TestCaller) => createClient(contract, 'api', { fetch: kit.browser(caller) })
			const stored = (id: string) => frameworkTablesOf(served.database).signOuts.find(sessionOf({ database: fresh.database }), id)
			const answers = async () => {
				expect(await kit.runJob('follow')).toMatchObject({ status: 'succeeded' })
				return followed.answers
			}
			/** Whether the caller's session still reaches the application. */
			const reaches = (caller: TestCaller) => api(caller).account.whoami().then(() => true, (error: { readonly httpStatus: number }) => error.httpStatus)
			return { kit, api, stored, answers, reaches }
		}

		test('a person ends all their sessions, their agent and nobody else; their key and the next sign-in work', async () => {
			const { kit, api, stored, answers, reaches } = world()
			const laptop = kit.testCaller([{ role: 'member' }], EVA)
			const phone = kit.testCaller([{ role: 'member' }], EVA)
			const klara = kit.testCaller([{ role: 'member' }], KLARA)
			const key = kit.testCaller([{ role: 'member' }], { ...EVA, via: 'key' })
			expect([await reaches(laptop), await reaches(phone)]).toEqual([true, true])
			const [agent, other] = [await kit.agentGrant(laptop), await kit.agentGrant(klara)]
			const assists = (grant: { readonly token: string }) =>
				createClient(contract, 'agents', { fetch: kit.fetch, key: grant.token }).assistant.whoami().then(
					({ id }) => id,
					(error: { readonly httpStatus: number }) => error.httpStatus,
				)
			expect([await assists(agent), await assists(other)]).toEqual([EVA.id, KLARA.id])
			const { requestId, confirmedAt } = await api(laptop).account.signOutEverywhere()
			if (confirmedAt === null) throw new Error('IAM was up and did not confirm')
			expect([await reaches(laptop), await reaches(phone), await reaches(klara)]).toEqual([401, 401, true])
			expect([await assists(agent), await assists(other)]).toEqual([401, KLARA.id])
			const script = createClient(contract, 'api', { fetch: withKey(kit, key) })
			expect(await script.account.whoami()).toEqual({ id: EVA.id })
			expect(await stored(requestId)).toMatchObject({ principal: EVA.id, requestedBy: EVA.id, outcome: { confirmedAt } })
			const again = kit.testCaller([{ role: 'member' }], EVA)
			// Nothing is left for the job, which would otherwise end the new session.
			followed.ask = requestId
			expect(await answers()).toEqual([{ requestId, state: 'confirmed', confirmedAt }])
			expect(await reaches(again)).toBe(true)
		})

		test('an outage of IAM leaves the request to the job, which ends the sessions once IAM answers', async () => {
			const { kit, api, stored, answers, reaches } = world()
			const manager = kit.testCaller([{ role: 'manager' }], EVA)
			const klara = kit.testCaller([{ role: 'member', scope: kit.scope('team', 't-1') }], KLARA)
			kit.signOuts.unreachable()
			const { requestId, confirmedAt } = await api(manager).people.signOut({ personId: KLARA.id })
			expect(confirmedAt).toBeNull()
			expect(await stored(requestId)).toMatchObject({ principal: KLARA.id, requestedBy: EVA.id, outcome: null })
			for (let minute = 0; minute < 3; minute++) {
				expect(await answers()).toEqual([{ requestId, state: 'pending' }])
			}
			expect(await reaches(klara)).toBe(true)
			kit.signOuts.heal()
			const [first] = await answers()
			expect(first).toMatchObject({ requestId, state: 'confirmed' })
			expect(await reaches(klara)).toBe(401)
			expect(await reaches(manager)).toBe(true)
			// The application recorded it, so its next run has nothing to ask.
			expect(await answers()).toEqual([])
		})

		test('a lost answer is pending, and asking again answers the first time and leaves the new sign-in alone', async () => {
			const { kit, api, answers, reaches } = world()
			const eva = kit.testCaller([{ role: 'member' }], EVA)
			kit.signOuts.loseAnswers(1)
			const before = Math.floor(Date.now() / 1000)
			const { requestId, confirmedAt } = await api(eva).account.signOutEverywhere()
			expect(confirmedAt).toBeNull()
			expect(await reaches(eva)).toBe(401)
			const again = kit.testCaller([{ role: 'member' }], EVA)
			// Inside the job's own transaction as well as outside it.
			followed.inTransaction = requestId
			const [answer, second] = await answers()
			expect(second).toEqual(answer)
			expect(answer).toMatchObject({ requestId, state: 'confirmed' })
			expect(answer?.state === 'confirmed' ? answer.confirmedAt - before : -1).toBeWithin(0, 5)
			expect(await reaches(again)).toBe(true)
		})

		test('a request the job brings after a later sign-out answers that one and leaves the new sign-in alone', async () => {
			const { kit, api, answers, reaches } = world()
			const manager = kit.testCaller([{ role: 'manager' }], EVA)
			kit.testCaller([{ role: 'member' }], KLARA)
			kit.signOuts.unreachable()
			const late = await api(manager).people.signOut({ personId: KLARA.id })
			kit.signOuts.heal()
			const { confirmedAt } = await api(manager).people.signOut({ personId: KLARA.id })
			if (confirmedAt === null) throw new Error('IAM was up and did not confirm')
			const again = kit.testCaller([{ role: 'member' }], KLARA)
			expect(await answers()).toEqual([{ requestId: late.requestId, state: 'confirmed', confirmedAt }])
			expect(await reaches(again)).toBe(true)
		})

		test('IAM gets two seconds, and an answer or a failure after them changes nothing', async () => {
			for (const late of [() => Promise.resolve({ ok: true, state: 'confirmed', confirmedAt: 7 } as const), () => Promise.reject(new Error('late'))]) {
				const membership = new class extends RecordingMembership {
					override async signOut(): Promise<SignOutResult> {
						await Bun.sleep(2_300)
						return await late()
					}
				}()
				const { kit, api, stored } = world({ membership })
				const started = performance.now()
				const { requestId, confirmedAt } = await api(kit.testCaller([{ role: 'member' }], EVA)).account.signOutEverywhere()
				expect(performance.now() - started).toBeWithin(1_900, 3_000)
				expect(confirmedAt).toBeNull()
				await Bun.sleep(500)
				expect(await stored(requestId)).toMatchObject({ outcome: null })
				await kit.drain()
			}
		}, 10_000)

		test('a request that IAM could not take is said in the log, with nothing of an error the transport did not word itself', async () => {
			const { stored } = world()
			const session = () => sessionOf({ database: fresh.database })
			const requests = frameworkTablesOf(office().database).signOuts
			const id = '0190a0a0-0000-7000-8000-0000000000f2'
			await requests.record(session(), { id, principal: KLARA.id, requestedBy: EVA.id, requestedAt: 1_000 }, 0)
			const lines: string[] = []
			const logged = spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line))
			try {
				for (const error of [new IamTransportError('signOut'), new Error('https://iam.example.test/?key=secret')]) {
					const membership = new class extends RecordingMembership {
						override signOut(): Promise<SignOutResult> {
							// Before its promise too, as a transport of the application's own may.
							if (!(error instanceof IamTransportError)) throw error
							return Promise.reject(error)
						}
					}()
					const job = signOutFinish({
						iam: new IamMembership(membership, 'office'),
						requests,
						caller: () => Promise.resolve({ credential: 'token', requestId: 'attempt' }),
						assertLive: () => {},
						read: session,
						write: (work) => session().transaction(work),
					})
					expect(await job.finish(id)).toEqual({ requestId: id, state: 'pending' })
				}
			} finally {
				logged.mockRestore()
			}
			expect(lines).toEqual([
				`fabrika: the sign-out '${id}' is pending: iam unavailable: signOut`,
				`fabrika: the sign-out '${id}' is pending: iam unavailable`,
			])
			expect(await stored(id)).toMatchObject({ outcome: null })
		})

		test("a job's request that IAM never answers is pending, and of two calls that got other answers the confirmation is kept", async () => {
			const { stored } = world()
			const session = () => sessionOf({ database: fresh.database })
			const requests = frameworkTablesOf(office().database).signOuts
			const token = () => Promise.resolve({ credential: 'token', requestId: 'attempt' })
			const asking = (signOut: () => Promise<SignOutResult>, waitMs?: number, caller: SignOutFinish['caller'] = token) => {
				const membership = new class extends RecordingMembership {
					override signOut(): Promise<SignOutResult> {
						return signOut()
					}
				}()
				return signOutFinish({
					iam: new IamMembership(membership, 'office'),
					requests,
					caller,
					assertLive: () => {},
					read: session,
					write: (work) => session().transaction(work),
					...(waitMs === undefined ? {} : { waitMs }),
				})
			}
			const id = '0190a0a0-0000-7000-8000-0000000000f1'
			await requests.record(session(), { id, principal: KLARA.id, requestedBy: EVA.id, requestedAt: 1_000 }, 0)
			expect(await asking(() => new Promise(() => {}), 50).finish(id)).toEqual({ requestId: id, state: 'pending' })
			// Nor does the token exchange, which a run needs again after five minutes; a key IAM refuses fails the run instead.
			const never = () => Promise.reject(new Error('IAM is not asked without a token'))
			expect(await asking(never, 50, () => new Promise(() => {})).finish(id)).toEqual({ requestId: id, state: 'pending' })
			await expect(asking(never, 50, () => Promise.reject(new Error('the key was replaced'))).finish(id)).rejects.toThrow('the key was replaced')
			expect(await stored(id)).toMatchObject({ outcome: null })

			// The first call asked in time and hears late; the second asked once the week was over and hears first.
			const late = Promise.withResolvers<SignOutResult>()
			const first = asking(() => late.promise).finish(id)
			const refusal = Promise.withResolvers<SignOutResult>()
			const third = asking(() => refusal.promise).finish(id)
			const expired: SignOutResult = { ok: true, state: 'refused', reason: 'expired' }
			expect(await asking(() => Promise.resolve(expired)).finish(id)).toEqual({ requestId: id, state: 'refused', reason: 'expired' })
			late.resolve({ ok: true, state: 'confirmed', confirmedAt: 2_000 })
			const ended = { requestId: id, state: 'confirmed', confirmedAt: 2_000 } as const
			expect(await first).toEqual(ended)
			refusal.resolve(expired)
			expect(await third).toEqual(ended)
			expect(await asking(() => Promise.reject(new Error('nobody asks again'))).finish(id)).toEqual(ended)
		})

		test("an outage that outlasts the job's token fails its runs before they ask, and the request waits", async () => {
			const { kit, api, stored, answers, reaches } = world()
			const klara = kit.testCaller([{ role: 'member' }], KLARA)
			kit.signOuts.unreachable()
			const { requestId } = await api(kit.testCaller([{ role: 'manager' }], EVA)).people.signOut({ personId: KLARA.id })
			const membership = new RecordingMembership()
			const workloadTokens = { exchange: () => Promise.reject(new Error('connect ECONNREFUSED')) }
			const logged = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const away = bootApp(office(), { database: fresh.database, membership, workloadTokens })
				expect(await away.jobs.run('follow')).toMatchObject({ status: 'failed', code: 'iam_unavailable' })
			} finally {
				logged.mockRestore()
			}
			expect(membership.calls).toEqual([])
			expect(await stored(requestId)).toMatchObject({ outcome: null })
			kit.signOuts.heal()
			expect(await answers()).toMatchObject([{ requestId, state: 'confirmed' }])
			expect(await reaches(klara)).toBe(401)
		})

		test('what is no id of a person is nobody also while IAM is away, and leaves no request the job could not finish', async () => {
			const { kit, api, answers } = world()
			kit.signOuts.unreachable()
			const manager = api(kit.testCaller([{ role: 'manager' }], EVA))
			await expect(manager.people.signOut({ personId: 'p'.repeat(201) })).rejects.toMatchObject({ httpStatus: 404 })
			expect(await runFixedStatement(sessionOf({ database: fresh.database }), 'select id from fabrika_sign_outs', [])).toEqual([])
			expect(await answers()).toEqual([])
		})

		test('IAM is asked for the caller with their own token, and by the job with its own, for what the row says', async () => {
			const membership = new RecordingMembership()
			const { kit, api, answers } = world({ membership })
			const manager = kit.testCaller([{ role: 'manager' }], EVA)
			membership.unreachable = true
			const { requestId } = await api(manager).people.signOut({ personId: KLARA.id })
			await answers()
			const asked = membership.calls.flatMap((call) => (call.method === 'signOut' ? [call.input] : []))
			expect(asked).toHaveLength(2)
			const named = { app: kit.appId, id: requestId, principalId: KLARA.id, requestedBy: EVA.id, requestedAt: expect.any(Number) }
			expect(asked).toEqual([expect.objectContaining(named), expect.objectContaining(named)])
			expect(asked[0]?.requestedAt).toBe(asked[1]?.requestedAt ?? -1)
			expect(asked[0]?.credential).not.toBe(asked[1]?.credential ?? null)
		})

		test('nobody but a live session of a person who holds the action signs another person out', async () => {
			const { kit, api, reaches } = world()
			const klara = kit.testCaller([{ role: 'member' }], KLARA)
			const signOut = (fetch: RpcFetch, personId: string = KLARA.id) => createClient(contract, 'api', { fetch }).people.signOut({ personId })
			await expect(signOut(kit.browser(klara), EVA.id)).rejects.toMatchObject({ httpStatus: 403 })
			const script = kit.testCaller([{ role: 'manager' }], { ...EVA, via: 'key' })
			const keyed = withKey(kit, script)
			await expect(signOut(keyed)).rejects.toMatchObject({ httpStatus: 403, type: 'session_required' })
			await expect(createClient(contract, 'api', { fetch: keyed }).account.signOutEverywhere()).rejects.toMatchObject({ type: 'session_required' })
			expect(await reaches(klara)).toBe(true)
			// A holder names only the application's own people, and the answer says nothing of anybody else.
			const manager = kit.testCaller([{ role: 'manager' }], EVA)
			const stranger = kit.testCaller([{ action: 'people.read' }], { id: 'user:stranger' })
			for (const personId of ['user:nobody', stranger.id, '']) {
				await expect(api(manager).people.signOut({ personId })).rejects.toMatchObject({ httpStatus: 404 })
			}
		})

		test('a request over a week old ends nothing, and the job asks IAM of it once', async () => {
			const { kit, api, answers, reaches } = world()
			const klara = kit.testCaller([{ role: 'member' }], KLARA)
			const manager = kit.testCaller([{ role: 'manager' }], EVA)
			kit.signOuts.unreachable()
			setSystemTime(new Date(Date.now() - 8 * 24 * 60 * 60 * 1000))
			const old = await api(manager).people.signOut({ personId: KLARA.id })
			setSystemTime()
			kit.signOuts.heal()
			expect(await answers()).toEqual([{ requestId: old.requestId, state: 'refused', reason: 'expired' }])
			// The refusal is kept, so the job asks IAM no more.
			followed.ask = old.requestId
			kit.signOuts.unreachable()
			expect(await answers()).toEqual([{ requestId: old.requestId, state: 'refused', reason: 'expired' }])
			expect(await reaches(klara)).toBe(true)
		})

		test('what IAM refuses is an error of the procedure and an answer of the job', async () => {
			const membership = new class extends RecordingMembership {
				answer: SignOutResult = { ok: true, state: 'pending' }
				override signOut(): Promise<SignOutResult> {
					return Promise.resolve(this.answer)
				}
			}()
			const { kit, api, stored, answers } = world({ membership })
			const manager = api(kit.testCaller([{ role: 'manager' }], EVA))
			const { requestId } = await manager.people.signOut({ personId: KLARA.id })
			const expected: readonly [SignOutResult, number][] = [
				[{ ok: true, state: 'refused', reason: 'not_allowed' }, 403],
				[{ ok: true, state: 'refused', reason: 'not_a_member' }, 404],
				[{ ok: false, reason: 'not_allowed' }, 403],
				[{ ok: false, reason: 'invalid_token' }, 401],
			]
			for (const [answer, httpStatus] of expected) {
				membership.answer = answer
				await expect(manager.people.signOut({ personId: KLARA.id })).rejects.toMatchObject({ httpStatus })
			}
			// The job itself is refused: its run fails, and the request waits for the next one.
			expect(await kit.runJob('follow')).toMatchObject({ status: 'failed' })
			expect(await stored(requestId)).toMatchObject({ outcome: null })
			membership.answer = { ok: true, state: 'refused', reason: 'not_allowed' }
			expect(await answers()).toEqual([{ requestId, state: 'refused', reason: 'not_allowed' }])
			expect(await stored(requestId)).toMatchObject({ outcome: { refused: 'not_allowed' } })
		})

		test('a job finishes only what a person of this application asked for', async () => {
			const { kit, answers, reaches } = world()
			const eva = kit.testCaller([{ role: 'member' }], EVA)
			for (const ask of ['0190a0a0-0000-7000-8000-0000000000e1', EVA.id]) {
				followed.ask = ask
				expect(await answers()).toEqual([{ requestId: ask, state: 'refused', reason: 'unknown_request' }])
			}
			expect(await reaches(eva)).toBe(true)
			expect(await kit.runJob('idle')).toMatchObject({ status: 'succeeded' })
			expect(followed.offered).toBe(false)
		})

		test('a handler that fails after it asked leaves no request behind', async () => {
			const { kit, api, answers } = world()
			kit.signOuts.unreachable()
			const failing = { id: 'user:failing' }
			await expect(api(kit.testCaller([{ role: 'member' }], failing)).account.fail()).rejects.toMatchObject({ httpStatus: 500 })
			const session = sessionOf({ database: fresh.database })
			expect(await runFixedStatement(session, `select id from fabrika_sign_outs where principal_id = 'user:failing'`, [])).toEqual([])
			expect(await answers()).toEqual([])
		})

		test('an application that signs people out does not boot without an IAM to ask', () => {
			expect(() => bootApp(office(), { database: fresh.database })).toThrow(/asks IAM to .*sign a person out/)
			expect(() => bootApp(office(), { database: fresh.database, membership: OLDER })).toThrow('has no signOut')
		})
	})
}

describe('the generated suites', () => {
	test("the access cases reach such a procedure, and signing the case's own caller out ends no later case", async () => {
		const database = await testDatabase({ migrations: new URL('./fixtures/sign-outs/db/migrations/', import.meta.url), label })
		try {
			const cases = endpointAccessKit(office(), tables, database)
			for (const [endpoint, input] of [['api.account.signOutEverywhere', {}], ['api.people.signOut', { personId: KLARA.id }]] as const) {
				expect(await cases.global(endpoint, input)).toEqual({ answered: true })
				expect(await cases.global(endpoint, input)).toEqual({ answered: true })
				expect(await cases.personalKey(endpoint)).toEqual({ refused: true })
			}
			// Each of the caller's own sign-outs went through; nobody by that id is there to be signed out by the other one.
			const settled = await runFixedStatement(sessionOf({ database: database.database }), 'select state from departures', [])
			expect(settled).toEqual([{ state: 'confirmed' }, { state: 'confirmed' }])
		} finally {
			await database.close()
		}
	})
})
