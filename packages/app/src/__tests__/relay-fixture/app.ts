// A relay (ADR-0100) in front of an upstream API, served by the runtime tests `relay-*.test.ts`. Its handler answers
// by the path's second segment: `echo` the request it got, `step` a step's outcome, `forward` an upstream's answer, and
// the rest each one way a handler fails. Its steps write and read an application table, refuse, read `deps`, and break
// their own rules on purpose.

import { HttpError } from '@fabrika/app'
import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { defineDeps, RelayStepError } from '@fabrika/app/implement'
import type { TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { z } from 'zod/v4'

export const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { workspace: {} },
	actions: { 'gate.read': 'Read what the relay forwarded', 'gate.write': 'Record a forward', 'gate.admin': 'Administer the gate' },
	roles: { operator: { grants: ['gate.read', 'gate.write', 'gate.admin'] } },
})

interface ForwardsTable {
	id: string
	path: string
	status: number
	created_by: string
}

export interface DB {
	forwards: ForwardsTable
}

const columns: TypedColumnList<DB> = {
	forwards: { columns: ['id', 'path', 'status', 'created_by'], foreignKeys: [] },
}

export const tables = defineTables(vocabulary, columns)({
	forwards: {
		scope: { app: 'what the relay forwarded' },
		actions: { read: 'gate.read', insert: 'gate.write' },
		insert: ['path', 'status'],
		createdBy: 'created_by',
	},
})

export const app = defineApp(vocabulary, tables)

/** How often the relay's handler ran: a refusal before it leaves it unchanged. */
export const seen = { handled: 0, requestIds: new Set<string>() }

/** What `serve` hands every boot: a step reads it, the relay's own handler cannot. */
export const deps = defineDeps(() => ({ greeting: 'hello from deps' }))

export const authorize = app.step({ input: z.strictObject({ token: z.string() }), output: z.strictObject({ allowed: z.boolean() }) })
	.handle(({ input, ctx }) => {
		seen.requestIds.add(ctx.requestId)
		return { allowed: input.token === 'Bearer good' }
	})

const record = app.step({
	input: z.strictObject({ path: z.string(), status: z.int(), fail: z.boolean() }),
	output: z.strictObject({ id: z.string() }),
}).handle(async ({ input, ctx }) => {
	const { id } = await ctx.db.app('gate.write').forwards.insert({ path: input.path, status: input.status })
	if (input.fail) {
		throw new Error('the step failed after its insert')
	}
	return { id }
})

const count = app.step({ input: z.strictObject({}), output: z.strictObject({ count: z.int() }) }).handle(async ({ ctx }) => ({
	count: (await ctx.db.app('gate.read').forwards.list()).items.length,
}))

// The relay declares gate.read and gate.write only.
const sneak = app.step({ input: z.strictObject({}), output: z.strictObject({ ok: z.boolean() }) }).handle(({ ctx }) => {
	ctx.app('gate.admin')
	return { ok: true }
})

const refuse = app.step({ input: z.strictObject({}), output: z.strictObject({ ok: z.boolean() }) }).handle(({ ctx }) => {
	seen.requestIds.add(ctx.requestId)
	throw new HttpError(409, 'taken', 'The key is taken')
})

const greet = app.step({ input: z.strictObject({}), output: z.strictObject({ greeting: z.string() }) }).handle(() => ({
	greeting: deps.get().greeting,
}))

// Writes, then outlives its 50 ms without looking at its signal.
const slow = app.step({ input: z.strictObject({ path: z.string() }), output: z.strictObject({ id: z.string() }), limits: { timeoutMs: 50 } })
	.handle(async ({ input, ctx }) => {
		const { id } = await ctx.db.app('gate.write').forwards.insert({ path: input.path, status: 200 })
		await Bun.sleep(200)
		return { id }
	})

// The output admits ten or more; the handler answers one.
const unshaped = app.step({ input: z.strictObject({}), output: z.strictObject({ count: z.int().min(10) }) }).handle(() => ({ count: 1 }))

export const upstream = app.relay('/upstream', {
	methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
	actions: ['gate.read', 'gate.write'],
	steps: { authorize, record, count, sneak, refuse, unshaped, greet, slow },
	limits: { maxBytes: 1024, timeoutMs: 5_000 },
	egress: ['https://api.example.com'],
}).handle(async ({ request, ctx }) => {
	seen.handled += 1
	const url = new URL(request.url)
	switch (url.pathname.split('/')[2]) {
		case 'echo':
			return Response.json({
				method: request.method,
				target: `${url.pathname}${url.search}`,
				authorization: request.headers.get('authorization'),
				headers: [...request.headers.keys()].sort(),
				body: await request.text(),
			})
		case 'step': {
			const run: unknown = Reflect.get(ctx.run, url.searchParams.get('name') ?? '')
			if (typeof run !== 'function') {
				return new Response(null, { status: 404 })
			}
			const input: unknown = await request.json()
			try {
				return Response.json({ result: await Reflect.apply(run, undefined, [input]) })
			} catch (error) {
				if (error instanceof RelayStepError) {
					return Response.json({ refused: { status: error.status, type: error.type, message: error.message } })
				}
				throw error
			}
		}
		case 'authorized': {
			// A step's refusal the handler leaves to the dispatcher.
			const grant = await ctx.run.authorize({ token: request.headers.get('authorization') ?? '' })
			await ctx.run.refuse({})
			return Response.json(grant)
		}
		case 'deps': {
			let relay: string
			try {
				relay = deps.get().greeting
			} catch {
				relay = 'refused'
			}
			return Response.json({ relay, step: (await ctx.run.greet({})).greeting })
		}
		case 'thrown': {
			// The step commits on its own; the handler's throw after it takes nothing back.
			await ctx.run.record({ path: '/thrown', status: 201, fail: false })
			throw new Error('the handler failed after its step')
		}
		case 'unanswered':
			// Typed as a Response, but not one: its prototype is hidden from `instanceof`.
			return new Proxy(new Response(null), { getPrototypeOf: () => null })
		case 'forward': {
			const answer = await fetch(`https://${url.searchParams.get('host') ?? ''}/v1`, { redirect: 'manual', signal: ctx.signal })
			return new Response(await answer.text(), { status: answer.status })
		}
		case 'verify':
			// A relay that declares no issuers gets no `ctx.verify`.
			return Response.json({ verify: 'verify' in ctx })
		default:
			return new Response(null, { status: 404 })
	}
})

export const contract = app.contract((c) => ({ upstream, health: c.health('/healthz') }))
