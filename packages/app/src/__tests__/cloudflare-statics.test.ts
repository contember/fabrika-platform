// The application Worker serves the SPA and link mounts' requests itself (ADR-0065 §9): the same answer the
// environment's object gives, byte for byte, without the hop to the object; and every request a check refuses, or that
// no static endpoint serves, still reaches the object, whose answer it gets.

import { compileContract, defineContract } from '@fabrika/app/contract'
import { AGENT_CLIENT_ID, buildAccessClaims, encodedArtifactJson, OPS_STATE_KEY, PROXY_SECRET_HEADER } from '@fabrika/auth-core'
import { describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod/v4'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import { type ApplicationState, createContractWorker, FabrikaApplication } from '../cloudflare'
import { CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_FILES_BINDING } from '../cloudflare/names'
import { APP_ICON_SIZES, LINK_BOOTSTRAP_FILE } from '../contract/defaults'
import { type ContractImplementation, implement } from '../implement/implement'
import { appIconPath, appManifestPath } from '../implement/installable'
import {
	APP_ID,
	endpointHeaderFor,
	frameworkEnvFor,
	grant,
	ISSUER,
	keepingProcessEnvironment,
	keySource,
	ORIGIN,
	PROXY_SECRET,
	sign,
	token,
	unreachableIam,
} from './fixtures/implement/harness'
import { noteDatabase } from './fixtures/implement/stores'

const Me = z.strictObject({ id: z.string() })
const Ok = z.strictObject({ ok: z.boolean() })

const contract = defineContract({
	app: 'notes',
	dimensions: { workspace: {}, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read', 'notes.write': 'Write', 'notes.delete': 'Delete', 'notes.share': 'Share' },
	roles: { reader: { grants: ['notes.read', 'notes.share'], member: { scope: 'workspace', assignableBy: ['reader'] } } },
}, (c) => ({
	api: c.rpc('/api', { callers: ['human'] }, { me: c.query({ output: Me, access: { member: true } }) }),
	shared: c.link('/s', {
		spa: 'dist/share',
		dimension: 'note',
		grants: ['notes.read'],
		issuedBy: 'notes.share',
		maxDays: 7,
		procedures: (l) => ({ note: l.query({ output: Ok, access: { action: 'notes.read' } }) }),
	}),
	site: c.spa('/', { dir: 'dist/site', access: { public: true } }),
	web: c.spa('/app', { dir: 'dist/app', access: { member: true }, browserConfig: ['NOTES_MAP_KEY'] }),
}))

const app = implement(contract, {
	database: noteDatabase(new Map()),
	deps: () => null,
	handlers: () => ({ api: { me: ({ ctx }) => ({ id: ctx.principal.id }) }, shared: { note: () => ({ ok: true }) } }),
})

const approvedContract = encodedArtifactJson(compileContract(contract, app.database?.tables ?? {}))

/** The staged directory as Workers Assets answers it: the path as it is, `<dir>/` for its `index.html`, else 404. */
const FILES: Readonly<Record<string, { readonly body: string; readonly type: string }>> = {
	'/': { body: '<!doctype html><html><head><title>site</title></head><body></body></html>', type: 'text/html' },
	'/app/': { body: '<!doctype html><html><head><title>app</title></head><body></body></html>', type: 'text/html' },
	'/app/assets/index-1a2b.js': { body: 'console.log("app")', type: 'text/javascript' },
	'/app/assets/index-1a2b.js.map': { body: '{"sources":["secret.ts"]}', type: 'application/json' },
	'/s/': { body: '<!doctype html><html><head><title>share</title></head><body></body></html>', type: 'text/html' },
}

function assetsBinding() {
	return {
		fetch: (request: Request) => {
			const file = FILES[new URL(request.url).pathname]
			if (file === undefined) {
				return Promise.resolve(new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } }))
			}
			return Promise.resolve(
				new Response(request.method === 'HEAD' ? null : file.body, {
					status: 200,
					headers: { 'Content-Type': file.type, ETag: '"e1"', 'Cache-Control': 'public, max-age=0, must-revalidate' },
				}),
			)
		},
	}
}

/** The environment's bucket: the object's published maintenance state when `mode` is given, else none (`open`). */
function filesBucket(mode: 'open' | 'closed' | 'inspect' | null) {
	const key = OPS_STATE_KEY('application')
	return {
		get: (name: string) => {
			if (name === key && mode !== null) {
				return Promise.resolve({ etag: 'v1', text: () => Promise.resolve(JSON.stringify({ generation: 1, mode })) })
			}
			return Promise.resolve(null)
		},
		put: () => Promise.reject(new Error('not written here')),
	}
}

interface Setup {
	readonly worker: ReturnType<typeof createContractWorker>
	readonly env: Readonly<Record<string, unknown>>
	readonly object: FabrikaApplication
	/** The requests the Worker handed to the object. */
	readonly reached: Request[]
}

/** The Worker and the environment's one object, over one env, the object reached through its namespace binding. */
function setup(
	options: {
		readonly approved?: boolean
		readonly mode?: 'open' | 'closed' | 'inspect'
		readonly env?: Readonly<Record<string, unknown>>
		readonly implementation?: ContractImplementation
	} = {},
): Setup {
	const implementation = options.implementation ?? app
	const worker = createContractWorker(() => Promise.resolve({ default: implementation }), options.approved === false ? {} : { approvedContract })
	const reached: Request[] = []
	const state: ApplicationState = { storage: bunSqliteStorage(), blockConcurrencyWhile: (callback) => callback(), waitUntil: () => {} }
	const base: Record<string, unknown> = {
		...frameworkEnvFor(app),
		FABRIKA_PROXY_SECRET: PROXY_SECRET,
		NOTES_MAP_KEY: 'public-map-key',
		IAM: keySource,
		ASSETS: assetsBinding(),
		[CLOUDFLARE_FILES_BINDING]: filesBucket(options.mode ?? null),
		...options.env,
	}
	const object = new FabrikaApplication(state, base)
	const env = {
		...base,
		[CLOUDFLARE_APPLICATION_BINDING]: {
			idFromName: (name: string) => name,
			get: () => ({
				fetch: (request: Request) => {
					reached.push(request)
					return object.fetch(request)
				},
			}),
		},
	}
	return { worker, env, object, reached }
}

const exec = { waitUntil: () => {}, passThroughOnException: () => {} }

/** A person's token acting for an agent under a write grant, as the proxy injects it after the exchange. */
async function agentToken(): Promise<string> {
	const now = Math.floor(Date.now() / 1000)
	return await sign(buildAccessClaims({
		iss: ISSUER,
		app: APP_ID,
		subject: 'user-1',
		type: 'user',
		label: 'Ann',
		email: 'ann@notes.test',
		permissions: [grant('notes.read', { type: 'workspace', value: 'w1' })],
		issuedAt: now - 10,
		expiresAt: now + 300,
		act: { sub: AGENT_CLIENT_ID, grant: 'grant-1', scope: { mode: 'write', within: null } },
	}))
}

/** A request as the proxy sends it to the Worker: the endpoint it selected and, for a member, the token it injected. */
async function proxied(
	path: string,
	init: { readonly method?: string; readonly headers?: Record<string, string>; readonly member?: boolean; readonly body?: string } = {},
) {
	const method = init.method ?? 'GET'
	const url = new URL(`${ORIGIN}${path}`)
	const headers: Record<string, string> = { 'X-Fabrika-Endpoint': endpointHeaderFor(app, method, url.pathname) ?? '', ...init.headers }
	if (init.member === true) {
		headers['X-Fabrika-Token'] = await token('user', [grant('notes.read', { type: 'workspace', value: 'w1' })])
	}
	return new Request(url, { method, headers, ...(init.body === undefined ? {} : { body: init.body }) })
}

/** The same request as the Worker forwards it to the object. */
function toObject(request: Request): Request {
	const headers = new Headers(request.headers)
	headers.set(PROXY_SECRET_HEADER, PROXY_SECRET)
	return new Request(request, { headers })
}

interface Answer {
	readonly status: number
	readonly headers: readonly (readonly [string, string])[]
	readonly body: readonly number[]
}

async function answerOf(response: Response): Promise<Answer> {
	return {
		status: response.status,
		headers: [...response.headers.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
		body: [...new Uint8Array(await response.arrayBuffer())],
	}
}

const PROCEDURE_HEADERS = { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }

const STATIC_REQUESTS: readonly {
	readonly name: string
	readonly path: string
	readonly method?: string
	readonly member?: boolean
	readonly accept?: string
}[] = [
	{ name: 'a page route of a member SPA', path: '/app/notes/1', member: true, accept: 'text/html' },
	{ name: 'a deep page route with a dot, asking for HTML', path: '/app/notes/v1.2', member: true, accept: 'text/html' },
	{ name: 'a chunk', path: '/app/assets/index-1a2b.js', member: true },
	{ name: 'a missing chunk', path: '/app/assets/missing.js', member: true },
	{ name: 'the browser config', path: '/app/__fabrika-config.json', member: true },
	{ name: 'the caller document', path: '/app/__fabrika-me.json', member: true },
	{ name: 'the web app manifest', path: appManifestPath('/app'), member: true },
	...APP_ICON_SIZES.map((size) => ({ name: `the ${size} icon`, path: appIconPath('/app', size), member: true })),
	{ name: 'the bare prefix', path: '/app?from=mail' },
	{ name: 'the shell of a public SPA', path: '/' },
	{ name: 'a page route of a public SPA', path: '/about' },
	{ name: 'the config of a public SPA', path: '/__fabrika-config.json' },
	{ name: 'the shell of a share SPA', path: '/s/n1' },
	{ name: "the share SPA's bootstrap", path: `/s/${LINK_BOOTSTRAP_FILE}` },
]

describe('the Worker serves the static requests itself', () => {
	for (const request of STATIC_REQUESTS) {
		test(`${request.name}: the object's answer, byte for byte, and the object is not reached`, async () => {
			await keepingProcessEnvironment(async () => {
				const { worker, env, object, reached } = setup()
				const init = {
					...(request.method === undefined ? {} : { method: request.method }),
					...(request.member === undefined ? {} : { member: request.member }),
					...(request.accept === undefined ? {} : { headers: { Accept: request.accept } }),
				}
				const fromWorker = await answerOf(await worker.fetch(await proxied(request.path, init), env, exec))
				expect(reached).toEqual([])
				const fromObject = await answerOf(await object.fetch(toObject(await proxied(request.path, init))))
				expect(fromWorker).toEqual(fromObject)
				expect(fromWorker.status).toBeLessThan(500)
			})
		})
	}

	test('a page route answers the mount index with the install links, and a chunk the file, under the policy', async () => {
		await keepingProcessEnvironment(async () => {
			const { worker, env } = setup()
			const page = await worker.fetch(await proxied('/app/notes/1', { member: true, headers: { Accept: 'text/html' } }), env, exec)
			expect(page.status).toBe(200)
			const html = await page.text()
			expect(html).toContain('<title>app</title>')
			expect(html).toContain('rel="manifest"')
			const chunk = await worker.fetch(await proxied('/app/assets/index-1a2b.js', { member: true }), env, exec)
			expect(await chunk.text()).toBe('console.log("app")')
			expect(chunk.headers.get('Cache-Control')).toBe('no-store')
			expect(chunk.headers.get('Content-Security-Policy')).toContain("default-src 'self'")
			const missing = await worker.fetch(await proxied('/app/assets/missing.js', { member: true }), env, exec)
			expect(missing.status).toBe(404)
		})
	})
})

describe('everything else reaches the object, which answers it', () => {
	const cases: readonly { readonly name: string; readonly request: () => Promise<Request>; readonly status: number }[] = [
		{
			name: 'a static request without the endpoint decision',
			request: async () => await proxied('/app/notes/1', { member: true, headers: { 'X-Fabrika-Endpoint': '' } }),
			status: 503,
		},
		{
			name: 'a static request whose endpoint decision names other rules',
			request: async () =>
				await proxied('/app/notes/1', { member: true, headers: { 'X-Fabrika-Endpoint': endpointHeaderFor(app, 'GET', '/about') ?? '' } }),
			status: 503,
		},
		{ name: 'a member SPA request without a token', request: async () => await proxied('/app/notes/1'), status: 401 },
		{
			name: 'a member SPA request whose token does not verify',
			request: async () => await proxied('/app/notes/1', { headers: { 'X-Fabrika-Token': 'not-a-token' } }),
			status: 401,
		},
		{
			name: 'a member SPA request whose caller holds no permission (the requirement)',
			request: async () => await proxied('/app/notes/1', { headers: { 'X-Fabrika-Token': await token('user', []) } }),
			status: 403,
		},
		{
			name: 'a member SPA request of a service (the caller kind)',
			request: async () => await proxied('/app/notes/1', { headers: { 'X-Fabrika-Token': await token('service', [grant('notes.read')]) } }),
			status: 403,
		},
		{
			name: "a member SPA request of a person's agent, which no SPA admits (caller kind before the agent's scope)",
			request: async () => await proxied('/app/notes/1', { headers: { 'X-Fabrika-Token': await agentToken() } }),
			status: 403,
		},
		{ name: 'a HEAD, which no row serves', request: async () => await proxied('/app/notes/1', { method: 'HEAD', member: true }), status: 404 },
		{ name: 'a source map', request: async () => await proxied('/app/assets/index-1a2b.js.map', { member: true }), status: 404 },
		{ name: 'a public SPA asking for the caller document', request: async () => await proxied('/__fabrika-me.json'), status: 401 },
		{
			name: 'a procedure',
			request: async () =>
				await proxied('/api/me', {
					method: 'POST',
					member: true,
					headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
					body: '{}',
				}),
			status: 200,
		},
	]
	for (const { name, request, status } of cases) {
		test(name, async () => {
			await keepingProcessEnvironment(async () => {
				const { worker, env, object, reached } = setup()
				const fromWorker = await answerOf(await worker.fetch(await request(), env, exec))
				expect(reached).toHaveLength(1)
				expect(reached[0]?.headers.get(PROXY_SECRET_HEADER)).toBe(PROXY_SECRET)
				expect(fromWorker.status).toBe(status)
				expect(fromWorker).toEqual(await answerOf(await object.fetch(toObject(await request()))))
			})
		})
	}

	test('without the bundled contract the Worker serves nothing itself', async () => {
		await keepingProcessEnvironment(async () => {
			const { worker, env, reached } = setup({ approved: false })
			const response = await worker.fetch(await proxied('/app/notes/1', { member: true, headers: { Accept: 'text/html' } }), env, exec)
			expect(response.status).toBe(200)
			expect(reached).toHaveLength(1)
		})
	})

	test('a bundled contract that is not the approved one serves nothing itself, and the object refuses to boot', async () => {
		await keepingProcessEnvironment(async () => {
			const { worker, env, reached } = setup({ env: { FABRIKA_CONTRACT_DIGEST: 'sha256:0000' } })
			await expect(worker.fetch(await proxied('/', {}), env, exec)).rejects.toThrow('the application does not boot')
			expect(reached).toHaveLength(1)
		})
	})
})

describe('the static table', () => {
	test('is built once per environment: two credentialed requests fetch the key set once', async () => {
		await keepingProcessEnvironment(async () => {
			let fetched = 0
			const iam = {
				getJwks: () => {
					fetched++
					return keySource.getJwks()
				},
			}
			const { worker, env, reached } = setup({ env: { IAM: iam } })
			for (const path of ['/app/notes/1', '/app/assets/index-1a2b.js']) {
				expect((await worker.fetch(await proxied(path, { member: true }), env, exec)).status).toBe(200)
			}
			expect(fetched).toBe(1)
			expect(reached).toEqual([])
		})
	})

	test("an unreachable IAM is no refusal of the Worker's: the object answers key_set_unavailable, and the isolate warns once", async () => {
		await keepingProcessEnvironment(async () => {
			const warn = spyOn(console, 'warn').mockImplementation(() => {})
			try {
				const { worker, env, object, reached } = setup({ env: { IAM: unreachableIam } })
				const fromWorker = await answerOf(await worker.fetch(await proxied('/app/notes/1', { member: true }), env, exec))
				await worker.fetch(await proxied('/app/notes/2', { member: true }), env, exec)
				expect(reached).toHaveLength(2)
				expect(fromWorker.status).toBe(503)
				expect(fromWorker).toEqual(await answerOf(await object.fetch(toObject(await proxied('/app/notes/1', { member: true })))))
				expect(warn.mock.calls).toEqual([['fabrika: the Worker could not serve a static request and handed it to the object: static_unserved']])
			} finally {
				warn.mockRestore()
			}
		})
	})

	test('a refusal of the caller is no failure: nothing is logged', async () => {
		await keepingProcessEnvironment(async () => {
			const warn = spyOn(console, 'warn').mockImplementation(() => {})
			try {
				const { worker, env } = setup()
				expect((await worker.fetch(await proxied('/app/notes/1'), env, exec)).status).toBe(401)
				expect(warn).not.toHaveBeenCalled()
			} finally {
				warn.mockRestore()
			}
		})
	})

	test('a table that does not build hands every request to the object, and the isolate warns once', async () => {
		await keepingProcessEnvironment(async () => {
			const warn = spyOn(console, 'warn').mockImplementation(() => {})
			try {
				const { worker, env, reached } = setup({ approved: false })
				for (const path of ['/app/notes/1', '/']) {
					expect((await worker.fetch(await proxied(path, { member: true }), env, exec)).status).toBe(200)
				}
				expect(reached).toHaveLength(2)
				expect(warn.mock.calls).toEqual([["fabrika: the Worker's static answers did not build; the object answers every request: statics_unbuilt"]])
			} finally {
				warn.mockRestore()
			}
		})
	})
})

describe('statics in maintenance (ADR-0069 §3)', () => {
	test('an inspect object is neither reached nor booted by a static request', async () => {
		await keepingProcessEnvironment(async () => {
			let booted = 0
			const counted = implement(contract, {
				database: noteDatabase(new Map()),
				deps: () => null,
				handlers: () => {
					booted++
					return { api: { me: () => ({ id: 'never' }) }, shared: { note: () => ({ ok: true }) } }
				},
			})
			const { worker, env, reached } = setup({ mode: 'inspect', implementation: counted })
			expect((await worker.fetch(await proxied('/app/notes/1', { member: true }), env, exec)).status).toBe(200)
			expect(reached).toEqual([])
			const call = await worker.fetch(await proxied('/api/me', { method: 'POST', member: true, headers: PROCEDURE_HEADERS, body: '{}' }), env, exec)
			expect(call.status).toBe(503)
			expect(booted).toBe(0)
		})
	})

	test('while the application fails to boot, the shell is served and each call fails', async () => {
		await keepingProcessEnvironment(async () => {
			const failing = implement(contract, {
				database: noteDatabase(new Map()),
				deps: () => null,
				handlers: () => {
					throw new Error('the handlers do not load')
				},
			})
			const { worker, env, reached } = setup({ implementation: failing })
			expect((await worker.fetch(await proxied('/app/notes/1', { member: true }), env, exec)).status).toBe(200)
			expect(reached).toEqual([])
			const call = worker.fetch(await proxied('/api/me', { method: 'POST', member: true, headers: PROCEDURE_HEADERS, body: '{}' }), env, exec)
			await expect(call).rejects.toThrow('the handlers do not load')
			expect(reached).toHaveLength(1)
		})
	})

	test('without FABRIKA_PROXY_SECRET the shell is served and nothing reaches the object', async () => {
		await keepingProcessEnvironment(async () => {
			const { worker, env, reached } = setup({ env: { FABRIKA_PROXY_SECRET: '' } })
			expect((await worker.fetch(await proxied('/app/notes/1', { member: true }), env, exec)).status).toBe(200)
			const call = worker.fetch(await proxied('/api/me', { method: 'POST', member: true, headers: PROCEDURE_HEADERS, body: '{}' }), env, exec)
			await expect(call).rejects.toThrow('FABRIKA_PROXY_SECRET is not set')
			expect(reached).toEqual([])
		})
	})

	test('a closed object refuses the procedures, and the Worker still serves the shell without waking it', async () => {
		await keepingProcessEnvironment(async () => {
			const { worker, env, reached } = setup({ mode: 'closed' })
			const page = await worker.fetch(await proxied('/app/notes/1', { member: true, headers: { Accept: 'text/html' } }), env, exec)
			expect(page.status).toBe(200)
			expect(reached).toEqual([])
			const call = await worker.fetch(
				await proxied('/api/me', {
					method: 'POST',
					member: true,
					headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
					body: '{}',
				}),
				env,
				exec,
			)
			expect(call.status).toBe(503)
			expect(call.headers.get('Retry-After')).toBe('30')
			expect(reached).toHaveLength(1)
		})
	})
})
