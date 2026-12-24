// A private service (ADR-0097): the contract's `services` section and a site's `services` declaration compile into the
// artifact, every misuse is refused at the build, `ctx.services` reaches only the declared service through the
// runtime's transport, and a runtime without one refuses to boot.

import { compileContract, defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { bootApp } from './fixtures/implement/harness'

const DIGEST = `sha256:${'a'.repeat(64)}`
const IMAGE = `docker.io/library/python@${DIGEST}`

const vocabulary = defineVocabulary({
	app: 'solver',
	dimensions: { project: {} },
	actions: { 'plans.solve': 'Solve plans' },
	roles: { planner: { grants: ['plans.solve'] } },
})
const app = defineApp(vocabulary)
const Answer = z.strictObject({ outcome: z.string(), status: z.number(), body: z.string() })

const plans = app.group({ callers: ['human'] }, (r) => ({
	solve: r.mutation({ output: Answer, access: { action: 'plans.solve', app: true }, services: ['solver'] })
		.handle(async ({ ctx }) => {
			const answer = await ctx.services.solver.fetch(new Request('http://solver/solve', { method: 'POST', body: '{"n":3}' }))
			return answer.outcome === 'ok'
				? { outcome: 'ok', status: answer.response.status, body: await answer.response.text() }
				: { outcome: answer.outcome, status: 0, body: '' }
		}),
}))
const contract = app.contract((c) => ({
	api: c.rpc('/api', { plans }),
	services: { solver: { image: IMAGE, port: 8080, maxInstances: 2, egress: ['https://b.example.com', 'https://a.example.com'] } },
}))

async function solve(kit: ReturnType<typeof testKit>): Promise<unknown> {
	const planner = kit.testCaller([{ action: 'plans.solve' }])
	const response = await kit.browser(planner)('/api/plans.solve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
	return await response.json()
}

describe('a contract with a private service', () => {
	test('compiles the service and the site that calls it, sorted, normalized', () => {
		const artifact = compileContract(contract, {})
		expect(artifact.services).toEqual({
			solver: { image: IMAGE, port: 8080, vcpu: null, memoryMib: null, maxInstances: 2, egress: ['https://a.example.com', 'https://b.example.com'] },
		})
		expect(artifact.declared?.['api.plans.solve']?.services).toEqual(['solver'])
	})

	test('ctx.services reaches the stand-in with the request the handler built', async () => {
		const seen: string[] = []
		const kit = testKit(serve(contract, { database: null }), {
			services: {
				solver: async (request) => {
					seen.push(`${request.method} ${new URL(request.url).pathname} ${await request.text()}`)
					return new Response('42', { status: 200 })
				},
			},
		})
		expect(await solve(kit)).toEqual({ result: { outcome: 'ok', status: 200, body: '42' } })
		expect(seen).toEqual(['POST /solve {"n":3}'])
	})

	test('a service the runtime cannot reach answers unavailable, never a throw', async () => {
		const kit = testKit(serve(contract, { database: null }), { services: { solver: () => Promise.reject(new Error('pool full')) } })
		expect(await solve(kit)).toEqual({ result: { outcome: 'unavailable', status: 0, body: '' } })
	})
})

describe('the build refuses', () => {
	const callsOther = app.group({ callers: ['human'] }, (r) => ({
		solve: r.mutation({ output: Answer, access: { action: 'plans.solve', app: true }, services: ['other'] }).handle(() => ({
			outcome: '',
			status: 0,
			body: '',
		})),
	}))
	const compile = (surface: Parameters<typeof app.contract>[0]) => () => compileContract(app.contract(surface), {})

	test('an image that is not pinned or not from an allowed registry', () => {
		expect(
			compile((c) => ({ api: c.rpc('/api', { plans }), services: { solver: { image: 'docker.io/library/python:3.12', port: 8080, maxInstances: 1 } } })),
		)
			.toThrow('not pinned by digest')
		expect(
			compile((c) => ({
				api: c.rpc('/api', { plans }),
				services: { solver: { image: `registry.cloudflare.com/a/b@${DIGEST}`, port: 8080, maxInstances: 1 } },
			})),
		)
			.toThrow('not an allowed registry')
	})

	test('a service no site calls, a site that names no service, and a second service', () => {
		expect(compile((c) => ({ api: c.rpc('/api', { plans: callsOther }), services: { solver: { image: IMAGE, port: 8080, maxInstances: 1 } } })))
			.toThrow("services 'other' is not a service of the contract")
		expect(
			compile((c) => ({
				api: c.rpc('/api', { plans }),
				services: { solver: { image: IMAGE, port: 8080, maxInstances: 1 }, unused: { image: IMAGE, port: 8080, maxInstances: 1 } },
			})),
		)
			.toThrow('at most 1 in this version')
		expect(compile((c) => ({ api: c.rpc('/api', { plans }) }))).toThrow("services 'solver' is not a service of the contract")
	})
})

describe('a runtime without a service transport', () => {
	test('refuses to boot a contract that declares a service', () => {
		expect(() => bootApp(serve(contract, { database: null }))).toThrow('the contract declares a private service, which this runtime does not run')
	})

	test("refuses with the runtime's own reason where it gives one (a Cloudflare application on Postgres)", () => {
		const refused = 'the contract declares a private service, which an application on Postgres does not run yet'
		expect(() => bootApp(serve(contract, { database: null }), { servicesRefused: refused })).toThrow(refused)
	})

	test('the test kit without a stand-in answers unavailable', async () => {
		expect(await solve(testKit(serve(contract, { database: null })))).toEqual({ result: { outcome: 'unavailable', status: 0, body: '' } })
	})
})
