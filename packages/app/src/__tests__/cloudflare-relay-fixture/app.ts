// A relay (ADR-0100) as the Cloudflare tests serve it: the Worker runs its handler, the object its steps. Over the
// relay fixture's vocabulary, tables and migrations. Its handler builds every answer with `new Response`: Lopata
// replaces the global `Response` with a subclass, of which `Response.json(…)` makes no instance.

import { HttpError } from '@fabrika/app'
import { type ContractImplementation, RelayStepError, serve } from '@fabrika/app/implement'
import { scoped } from '@fabrika/db'
import { z } from 'zod/v4'
import { STEP_WIRE_MAX_BYTES } from '../../implement/relay'
import { app, authorize, deps, seen as relaySeen, tables } from '../relay-fixture/app'

export { relaySeen as stepsSeen, tables }

/** The issuer whose tokens the relay's `verify` path checks; its key set's URL is this fixture's alone. */
export const WORKER_ISSUER = 'https://token.worker-relay.example'
export const WORKER_JWKS = 'https://keys.worker-relay.example/jwks.json'
export const WORKER_AUDIENCE = 'https://relay.worker-relay.example'

/** How often the relay's handler ran: a refusal before it leaves it unchanged. */
export const seen = { handled: 0 }

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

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

const greet = app.step({ input: z.strictObject({}), output: z.strictObject({ greeting: z.string() }) }).handle(() => ({
	greeting: deps.get().greeting,
}))

// Records its request id beside `authorize`'s, so a test sees both steps of one request share it.
const refuse = app.step({ input: z.strictObject({}), output: z.strictObject({ ok: z.boolean() }) }).handle(({ ctx }) => {
	relaySeen.requestIds.add(ctx.requestId)
	throw new HttpError(409, 'taken', 'The key is taken')
})

const upstream = app.relay('/upstream', {
	methods: ['GET', 'POST', 'PUT'],
	actions: ['gate.read', 'gate.write'],
	steps: { authorize, record, greet, refuse },
	limits: { maxBytes: 1024, timeoutMs: 5_000 },
	egress: ['https://api.example.com'],
	issuers: { ci: { issuer: WORKER_ISSUER, jwks: WORKER_JWKS } },
}).handle(async ({ request, ctx }) => {
	seen.handled += 1
	const url = new URL(request.url)
	switch (url.pathname.split('/')[2]) {
		case 'echo':
			return json({
				method: request.method,
				target: `${url.pathname}${url.search}`,
				authorization: request.headers.get('authorization'),
				headers: [...request.headers.keys()].sort(),
				body: await request.text(),
			})
		case 'record': {
			const input: unknown = await request.json()
			try {
				return json({ result: await ctx.run.record(z.strictObject({ path: z.string(), status: z.int(), fail: z.boolean() }).parse(input)) })
			} catch (error) {
				if (error instanceof RelayStepError) {
					return json({ refused: { status: error.status, type: error.type, message: error.message } })
				}
				throw error
			}
		}
		case 'authorized': {
			// A step's refusal the handler leaves to the Worker's envelope.
			const grant = await ctx.run.authorize({ token: request.headers.get('authorization') ?? '' })
			await ctx.run.refuse({})
			return json(grant)
		}
		case 'wire': {
			// An input the wire cannot carry to the object unchanged: past its bound, or a value JSON cannot represent or changes.
			const inputs: Readonly<Record<string, unknown>> = {
				bigint: { path: '/a', status: 10n, fail: false },
				nan: { path: '/a', status: Number.NaN, fail: false },
				negativeZero: { path: '/a', status: -0, fail: false },
				undefined: { path: '/a', status: 200, fail: undefined },
			}
			const input = inputs[url.searchParams.get('input') ?? ''] ?? { path: 'x'.repeat(STEP_WIRE_MAX_BYTES), status: 200, fail: false }
			try {
				return json({ result: await Reflect.apply(ctx.run.record, undefined, [input]) })
			} catch (error) {
				if (error instanceof RelayStepError) {
					return json({ refused: { status: error.status, type: error.type, message: error.message } })
				}
				throw error
			}
		}
		case 'deps': {
			let relay: string
			try {
				relay = deps.get().greeting
			} catch {
				relay = 'refused'
			}
			return json({ relay, step: (await ctx.run.greet({})).greeting })
		}
		case 'verify': {
			const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '')
			return json(await ctx.verify.ci(token, { audience: WORKER_AUDIENCE }))
		}
		case 'forward': {
			const answer = await fetch(`https://${url.searchParams.get('host') ?? ''}/v1`, { redirect: 'manual', signal: ctx.signal })
			return new Response(await answer.text(), { status: answer.status })
		}
		default:
			return new Response(null, { status: 404 })
	}
})

const contract = app.contract((c) => ({ upstream, health: c.health('/healthz') }))

export function relayApp(): ContractImplementation {
	return serve(contract, { database: scoped(tables), deps })
}
