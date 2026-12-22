// A relay (ADR-0100) at the runtime, as the proxy hands it the request: what the handler never sees, the bound a
// declared length meets before it, the hop's own checks, the runtime that does not serve relays, the idle timeout, an
// answer that is no Response, maintenance, `runStep` and its wire, and what `serve` and `boot` refuse. Over SQLite, so
// it runs without Postgres.

import { defineApp } from '@fabrika/app/contract'
import { BootError, serve } from '@fabrika/app/implement'
import {
	CLIENT_ADDRESS_HEADER,
	DELEGATION_HEADER,
	ENDPOINT_HEADER,
	FABRIKA_PROXY_SECRET,
	PROXY_SECRET_HEADER,
	PROXY_TOKEN_HEADER,
	RELAY_STEP_HEADER,
	workloadKeyVariable,
} from '@fabrika/auth-core'
import { scoped } from '@fabrika/db'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { compileContract } from '../contract/compile'
import { boot, type BootOptions } from '../implement/boot'
import { type InvocationAdmission, type InvocationKind, runGated } from '../implement/dispatch'
import { SERVER_FAULTS, ServerFault } from '../implement/faults'
import {
	answerRelay,
	decodeStepCall,
	decodeStepOutcome,
	encodeStepCall,
	INTERNAL_STEP_OUTCOME,
	type RelayHandler,
	type StepOutcome,
	stepOutcomeResponse,
} from '../implement/relay'
import { relayApp } from './cloudflare-relay-fixture/app'
import {
	bootApp,
	endpointHeaderFor,
	environment,
	frameworkEnvFor,
	keySource,
	ORIGIN,
	PROXY_SECRET,
	workloadTokensFor,
} from './fixtures/implement/harness'
import { app, authorize, contract, deps, seen, tables, upstream, vocabulary } from './relay-fixture/app'

const database = await testDatabase({ migrations: join(import.meta.dir, 'relay-fixture', 'db', 'sqlite'), label: 'relay-runtime.test.ts' })

afterAll(async () => {
	await database.close()
})

/** The application over a data layer of its own, as one deploy serves it. */
function served() {
	return serve(contract, { database: scoped(tables), deps })
}

function booted(options: Partial<BootOptions> = {}) {
	return bootApp(served(), { database: database.database, ...options })
}

const STEP_CONTEXT = { signal: null, requestId: 'relay-runtime', proxyRequestId: null }
const REQUEST_ID = '0190f0a0-0000-7000-8000-000000000001'

function stepResultOf(outcome: StepOutcome): unknown {
	return outcome.ok ? outcome.result : outcome
}

/** A barrier in `read-only`: it admits reads and refuses every other invocation, as the Cloudflare object's does. */
const readOnly = {
	admit: (kind: InvocationKind): InvocationAdmission | null =>
		kind === 'read' ? { signal: new AbortController().signal, track: () => {}, release: () => {} } : null,
}

const MAINTENANCE: StepOutcome = { ok: false, status: 503, type: 'unavailable', message: 'Service unavailable' }

describe('a relay request at the runtime', () => {
	test('a runtime that does not serve relays answers 503 and never runs the handler', async () => {
		const runtime = booted()
		const before = seen.handled
		const answer = await runtime.fetch(new Request(`${ORIGIN}/upstream/echo`))
		expect(answer.status).toBe(503)
		expect(await answer.json()).toEqual({ error: { type: 'unavailable', message: 'Service unavailable' } })
		expect(seen.handled).toBe(before)
	})

	test('every hop header, the proxy secret included, is gone before the handler; the step header selects nothing', async () => {
		const application = served()
		const runtime = bootApp(application, {
			database: database.database,
			servesRelays: true,
			requireProxySecret: true,
			environment: environment({ ...frameworkEnvFor(application), [FABRIKA_PROXY_SECRET]: PROXY_SECRET }),
		})
		const answer = await runtime.fetch(
			new Request(`${ORIGIN}/upstream/echo`, {
				method: 'POST',
				headers: {
					[PROXY_SECRET_HEADER]: PROXY_SECRET,
					[PROXY_TOKEN_HEADER]: 'a-token',
					[CLIENT_ADDRESS_HEADER]: '192.0.2.1',
					[DELEGATION_HEADER]: 'a-delegation',
					[RELAY_STEP_HEADER]: 'authorize',
					authorization: 'Bearer the-callers-own',
					'content-type': 'application/json',
				},
				body: encodeStepCall({ token: 'Bearer good' }, REQUEST_ID),
			}),
		)
		expect(answer.status).toBe(200)
		const echoed: { readonly headers: readonly string[] } = await answer.json()
		expect(echoed).toMatchObject({
			method: 'POST',
			authorization: 'Bearer the-callers-own',
			body: `{"input":{"token":"Bearer good"},"requestId":"${REQUEST_ID}"}`,
		})
		expect(echoed.headers.filter((name) => name.startsWith('x-fabrika-'))).toEqual([])
	})

	test('a declared Content-Length over the bound is a 413 before the handler runs', async () => {
		const runtime = booted({ servesRelays: true })
		const before = seen.handled
		const answer = await runtime.fetch(
			new Request(`${ORIGIN}/upstream/echo`, { method: 'PUT', headers: { 'content-length': '1025' }, body: 'x'.repeat(1025) }),
		)
		expect(answer.status).toBe(413)
		expect(seen.handled).toBe(before)
	})

	test("the request's idle timeout is extended past the relay's own limit", async () => {
		const runtime = booted({ servesRelays: true })
		const extended: number[] = []
		const answer = await runtime.fetch(new Request(`${ORIGIN}/upstream/echo`), {
			waitUntil: () => {},
			idleTimeout: (seconds) => extended.push(seconds),
		})
		expect(answer.status).toBe(200)
		expect(extended).toEqual([6])
	})

	test('every step of one relay request shares its request id', async () => {
		const runtime = booted({ servesRelays: true })
		seen.requestIds.clear()
		const answer = await runtime.fetch(new Request(`${ORIGIN}/upstream/authorized`, { headers: { authorization: 'Bearer good' } }))
		expect(answer.status).toBe(409)
		// `authorize` and `refuse` each recorded theirs.
		expect(seen.requestIds.size).toBe(1)
	})

	test('a relay request without the proxy secret is a 403 before the handler runs', async () => {
		const application = served()
		const runtime = bootApp(application, {
			database: database.database,
			servesRelays: true,
			requireProxySecret: true,
			environment: environment({ ...frameworkEnvFor(application), [FABRIKA_PROXY_SECRET]: PROXY_SECRET }),
		})
		const before = seen.handled
		expect((await runtime.fetch(new Request(`${ORIGIN}/upstream/echo`))).status).toBe(403)
		expect((await runtime.fetch(new Request(`${ORIGIN}/upstream/echo`, { headers: { [PROXY_SECRET_HEADER]: 'another-secret' } }))).status).toBe(
			403,
		)
		expect(seen.handled).toBe(before)
	})

	test("a relay request without the proxy's endpoint, or naming another, is a 503 before the handler runs", async () => {
		const application = served()
		const options = { environment: environment(frameworkEnvFor(application)), iam: keySource, database: database.database, servesRelays: true }
		const unfronted = boot(application, { ...options, workloadTokens: workloadTokensFor(application) })
		const before = seen.handled
		expect((await unfronted.fetch(new Request(`${ORIGIN}/upstream/echo`))).status).toBe(503)
		const other = endpointHeaderFor(application, 'POST', '/upstream/echo')
		expect(other).not.toBeNull()
		const mismatched = booted({ servesRelays: true })
		expect((await mismatched.fetch(new Request(`${ORIGIN}/upstream/echo`, { headers: { [ENDPOINT_HEADER]: other ?? '' } }))).status).toBe(503)
		expect(seen.handled).toBe(before)
	})

	test('an answer that is no Response is the 500 relay_answer', async () => {
		const revealed: unknown[] = []
		const runtime = booted({ servesRelays: true, revealHandlerErrors: (_where, error) => revealed.push(error) })
		const answer = await runtime.fetch(new Request(`${ORIGIN}/upstream/unanswered`))
		expect(answer.status).toBe(500)
		expect(await answer.json()).toEqual({ error: { type: 'internal', message: 'Internal error' } })
		expect(revealed).toHaveLength(1)
		expect(revealed[0]).toBeInstanceOf(ServerFault)
		expect(revealed[0]).toMatchObject({ reason: 'relay_answer' })
	})

	test('a step maintenance refuses answers the relay request the maintenance 503, reported as no failure', async () => {
		const revealed: unknown[] = []
		const runtime = booted({ servesRelays: true, revealHandlerErrors: (_where, error) => revealed.push(error) })
		const left = await runGated(
			readOnly,
			() => runtime.fetch(new Request(`${ORIGIN}/upstream/authorized`, { headers: { authorization: 'Bearer good' } })),
		)
		expect(left.status).toBe(503)
		expect(left.headers.get('Retry-After')).toBe('30')
		expect(await left.json()).toEqual({ error: { type: 'unavailable', message: 'Service unavailable' } })
		const caught = await runGated(
			readOnly,
			() => runtime.fetch(new Request(`${ORIGIN}/upstream/step?name=authorize`, { method: 'POST', body: '{"token":"Bearer good"}' })),
		)
		expect(await caught.json()).toEqual({ refused: { status: 503, type: 'unavailable', message: 'Service unavailable' } })
		expect(revealed).toEqual([])
	})
})

describe('runStep', () => {
	test('answers the validated output, a 400 for an input the schema refuses, and a 404 for an unknown step', async () => {
		const runtime = booted()
		expect(await runtime.runStep('upstream', 'authorize', { token: 'Bearer good' }, STEP_CONTEXT)).toEqual({
			ok: true,
			result: { allowed: true },
			body: '{"result":{"allowed":true}}',
		})
		expect(await runtime.runStep('upstream', 'authorize', { token: 1 }, STEP_CONTEXT)).toMatchObject({ ok: false, status: 400, type: 'validation' })
		expect(await runtime.runStep('upstream', 'missing', {}, STEP_CONTEXT)).toMatchObject({ ok: false, status: 404, type: 'not_found' })
		expect(await runtime.runStep('elsewhere', 'authorize', {}, STEP_CONTEXT)).toMatchObject({ ok: false, status: 404, type: 'not_found' })
	})

	test('a step acts only with what IAM signed for the relay: an action the token lacks is the fixed 500', async () => {
		const application = served()
		const runtime = bootApp(application, { database: database.database, workloadTokens: workloadTokensFor(application, () => ['gate.read']) })
		expect(await runtime.runStep('upstream', 'record', { path: '/a', status: 200, fail: false }, STEP_CONTEXT)).toEqual({
			ok: false,
			status: 500,
			type: 'internal',
			message: 'Internal error',
		})
		expect(await runtime.runStep('upstream', 'count', {}, STEP_CONTEXT)).toMatchObject({ ok: true })
	})

	test('an output past maxOutputBytes rolls the step back before its commit: the fixed 500, nothing kept', async () => {
		const runtime = booted()
		const counted = async (): Promise<unknown> => stepResultOf(await runtime.runStep('upstream', 'count', {}, STEP_CONTEXT))
		const before = await counted()
		const input = { path: '/too-large', status: 200, fail: false }
		expect(await runtime.runStep('upstream', 'record', input, { ...STEP_CONTEXT, maxOutputBytes: 20 })).toEqual({
			ok: false,
			status: 500,
			type: 'internal',
			message: 'Internal error',
		})
		expect(await counted()).toEqual(before)
		expect(await runtime.runStep('upstream', 'record', input, { ...STEP_CONTEXT, maxOutputBytes: 1024 })).toMatchObject({ ok: true })
	})

	test('a step maintenance refuses is the 503 outcome', async () => {
		const runtime = booted()
		expect(await runGated(readOnly, () => runtime.runStep('upstream', 'authorize', { token: 'Bearer good' }, STEP_CONTEXT))).toEqual(MAINTENANCE)
	})
})

// Steps at the edge of what their transaction and their wire keep: each writes a row of its `path` first.
const vanishing = app.step({ input: z.strictObject({ path: z.string() }), output: z.string().optional() }).handle(async ({ input, ctx }) => {
	await ctx.db.app('gate.write').forwards.insert({ path: input.path, status: 200 })
	return undefined
})
const dropping = app.step({
	input: z.strictObject({ path: z.string() }),
	output: z.strictObject({ id: z.string(), note: z.string().optional() }),
}).handle(async ({ input, ctx }) => {
	const { id } = await ctx.db.app('gate.write').forwards.insert({ path: input.path, status: 200 })
	return { id, note: undefined }
})
const busy = app.step({ input: z.strictObject({ path: z.string() }), output: z.strictObject({ id: z.string() }), limits: { timeoutMs: 10 } })
	.handle(async ({ input, ctx }) => {
		const { id } = await ctx.db.app('gate.write').forwards.insert({ path: input.path, status: 200 })
		// Synchronous work past the step's time: its abort timer cannot fire before the commit.
		const until = performance.now() + 40
		while (performance.now() < until) {
			continue
		}
		return { id }
	})
const kept = app.step({ input: z.strictObject({ path: z.string() }), output: z.strictObject({ count: z.int() }) }).handle(async ({ input, ctx }) => ({
	count: (await ctx.db.app('gate.read').forwards.list()).items.filter((row) => row.path === input.path).length,
}))
const edge = app.relay('/edge', {
	methods: ['POST'],
	actions: ['gate.read', 'gate.write'],
	steps: { vanishing, dropping, busy, kept },
	limits: { maxBytes: 1024, timeoutMs: 5_000 },
}).handle(() => new Response(null))

describe("a step's commit, on every runtime", () => {
	const runtime = bootApp(serve(app.contract(() => ({ edge })), { database: scoped(tables), deps }), { database: database.database })
	const rowsAt = async (path: string): Promise<unknown> => stepResultOf(await runtime.runStep('edge', 'kept', { path }, STEP_CONTEXT))

	test('an output JSON would lose (undefined for an optional output) rolls back before the commit: the fixed 500, no row', async () => {
		expect(await runtime.runStep('edge', 'vanishing', { path: '/vanishing' }, STEP_CONTEXT)).toEqual(INTERNAL_STEP_OUTCOME)
		expect(await rowsAt('/vanishing')).toEqual({ count: 0 })
	})

	test('an output JSON only normalizes commits, and the relay gets on every runtime what the wire delivers', async () => {
		const outcome = await runtime.runStep('edge', 'dropping', { path: '/dropping' }, STEP_CONTEXT)
		if (!outcome.ok) {
			throw new Error(`the step refused: ${outcome.status}`)
		}
		expect(Object.keys(outcome.result ?? {})).toEqual(['id'])
		expect(outcome.body).toBe(JSON.stringify({ result: outcome.result }))
		expect(decodeStepOutcome(200, outcome.body)).toEqual(outcome)
		expect(await rowsAt('/dropping')).toEqual({ count: 1 })
	})

	test('a step that outlived its timeoutMs in synchronous work never commits: the fixed 500, no row', async () => {
		expect(await runtime.runStep('edge', 'busy', { path: '/busy' }, STEP_CONTEXT)).toEqual(INTERNAL_STEP_OUTCOME)
		expect(await rowsAt('/busy')).toEqual({ count: 0 })
	})
})

describe("a relay's answer", () => {
	test("the relay's timeoutMs bounds its streaming: the body fails once it passed; a declared Content-Length is kept", async () => {
		const row = compileContract(contract, tables).endpoints.find((endpoint) => endpoint.kind === 'relay')
		if (row === undefined) {
			throw new Error('the fixture declares no relay row')
		}
		// An answer whose body never ends: only the budget ends it.
		const relay: RelayHandler = {
			mount: 'upstream',
			timeoutMs: 50,
			egress: Object.freeze([]),
			stepNames: [],
			verifiers: null,
			handler: () =>
				new Response(new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode('12345')) }), {
					headers: { 'content-length': '10' },
				}),
		}
		const answer = await answerRelay(relay, row, new Request(`${ORIGIN}/upstream/echo`), async () => INTERNAL_STEP_OUTCOME, () => {})
		expect(answer.headers.get('content-length')).toBe('10')
		if (answer.body === null) {
			throw new Error('the answer lost its body')
		}
		const reader = answer.body.getReader()
		expect(await reader.read()).toMatchObject({ done: false })
		await expect(reader.read()).rejects.toMatchObject({ name: 'TimeoutError' })
	})
})

describe("a step's wire", () => {
	test('an outcome survives the wire; anything else is the fixed 500', async () => {
		const internal: StepOutcome = { ok: false, status: 500, type: 'internal', message: 'Internal error' }
		const outcomes: readonly StepOutcome[] = [
			{ ok: true, result: { allowed: true }, body: '{"result":{"allowed":true}}' },
			{ ok: false, status: 409, type: 'taken', message: 'The key is taken' },
			{ ok: false, status: 503, type: 'unavailable', message: 'Service unavailable' },
			internal,
		]
		for (const outcome of outcomes) {
			const response = stepOutcomeResponse(outcome)
			expect(decodeStepOutcome(response.status, await response.text())).toEqual(outcome)
		}
		expect(decodeStepOutcome(200, '{"result":1,"more":2}')).toEqual(internal)
		expect(decodeStepOutcome(409, 'not json')).toEqual(internal)
		expect(decodeStepOutcome(502, '{"error":{"type":"bad","message":"upstream said so"}}')).toEqual(internal)
		expect(decodeStepOutcome(503, '{"error":{"type":"other","message":"Service unavailable"}}')).toEqual(internal)
	})

	test('a call carries only a plain JSON value: what JSON would change is refused before it is sent', () => {
		const sparse: unknown[] = [1]
		sparse[2] = 3
		const changed: readonly unknown[] = [
			{ amount: Number.NaN },
			{ amount: -0 },
			{ amount: Number.POSITIVE_INFINITY },
			{ note: undefined },
			undefined,
			{ at: new Date(0) },
			{ at: { toJSON: () => 'then' } },
			new Map(),
			{ amount: 10n },
			sparse,
			Object.assign(Object.create({ inherited: true }), { own: 1 }),
		]
		for (const input of changed) {
			expect(() => encodeStepCall(input, REQUEST_ID)).toThrow(TypeError)
		}
		const cyclic: Record<string, unknown> = {}
		cyclic['self'] = cyclic
		expect(() => encodeStepCall(cyclic, REQUEST_ID)).toThrow(TypeError)
		const plain = { text: 'a', amount: 1.5, flag: false, none: null, list: [1, 'b', { nested: [] }], empty: Object.create(null) }
		expect(decodeStepCall(encodeStepCall(plain, REQUEST_ID))).toEqual({ input: plain, requestId: REQUEST_ID })
	})

	test('ctx.run refuses an input that is no plain JSON value on Bun as the Cloudflare Worker does: the fixed 500, one step_wire report', async () => {
		// The Worker's half of the same requests is in cloudflare-relay.test.ts, over the same fixture.
		const runtime = bootApp(relayApp(), { database: database.database, servesRelays: true })
		const logged: string[] = []
		const error = console.error
		console.error = (line: unknown) => void logged.push(String(line))
		try {
			for (const input of ['bigint', 'nan', 'negativeZero', 'undefined']) {
				logged.length = 0
				const answer = await runtime.fetch(new Request(`${ORIGIN}/upstream/wire?input=${input}`))
				expect(await answer.json()).toEqual({ refused: { status: 500, type: 'internal', message: 'Internal error' } })
				expect(logged).toEqual([`fabrika: upstream.steps.record: framework_fault: step_wire: ${SERVER_FAULTS.step_wire}`])
			}
		} finally {
			console.error = error
		}
	})

	test('a call carries exactly its input and the relay request id', () => {
		expect(decodeStepCall(encodeStepCall({ token: 'x' }, REQUEST_ID))).toEqual({ input: { token: 'x' }, requestId: REQUEST_ID })
		expect(decodeStepCall('{"input":{"token":"x"}}')).toBeNull()
		expect(decodeStepCall(JSON.stringify({ requestId: REQUEST_ID }))).toBeNull()
		expect(decodeStepCall(JSON.stringify({ input: {}, requestId: 'not-a-uuid' }))).toBeNull()
		expect(decodeStepCall(JSON.stringify({ input: {}, requestId: REQUEST_ID, step: 'other' }))).toBeNull()
		expect(decodeStepCall('[]')).toBeNull()
	})
})

describe('what serve and boot refuse', () => {
	test('serve refuses a relay or a step without its handler, naming each', () => {
		const unhandled = app.contract(() => ({ upstream: { ...upstream } }))
		expect(() => serve(unhandled, { database: scoped(tables) })).toThrow(/upstream: add \.handle/)
		const stepless = app.relay('/upstream', {
			methods: ['GET'],
			actions: ['gate.read'],
			steps: { authorize: { ...authorize } },
		}).handle(() => new Response(null))
		expect(() => serve(app.contract(() => ({ upstream: stepless })), { database: scoped(tables) })).toThrow(/upstream\.steps\.authorize: add \.handle/)
	})

	test('boot refuses a relay without its workload key, naming the variable', () => {
		const application = served()
		const variable = workloadKeyVariable('public', 'upstream.relay')
		const variables = Object.fromEntries(Object.entries(frameworkEnvFor(application)).filter(([name]) => name !== variable))
		expect(() =>
			boot(application, {
				environment: environment(variables),
				iam: keySource,
				database: database.database,
				workloadTokens: workloadTokensFor(application),
			})
		).toThrow(variable)
	})

	test('boot refuses a relay of a kit without tables', () => {
		const tableless = defineApp(vocabulary)
		const relay = tableless.relay('/upstream', {
			methods: ['GET'],
			actions: ['gate.read'],
			steps: {
				ping: tableless.step({ input: z.strictObject({}), output: z.strictObject({ ok: z.boolean() }) }).handle(() => ({ ok: true })),
			},
		}).handle(() => new Response(null))
		const application = serve(tableless.contract(() => ({ upstream: relay })), { database: null })
		expect(() => bootApp(application)).toThrow(BootError)
		expect(() => bootApp(application)).toThrow(/relay 'upstream' runs its steps through @fabrika\/db/)
	})
})
