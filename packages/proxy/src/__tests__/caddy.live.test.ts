// The generated chain run by a real Caddy, because the order of Caddy's header operations is a property of its code,
// not of the JSON: a named delete runs after a set in one HeaderOps, and reverse_proxy deletes what `Connection`
// names. Skips without a binary; `FABRIKA_TEST_CADDY_BIN` names one, for example the one in the pinned image:
//   id=$(docker create caddy:2.10.2-alpine) && docker cp "$id":/usr/bin/caddy ./caddy && docker rm "$id"

import { IAM_PROXY_SECRET_VARIABLE, proxySecretVariable } from '@fabrika/auth-core'
import { FORWARD_AUTHORIZATION_HEADER } from '@fabrika/proxy-core'
import {
	appFileTreatment,
	appHeaderPolicy,
	FILE_TREATMENT,
	headerPolicy,
	NO_CSP_ORIGINS,
	STRICT_TRANSPORT_SECURITY,
} from '@fabrika/proxy-core/headers'
import type { ContractProxyApp, InstallationProxyApp } from '@fabrika/proxy-core/manifest'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { anonymousRow, endpointRow, installationRow } from '../../../proxy-core/src/__tests__/helpers'
import { buildCaddyConfig } from '../caddy'

const CADDY = process.env['FABRIKA_TEST_CADDY_BIN'] ?? ''
if (CADDY === '') {
	console.warn('caddy.live.test.ts skipped: set FABRIKA_TEST_CADDY_BIN to a caddy 2.10.2 binary to run it')
}

const SECRET = 'live-proxy-secret-0123456789abcdef0123456789'
const IAM_SECRET = 'live-iam-proxy-secret-0123456789abcdef01234'
const ENDPOINT = `api.me@sha256:${'a'.repeat(64)}`
const DOWNLOAD = endpointRow({
	id: 'files.avatar.download',
	kind: 'download',
	method: 'GET',
	path: '/api/files.avatar/:fileId',
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: null,
})
const DOWNLOAD_ENDPOINT = `${DOWNLOAD.id}@${DOWNLOAD.digest}`
/** A public feed of an `inline: true` file kind: its XML documents are shown too. */
const FEED = anonymousRow({
	id: 'api.published.feed',
	kind: 'public',
	method: 'GET',
	path: '/feeds/:name',
	admission: null,
	response: 'inline-file',
})
const FEED_ENDPOINT = `${FEED.id}@${FEED.digest}`
/** A public GET query whose successful answers a browser may reuse for a minute (`http.cache`). */
const CACHED = anonymousRow({
	id: 'api.catalog.products',
	kind: 'public',
	method: 'GET',
	path: '/api/catalog.*',
	admission: null,
	cache: { maxAgeSeconds: 60 },
})
const CACHED_ENDPOINT = `${CACHED.id}@${CACHED.digest}`

/** Headers that would send reports to an origin the policy never approved; the app sends them, the proxy drops them. */
const REPORTING: [string, string][] = [
	['Content-Security-Policy-Report-Only', "default-src 'none'; report-uri https://collector.example/csp"],
	['Report-To', '{"group":"x","max_age":60,"endpoints":[{"url":"https://collector.example/r"}]}'],
	['Reporting-Endpoints', 'x="https://collector.example/r"'],
	['NEL', '{"report_to":"x","max_age":60}'],
]
const EARLY_HINTS =
	'HTTP/1.1 103 Early Hints\r\nLink: <https://cdn.example/x.js>; rel=preload; as=script\r\nContent-Security-Policy: default-src *\r\n\r\n'

/**
 * What the application answers per path, as raw fields so a field can repeat: a weaker policy than the proxy's,
 * reporting headers, an early hint, and downloads of every disposition.
 */
const APP_ANSWERS: Record<string, { readonly fields: [string, string][]; readonly informational?: string; readonly status?: string }> = {
	'/api/catalog.products': { fields: [['Cache-Control', 'private, max-age=5']] },
	'/api/catalog.missing': { fields: [], status: '404 Not Found' },
	'/api/me': {
		fields: [
			['Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval'"],
			['Cache-Control', 'public, max-age=3600'],
			['Permissions-Policy', 'camera=*'],
			['X-App', 'kept'],
			...REPORTING,
		],
	},
	'/api/early': { fields: [['Content-Type', 'text/html']], informational: EARLY_HINTS },
	'/api/files.avatar/page': { fields: [['Content-Type', 'text/html'], ['Content-Disposition', "inline; filename*=UTF-8''page.html"], ...REPORTING] },
	'/api/files.avatar/drawing': { fields: [['Content-Type', 'image/svg+xml'], ['Content-Disposition', 'inline']] },
	'/api/files.avatar/photo': { fields: [['Content-Type', 'image/png'], ['Content-Disposition', "attachment; filename*=UTF-8''photo.png"]] },
	'/api/files.avatar/blob': { fields: [['Content-Type', 'application/octet-stream'], ['Cache-Control', 'public, max-age=3600']] },
	'/api/files.avatar/mixed': { fields: [['Content-Type', 'image/png'], ['Content-Type', 'text/html'], ['Content-Disposition', 'inline']] },
	'/api/files.avatar/early': { fields: [['Content-Type', 'image/png']], informational: EARLY_HINTS },
	'/api/files.avatar/xml': { fields: [['Content-Type', 'application/rss+xml'], ['Content-Disposition', 'inline']] },
	'/feeds/rss': { fields: [['Content-Type', 'application/rss+xml'], ['Content-Disposition', "attachment; filename*=UTF-8''feed.xml"]] },
	'/feeds/sitemap': { fields: [['Content-Type', 'text/xml']] },
	'/feeds/photo': { fields: [['Content-Type', 'image/png']] },
	'/feeds/page': { fields: [['Content-Type', 'text/html'], ['Content-Disposition', 'inline']] },
	'/feeds/drawing': { fields: [['Content-Type', 'image/svg+xml'], ['Content-Disposition', 'inline']] },
	'/feeds/xhtml': { fields: [['Content-Type', 'application/xhtml+xml'], ['Content-Disposition', 'inline']] },
	'/feeds/mixed': { fields: [['Content-Type', 'application/xml'], ['Content-Type', 'text/html'], ['Content-Disposition', 'inline']] },
	'/api/pinned': { fields: [['Strict-Transport-Security', 'max-age=999; includeSubDomains']] },
	'/api/files.avatar/pinned': { fields: [['Content-Type', 'image/png'], ['Strict-Transport-Security', 'max-age=999; includeSubDomains']] },
}

function rawAnswer(path: string): string {
	const answer = APP_ANSWERS[path] ?? { fields: [] }
	const fields = [...answer.fields, ['Content-Length', '2'], ['Connection', 'close']].map(([name, value]) => `${name}: ${value}\r\n`)
	return `${answer.informational ?? ''}HTTP/1.1 ${answer.status ?? '200 OK'}\r\n${fields.join('')}\r\nok`
}

function headerBlock(block: string): { status: number; headers: Headers } {
	const [statusLine = '', ...lines] = block.split('\r\n')
	const headers = new Headers()
	for (const line of lines) {
		const separator = line.indexOf(':')
		headers.append(line.slice(0, separator), line.slice(separator + 1).trim())
	}
	return { status: Number(statusLine.split(' ')[1]), headers }
}

function freePort(): number {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
	const port = listener.port
	listener.stop(true)
	return port
}

/** One HTTP/1.1 request on a raw socket, so no client library rewrites `Connection`. */
async function rawRequest(
	port: number,
	headers: Record<string, string>,
	path = '/api/me',
	host = '127.0.0.1',
): Promise<{ status: number; headers: Headers; informational: { status: number; headers: Headers }[]; contentTypes: string[] }> {
	const lines = [`GET ${path} HTTP/1.1`, `Host: ${host}`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), '', '']
	let response = ''
	await new Promise<void>((resolve, reject) => {
		Bun.connect({
			hostname: '127.0.0.1',
			port,
			socket: {
				open(socket) {
					socket.write(lines.join('\r\n'))
				},
				data(_socket, chunk) {
					response += new TextDecoder().decode(chunk)
				},
				close() {
					resolve()
				},
				error(_socket, error) {
					reject(error)
				},
			},
		}).catch(reject)
	})
	const informational: { status: number; headers: Headers }[] = []
	for (const block of response.split('\r\n\r\n')) {
		const answer = headerBlock(block)
		if (answer.status >= 200) {
			// `Headers` joins a repeated field, so the raw lines say how many `Content-Type` fields arrived.
			const contentTypes = block.split('\r\n').filter((line) => line.toLowerCase().startsWith('content-type:'))
			return { ...answer, informational, contentTypes }
		}
		informational.push(answer)
	}
	throw new Error('no final answer')
}

describe.skipIf(CADDY === '')('the generated chain in a running Caddy', () => {
	const seenByAuth: Headers[] = []
	const seenByApp: Headers[] = []
	const auth = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			seenByAuth.push(request.headers)
			const uri = request.headers.get('X-Forwarded-Uri') ?? ''
			const endpoint = uri.startsWith('/api/files.avatar/')
				? DOWNLOAD_ENDPOINT
				: uri.startsWith('/api/catalog.')
				? CACHED_ENDPOINT
				: uri.startsWith('/feeds/')
				? FEED_ENDPOINT
				: ENDPOINT
			return new Response(null, {
				status: 200,
				headers: { 'X-Fabrika-Token': 'proxy-token', 'X-Request-Id': 'proxy-request', 'X-Fabrika-Endpoint': endpoint },
			})
		},
	})
	// A raw socket, because an HTTP library would neither send a 1xx nor repeat a field.
	const app = Bun.listen<{ received: string }>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(socket) {
				socket.data = { received: '' }
			},
			data(socket, chunk) {
				socket.data.received += new TextDecoder().decode(chunk)
				if (!socket.data.received.includes('\r\n\r\n')) return
				const [requestLine = '', ...lines] = (socket.data.received.split('\r\n\r\n')[0] ?? '').split('\r\n')
				seenByApp.push(headerBlock(['HTTP/1.1 0', ...lines].join('\r\n')).headers)
				socket.end(rawAnswer(requestLine.split(' ')[1] ?? '/'))
			},
		},
	})
	const port = freePort()
	const contract: ContractProxyApp = {
		id: 'notes@prod',
		hosts: ['127.0.0.1'],
		upstream: `127.0.0.1:${app.port}`,
		scheme: 'https',
		endpoints: [DOWNLOAD, CACHED, FEED],
		reservedPrefixes: [],
		snapshot: `sha256:${'0'.repeat(64)}`,
		csp: { ...NO_CSP_ORIGINS, connectSrc: ['https://api.maps.example'] },
		operationsOrigin: 'https://operations.example.com',
	}
	// An application whose upstream nothing listens on: Caddy's own 502 is the answer.
	const unreachable: ContractProxyApp = { ...contract, id: 'down@prod', hosts: ['down.example'], upstream: `127.0.0.1:${freePort()}` }
	// The same application served over http, as the local stack serves it.
	const plain: ContractProxyApp = { ...contract, id: 'plain@prod', hosts: ['plain.example'], scheme: 'http' }
	// A dev sandbox, which the Box router routes by the Host the proxy sets.
	const sandbox: ContractProxyApp = {
		...contract,
		id: 'dev:notes:01934f6e-7b1a-7c3d-8e4f-0123456789ab',
		audience: 'notes@dev',
		hosts: ['sandbox.example'],
		upstreamHost: '3000-sbx',
	}
	// The same application taken offline (`apps.environments.suspend`): its own upstream, which must never be dialled.
	const suspended: ContractProxyApp = { ...contract, id: 'off@prod', hosts: ['off.example'], suspended: true }
	const dir = mkdtempSync(join(tmpdir(), 'fabrika-caddy-'))
	let caddy: ReturnType<typeof Bun.spawn> | undefined

	beforeAll(async () => {
		const config = buildCaddyConfig({ apps: [contract, unreachable, plain, sandbox, suspended] }, {
			authUpstream: `127.0.0.1:${auth.port}`,
			listen: [`127.0.0.1:${port}`],
			healthListen: [`127.0.0.1:${freePort()}`],
		})
		writeFileSync(join(dir, 'caddy.json'), JSON.stringify(config))
		caddy = Bun.spawn([CADDY, 'run', '--config', join(dir, 'caddy.json')], {
			env: {
				...process.env,
				HOME: dir,
				XDG_DATA_HOME: dir,
				XDG_CONFIG_HOME: dir,
				[proxySecretVariable('notes@prod')]: SECRET,
				[proxySecretVariable('plain@prod')]: SECRET,
				[proxySecretVariable(sandbox.id)]: SECRET,
			},
			stdout: 'ignore',
			stderr: 'pipe',
		})
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				await rawRequest(port, { Connection: 'close' })
				break
			} catch {
				await Bun.sleep(50)
			}
		}
		seenByAuth.length = 0
		seenByApp.length = 0
	}, 15_000)

	afterAll(() => {
		caddy?.kill()
		void auth.stop(true)
		app.stop(true)
		rmSync(dir, { recursive: true, force: true })
	})

	test('a client cannot assert a hop header; the proxy sets the client address, the decision and the secret', async () => {
		const { status } = await rawRequest(port, {
			Connection: 'close',
			'X-Fabrika-Token': 'forged',
			'X-Fabrika-Client-Ip': '203.0.113.9',
			'X-Fabrika-Endpoint': 'forged@sha256:0',
			'X-Fabrika-Delegation': 'forged',
			'X-Fabrika-Proxy-Secret': 'forged',
			'X-Request-Id': 'forged',
			'X-Forwarded-For': '203.0.113.9',
		})
		expect(status).toBe(200)
		const [atAuth] = seenByAuth.splice(0)
		const [atApp] = seenByApp.splice(0)
		expect(atAuth?.get('X-Fabrika-Client-Ip')).toBe('127.0.0.1')
		expect(atAuth?.get('X-Fabrika-Endpoint')).toBeNull()
		expect(atAuth?.get('X-Fabrika-Proxy-Secret')).toBeNull()
		expect(atApp?.get('X-Fabrika-Client-Ip')).toBe('127.0.0.1')
		expect(atApp?.get('X-Fabrika-Token')).toBe('proxy-token')
		expect(atApp?.get('X-Fabrika-Endpoint')).toBe(ENDPOINT)
		expect(atApp?.get('X-Fabrika-Delegation')).toBeNull()
		expect(atApp?.get('X-Request-Id')).toBe('proxy-request')
		expect(atApp?.get('X-Fabrika-Proxy-Secret')).toBe(SECRET)
	})

	test("a sandbox's upstream reads its upstreamHost as Host in place of the client's; any other app reads the client's", async () => {
		expect((await rawRequest(port, { Connection: 'close' }, '/api/me', 'sandbox.example')).status).toBe(200)
		const [atSandbox] = seenByApp.splice(0)
		expect(atSandbox?.get('Host')).toBe('3000-sbx')
		expect(atSandbox?.get('X-Fabrika-Proxy-Secret')).toBe(SECRET)
		// The Box router refuses a request carrying it on a `project`-access port.
		expect(atSandbox?.get('X-Forwarded-For')).toBeNull()
		expect(seenByAuth.splice(0)[0]?.get('X-Forwarded-Host')).toBe('sandbox.example')

		expect((await rawRequest(port, { Connection: 'close' })).status).toBe(200)
		const [atApp] = seenByApp.splice(0)
		expect(atApp?.get('Host')).toBe('127.0.0.1')
		expect(atApp?.get('X-Forwarded-For')).toBe('127.0.0.1')
		seenByAuth.length = 0
	})

	test("a suspended environment's host answers 503, the page to a navigation, and reaches neither service", async () => {
		const answer = await rawRequest(port, { Connection: 'close' }, '/api/me', 'off.example')
		expect(answer.status).toBe(503)
		expect(answer.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
		for (const [name, value] of appHeaderPolicy(suspended)) expect(answer.headers.get(name)).toBe(value)
		const page = await rawRequest(port, { Connection: 'close', 'Sec-Fetch-Mode': 'navigate' }, '/', 'off.example')
		expect(page.status).toBe(503)
		expect(page.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		expect(seenByAuth).toHaveLength(0)
		expect(seenByApp).toHaveLength(0)
	})

	test('a Connection header naming an asserted header is a 400 that reaches neither service', async () => {
		for (const nominated of ['X-Fabrika-Client-Ip', 'x-fabrika-token', 'X-Fabrika-Endpoint', 'X-Fabrika-Proxy-Secret', 'X-Request-Id']) {
			expect((await rawRequest(port, { Connection: `close, ${nominated}` })).status).toBe(400)
		}
		expect(seenByAuth).toHaveLength(0)
		expect(seenByApp).toHaveLength(0)
	})

	test('an ordinary Connection header still passes', async () => {
		expect((await rawRequest(port, { Connection: 'close' })).status).toBe(200)
		expect(seenByApp.splice(0)[0]?.get('X-Fabrika-Client-Ip')).toBe('127.0.0.1')
	})

	test('an app that sends a weaker policy still answers the proxy policy, once per header', async () => {
		const answer = await rawRequest(port, { Connection: 'close' })
		expect(answer.status).toBe(200)
		for (const [name, value] of headerPolicy(contract.csp, 'https://operations.example.com')) {
			expect(answer.headers.get(name)).toBe(value)
		}
		expect(answer.headers.get('Content-Security-Policy')).toContain("connect-src 'self' https://operations.example.com https://api.maps.example;")
		// A header outside the policy is the application's.
		expect(answer.headers.get('X-App')).toBe('kept')
	})

	test('a Connection refusal carries the policy as well', async () => {
		const answer = await rawRequest(port, { Connection: 'close, X-Fabrika-Token' })
		expect(answer.status).toBe(400)
		expect(answer.headers.get('Permissions-Policy')).toContain('camera=()')
	})

	test("a cacheable row's 200 carries its lifetime in place of no-store, and its error stays no-store", async () => {
		const close = { Connection: 'close' }
		expect((await rawRequest(port, close, '/api/catalog.products')).headers.get('Cache-Control')).toBe('public, max-age=60')
		const missing = await rawRequest(port, close, '/api/catalog.missing')
		expect(missing.status).toBe(404)
		expect(missing.headers.get('Cache-Control')).toBe('no-store')
		expect((await rawRequest(port, close)).headers.get('Cache-Control')).toBe('no-store')
	})

	test('a download endpoint gets the file treatment from the proxy, whatever disposition the app chose', async () => {
		const cases: [path: string, disposition: string][] = [
			['/api/files.avatar/page', "attachment; filename*=UTF-8''page.html"],
			['/api/files.avatar/drawing', 'attachment'],
			['/api/files.avatar/photo', "inline; filename*=UTF-8''photo.png"],
			['/api/files.avatar/blob', 'attachment'],
		]
		seenByApp.length = 0
		for (const [path, disposition] of cases) {
			const answer = await rawRequest(port, { Connection: 'close' }, path)
			expect(answer.status).toBe(200)
			expect(answer.headers.get('Content-Disposition')).toBe(disposition)
			for (const [name, value] of FILE_TREATMENT) {
				expect(answer.headers.get(name)).toBe(value)
			}
			expect(answer.headers.get('Permissions-Policy')).toBeNull()
		}
		expect(seenByApp.splice(0).map((headers) => headers.get('X-Fabrika-Proxy-Secret'))).toEqual([SECRET, SECRET, SECRET, SECRET])
	})

	test('an inline-file row shows an XML document; HTML, SVG, XHTML and a repeated type stay attachments, and XML on a download', async () => {
		const cases: [path: string, disposition: string][] = [
			['/feeds/rss', "inline; filename*=UTF-8''feed.xml"],
			['/feeds/sitemap', 'inline'],
			['/feeds/photo', 'inline'],
			['/feeds/page', 'attachment'],
			['/feeds/drawing', 'attachment'],
			['/feeds/xhtml', 'attachment'],
			['/feeds/mixed', 'attachment'],
			['/api/files.avatar/xml', 'attachment'],
		]
		for (const [path, disposition] of cases) {
			const answer = await rawRequest(port, { Connection: 'close' }, path)
			expect(answer.status).toBe(200)
			expect(answer.headers.get('Content-Disposition')).toBe(disposition)
			for (const [name, value] of FILE_TREATMENT) {
				expect(answer.headers.get(name)).toBe(value)
			}
		}
	})

	test('the reporting headers an application sends never reach the client, on an answer or a download', async () => {
		for (const path of ['/api/me', '/api/files.avatar/page']) {
			const answer = await rawRequest(port, { Connection: 'close' }, path)
			expect(answer.status).toBe(200)
			for (const [name] of REPORTING) {
				expect(answer.headers.get(name)).toBeNull()
			}
		}
	})

	test('two Content-Type fields, one of them an inert image, are one ambiguous value and an attachment', async () => {
		const answer = await rawRequest(port, { Connection: 'close' }, '/api/files.avatar/mixed')
		expect(answer.status).toBe(200)
		expect(answer.contentTypes).toEqual(['Content-Type: image/png,text/html'])
		expect(answer.headers.get('Content-Disposition')).toBe('attachment')
		expect(answer.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
	})

	test('every answer of an https host carries HSTS: an answer, a download, a refusal', async () => {
		const answers = [
			await rawRequest(port, { Connection: 'close' }),
			await rawRequest(port, { Connection: 'close' }, '/api/files.avatar/photo'),
			await rawRequest(port, { Connection: 'close, X-Fabrika-Token' }),
		]
		expect(answers.map((answer) => answer.status)).toEqual([200, 200, 400])
		for (const answer of answers) {
			expect(answer.headers.get('Strict-Transport-Security')).toBe(STRICT_TRANSPORT_SECURITY)
		}
	})

	test("the application's own HSTS is replaced on an https host and dropped on an http one, on an answer and a download", async () => {
		for (const path of ['/api/pinned', '/api/files.avatar/pinned']) {
			const https = await rawRequest(port, { Connection: 'close' }, path)
			expect(https.headers.get('Strict-Transport-Security')).toBe(STRICT_TRANSPORT_SECURITY)
			const http = await rawRequest(port, { Connection: 'close' }, path, 'plain.example')
			expect(http.status).toBe(200)
			expect(http.headers.get('Strict-Transport-Security')).toBeNull()
		}
	})

	test("Caddy's own 502 for an upstream it cannot dial carries the host's policy, or a download's file treatment", async () => {
		const failed = await rawRequest(port, { Connection: 'close' }, '/api/me', 'down.example')
		expect(failed.status).toBe(502)
		for (const [name, value] of appHeaderPolicy(unreachable)) {
			expect(failed.headers.get(name)).toBe(value)
		}
		const download = await rawRequest(port, { Connection: 'close' }, '/api/files.avatar/photo', 'down.example')
		expect(download.status).toBe(502)
		for (const [name, value] of appFileTreatment(unreachable)) {
			expect(download.headers.get(name)).toBe(value)
		}
		expect(download.headers.get('Permissions-Policy')).toBeNull()
	})

	test("an application's 103 Early Hints leaves with no header, so neither its preload nor its policy arrives", async () => {
		for (const path of ['/api/early', '/api/files.avatar/early']) {
			const answer = await rawRequest(port, { Connection: 'close' }, path)
			expect(answer.informational.map((hint) => [hint.status, [...hint.headers.keys()]])).toEqual([[103, []]])
			expect(answer.status).toBe(200)
			expect(answer.headers.get('Link')).toBeNull()
		}
		const page = await rawRequest(port, { Connection: 'close' }, '/api/early')
		expect(page.headers.get('Content-Security-Policy')).toBe(headerPolicy(contract.csp, 'https://operations.example.com')[0]?.[1] ?? '')
	})
})

describe.skipIf(CADDY === '')('an installation entry beside an application in a running Caddy', () => {
	const PROTOCOL = installationRow({
		id: 'admin',
		kind: 'protocol',
		method: '*',
		path: '/admin/*',
		callers: [],
		requirement: null,
		admission: null,
		oauth: null,
	})
	const PROTOCOL_ENDPOINT = `${PROTOCOL.id}@${PROTOCOL.digest}`
	const SERVICE_CSP = "default-src 'self'; form-action https://return.example"
	const MINTED = 'minted.application.token'
	const seenByApp: { host: string | null; headers: Headers }[] = []
	// Every decision is an anonymous allow (an endpoint, no token), except a credentialed `/api/` row, which mints.
	const auth = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			const installation = request.headers.get('X-Forwarded-Host')?.startsWith('iam.') === true
			const webhook = request.headers.get('X-Forwarded-Uri')?.startsWith('/webhooks/') === true
			const credentialed = request.headers.get('X-Forwarded-Uri')?.startsWith('/api/') === true
			return new Response(null, {
				status: 200,
				headers: {
					'X-Request-Id': 'proxy-request',
					'X-Fabrika-Endpoint': installation ? PROTOCOL_ENDPOINT : ENDPOINT,
					...(webhook ? { [FORWARD_AUTHORIZATION_HEADER]: '1' } : {}),
					...(credentialed ? { 'X-Fabrika-Token': MINTED } : {}),
				},
			})
		},
	})
	const upstream = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			seenByApp.push({ host: request.headers.get('Host'), headers: request.headers })
			return new Response('ok', { headers: { 'Content-Security-Policy': SERVICE_CSP, 'Connection': 'close' } })
		},
	})
	const port = freePort()
	const entry: InstallationProxyApp = {
		id: 'propustka',
		hosts: ['iam.example.com'],
		upstream: `127.0.0.1:${upstream.port}`,
		scheme: 'https',
		installation: true,
		endpoints: [PROTOCOL],
		reservedPrefixes: [],
	}
	// The entry the composition names as IAM's session owner. Beside it every installation route carries IAM's secret.
	const owner: InstallationProxyApp = { ...entry, id: 'iam', hosts: ['login.example.com'] }
	const application: ContractProxyApp = {
		id: 'notes@prod',
		hosts: ['notes.example.com'],
		upstream: `127.0.0.1:${upstream.port}`,
		scheme: 'https',
		endpoints: [],
		reservedPrefixes: [],
		snapshot: `sha256:${'0'.repeat(64)}`,
		csp: NO_CSP_ORIGINS,
	}
	const dir = mkdtempSync(join(tmpdir(), 'fabrika-caddy-'))
	let caddy: ReturnType<typeof Bun.spawn> | undefined

	beforeAll(async () => {
		const config = buildCaddyConfig({ apps: [entry, owner, application] }, {
			authUpstream: `127.0.0.1:${auth.port}`,
			listen: [`127.0.0.1:${port}`],
			healthListen: [`127.0.0.1:${freePort()}`],
			iamSessionOwner: { issuer: 'https://login.example.com', upstream: owner.upstream },
		})
		writeFileSync(join(dir, 'caddy.json'), JSON.stringify(config))
		caddy = Bun.spawn([CADDY, 'run', '--config', join(dir, 'caddy.json')], {
			env: {
				...process.env,
				HOME: dir,
				XDG_DATA_HOME: dir,
				XDG_CONFIG_HOME: dir,
				[proxySecretVariable('notes@prod')]: SECRET,
				[IAM_PROXY_SECRET_VARIABLE]: IAM_SECRET,
			},
			stdout: 'ignore',
			stderr: 'pipe',
		})
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				await rawRequest(port, { Connection: 'close' }, '/admin/x', 'iam.example.com')
				break
			} catch {
				await Bun.sleep(50)
			}
		}
		seenByApp.length = 0
	}, 15_000)

	afterAll(() => {
		caddy?.kill()
		void auth.stop(true)
		void upstream.stop(true)
		rmSync(dir, { recursive: true, force: true })
	})

	test("a protocol row reaches the service with its Authorization, the endpoint and IAM's secret, which a gateway relays to IAM", async () => {
		const answer = await rawRequest(port, { Connection: 'close', Authorization: 'Bearer px_provisioning' }, '/admin/apps', 'iam.example.com')
		expect(answer.status).toBe(200)
		const [seen] = seenByApp.splice(0)
		expect(seen?.headers.get('Authorization')).toBe('Bearer px_provisioning')
		expect(seen?.headers.get('X-Fabrika-Endpoint')).toBe(PROTOCOL_ENDPOINT)
		expect(seen?.headers.get('X-Fabrika-Token')).toBeNull()
		expect(seen?.headers.get('X-Fabrika-Proxy-Secret')).toBe(IAM_SECRET)
		expect(seen?.headers.get('X-Fabrika-Client-Ip')).toBe('127.0.0.1')
	})

	test("IAM's session owner gets the installation secret in place of a client's, with the proxy's client address", async () => {
		const forged = { Connection: 'close', 'X-Fabrika-Proxy-Secret': 'forged', 'X-Fabrika-Client-Ip': '203.0.113.9', 'X-Request-Id': 'forged' }
		const answer = await rawRequest(port, forged, '/admin/apps', 'login.example.com')
		expect(answer.status).toBe(200)
		const [seen] = seenByApp.splice(0)
		expect(seen?.headers.get('X-Fabrika-Proxy-Secret')).toBe(IAM_SECRET)
		expect(seen?.headers.get('X-Fabrika-Client-Ip')).toBe('127.0.0.1')
		expect(seen?.headers.get('X-Request-Id')).toBe('proxy-request')
	})

	test("the service's own policy passes through untouched", async () => {
		const answer = await rawRequest(port, { Connection: 'close' }, '/admin/apps', 'iam.example.com')
		seenByApp.splice(0)
		expect(answer.headers.get('Content-Security-Policy')).toBe(SERVICE_CSP)
	})

	test("a webhook the decision forwards keeps the request's own Authorization; the marker never reaches the app", async () => {
		const answer = await rawRequest(port, { Connection: 'close', Authorization: 'Bearer provider-token' }, '/webhooks/billing', 'notes.example.com')
		expect(answer.status).toBe(200)
		const [seen] = seenByApp.splice(0)
		expect(seen?.headers.get('Authorization')).toBe('Bearer provider-token')
		expect(seen?.headers.get(FORWARD_AUTHORIZATION_HEADER)).toBeNull()
		expect(seen?.headers.get('X-Fabrika-Token')).toBeNull()
		expect(answer.headers.get(FORWARD_AUTHORIZATION_HEADER)).toBeNull()
	})

	test("a credentialed row reaches the application with the minted token as its Authorization, never the caller's key", async () => {
		const answer = await rawRequest(port, { Connection: 'close', Authorization: 'Bearer px_key' }, '/api/me', 'notes.example.com')
		expect(answer.status).toBe(200)
		const [seen] = seenByApp.splice(0)
		expect(seen?.headers.get('Authorization')).toBe(`Bearer ${MINTED}`)
		expect(seen?.headers.get('X-Fabrika-Token')).toBe(MINTED)
	})

	test('a credentialed row reached without Authorization, as a session is, gains none', async () => {
		const answer = await rawRequest(port, { Connection: 'close', Cookie: '__Host-px_session=s1' }, '/api/me', 'notes.example.com')
		expect(answer.status).toBe(200)
		const [seen] = seenByApp.splice(0)
		expect(seen?.headers.get('Authorization')).toBeNull()
		expect(seen?.headers.get('X-Fabrika-Token')).toBe(MINTED)
	})

	test("an application's anonymous endpoint loses the Authorization the proxy did not read, and gets the secret", async () => {
		const answer = await rawRequest(port, { Connection: 'close', Authorization: 'Bearer px_key' }, '/healthz', 'notes.example.com')
		expect(answer.status).toBe(200)
		const [seen] = seenByApp.splice(0)
		expect(seen?.headers.get('Authorization')).toBeNull()
		expect(seen?.headers.get('X-Fabrika-Proxy-Secret')).toBe(SECRET)
		expect(answer.headers.get('Content-Security-Policy')).not.toBe(SERVICE_CSP)
	})
})

describe.skipIf(CADDY === '')('behind a trusted balancer in a running Caddy', () => {
	const seen: Headers[] = []
	const auth = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: () => new Response(null, { status: 200, headers: { 'X-Request-Id': 'proxy-request', 'X-Fabrika-Endpoint': ENDPOINT } }),
	})
	const upstream = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			seen.push(request.headers)
			return new Response('ok', { headers: { Connection: 'close' } })
		},
	})
	const port = freePort()
	const iam: InstallationProxyApp = {
		id: 'iam',
		hosts: ['login.example.com'],
		upstream: `127.0.0.1:${upstream.port}`,
		scheme: 'https',
		installation: true,
		endpoints: [
			installationRow({ id: 'admin', kind: 'protocol', method: '*', path: '/admin/*', callers: [], requirement: null, admission: null, oauth: null }),
		],
		reservedPrefixes: [],
	}
	const dir = mkdtempSync(join(tmpdir(), 'fabrika-caddy-'))
	let caddy: ReturnType<typeof Bun.spawn> | undefined

	beforeAll(async () => {
		// The test's own connection comes from 127.0.0.1, which plays the balancer here, as the balancer subnets do on AWS.
		const config = buildCaddyConfig({ apps: [iam] }, {
			authUpstream: `127.0.0.1:${auth.port}`,
			listen: [`127.0.0.1:${port}`],
			healthListen: [`127.0.0.1:${freePort()}`],
			iamSessionOwner: { issuer: 'https://login.example.com', upstream: iam.upstream },
			trustedProxies: ['127.0.0.1/32'],
		})
		writeFileSync(join(dir, 'caddy.json'), JSON.stringify(config))
		caddy = Bun.spawn([CADDY, 'run', '--config', join(dir, 'caddy.json')], {
			env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir, [IAM_PROXY_SECRET_VARIABLE]: IAM_SECRET },
			stdout: 'ignore',
			stderr: 'pipe',
		})
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				await rawRequest(port, { Connection: 'close' }, '/admin/x', 'login.example.com')
				break
			} catch {
				await Bun.sleep(50)
			}
		}
		seen.length = 0
	}, 15_000)

	afterAll(() => {
		caddy?.kill()
		void auth.stop(true)
		void upstream.stop(true)
		rmSync(dir, { recursive: true, force: true })
	})

	test('the client address is the entry the balancer appended, never the prefix a client forged', async () => {
		// A balancer appends the address it saw to whatever `X-Forwarded-For` the client sent.
		const forged = { Connection: 'close', 'X-Forwarded-For': '203.0.113.99, 198.51.100.7', 'X-Fabrika-Client-Ip': '203.0.113.98' }
		expect((await rawRequest(port, forged, '/admin/apps', 'login.example.com')).status).toBe(200)
		const [atIam] = seen.splice(0)
		expect(atIam?.get('X-Fabrika-Client-Ip')).toBe('198.51.100.7')
		expect(atIam?.get('X-Fabrika-Proxy-Secret')).toBe(IAM_SECRET)
	})

	test('a request without a forwarded address is attributed to its peer', async () => {
		expect((await rawRequest(port, { Connection: 'close' }, '/admin/apps', 'login.example.com')).status).toBe(200)
		expect(seen.splice(0)[0]?.get('X-Fabrika-Client-Ip')).toBe('127.0.0.1')
	})
})
