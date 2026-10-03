import type { ProxyManifest } from '@fabrika/proxy-contract'
import { createVerifyService, PROXY_GATE_HEADER, silentLogger } from '@fabrika/proxy-core'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import {
	APP,
	FakeIam,
	HOST,
	ISSUER,
	LOCAL_OAUTH_RESOURCE,
	METADATA_RESOURCES,
	MIXED_GATES,
	OAUTH_GATES,
	OAUTH_RESOURCE,
	RESOURCE,
	RESOURCE_METADATA,
	signResourceToken,
	signUserToken,
} from '../../../proxy-core/src/__tests__/helpers'
import { buildCaddyConfig } from '../caddy'

const caddy = Bun.which('caddy')
const image = process.env['FABRIKA_TEST_CADDY_IMAGE']
const httpTest = caddy !== null || image !== undefined ? test : test.skip

function freePort(): number {
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reserved') })
	const port = server.port
	server.stop(true)
	if (port === undefined) throw new Error('missing listener port')
	return port
}

function rawStatus(port: number, authority: string, requestUri: string): Promise<number> {
	return new Promise((resolve, reject) => {
		let response = ''
		const socket = createConnection({ host: '127.0.0.1', port }, () => {
			socket.write(`GET ${requestUri} HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`)
		})
		socket.setEncoding('utf8')
		socket.on('data', (chunk: string) => {
			response += chunk
		})
		socket.on('error', reject)
		socket.on('end', () => {
			const status = Number(response.split(' ')[1])
			if (!Number.isInteger(status)) reject(new Error('missing HTTP status'))
			else resolve(status)
		})
		socket.setTimeout(5000, () => {
			socket.destroy(new Error('raw HTTP request timed out'))
		})
	})
}

httpTest('real Caddy publishes metadata and preserves OAuth challenges/status, stripping upstream credentials', async () => {
	const directory = await mkdtemp('/tmp/opencode/proxy-oauth-')
	let upstreamCalls = 0
	let seen: Headers | undefined
	const upstream = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (request) => {
			upstreamCalls++
			seen = request.headers
			return new Response('upstream')
		},
	})
	const manifest: ProxyManifest = {
		apps: [
			{
				id: APP,
				hosts: [HOST, 'alias.example.com'],
				upstream: `127.0.0.1:${upstream.port}`,
				scheme: 'https',
				gates: MIXED_GATES,
				oauthResources: METADATA_RESOURCES,
			},
			{
				id: 'native-control',
				hosts: ['control.example.com', 'control.fabrika.localhost'],
				upstream: `127.0.0.1:${upstream.port}`,
				scheme: 'https',
				gates: { rules: [{ kind: 'public', path: '/auth/native' }, { kind: 'human', path: '/*' }] },
			},
			{
				id: 'local-app',
				hosts: ['app.fabrika.localhost'],
				upstream: `127.0.0.1:${upstream.port}`,
				scheme: 'http',
				gates: { rules: [{ kind: 'oauth', path: '/*', resource: LOCAL_OAUTH_RESOURCE.resource, scopes: ['mcp:read'] }] },
				oauthResources: [LOCAL_OAUTH_RESOURCE],
			},
		],
	}
	const nativeToken = await signUserToken()
	let iam = new FakeIam({
		mintFromKey: { ok: true, token: nativeToken, expiresAt: Math.floor(Date.now() / 1000) + 300 },
		mintToken: { ok: true, token: nativeToken, expiresAt: Math.floor(Date.now() / 1000) + 300 },
	})
	let verify = createVerifyService({ manifest, iam, issuer: ISSUER, logger: silentLogger })
	let authHeaders: Headers | undefined
	const auth = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (request) => {
			authHeaders = request.headers
			return verify(request)
		},
	})
	const publicPort = freePort()
	const healthPort = freePort()
	const configPath = `${directory}/caddy.json`
	await Bun.write(
		configPath,
		JSON.stringify(buildCaddyConfig(manifest, {
			authUpstream: `127.0.0.1:${auth.port}`,
			listen: [`127.0.0.1:${publicPort}`],
			healthListen: [`127.0.0.1:${healthPort}`],
			trustedProxies: ['127.0.0.1/32'],
		})),
	)
	const containerName = `fabrika-proxy-oauth-${crypto.randomUUID()}`
	const command = caddy !== null
		? [caddy, 'run', '--config', configPath]
		: [
			'docker',
			'run',
			'--pull=never',
			'--rm',
			'--name',
			containerName,
			'--network=host',
			'-v',
			`${directory}:/config:ro`,
			image ?? '',
			'caddy',
			'run',
			'--config',
			'/config/caddy.json',
		]
	const process = Bun.spawn(command, { stdout: Bun.file(`${directory}/stdout.log`), stderr: Bun.file(`${directory}/stderr.log`) })
	try {
		let ready = false
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				ready = (await fetch(`http://127.0.0.1:${healthPort}/healthz`)).status === 200
			} catch {}
			if (ready) break
			await Bun.sleep(50)
		}
		if (!ready) throw new Error(`Caddy did not start: ${await Bun.file(`${directory}/stderr.log`).text()}`)
		expect((await fetch(`http://127.0.0.1:${healthPort}/healthz`)).headers.get(PROXY_GATE_HEADER)).toBeNull()
		const request = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
			fetch(`http://127.0.0.1:${publicPort}${path}`, {
				method,
				headers: { Host: HOST, ...headers },
				redirect: 'manual',
			})
		const metadata = await request(new URL(RESOURCE_METADATA).pathname, { 'X-Forwarded-Host': 'evil.example.com' })
		expect(metadata.status).toBe(200)
		expect(metadata.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(metadata.headers.get('X-Fabrika-Token')).toBeNull()
		expect(await metadata.json()).toEqual({
			resource: RESOURCE,
			authorization_servers: [ISSUER],
			scopes_supported: ['mcp:read', 'mcp:write'],
			bearer_methods_supported: ['header'],
		})
		expect(upstreamCalls).toBe(0)
		const metadataPath = new URL(RESOURCE_METADATA).pathname
		for (const authority of [HOST, `${HOST}:443`, `${HOST}:00443`, HOST.toUpperCase(), `${HOST}:8443`, `${HOST}:08443`, `${HOST}:9443`]) {
			const response = await request(`${metadataPath}?query=1`, {
				Host: authority,
				'X-Forwarded-Host': 'evil.example.com',
				[PROXY_GATE_HEADER]: 'oauth',
			})
			expect(response.status).toBe(200)
			const port = new URL(`https://${authority}`).port
			expect(await response.json()).toHaveProperty('resource', `https://${HOST}${port === '' ? '' : `:${port}`}/mcp`)
			expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
			expect(response.headers.get('X-Fabrika-Token')).toBeNull()
			expect(authHeaders?.get(PROXY_GATE_HEADER)).toBeNull()
		}
		for (const authority of ['app.fabrika.localhost', 'APP.FABRIKA.LOCALHOST:80', 'app.fabrika.localhost:00080']) {
			expect((await request(metadataPath, { Host: authority })).status).toBe(200)
		}
		for (const authority of [`${HOST}:80`, `${HOST}:10443`]) {
			const response = await request(metadataPath, { Host: authority, 'X-Forwarded-Host': HOST })
			expect(response.status).toBe(401)
			expect(response.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`)
		}
		const head = await request(`${metadataPath}?query=1`, {}, 'HEAD')
		expect(head.status).toBe(200)
		expect(await head.text()).toBe('')
		for (
			const variant of [
				metadataPath.toUpperCase(),
				metadataPath.replace('mcp', '%6dcp'),
				metadataPath.replace('mcp', '%6Dcp'),
				metadataPath.replace('/mcp', '%2Fmcp'),
				metadataPath.replace('/mcp', '//mcp'),
				`${metadataPath}/`,
				'/.well-known/oauth-protected-resource/unknown',
				'/.well-known/oauth-protected-resource/escaped',
			]
		) {
			const response = await request(variant)
			expect(response.status).toBe(401)
			expect(response.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`)
		}
		for (
			const variant of [
				`${metadataPath}/.`,
				`${metadataPath}/%2e`,
				metadataPath.replace('/mcp', '/nested/../mcp'),
				metadataPath.replace('/mcp', '/nested/%2e%2e/mcp'),
			]
		) {
			expect(await rawStatus(publicPort, HOST, variant)).toBe(401)
		}
		const escaped = await request('/.well-known/oauth-protected-resource/%65scaped')
		expect(escaped.status).toBe(200)
		expect(await escaped.json()).toHaveProperty('resource', `https://${HOST}/escaped`)
		expect(upstreamCalls).toBe(0)
		expect(iam.jwksCalls + iam.mintFromKeyCalls + iam.mintTokenCalls).toBe(0)
		const alias = await request(new URL(RESOURCE_METADATA).pathname, { Host: 'alias.example.com', 'X-Forwarded-Host': HOST })
		expect(alias.status).toBe(401)
		const metadataPost = await request(new URL(RESOURCE_METADATA).pathname, {}, 'POST')
		expect(metadataPost.status).toBe(405)
		const missing = await request('/mcp?access_token=px_query', {
			Cookie: '__Host-px_session=session',
			'X-Api-Key': 'px_native',
			[PROXY_GATE_HEADER]: 'public',
		})
		expect(missing.status).toBe(401)
		expect(missing.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(missing.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`)
		expect(missing.headers.get('location')).toBeNull()
		const bad = await request('/mcp', { Authorization: 'Bearer px_native' })
		expect(bad.status).toBe(401)
		expect(bad.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}", error="invalid_token"`)
		for (
			const token of [
				await signUserToken(),
				await signResourceToken({ app: 'other-app' }),
				await signResourceToken({ audience: 'https://other.example.com/mcp' }),
				await signResourceToken({ typ: null }),
				await signResourceToken({ typ: 'JWT' }),
			]
		) {
			const invalid = await request('/mcp', { Authorization: `Bearer ${token}` })
			expect(invalid.status).toBe(401)
			expect(invalid.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}", error="invalid_token"`)
		}
		const insufficient = await request('/mcp', { Authorization: `Bearer ${await signResourceToken({ scopes: ['mcp:write'] })}` })
		expect(insufficient.status).toBe(403)
		expect(insufficient.headers.get('WWW-Authenticate')).toBe(
			`Bearer resource_metadata="${RESOURCE_METADATA}", error="insufficient_scope", scope="mcp:read"`,
		)
		expect(upstreamCalls).toBe(0)
		const token = await signResourceToken()
		const allowed = await request('/mcp', {
			Authorization: `Bearer ${token}`,
			Cookie: '__Host-px_session=secret; app-cookie=kept',
			'X-Fabrika-Token': 'forged',
			[PROXY_GATE_HEADER]: 'public',
			'X-Forwarded-Host': 'evil.example.com',
		})
		expect(allowed.status).toBe(200)
		expect(seen?.get('X-Fabrika-Token')).toBe(token)
		expect(seen?.get('Authorization')).toBeNull()
		expect(seen?.get('Cookie')).toBe('app-cookie=kept')
		expect(seen?.get(PROXY_GATE_HEADER)).toBeNull()
		expect(authHeaders?.get(PROXY_GATE_HEADER)).toBeNull()
		expect(upstreamCalls).toBe(1)
		const native = await request('/auth/native', {
			Host: 'control.example.com',
			Authorization: 'Bearer native-control-key',
			Cookie: '__Host-px_session=secret; native-cookie=kept',
		})
		expect(native.status).toBe(200)
		expect(seen?.get('Authorization')).toBe('Bearer native-control-key')
		expect(seen?.get('X-Fabrika-Token')).toBeNull()
		expect(seen?.get('Cookie')).toBe('native-cookie=kept')
		const registeredReturnUrl = 'https://control.fabrika.localhost:18080/review?tab=delivery'
		const loginRequired = await request('/review?tab=delivery', {
			Host: 'control.fabrika.localhost:18080',
			'X-Forwarded-Host': 'evil.example.com:9999',
		})
		expect(loginRequired.status).toBe(302)
		expect(loginRequired.headers.get(PROXY_GATE_HEADER)).toBeNull()
		const location = loginRequired.headers.get('location')
		if (location === null) throw new Error('missing native login redirect')
		const login = new URL(location)
		expect(login.origin).toBe(ISSUER)
		expect(login.pathname).toBe('/auth/login')
		expect(login.searchParams.get('app')).toBe('native-control')
		expect(login.searchParams.get('redirect')).toBe(registeredReturnUrl)
		expect(upstreamCalls).toBe(2)
		const cases = [
			{ path: '/public', authorization: 'Basic app-key', injected: null },
			{ path: '/overlap-public', authorization: `Bearer ${token}`, injected: null },
			{ path: '/fallback', authorization: null, injected: null },
			{ path: '/service', authorization: 'Bearer px_native', injected: nativeToken },
			{ path: '/overlap-service', authorization: 'Bearer px_native', injected: nativeToken },
			{ path: '/fallback', authorization: 'Bearer px_native', injected: nativeToken },
			{ path: '/human', authorization: 'Basic app-key', injected: nativeToken },
			{ path: '/overlap-human', authorization: `Bearer ${token}`, injected: nativeToken },
			{ path: '/oauth', authorization: `Bearer ${token}`, injected: token },
		]
		for (const item of cases) {
			const headers: Record<string, string> = {
				[PROXY_GATE_HEADER]: item.path === '/oauth' ? 'public' : 'oauth',
				'X-Fabrika-Token': 'forged',
				'X-Request-Id': 'caller-id',
				Cookie: '__Host-px_session=session; app-cookie=kept',
			}
			if (item.authorization !== null) headers['Authorization'] = item.authorization
			expect((await request(item.path, headers)).status).toBe(200)
			expect(seen?.get('Authorization')).toBe(item.path === '/oauth' ? null : item.authorization)
			expect(seen?.get('X-Fabrika-Token')).toBe(item.injected)
			expect(seen?.get(PROXY_GATE_HEADER)).toBeNull()
			expect(authHeaders?.get(PROXY_GATE_HEADER)).toBeNull()
			expect(seen?.get('Cookie')).toBe('app-cookie=kept')
			expect(seen?.get('X-Request-Id')).not.toBe('caller-id')
			expect(seen?.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/)
		}
		expect(upstreamCalls).toBe(2 + cases.length)
		iam = new FakeIam({ jwksUnreachable: true })
		verify = createVerifyService({ manifest, iam, issuer: ISSUER, logger: silentLogger })
		const unavailable = await request('/mcp', { Authorization: `Bearer ${token}` })
		expect(unavailable.status).toBe(503)
		expect(unavailable.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(unavailable.headers.get('WWW-Authenticate')).toBeNull()
		expect(upstreamCalls).toBe(2 + cases.length)
	} finally {
		if (caddy === null) {
			await Bun.spawn(['docker', 'stop', '-t', '1', containerName], { stdout: 'ignore', stderr: 'ignore' }).exited
		}
		process.kill()
		await process.exited
		auth.stop(true)
		upstream.stop(true)
		await rm(directory, { recursive: true, force: true })
	}
}, 15000)
