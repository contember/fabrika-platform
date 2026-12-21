/**
 * Manifest parsing. The stance under test: strictness. A manifest with one unreadable row or key is
 * rejected whole, because a proxy that boots on a half-understood endpoint table enforces a table
 * nobody wrote.
 */

import {
	canonicalJson,
	type ContractArtifact,
	contractDigest,
	type EndpointRow,
	type InstallationAnonymousEndpoint,
	type InstallationCredentialedEndpoint,
	type InstallationEndpointRow,
	isDigest,
	OPS_CONTENT_TYPE,
	OPS_METHOD,
	OPS_ROW_ID,
	OPS_ROW_PATH,
	RELAY_CONTENT_TYPE,
	RELAY_MAX_BYTES,
	RELAY_METHODS,
	requirementDigest,
	sha256Hex,
} from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { MAX_CSP_ORIGINS } from '../headers'
import {
	type ContractEntryPlacement,
	contractProxyEntry,
	contractProxyTable,
	encodeProxyManifestJson,
	type InstallationProxyApp,
	isApplicationEntry,
	isProxyHost,
	OPS_ROW_MAX_BYTES,
	opsProxyRow,
	parseProxyManifest,
	parseProxyManifestJson,
	serviceProxyTable,
} from '../manifest'
import { createVerifyService } from '../service'
import {
	anonymousRow,
	contractAppWith,
	endpointRow,
	FakeIam,
	HOST,
	installationAppWith,
	installationRow,
	ISSUER,
	OAUTH_RESOURCE,
	protocolRow,
	serviceRow,
	verifyRequest,
} from './helpers'

/** An installation entry as a producer writes it on the wire: no scheme, since the parser defaults it. */
const entryWith = (fields: Record<string, unknown>) => ({
	id: 'a',
	hosts: ['a.test'],
	upstream: 'a:1',
	installation: true,
	endpoints: [],
	reservedPrefixes: [],
	...fields,
})

const withHost = (host: string) => ({ apps: [entryWith({ hosts: [host] })] })

const PUBLIC = protocolRow('/public/*')
const API = serviceRow('/api/*', ['machine'])
const CONSOLE = serviceRow('/*', ['human'])
const VALID = { apps: [entryWith({ id: 'app-one', hosts: ['One.Example.com'], upstream: 'one:3000', endpoints: [PUBLIC, API, CONSOLE] })] }

describe('parseProxyManifest — accepts', () => {
	test('a well-formed manifest, preserving its rows exactly', () => {
		const app = parseProxyManifest(VALID)?.apps[0]
		expect(app?.endpoints).toEqual([PUBLIC, API, CONSOLE])
	})

	test('an application environment id <app>@<env>, the audience the proxy mints for', () => {
		const application = contractAppWith([], [], { id: 'notes@prod' })
		expect(parseProxyManifest({ apps: [application] })?.apps[0]?.id).toBe('notes@prod')
	})

	test('hosts are lower-cased', () => {
		expect(parseProxyManifest(VALID)?.apps[0]?.hosts).toEqual(['one.example.com'])
	})

	test('an empty endpoint table seals an entry', () => {
		expect(parseProxyManifest({ apps: [entryWith({})] })?.apps[0]?.endpoints).toEqual([])
	})

	test('the literal hostnames a deployment actually names', () => {
		for (const host of ['app.example.com', 'localhost', 'control.fabrika.localhost', 'proxy-292c-8080.prg1.zerops.app', '127.0.0.1', 'a'.repeat(63)]) {
			expect(parseProxyManifest(withHost(host))?.apps[0]?.hosts).toEqual([host])
		}
	})

	test('an empty app list', () => {
		expect(parseProxyManifest({ apps: [] })).toEqual({ apps: [] })
	})

	test('an empty app list denies every forwarded request', async () => {
		const manifest = parseProxyManifest({ apps: [] })
		if (manifest === null) throw new Error('test manifest rejected')
		const verify = createVerifyService({ manifest, iam: new FakeIam({}), issuer: ISSUER })
		expect((await verify(verifyRequest({ app: 'anything' }))).status).toBe(403)
	})

	test('the JSON codec round-trips a manifest', () => {
		const manifest = parseProxyManifest(VALID)
		if (manifest === null) throw new Error('test manifest rejected')
		expect(parseProxyManifestJson(encodeProxyManifestJson(manifest))).toEqual(manifest)
	})
})

describe('scheme — the scheme the BROWSER speaks, which no header can supply', () => {
	const withScheme = (scheme?: unknown) => ({ apps: [entryWith(scheme === undefined ? {} : { scheme })] })

	test('an absent scheme is https — saying nothing gives you the safe value', () => {
		expect(parseProxyManifest(withScheme())?.apps[0]?.scheme).toBe('https')
	})

	test('an explicit http survives, for local development', () => {
		expect(parseProxyManifest(withScheme('http'))?.apps[0]?.scheme).toBe('http')
	})

	test('an unrecognised scheme is rejected rather than coerced', () => {
		// Load-bearing for ADR-0022: this scheme builds the login bounce and the handoff callback.
		expect(parseProxyManifest(withScheme('ftp'))).toBeNull()
		expect(parseProxyManifest(withScheme('HTTPS'))).toBeNull()
	})

	test('legacy non-string scheme values default to https', () => {
		for (const scheme of [null, false, 1, {}, []]) {
			expect(parseProxyManifest(withScheme(scheme))?.apps[0]?.scheme).toBe('https')
		}
	})
})

describe('parseProxyManifest — rejects', () => {
	const { id: _id, ...withoutId } = entryWith({})
	const { upstream: _upstream, ...withoutUpstream } = entryWith({})
	const { endpoints: _endpoints, ...withoutTable } = entryWith({})
	const bad: [string, unknown][] = [
		['a non-object', 'nope'],
		['null', null],
		['a missing apps array', {}],
		['an app with no id', { apps: [withoutId] }],
		['an app with no endpoint table', { apps: [withoutTable] }],
		['an app of no form', { apps: [{ id: 'a', hosts: ['a'], upstream: 'a:1' }] }],
		['an app id with @ that is not <app>@<env>', { apps: [contractAppWith([], [], { id: 'notes@' })] }],
		['an app id with two @', { apps: [contractAppWith([], [], { id: 'notes@prod@eu' })] }],
		['an app with no hosts', { apps: [entryWith({ hosts: [] })] }],
		['an app with no upstream', { apps: [withoutUpstream] }],
		['duplicate app ids', { apps: [entryWith({ hosts: ['x'] }), entryWith({ hosts: ['y'] })] }],
		['an unknown row kind', { apps: [entryWith({ endpoints: [{ ...PUBLIC, kind: 'admin' }] })] }],
		['a relative row path', { apps: [entryWith({ endpoints: [protocolRow('api/*')] })] }],
		['one bad row among good ones', { apps: [entryWith({ endpoints: [PUBLIC, { ...API, kind: 'nonsense' }] })] }],
		// Uniqueness is a manifest rule, not a generator rule: a runtime load must refuse the same thing.
		['two apps claiming one host', { apps: [entryWith({ hosts: ['same.example.com'] }), entryWith({ id: 'b', hosts: ['SAME.example.com'] })] }],
		['one app claiming a host twice', { apps: [entryWith({ hosts: ['x.test', 'X.test'] })] }],
		['a host carrying a port, which could never match', withHost('x.test:8080')],
		// Caddy's host matcher reads `*` as a wildcard LABEL, so any of these would answer for hosts this
		// app never declared — every sibling app behind the same proxy included.
		['a bare wildcard host', withHost('*')],
		['a wildcard label', withHost('*.example.com')],
		['a Caddy placeholder', withHost('{http.request.host}')],
		['a host with a space', withHost('ex ample.com')],
		['a host with a glob question mark', withHost('a?.example.com')],
		['an empty label', withHost('a..b')],
		['a label starting with a hyphen', withHost('-a.b')],
		['a trailing dot', withHost('a.b.')],
		['an IDN literal, which the wire carries as punycode or not at all', withHost('münchen.example')],
		['a label over 63 characters', withHost(`${'a'.repeat(64)}.example.com`)],
		['a host over 253 characters', withHost(Array.from({ length: 5 }, () => 'a'.repeat(50)).join('.'))],
	]

	for (const [name, value] of bad) {
		test(name, () => {
			expect(parseProxyManifest(value)).toBeNull()
		})
	}

	test('malformed JSON', () => {
		expect(parseProxyManifestJson('{')).toBeNull()
	})
})

describe('strictness — a key the proxy does not read is refused, never ignored', () => {
	const application = contractAppWith([], [], { id: 'notes@prod' })
	const entry = installationAppWith([PUBLIC])

	test('the entries parse without the key', () => {
		expect(parseProxyManifest({ apps: [application] })).not.toBeNull()
		expect(parseProxyManifest({ apps: [entry] })).not.toBeNull()
	})

	test.each<[string, unknown]>([
		['gates on a contract entry', { ...application, gates: { rules: [] } }],
		['gates on an installation entry', { ...entry, gates: { rules: [] } }],
		['gates in place of an endpoint table', { id: 'a', hosts: ['a.test'], upstream: 'a:1', gates: { rules: [] } }],
		['an unknown key on a contract entry', { ...application, extra: true }],
		['an unknown key on an installation entry', { ...entry, extra: true }],
		['an unknown key on an installation row', { ...entry, endpoints: [{ ...PUBLIC, extra: true }] }],
	])('refuses %s', (_name, app) => {
		expect(parseProxyManifest({ apps: [app] })).toBeNull()
	})

	test('refuses an unknown key beside the apps', () => {
		expect(parseProxyManifest({ apps: [entry], extra: true })).toBeNull()
	})
})

// The manifest is the authority on hosts (ADR-0022): both compositions load it, and on Zerops ONE Caddy
// fronts every app in a namespace, so a host that is a pattern rather than a name is a hijack primitive.
describe('isProxyHost', () => {
	test('accepts a literal LDH hostname and the longest legal label', () => {
		expect(isProxyHost('app.example.com')).toBe(true)
		expect(isProxyHost('a-b.c-d.example')).toBe(true)
		expect(isProxyHost('a'.repeat(63))).toBe(true)
	})

	test('refuses every character a matcher could read as a pattern', () => {
		for (const host of ['*', '*.example.com', '{http.request.host}', 'a?.example.com', 'ex ample.com', 'a/b', 'a:1', 'a@b', 'a\tb']) {
			expect(isProxyHost(host)).toBe(false)
		}
	})

	test('refuses malformed labels and lengths', () => {
		for (const host of ['', '.', 'a..b', '-a.b', 'a-.b', 'a.b.', `${'a'.repeat(64)}.b`, Array.from({ length: 5 }, () => 'a'.repeat(50)).join('.')]) {
			expect(isProxyHost(host)).toBe(false)
		}
	})

	test('judges the lower-cased form: the predicate refuses uppercase, the parser normalises before asking', () => {
		expect(isProxyHost('EXAMPLE.com')).toBe(false)
		expect(parseProxyManifest(withHost('EXAMPLE.com'))?.apps[0]?.hosts).toEqual(['example.com'])
	})
})

describe('contract apps — the endpoint table', () => {
	const invite = {
		id: 'api.workspaces.invite',
		source: { kind: 'mount', name: 'api' },
		kind: 'mutation',
		method: 'POST',
		path: '/api/workspaces.invite',
		callers: ['human'],
		requirement: { kind: 'action', action: 'notes.admin', access: { form: 'in', dimension: 'workspace', from: 'workspaceId' } },
		admission: { contentTypes: ['application/json'], maxBytes: null },
		input: null,
		output: null,
	} satisfies EndpointRow
	const site = {
		id: 'site',
		source: { kind: 'mount', name: 'site' },
		kind: 'public-spa',
		method: 'GET',
		path: '/site/*',
		callers: [],
		requirement: null,
		admission: null,
		input: null,
		output: null,
	} satisfies EndpointRow
	const artifact: ContractArtifact = {
		...notesArtifact,
		endpoints: [...notesArtifact.endpoints, invite, site],
		csp: { ...notesArtifact.csp, connectSrc: [{ origin: 'https://api.maps.example', purpose: 'the map search' }] },
	}
	const app = { id: 'notes@prod', hosts: ['notes.example.com'], upstream: 'notes:3000', ...contractProxyTable(artifact) }

	test('contractProxyTable carries every row with its digest, the reserved prefixes and the contract digest', () => {
		const table = contractProxyTable(artifact)
		expect(table.endpoints.map((row) => row.id)).toEqual(artifact.endpoints.map((row) => row.id))
		expect(table.endpoints.every((row) => isDigest(row.digest))).toBe(true)
		expect(table.reservedPrefixes).toEqual([...artifact.reservedPrefixes])
		expect(table.snapshot).toBe(contractDigest(artifact))
		expect(table.csp).toEqual({
			connectSrc: ['https://api.maps.example'],
			imgSrc: [],
			frameAncestors: [],
			scriptSrc: [],
			styleSrc: [],
			fontSrc: [],
			frameSrc: [],
		})
	})

	test('a manifest written before script and frame origins existed parses with none', () => {
		const { scriptSrc: _script, frameSrc: _frame, ...older } = app.csp
		expect(parseProxyManifest({ apps: [{ ...app, csp: older }] })?.apps[0]).toEqual({ ...app, scheme: 'https' })
	})

	test('a contract that names script and frame origins carries them', () => {
		const widget = { origin: 'https://challenges.cloudflare.com', purpose: 'the turnstile challenge' }
		const table = contractProxyTable({ ...artifact, csp: { ...artifact.csp, scriptSrc: [widget], frameSrc: [widget] } })
		expect(table.csp.scriptSrc).toEqual(['https://challenges.cloudflare.com'])
		expect(table.csp.frameSrc).toEqual(['https://challenges.cloudflare.com'])
		expect(parseProxyManifest({ apps: [{ ...app, ...table }] })?.apps[0]).toEqual({ ...app, ...table, scheme: 'https' })
	})

	test('a manifest written before style and font origins existed parses with none', () => {
		const { styleSrc: _style, fontSrc: _font, ...older } = app.csp
		expect(parseProxyManifest({ apps: [{ ...app, csp: older }] })?.apps[0]).toEqual({ ...app, scheme: 'https' })
	})

	test('a contract that names style and font origins carries them', () => {
		const stylesheet = { origin: 'https://fonts.googleapis.com', purpose: 'the typeface stylesheet' }
		const fonts = { origin: 'https://fonts.gstatic.com', purpose: 'the typeface files' }
		const table = contractProxyTable({ ...artifact, csp: { ...artifact.csp, styleSrc: [stylesheet], fontSrc: [fonts] } })
		expect(table.csp.styleSrc).toEqual(['https://fonts.googleapis.com'])
		expect(table.csp.fontSrc).toEqual(['https://fonts.gstatic.com'])
		expect(parseProxyManifest({ apps: [{ ...app, ...table }] })?.apps[0]).toEqual({ ...app, ...table, scheme: 'https' })
	})

	test("only a challenge widget's blob: workers add workerSrc, and the manifest of every other contract has none", () => {
		expect('workerSrc' in contractProxyTable(artifact).csp).toBe(false)
		const workers = { origin: 'blob:', purpose: 'the workers of the altcha challenge' }
		const table = contractProxyTable({ ...artifact, csp: { ...artifact.csp, workerSrc: [workers] } })
		expect(table.csp.workerSrc).toEqual(['blob:'])
		expect(parseProxyManifest({ apps: [{ ...app, ...table }] })?.apps[0]).toEqual({ ...app, ...table, scheme: 'https' })
	})

	test('only a contract that declares the camera or WebAssembly carries it, and every other entry has neither key', () => {
		const plain = contractProxyTable(artifact).csp
		expect('camera' in plain || 'wasm' in plain).toBe(false)
		const table = contractProxyTable({
			...artifact,
			csp: { ...artifact.csp, camera: { purpose: 'scan barcodes' }, wasm: { purpose: 'decode barcodes' } },
		})
		expect(table.csp.camera).toBe(true)
		expect(table.csp.wasm).toBe(true)
		expect(parseProxyManifest({ apps: [{ ...app, ...table }] })?.apps[0]).toEqual({ ...app, ...table, scheme: 'https' })
	})

	test('a directive may name 16 origins', () => {
		const imgSrc = Array.from({ length: MAX_CSP_ORIGINS }, (_, index) => `https://tiles${index}.example`)
		expect(MAX_CSP_ORIGINS).toBe(16)
		expect(parseProxyManifest({ apps: [{ ...app, csp: { ...app.csp, imgSrc } }] })).not.toBeNull()
	})

	test('an Operations ingest origin parses on http and https', () => {
		for (const operationsOrigin of ['https://operations.example.com', 'http://operations.fabrika.localhost']) {
			expect(parseProxyManifest({ apps: [{ ...app, operationsOrigin }] })?.apps[0]).toEqual({ ...app, scheme: 'https', operationsOrigin })
		}
	})

	test('a delegation marks exactly the members.manage and creates endpoints', () => {
		const delegated = contractProxyTable(artifact).endpoints.filter((row) => row.delegation !== null).map((row) => [row.id, row.delegation])
		expect(delegated).toEqual([['api.workspaces.create', 'creates'], ['api.workspaces.invite', 'members']])
	})

	test('a table the producer emitted parses unchanged', () => {
		const parsed = parseProxyManifest({ apps: [app] })
		const parsedApp = parsed?.apps[0]
		expect(parsedApp !== undefined && isApplicationEntry(parsedApp)).toBe(true)
		expect(parsed).toEqual({ apps: [{ ...app, scheme: 'https' }] })
	})

	const [first, ...rest] = app.endpoints
	if (first === undefined) throw new Error('fixture has no endpoint')
	test.each<[string, unknown]>([
		['a digest that does not match its rules', { ...app, endpoints: [{ ...first, path: '/api/other' }, ...rest] }],
		['a digest that is not a digest', { ...app, endpoints: [{ ...first, digest: 'abc' }, ...rest] }],
		['a field the proxy does not understand', { ...app, endpoints: [{ ...first, extra: true }, ...rest] }],
		['a row without its delegation', {
			...app,
			endpoints: [Object.fromEntries(Object.entries(first).filter(([key]) => key !== 'delegation')), ...rest],
		}],
		['callers on an anonymous kind', {
			...app,
			endpoints: app.endpoints.map((row) => row.requirement === null ? { ...row, callers: ['human'] } : row),
		}],
		['a duplicate endpoint', { ...app, endpoints: [first, ...app.endpoints] }],
		['an invalid reserved prefix', { ...app, reservedPrefixes: ['/api/'] }],
		['a snapshot that is not a digest', { ...app, snapshot: 'v1' }],
		['OAuth resources on a contract app', { ...app, oauthResources: [] }],
		['an unknown caller kind', { ...app, endpoints: [{ ...first, callers: ['job'] }, ...rest] }],
		['a CSP origin that is not https', { ...app, csp: { ...app.csp, imgSrc: ['http://tiles.example'] } }],
		['a CSP origin with a path', { ...app, csp: { ...app.csp, connectSrc: ['https://api.example/v1'] } }],
		['a CSP wildcard', { ...app, csp: { ...app.csp, frameAncestors: ['https://*.example.com'] } }],
		['a script origin that is not https', { ...app, csp: { ...app.csp, scriptSrc: ['http://widgets.example'] } }],
		['a wildcard script origin', { ...app, csp: { ...app.csp, scriptSrc: ['https://*.example.com'] } }],
		['a frame origin that is not https', { ...app, csp: { ...app.csp, frameSrc: ['http://widgets.example'] } }],
		['a wildcard frame origin', { ...app, csp: { ...app.csp, frameSrc: ['https://*.example.com'] } }],
		['a 17th frame origin', {
			...app,
			csp: { ...app.csp, frameSrc: Array.from({ length: MAX_CSP_ORIGINS + 1 }, (_, index) => `https://frame${index}.example`) },
		}],
		['a style origin that is not https', { ...app, csp: { ...app.csp, styleSrc: ['http://fonts.example'] } }],
		['a wildcard font origin', { ...app, csp: { ...app.csp, fontSrc: ['https://*.example.com'] } }],
		['a worker origin', { ...app, csp: { ...app.csp, workerSrc: ['https://workers.example'] } }],
		['a worker source beside blob:', { ...app, csp: { ...app.csp, workerSrc: ['blob:', 'data:'] } }],
		['an empty worker directive', { ...app, csp: { ...app.csp, workerSrc: [] } }],
		['a camera that is not true', { ...app, csp: { ...app.csp, camera: false } }],
		['a camera that names an origin', { ...app, csp: { ...app.csp, camera: 'https://camera.example' } }],
		['WebAssembly that is not true', { ...app, csp: { ...app.csp, wasm: 'yes' } }],
		['a 17th origin in one directive', {
			...app,
			csp: { ...app.csp, imgSrc: Array.from({ length: MAX_CSP_ORIGINS + 1 }, (_, index) => `https://tiles${index}.example`) },
		}],
		['a CSP source that would end the directive', { ...app, csp: { ...app.csp, connectSrc: ["https://a.example; script-src 'unsafe-inline'"] } }],
		['a table without its CSP origins', Object.fromEntries(Object.entries(app).filter(([key]) => key !== 'csp'))],
		['an Operations origin with a path', { ...app, operationsOrigin: 'https://operations.example.com/api' }],
		['a delegation its digest does not cover', {
			...app,
			endpoints: app.endpoints.map((row) => row.id === 'api.me' ? { ...row, delegation: 'members' } : row),
		}],
	])('refuses %s', (_name, candidate) => {
		expect(parseProxyManifest({ apps: [candidate] })).toBeNull()
	})

	// Each row carries its true digest, so only the fixed GET form of the kind refuses it.
	test.each<[string, ReturnType<typeof anonymousRow>]>([
		['the method POST', anonymousRow({ id: 'site', kind: 'public-spa', method: 'POST', path: '/site/*', admission: null })],
		[
			'a body admission',
			anonymousRow({
				id: 'site',
				kind: 'public-spa',
				method: 'GET',
				path: '/site/*',
				admission: { contentTypes: ['application/json'], maxBytes: 1024 },
			}),
		],
	])('refuses a public-spa row with %s', (_name, row) => {
		expect(parseProxyManifest({ apps: [{ ...app, endpoints: [...app.endpoints.filter((other) => other.id !== 'site'), row] }] })).toBeNull()
	})

	test('reads the file-response profile of a procedure, and refuses it on any other row', () => {
		const file = endpointRow({
			id: 'api.reports.file',
			kind: 'query',
			method: 'GET',
			path: '/api/reports.file',
			callers: ['human'],
			requirement: { kind: 'member' },
			admission: null,
			response: 'file',
		})
		expect(parseProxyManifest({ apps: [{ ...app, endpoints: [...app.endpoints, file] }] })?.apps[0]).toMatchObject({
			endpoints: expect.arrayContaining([file]),
		})
		const shown = endpointRow({
			id: 'api.reports.feed',
			kind: 'query',
			method: 'GET',
			path: '/api/reports.feed',
			callers: ['human'],
			requirement: { kind: 'member' },
			admission: null,
			response: 'inline-file',
		})
		expect(parseProxyManifest({ apps: [{ ...app, endpoints: [...app.endpoints, shown] }] })?.apps[0]).toMatchObject({
			endpoints: expect.arrayContaining([shown]),
		})
		// An unknown profile is refused whole, never read as a download or as inline.
		const unknown = { ...file, response: 'inline' }
		expect(parseProxyManifest({ apps: [{ ...app, endpoints: [...app.endpoints, unknown] }] })).toBeNull()
		const spa = endpointRow({
			id: 'web.file',
			kind: 'spa',
			method: 'GET',
			path: '/files/*',
			callers: ['human'],
			requirement: { kind: 'member' },
			admission: null,
			response: 'file',
		})
		expect(parseProxyManifest({ apps: [{ ...app, endpoints: [...app.endpoints, spa] }] })).toBeNull()
	})

	test("reads a public GET query's cache, its digest covering it, and refuses it on any other row", () => {
		const rules: Parameters<typeof anonymousRow>[0] = {
			id: 'api.catalog.products',
			kind: 'public',
			method: 'GET',
			path: '/api/catalog.products',
			admission: null,
		}
		const products = anonymousRow(rules)
		const cached = anonymousRow({ ...rules, cache: { maxAgeSeconds: 60 } })
		expect(cached.digest).not.toBe(products.digest)
		expect(parseProxyManifest({ apps: [{ ...app, endpoints: [...app.endpoints, cached] }] })?.apps[0]).toMatchObject({
			endpoints: expect.arrayContaining([cached]),
		})
		const posted = anonymousRow({ ...rules, method: 'POST', cache: 'immutable' })
		const form = anonymousRow({ id: 'signup', kind: 'form', method: 'POST', path: '/signup', admission: null, cache: 'immutable' })
		const forever = anonymousRow({ ...rules, cache: { maxAgeSeconds: 31536001 } })
		for (const row of [posted, form, forever]) {
			expect(parseProxyManifest({ apps: [{ ...app, endpoints: [...app.endpoints, row] }] })).toBeNull()
		}
	})
})

describe('contract apps — an anyOf requirement', () => {
	const rules = {
		id: 'api.cash.detail',
		kind: 'query',
		method: 'POST',
		path: '/api/cash.detail',
		callers: ['human'],
		admission: { contentTypes: ['application/json'], maxBytes: null },
	} as const
	const withActions = (actions: readonly [string, string, ...string[]]) =>
		endpointRow({ ...rules, requirement: { kind: 'anyOf', actions, access: { form: 'app' } } })
	const parsedWith = (row: unknown) => parseProxyManifest({ apps: [{ ...contractAppWith([]), endpoints: [row] }] })
	const actions = (count: number): [string, string, ...string[]] => {
		const names = Array.from({ length: count }, (_, index) => `cash.a${String(index).padStart(2, '0')}`)
		const [first = '', second = '', ...rest] = names
		return [first, second, ...rest]
	}

	test('accepts a sorted list of two to sixteen distinct actions, as the producer emits it', () => {
		for (const row of [withActions(['cash.audit', 'cash.read']), withActions(actions(16))]) {
			expect(parsedWith(row)?.apps[0]).toMatchObject({ endpoints: [row] })
		}
	})

	// Each refused row carries its true digest, so only the list rule refuses it.
	test.each<[string, [string, string, ...string[]]]>([
		['an unsorted list', ['cash.read', 'cash.audit']],
		['a duplicate action', ['cash.audit', 'cash.audit']],
		['a 17th action', actions(17)],
	])('refuses %s', (_name, list) => {
		expect(parsedWith(withActions(list))).toBeNull()
	})

	test('refuses a single action, which is the app form', () => {
		const two = withActions(['cash.audit', 'cash.read'])
		// The digest of a row the types cannot express, computed as requirementDigest computes it; the first line proves the recipe.
		const digestOf = (requirement: unknown) =>
			`sha256:${
				sha256Hex(
					canonicalJson({
						kind: rules.kind,
						method: rules.method,
						path: rules.path,
						callers: rules.callers,
						requirement,
						admission: rules.admission,
						delegation: null,
					}),
				)
			}`
		expect(digestOf(two.requirement)).toBe(two.digest)
		const requirement = { kind: 'anyOf', actions: ['cash.audit'], access: { form: 'app' } }
		expect(parsedWith({ ...two, requirement, digest: digestOf(requirement) })).toBeNull()
	})
})

describe('contract apps — a relay row (ADR-0100)', () => {
	const RELAY_BODY = { contentTypes: [RELAY_CONTENT_TYPE], maxBytes: 10_485_760 } as const
	const rules = { id: 'cli.put', kind: 'relay', method: 'PUT', path: '/cli/*', admission: RELAY_BODY, authorization: 'forward' } as const
	const relay = anonymousRow(rules)
	// The table reserves the row's own prefix, so a refusal below is the row's.
	const reservedOf = (row: unknown): string[] => {
		const path = typeof row === 'object' && row !== null && 'path' in row ? row.path : undefined
		return typeof path === 'string' && path.endsWith('/*') ? [path.slice(0, -'/*'.length)] : []
	}
	const parses = (row: unknown): boolean => parseProxyManifest({ apps: [{ ...contractAppWith([], reservedOf(row)), endpoints: [row] }] }) !== null

	test('parses unchanged for every relay method, up to the largest body', () => {
		const rows = RELAY_METHODS.map((method) => anonymousRow({ ...rules, id: `cli.${method.toLowerCase()}`, method }))
		const app = contractAppWith(rows, ['/cli'])
		expect(parseProxyManifest({ apps: [app] })).toEqual({ apps: [app] })
		expect(RELAY_MAX_BYTES).toBe(104_857_600)
		expect(parses(anonymousRow({ ...rules, admission: { contentTypes: [RELAY_CONTENT_TYPE], maxBytes: RELAY_MAX_BYTES } }))).toBe(true)
	})

	// Each refused row carries its true digest, so only the relay's form refuses it.
	test.each<[string, Parameters<typeof anonymousRow>[0]]>([
		["no forwarding of the caller's Authorization", { id: rules.id, kind: rules.kind, method: rules.method, path: rules.path, admission: RELAY_BODY }],
		['no admission', { ...rules, admission: null }],
		['no body limit', { ...rules, admission: { contentTypes: [RELAY_CONTENT_TYPE], maxBytes: null } }],
		['a body limit above 100 MiB', { ...rules, admission: { contentTypes: [RELAY_CONTENT_TYPE], maxBytes: RELAY_MAX_BYTES + 1 } }],
		['an empty body limit', { ...rules, admission: { contentTypes: [RELAY_CONTENT_TYPE], maxBytes: 0 } }],
		['a fractional body limit', { ...rules, admission: { contentTypes: [RELAY_CONTENT_TYPE], maxBytes: 1.5 } }],
		['a named media type', { ...rules, admission: { contentTypes: ['application/octet-stream'], maxBytes: 1024 } }],
		['a named media type beside any', { ...rules, admission: { contentTypes: [RELAY_CONTENT_TYPE, 'application/json'], maxBytes: 1024 } }],
		['a literal path', { ...rules, path: '/cli' }],
		['a literal path below the prefix', { ...rules, path: '/cli/upload' }],
		['a parameter for its last segment', { ...rules, path: '/cli/:rest' }],
		['the whole host', { ...rules, path: '/*' }],
		["the framework's own prefix", { ...rules, path: '/__fabrika/*' }],
		["a path under the framework's own prefix", { ...rules, path: '/__fabrika/push/*' }],
		['a parameter in its prefix', { ...rules, path: '/cli/:x/*' }],
		['a cross-origin form for the environment', { ...rules, crossOrigin: 'environment' }],
		['a cross-origin form for any origin', { ...rules, crossOrigin: 'any' }],
		['a file answer', { ...rules, response: 'file' }],
		['a cached answer', { ...rules, method: 'GET', cache: { maxAgeSeconds: 60 } }],
	])('refuses a relay row with %s', (_name, fields) => {
		expect(parses(anonymousRow(fields))).toBe(false)
	})

	test('refuses a table that does not reserve the prefix of each relay row', () => {
		const spa = anonymousRow({ id: 'site', kind: 'public-spa', method: 'GET', path: '/*', admission: null })
		const other = anonymousRow({ ...rules, id: 'up.put', path: '/upstream/*' })
		const accepted = contractAppWith([relay, other, spa], ['/cli', '/upstream'])
		expect(parseProxyManifest({ apps: [accepted] })).toEqual({ apps: [accepted] })
		for (const reservedPrefixes of [[], ['/upstream'], ['/cli/'], ['/cli/*'], ['/cl'], ['/cli/x'], ['/CLI']]) {
			expect(parseProxyManifest({ apps: [{ ...accepted, reservedPrefixes }] })).toBeNull()
		}
		const table = { endpoints: [relay, spa], reservedPrefixes: [], snapshot: accepted.snapshot, csp: accepted.csp }
		expect(() => contractProxyEntry({ id: 'notes@prod', hosts: ['notes.example.com'], upstream: 'notes:3000', scheme: 'https', table })).toThrow(
			'(reservedPrefixes)',
		)
	})

	test('refuses a caller, a requirement or a delegation, under their true digest', () => {
		for (
			const fields of [
				{ callers: ['human'] as const, requirement: null, delegation: null },
				{ callers: [] as const, requirement: { kind: 'member' } as const, delegation: null },
				{ callers: [] as const, requirement: null, delegation: 'members' as const },
			]
		) {
			const row = { ...rules, ...fields }
			expect(parses({ ...row, digest: requirementDigest(row) })).toBe(false)
		}
	})

	test('refuses a method no relay declares, under its true digest', () => {
		// The digest of a row the types cannot express, computed as requirementDigest computes it; the first line proves the recipe.
		const digestOf = (method: string) =>
			`sha256:${
				sha256Hex(
					canonicalJson({
						kind: rules.kind,
						method,
						path: rules.path,
						callers: [],
						requirement: null,
						admission: RELAY_BODY,
						delegation: null,
						authorization: rules.authorization,
					}),
				)
			}`
		expect(digestOf(rules.method)).toBe(relay.digest)
		for (const method of ['*', 'HEAD', 'OPTIONS', 'put', 'TRACE']) {
			expect(parses({ ...relay, method, digest: digestOf(method) })).toBe(false)
		}
	})

	test('refuses a digest that does not describe it', () => {
		expect(parses({ ...relay, method: 'PATCH' })).toBe(false)
		expect(parses({ ...relay, admission: { ...RELAY_BODY, maxBytes: 1024 } })).toBe(false)
	})

	test.each(
		[
			['health', '/healthz'],
			['form', '/contact'],
			['webhook', '/hooks/mail/:bindingId'],
			['link-spa', '/s/*'],
			['public', '/api/notes.archive'],
			['public-spa', '/site/*'],
		] as const,
	)('refuses PUT, PATCH and DELETE on a %s row', (kind, path) => {
		expect(parses(anonymousRow({ id: 'x', kind, method: 'GET', path, admission: null }))).toBe(true)
		for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
			expect(parses(anonymousRow({ id: 'x', kind, method, path, admission: null }))).toBe(false)
		}
	})

	test.each(['query', 'mutation', 'spa', 'upload', 'download'] as const)('refuses PUT, PATCH and DELETE on a %s row', (kind) => {
		const row = (method: 'GET' | 'PUT' | 'PATCH' | 'DELETE') =>
			endpointRow({ id: 'x', kind, method, path: '/x', callers: ['human'], requirement: { kind: 'member' }, admission: null })
		expect(parses(row('GET'))).toBe(true)
		for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
			expect(parses(row(method))).toBe(false)
		}
	})

	test('refuses any media type on every other row, an installation row included', () => {
		const any = { contentTypes: [RELAY_CONTENT_TYPE], maxBytes: 1024 } as const
		expect(parses(anonymousRow({ id: 'x', kind: 'public', method: 'POST', path: '/x', admission: { ...any, contentTypes: ['text/plain'] } }))).toBe(
			true,
		)
		expect(parses(anonymousRow({ id: 'x', kind: 'public', method: 'POST', path: '/x', admission: any }))).toBe(false)
		expect(parses(anonymousRow({ id: 'x', kind: 'form', method: 'POST', path: '/x', admission: any }))).toBe(false)
		expect(parses(anonymousRow({ id: 'x', kind: 'webhook', method: 'POST', path: '/x/:bindingId', admission: any, authorization: 'forward' }))).toBe(
			false,
		)
		const upload = endpointRow({
			id: 'x',
			kind: 'upload',
			method: 'POST',
			path: '/x',
			callers: ['human'],
			requirement: { kind: 'member' },
			admission: any,
		})
		expect(parses(upload)).toBe(false)
		const protocol: InstallationAnonymousEndpoint = {
			id: 'x',
			kind: 'protocol',
			method: 'POST',
			path: '/x',
			callers: [],
			requirement: null,
			admission: any,
			oauth: null,
		}
		expect(parseProxyManifest({ apps: [installationAppWith([installationRow(protocol)])] })).toBeNull()
		const named = installationRow({ ...protocol, admission: { ...any, contentTypes: ['text/plain'] } })
		expect(parseProxyManifest({ apps: [installationAppWith([named])] })).not.toBeNull()
	})

	test("refuses the forwarding of Authorization on every anonymous row but a webhook's and a relay's", () => {
		const forwarding = {
			method: 'POST',
			path: '/x',
			admission: { contentTypes: ['application/json'], maxBytes: 1024 },
			authorization: 'forward',
		} as const
		for (const kind of ['form', 'public', 'health', 'link-spa'] as const) {
			expect(parses(anonymousRow({ ...forwarding, id: 'x', kind }))).toBe(false)
		}
		expect(parses(anonymousRow({ ...forwarding, id: 'x', kind: 'webhook', path: '/x/:bindingId' }))).toBe(true)
	})

	test('an installation row refuses PUT, PATCH and DELETE: its method * serves every method', () => {
		const rules: InstallationAnonymousEndpoint = {
			id: 'x',
			kind: 'protocol',
			method: 'POST',
			path: '/x/*',
			callers: [],
			requirement: null,
			admission: null,
			oauth: null,
		}
		expect(parseProxyManifest({ apps: [installationAppWith([installationRow(rules)])] })).not.toBeNull()
		for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
			expect(parseProxyManifest({ apps: [installationAppWith([installationRow({ ...rules, method })])] })).toBeNull()
		}
	})

	test('an installation entry has no relay row: its own forms serve every method', () => {
		expect(parseProxyManifest({ apps: [{ ...installationAppWith([]), endpoints: [{ ...relay, oauth: null }] }] })).toBeNull()
		expect(parseProxyManifest({ apps: [{ ...installationAppWith([]), endpoints: [relay] }] })).toBeNull()
	})

	test('contractProxyTable carries the forwarding onto the relay row, and the entry parses', () => {
		const endpoint = {
			...rules,
			source: { kind: 'mount', name: 'cli' },
			callers: [],
			requirement: null,
			input: null,
			output: null,
		} satisfies EndpointRow
		const table = contractProxyTable({
			...notesArtifact,
			endpoints: [...notesArtifact.endpoints, endpoint],
			reservedPrefixes: [...notesArtifact.reservedPrefixes, '/cli'],
		})
		expect(table.endpoints.find((row) => row.id === rules.id)).toEqual(relay)
		const entry = contractProxyEntry({ id: 'notes@prod', hosts: ['notes.example.com'], upstream: 'notes:3000', scheme: 'https', table })
		expect(parseProxyManifest({ apps: [entry] })).toEqual({ apps: [entry] })
	})
})

describe('installation entries — the forms no application may declare', () => {
	const mcpRules: InstallationCredentialedEndpoint = {
		id: 'mcp',
		kind: 'service',
		method: '*',
		path: '/mcp',
		callers: ['oauth'],
		requirement: { kind: 'authenticated' },
		admission: null,
		oauth: { scopes: ['mcp:read'] },
	}
	const adminRules: InstallationAnonymousEndpoint = {
		id: 'admin',
		kind: 'protocol',
		method: '*',
		path: '/admin/*',
		callers: [],
		requirement: null,
		admission: null,
		oauth: null,
	}
	const mcp = installationRow(mcpRules)
	const admin = installationRow(adminRules)
	const entry = installationAppWith([mcp, admin], [], { oauthResources: [OAUTH_RESOURCE] })
	const application = contractAppWith([], [], { id: 'notes@prod' })
	const parses = (app: unknown): boolean => parseProxyManifest({ apps: [app] }) !== null

	test('an installation entry parses unchanged, and only it is an installation service', () => {
		const parsed = parseProxyManifest({ apps: [entry] })
		expect(parsed).toEqual({ apps: [entry] })
		const parsedEntry = parsed?.apps[0]
		expect(parsedEntry !== undefined && isApplicationEntry(parsedEntry)).toBe(false)
	})

	// Rows with true digests and no `oauth` field, so each is refused for its form and not for a stray field.
	const anonymous = { id: 'x', path: '/x', callers: [], requirement: null, admission: null, delegation: null, oauth: null } as const
	const service = { id: 'x', path: '/x', admission: null, delegation: null, requirement: { kind: 'authenticated' } } as const
	const withoutScopes = (rules: InstallationEndpointRow) => {
		const { oauth: _oauth, ...row } = rules
		return { ...row, delegation: null, digest: requirementDigest({ ...rules, oauth: null, delegation: null }) }
	}

	test.each<[string, unknown]>([
		['the kind protocol', withoutScopes({ ...anonymous, kind: 'protocol', method: 'GET' })],
		['the method *', withoutScopes({ ...anonymous, kind: 'health', method: '*' })],
		[
			'the kind service with the requirement authenticated',
			withoutScopes({ ...service, kind: 'service', method: 'POST', callers: ['human'], oauth: null }),
		],
		['the caller oauth', { ...withoutScopes({ ...service, kind: 'service', method: 'POST', callers: ['oauth'], oauth: null }), kind: 'query' }],
	])('an application entry refuses %s', (_name, row) => {
		expect(parses({ ...application, endpoints: [row] })).toBe(false)
	})

	test('the same entry with an application row parses', () => {
		const health = { ...anonymous, kind: 'health', method: 'GET' } as const
		expect(parses({ ...application, endpoints: [withoutScopes(health)] })).toBe(true)
	})

	test('an application entry marked installation is refused, never read as either form', () => {
		expect(parses({ ...application, installation: true })).toBe(false)
	})

	test('an installation entry refuses an application environment id and what only an application carries', () => {
		expect(parses({ ...entry, id: 'notes@prod' })).toBe(false)
		expect(parses({ ...entry, snapshot: application.snapshot })).toBe(false)
		expect(parses({ ...entry, csp: application.csp })).toBe(false)
		expect(parses({ ...entry, operationsOrigin: 'https://errors.example.com' })).toBe(false)
	})

	test('an installation entry refuses an application kind', () => {
		const query = { ...admin, kind: 'query' }
		expect(parses({ ...entry, endpoints: [query] })).toBe(false)
	})

	test('an oauth row needs a registered resource on its path, and only scopes the resource supports', () => {
		expect(parses({ ...entry, oauthResources: undefined })).toBe(false)
		expect(parses({ ...entry, endpoints: [installationRow({ ...mcpRules, path: '/mcp/*' })] })).toBe(false)
		expect(parses({ ...entry, endpoints: [installationRow({ ...mcpRules, oauth: { scopes: ['admin'] } })] })).toBe(false)
		const alt = 'alt.example.com'
		const altResource = (path: string) => ({
			...OAUTH_RESOURCE,
			resource: `https://${alt}${path}`,
			resourceMetadata: `https://${alt}/.well-known/oauth-protected-resource${path}`,
		})
		const twoHosts = { ...entry, hosts: [HOST, alt] }
		expect(parses({ ...twoHosts, oauthResources: [OAUTH_RESOURCE, altResource('/other')] })).toBe(true)
		expect(parses({ ...twoHosts, oauthResources: [OAUTH_RESOURCE, altResource('/mcp')] })).toBe(false)
	})

	test('oauth scopes belong exactly to a row that admits oauth', () => {
		expect(parses({ ...entry, endpoints: [installationRow({ ...mcpRules, oauth: null })] })).toBe(false)
		expect(parses({ ...entry, endpoints: [installationRow({ ...mcpRules, callers: ['machine'] })] })).toBe(false)
	})

	test('a row whose digest does not describe its rules, its scopes included, is refused', () => {
		expect(parses({ ...entry, endpoints: [{ ...mcp, oauth: { scopes: ['mcp:write'] } }] })).toBe(false)
		expect(parses({ ...entry, endpoints: [{ ...admin, method: 'GET' }] })).toBe(false)
	})

	test('a * row and a row of another method on one path shape are ambiguous', () => {
		const get = installationRow({ ...adminRules, id: 'admin.get', method: 'GET' })
		expect(parses({ ...entry, endpoints: [mcp, admin, get] })).toBe(false)
	})
})

describe('serviceProxyTable — the manifest form of a service contract', () => {
	const mcp: InstallationCredentialedEndpoint = {
		id: 'mcp',
		kind: 'service',
		method: '*',
		path: '/mcp',
		callers: ['oauth'],
		requirement: { kind: 'authenticated' },
		admission: null,
		oauth: { scopes: ['mcp:read'] },
	}
	const rpc: InstallationCredentialedEndpoint = {
		id: 'rpc',
		kind: 'service',
		method: 'POST',
		path: '/api/rpc',
		callers: ['human', 'machine'],
		requirement: { kind: 'authenticated' },
		admission: { contentTypes: ['application/json'], maxBytes: null },
		oauth: null,
	}
	const health: InstallationAnonymousEndpoint = {
		id: 'health',
		kind: 'health',
		method: 'GET',
		path: '/healthz',
		callers: [],
		requirement: null,
		admission: null,
		oauth: null,
	}
	const service = { endpoints: [mcp, rpc, health], reservedPrefixes: ['/api'] }
	const placement: Pick<InstallationProxyApp, 'id' | 'hosts' | 'upstream' | 'scheme'> = {
		id: 'vozka',
		hosts: [HOST],
		upstream: 'control:3000',
		scheme: 'https',
	}

	test('without an authorization server it drops every row that admits oauth, so the entry parses without a resource', () => {
		const table = serviceProxyTable(service, { oauth: false })
		expect(table.endpoints.map((row) => row.id)).toEqual(['rpc', 'health'])
		expect(parseProxyManifest({ apps: [{ ...placement, ...table }] })).toEqual({ apps: [{ ...placement, ...table }] })
	})

	test('every row carries the digest of its rules, scopes included, and the entry is an installation entry', () => {
		const table = serviceProxyTable(service, { oauth: true })
		expect(table.installation).toBe(true)
		expect(table.reservedPrefixes).toEqual(['/api'])
		for (const row of table.endpoints) {
			expect(row.delegation).toBeNull()
			expect(row.digest).toBe(requirementDigest({ ...row, delegation: null }))
		}
		const parsed = parseProxyManifest({ apps: [{ ...placement, ...table, oauthResources: [OAUTH_RESOURCE] }] })
		const entry = parsed?.apps[0]
		expect(entry !== undefined && !isApplicationEntry(entry)).toBe(true)
	})
})

describe('contractProxyEntry', () => {
	const placement: ContractEntryPlacement = {
		id: 'notes@prod',
		hosts: ['notes.example.com'],
		upstream: 'notes:3000',
		scheme: 'https',
		table: contractProxyTable(notesArtifact),
	}

	test('builds the entry the manifest parser reads back, and omits an absent origin and an empty list', () => {
		const entry = contractProxyEntry({ ...placement, operationsOrigin: 'https://ingest.example.com', crossOrigins: ['https://partner.example.org'] })
		expect(entry).toMatchObject({ id: 'notes@prod', operationsOrigin: 'https://ingest.example.com', crossOrigins: ['https://partner.example.org'] })
		expect(parseProxyManifest({ apps: [entry] })).toEqual({ apps: [entry] })
		const bare = contractProxyEntry({ ...placement, crossOrigins: [] })
		expect(bare).not.toHaveProperty('operationsOrigin')
		expect(bare).not.toHaveProperty('crossOrigins')
	})

	test('refuses what the parser refuses, naming the field and never its value', () => {
		const refusal = (extra: { readonly operationsOrigin?: string; readonly crossOrigins?: readonly string[] }): string => {
			try {
				contractProxyEntry({ ...placement, ...extra })
			} catch (error) {
				return error instanceof Error ? error.message : ''
			}
			return 'accepted'
		}
		const keyed = refusal({ operationsOrigin: 'https://ingest-key@ingest.example.com' })
		expect(keyed).toBe('proxy entry `notes@prod` is one the proxy manifest refuses (operationsOrigin)')
		expect(keyed).not.toContain('ingest-key')
		const keyedCross = refusal({ crossOrigins: ['https://partner-key@partner.example.org'] })
		expect(keyedCross).toContain('is one the proxy manifest refuses')
		expect(keyedCross).not.toContain('partner-key')
		expect(refusal({ crossOrigins: ['https://notes.example.com'] })).toContain('is one the proxy manifest refuses')
		expect(refusal({ crossOrigins: ['https://partner.example.org', 'https://partner.example.org'] })).toContain('is one the proxy manifest refuses')
	})
})

describe('the ops row — composed by the platform, never declared (ADR-0022 rule 3, ADR-0069)', () => {
	const application = { id: 'notes@prod', hosts: ['notes.example.com'], upstream: 'notes:3000' }
	const parses = (endpoints: unknown[]): boolean =>
		parseProxyManifest({ apps: [{ ...application, ...contractProxyTable(notesArtifact), endpoints }] }) !== null
	const declared = contractProxyTable(notesArtifact).endpoints
	const ops = opsProxyRow()
	const opsRules: InstallationAnonymousEndpoint = { ...ops, oauth: null }
	/** A row of `rules` under its true digest, without the `oauth` field, so a refusal is for the form and not the digest. */
	const digested = (rules: InstallationEndpointRow) => {
		const { oauth: _oauth, ...row } = rules
		return { ...row, delegation: null, digest: requirementDigest({ ...rules, delegation: null }) }
	}

	test('is the fixed row of the wire constants, with a stable digest', () => {
		expect(ops).toEqual({
			id: OPS_ROW_ID,
			kind: 'protocol',
			method: OPS_METHOD,
			path: OPS_ROW_PATH,
			callers: [],
			requirement: null,
			admission: { contentTypes: [OPS_CONTENT_TYPE], maxBytes: OPS_ROW_MAX_BYTES },
			delegation: null,
			digest: requirementDigest({ ...opsRules, delegation: null }),
		})
		expect(ops.path).toBe('/__fabrika/ops/*')
		expect(OPS_ROW_MAX_BYTES).toBe(65_536)
		// Pinned: the framework compares X-Fabrika-Endpoint with it, so a change here is a protocol change (ADR-0062).
		expect(ops.digest).toBe('sha256:73fd93b3d4842780469c7162157ff92385fe9a67b52e4d3d09f180437dfa0464')
		expect(opsProxyRow()).toEqual(ops)
	})

	test('contractProxyTable adds it only behind the option, and changes nothing else', () => {
		const plain = contractProxyTable(notesArtifact)
		const composed = contractProxyTable(notesArtifact, contractDigest(notesArtifact), { ops: true })
		expect(plain.endpoints.some((row) => row.id === OPS_ROW_ID)).toBe(false)
		expect(contractProxyTable(notesArtifact, contractDigest(notesArtifact), { ops: false })).toEqual(plain)
		expect(composed).toEqual({ ...plain, endpoints: [...plain.endpoints, ops] })
	})

	test('an application table parses with it in its composed form', () => {
		const table = contractProxyTable(notesArtifact, contractDigest(notesArtifact), { ops: true })
		const entry = contractProxyEntry({ ...application, scheme: 'https', table })
		expect(parseProxyManifest({ apps: [entry] })).toEqual({ apps: [entry] })
		expect(parses([...declared, ops])).toBe(true)
	})

	test.each<[string, InstallationEndpointRow]>([
		['another id', { ...opsRules, id: 'ops' }],
		['another kind, which would make it an application row at a platform path', { ...opsRules, kind: 'health' }],
		['another method', { ...opsRules, method: 'GET' }],
		['every method', { ...opsRules, method: '*' }],
		['another path', { ...opsRules, path: '/__fabrika/ops/inspect' }],
		['a path outside the prefix', { ...opsRules, path: '/ops/*' }],
		['no admission', { ...opsRules, admission: null }],
		['another content type', { ...opsRules, admission: { contentTypes: ['text/plain'], maxBytes: OPS_ROW_MAX_BYTES } }],
		['a second content type', { ...opsRules, admission: { contentTypes: [OPS_CONTENT_TYPE, 'text/plain'], maxBytes: OPS_ROW_MAX_BYTES } }],
		['another body limit', { ...opsRules, admission: { contentTypes: [OPS_CONTENT_TYPE], maxBytes: 1_048_576 } }],
		['no body limit', { ...opsRules, admission: { contentTypes: [OPS_CONTENT_TYPE], maxBytes: null } }],
	])('is refused with %s, under its true digest', (_name, rules) => {
		expect(parses([...declared, digested(rules)])).toBe(false)
	})

	// No digest describes these forms on a protocol row, so each keeps the canonical one; the strict row refuses the field.
	test.each<[string, Record<string, unknown>]>([
		['a caller', { callers: ['machine'] }],
		['a requirement', { requirement: { kind: 'member' } }],
		['a delegation', { delegation: 'members' }],
		['a cross-origin form', { crossOrigin: 'environment' }],
		["the forwarding of a webhook's Authorization", { authorization: 'forward' }],
		['a file answer', { response: 'file' }],
		['a file answer shown inline', { response: 'inline-file' }],
		['an oauth field', { oauth: null }],
	])('is refused with %s', (_name, fields) => {
		expect(parses([...declared, { ...ops, ...fields }])).toBe(false)
	})

	test('is refused with a digest that does not describe it, or without one', () => {
		expect(parses([...declared, { ...ops, digest: `sha256:${'0'.repeat(64)}` }])).toBe(false)
		const { digest: _digest, ...undigested } = ops
		expect(parses([...declared, undigested])).toBe(false)
	})

	test('any other protocol row on an application table stays refused', () => {
		const hook: InstallationAnonymousEndpoint = { ...opsRules, id: 'hook', path: '/hook' }
		expect(parses([...declared, digested(hook)])).toBe(false)
		expect(parses([...declared, digested({ ...hook, admission: null })])).toBe(false)
	})

	test('is served once: a second copy makes the table ambiguous', () => {
		expect(parses([...declared, ops, ops])).toBe(false)
	})
})
