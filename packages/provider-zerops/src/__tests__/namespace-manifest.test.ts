import { type ContractArtifact, contractDigest } from '@fabrika/auth-core'
import type { JsonValue, ProviderApprovedAccess, ProviderNamespaceDevSandbox, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { contractProxyTable, parseProxyManifest } from '@fabrika/proxy-core/manifest'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact, notesToolsArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { defineApp } from '../authoring'
import { FABRIKA_CHECK_VERSION } from '../execution'
import { compileFabrikaManifest, zeropsArtifactCodec, type ZeropsArtifactSourceDescriptor } from '../manifest'
import { compileNamespaceProxyManifest, namespaceMemberHosts } from '../namespace/manifest'
import { SANDBOX_UPSTREAM, sandboxUpstreamHost } from '../sandbox-host'

const SOURCE_DESCRIPTOR: ZeropsArtifactSourceDescriptor = {
	path: 'zerops.yaml',
	contents: 'zerops:\n  - setup: test\n',
	sha256: '560802d669a116e27e5ce76af3312048e3e9e7743a4fb7d6e73f14d800dc46d1',
}
const TABLE = contractProxyTable(notesArtifact)

/** The notes contract, declared by another application. */
const contractOf = (app: string): ContractArtifact => ({ ...notesArtifact, app })

const approved = (artifact: ContractArtifact): ProviderApprovedAccess => ({
	contract: artifact,
	contractDigest: contractDigest(artifact),
	schema: schemaFromContract(artifact),
	checker: FABRIKA_CHECK_VERSION,
})

/** A member whose artifact is a contract application behind its table; Control approved that contract unless `access: null`. */
const member = (
	appId: string,
	domain: string | undefined,
	options: { manifestId?: string; manifestEnv?: string; proxy?: boolean; access?: ProviderApprovedAccess | null } = {},
): ProviderNamespaceMember => {
	const contract = contractOf(options.manifestId ?? appId)
	const manifest = compileFabrikaManifest(
		defineApp({
			id: options.manifestId ?? appId,
			target: {
				platform: 'zerops',
				services: () => [{ hostname: appId, type: 'alpine/bun@1.3' }],
				// A worker serves nothing through the proxy, so it carries no contract and no table.
				...(options.proxy === false ? {} : { contract, proxy: { upstream: `${appId}:3000`, ...contractProxyTable(contract) } }),
			},
		}),
		options.manifestEnv ?? 'prod',
		SOURCE_DESCRIPTOR,
	)
	const access = options.access === undefined ? approved(contractOf(appId)) : options.access
	return {
		appId,
		env: 'prod',
		...(domain === undefined ? {} : { domain }),
		artifact: { provider: 'zerops', version: zeropsArtifactCodec.version, payload: zeropsArtifactCodec.encode(manifest) },
		...(access === null ? {} : { access }),
	}
}

const isJsonObject = (value: JsonValue | undefined): value is { [key: string]: JsonValue } =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

/** A member registered before applications needed a contract: its artifact's proxy carries gates, and nothing is approved. */
const legacyMember = (appId: string, domain: string): ProviderNamespaceMember => {
	const { access: _access, ...current } = member(appId, domain, { access: null })
	const payload = current.artifact.payload
	if (!isJsonObject(payload) || !isJsonObject(payload['target'])) throw new Error('the encoded artifact is not an object')
	const target = { ...payload['target'], proxy: { upstream: `${appId}:3000`, gates: { rules: [{ path: '/*', kind: 'public' }] } } }
	return { ...current, artifact: { ...current.artifact, payload: { ...payload, target } } }
}

describe('the MCP tools of a member (ADR-0109)', () => {
	const access = approved(notesToolsArtifact)
	const tools = member('notes', 'notes.example.com', { access })
	const served = (of: ProviderNamespaceMember, readsTools: boolean) => {
		const [entry] = compileNamespaceProxyManifest('apps-prod', [of], { readsTools }).apps
		return entry !== undefined && 'mcp' in entry ? entry.mcp : undefined
	}

	test('reach the entry when the environment serves them; without the setting the path is held and serves none', () => {
		expect(served({ ...tools, mcp: 'cli' }, true)?.tools.map((tool) => [tool.name, tool.endpoint])).toEqual([['list_notes', 'api.notes.list']])
		expect(served(tools, true)).toEqual({ tools: [] })
	})

	test('are left out behind a pinned proxy that does not read them, and the entry is what it was', () => {
		expect(compileNamespaceProxyManifest('apps-prod', [{ ...tools, mcp: 'cli' }], { readsTools: false })).toEqual(
			compileNamespaceProxyManifest('apps-prod', [tools]),
		)
		expect(served({ ...tools, mcp: 'cli' }, false)).toBeUndefined()
	})

	test('an application that declares none keeps its entry, whatever the setting', () => {
		const plain = member('notes', 'notes.example.com')
		expect(compileNamespaceProxyManifest('apps-prod', [{ ...plain, mcp: 'cli' }], { readsTools: true })).toEqual(
			compileNamespaceProxyManifest('apps-prod', [plain]),
		)
	})

	test("a dev member's sandboxes serve the tools of their own bootstrap", () => {
		const sandbox: ProviderNamespaceDevSandbox = {
			workspaceId: '3f0c1c1e-7a52-4d0e-9a51-0a6f3c1b2d4e',
			host: 'sandbox.dev.example.com',
			upstreamHost: sandboxUpstreamHost('sandbox1'),
			proxySecret: 'sandbox-secret',
			access,
		}
		const manifest = compileNamespaceProxyManifest('apps-dev', [{ ...tools, env: 'dev', mcp: 'cli', devSandboxes: [sandbox] }], { readsTools: true })
		expect(manifest.apps.map((entry) => 'mcp' in entry ? entry.mcp?.tools.length : null)).toEqual([1])
		expect(parseProxyManifest(manifest)).not.toBeNull()
	})
})

describe('namespace proxy manifest', () => {
	test('routes every public member on its lowercased domain over https and skips members without a proxy', () => {
		expect(compileNamespaceProxyManifest('apps-prod', [
			member('alpha', 'Alpha.Example.com'),
			member('worker', undefined, { proxy: false }),
			member('beta', 'beta.example.com'),
		])).toEqual({
			apps: [
				{ id: 'alpha@prod', hosts: ['alpha.example.com'], upstream: 'alpha:3000', scheme: 'https', ...contractProxyTable(contractOf('alpha')) },
				{ id: 'beta@prod', hosts: ['beta.example.com'], upstream: 'beta:3000', scheme: 'https', ...contractProxyTable(contractOf('beta')) },
			],
		})
	})

	test('a contract application gets its endpoint table instead of gates, in a manifest the proxy accepts', () => {
		const manifest = compileNamespaceProxyManifest('apps-prod', [
			member('notes', 'notes.example.com', { access: approved(notesArtifact) }),
			member('beta', 'beta.example.com'),
		])
		expect(manifest.apps[0]).toEqual({ id: 'notes@prod', hosts: ['notes.example.com'], upstream: 'notes:3000', scheme: 'https', ...TABLE })
		expect(parseProxyManifest(manifest)).toEqual(manifest)
	})

	test("a contract application's entry carries the Operations ingest origin Control handed its member", () => {
		const notes = member('notes', 'notes.example.com', { access: approved(notesArtifact) })
		const manifest = compileNamespaceProxyManifest('apps-prod', [{ ...notes, operationsOrigin: 'https://operations.example.com' }])
		expect(manifest.apps[0]).toEqual({
			id: 'notes@prod',
			hosts: ['notes.example.com'],
			upstream: 'notes:3000',
			scheme: 'https',
			...TABLE,
			operationsOrigin: 'https://operations.example.com',
		})
		expect(parseProxyManifest(manifest)).toEqual(manifest)
		expect(() => compileNamespaceProxyManifest('apps-prod', [{ ...notes, operationsOrigin: 'https://key@operations.example.com' }])).toThrow(
			'proxy entry `notes@prod` is one the proxy manifest refuses (operationsOrigin)',
		)
	})

	test("a contract application's entry lists the cross origins its environment names, and omits an empty list", () => {
		const notes = member('notes', 'notes.example.com', { access: approved(notesArtifact) })
		const origins = ['https://partner.example.org', 'http://localhost:5173']
		const manifest = compileNamespaceProxyManifest('apps-prod', [{ ...notes, crossOrigins: origins }])
		expect(manifest.apps[0]).toEqual({
			id: 'notes@prod',
			hosts: ['notes.example.com'],
			upstream: 'notes:3000',
			scheme: 'https',
			...TABLE,
			crossOrigins: origins,
		})
		expect(parseProxyManifest(manifest)).toEqual(manifest)
		expect(compileNamespaceProxyManifest('apps-prod', [{ ...notes, crossOrigins: [] }]).apps[0]).not.toHaveProperty('crossOrigins')
	})

	test('a cross-origin list the manifest parser would refuse fails the compile', () => {
		const notes = member('notes', 'notes.example.com', { access: approved(notesArtifact) })
		const refused = [
			['https://partner.example.org/'],
			['https://partner.example.org', 'https://partner.example.org'],
			['https://notes.example.com'],
			['https://*.example.org'],
			Array.from({ length: 17 }, (_, index) => `https://p${index}.example.org`),
		]
		for (const crossOrigins of refused) {
			expect(() => compileNamespaceProxyManifest('apps-prod', [{ ...notes, crossOrigins }])).toThrow(
				'proxy entry `notes@prod` is one the proxy manifest refuses',
			)
		}
	})

	test('the table comes from the approved contract, never the artifact; a contract without approval is not routed', () => {
		const narrowed: ContractArtifact = { ...notesArtifact, endpoints: notesArtifact.endpoints.slice(0, 1) }
		const routed = compileNamespaceProxyManifest('apps-prod', [member('notes', 'notes.example.com', { access: approved(narrowed) })])
		expect(routed.apps[0]).toEqual({
			id: 'notes@prod',
			hosts: ['notes.example.com'],
			upstream: 'notes:3000',
			scheme: 'https',
			...contractProxyTable(narrowed),
		})
		expect(compileNamespaceProxyManifest('apps-prod', [member('notes', 'notes.example.com', { access: null })])).toEqual({ apps: [] })
	})

	test('a legacy member whose artifact carries gates is not routed, and the approved members still are', () => {
		const legacy = legacyMember('legacy', 'legacy.example.test')
		expect(() => zeropsArtifactCodec.decode(legacy.artifact.payload)).toThrow('`gates` is gone')
		const manifest = compileNamespaceProxyManifest('apps-prod', [legacy, member('notes', 'notes.example.test')])
		expect(manifest.apps.map((app) => app.id)).toEqual(['notes@prod'])
		expect(parseProxyManifest(manifest)).toEqual(manifest)
	})

	test('the artifact refuses an endpoint row whose digest does not describe its rules', () => {
		const tampered = () =>
			compileFabrikaManifest(
				defineApp({
					id: 'notes',
					target: {
						platform: 'zerops',
						services: () => [{ hostname: 'notes', type: 'alpine/bun@1.3' }],
						proxy: { upstream: 'notes:3000', ...TABLE, endpoints: TABLE.endpoints.map((row) => ({ ...row, path: `${row.path}x` })) },
					},
				}),
				'prod',
				SOURCE_DESCRIPTOR,
			)
		expect(tampered).toThrow('invalid fabrika manifest')
	})

	for (const drift of [{ manifestId: 'beta' }, { manifestEnv: 'stage' }]) {
		test(`refuses decoded artifact coordinate drift ${JSON.stringify(drift)}`, () => {
			expect(() => compileNamespaceProxyManifest('apps-prod', [member('alpha', 'alpha.example.test', drift)])).toThrow(
				drift.manifestId === undefined ? 'manifest environment drift: expected `prod`, got `stage`' : 'manifest app drift: expected `alpha`, got `beta`',
			)
		})
	}

	test('refuses a public member without a domain, a duplicate host, and a foreign artifact', () => {
		expect(() => compileNamespaceProxyManifest('apps-prod', [member('alpha', undefined)])).toThrow('requires a public domain')
		expect(() => compileNamespaceProxyManifest('apps-prod', [member('alpha', 'shared.example.test'), member('beta', 'Shared.example.test')])).toThrow(
			'duplicate proxy host',
		)
		const foreign = { ...member('alpha', 'alpha.example.test'), artifact: { provider: 'other', version: 1, payload: {} } }
		expect(() => compileNamespaceProxyManifest('apps-prod', [foreign])).toThrow('belongs to provider "other"')
	})
})

describe('namespace proxy manifest: dev sandboxes', () => {
	const WORKSPACE_A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'
	const WORKSPACE_B = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c'
	const sandbox = (workspaceId: string, sandboxId: string, access: ProviderApprovedAccess): ProviderNamespaceDevSandbox => ({
		workspaceId,
		host: `${workspaceId}.Dev.Example.com`,
		upstreamHost: sandboxUpstreamHost(sandboxId),
		proxySecret: `${workspaceId}-secret`,
		access,
	})
	const devMember = (sandboxes: readonly ProviderNamespaceDevSandbox[]): ProviderNamespaceMember => ({
		...member('notes', 'dev.example.com'),
		env: 'dev',
		devSandboxes: sandboxes,
	})

	test('a dev member without a sandbox gets no entry, not one on its base domain, even with access', () => {
		const manifest = compileNamespaceProxyManifest('apps-dev', [devMember([])])
		expect(devMember([]).access).toBeDefined()
		expect(manifest.apps).toEqual([])
	})

	test("routes a dev member only through one entry per sandbox, each with its own table, audience and the sandbox host's router", () => {
		const narrowed: ContractArtifact = { ...notesArtifact, endpoints: notesArtifact.endpoints.slice(0, 1) }
		const manifest = compileNamespaceProxyManifest('apps-dev', [
			devMember([sandbox(WORKSPACE_A, 'sbxa', approved(notesArtifact)), sandbox(WORKSPACE_B, 'sbxb', approved(narrowed))]),
		])
		expect(manifest.apps).toEqual([
			{
				id: `dev:notes:${WORKSPACE_A}`,
				hosts: [`${WORKSPACE_A}.dev.example.com`],
				upstream: SANDBOX_UPSTREAM,
				scheme: 'https',
				...TABLE,
				audience: 'notes@dev',
				upstreamHost: sandboxUpstreamHost('sbxa'),
			},
			{
				id: `dev:notes:${WORKSPACE_B}`,
				hosts: [`${WORKSPACE_B}.dev.example.com`],
				upstream: SANDBOX_UPSTREAM,
				scheme: 'https',
				...contractProxyTable(narrowed),
				audience: 'notes@dev',
				upstreamHost: sandboxUpstreamHost('sbxb'),
			},
		])
		expect(parseProxyManifest(manifest)).toEqual(manifest)
	})

	test("a dev member with no sandbox is not routed at all, and its artifact's upstream is never used", () => {
		expect(compileNamespaceProxyManifest('apps-dev', [devMember([])])).toEqual({ apps: [] })
		const broken = { ...devMember([sandbox(WORKSPACE_A, 'sbxa', approved(notesArtifact))]), artifact: { provider: 'other', version: 1, payload: {} } }
		expect(compileNamespaceProxyManifest('apps-dev', [broken]).apps.map((app) => app.id)).toEqual([`dev:notes:${WORKSPACE_A}`])
	})

	test("a sandbox entry carries its member's operations origin and cross origins", () => {
		const dev = {
			...devMember([sandbox(WORKSPACE_A, 'sbxa', approved(notesArtifact))]),
			operationsOrigin: 'https://operations.example.com',
			crossOrigins: ['https://partner.example.org'],
		}
		expect(compileNamespaceProxyManifest('apps-dev', [dev]).apps[0]).toMatchObject({
			operationsOrigin: 'https://operations.example.com',
			crossOrigins: ['https://partner.example.org'],
		})
	})

	test("refuses a sandbox host that collides with another entry's host", () => {
		const colliding = { ...sandbox(WORKSPACE_A, 'sbxa', approved(notesArtifact)), host: 'Beta.example.com' }
		expect(() => compileNamespaceProxyManifest('apps-dev', [member('beta', 'beta.example.com'), devMember([colliding])])).toThrow(
			'duplicate proxy host `beta.example.com`',
		)
		expect(() =>
			compileNamespaceProxyManifest('apps-dev', [
				devMember([sandbox(WORKSPACE_A, 'sbxa', approved(notesArtifact)), sandbox(WORKSPACE_A, 'sbxb', approved(notesArtifact))]),
			])
		).toThrow('duplicate proxy app id')
	})
})

describe('the hosts a member is routed on', () => {
	const WORKSPACE = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'
	const devMember = (sandboxHosts: readonly string[]): ProviderNamespaceMember => ({
		...member('notes', 'dev.example.com'),
		env: 'dev',
		devSandboxes: sandboxHosts.map((host, index) => ({
			workspaceId: `${WORKSPACE.slice(0, -1)}${index}`,
			host,
			upstreamHost: sandboxUpstreamHost(`sbx${index}`),
			access: approved(notesArtifact),
		})),
	})

	test('are exactly the hosts the compiled manifest routes it on', () => {
		const alpha = member('alpha', 'Alpha.Example.com')
		const sandboxed = { ...devMember([`${WORKSPACE}.Dev.Example.com`]), appId: 'shop' }
		const members = [
			alpha,
			member('worker', 'worker.example.com', { proxy: false }),
			member('pending', 'pending.example.com', { access: null }),
			legacyMember('legacy', 'legacy.example.com'),
			devMember([]),
			sandboxed,
		]
		for (const routed of members) {
			const compiled = compileNamespaceProxyManifest('apps-prod', [routed]).apps.flatMap((app) => app.hosts)
			expect(namespaceMemberHosts(routed)).toEqual(compiled)
		}
		expect(namespaceMemberHosts(alpha)).toEqual(['alpha.example.com'])
		expect(namespaceMemberHosts(sandboxed)).toEqual([`${WORKSPACE}.dev.example.com`])
	})

	test('a dev member is never routed on its base domain, so two share one wildcard base', () => {
		expect(namespaceMemberHosts(devMember([]))).toEqual([])
		expect(() => namespaceMemberHosts(member('alpha', undefined))).toThrow('requires a public domain')
	})
})

describe('a suspended member', () => {
	test('keeps its entry and its host, flagged, in a manifest the proxy accepts; a sibling is untouched', () => {
		const manifest = compileNamespaceProxyManifest('apps-prod', [
			{ ...member('alpha', 'alpha.example.com'), suspended: true },
			member('beta', 'beta.example.com'),
		])
		expect(manifest.apps.map((entry) => [entry.id, entry.hosts, 'suspended' in entry])).toEqual([
			['alpha@prod', ['alpha.example.com'], true],
			['beta@prod', ['beta.example.com'], false],
		])
		expect(parseProxyManifest(manifest)).toEqual(manifest)
	})

	test('resumed, its entry is exactly the one it had before the suspension', () => {
		const before = compileNamespaceProxyManifest('apps-prod', [member('alpha', 'alpha.example.com')])
		const { suspended: _suspended, ...resumed } = { ...member('alpha', 'alpha.example.com'), suspended: true }
		expect(compileNamespaceProxyManifest('apps-prod', [resumed])).toEqual(before)
	})
})
