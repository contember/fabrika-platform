// A relay (ADR-0100) behind the test kit's real proxy decision: every declared method reaches its handler with the
// caller's own bearer and no hop header, its body bounded while it streams, its fetch held to its egress, and its steps
// each in a transaction of their own as the relay's workload. On SQLite always, and on Postgres when
// FABRIKA_TEST_POSTGRES_URL is set.

import { serve } from '@fabrika/app/implement'
import { type TestKit, testKit } from '@fabrika/app/testing'
import { scoped } from '@fabrika/db'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { contract, deps, seen, tables } from './relay-fixture/app'

const fixture = join(import.meta.dir, 'relay-fixture', 'db')
const LABEL = 'relay-kit.test.ts'
const postgres = await postgresDatabase({ migrations: join(fixture, 'postgres'), label: LABEL })

afterAll(async () => {
	await postgres?.close()
})

/** A database of the driver for one kit, and what closes it. */
const drivers = [
	{
		name: 'SQLite',
		async open() {
			const database = await sqliteDatabase({ migrations: join(fixture, 'sqlite'), label: LABEL })
			return { database: database.database, close: () => database.close() }
		},
	},
	...(postgres === null ? [] : [{ name: 'Postgres', open: async () => ({ database: postgres.database, close: async () => {} }) }]),
]

/** A kit over a data layer of its own, so no kit of this file takes another's over. */
async function kitOn(driver: (typeof drivers)[number]): Promise<{ readonly kit: TestKit<typeof contract>; close(): Promise<void> }> {
	const opened = await driver.open()
	const kit = testKit(serve(contract, { database: scoped(tables), deps }), { database: opened.database })
	return {
		kit,
		async close() {
			await kit.drain()
			await opened.close()
		},
	}
}

/** `chunks` byte chunks of `size` bytes each, streamed without a declared length. */
function streamOf(chunks: number, size: number): ReadableStream<Uint8Array> {
	let sent = 0
	return new ReadableStream({
		pull(controller) {
			if (sent === chunks) {
				controller.close()
				return
			}
			sent += 1
			controller.enqueue(new Uint8Array(size).fill(120))
		},
	})
}

for (const driver of drivers) {
	describe(`a relay behind the kit's proxy on ${driver.name}`, () => {
		let kit: TestKit<typeof contract>
		let close: () => Promise<void>

		beforeAll(async () => {
			const opened = await kitOn(driver)
			kit = opened.kit
			close = opened.close
		})

		afterAll(async () => {
			await close()
		})

		/** A step's outcome, as the handler saw it: `{ result }` or `{ refused: { status, type, message } }`. */
		async function step(name: string, input: unknown): Promise<unknown> {
			const answer = await kit.fetch(`/upstream/step?name=${name}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(input),
			})
			expect(answer.status).toBe(200)
			return await answer.json()
		}

		test("every declared method reaches the handler with the caller's own bearer, the raw target and the body; no hop header", async () => {
			for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
				const answer = await kit.fetch('/upstream/echo?q=a%20b&r', {
					method,
					headers: { authorization: 'Bearer the-callers-own', 'content-type': 'application/octet-stream' },
					...(method === 'GET' ? {} : { body: `the body of ${method}` }),
				})
				expect(answer.status).toBe(200)
				const echoed: { readonly headers: readonly string[] } = await answer.json()
				expect(echoed).toMatchObject({
					method,
					target: '/upstream/echo?q=a%20b&r',
					authorization: 'Bearer the-callers-own',
					body: method === 'GET' ? '' : `the body of ${method}`,
				})
				expect(echoed.headers.filter((name) => name.startsWith('x-fabrika-'))).toEqual([])
			}
		})

		test('a platform key in Authorization never reaches the handler; the request still does', async () => {
			const answer = await kit.fetch('/upstream/echo', { method: 'PUT', headers: { authorization: 'Bearer px_0123456789abcdef' }, body: 'x' })
			expect(answer.status).toBe(200)
			expect(await answer.json()).toMatchObject({ authorization: null, body: 'x' })
		})

		test('a declared Content-Length over the bound is a 413 before the handler runs', async () => {
			const before = seen.handled
			const answer = await kit.fetch('/upstream/echo', { method: 'PUT', body: 'x'.repeat(1025) })
			expect(answer.status).toBe(413)
			expect(await answer.json()).toMatchObject({ error: { type: 'too_large' } })
			expect(seen.handled).toBe(before)
		})

		test("a body that streams past the bound fails the handler's read and answers 413, never 200; one within it streams through", async () => {
			const before = seen.handled
			const over = await kit.fetch('/upstream/echo', { method: 'PUT', body: streamOf(4, 300) })
			expect(over.status).toBe(413)
			expect(seen.handled).toBe(before + 1)
			const within = await kit.fetch('/upstream/echo', { method: 'PUT', body: streamOf(3, 300) })
			expect(within.status).toBe(200)
			expect(await within.json()).toMatchObject({ body: 'x'.repeat(900) })
		})

		test('a relay that declares no issuers gets no ctx.verify', async () => {
			const answer = await kit.fetch('/upstream/verify')
			expect(await answer.json()).toEqual({ verify: false })
		})

		test('a step answers its validated output', async () => {
			expect(await step('authorize', { token: 'Bearer good' })).toEqual({ result: { allowed: true } })
			expect(await step('authorize', { token: 'Bearer other' })).toEqual({ result: { allowed: false } })
		})

		test("a step's input is validated strictly before it runs: the handler sees the 400", async () => {
			expect(await step('authorize', { token: 5 })).toMatchObject({ refused: { status: 400, type: 'validation' } })
			expect(await step('authorize', { token: 'Bearer good', more: true })).toMatchObject({ refused: { status: 400, type: 'validation' } })
		})

		async function counted(): Promise<number> {
			const answer: { readonly result: { readonly count: number } } = await kit.fetch('/upstream/step?name=count', {
				method: 'POST',
				body: '{}',
			}).then((response) => response.json())
			return answer.result.count
		}

		test("a step's writes commit when it returns and roll back when it throws", async () => {
			const before = await counted()
			expect(await step('record', { path: '/a', status: 200, fail: false })).toMatchObject({ result: { id: expect.any(String) } })
			expect(await counted()).toBe(before + 1)
			expect(await step('record', { path: '/b', status: 200, fail: true })).toEqual({
				refused: { status: 500, type: 'internal', message: 'Internal error' },
			})
			expect(await counted()).toBe(before + 1)
		})

		test('an action the relay does not declare is refused, and an output its schema refuses fails the step: each the fixed 500', async () => {
			const internal = { refused: { status: 500, type: 'internal', message: 'Internal error' } }
			expect(await step('sneak', {})).toEqual(internal)
			expect(await step('unshaped', {})).toEqual(internal)
		})

		test('a step that outlives its timeoutMs is the fixed 500, and its write rolls back', async () => {
			const before = await counted()
			expect(await step('slow', { path: '/slow' })).toEqual({ refused: { status: 500, type: 'internal', message: 'Internal error' } })
			expect(await counted()).toBe(before)
		})

		test("the relay's handler runs outside any transaction: a throw after a step committed keeps the step's write", async () => {
			const before = await counted()
			const answer = await kit.fetch('/upstream/thrown')
			expect(answer.status).toBe(500)
			expect(await answer.json()).toEqual({ error: { type: 'internal', message: 'Internal error' } })
			expect(await counted()).toBe(before + 1)
		})

		test("the relay's own handler reaches no deps; its steps do", async () => {
			const answer = await kit.fetch('/upstream/deps')
			expect(answer.status).toBe(200)
			expect(await answer.json()).toEqual({ relay: 'refused', step: 'hello from deps' })
		})

		test("a step's refusal keeps its status, type and message, and answers the request when the handler leaves it", async () => {
			expect(await step('refuse', {})).toEqual({ refused: { status: 409, type: 'taken', message: 'The key is taken' } })
			const answer = await kit.fetch('/upstream/authorized', { headers: { authorization: 'Bearer good' } })
			expect(answer.status).toBe(409)
			expect(await answer.json()).toEqual({ error: { type: 'taken', message: 'The key is taken' } })
		})
	})

	describe(`a relay's egress on ${driver.name}`, () => {
		let stub: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>> | undefined

		afterEach(() => {
			stub?.mockRestore()
		})

		test('the handler reaches its declared origin only; any other is a 500 that names nothing', async () => {
			// Before the kit boots, so its guard wraps the stub.
			stub = spyOn(globalThis, 'fetch').mockImplementation(
				Object.assign(async () => new Response('from upstream', { status: 202 }), { preconnect: fetch.preconnect }),
			)
			const { kit, close } = await kitOn(driver)
			try {
				const allowed = await kit.fetch('/upstream/forward?host=api.example.com')
				expect(allowed.status).toBe(202)
				expect(await allowed.text()).toBe('from upstream')
				const refused = await kit.fetch('/upstream/forward?host=evil.example.com')
				expect(refused.status).toBe(500)
				expect(await refused.json()).toEqual({ error: { type: 'internal', message: 'Internal error' } })
				expect(stub.mock.calls.map(([input]) => String(input))).toEqual(['https://api.example.com/v1'])
			} finally {
				await close()
			}
		})
	})
}
