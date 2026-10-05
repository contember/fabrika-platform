import { parseProxyArtifactProof, parseProxyManifestJson, PROXY_ARTIFACT_MAX_BYTES, PROXY_ARTIFACT_PATH } from '@fabrika/proxy-contract'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
	createZeropsProxyArtifactInspector,
	createZeropsProxyArtifactReadHandler,
	ZEROPS_PROXY_ARTIFACT_INSPECT_PATH,
	type ZeropsProxyArtifactFetch,
	type ZeropsProxyArtifactInspectorOptions,
} from '../../../provider-zerops/src/proxy-artifact-inspector'
import { readCleanProxyBuildCommit } from '../build-hosted'
import { buildCaddyConfig } from '../caddy'
import {
	type BakedProxyArtifact,
	buildHostedCaddyConfigJson,
	buildHostedDefaultCaddyConfigJson,
	createHostedProxyService,
	proxyCaddyConfigSha256,
} from '../hosted-artifact'

const {
	FABRIKA_TEST_CADDY_IMAGE: image,
	FABRIKA_TEST_PROXY_RUNTIME_IMAGE: runtimeImage,
	FABRIKA_TEST_PROXY_DEPENDENCY_CHECKOUT: dependencyCheckout,
} = process.env
const bunAlpineImage = runtimeImage ?? 'oven/bun:1.3.14-alpine'
const httpTest = image === undefined ? test.skip : test
const manifestJson = JSON.stringify({
	apps: [{ id: 'test', hosts: ['app.example.com'], upstream: '127.0.0.1:9998', scheme: 'https', gates: { rules: [{ kind: 'public', path: '/*' }] } }],
})
const buildCommit = 'a'.repeat(40)

function freePort() {
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
	const port = server.port
	server.stop(true)
	if (port === undefined) throw new Error('missing listener port')
	return port
}

async function command(cwd: string, argv: string[], input?: string, extraEnv?: Record<string, string>) {
	const child = Bun.spawn(argv, {
		cwd,
		env: { ...process.env, ...extraEnv },
		stdout: 'pipe',
		stderr: 'pipe',
		stdin: input === undefined ? 'ignore' : new Blob([input]),
	})
	const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	if (exitCode !== 0) throw new Error(`fixture command failed: ${argv[0]} ${stderr}`)
	return stdout.trim()
}

async function fixtureFiles(directory: string, prefix = ''): Promise<string[]> {
	const files: string[] = []
	for (const entry of await readdir(`${directory}/${prefix}`, { withFileTypes: true })) {
		if (entry.name === '.git' || entry.name === 'node_modules') continue
		const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
		if (entry.isDirectory()) files.push(...await fixtureFiles(directory, path))
		else files.push(path)
	}
	return files
}

async function checkoutFixture(directory: string) {
	const root = resolve(import.meta.dir, '../../../..')
	const packages = ['proxy', 'proxy-core', 'proxy-contract', 'auth-core', 'jwks', 'data-core', 'data-contract', 'platform']
	for (const name of packages) {
		await cp(`${root}/packages/${name}/src`, `${directory}/packages/${name}/src`, { recursive: true, filter: path => !path.includes('/__tests__') })
		await cp(`${root}/packages/${name}/package.json`, `${directory}/packages/${name}/package.json`)
	}
	await cp(`${root}/packages/proxy/start.sh`, `${directory}/packages/proxy/start.sh`)
	await Bun.write(
		`${directory}/package.json`,
		JSON.stringify({ name: 'proxy-build-fixture', private: true, type: 'module', workspaces: ['packages/*'] }),
	)
	await Bun.write(`${directory}/.gitignore`, 'node_modules\n')
	if (dependencyCheckout === undefined) {
		await command(directory, ['bun', 'install', '--no-save', '--ignore-scripts'])
	} else {
		await cp(`${dependencyCheckout}/node_modules`, `${directory}/node_modules`, { recursive: true, verbatimSymlinks: true })
		for (const name of packages) {
			if (!existsSync(`${dependencyCheckout}/packages/${name}/node_modules`)) continue
			await cp(`${dependencyCheckout}/packages/${name}/node_modules`, `${directory}/packages/${name}/node_modules`, {
				recursive: true,
				verbatimSymlinks: true,
			})
		}
	}
	await command(directory, ['git', 'init', '-q'])
	await command(directory, ['git', 'add', ...await fixtureFiles(directory)])
	const tree = await command(directory, ['git', 'write-tree'])
	const commit = await command(directory, [
		'git',
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'commit-tree',
		tree,
		'-m',
		'Isolated build fixture',
	])
	await command(directory, ['git', 'update-ref', 'HEAD', commit])
	return commit
}

test('hosted startup refuses missing/changed loaded config and never claims a static hash', async () => {
	const directory = await mkdtemp('/tmp/opencode/proxy-autosave-')
	try {
		const config = buildHostedCaddyConfigJson(manifestJson, { authUpstream: '127.0.0.1:9000' })
		const artifact: BakedProxyArtifact = {
			format: 'fabrika-proxy-artifact-v1',
			state: 'verified',
			manifestJson,
			proxyBuildCommitSha: buildCommit,
			caddyConfigJson: config,
			authPort: 9000,
		}
		let gateCalls = 0
		const service = createHostedProxyService(artifact, () => {
			gateCalls++
			return new Response('allowed')
		}, `${directory}/autosave.json`)
		expect((await service(new Request(`http://loopback${PROXY_ARTIFACT_PATH}`))).status).toBe(503)
		expect((await service(new Request('http://loopback/verify'))).status).toBe(503)
		expect(gateCalls).toBe(0)
		await Bun.write(`${directory}/autosave.json`, config)
		expect((await service(new Request('http://loopback/verify'))).status).toBe(200)
		expect((await service(new Request(`http://loopback${PROXY_ARTIFACT_PATH}?manifest=caller`))).status).toBe(404)
		const manifest = parseProxyManifestJson(manifestJson)
		if (manifest === null) throw new Error('invalid fixture manifest')
		const changed = buildCaddyConfig(manifest, { authUpstream: '127.0.0.1:9000', artifactProof: true })
		changed.admin.disabled = false
		await Bun.write(`${directory}/autosave.json`, JSON.stringify(changed))
		expect((await service(new Request(`http://loopback${PROXY_ARTIFACT_PATH}`))).status).toBe(503)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test('checkout stamp refuses missing Git, dirty tracked bytes, untracked source and fake env stamps', async () => {
	const directory = await mkdtemp('/tmp/opencode/proxy-checkout-')
	try {
		await expect(readCleanProxyBuildCommit(directory)).rejects.toThrow()
		await command(directory, ['git', 'init', '-q'])
		await Bun.write(`${directory}/packages/source.ts`, 'export const value = 1\n')
		await command(directory, ['git', 'add', 'packages/source.ts'])
		const tree = await command(directory, ['git', 'write-tree'])
		const commit = await command(directory, [
			'git',
			'-c',
			'user.name=Fixture',
			'-c',
			'user.email=fixture@example.invalid',
			'commit-tree',
			tree,
			'-m',
			'Checkout fixture',
		])
		await command(directory, ['git', 'update-ref', 'HEAD', commit])
		expect(await readCleanProxyBuildCommit(directory)).toBe(commit)
		await Bun.write(`${directory}/packages/source.ts`, 'export const value = 2\n')
		await expect(readCleanProxyBuildCommit(directory)).rejects.toThrow('clean tracked bytes')
		await Bun.write(`${directory}/packages/source.ts`, 'export const value = 1\n')
		await Bun.write(`${directory}/packages/untracked.ts`, 'export const injected = true\n')
		await expect(readCleanProxyBuildCommit(directory)).rejects.toThrow('untracked source')
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test('trusted artifact reader rejects wrong origin/key/binding and caller-selected targets before fetching', async () => {
	let calls = 0
	const binding = { namespaceId: 'namespace', projectId: 'project', proxyServiceId: 'proxy-service', proxyHostname: 'proxy' }
	const key = 'private-inspector-fixture-key-'.repeat(2)
	const reader = createZeropsProxyArtifactReadHandler({
		binding,
		inspectorHostname: 'trusted',
		key,
		fetch: async () => {
			calls++
			return new Response(null, { status: 503 })
		},
	})
	const body = { namespaceId: 'namespace', projectId: 'project', proxyServiceId: 'proxy-service', proxyVersionId: 'version' }
	const request = (origin: string, value: unknown, credential = key) =>
		new Request(`${origin}${ZEROPS_PROXY_ARTIFACT_INSPECT_PATH}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': credential },
			body: JSON.stringify(value),
		})
	expect((await reader(request('https://public.example.com', body))).status).toBe(404)
	expect((await reader(request('http://trusted:8080', body, 'wrong'))).status).toBe(401)
	expect((await reader(request('http://trusted:8080', { ...body, namespaceId: 'other' }))).status).toBe(503)
	expect((await reader(request('http://trusted:8080', { ...body, url: 'http://untrusted/' }))).status).toBe(503)
	expect(calls).toBe(0)
	expect((await reader(request('http://trusted:8080', body))).status).toBe(503)
	expect(calls).toBe(1)
})

test('fixed hosted recipe preserves the private listener and every existing security setting', () => {
	const manifest = parseProxyManifestJson(manifestJson)
	if (manifest === null) throw new Error('invalid fixture manifest')
	const config = buildCaddyConfig(manifest, {
		authUpstream: '127.0.0.1:9000',
		listen: [':8080', ':8082', ':8083', ':8084', ':8085', ':8086'],
		artifactProof: true,
	})
	expect(proxyCaddyConfigSha256(buildHostedDefaultCaddyConfigJson(manifestJson))).toBe(proxyCaddyConfigSha256(JSON.stringify(config)))
	const { health, proxy } = config.apps.http.servers
	expect(health?.listen).toEqual([':8081'])
	expect(config.admin.disabled).toBe(true)
	expect(proxy?.trusted_proxies).toBeUndefined()
})

httpTest('compiled hosted binary + real Caddy: baked gates, full artifact proof and independently modified routing', async () => {
	const directory = await mkdtemp('/tmp/opencode/proxy-hosted-caddy-')
	const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('application') })
	let auth: ReturnType<typeof Bun.spawn> | undefined
	let container: string | undefined
	let productionContainer: string | undefined
	let caddy: ReturnType<typeof Bun.spawn> | undefined
	let trusted: ReturnType<typeof Bun.serve> | undefined
	try {
		const commit = await checkoutFixture(directory)
		const authPort = freePort(), publicPort = freePort(), healthPort = freePort()
		const rawManifest = JSON.stringify({
			apps: [{
				id: 'test',
				hosts: ['app.example.com'],
				upstream: `127.0.0.1:${upstream.port}`,
				scheme: 'https',
				gates: { rules: [{ kind: 'public', path: '/*' }] },
			}],
		})
		const caddyOptions = { authUpstream: `127.0.0.1:${authPort}`, listen: [`127.0.0.1:${publicPort}`], healthListen: [`127.0.0.1:${healthPort}`] }
		const expectedConfig = buildHostedCaddyConfigJson(rawManifest, caddyOptions)
		await Bun.write(`${directory}/proxy.manifest.json`, rawManifest)
		await command(
			directory,
			[
				'bun',
				'-e',
				`import {buildHostedProxyArtifact} from './packages/proxy/src/build-hosted'; await buildHostedProxyArtifact(${
					JSON.stringify({
						manifestPath: './proxy.manifest.json',
						caddyPath: './caddy.json',
						binaryPath: './fabrika-proxy',
						caddyOptions,
						target: 'bun-linux-x64',
					})
				})`,
			],
			undefined,
			{ GIT_COMMIT: 'b'.repeat(40), FABRIKA_PROXY_BUILD_COMMIT: 'b'.repeat(40) },
		)
		expect(proxyCaddyConfigSha256(await Bun.file(`${directory}/caddy.json`).text())).toBe(proxyCaddyConfigSha256(expectedConfig))
		await command(directory, ['bun', 'packages/proxy/src/build-hosted.ts', './proxy.manifest.json', './production-caddy.json', './fabrika-proxy-musl'])
		await Bun.write(`${directory}/wrong.manifest.json`, JSON.stringify({ apps: [] }))
		auth = Bun.spawn([`${directory}/fabrika-proxy`], {
			cwd: directory,
			env: {
				...process.env,
				FABRIKA_IAM_ISSUER: 'https://iam.example.com',
				FABRIKA_IAM_KEY: 'test-only',
				FABRIKA_PROXY_PORT: String(authPort),
				FABRIKA_PROXY_MANIFEST: `${directory}/wrong.manifest.json`,
			},
			stdout: Bun.file(`${directory}/auth.stdout`),
			stderr: Bun.file(`${directory}/auth.stderr`),
		})
		const startCaddy = async () => {
			await rm(`${directory}/.config/caddy/autosave.json`, { force: true })
			container = `fabrika-proxy-hosted-${crypto.randomUUID()}`
			caddy = Bun.spawn([
				'docker',
				'run',
				'--pull=never',
				'--rm',
				'--name',
				container,
				'--network=host',
				'--user',
				`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
				'-e',
				'XDG_CONFIG_HOME=/evidence/.config',
				'-v',
				`${directory}:/evidence`,
				image ?? '',
				'caddy',
				'run',
				'--config',
				'/evidence/caddy.json',
			], { stdout: Bun.file(`${directory}/caddy.stdout`), stderr: Bun.file(`${directory}/caddy.stderr`) })
			for (let attempt = 0; attempt < 100; attempt++) {
				try {
					if (
						(await fetch(`http://127.0.0.1:${healthPort}/healthz`)).status === 200 && await Bun.file(`${directory}/.config/caddy/autosave.json`).exists()
					) return
				} catch {}
				await Bun.sleep(50)
			}
			throw new Error(await Bun.file(`${directory}/caddy.stderr`).text())
		}
		await startCaddy()
		const namespace = {
			namespaceId: 'namespace',
			projectId: 'project',
			proxyServiceId: 'proxy-service',
			proxyBuildFromGit: 'https://example.com/source.git',
			proxyBuildCommitSha: commit,
			approvedManifestJson: rawManifest,
			approvedProxyVersionId: 'version',
		}
		const request = { namespace, candidate: null, manifestJson: rawManifest, proxyVersionId: 'version', signal: new AbortController().signal }
		let activeVersion = 'version'
		const api: ZeropsProxyArtifactInspectorOptions['api'] = {
			async getService() {
				return { id: 'proxy-service', projectId: 'project', name: 'proxy', status: 'ACTIVE', activeAppVersionId: activeVersion }
			},
			async getAppVersion() {
				return { id: 'version', projectId: 'project', serviceStackId: 'proxy-service', status: 'ACTIVE' }
			},
		}
		const proxyFetch: ZeropsProxyArtifactFetch = (input, init) => {
			const incoming = new Request(input, init)
			expect(incoming.url).toBe(`http://proxy:8081${PROXY_ARTIFACT_PATH}`)
			expect(incoming.redirect).toBe('error')
			return fetch(new Request(`http://127.0.0.1:${healthPort}${PROXY_ARTIFACT_PATH}`, incoming))
		}
		const key = 'private-rollout-fixture-'.repeat(3)
		const binding = { namespaceId: 'namespace', projectId: 'project', proxyServiceId: 'proxy-service', proxyHostname: 'proxy' }
		const reader = createZeropsProxyArtifactReadHandler({ binding, inspectorHostname: 'trusted', key, fetch: proxyFetch })
		trusted = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: reader })
		const trustedPort = trusted.port
		const localFetch: ZeropsProxyArtifactFetch = async (input, init) => {
			const incoming = new Request(input, init)
			expect(incoming.url).toBe(`http://proxy:8081${PROXY_ARTIFACT_PATH}`)
			return fetch(`http://127.0.0.1:${trustedPort}${ZEROPS_PROXY_ARTIFACT_INSPECT_PATH}`, {
				method: 'POST',
				redirect: 'error',
				signal: incoming.signal,
				headers: { host: 'trusted:8080', 'content-type': 'application/json', 'x-fabrika-rollout-key': key },
				body: JSON.stringify({ namespaceId: 'namespace', projectId: 'project', proxyServiceId: 'proxy-service', proxyVersionId: 'version' }),
			})
		}
		const options = {
			api,
			resolvePrivateOrigin: async () => 'http://proxy:8081',
			buildExpectedCaddyConfig: async () => expectedConfig,
			fetch: localFetch,
		}
		const inspector = createZeropsProxyArtifactInspector(options)
		for (let attempt = 0; attempt < 100; attempt++) {
			if ((await fetch(`http://127.0.0.1:${healthPort}${PROXY_ARTIFACT_PATH}`)).status === 200) break
			await Bun.sleep(50)
		}
		expect((await inspector.inspectProxy(request)).state).toBe('verified')
		expect((await inspector.inspectProxy({ ...request, candidate: { classic: true } })).state).toBe('verified')
		expect((await fetch(`http://127.0.0.1:${publicPort}/`, { headers: { Host: 'app.example.com' } })).status).toBe(200)
		expect((await fetch(`http://127.0.0.1:${publicPort}${PROXY_ARTIFACT_PATH}`, { headers: { Host: 'app.example.com' } })).status).toBe(404)
		expect((await inspector.inspectProxy({ ...request, manifestJson: JSON.stringify({ apps: [] }) })).state).toBe('unknown')
		expect((await inspector.inspectProxy({ ...request, namespace: { ...namespace, proxyBuildCommitSha: 'b'.repeat(40) } })).state).toBe('unknown')
		const settings = buildHostedCaddyConfigJson(rawManifest, { ...caddyOptions, trustedProxies: ['127.0.0.1/32'] })
		expect((await createZeropsProxyArtifactInspector({ ...options, buildExpectedCaddyConfig: async () => settings }).inspectProxy(request)).state).toBe(
			'unknown',
		)
		const proof: unknown = await (await fetch(`http://127.0.0.1:${healthPort}${PROXY_ARTIFACT_PATH}`)).json()
		expect(typeof proof).toBe('object')
		for (
			const response of [
				new Response(null, { status: 302, headers: { location: 'http://elsewhere/' } }),
				new Response('x'.repeat(PROXY_ARTIFACT_MAX_BYTES + 1)),
				Response.json({ state: 'healthy' }),
				Response.json({
					format: 'fabrika-proxy-artifact-v1',
					state: 'unknown',
					manifestJson: rawManifest,
					proxyBuildCommitSha: commit,
					caddyConfigJson: expectedConfig,
				}),
			]
		) {
			expect((await createZeropsProxyArtifactInspector({ ...options, fetch: async () => response }).inspectProxy(request)).state).toBe('unknown')
		}
		expect(
			(await createZeropsProxyArtifactInspector({
				...options,
				fetch: async () => {
					activeVersion = 'other-version'
					return Response.json(proof)
				},
			}).inspectProxy(request)).state,
		).toBe('unknown')
		activeVersion = 'version'
		const aborted = AbortSignal.abort()
		expect((await inspector.inspectProxy({ ...request, signal: aborted })).state).toBe('unknown')
		await command(directory, ['docker', 'rm', '-f', container ?? ''])
		await caddy?.exited
		container = undefined
		const parsedManifest = parseProxyManifestJson(rawManifest)
		if (parsedManifest === null) throw new Error('invalid fixture manifest')
		const changed = buildCaddyConfig(parsedManifest, { ...caddyOptions, artifactProof: true })
		const { proxy: publicServer } = changed.apps.http.servers
		if (publicServer === undefined) throw new Error('missing public server')
		publicServer.routes.unshift({ handle: [{ handler: 'static_response', status_code: 200, body: 'bypassed' }] })
		await Bun.write(`${directory}/caddy.json`, JSON.stringify(changed))
		await startCaddy()
		expect(await (await fetch(`http://127.0.0.1:${publicPort}/`, { headers: { Host: 'app.example.com' } })).text()).toBe('bypassed')
		expect((await fetch(`http://127.0.0.1:${healthPort}${PROXY_ARTIFACT_PATH}`)).status).toBe(503)
		expect((await inspector.inspectProxy(request)).state).toBe('unknown')
		auth.kill()
		await auth.exited
		auth = undefined
		const runtimeAvailable = await Bun.spawn(['docker', 'image', 'inspect', bunAlpineImage], { stdout: 'ignore', stderr: 'ignore' }).exited === 0
		if (runtimeAvailable) {
			await command(directory, [
				'docker',
				'run',
				'--pull=never',
				'--rm',
				'--user',
				`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
				'-v',
				`${directory}:/evidence`,
				'--entrypoint',
				'cp',
				image ?? '',
				'/usr/bin/caddy',
				'/evidence/caddy',
			])
			await cp(`${directory}/fabrika-proxy-musl`, `${directory}/fabrika-proxy`)
			await cp(`${directory}/production-caddy.json`, `${directory}/caddy.json`)
			productionContainer = `fabrika-proxy-production-${crypto.randomUUID()}`
			await command(directory, [
				'docker',
				'run',
				'--pull=never',
				'--rm',
				'-d',
				'--name',
				productionContainer,
				'--user',
				`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
				'-v',
				`${directory}:/var/www`,
				'-e',
				'FABRIKA_IAM_ISSUER=https://iam.example.com',
				'-e',
				'FABRIKA_IAM_KEY=test-only',
				'-e',
				'FABRIKA_PROXY_PORT=9000',
				'-e',
				'FABRIKA_PROXY_MANIFEST=/var/www/wrong.manifest.json',
				'--entrypoint',
				'sh',
				bunAlpineImage,
				'/var/www/packages/proxy/start.sh',
			])
			let productionProof: unknown
			for (let attempt = 0; attempt < 100; attempt++) {
				const read = Bun.spawn(['docker', 'exec', productionContainer, 'wget', '-T', '2', '-qO-', `http://127.0.0.1:8081${PROXY_ARTIFACT_PATH}`], {
					stdout: 'pipe',
					stderr: 'ignore',
				})
				const text = await new Response(read.stdout).text()
				if (await read.exited === 0) {
					productionProof = JSON.parse(text)
					break
				}
				await Bun.sleep(50)
			}
			const parsedProof = parseProxyArtifactProof(productionProof)
			expect(parsedProof?.proxyBuildCommitSha).toBe(commit)
			expect(parsedProof?.manifestJson).toBe(rawManifest)
			expect(parsedProof === null ? null : proxyCaddyConfigSha256(parsedProof.caddyConfigJson)).toBe(
				proxyCaddyConfigSha256(buildHostedDefaultCaddyConfigJson(rawManifest)),
			)
			if (parsedProof === null) throw new Error('missing actual compiled production proof')
			console.info(JSON.stringify({
				experiment: 'repaired hosted publisher + compiled musl binary + production start.sh + real Caddy autosave',
				sourceBuildCommitSha: parsedProof.proxyBuildCommitSha,
				manifestSha256: createHash('sha256').update(parsedProof.manifestJson).digest('hex'),
				caddyConfigSha256: proxyCaddyConfigSha256(parsedProof.caddyConfigJson),
				compiledBinarySha256: createHash('sha256').update(await Bun.file(`${directory}/fabrika-proxy`).bytes()).digest('hex'),
				caddyImage: image,
				runtimeImage: bunAlpineImage,
				runtimeManifestOverrideIgnored: true,
				modifiedPublicRoutingProofStatus: 503,
				publicProofStatus: 404,
			}))
			await command(directory, ['docker', 'rm', '-f', productionContainer])
			productionContainer = undefined
		} else {
			console.info(
				'Musl runtime smoke skipped: cache oven/bun:1.3.14-alpine or set FABRIKA_TEST_PROXY_RUNTIME_IMAGE; compiled-host and real Caddy checks ran',
			)
		}
	} finally {
		if (productionContainer !== undefined) await Bun.spawn(['docker', 'rm', '-f', productionContainer], { stdout: 'ignore', stderr: 'ignore' }).exited
		if (container !== undefined) await Bun.spawn(['docker', 'rm', '-f', container], { stdout: 'ignore', stderr: 'ignore' }).exited
		await caddy?.exited
		auth?.kill()
		await auth?.exited
		upstream.stop(true)
		trusted?.stop(true)
		await rm(directory, { recursive: true, force: true })
	}
}, 120_000)

const rollbackPermissionTest = process.getuid?.() === 0 ? test.skip : test
rollbackPermissionTest(
	'failed executable replacement and failed config restoration preserve the predecessor recovery path and refuse startup',
	async () => {
		const directory = await mkdtemp('/tmp/opencode/proxy-rollback-custody-')
		try {
			const commit = await checkoutFixture(directory)
			await Bun.write(`${directory}/proxy.manifest.json`, manifestJson)
			const options = { manifestPath: './proxy.manifest.json', caddyPath: './caddy.json', binaryPath: './valid-proxy', target: 'bun-linux-x64' }
			await command(directory, [
				'bun',
				'-e',
				`import {buildHostedProxyArtifact} from './packages/proxy/src/build-hosted'; await buildHostedProxyArtifact(${JSON.stringify(options)})`,
			])
			const previousConfig = await Bun.file(`${directory}/caddy.json`).text()
			const previousBinaryHash = createHash('sha256').update(await Bun.file(`${directory}/valid-proxy`).bytes()).digest('hex')
			const newManifest = JSON.stringify({ apps: [] })
			await Bun.write(`${directory}/proxy.manifest.json`, newManifest)
			const output = await command(directory, [
				'bun',
				'-e',
				`
import { mock } from 'bun:test'
import * as fs from 'node:fs/promises'
const realRename = fs.rename
mock.module('node:fs/promises', () => ({ ...fs, rename: async (from: Parameters<typeof realRename>[0], to: Parameters<typeof realRename>[1]) => {
	if (to === ${JSON.stringify(`${directory}/valid-proxy`)}) await fs.chmod(${JSON.stringify(directory)}, 0o555)
	return realRename(from, to)
} }))
const { buildHostedProxyArtifact, HostedProxyPublicationRollbackError } = await import('./packages/proxy/src/build-hosted')
try {
	await buildHostedProxyArtifact(${JSON.stringify(options)})
	throw new Error('expected a filesystem publication failure')
} catch (error) {
	if (!(error instanceof HostedProxyPublicationRollbackError)) throw error
	console.info(JSON.stringify({ recoveryPath: error.recoveryPath, message: error.message, codes: error.errors.map(cause => cause instanceof Error && 'code' in cause ? cause.code : null) }))
} finally {
	await fs.chmod(${JSON.stringify(directory)}, 0o755)
}
`,
			])
			const result: unknown = JSON.parse(output.split('\n').at(-1) ?? '')
			if (typeof result !== 'object' || result === null) throw new Error('invalid rollback failure report')
			const recoveryPath: unknown = Reflect.get(result, 'recoveryPath'),
				message: unknown = Reflect.get(result, 'message'),
				codes: unknown = Reflect.get(result, 'codes')
			if (typeof recoveryPath !== 'string' || typeof message !== 'string' || !Array.isArray(codes)) throw new Error('missing recovery evidence')
			expect(message).toContain(recoveryPath)
			expect(codes.slice(0, 2)).toEqual(['EACCES', 'EACCES'])
			expect(codes.length).toBeGreaterThanOrEqual(3)
			expect(await Bun.file(recoveryPath).text()).toBe(previousConfig)
			expect(await Bun.file(`${directory}/caddy.json`).text()).toBe(`${buildHostedDefaultCaddyConfigJson(newManifest)}\n`)
			expect(createHash('sha256').update(await Bun.file(`${directory}/valid-proxy`).bytes()).digest('hex')).toBe(previousBinaryHash)
			expect((await readdir(`${directory}/packages/proxy/src`)).some(name => name.startsWith('.hosted-build-'))).toBe(false)
			let gateCalls = 0
			const service = createHostedProxyService({
				format: 'fabrika-proxy-artifact-v1',
				state: 'verified',
				manifestJson,
				proxyBuildCommitSha: commit,
				caddyConfigJson: previousConfig,
				authPort: 9000,
			}, () => {
				gateCalls++
				return new Response('allowed')
			}, `${directory}/caddy.json`)
			expect((await service(new Request('http://loopback/verify'))).status).toBe(503)
			expect((await service(new Request(`http://loopback${PROXY_ARTIFACT_PATH}`))).status).toBe(503)
			expect(gateCalls).toBe(0)
		} finally {
			await chmod(directory, 0o755)
			await rm(directory, { recursive: true, force: true })
		}
	},
	120_000,
)

test('ignored compiled input cannot publish an executable or replace a prior valid pair; publication errors restore config', async () => {
	const directory = await mkdtemp('/tmp/opencode/proxy-hosted-publisher-')
	const compile = (binaryPath: string, caddyPath: string) =>
		command(directory, [
			'bun',
			'-e',
			`import {buildHostedProxyArtifact} from './packages/proxy/src/build-hosted'; await buildHostedProxyArtifact(${
				JSON.stringify({ manifestPath: './proxy.manifest.json', caddyPath, binaryPath, target: 'bun-linux-x64' })
			})`,
		])
	const binaryHash = async () => createHash('sha256').update(await Bun.file(`${directory}/valid-proxy`).bytes()).digest('hex')
	try {
		await checkoutFixture(directory)
		await Bun.write(`${directory}/proxy.manifest.json`, manifestJson)
		await compile('./valid-proxy', './valid-caddy.json')
		const validBinaryHash = await binaryHash(), validConfig = await Bun.file(`${directory}/valid-caddy.json`).text()
		expect(validConfig).toBe(`${buildHostedDefaultCaddyConfigJson(manifestJson)}\n`)
		await mkdir(`${directory}/blocked-output`)
		await Bun.write(`${directory}/blocked-output/sentinel`, 'keep')
		await Bun.write(`${directory}/proxy.manifest.json`, JSON.stringify({ apps: [] }))
		await expect(compile('./blocked-output', './valid-caddy.json')).rejects.toThrow()
		expect(await Bun.file(`${directory}/valid-caddy.json`).text()).toBe(validConfig)
		expect(await binaryHash()).toBe(validBinaryHash)
		await expect(compile('./blocked-output', './absent-caddy.json')).rejects.toThrow()
		expect(await Bun.file(`${directory}/absent-caddy.json`).exists()).toBe(false)
		expect(await Bun.file(`${directory}/blocked-output/sentinel`).text()).toBe('keep')
		await Bun.write(`${directory}/proxy.manifest.json`, manifestJson)
		const mainPath = `${directory}/packages/proxy/src/main.ts`
		await Bun.write(mainPath, `import './ignored-build-input'\n${await Bun.file(mainPath).text()}`)
		await Bun.write(`${directory}/.gitignore`, 'node_modules\npackages/proxy/src/ignored-build-input.ts\n')
		await Bun.write(`${directory}/packages/proxy/src/ignored-build-input.ts`, "console.info('untracked compiled source')\n")
		await command(directory, ['git', 'add', '.gitignore', 'packages/proxy/src/main.ts'])
		const tree = await command(directory, ['git', 'write-tree'])
		const commit = await command(directory, [
			'git',
			'-c',
			'user.name=Fixture',
			'-c',
			'user.email=fixture@example.invalid',
			'commit-tree',
			tree,
			'-m',
			'Ignored input fixture',
		])
		await command(directory, ['git', 'update-ref', 'HEAD', commit])
		expect(await readCleanProxyBuildCommit(directory)).toBe(commit)
		await expect(compile('./rejected-proxy', './rejected-caddy.json')).rejects.toThrow('clean Git checkout')
		expect(await Bun.file(`${directory}/rejected-proxy`).exists()).toBe(false)
		expect(await Bun.file(`${directory}/rejected-caddy.json`).exists()).toBe(false)
		await expect(compile('./valid-proxy', './valid-caddy.json')).rejects.toThrow('clean Git checkout')
		expect(await binaryHash()).toBe(validBinaryHash)
		expect(await Bun.file(`${directory}/valid-caddy.json`).text()).toBe(validConfig)
		expect((await readdir(`${directory}/packages/proxy/src`)).some(name => name.startsWith('.hosted-build-'))).toBe(false)
		expect((await readdir(directory)).some(name => name.startsWith('.hosted-config-') || name.startsWith('.hosted-binary-'))).toBe(false)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}, 120_000)
