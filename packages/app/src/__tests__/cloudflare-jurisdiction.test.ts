// The data jurisdiction of the environment's objects (ADR-0113), over a double of the namespace: workerd's
// `jurisdiction()` only throws and Lopata has none, so only a deployed Worker proves Cloudflare's side.

import { FABRIKA_APPLICATION_JURISDICTION, FABRIKA_APPLICATION_LOCATION_HINT, FABRIKA_LIVE_KEYS, FABRIKA_PROXY_SECRET } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { FabrikaJobObject } from '../cloudflare-postgres'
import { FabrikaApplication } from '../cloudflare/application'
import { bindingLive, FabrikaLiveObject, type LiveObjectState } from '../cloudflare/live'
import { CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_LIVE_BINDING, CLOUDFLARE_SERVICE_BINDING } from '../cloudflare/names'
import { bindingServices, serviceClasses, type ServiceState } from '../cloudflare/service'
import { applicationObject } from '../cloudflare/worker'

/** A namespace that records each object asked for as `[jurisdiction, name, options]`. */
const recording = (asked: unknown[], answer = () => new Response('object')) => {
	const within = (jurisdiction: string | null) => ({
		idFromName: (name: string) => name,
		get: (id: string, options?: unknown) => {
			asked.push([jurisdiction, id, options])
			return { fetch: () => Promise.resolve(answer()) }
		},
	})
	return { ...within(null), jurisdiction: (name: string) => within(name) }
}

const request = () => new Request('http://application.invalid/')

describe('the Worker asks for the object in the jurisdiction the platform wrote', () => {
	const ask = async (env: Record<string, unknown>) => {
		const asked: unknown[] = []
		await applicationObject({ [CLOUDFLARE_APPLICATION_BINDING]: recording(asked), ...env }, 'application')(request())
		return asked
	}

	test('in `eu`, where a location hint is not sent', async () => {
		expect(await ask({ [FABRIKA_APPLICATION_JURISDICTION]: 'eu' })).toEqual([['eu', 'application', undefined]])
		expect(await ask({ [FABRIKA_APPLICATION_JURISDICTION]: 'eu', [FABRIKA_APPLICATION_LOCATION_HINT]: 'wnam' })).toEqual([
			['eu', 'application', undefined],
		])
		expect(await ask({ [FABRIKA_APPLICATION_JURISDICTION]: 'none', [FABRIKA_APPLICATION_LOCATION_HINT]: 'weur' })).toEqual([
			[null, 'application', { locationHint: 'weur' }],
		])
	})

	test('in none, without the variable or with `none`, on a namespace that has no `jurisdiction()` either', async () => {
		expect(await ask({})).toEqual([[null, 'application', undefined]])
		expect(await ask({ [FABRIKA_APPLICATION_JURISDICTION]: 'none' })).toEqual([[null, 'application', undefined]])
		const { jurisdiction: _none, ...bare } = recording([])
		expect((await applicationObject({ [CLOUDFLARE_APPLICATION_BINDING]: bare }, 'application')(request())).status).toBe(200)
	})

	test('and asks for nothing with a value or a namespace that cannot honour it', async () => {
		const asked: unknown[] = []
		const { jurisdiction: _none, ...bare } = recording(asked)
		const env = { [CLOUDFLARE_APPLICATION_BINDING]: bare, [FABRIKA_APPLICATION_JURISDICTION]: 'eu' }
		expect(() => applicationObject(env, 'application')).toThrow('takes no jurisdiction')
		const unknown = { [CLOUDFLARE_APPLICATION_BINDING]: recording(asked), [FABRIKA_APPLICATION_JURISDICTION]: 'mars' }
		expect(() => applicationObject(unknown, 'application')).toThrow('no jurisdiction this framework release knows')
		expect(asked).toEqual([])
	})

	test('a missing binding is still named as missing', () => {
		expect(() => applicationObject({ [FABRIKA_APPLICATION_JURISDICTION]: 'eu' }, 'application')).toThrow('binding is missing')
	})
})

test("the application asks for its private service's object in the same jurisdiction", async () => {
	for (const [value, expected] of [['eu', 'eu'], [undefined, null]] as const) {
		const asked: unknown[] = []
		const env = {
			[CLOUDFLARE_SERVICE_BINDING]: recording(asked),
			[FABRIKA_PROXY_SECRET]: 's'.repeat(40),
			...(value === undefined ? {} : { [FABRIKA_APPLICATION_JURISDICTION]: value }),
		}
		await bindingServices(env)?.('solver', 1, request(), AbortSignal.timeout(5_000))
		expect(asked).toEqual([[expected, 'solver-0', undefined]])
	}
	expect(bindingServices({ [FABRIKA_APPLICATION_JURISDICTION]: 'eu' })).toBeUndefined()
})

test('the application asks for the hub of its live connections in the same jurisdiction, and sends no hint inside one', async () => {
	const hint = { [FABRIKA_APPLICATION_LOCATION_HINT]: 'weur' }
	const cases = [
		[{ ...hint, [FABRIKA_APPLICATION_JURISDICTION]: 'eu' }, ['eu', 'live', undefined]],
		[hint, [null, 'live', { locationHint: 'weur' }]],
	] as const
	for (const [more, expected] of cases) {
		const asked: unknown[] = []
		const answering = recording(asked, () => Response.json({ ok: true }))
		const { live } = bindingLive({ [CLOUDFLARE_LIVE_BINDING]: answering, [FABRIKA_LIVE_KEYS]: 'k', [FABRIKA_PROXY_SECRET]: 's'.repeat(40), ...more })
		await live?.remove([{ principal: 'ada' }], 1)
		expect(asked).toEqual([expected])
	}
})

describe('an object that lies elsewhere than the platform says does not start', () => {
	const unused = () => Promise.reject(new Error('unused'))
	const jobState = (id: object) => ({
		id,
		storage: { setAlarm: unused, getAlarm: unused },
		waitUntil: () => {},
		blockConcurrencyWhile: unused,
	})
	const { FabrikaService } = serviceClasses('{}')
	const classes: readonly [string, (id: object, env: Record<string, unknown>) => unknown][] = [
		['FabrikaJobObject', (id, env) => new FabrikaJobObject(jobState(id), env)],
		['FabrikaService', (id, env) => {
			const state: ServiceState & { readonly id: object } = { id }
			return new FabrikaService(state, env)
		}],
		['FabrikaLiveObject', (id, env) => {
			const state: LiveObjectState & { readonly id: object } = {
				id,
				storage: { sql: { exec: () => ({ toArray: () => [] }) }, setAlarm: unused, getAlarm: unused },
				acceptWebSocket: () => {},
				getWebSockets: () => [],
				setWebSocketAutoResponse: () => {},
				blockConcurrencyWhile: unused,
			}
			return new FabrikaLiveObject(state, env)
		}],
		['FabrikaApplication', (id, env) => Reflect.construct(FabrikaApplication, [{ id, blockConcurrencyWhile: unused, waitUntil: () => {} }, env])],
	]

	test.each(classes)('%s', (name, construct) => {
		const eu = { [FABRIKA_APPLICATION_JURISDICTION]: 'eu' }
		expect(construct({ jurisdiction: 'eu' }, eu)).toBeDefined()
		expect(construct({}, {})).toBeDefined()
		expect(construct({}, { [FABRIKA_APPLICATION_JURISDICTION]: 'none' })).toBeDefined()
		// An application's object outside starts to be erased alone (`cloudflare-erase.test.ts`).
		if (name !== 'FabrikaApplication') expect(() => construct({}, eu)).toThrow('is in the jurisdiction none')
		expect(() => construct({ jurisdiction: 'us' }, eu)).toThrow('is in the jurisdiction us')
		expect(() => construct({ jurisdiction: 'eu' }, {})).toThrow('is in the jurisdiction eu')
	})
})
