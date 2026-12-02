import { NO_CSP_ORIGINS } from '@fabrika/proxy-core/headers'
import { parseProxyManifest } from '@fabrika/proxy-core/manifest'
import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { buildCaddyConfig } from '../caddy'

const directories: string[] = []
afterEach(async () => {
	await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

const GENERATOR = resolve(import.meta.dir, '../generate-config.ts')
const OWNER = { issuer: 'https://iam.example.test', upstream: 'iam:3000' }
const INSTALLATION = {
	apps: [{ id: 'login', hosts: ['iam.example.test'], upstream: 'iam:3000', installation: true, endpoints: [], reservedPrefixes: [] }],
}
const NAMESPACE = {
	apps: [{
		id: 'notes@prod',
		hosts: ['notes.example.test'],
		upstream: 'notes:3000',
		scheme: 'https',
		endpoints: [],
		reservedPrefixes: [],
		snapshot: `sha256:${'0'.repeat(64)}`,
		csp: NO_CSP_ORIGINS,
	}],
}

/** Runs the generator on `manifest` with the owner variable set to `owner` (unset when `undefined`). */
async function generate(manifest: unknown, owner: unknown): Promise<{ exitCode: number; output: string }> {
	const directory = await mkdtemp(resolve(tmpdir(), 'proxy-owner-'))
	directories.push(directory)
	const manifestPath = resolve(directory, 'manifest.json')
	const output = resolve(directory, 'caddy.json')
	await Bun.write(manifestPath, JSON.stringify(manifest))
	const env: Record<string, string | undefined> = { ...Bun.env }
	delete env['FABRIKA_PROXY_SESSION_OWNER_JSON']
	if (owner !== undefined) env['FABRIKA_PROXY_SESSION_OWNER_JSON'] = JSON.stringify(owner)
	const process = Bun.spawn([Bun.which('bun') ?? 'bun', GENERATOR, manifestPath, output], { env, stdout: 'ignore', stderr: 'ignore' })
	return { exitCode: await process.exited, output }
}

test('build-time owner JSON preserves explicit ownership on a platform proxy', async () => {
	const { exitCode, output } = await generate(INSTALLATION, OWNER)
	expect(exitCode).toBe(0)
	const parsed = parseProxyManifest(INSTALLATION)
	if (parsed === null) throw new Error('invalid fixture manifest')
	expect(await Bun.file(output).json()).toEqual(buildCaddyConfig(parsed, { authUpstream: '127.0.0.1:9000', iamSessionOwner: OWNER }))
})

test('a namespace proxy builds with a null owner or none', async () => {
	const parsed = parseProxyManifest(NAMESPACE)
	if (parsed === null) throw new Error('invalid fixture manifest')
	for (const owner of [null, undefined]) {
		const { exitCode, output } = await generate(NAMESPACE, owner)
		expect(exitCode).toBe(0)
		expect(await Bun.file(output).json()).toEqual(buildCaddyConfig(parsed, { authUpstream: '127.0.0.1:9000' }))
	}
})

// The AWS platform proxy was once built with no owner: Caddy stripped IAM's login cookie on IAM's own route, and every
// sign-in looped back to the sign-in page. A platform proxy's build now fails instead.
test('a platform proxy without an owner, or with one that names none of its routes, fails to build', async () => {
	for (const owner of [null, undefined, { ...OWNER, upstream: 'other:3000' }, { ...OWNER, issuer: 'https://other.example.test' }]) {
		const { exitCode, output } = await generate(INSTALLATION, owner)
		expect(exitCode).not.toBe(0)
		expect(await Bun.file(output).exists()).toBe(false)
	}
})

test('a malformed owner fails to build', async () => {
	for (const owner of [{ issuer: OWNER.issuer }, { ...OWNER, extra: true }, { ...OWNER, issuer: 'https://iam.example.test/path' }]) {
		const { exitCode, output } = await generate(INSTALLATION, owner)
		expect(exitCode).not.toBe(0)
		expect(await Bun.file(output).exists()).toBe(false)
	}
})
