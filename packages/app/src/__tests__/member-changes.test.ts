// Who lost or regained access to the application (ADR-0111): the framework's job asks IAM, records what changed and kicks
// the job that declares `memberChanges`, which handles each change in the transaction that marks it. A change survives a
// crash between any two steps, an outage of IAM and two readings at once; people who left before the application first
// asked start no work; and an application without the declaration asks nothing. On SQLite (a Durable Object's storage)
// always, and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { compileContract, ContractError, defineApp } from '@fabrika/app/contract'
import { BootError, type JobRunResult, MEMBER_CHANGES_JOB, type MemberChange, type OperationsReport, serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import type { IamMembershipBinding } from '@fabrika/auth'
import type { MemberAccess, MemberChangesInput, MemberChangesResult, MembershipFailure } from '@fabrika/auth-core'
import { memberChangesJob, OPS_IMPORT_BOOKKEEPING_TABLES } from '@fabrika/auth-core'
import { applicationSchema, type Database, scoped } from '@fabrika/db'
import { dataAccessOf, frameworkTablesOf } from '@fabrika/db/framework'
import { FRAMEWORK_MIGRATIONS, MEMBER_CURSOR_TABLE, MEMBER_STATES_TABLE } from '@fabrika/db/migrations'
import { openPostgres } from '@fabrika/db/postgres'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { SQL } from 'bun'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { schemaFromContract } from '../contract/platform'
import { type MemberReadingParts, readMemberChanges } from '../jobs/member-changes'
import { tables } from './cloudflare-fixture/src/db/tables'
import { vocabulary } from './cloudflare-fixture/src/vocabulary'
import { bootApp } from './fixtures/implement/harness'

const DAY = 24 * 60 * 60
const app = defineApp(vocabulary, tables)

/** What the job does with the changes it reads next: how many it reads, and where it fails. */
const plan: { limit: number; loops: boolean; failAt: 'before' | 'after' | null; meanwhile: ((change: MemberChange) => Promise<void>) | null } = {
	limit: 50,
	loops: true,
	failAt: null,
	meanwhile: null,
}
/** Every attempt of the job, and what each `done` answered. */
const seen: { runs: number; marked: boolean[] } = { runs: 0, marked: [] }

const offboard = app.cron('17 3 * * *', { actions: ['notes.write'], memberChanges: true }).handle(async ({ ctx }) => {
	seen.runs++
	for (;;) {
		const changes = await ctx.memberChanges.pending({ limit: plan.limit })
		for (const change of changes) {
			await plan.meanwhile?.(change)
			await ctx.transaction(async (tx) => {
				const marked = await tx.memberChanges.done(change)
				seen.marked.push(marked)
				if (!marked) return
				if (plan.failAt === 'before') throw new Error('the job failed before its work')
				const workspace = await tx.ref('notes.write', 'workspace', 'people')
				await tx.db.in(workspace).notes.insert({ title: `${change.principalId} ${change.state} ${change.changedAt}` })
				if (plan.failAt === 'after') throw new Error('the job failed after its work')
			})
		}
		if (changes.length < plan.limit || !plan.loops) return
	}
})

const quiet = app.cron('0 4 * * *', { actions: ['notes.read'] }).handle(() => {})

const contract = app.contract((c) => ({ health: c.health('/healthz'), jobs: { offboard, quiet } }))
const without = app.contract((c) => ({ health: c.health('/healthz'), jobs: { quiet } }))

// ── IAM ────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface IamPerson {
	disabledAt: number | null
	holds: boolean
	erasedAt: number | null
	changedAt: number | null
	/** When IAM last touched anything a window reads. */
	touchedAt: number
}

/** IAM as `memberChanges` answers it, on a clock of its own: pages of three, a window with IAM's overlap, and faults. */
class ScriptedIam {
	now = Math.floor(Date.now() / 1_000)
	readonly people = new Map<string, IamPerson>()
	readonly asked: MemberChangesInput[] = []
	/** The answer to every call while set. */
	refuses: MembershipFailure | null = null
	/** Runs before each page is read, and may throw: IAM is unreachable, or something happens meanwhile. */
	before: ((call: number) => Promise<void> | void) | null = null
	after: ((call: number) => Promise<void> | void) | null = null
	pageSize = 3

	add(id: string, holds = true): void {
		this.people.set(id, { disabledAt: null, holds, erasedAt: null, changedAt: null, touchedAt: this.now })
	}

	#change(id: string, change: (person: IamPerson) => void): void {
		const person = this.people.get(id)
		if (person === undefined) throw new Error(`no person ${id}`)
		change(person)
		person.changedAt = this.now
		person.touchedAt = this.now
	}

	disable(id: string): void {
		this.#change(id, (person) => person.disabledAt = this.now)
	}

	enable(id: string): void {
		this.#change(id, (person) => person.disabledAt = null)
	}

	revoke(id: string): void {
		this.#change(id, (person) => person.holds = false)
	}

	grant(id: string): void {
		this.#change(id, (person) => person.holds = true)
	}

	erase(id: string): void {
		this.#change(id, (person) => person.erasedAt = this.now)
	}

	/** IAM forgets whom it erased more than thirty days ago. */
	prune(): void {
		for (const [id, { erasedAt }] of this.people) {
			if (erasedAt !== null && erasedAt < this.now - 30 * DAY) this.people.delete(id)
		}
	}

	stateOf(id: string): MemberAccess['state'] {
		const person = this.people.get(id)
		if (person === undefined || person.erasedAt !== null) return 'erased'
		return person.disabledAt !== null ? 'disabled' : person.holds ? 'active' : 'no_access'
	}

	async memberChanges(input: MemberChangesInput): Promise<MemberChangesResult> {
		const call = this.asked.push(input)
		await this.before?.(call)
		if (this.refuses !== null) return this.refuses
		const { since, after = '' } = input
		const due = [...this.people].filter(([id, person]) => id > after && (since === null || person.touchedAt >= since - 120)).sort(([a], [b]) =>
			a < b ? -1 : 1
		)
		const page = due.slice(0, this.pageSize)
		const answer = {
			ok: true,
			now: this.now,
			changes: page.map(([id, person]) => ({ principalId: id, state: this.stateOf(id), changedAt: person.changedAt })),
			next: due.length > this.pageSize ? (page.at(-1)?.[0] ?? null) : null,
		} as const
		await this.after?.(call)
		return { ...answer, changes: [...answer.changes] }
	}

	rpc(): IamMembershipBinding {
		const refused = () => Promise.resolve({ ok: false, reason: 'not_allowed' } as const)
		return {
			memberChanges: (input) => this.memberChanges(input),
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
	}
}

// ── The databases ──────────────────────────────────────────────────────────────────────────────────────────────────

const POSTGRES_TABLE = `create table notes (
	id text primary key,
	workspace_id text not null,
	title text not null,
	created_by text not null,
	version integer not null,
	unique (id, workspace_id)
);`

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR] ?? ''
if (url === '') {
	console.warn(`member-changes.test.ts: set ${URL_VAR} to run the Postgres half as well`)
}

async function admin(statement: string): Promise<void> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		await sql.unsafe(statement)
	} finally {
		await sql.close()
	}
}

interface Fresh {
	readonly database: Database
	close(): Promise<void>
}

const drivers: readonly { readonly name: string; readonly enabled: boolean; readonly open: () => Promise<Fresh> }[] = [
	{
		name: 'SQLite',
		enabled: true,
		open: () => testDatabase({ migrations: new URL('./cloudflare-fixture/db/migrations/', import.meta.url), label: 'member-changes.test.ts' }),
	},
	{
		name: 'Postgres',
		enabled: url !== '',
		async open() {
			const schema = applicationSchema(`members-${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`)
			const framework = FRAMEWORK_MIGRATIONS.map((file) => file.sql).join('\n')
			await admin(`create schema ${schema}; set search_path to ${schema}; ${framework} ${POSTGRES_TABLE}`)
			const database = openPostgres({ url, schema, max: 4 })
			return {
				database,
				async close() {
					await database.close()
					await admin(`drop schema ${schema} cascade`)
				},
			}
		},
	},
]

const layerOf = () => scoped(tables)
type Layer = ReturnType<typeof layerOf>

/** Random orders per database. `MEMBER_CHANGES_SEEDS` runs more of them. */
const SEEDS = Number(process.env['MEMBER_CHANGES_SEEDS'] ?? 40)

const SUCCEEDED: JobRunResult = { status: 'succeeded', attempts: 1 }

const problemsOf = (work: () => unknown): readonly string[] => {
	try {
		work()
	} catch (error) {
		if (error instanceof ContractError || error instanceof BootError) return error.problems
		throw error
	}
	return []
}

/** A repeatable random source (mulberry32), so a failing order is run again by its seed. */
function random(seed: number): () => number {
	let state = seed
	return () => {
		state = (state + 0x6d2b79f5) | 0
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
	}
}

describe('the declaration', () => {
	test('is part of the contract only where a job declares it, and reaches the schema IAM reads', () => {
		const artifact = compileContract(contract, tables)
		expect(artifact.declared).toEqual({
			'job:offboard': { sql: null, unscoped: {}, connect: [], issues: null, memberChanges: true },
		})
		expect(memberChangesJob(artifact)).toBe('offboard')
		expect(schemaFromContract(artifact).workloads).toEqual([
			{ kind: 'job', name: 'offboard', actions: ['notes.write'], memberChanges: true },
			{ kind: 'job', name: 'quiet', actions: ['notes.read'] },
		])
		const undeclared = compileContract(without, tables)
		expect(memberChangesJob(undeclared)).toBeNull()
		expect(JSON.stringify([undeclared, schemaFromContract(undeclared)])).not.toContain('memberChanges')
	})

	test('belongs to one cron job', () => {
		const second = app.cron('0 5 * * *', { actions: ['notes.read'], memberChanges: true }).handle(() => {})
		expect(problemsOf(() => compileContract(app.contract((c) => ({ health: c.health('/healthz'), jobs: { offboard, second } })), tables))).toEqual([
			"job 'second': declares memberChanges, which job 'offboard' already declares: one job handles every change once",
		])
	})
})

for (const driver of drivers) {
	describe.skipIf(!driver.enabled)(`the changes of people's access on ${driver.name}`, () => {
		let fresh: Fresh
		let quieted: ReturnType<typeof spyOn>

		beforeEach(async () => {
			Object.assign(plan, { limit: 50, loops: true, failAt: null, meanwhile: null })
			Object.assign(seen, { runs: 0, marked: [] })
			quieted = spyOn(console, 'error').mockImplementation(() => {})
			fresh = await driver.open()
		})

		afterEach(async () => {
			quieted.mockRestore()
			await fresh.close()
		})

		const exec = (statement: string) => runFixedStatement(sessionOf({ database: fresh.database }), statement, [])
		/** What the job wrote, one line per change it handled: `<person> <state>`, or with the change's time. */
		const handled = async (withTime = false): Promise<string[]> => {
			const rows = await exec('select title from notes')
			const titles = rows.map((row) => typeof row === 'object' && row !== null && 'title' in row ? String(row.title) : '')
			return titles.map((title) => withTime ? title : title.split(' ').slice(0, 2).join(' ')).sort()
		}
		const waiting = async (layer: Layer, includeInitial = false) =>
			(await frameworkTablesOf(layer).members.pending(sessionOf({ database: fresh.database }), 500, includeInitial))
				.map(({ principalId, state }) => `${principalId} ${state}`)

		/** A kit over its stand-in IAM. */
		const kitOver = () => {
			const layer = layerOf()
			return { kit: testKit(serve(contract, { database: layer }), { database: fresh.database }), layer }
		}
		/** A process of the application over `iam`: its kit, its data layer, and what it reports to Operations. */
		const processOver = (iam: ScriptedIam) => {
			const layer = layerOf()
			const reports: OperationsReport[] = []
			const kit = testKit(serve(contract, { database: layer }), { database: fresh.database, membership: iam.rpc() })
			const reporter = {
				report: async (report: OperationsReport) => {
					reports.push(report)
				},
			}
			return { kit, layer, reports, reporter, read: () => kit.runJob(MEMBER_CHANGES_JOB, { reporter }) }
		}
		const scripted = () => {
			const iam = new ScriptedIam()
			return { iam, ...processOver(iam) }
		}
		/** The parts of one reading, without the kit's run around it: a crash is put between its steps by `transaction`. */
		const partsOf = (iam: ScriptedIam, layer: Layer, transaction: MemberReadingParts['data']['transaction']): MemberReadingParts => ({
			job: 'offboard',
			credential: { authority: async () => ({ ok: true, perms: [], token: 'token' }) },
			iam: {
				memberChanges: ({ credential, requestId }, since, after) =>
					iam.memberChanges({ app: 'notes@test', credential, requestId, since, ...(after === undefined ? {} : { after }) }),
			},
			data: { transaction },
			tables: frameworkTablesOf(layer),
		})
		/** Moves the reading's marks `minutes` into the past: the database's clock is real. */
		const longAgo = (column: 'started_at' | 'answered_at' | 'listed_at' | 'reported_at', minutes: number) =>
			exec(`update fabrika_member_cursor set ${column} = ${column} - ${minutes * 60_000}`)

		test('an application without the declaration runs no such job, and its tables stay empty', async () => {
			const iam = new ScriptedIam()
			const kit = testKit(serve(without, { database: scoped(tables) }), { database: fresh.database, membership: iam.rpc() })
			const due = await kit.runDueJobs({ within: 60 * 60_000 })
			expect(due.map(({ job }) => job)).not.toContain(MEMBER_CHANGES_JOB)
			await expect(kit.runJob(MEMBER_CHANGES_JOB)).rejects.toThrow(`no job '${MEMBER_CHANGES_JOB}' in the contract`)
			expect(iam.asked).toEqual([])
			expect(await exec('select * from fabrika_member_states')).toEqual([])
			expect(await exec('select * from fabrika_member_cursor')).toEqual([])
		})

		test('what the reading records is bookkeeping of the framework, so an application nobody used yet still takes an import', async () => {
			const { iam, read } = scripted()
			iam.add('ann')
			await read()
			for (const table of [MEMBER_CURSOR_TABLE, MEMBER_STATES_TABLE]) {
				expect(await exec(`select 1 as one from ${table}`)).toHaveLength(1)
				expect(OPS_IMPORT_BOOKKEEPING_TABLES).toContain(table)
			}
		})

		test('the declaration needs the IAM transport, or the application does not boot', () => {
			expect(problemsOf(() => bootApp(serve(contract, { database: layerOf() }), { database: fresh.database }))).toContain(
				"job 'offboard' declares memberChanges, and the runtime adapter supplies no IAM membership transport (the IAM binding on Cloudflare; FABRIKA_IAM_RPC_URL and FABRIKA_IAM_RPC_KEY on Bun)",
			)
			expect(problemsOf(() => bootApp(serve(without, { database: layerOf() }), { database: fresh.database }))).toEqual([])
		})

		test('disabling a person, taking its roles, erasing it and enabling it again each reach the job once', async () => {
			const { kit } = kitOver()
			const editor = (id: string) => kit.testCaller([{ role: 'editor' }], { id })
			const [ann, ben, cat, dan] = [editor('ann'), editor('ben'), editor('cat'), editor('dan')]
			expect(await kit.runJob(MEMBER_CHANGES_JOB)).toEqual(SUCCEEDED)
			expect(seen.runs).toBe(0)
			kit.disable(ann)
			kit.revokeRoles(ben)
			kit.erase(cat)
			expect(await kit.runJob(MEMBER_CHANGES_JOB)).toEqual(SUCCEEDED)
			expect(await handled()).toEqual(['ann disabled', 'ben no_access', 'cat erased'])
			expect(await kit.runJob(MEMBER_CHANGES_JOB)).toEqual(SUCCEEDED)
			expect(seen.runs).toBe(1)
			kit.enable(ann)
			await kit.runJob(MEMBER_CHANGES_JOB)
			expect(await handled()).toEqual(['ann active', 'ann disabled', 'ben no_access', 'cat erased'])
			// Left and back before anyone asked: nothing happened.
			kit.disable(dan)
			kit.enable(dan)
			await kit.runJob(MEMBER_CHANGES_JOB)
			expect(seen.runs).toBe(2)
			expect(await handled()).toHaveLength(4)
		})

		test('the scheduler reads once a minute, and the job runs right after the reading that found a change', async () => {
			const { kit } = kitOver()
			const ann = kit.testCaller([{ role: 'editor' }], { id: 'ann' })
			await kit.runJob(MEMBER_CHANGES_JOB)
			kit.disable(ann)
			expect(await kit.runDueJobs({ within: 60_000 })).toEqual([{ job: MEMBER_CHANGES_JOB, result: SUCCEEDED }])
			expect(await handled()).toEqual(['ann disabled'])
		})

		test('the first reading of two hundred people, fifty of them disabled, starts no work; the job may still ask for them', async () => {
			const { kit, layer } = kitOver()
			for (let index = 0; index < 200; index++) {
				kit.testCaller([{ role: 'editor' }], { id: `person-${String(index).padStart(3, '0')}`, disabled: index % 4 === 0 })
			}
			expect(await kit.runJob(MEMBER_CHANGES_JOB)).toEqual(SUCCEEDED)
			expect(seen.runs).toBe(0)
			expect(await waiting(layer)).toEqual([])
			const everyone = await waiting(layer, true)
			expect(everyone).toHaveLength(200)
			expect(everyone.filter((line) => line.endsWith(' disabled'))).toHaveLength(50)
			await kit.runJob('offboard')
			expect(await handled()).toEqual([])
		})

		test('the first reading knows when each of them left, a year or five minutes ago, and still starts no work', async () => {
			const { iam, read, layer } = scripted()
			const started = iam.now
			iam.pageSize = 500
			for (let index = 0; index < 200; index++) iam.add(`person-${String(index).padStart(3, '0')}`)
			for (let index = 0; index < 50; index++) {
				iam.now = started - 5 * 60 - index * 7 * DAY
				iam[index % 2 === 0 ? 'disable' : 'revoke'](`person-${String(index * 4).padStart(3, '0')}`)
			}
			iam.now = started
			expect(await read()).toEqual(SUCCEEDED)
			expect(seen.runs).toBe(0)
			expect(await waiting(layer)).toEqual([])
			expect((await waiting(layer, true)).filter((line) => !line.endsWith(' active'))).toHaveLength(50)
		})

		test('whoever leaves while IAM does not yet answer the first reading is a change', async () => {
			const { iam, read } = scripted()
			const now = iam.now
			for (const id of ['ann', 'ben', 'cat']) iam.add(id)
			iam.now = now - 3_600
			iam.disable('ben')
			iam.before = () => {
				throw new Error('IAM is out')
			}
			await read()
			await longAgo('started_at', 20)
			iam.now = now - 600
			iam.disable('ann')
			iam.before = null
			await read()
			expect(await handled()).toEqual(['ann disabled'])
		})

		test("a failed job leaves its change waiting with none of its work, and the job's next run handles it", async () => {
			const { kit } = kitOver()
			const ann = kit.testCaller([{ role: 'editor' }], { id: 'ann' })
			await kit.runJob(MEMBER_CHANGES_JOB)
			kit.disable(ann)
			plan.failAt = 'before'
			await kit.runJob(MEMBER_CHANGES_JOB)
			expect(await handled()).toEqual([])
			plan.failAt = 'after'
			expect((await kit.runJob('offboard')).status).toBe('failed')
			expect(await handled()).toEqual([])
			// The reading does not start a job again that keeps failing.
			const { runs } = seen
			await kit.runJob(MEMBER_CHANGES_JOB)
			expect(seen.runs).toBe(runs)
			plan.failAt = null
			expect(await kit.runJob('offboard')).toEqual(SUCCEEDED)
			expect(await handled()).toEqual(['ann disabled'])
		})

		test('more changes than one run of the job takes are finished without its schedule', async () => {
			Object.assign(plan, { limit: 2, loops: false })
			const { iam, read } = scripted()
			for (let index = 0; index < 7; index++) iam.add(`p-${index}`)
			await read()
			iam.now += 60
			for (let index = 0; index < 7; index++) iam.disable(`p-${index}`)
			for (let minute = 0; minute < 3; minute++) await read()
			expect(await handled()).toHaveLength(6)
			await read()
			expect(await handled()).toHaveLength(7)
			const { runs } = seen
			await read()
			expect(seen.runs).toBe(runs)
		})

		test('a change that arrives while the job handles an older one is not lost: the older is not marked, the newer comes next', async () => {
			const { iam, read } = scripted()
			const other = processOver(iam)
			iam.add('ann')
			await read()
			iam.now += 60
			iam.revoke('ann')
			plan.meanwhile = async () => {
				plan.meanwhile = null
				iam.now += 60
				iam.disable('ann')
				await other.read()
			}
			await read()
			expect(seen.marked).toEqual([false, true])
			expect(await handled()).toEqual(['ann disabled'])
		})

		test('IAM is out for an hour: nothing is lost, Operations hears once, and everything arrives with the first answer', async () => {
			const { iam, read, reports, layer } = scripted()
			for (const id of ['ann', 'ben', 'cat', 'dan', 'eve']) iam.add(id)
			await read()
			iam.before = () => {
				throw new Error('connect ECONNREFUSED https://iam.internal.test')
			}
			iam.now += 1_800
			iam.disable('ann')
			iam.revoke('ben')
			expect(await read()).toEqual(SUCCEEDED)
			expect(reports).toEqual([])
			await longAgo('answered_at', 20)
			for (let minute = 0; minute < 3; minute++) expect(await read()).toEqual(SUCCEEDED)
			expect(reports).toHaveLength(1)
			expect(reports[0]).toMatchObject({ type: 'MemberChangesUnanswered', tags: { job: 'offboard', code: 'unavailable' } })
			expect(JSON.stringify([reports, quieted.mock.calls])).not.toContain('iam.internal.test')
			iam.now += 1_800
			iam.erase('cat')
			// An older IAM refuses the question, and a page of the answer is lost: the reading starts over.
			Object.assign(iam, { before: null, refuses: { ok: false, reason: 'not_allowed' } })
			expect(await read()).toEqual(SUCCEEDED)
			iam.refuses = null
			const asked = iam.asked.length
			iam.pageSize = 2
			iam.before = (call) => {
				if (call === asked + 2) throw new Error('the connection was lost')
			}
			await read()
			expect(seen.runs).toBe(1)
			iam.before = null
			await read()
			expect(await handled()).toEqual(['ann disabled', 'ben no_access', 'cat erased'])
			expect(await waiting(layer)).toEqual([])
			expect(reports).toHaveLength(1)
		})

		test('Operations hears when the daily listing alone goes unanswered, though the question of each minute is', async () => {
			const { iam, read, reports } = scripted()
			for (const id of ['ann', 'ben']) iam.add(id)
			await read()
			await longAgo('listed_at', 25 * 60)
			iam.before = () => {
				if (iam.asked.at(-1)?.since === null) throw new Error('the listing takes too long')
			}
			iam.now += 60
			iam.disable('ann')
			expect(await read()).toEqual(SUCCEEDED)
			// What the minute's question answered is handled all the same.
			expect(await handled()).toEqual(['ann disabled'])
			expect(reports).toEqual([])
			await longAgo('answered_at', 20)
			for (let minute = 0; minute < 3; minute++) await read()
			expect(reports).toMatchObject([{ type: 'MemberChangesUnanswered', tags: { code: 'unavailable' } }])
			// An hour later it is said again, and the listing that ends ends the silence.
			await longAgo('reported_at', 61)
			await read()
			expect(reports).toHaveLength(2)
			iam.before = null
			await read()
			await longAgo('reported_at', 61)
			iam.before = () => {
				throw new Error('IAM is out')
			}
			await read()
			expect(reports).toHaveLength(2)
		})

		test('a change on a page already read, while the rest is read, is in the next reading', async () => {
			const { iam, read } = scripted()
			for (const id of ['a', 'b', 'c', 'd', 'e']) iam.add(id)
			await read()
			for (const id of ['b', 'c', 'd', 'e']) {
				iam.now += 600
				iam.disable(id)
			}
			const asked = iam.asked.length
			iam.after = (call) => {
				if (call === asked + 1) {
					iam.now += 600
					iam.disable('a')
					iam.now += 600
				}
			}
			await read()
			iam.now += 600
			await read()
			expect(await handled()).toEqual(['a disabled', 'b disabled', 'c disabled', 'd disabled', 'e disabled'])
		})

		test('erased while the application was off past the thirty days IAM names them: they keep their state, and Operations hears', async () => {
			const { iam, read, reports, layer } = scripted()
			for (const id of ['ann', 'ben', 'cat']) iam.add(id)
			await read()
			for (const id of ['ann', 'ben']) iam.erase(id)
			iam.now += 41 * DAY
			iam.prune()
			expect([...iam.people.keys()]).toEqual(['cat'])
			for (const column of ['answered_at', 'listed_at'] as const) await longAgo(column, 41 * 24 * 60)
			await read()
			expect(reports.map(({ type }) => type)).toEqual(['MemberChangesGap', 'MemberListingDoubted'])
			expect(await handled()).toEqual([])
			expect(await waiting(layer, true)).toEqual(['ann active', 'ben active', 'cat active'])
		})

		test('no time makes a person who is missing without a word erased: not a day, not a month, not a year', async () => {
			const { iam, read, reports, layer } = scripted()
			for (const id of ['ann', 'ben', 'cat', 'dan']) iam.add(id)
			await read()
			iam.people.delete('ann')
			const days = [1, 28, 2, 31, 365]
			for (const [index, count] of days.entries()) {
				for (const column of ['started_at', 'answered_at', 'listed_at'] as const) await longAgo(column, count * 24 * 60 + 1)
				await read()
				expect(await waiting(layer)).toEqual([])
				expect(reports).toHaveLength(index + 1)
				// Not again with the next minute's reading: the listing is a day old again only tomorrow.
				await read()
				expect(reports).toHaveLength(index + 1)
			}
			expect(seen.runs).toBe(0)
			expect(new Set(reports.map(({ type }) => type))).toEqual(new Set(['MemberListingDoubted']))
			expect(reports[0]?.message).toContain('names 3 and leaves out 1')
			// The others are still heard of, by name.
			iam.now += 60
			iam.disable('ben')
			iam.erase('cat')
			await read()
			expect(await handled()).toEqual(['ben disabled', 'cat erased'])
			// The same people are one issue, which may be ignored; one more who goes missing is another.
			expect(new Set(reports.map(({ fingerprint }) => fingerprint.join())).size).toBe(1)
			iam.people.delete('dan')
			await longAgo('listed_at', 25 * 60)
			await read()
			expect(new Set(reports.map(({ fingerprint }) => fingerprint.join())).size).toBe(2)
			expect(await handled()).toEqual(['ben disabled', 'cat erased'])
		})

		test('people whose erasure the job handled raise no doubt once IAM forgets them, and their ids go', async () => {
			const { iam, read, reports, layer } = scripted()
			for (const id of ['ann', 'ben', 'cat']) iam.add(id)
			await read()
			for (const id of ['ann', 'ben']) iam.erase(id)
			await read()
			expect(await handled()).toEqual(['ann erased', 'ben erased'])
			iam.now += 16 * DAY
			await read()
			iam.now += 16 * DAY
			iam.prune()
			await longAgo('listed_at', 25 * 60)
			await read()
			expect(reports).toEqual([])
			expect(await waiting(layer, true)).toEqual(['cat active'])
			// One more who is missing without a word is doubted, however many the listing names.
			for (const id of ['dan', 'eve', 'fay']) iam.add(id)
			iam.now += 60
			await read()
			iam.people.delete('dan')
			await longAgo('listed_at', 25 * 60)
			await read()
			expect(reports.map(({ type }) => type)).toEqual(['MemberListingDoubted'])
			expect(await handled()).toEqual(['ann erased', 'ben erased'])
			expect((await waiting(layer, true)).sort()).toEqual(['cat active', 'dan active', 'eve active', 'fay active'])
		})

		test('Operations hears of a gap longer than IAM names an erased person: who came and went in it is unknown', async () => {
			const { iam, read, reports } = scripted()
			iam.add('ann')
			await read()
			iam.now += 29 * DAY
			await read()
			expect(reports).toEqual([])
			iam.add('ben')
			iam.erase('ben')
			iam.now += 32 * DAY
			iam.prune()
			await read()
			expect(reports).toMatchObject([{ type: 'MemberChangesGap', tags: { job: 'offboard' } }])
			await read()
			expect(reports).toHaveLength(1)
		})

		test('a listing that leaves out most people is not believed: nobody is taken for erased, and Operations hears', async () => {
			const { iam, read, reports, layer } = scripted()
			for (const id of ['ann', 'ben', 'cat', 'dan']) iam.add(id)
			await read()
			const people = new Map(iam.people)
			for (const id of ['ann', 'ben', 'cat']) iam.people.delete(id)
			await longAgo('listed_at', 25 * 60)
			await read()
			expect(await waiting(layer)).toEqual([])
			expect(seen.runs).toBe(0)
			expect(reports).toMatchObject([{ type: 'MemberListingDoubted' }])
			for (const [id, person] of people) iam.people.set(id, person)
			await longAgo('listed_at', 25 * 60)
			await read()
			expect(reports).toHaveLength(1)
			expect(await handled()).toEqual([])
		})

		// In three parts, each of every third step, as every one of them costs a few dozen commits.
		test.each([1, 2, 3])('a crash between any two steps of a reading loses no change and handles none twice, from step %i on', async (first) => {
			const crash = new Error('the process died')
			const { iam, kit, layer } = scripted()
			const data = dataAccessOf(layer)
			for (let step = first;; step += 3) {
				iam.people.clear()
				const people = ['a', 'b', 'c', 'd', 'e'].map((id) => `${id}-${step}`)
				for (const id of people) iam.add(id)
				await exec('delete from fabrika_member_states')
				await exec('delete from fabrika_member_cursor')
				await exec('delete from notes')
				await kit.runJob(MEMBER_CHANGES_JOB)
				iam.now += 3_600
				for (const id of people) iam.disable(id)
				let steps = 0
				/** Dies before the `step`-th step, counting each question and each commit, before and after. */
				const survive = () => {
					if (++steps === step) throw crash
				}
				iam.before = survive
				const parts = partsOf(iam, layer, async (work) => {
					survive()
					const result = await data.transaction(async (session) => {
						const done = await work(session)
						// Dies with the transaction open: nothing of it is kept.
						survive()
						return done
					})
					survive()
					return result
				})
				const ended = await readMemberChanges(parts, { report: async () => {} }, new AbortController().signal).then(() => true, (error: unknown) => {
					if (error !== crash) throw error
					return false
				})
				iam.before = null
				// The process is up again: the kick it had written runs from the scheduler, and the reading starts over.
				await kit.runDueJobs()
				await kit.runJob(MEMBER_CHANGES_JOB)
				expect(await handled()).toEqual(people.map((id) => `${id} disabled`))
				if (ended && steps < step) {
					expect(step).toBeGreaterThan(15)
					return
				}
			}
		})

		test('two processes reading at once, over and over, hand each change to the job once', async () => {
			const iam = new ScriptedIam()
			const [first, second] = [processOver(iam), processOver(iam)]
			const people = Array.from({ length: 8 }, (_, index) => `p-${index}`)
			for (const id of people) iam.add(id)
			await Promise.all([first.read(), second.read()])
			for (let round = 0; round < 6; round++) {
				iam.now += 30
				for (const id of people) iam[round % 2 === 0 ? 'disable' : 'enable'](id)
				await Promise.all([first.read(), second.read(), first.kit.runJob('offboard')])
			}
			await first.read()
			const titles = await handled(true)
			expect(new Set(titles).size).toBe(titles.length)
			expect(await waiting(first.layer)).toEqual([])
			expect(await handled()).toEqual(
				people.flatMap((id) => [`${id} active`, `${id} active`, `${id} active`, `${id} disabled`, `${id} disabled`, `${id} disabled`]),
			)
		})

		test('in any order of changes, outages, crashes, failures and restarts, the job ends knowing where every person stands', async () => {
			// Each step costs Postgres several commits, so it runs a quarter of the orders.
			const seeds = driver.name === 'Postgres' ? Math.ceil(SEEDS / 4) : SEEDS
			for (let seed = 1; seed <= seeds; seed++) {
				await exec('delete from fabrika_member_states')
				await exec('delete from fabrika_member_cursor')
				await exec('delete from notes')
				Object.assign(plan, { limit: 50, loops: true, failAt: null, meanwhile: null })
				const next = random(seed)
				const pick = (count: number) => Math.floor(next() * count)
				const iam = new ScriptedIam()
				const start = iam.now
				const people = Array.from({ length: 6 }, (_, index) => `p-${index}`)
				for (const id of people) iam.add(id, pick(4) > 0)
				// Whoever left before the application first asked starts no work.
				iam.now = start - DAY
				iam.add('long-gone')
				iam.disable('long-gone')
				iam.now = start
				const processes = [processOver(iam), processOver(iam)] as const
				const crash = new Error('the process died')
				const change = () => {
					const id = people[pick(people.length)]
					if (id === undefined || iam.people.get(id)?.erasedAt !== null) return
					const kinds = ['disable', 'enable', 'revoke', 'grant', 'disable', 'enable', 'revoke', 'grant', 'erase'] as const
					iam[kinds[pick(kinds.length)] ?? 'disable'](id)
				}
				for (let step = 0; step < 40; step++) {
					const process = processes[pick(2)] ?? processes[0]
					iam.now += pick(3) === 0 ? pick(4_000) : pick(90)
					switch (pick(9)) {
						case 0:
						case 1:
						case 2:
							change()
							break
						case 3:
							await process.read()
							break
						case 4:
							await Promise.all([processes[0].read(), processes[1].read(), process.kit.runJob('offboard')])
							break
						case 5: {
							// IAM answers a few questions and is gone, or something changes while it answers.
							const from = iam.asked.length + pick(3)
							const gone = pick(2) === 0
							iam.before = (call) => {
								if (call <= from) return
								if (gone) throw new Error('IAM is out')
								iam.before = null
								change()
							}
							await process.read()
							iam.before = null
							break
						}
						case 6: {
							// The process dies between two steps of its reading.
							let left = pick(12)
							const data = dataAccessOf(process.layer)
							const survive = () => {
								if (left-- === 0) throw crash
							}
							iam.before = survive
							await readMemberChanges(
								partsOf(iam, process.layer, async (work) => {
									survive()
									const result = await data.transaction(async (session) => {
										const done = await work(session)
										survive()
										return done
									})
									survive()
									return result
								}),
								process.reporter,
								new AbortController().signal,
							).catch((error: unknown) => {
								if (error !== crash) throw error
							})
							iam.before = null
							break
						}
						case 7:
							// The job fails before or after its work, or something changes while it runs.
							Object.assign(plan, { failAt: ([null, 'before', 'after'] as const)[pick(3)], limit: 1 + pick(4), loops: pick(2) === 0 })
							plan.meanwhile = async () => {
								plan.meanwhile = null
								change()
								if (pick(2) === 0) await processes[1].read()
							}
							await processes[0].kit.runJob('offboard')
							Object.assign(plan, { failAt: null, limit: 50, loops: true, meanwhile: null })
							break
						default:
							await longAgo('listed_at', 25 * 60)
							await process.kit.runDueJobs()
					}
				}
				await processes[0].read()
				await processes[0].kit.runDueJobs()
				await processes[1].kit.runJob('offboard')
				const context = `seed ${seed}`
				expect([context, await waiting(processes[0].layer)]).toEqual([context, []])
				const lines = await handled(true)
				expect([context, new Set(lines).size]).toEqual([context, lines.length])
				for (const [id, person] of iam.people) {
					const last = lines.filter((line) => line.startsWith(`${id} `)).sort((a, b) => (a.split(' ')[2] ?? '').localeCompare(b.split(' ')[2] ?? '')).at(
						-1,
					)
					const state = last?.split(' ')[1]
					// A person whose access ended since the start is heard of; whoever has it was never, or last, heard of as active.
					const ended = iam.stateOf(id) !== 'active' && person.changedAt !== null && person.changedAt >= start
					expect([context, id, state ?? (ended ? 'nothing' : iam.stateOf(id))]).toEqual([context, id, iam.stateOf(id)])
				}
				expect([context, lines.filter((line) => line.startsWith('long-gone'))]).toEqual([context, []])
			}
		}, 60_000)
	})
}
