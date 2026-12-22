// A relay at the application's Worker on Cloudflare (ADR-0100), against an object double that records what reaches
// it: the relay's body never does, each step is one call with the proxy secret, the step header and the relay request's
// id, its answer is read strictly and within its bound, and every forwarded request loses a client's step header. The
// end-to-end path through a real object runs in Lopata (`cloudflare-runtime.test.ts`).

import { compileContract } from '@fabrika/app/contract'
import { BootError, defineDeps, serve } from '@fabrika/app/implement'
import {
	type ContractArtifact,
	contractDigest,
	encodedArtifactJson,
	ENDPOINT_HEADER,
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_PROXY_SECRET,
	PROXY_SECRET_HEADER,
	RELAY_STEP_HEADER,
	type RelayIssuerArtifact,
} from '@fabrika/auth-core'
import { scoped } from '@fabrika/db'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { z } from 'zod/v4'
import { createContractWorker } from '../cloudflare'
import { CLOUDFLARE_APPLICATION_BINDING } from '../cloudflare/names'
import { RELAY_STEP_PATH } from '../cloudflare/relay'
import { bindWorkerRelays, mayDeclareRelay, workerSelection } from '../implement/boot'
import { maintenanceRefusal } from '../implement/dispatch'
import { decodeStepCall, INTERNAL_STEP_OUTCOME, STEP_WIRE_MAX_BYTES, stepOutcomeResponse } from '../implement/relay'
import { relayApp, seen, WORKER_AUDIENCE, WORKER_ISSUER, WORKER_JWKS } from './cloudflare-relay-fixture/app'
import { endpointHeaderFor, environment, frameworkEnvFor, keepingProcessEnvironment, ORIGIN, PROXY_SECRET } from './fixtures/implement/harness'
import { app, tables } from './relay-fixture/app'

const DSN = 'https://0123456789abcdef0123456789abcdef@operations.test/42'
const PROXY_REQUEST_ID = '0f0e0d0c-0b0a-4908-8706-050403020100'

/** What the object double answers each call with. */
type ObjectAnswer = (request: Request) => Promise<Response>

interface Deployed {
	readonly fetch: (request: Request) => Promise<Response>
	/** Every request the object double received, with its body as text. */
	readonly received: { readonly request: Request; readonly body: string }[]
	/** The Operations ingest calls a failure report made. */
	readonly reports: Request[]
	/** Settles every `waitUntil` the Worker handed on. */
	readonly settled: () => Promise<unknown>
	/** How often the Worker loaded the application's module. */
	readonly loads: () => number
}

const implementation = relayApp()
const approvedContract = encodedArtifactJson(compileContract(implementation.contract, tables))

function deploy(
	answer: ObjectAnswer,
	loaded: () => Promise<{ default: typeof implementation }> = () => Promise.resolve({ default: implementation }),
): Deployed {
	const received: { readonly request: Request; readonly body: string }[] = []
	const reports: Request[] = []
	const pending: Promise<unknown>[] = []
	let loads = 0
	const load = () => {
		loads += 1
		return loaded()
	}
	const worker = createContractWorker(load, {
		approvedContract,
		operationsFetch: async (request) => {
			reports.push(request)
			return new Response(null, { status: 200 })
		},
	})
	const namespace = {
		idFromName: (name: string) => name,
		get: () => ({
			fetch: async (request: Request) => {
				received.push({ request, body: await request.text() })
				return await answer(request)
			},
		}),
	}
	const env = {
		...frameworkEnvFor(implementation),
		[FABRIKA_PROXY_SECRET]: PROXY_SECRET,
		FABRIKA_OPERATIONS_DSN: DSN,
		[CLOUDFLARE_APPLICATION_BINDING]: namespace,
	}
	const exec = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise), passThroughOnException: () => {} }
	return {
		fetch: (request) => worker.fetch(request, env, exec),
		received,
		reports,
		settled: () => Promise.allSettled(pending),
		loads: () => loads,
	}
}

/** A relay request as the proxy forwards it: the row's endpoint decision and its request id. */
function relayRequest(method: string, target: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers)
	headers.set(ENDPOINT_HEADER, endpointHeaderFor(implementation, method, new URL(target, ORIGIN).pathname) ?? '')
	headers.set('X-Request-Id', PROXY_REQUEST_ID)
	return new Request(new URL(target, ORIGIN), { ...init, method, headers })
}

const ok = (result: unknown): ObjectAnswer => () => Promise.resolve(stepOutcomeResponse({ ok: true, result, body: JSON.stringify({ result }) }))
const RECORD = JSON.stringify({ path: '/a', status: 201, fail: false })
const INTERNAL_REFUSED = { refused: { status: 500, type: 'internal', message: 'Internal error' } }

/** The text of each Operations report: what a test reads its reason, endpoint and absence of request data from. */
async function reportTexts(target: Deployed): Promise<string[]> {
	await target.settled()
	return await Promise.all(target.reports.map((report) => report.clone().text()))
}

describe("the Worker's relay", () => {
	test("the relay's body never reaches the object; a step is one POST to the step path", async () => {
		await keepingProcessEnvironment(async () => {
			const target = deploy(ok({ id: 'r1' }))
			const echoed = await target.fetch(relayRequest('PUT', '/upstream/echo', { body: 'the client body' }))
			expect(echoed.status).toBe(200)
			expect(await echoed.json()).toMatchObject({ method: 'PUT', body: 'the client body' })
			expect(echoed.headers.get('X-Content-Type-Options')).toBe('nosniff')
			expect(target.received).toEqual([])
			const recorded = await target.fetch(relayRequest('POST', '/upstream/record', { body: RECORD }))
			expect(await recorded.json()).toEqual({ result: { id: 'r1' } })
			expect(target.received).toHaveLength(1)
			const [call] = target.received
			expect(call?.request.method).toBe('POST')
			expect(new URL(call?.request.url ?? '').pathname).toBe(RELAY_STEP_PATH)
			expect(call?.request.headers.get(PROXY_SECRET_HEADER)).toBe(PROXY_SECRET)
			expect(call?.request.headers.get(RELAY_STEP_HEADER)).toBe('upstream.record')
			expect(call?.request.headers.get('X-Request-Id')).toBe(PROXY_REQUEST_ID)
			expect(call?.request.redirect).toBe('manual')
			const decoded = decodeStepCall(call?.body ?? '')
			expect(decoded?.input).toEqual({ path: '/a', status: 201, fail: false })
			expect(decoded?.requestId).toMatch(/^[0-9a-f-]{36}$/)
		})
	})

	test("every step of one relay request carries the relay request's id", async () => {
		await keepingProcessEnvironment(async () => {
			const target = deploy(ok({ allowed: true }))
			await target.fetch(relayRequest('GET', '/upstream/authorized', { headers: { authorization: 'Bearer good' } }))
			const ids = target.received.map(({ body }) => decodeStepCall(body)?.requestId)
			expect(ids).toHaveLength(2)
			expect(new Set(ids).size).toBe(1)
		})
	})

	test("an answer the wire refuses, one past the bound and a transport that fails are each the step's fixed 500, reported as step_wire", async () => {
		await keepingProcessEnvironment(async () => {
			const answers: readonly ObjectAnswer[] = [
				() => Promise.resolve(new Response('{"result":{"id":"r1"},"more":1}', { status: 200 })),
				() => Promise.resolve(new Response(`{"result":"${'x'.repeat(STEP_WIRE_MAX_BYTES)}"}`, { status: 200 })),
				() => Promise.reject(new Error('the object is gone')),
				() => Promise.resolve(new Response('{"error":{"type":"bad","message":"upstream"}}', { status: 502 })),
			]
			const marked = JSON.stringify({ path: '/request-data-marker', status: 201, fail: false })
			for (const answer of answers) {
				const target = deploy(answer)
				const response = await target.fetch(relayRequest('POST', '/upstream/record', { body: marked }))
				expect(await response.json()).toEqual(INTERNAL_REFUSED)
				const texts = await reportTexts(target)
				expect(texts).toHaveLength(1)
				expect(texts[0]).toContain('step_wire')
				expect(texts[0]).toContain('upstream.steps.record')
				expect(texts[0]).not.toContain('request-data-marker')
			}
			const refusing = deploy(() => Promise.resolve(stepOutcomeResponse({ ok: false, status: 409, type: 'taken', message: 'The key is taken' })))
			const refused = await refusing.fetch(relayRequest('POST', '/upstream/record', { body: RECORD }))
			expect(await refused.json()).toEqual({ refused: { status: 409, type: 'taken', message: 'The key is taken' } })
			expect(await reportTexts(refusing)).toEqual([])
			// The object reported its own failed step where the step ran; the Worker does not report it again.
			const failing = deploy(() => Promise.resolve(stepOutcomeResponse(INTERNAL_STEP_OUTCOME)))
			const failed = await failing.fetch(relayRequest('POST', '/upstream/record', { body: RECORD }))
			expect(await failed.json()).toEqual(INTERNAL_REFUSED)
			expect(await reportTexts(failing)).toEqual([])
		})
	})

	test('an input past the wire bound, or one JSON cannot carry unchanged, is never sent: the fixed 500, reported as step_wire', async () => {
		await keepingProcessEnvironment(async () => {
			for (const input of ['oversized', 'bigint', 'nan', 'negativeZero', 'undefined']) {
				const target = deploy(ok({ id: 'r1' }))
				const response = await target.fetch(relayRequest('GET', `/upstream/wire?input=${input}`))
				expect(await response.json()).toEqual(INTERNAL_REFUSED)
				expect(target.received).toEqual([])
				const texts = await reportTexts(target)
				expect(texts).toHaveLength(1)
				expect(texts[0]).toContain('step_wire')
				expect(texts[0]).toContain('upstream.steps.record')
				expect(texts[0]).not.toContain('xxxx')
			}
		})
	})

	test("a step's maintenance refusal left to propagate is the maintenance 503, unreported; another 5xx is the fixed 500, reported", async () => {
		await keepingProcessEnvironment(async () => {
			const maintenance = deploy(() => Promise.resolve(maintenanceRefusal()))
			const refused = await maintenance.fetch(relayRequest('GET', '/upstream/authorized', { headers: { authorization: 'Bearer good' } }))
			expect(refused.status).toBe(503)
			expect(refused.headers.get('Retry-After')).toBe('30')
			expect(await refused.json()).toEqual({ error: { type: 'unavailable', message: 'Service unavailable' } })
			await maintenance.settled()
			expect(maintenance.reports).toEqual([])
			const failing = deploy(() => Promise.resolve(stepOutcomeResponse(INTERNAL_STEP_OUTCOME)))
			const failed = await failing.fetch(relayRequest('GET', '/upstream/authorized', { headers: { authorization: 'Bearer good' } }))
			expect(failed.status).toBe(500)
			expect(await failed.json()).toEqual({ error: { type: 'internal', message: 'Internal error' } })
			const texts = await reportTexts(failing)
			expect(texts).toHaveLength(1)
			expect(texts[0]).toContain('"endpoint":"upstream.get"')
			expect(texts[0]).not.toContain('step_wire')
		})
	})

	test("without the proxy's endpoint decision, or naming another row, the Worker answers 503 before it loads the application", async () => {
		await keepingProcessEnvironment(async () => {
			const target = deploy(ok({ id: 'r1' }))
			const before = seen.handled
			const unfronted = await target.fetch(new Request(`${ORIGIN}/upstream/echo`))
			expect(unfronted.status).toBe(503)
			const other = endpointHeaderFor(implementation, 'POST', '/upstream/echo') ?? ''
			const mismatched = await target.fetch(new Request(`${ORIGIN}/upstream/echo`, { headers: { [ENDPOINT_HEADER]: other } }))
			expect(mismatched.status).toBe(503)
			expect(target.loads()).toBe(0)
			expect(seen.handled).toBe(before)
			expect(target.received).toEqual([])
			const fronted = await target.fetch(relayRequest('GET', '/upstream/echo'))
			expect(fronted.status).toBe(200)
			expect(target.loads()).toBe(1)
		})
	})

	test('a relay that did not bind is the fixed 503 relay_unbound, and nothing reaches the object', async () => {
		await keepingProcessEnvironment(async () => {
			const target = deploy(ok({ id: 'r1' }), () => Promise.reject(new Error('the module failed to load')))
			const before = seen.handled
			for (const request of [relayRequest('GET', '/upstream/echo'), relayRequest('POST', '/upstream/record', { body: RECORD })]) {
				const response = await target.fetch(request)
				expect(response.status).toBe(503)
				expect(await response.json()).toEqual({ error: { type: 'unavailable', message: 'Service unavailable' } })
			}
			expect(target.loads()).toBe(1)
			expect(seen.handled).toBe(before)
			expect(target.received).toEqual([])
		})
	})

	test("the Worker removes a client's step header from every request it forwards, a relay row's own included", async () => {
		await keepingProcessEnvironment(async () => {
			const target = deploy(() => Promise.resolve(new Response(null, { status: 404 })))
			for (
				const request of [
					new Request(`${ORIGIN}${RELAY_STEP_PATH}`, { method: 'POST', headers: { [RELAY_STEP_HEADER]: 'upstream.record' }, body: RECORD }),
					new Request(`${ORIGIN}/healthz`, { headers: { [RELAY_STEP_HEADER]: 'upstream.record' } }),
				]
			) {
				await target.fetch(request)
			}
			expect(target.received.map(({ request }) => request.headers.get(RELAY_STEP_HEADER))).toEqual([null, null])
			expect(target.received.map(({ request }) => request.headers.get(PROXY_SECRET_HEADER))).toEqual([PROXY_SECRET, PROXY_SECRET])
			const echoed = await target.fetch(relayRequest('GET', '/upstream/echo', { headers: { [RELAY_STEP_HEADER]: 'upstream.record' } }))
			const { headers }: { readonly headers: readonly string[] } = await echoed.json()
			expect(headers.filter((name) => name.startsWith('x-fabrika-'))).toEqual([])
			expect(target.received).toHaveLength(2)
		})
	})
})

describe("the Worker's ctx.verify", () => {
	let stub: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>> | undefined

	afterEach(() => {
		stub?.mockRestore()
	})

	test("verifies an issuer's token in the Worker: one key set request outside the relay's egress, with no redirect, and no step", async () => {
		const keys = await generateKeyPair('RS256', { extractable: true })
		const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'worker-1', alg: 'RS256', use: 'sig' }
		const now = Math.floor(Date.now() / 1000)
		const token = await new SignJWT({ iss: WORKER_ISSUER, aud: WORKER_AUDIENCE, iat: now, exp: now + 300, sub: 'repo:acme/app' })
			.setProtectedHeader({ alg: 'RS256', kid: 'worker-1' })
			.sign(keys.privateKey)
		await keepingProcessEnvironment(async () => {
			// Before the relay binds, so the guard it installs wraps the stub.
			stub = spyOn(globalThis, 'fetch').mockImplementation(
				Object.assign(async () => new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'Content-Type': 'application/json' } }), {
					preconnect: fetch.preconnect,
				}),
			)
			const target = deploy(ok({}))
			const verified = await target.fetch(relayRequest('POST', '/upstream/verify', { headers: { authorization: `Bearer ${token}` } }))
			expect(await verified.json()).toMatchObject({ ok: true, claims: { sub: 'repo:acme/app' }, acceptedUntil: (now + 300) * 1000 + 30_000 })
			const wrong = await target.fetch(relayRequest('POST', '/upstream/verify', { headers: { authorization: 'Bearer not.a.token' } }))
			expect(await wrong.json()).toEqual({ ok: false, reason: 'malformed' })
			expect(stub.mock.calls.map(([input]) => String(input))).toEqual([WORKER_JWKS])
			expect(stub.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'manual' })
			expect(target.received).toEqual([])
		})
	})
})

describe("the Worker's relay binding", () => {
	test('builds no deps, and refuses a relay that presents a client certificate, which a Worker cannot', () => {
		const mtls = app.relay('/mtls', {
			methods: ['POST'],
			actions: ['gate.read'],
			steps: {
				ping: app.step({ input: z.strictObject({}), output: z.strictObject({ ok: z.boolean() }) }).handle(() => ({ ok: true })),
			},
			egress: ['https://bank.example'],
			clientCertificates: { 'https://bank.example': { cert: 'BANK_TLS_CERT', key: 'BANK_TLS_KEY' } },
		}).handle(() => new Response(null))
		let built = 0
		const served = serve(app.contract(() => ({ mtls })), {
			database: scoped(tables),
			deps: defineDeps(() => {
				built += 1
				return {}
			}),
		})
		const encoded = encodedArtifactJson(compileContract(served.contract, tables))
		const selection = workerSelection({ approvedContract: encoded, environment: environment(frameworkEnvFor(served)) })
		expect(selection).not.toBeNull()
		if (selection === null) {
			return
		}
		expect(() => bindWorkerRelays(served, selection)).toThrow(BootError)
		expect(() => bindWorkerRelays(served, selection)).toThrow(/presents a client certificate to https:\/\/bank\.example.*not a Worker/)
		expect(built).toBe(0)
	})
})

describe("the Worker's relay binding against its approved issuers", () => {
	/** A relay over one issuer that names its algorithms out of the canonical order, as an author may. */
	const gate = serve(
		app.contract(() => ({
			gate: app.relay('/gate', {
				methods: ['POST'],
				actions: ['gate.read'],
				steps: {
					ping: app.step({ input: z.strictObject({}), output: z.strictObject({ ok: z.boolean() }) }).handle(() => ({ ok: true })),
				},
				issuers: { ci: { issuer: 'https://token.gate.example', jwks: 'https://keys.gate.example/jwks', algorithms: ['RS256', 'ES256'] } },
			}).handle(() => new Response(null)),
		})),
		{ database: scoped(tables), deps: defineDeps(() => ({})) },
	)
	const compiled = compileContract(gate.contract, tables)

	/** Binds the gate's relay against `approved` as the Worker's selection reads it. */
	function bind(approved: ContractArtifact): () => unknown {
		const selection = workerSelection({
			approvedContract: encodedArtifactJson(approved),
			environment: environment({ ...frameworkEnvFor(gate), [FABRIKA_CONTRACT_DIGEST]: contractDigest(approved) }),
		})
		if (selection === null) {
			throw new Error('the approved artifact selects nothing')
		}
		return () => bindWorkerRelays(gate, selection)
	}

	/** The compiled artifact with the gate's issuers replaced by `issuers`. */
	function withIssuers(issuers: Readonly<Record<string, RelayIssuerArtifact>> | null): ContractArtifact {
		const mount = compiled.mounts['gate']
		if (mount?.kind !== 'relay') {
			throw new Error('the gate is no relay')
		}
		const { issuers: _, ...rest } = mount
		return { ...compiled, mounts: { ...compiled.mounts, gate: issuers === null ? rest : { ...rest, issuers } } }
	}

	const CI: RelayIssuerArtifact = {
		issuer: 'https://token.gate.example',
		jwks: 'https://keys.gate.example/jwks',
		algorithms: ['ES256', 'RS256'],
		maxAgeMs: 600_000,
	}

	test('binds a relay whose issuers, with the defaults the build fills in and its algorithms in any order, are the approved ones', () => {
		const mount = compiled.mounts['gate']
		expect(mount?.kind === 'relay' ? mount.issuers : undefined).toEqual({ ci: CI })
		expect(bind(withIssuers({ ci: CI }))).not.toThrow()
	})

	test.each<[string, Readonly<Record<string, RelayIssuerArtifact>> | null]>([
		['no issuers', null],
		['another name', { edge: CI }],
		['another iss', { ci: { ...CI, issuer: 'https://token.other.example' } }],
		['another key set', { ci: { ...CI, jwks: 'https://keys.other.example/jwks' } }],
		['fewer algorithms', { ci: { ...CI, algorithms: ['RS256'] } }],
		['another age', { ci: { ...CI, maxAgeMs: 300_000 } }],
		['a refusal of stale keys the relay does not declare', { ci: { ...CI, keysUnavailable: 'refuse' } }],
	])('refuses a relay whose approved issuers hold %s', (_, issuers) => {
		expect(bind(withIssuers(issuers))).toThrow(/relay 'gate': its issuers is not the approved one/)
	})
})

describe("the Worker's selection", () => {
	test('a contract with a relay may declare one; a contract without one is known not to, unparsed', () => {
		expect(mayDeclareRelay(approvedContract)).toBe(true)
		const plain = serve(app.contract((c) => ({ health: c.health('/healthz') })), { database: scoped(tables), deps: defineDeps(() => ({})) })
		expect(mayDeclareRelay(encodedArtifactJson(compileContract(plain.contract, tables)))).toBe(false)
	})
})
