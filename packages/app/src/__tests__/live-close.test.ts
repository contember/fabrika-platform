// `ctx.live.close` (ADR-0105): the application ends the live connections of somebody it took access from, at once, from
// every site that writes. The hub hears of it after the commit and never of what a site took back.

import { defineApp, WebhookSecret } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { scoped } from '@fabrika/db'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod/v4'
import { InvocationTransaction, runFixedStatement, sessionOf } from '../../../db/src/database'
import { CapabilityRefusedError } from '../implement/capability'
import { LIVE_CLOSES_PER_TRANSACTION, liveSite } from '../implement/live-site'
import type { LiveEnd } from '../live/hub'
import type { LivePort } from '../live/port'
import { bootTestKit } from '../testing/kit'
import { dailyAhead } from './fixtures/cron-ahead'
import { liveTables, liveVocabulary, removingApp } from './fixtures/live-app'
import { pushDatabase } from './fixtures/push-app'

class Hub implements LivePort {
	readonly removed: (readonly [string | null, string | undefined])[] = []
	at = 0
	calls = 0
	fails = false
	/** Runs before the end is recorded, as a page would come back on hearing it. */
	heard: () => Promise<void> = async () => {}

	open(): Promise<Response> {
		return Promise.resolve(new Response(null, { status: 204 }))
	}

	renew(): Promise<boolean> {
		return Promise.resolve(false)
	}

	async remove(ends: readonly LiveEnd[], at: number): Promise<void> {
		this.calls++
		this.at = at
		if (this.fails) throw new Error('the hub is away')
		await this.heard()
		for (const { principal, connection } of ends) this.removed.push([principal, connection])
	}

	visible(): Promise<readonly string[]> {
		return Promise.resolve([])
	}

	publish(): Promise<void> {
		return Promise.resolve()
	}
}

const json = { 'Content-Type': 'application/json' }

describe('what a site may close', () => {
	const site = (hub: LivePort | null = new Hub(), check = () => {}) => {
		const { context, send } = liveSite(
			{ declared: true, dimensions: new Set(), hub, teller: null, answers: null, rules: {} },
			"'api.people.remove'",
			check,
		)
		if (context.live === undefined) throw new Error('the site has no ctx.live')
		return { live: context.live, send }
	}
	const reasonOf = (work: () => void) => {
		try {
			work()
		} catch (error) {
			return error instanceof CapabilityRefusedError ? error.reason : error
		}
		return null
	}

	test("a person's connections, or one of them, each once", async () => {
		const hub = new Hub()
		const { live, send } = site(hub)
		live.close('eva')
		live.close('eva')
		live.close('eva', { connection: 'c1' })
		live.close('petr')
		expect(hub.removed).toEqual([])
		await send()?.told
		// All of them at once: each call is a message to every other process.
		expect([hub.calls, hub.removed]).toEqual([1, [['eva', undefined], ['eva', 'c1'], ['petr', undefined]]])
	})

	test('and leaves nothing to wait for when it closed nothing, or nobody holds a connection here', () => {
		expect(site().send()).toBeNull()
		const { live, send } = site(null)
		live.close('eva')
		expect(send()).toBeNull()
	})

	test('and nothing that names nobody, nor too many at once', async () => {
		const hub = new Hub()
		const { live, send } = site(hub)
		for (const person of ['', undefined, null, 7, {}, 'x'.repeat(201)]) expect(reasonOf(() => live.close(person))).toBe('refused_live')
		for (const options of [null, {}, 'c1', { connection: '' }, { connection: 7 }, { connection: 'c1', also: 1 }, { conection: 'c1' }]) {
			expect(reasonOf(() => live.close('eva', options))).toBe('refused_live')
		}
		for (let index = 0; index < LIVE_CLOSES_PER_TRANSACTION; index++) live.close(`p${index}`)
		expect(reasonOf(() => live.close('one-more'))).toBe('refused_live')
		// One of those asked for already is not one more, and what was refused is not sent when the site goes on.
		live.close('p0')
		await send()?.told
		expect(hub.removed).toHaveLength(LIVE_CLOSES_PER_TRANSACTION)
		expect(hub.removed.flat()).not.toContain('one-more')
	})

	test('nor without `realtime`, where a site has no such thing, nor after its request ended', () => {
		expect(
			liveSite({ declared: false, dimensions: new Set(), hub: null, teller: null, answers: null, rules: {} }, "'api.people.remove'", () => {}).context,
		)
			.toEqual({})
		const ended = () => {
			throw new CapabilityRefusedError('ended', 'the request ended')
		}
		expect(reasonOf(() => site(new Hub(), ended).live.close('eva'))).toBe('ended')
	})

	test('a hub that is away fails nobody: the log says it, and the proxy ends the connections', async () => {
		const log = spyOn(console, 'error').mockImplementation(() => {})
		try {
			const hub = new Hub()
			hub.fails = true
			const { live, send } = site(hub)
			live.close('eva')
			await send()?.told
			expect(log.mock.calls.flat().join()).toContain('live_close_failed')
			// Where the environment runs no hub nobody holds a connection.
			const none = site(null)
			none.live.close('eva')
			await none.send()?.told
			expect(log).toHaveBeenCalledTimes(1)
		} finally {
			log.mockRestore()
		}
	})
})

/** The whole time an attempt of `report` has. */
const SLOW_MS = 1_000

const app = defineApp(liveVocabulary, liveTables)
const Done = z.strictObject({ ok: z.boolean() })
const Leaving = z.strictObject({ workspaceId: z.string(), person: z.string(), connection: z.string().optional(), fail: z.boolean().optional() })

const people = app.group({ callers: ['human'] }, (r) => ({
	leave: r.mutation({ input: Leaving, output: Done, access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' } })
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.notes.insert({ title: `${input.person} left` })
			ctx.live.close(input.person, input.connection === undefined ? undefined : { connection: input.connection })
			if (input.fail === true) throw new Error('the handler failed after it closed')
			return { ok: true }
		}),
	connectAlerts: r.mutation({
		input: z.strictObject({ account: z.string() }),
		output: WebhookSecret,
		access: { action: 'notes.write', app: true },
		binds: 'alerts',
	}).handle(({ input, ctx }) => ctx.webhooks('alerts').bind(ctx.app, input.account)),
	// What a query's handler holds at run time: nothing that closes, as its type says.
	peek: r.query({
		input: z.strictObject({ workspaceId: z.string() }),
		output: Done,
		access: { action: 'notes.read', in: 'workspace', from: 'workspaceId' },
	})
		.handle(({ ctx }) => ({ ok: 'live' in ctx && Object.hasOwn(Object(ctx.live), 'close') })),
}))

const visitors = app.group({}, (r) => ({
	revoke: r.mutation({
		input: z.strictObject({ person: z.string() }),
		output: Done,
		access: { public: true },
		actions: ['notes.write'],
		admission: { rate: { perClient: null, perEndpoint: null } },
	}).handle(({ input, ctx }) => {
		ctx.live.close(input.person)
		return { ok: true }
	}),
}))

const alerts = app.webhook('/hooks/alerts', {
	boundTo: 'app',
	actions: ['notes.write'],
	scheme: { bearer: true },
	input: z.strictObject({ gone: z.string() }),
}).handle(async ({ input, ctx }) => {
	ctx.live.close(input.gone)
})

const offboard = app.cron(dailyAhead(12), { actions: ['notes.write'], retries: 0 }).handle(async ({ ctx }) => {
	await ctx.transaction(async (tx) => {
		tx.live.close('eva')
	})
	await ctx.transaction(async (tx) => {
		tx.live.close('petr')
		throw new Error('the second transaction failed')
	})
})

// It would run again if the time its hub takes were its own.
const report = app.cron(dailyAhead(13), { actions: ['notes.write'], retries: 1, limits: { timeoutMs: SLOW_MS } }).handle(async ({ ctx }) => {
	await ctx.transaction(async (tx) => {
		tx.live.close('eva')
	})
})

const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	api: c.rpc('/api', { people, visitors }),
	alerts,
	health: c.health('/healthz'),
	jobs: { offboard, report },
}))

describe('every site that writes', () => {
	let fresh: Awaited<ReturnType<typeof pushDatabase>>
	let hub: Hub
	const boot = () =>
		bootTestKit(serve(contract, { database: scoped(liveTables) }), { database: fresh.database }, {
			live: hub,
			liveKeys: Buffer.alloc(32, 3).toString('base64url'),
		}).kit
	let kit: ReturnType<typeof boot>

	beforeEach(async () => {
		fresh = await pushDatabase('live-close.test.ts')
		hub = new Hub()
		kit = boot()
	})
	afterEach(async () => {
		await kit.drain()
		await fresh.close()
	})

	const titles = () => runFixedStatement(sessionOf({ database: fresh.database }), 'select title from notes', [])
	const post = async (path: string, body: object) => {
		const response = await kit.browser(kit.testCaller([{ role: 'editor' }]))(path, { method: 'POST', headers: json, body: JSON.stringify(body) })
		return { status: response.status, body: await response.text() }
	}

	test('a mutation: once its write is there to be read, by the page that comes back', async () => {
		let read: unknown = null
		hub.heard = async () => {
			read = await titles()
		}
		expect((await post('/api/people.leave', { workspaceId: 'w1', person: 'eva' })).status).toBe(200)
		await kit.drain()
		expect([hub.removed, read]).toEqual([[['eva', undefined]], [{ title: 'eva left' }]])
		await post('/api/people.leave', { workspaceId: 'w1', person: 'eva', connection: 'c1' })
		await kit.drain()
		expect(hub.removed.at(-1)).toEqual(['eva', 'c1'])
	})

	test('as of after its commit: who was admitted while it ran was admitted on what it took away', async () => {
		let committed = Number.POSITIVE_INFINITY
		// The commit takes a while: the enclosure ends once the transaction did.
		const ended = InvocationTransaction.prototype.enclose
		const slow = spyOn(InvocationTransaction.prototype, 'enclose').mockImplementation(async function<T>(
			this: InvocationTransaction,
			...given: Parameters<typeof ended<T>>
		): Promise<T> {
			const result = await ended.apply<InvocationTransaction, Parameters<typeof ended<T>>, Promise<T>>(this, given)
			await Bun.sleep(30)
			committed = Date.now()
			return result
		})
		const removing = removingApp(async () => {})
		const { kit: other } = bootTestKit(removing, { database: fresh.database }, { live: hub, liveKeys: Buffer.alloc(32, 3).toString('base64url') })
		const body = JSON.stringify({ person: 'eva' })
		try {
			const response = await other.browser(other.testCaller([{ role: 'editor' }]))('/api/people.remove', { method: 'POST', headers: json, body })
			expect(response.status).toBe(200)
			await other.drain()
		} finally {
			slow.mockRestore()
		}
		expect(hub.removed).toEqual([['eva', undefined]])
		expect(hub.at).toBeGreaterThanOrEqual(committed)
	})

	test('and not when it failed, because then nobody left', async () => {
		expect((await post('/api/people.leave', { workspaceId: 'w1', person: 'eva', fail: true })).status).toBe(500)
		await kit.drain()
		expect([hub.removed, await titles()]).toEqual([[], []])
	})

	test('a public procedure, a webhook and a job, whose transaction it belongs to', async () => {
		expect((await kit.fetch('/api/visitors.revoke', { method: 'POST', headers: json, body: '{"person":"ann"}' })).status).toBe(200)
		await kit.drain()
		expect(hub.removed.splice(0)).toEqual([['ann', undefined]])

		const bound = z.object({ result: z.object({ url: z.string(), secret: z.string() }) }).parse(
			JSON.parse((await post('/api/people.connectAlerts', { account: 'a1' })).body),
		)
		const delivered = await kit.fetch(new URL(bound.result.url, kit.origin).pathname, {
			method: 'POST',
			headers: { ...json, Authorization: `Bearer ${bound.result.secret}` },
			body: '{"gone":"bob"}',
		})
		expect(delivered.status).toBe(200)
		await kit.drain()
		expect(hub.removed.splice(0)).toEqual([['bob', undefined]])

		const log = spyOn(console, 'error').mockImplementation(() => {})
		try {
			expect(await kit.runJob('offboard')).toMatchObject({ status: 'failed' })
		} finally {
			log.mockRestore()
		}
		// Of the first transaction alone. An end is told until the table lets go of it, and on SQLite that may be a part of the
		// second one, which failed.
		expect(new Set(hub.removed.map(([person]) => person))).toEqual(new Set(['eva']))
	})

	test('a job whose hub answers late: its attempt is over with its commit, and the run waits', async () => {
		hub.heard = () => Bun.sleep(SLOW_MS + 200)
		expect(await kit.runJob('report')).toEqual({ status: 'succeeded', attempts: 1 })
		expect([hub.calls, hub.removed]).toEqual([1, [['eva', undefined]]])
	})

	test('and no query has it', async () => {
		expect((await post('/api/people.peek', { workspaceId: 'w1' })).body).toContain('"ok":false')
	})
})

test('the test kit records what the application closed', async () => {
	const fresh = await pushDatabase('live-close.test.ts')
	try {
		const kit = testKit(serve(contract, { database: scoped(liveTables) }), { database: fresh.database })
		await kit.browser(kit.testCaller([{ role: 'editor' }]))('/api/people.leave', {
			method: 'POST',
			headers: json,
			body: JSON.stringify({ workspaceId: 'w1', person: 'eva', connection: 'c1' }),
		})
		await kit.drain()
		expect(kit.live.closed).toEqual([{ person: 'eva', connection: 'c1' }])
	} finally {
		await fresh.close()
	}
})
