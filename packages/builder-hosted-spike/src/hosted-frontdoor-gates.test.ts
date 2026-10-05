import { type AccessTokenParams, type AppGates, PROXY_TOKEN_HEADER, SESSION_COOKIE } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createCloudflareProxyHandler } from '../../provider-cloudflare/src/proxy-worker'
import { encodeProxyManifestJson, parseProxyManifestJson } from '../../proxy-contract/src/index'
import { createVerifyService, type IamGateway, silentLogger, TokenVerifier } from '../../proxy-core/src/index'
import { createAccessTokenFixture } from './testing/access-tokens'
import { compileZeropsTrustedManifest } from './trusted-compiler'
import { trustedCompilerFixture } from './trusted-compiler.test'

for (const provider of ['cloudflare', 'zerops'] satisfies ('cloudflare' | 'zerops')[]) {
	test(`compiled ${provider} frontdoor gates independently verify app-scoped JWTs and retain human session fallback`, async () => {
		const h = await trustedCompilerFixture(provider)
		const directory = await mkdtemp('/tmp/opencode/hosted-frontdoor-gates-')
		try {
			const compiled = await h.compiler.compile(h.input)
			let manifestJson: string
			if (provider === 'cloudflare') {
				const config = compiled.compiledFiles.find(file => file.path === 'fabrika.config.ts')
				if (!config) throw new Error('Compiled application configuration missing')
				await symlink(join(import.meta.dir, '../node_modules'), join(directory, 'node_modules'))
				await writeFile(join(directory, 'fabrika.config.ts'), config.content)
				await writeFile(
					join(directory, 'proxy-manifest.ts'),
					`import config from './fabrika.config'
import { Worker } from '@fabrika/provider-cloudflare'
const proxy = config.resources({ env: 'preview' })
if (!(proxy instanceof Worker)) throw new Error('Compiled proxy missing')
const manifest = proxy.options.vars?.FABRIKA_PROXY_MANIFEST_JSON
if (typeof manifest !== 'string') throw new Error('Compiled proxy manifest missing')
const trusted = proxy.options.bindings?.APP
if (!(trusted instanceof Worker) || trusted.options.workers_dev !== false || trusted.options.preview_urls !== false
	|| (trusted.options.routes?.length ?? 0) !== 0) throw new Error('Trusted runtime has a public route')
console.log(manifest)
`,
				)
				const witness = Bun.spawn([process.execPath, 'proxy-manifest.ts'], { cwd: directory, env: {}, stdout: 'pipe', stderr: 'pipe' })
				const [exit, output, errors] = await Promise.all([witness.exited, new Response(witness.stdout).text(), new Response(witness.stderr).text()])
				if (exit !== 0) throw new Error(`Compiled proxy manifest witness failed: ${errors}`)
				manifestJson = output.trim()
			} else {
				if (!h.zeropsAuthority) throw new Error('Zerops allocation authority missing')
				const allocation = await h.zeropsAuthority.resolveZeropsAllocation(h.registration.binding, h.revision, h.input.signal)
				const manifest = compileZeropsTrustedManifest(h.registration, allocation, compiled.compiledFiles)
				if (!manifest.target.proxy) throw new Error('Compiled trusted proxy missing')
				manifestJson = encodeProxyManifestJson({
					apps: [{
						id: h.registration.binding.application.appId,
						hosts: [h.registration.deployment.publicHost],
						upstream: manifest.target.proxy.upstream,
						scheme: 'https',
						gates: manifest.target.proxy.gates,
					}],
				})
			}
			const manifest = parseProxyManifestJson(manifestJson)
			const app = manifest?.apps[0]
			if (!manifest || !app) throw new Error('Compiled proxy manifest invalid')
			const expectedGates: AppGates = {
				rules: provider === 'zerops'
					? [{ path: '/data', kind: 'public' }, { path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }]
					: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }],
			}
			expect(app.gates.rules).toEqual(expectedGates.rules)
			const tokens = await createAccessTokenFixture()
			const foreignTokens = await createAccessTokenFixture()
			const now = Math.floor(Date.now() / 1000)
			const claims: AccessTokenParams = {
				iss: h.registration.deployment.iamIssuer,
				app: app.id,
				subject: 'employee',
				type: 'user',
				label: 'Employee',
				permissions: [{ action: 'records.read', scope: { type: 'dataset', value: 'approved-dataset' }, source: 'grant' }],
				issuedAt: now,
				expiresAt: now + 300,
				authentication: { kind: 'session', sessionId: 'hosted-session' },
			}
			const humanToken = await tokens.sign(claims)
			let sessionMints = 0
			let keyMints = 0
			let jwksReads = 0
			const iam: IamGateway = {
				async getJwks() {
					jwksReads++
					return tokens.jwks
				},
				async mintToken(input) {
					sessionMints++
					expect(input.app).toBe(app.id)
					expect(input.session).toBe('hosted-session')
					return { ok: true, token: humanToken, expiresAt: now + 300 }
				},
				async mintFromKey() {
					keyMints++
					return { ok: false, reason: 'invalid_key' }
				},
				async exchangeAuthCode() {
					throw new Error('JWT forwarding cannot exchange an authentication code')
				},
			}
			const upstreamRequests: Request[] = []
			const proxy = provider === 'cloudflare'
				? createCloudflareProxyHandler({
					IAM: iam,
					FABRIKA_IAM_ISSUER: claims.iss,
					FABRIKA_PROXY_MANIFEST_JSON: manifestJson,
					APP: {
						async fetch(request: Request) {
							upstreamRequests.push(request)
							return new Response('trusted-upstream')
						},
					},
				}, silentLogger)
				: createVerifyService({ manifest, iam, issuer: claims.iss, logger: silentLogger })
			const call = async (headers: Headers, path = '/') => {
				const previousRequests = upstreamRequests.length
				if (provider === 'zerops') {
					headers.set('x-forwarded-host', h.registration.deployment.publicHost)
					headers.set('x-forwarded-method', 'GET')
					headers.set('x-forwarded-uri', path)
				}
				const response = await proxy(
					new Request(
						provider === 'cloudflare'
							? `https://${h.registration.deployment.publicHost}${path}`
							: `http://proxy.internal/verify?app=${app.id}`,
						{ headers },
					),
				)
				const injected = provider === 'cloudflare'
					? upstreamRequests.length > previousRequests ? upstreamRequests.at(-1)?.headers.get(PROXY_TOKEN_HEADER) ?? null : null
					: response.headers.get(PROXY_TOKEN_HEADER)
				return { response, injected }
			}
			for (const type of ['user', 'service'] satisfies AccessTokenParams['type'][]) {
				const signedClaims: AccessTokenParams = {
					...claims,
					type,
					authentication: type === 'user' ? claims.authentication : { kind: 'credential', credentialId: 'hosted-service-credential' },
				}
				const signed = await tokens.sign(signedClaims)
				const admitted = await call(new Headers({ authorization: `Bearer ${signed}`, [PROXY_TOKEN_HEADER]: 'caller-spoofed-token' }))
				expect(admitted.response.status).toBe(provider === 'cloudflare' ? 200 : 204)
				expect(admitted.injected).toBe(signed)
				const verifier = new TokenVerifier(async () => tokens.jwks, claims.iss, () => now)
				const verified = await verifier.verify(admitted.injected ?? '', app.id)
				if (!verified.ok) throw new Error('Proxy-injected token failed independent verification')
				expect(verified.claims.app).toBe(app.id)
				expect(verified.claims.ptype).toBe(type)
				expect(verified.claims.perms).toEqual(claims.permissions)
				expect(verified.claims.authentication).toEqual(signedClaims.authentication)
			}
			expect(sessionMints).toBe(0)
			expect(keyMints).toBe(0)
			expect(jwksReads).toBe(1)
			for (
				const signed of [
					await tokens.sign({ ...claims, app: 'another-app' }),
					await tokens.sign({ ...claims, iss: 'https://another-issuer.example.com' }),
					await tokens.sign({ ...claims, issuedAt: now - 600, expiresAt: now - 300 }),
					await foreignTokens.sign(claims),
					'forged',
				]
			) {
				const refused = await call(
					new Headers({ authorization: `Bearer ${signed}`, cookie: `${SESSION_COOKIE}=hosted-session`, [PROXY_TOKEN_HEADER]: humanToken }),
				)
				expect(refused.response.status).toBe(401)
				expect(refused.injected).toBeNull()
			}
			expect(sessionMints).toBe(0)
			expect(keyMints).toBe(0)
			const absent = await call(new Headers({ 'sec-fetch-mode': 'cors', [PROXY_TOKEN_HEADER]: humanToken }))
			expect(absent.response.status).toBe(401)
			expect(absent.injected).toBeNull()
			const human = await call(new Headers({ cookie: `${SESSION_COOKIE}=hosted-session` }))
			expect(human.response.status).toBe(provider === 'cloudflare' ? 200 : 204)
			expect(human.injected).toBe(humanToken)
			expect(sessionMints).toBe(1)
			expect(keyMints).toBe(0)
			if (provider === 'zerops') {
				const data = await call(new Headers({ [PROXY_TOKEN_HEADER]: humanToken }), '/data')
				expect(data.response.status).toBe(204)
				expect(data.injected).toBeNull()
				expect(sessionMints).toBe(1)
			}
		} finally {
			await rm(directory, { recursive: true, force: true })
			await h.close()
		}
	})
}
