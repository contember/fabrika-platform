// A relay mount (ADR-0100) in the contract: the rows, mount, declared site and workload `buildArtifact` writes for
// it, every declaration it refuses, and every hand-edited artifact the parser refuses. The runtime that serves it is
// tested beside the runtime.

import {
	buildArtifact,
	compileContract,
	contractArtifactSchema,
	type ContractDeclaration,
	ContractError,
	defineApp,
	defineVocabulary,
	describeContract,
	type MountDeclaration,
	parseContractArtifact,
	parseEncodedArtifact,
	RELAY_LIMITS,
	type RelayMountDeclaration,
	schemaFromContract,
} from '@fabrika/app/contract'
import { appSchemaSchema } from '@fabrika/auth'
import {
	type ContractArtifact,
	encodeArtifact,
	type EndpointRow,
	RELAY_MAX_BYTES,
	type RelayMethod,
	type RelayMountArtifact,
	type SchemaShape,
} from '@fabrika/auth-core'
import { tablePolicies } from '@fabrika/db/tables'
import { describe, expect, test } from 'bun:test'
import type { Schema } from '../contract/define'
import { Problems } from '../contract/problems'
import { describeSchema } from '../contract/schema-shape'
import { contract as kitContract } from './kit-fixture/fabrika.contract'
import { app } from './kit-fixture/src/app-kit'
import { companies } from './kit-fixture/src/companies/endpoints'
import { tables } from './kit-fixture/src/db/tables'
import { deals } from './kit-fixture/src/deals/endpoints'
import { pipeline } from './kit-fixture/src/exports'
import { github, ledger, ledgers } from './kit-fixture/src/hooks'
import { close } from './kit-fixture/src/jobs'
import { Bearer, Forwarded, Grant, Recorded, upstream } from './kit-fixture/src/relay'
import { shared } from './kit-fixture/src/shared'
import { contract as publicContract } from './public-fixture/fabrika.contract'
import { tables as publicTables } from './public-fixture/src/db/tables'

/** The kit fixture's contract with the relay mounted beside its other mounts. */
const relayContract = app.contract((c) => ({
	api: c.rpc('/api', { deals, companies, ledgers }),
	shared,
	github,
	ledger,
	health: c.health('/healthz'),
	jobs: { close },
	exports: { pipeline },
	upstream,
}))
const artifact = compileContract(relayContract, tables)
const policies = tablePolicies(tables)

function shapeOf(schema: Schema): SchemaShape {
	const shape = describeSchema(schema, 'test', new Problems())
	if (shape === null) throw new Error('the fixture holds schemas of the contract subset')
	return shape
}

function relayRow(id: string, method: RelayMethod): EndpointRow {
	return {
		id,
		source: { kind: 'mount', name: 'upstream' },
		kind: 'relay',
		method,
		path: '/upstream/*',
		callers: [],
		requirement: null,
		admission: { contentTypes: ['*/*'], maxBytes: 64 * 1024 * 1024 },
		input: null,
		output: null,
		authorization: 'forward',
	}
}

describe('a relay compiles to its rows, its mount, its site and its workload', () => {
	test('one anonymous row per method at <prefix>/*, any media type up to maxBytes, Authorization forwarded', () => {
		expect(artifact.endpoints.filter((row) => row.kind === 'relay')).toEqual([
			relayRow('upstream.delete', 'DELETE'),
			relayRow('upstream.get', 'GET'),
			relayRow('upstream.put', 'PUT'),
		])
	})

	test('the mount: its prefix, sorted methods, its handler time and each step with its schemas and time', () => {
		expect(artifact.mounts['upstream']).toEqual({
			kind: 'relay',
			prefix: '/upstream',
			methods: ['DELETE', 'GET', 'PUT'],
			timeoutMs: 120_000,
			steps: {
				authorize: { input: shapeOf(Bearer), output: shapeOf(Grant), timeoutMs: RELAY_LIMITS.step.defaultTimeoutMs },
				record: { input: shapeOf(Forwarded), output: shapeOf(Recorded), timeoutMs: 20_000 },
			},
		})
	})

	test('its prefix is reserved: a method it does not name never reaches the root SPA there', () => {
		expect(artifact.reservedPrefixes).toContain('/upstream')
	})

	test("the shared encoding writes its steps' schemas, without their null constraints, and decodes to the artifact", () => {
		const encoded = JSON.parse(JSON.stringify(encodeArtifact(artifact)))
		expect(JSON.stringify(relayMount(artifact).steps)).toContain(':null')
		expect(JSON.stringify(encoded.artifact.mounts.upstream.steps)).not.toContain(':null')
		expect(parseEncodedArtifact(encoded)).toEqual(artifact)
	})

	test('its site <mount>.relay holds its actions and its egress, and nothing else', () => {
		expect(artifact.declared?.['upstream.relay']).toEqual({
			sql: null,
			unscoped: {},
			connect: [],
			issues: null,
			actions: ['crm.read', 'crm.write'],
			egress: ['https://api.example.com'],
		})
	})

	test("IAM's schema has the relay as a public workload holding its actions", () => {
		expect(schemaFromContract(artifact).workloads?.filter((workload) => workload.name === 'upstream.relay')).toEqual([
			{ kind: 'public', name: 'upstream.relay', actions: ['crm.read', 'crm.write'] },
		])
	})

	test('IAM takes the schema of a relay whose actions no role grants, as for a public procedure', () => {
		const gateway = defineApp(defineVocabulary({
			app: 'gateway',
			dimensions: {},
			actions: { 'deploys.forward': 'Forward a deploy upstream', 'deploys.read': 'Read the deploys' },
			roles: { viewer: { grants: ['deploys.read'] } },
		}))
		const check = gateway.step({ input: Bearer, output: Grant }).handle(({ ctx }) => {
			ctx.app('deploys.forward')
			return { allowed: true, key: null }
		})
		const relay = gateway.relay('/deploys', { methods: ['POST'], actions: ['deploys.forward'], steps: { check } }).handle(() => new Response(null))
		const schema = schemaFromContract(compileContract(gateway.contract(() => ({ relay })), {}))
		expect(schema.workloads).toEqual([{ kind: 'public', name: 'relay.relay', actions: ['deploys.forward'] }])
		expect(appSchemaSchema.parse(schema)).toEqual(schema)
	})

	test('the relay adds to the artifact and changes nothing that was there', () => {
		const plain = compileContract(kitContract, tables)
		expect(artifact.endpoints.filter((row) => row.kind !== 'relay')).toEqual([...plain.endpoints])
		const { upstream: relay, ...mounts } = artifact.mounts
		expect(relay?.kind).toBe('relay')
		expect(mounts).toEqual(plain.mounts)
		const { 'upstream.relay': site, ...declared } = artifact.declared ?? {}
		expect(site).toBeDefined()
		expect(declared).toEqual(plain.declared ?? {})
	})

	test('defaults: a 10 MiB body, a 60 s handler and a 10 s step', () => {
		const step = app.step({ input: Bearer, output: Grant }).handle(() => ({ allowed: true, key: null }))
		const relay = app.relay('/plain', { methods: ['POST'], actions: ['crm.read'], steps: { step } }).handle(() => new Response(null))
		const compiled = compileContract(app.contract((c) => ({ api: c.rpc('/api', { deals }), shared, relay })), tables)
		expect(compiled.endpoints.find((row) => row.id === 'relay.post')?.admission).toEqual({
			contentTypes: ['*/*'],
			maxBytes: RELAY_LIMITS.defaultMaxBytes,
		})
		expect(compiled.mounts['relay']).toMatchObject({ timeoutMs: RELAY_LIMITS.defaultTimeoutMs, steps: { step: { timeoutMs: 10_000 } } })
		expect(compiled.declared?.['relay.relay']).toEqual({ sql: null, unscoped: {}, connect: [], issues: null, actions: ['crm.read'] })
	})
})

function describedRelay(): RelayMountDeclaration<SchemaShape> {
	const relay = describeContract(relayContract).mounts['upstream']
	if (relay?.kind !== 'relay') throw new Error('the fixture mounts its relay as upstream')
	return relay
}

/** The described contract with the relay's declaration changed: what the static reader could hand `buildArtifact`. */
function withRelay(change: (relay: RelayMountDeclaration<SchemaShape>) => RelayMountDeclaration<SchemaShape>): ContractDeclaration<SchemaShape> {
	const declaration = describeContract(relayContract)
	return { ...declaration, mounts: { ...declaration.mounts, upstream: change(describedRelay()) } }
}

function withMounts(change: (mounts: Readonly<Record<string, MountDeclaration<SchemaShape>>>) => Record<string, MountDeclaration<SchemaShape>>) {
	const declaration = describeContract(relayContract)
	return { ...declaration, mounts: change(declaration.mounts) }
}

function refusals(declaration: ContractDeclaration<SchemaShape>): readonly string[] {
	try {
		buildArtifact(declaration, policies)
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

const step = (relay: RelayMountDeclaration<SchemaShape>, name: string): RelayMountDeclaration<SchemaShape>['steps'][string] => {
	const found = relay.steps[name]
	if (found === undefined) throw new Error(`the fixture's relay has no step ${name}`)
	return found
}

describe('buildArtifact refuses a relay it cannot serve', () => {
	test('the described fixture builds', () => {
		expect(refusals(withRelay((relay) => relay))).toEqual([])
	})

	test.each<[string, (relay: RelayMountDeclaration<SchemaShape>) => RelayMountDeclaration<SchemaShape>, string]>([
		[
			'a relay at the root',
			(relay) => ({ ...relay, prefix: '/' }),
			"mount 'upstream': is a relay at '/', which would take every request of the application: serve it below a prefix of its own ('/upstream')",
		],
		[
			'a relay under the framework',
			(relay) => ({ ...relay, prefix: '/__fabrika/upstream' }),
			"mount 'upstream': '/__fabrika/upstream' is under /__fabrika",
		],
		['a prefix that is no literal path', (relay) => ({ ...relay, prefix: '/upstream/' }), "mount 'upstream': '/upstream/' is not a literal path"],
		[
			'a prefix that holds a parameter',
			(relay) => ({ ...relay, prefix: '/upstream/:tenant' }),
			"mount 'upstream': '/upstream/:tenant' is not a literal path",
		],
		['no method', (relay) => ({ ...relay, methods: [] }), "mount 'upstream': names no method"],
		['a method twice', (relay) => ({ ...relay, methods: ['GET', 'GET'] }), "mount 'upstream': methods lists 'GET' twice"],
		['a method no relay serves', (relay) => ({ ...relay, methods: ['HEAD'] }), "mount 'upstream': 'HEAD' is not a relay method"],
		['no action', (relay) => ({ ...relay, actions: [] }), "mount 'upstream': names no action"],
		[
			'an action the vocabulary lacks',
			(relay) => ({ ...relay, actions: ['crm.raed'] }),
			"mount 'upstream': 'crm.raed' is not an action of the contract",
		],
		['no step', (relay) => ({ ...relay, steps: {} }), "mount 'upstream': declares no step"],
		[
			'a step name the header cannot carry',
			(relay) => ({ ...relay, steps: { 'check-bearer': step(relay, 'authorize') } }),
			"mount 'upstream' step 'check-bearer': is not a step name",
		],
		[
			'a body above the ceiling',
			(relay) => ({ ...relay, limits: { maxBytes: RELAY_MAX_BYTES + 1 } }),
			`mount 'upstream': limits.maxBytes ${RELAY_MAX_BYTES + 1} is not a whole number of bytes from 1 to ${RELAY_MAX_BYTES}`,
		],
		['no body at all', (relay) => ({ ...relay, limits: { maxBytes: 0 } }), "mount 'upstream': limits.maxBytes 0 is not a whole number of bytes"],
		[
			'a handler time above the ceiling',
			(relay) => ({ ...relay, limits: { timeoutMs: RELAY_LIMITS.maxTimeoutMs + 1 } }),
			`mount 'upstream': limits.timeoutMs ${RELAY_LIMITS.maxTimeoutMs + 1} is not a whole number of ms from 1 to ${RELAY_LIMITS.maxTimeoutMs}`,
		],
		['a limit that is no field', (relay) => ({ ...relay, limits: { rate: 1 } }), "mount 'upstream' limits: 'rate' is not a field here"],
		[
			'a step time above the ceiling',
			(relay) => ({ ...relay, steps: { ...relay.steps, record: { ...step(relay, 'record'), limits: { timeoutMs: 25_001 } } } }),
			"mount 'upstream' step 'record': limits.timeoutMs 25001 is not a whole number of ms from 1 to 25000",
		],
		[
			'a step input that is no object',
			(relay) => ({ ...relay, steps: { record: { ...step(relay, 'record'), input: { type: 'boolean' } } } }),
			"mount 'upstream' step 'record' input: is a boolean schema",
		],
		[
			'a step that carries a signed token',
			(relay) => ({
				...relay,
				steps: { record: { ...step(relay, 'record'), output: { type: 'object', fields: { token: { type: 'token', purpose: 'invite' } } } } },
			}),
			"mount 'upstream' step 'record' output: carries signedToken('invite') where the framework does not verify it",
		],
		[
			'a step that declares reach',
			(relay) => ({ ...relay, steps: { record: { ...step(relay, 'record'), unknownOptions: ['sql'] } } }),
			"mount 'upstream' step 'record': 'sql' is not an option of app.step (allowed: input, output, limits)",
		],
		['a relay option it sets itself', (relay) => ({ ...relay, unknownOptions: ['prefix'] }), "mount 'upstream': 'prefix' is set by app.relay itself"],
		[
			'data reach on the relay',
			(relay) => ({ ...relay, declared: { sql: 'write', egress: ['https://api.example.com'] } }),
			"mount 'upstream': declares sql, which a relay never does: its handler reaches only its egress, and its steps only its actions",
		],
		[
			'a kicked job on the relay',
			(relay) => ({ ...relay, declared: { kicks: ['close'] } }),
			"mount 'upstream': declares kicks, which a relay never does",
		],
		[
			'every public host',
			(relay) => ({ ...relay, declared: { egress: 'public' } }),
			"mount 'upstream': declares egress: 'public', which only a cron job declares",
		],
		['a field no site declares', (relay) => ({ ...relay, declared: { reach: true } }), "mount 'upstream': 'reach' is not a declared field of a relay"],
	])('%s', (_, change, problem) => {
		const found = refusals(withRelay(change))
		expect(found.some((text) => text.startsWith(problem))).toBe(true)
	})

	test('a mount name whose workload name IAM cannot store', () => {
		const name = `r${'x'.repeat(122)}`
		const found = refusals(withMounts(({ upstream: relay, ...mounts }) => (relay === undefined ? mounts : { ...mounts, [name]: relay })))
		expect(found).toContain(
			`mount '${name}': is a relay whose workload name '${name}.relay' is longer than 128 characters: shorten the mount name`,
		)
	})

	const pages = (prefix: string): MountDeclaration<SchemaShape> => ({ kind: 'spa', prefix, dir: 'dist', access: { member: true }, unknownOptions: [] })
	const shared =
		"a relay serves every path under its prefix (allowed: a prefix that no other mount's prefix or path lies at, under or above, such as '/upstream')"

	test.each<[string, ContractDeclaration<SchemaShape>, string]>([
		[
			'the prefix of an RPC mount',
			withRelay((relay) => ({ ...relay, prefix: '/api' })),
			"is a relay at '/api', which takes the path of mount 'api' ('/api')",
		],
		[
			'a path under an RPC mount',
			withRelay((relay) => ({ ...relay, prefix: '/api/deals' })),
			"is a relay at '/api/deals', which lies under mount 'api' ('/api')",
		],
		[
			'a path under an SPA mount',
			withMounts((mounts) => ({ ...mounts, pages: pages('/app'), upstream: { ...describedRelay(), prefix: '/app/files' } })),
			"is a relay at '/app/files', which lies under mount 'pages' ('/app')",
		],
		[
			'the prefix of an SPA mount',
			withMounts((mounts) => ({ ...mounts, pages: pages('/upstream') })),
			"is a relay at '/upstream', which takes the path of mount 'pages' ('/upstream')",
		],
		[
			'the path of a webhook',
			withRelay((relay) => ({ ...relay, prefix: '/hooks/github' })),
			"is a relay at '/hooks/github', which takes the path of mount 'github' ('/hooks/github')",
		],
		[
			'a prefix above a webhook',
			withRelay((relay) => ({ ...relay, prefix: '/hooks' })),
			"is a relay at '/hooks', which holds mount 'github' ('/hooks/github')",
		],
		[
			'the path of a health mount',
			withRelay((relay) => ({ ...relay, prefix: '/healthz' })),
			"is a relay at '/healthz', which takes the path of mount 'health' ('/healthz')",
		],
		[
			'a prefix above another relay',
			withMounts((mounts) => ({ ...mounts, files: { ...describedRelay(), prefix: '/upstream/files' } })),
			"is a relay at '/upstream', which holds mount 'files' ('/upstream/files')",
		],
	])('a relay at %s', (_, declaration, problem) => {
		expect(refusals(declaration)).toContain(`mount 'upstream': ${problem}: ${shared}`)
	})

	test('a root SPA beside a relay', () => {
		expect(refusals(withMounts((mounts) => ({ ...mounts, pages: pages('/') })))).toEqual([])
	})
})

const relayMount = (value: ContractArtifact): RelayMountArtifact => {
	const mount = value.mounts['upstream']
	if (mount?.kind !== 'relay') throw new Error('the fixture mounts its relay as upstream')
	return mount
}

/** The artifact with the rows `id` names changed: what a hand-edited stored artifact could hold. */
const swapRow = (id: string, fields: Record<string, unknown>): unknown[] =>
	artifact.endpoints.map((row) => (row.id === id ? { ...row, ...fields } : row))

const withMount = (fields: Record<string, unknown>): unknown => ({
	...artifact,
	mounts: { ...artifact.mounts, upstream: { ...relayMount(artifact), ...fields } },
})

/** Each issue the parser raises for `value`, by its path and message; none when it parses. */
function issuesOf(value: unknown): readonly { readonly path: string; readonly message: string }[] {
	const result = contractArtifactSchema.safeParse(JSON.parse(JSON.stringify(value)))
	return result.success ? [] : result.error.issues.map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message }))
}

/** The path of the row `id` names in `value`'s endpoints. */
const rowPath = (value: ContractArtifact, id: string): string => {
	const index = value.endpoints.findIndex((row) => row.id === id)
	if (index < 0) throw new Error(`the artifact has no row ${id}`)
	return `endpoints.${index}`
}

/** A row the union of row forms refuses: zod names no form, so the row's own path is the reason. */
const refusedRow = (id: string, value: ContractArtifact = artifact) => ({ path: rowPath(value, id), message: 'Invalid input' })

const EXACT_ROWS = "relay 'upstream' has exactly one row per method, 'upstream.<method>' at '/upstream/*', each with the same body bound"
const PATH_RULE = 'a relay serves <prefix>/* below a literal prefix of its own, outside /__fabrika'
const STEP_REACH = "a step's input and output hold no file and no signed token"

describe('the artifact parser admits exactly what buildArtifact writes of a relay', () => {
	test('the built artifact parses back unchanged', () => {
		expect(parseContractArtifact(JSON.parse(JSON.stringify(artifact)))).toEqual(artifact)
	})

	const { upstream: _relay, ...withoutRelay } = artifact.mounts
	const { 'upstream.relay': _site, ...declaredWithoutRelay } = artifact.declared ?? {}
	const relaySite = artifact.declared?.['upstream.relay']
	const steps = relayMount(artifact).steps
	const getRow = artifact.endpoints.find((row) => row.id === 'upstream.get')
	const mountRule = { path: 'mounts.upstream', message: EXACT_ROWS }
	const siteRule = (message: string) => ({ path: 'declared.upstream.relay', message })

	test.each<[string, unknown, { readonly path: string; readonly message: string }]>([
		['PUT on a row of another kind', { ...artifact, endpoints: swapRow('health', { method: 'PUT' }) }, refusedRow('health')],
		['any media type on a webhook row', {
			...artifact,
			endpoints: swapRow('github', { admission: { contentTypes: ['*/*'], maxBytes: 1024 } }),
		}, refusedRow('github')],
		['authorization on a health row', { ...artifact, endpoints: swapRow('health', { authorization: 'forward' }) }, refusedRow('health')],
		[
			'authorization on a credentialed row',
			{ ...artifact, endpoints: swapRow('api.deals.get', { authorization: 'forward' }) },
			refusedRow('api.deals.get'),
		],
		[
			'a relay row without authorization',
			{ ...artifact, endpoints: swapRow('upstream.put', { authorization: undefined }) },
			refusedRow('upstream.put'),
		],
		['a relay row of another media type', {
			...artifact,
			endpoints: swapRow('upstream.put', { admission: { contentTypes: ['application/json'], maxBytes: 1024 } }),
		}, refusedRow('upstream.put')],
		['a relay row of any type and JSON', {
			...artifact,
			endpoints: swapRow('upstream.put', { admission: { contentTypes: ['*/*', 'application/json'], maxBytes: 1024 } }),
		}, refusedRow('upstream.put')],
		['a relay row without a body bound', {
			...artifact,
			endpoints: swapRow('upstream.put', { admission: { contentTypes: ['*/*'], maxBytes: null } }),
		}, refusedRow('upstream.put')],
		['a relay row without admission', { ...artifact, endpoints: swapRow('upstream.put', { admission: null }) }, refusedRow('upstream.put')],
		['a relay row above the body ceiling', {
			...artifact,
			endpoints: swapRow('upstream.get', { admission: { contentTypes: ['*/*'], maxBytes: RELAY_MAX_BYTES + 1 } }),
		}, refusedRow('upstream.get')],
		['relay rows of different body bounds', {
			...artifact,
			endpoints: swapRow('upstream.put', { admission: { contentTypes: ['*/*'], maxBytes: 1024 } }),
		}, mountRule],
		[
			'a relay row whose path is not <prefix>/*',
			{ ...artifact, endpoints: swapRow('upstream.put', { path: '/upstream/files' }) },
			refusedRow('upstream.put'),
		],
		['a relay row at another prefix', { ...artifact, endpoints: swapRow('upstream.put', { path: '/elsewhere/*' }) }, mountRule],
		[
			'a relay row open to another origin',
			{ ...artifact, endpoints: swapRow('upstream.put', { crossOrigin: 'environment' }) },
			refusedRow('upstream.put'),
		],
		['a relay row open to any origin', { ...artifact, endpoints: swapRow('upstream.put', { crossOrigin: 'any' }) }, refusedRow('upstream.put')],
		['a cached relay row', { ...artifact, endpoints: swapRow('upstream.get', { cache: 'immutable' }) }, refusedRow('upstream.get')],
		['a relay row that answers a file', { ...artifact, endpoints: swapRow('upstream.get', { response: 'file' }) }, {
			path: rowPath(artifact, 'upstream.get'),
			message: 'only a procedure whose output is a file answers a stored file',
		}],
		['a relay row with callers', { ...artifact, endpoints: swapRow('upstream.get', { callers: ['human'] }) }, refusedRow('upstream.get')],
		[
			'a relay row with an input',
			{ ...artifact, endpoints: swapRow('upstream.put', { input: { type: 'object', fields: {} } }) },
			refusedRow('upstream.put'),
		],
		['a relay mount without one of its rows', { ...artifact, endpoints: artifact.endpoints.filter((row) => row.id !== 'upstream.get') }, mountRule],
		[
			'a relay row twice and another missing',
			{ ...artifact, endpoints: artifact.endpoints.map((row) => (row.id === 'upstream.put' ? getRow : row)) },
			mountRule,
		],
		['a relay row under another id', { ...artifact, endpoints: swapRow('upstream.put', { id: 'upstream.update' }) }, mountRule],
		['a relay row of a method its mount does not name', { ...artifact, endpoints: swapRow('upstream.put', { method: 'PATCH' }) }, mountRule],
		['a relay row of no relay mount', { ...artifact, mounts: withoutRelay }, {
			path: rowPath(artifact, 'upstream.put'),
			message: "'upstream.put' is a relay row of no relay mount",
		}],
		[
			'a relay without its site',
			{ ...artifact, declared: declaredWithoutRelay },
			siteRule("relay 'upstream' declares its workload actions under 'upstream.relay'"),
		],
		['a relay without its workload actions', {
			...artifact,
			declared: { ...declaredWithoutRelay, 'upstream.relay': { ...relaySite, actions: undefined } },
		}, siteRule("relay 'upstream' declares its workload actions under 'upstream.relay'")],
		['a relay whose site declares sql', {
			...artifact,
			declared: { ...declaredWithoutRelay, 'upstream.relay': { ...relaySite, sql: 'write' } },
		}, siteRule("relay 'upstream' declares only its actions and its egress")],
		['a relay whose site kicks a job', {
			...artifact,
			declared: { ...declaredWithoutRelay, 'upstream.relay': { ...relaySite, kicks: ['close'] } },
		}, siteRule("relay 'upstream' declares only its actions and its egress")],
		['a relay at the root', withMount({ prefix: '/' }), { path: 'mounts.upstream.prefix', message: PATH_RULE }],
		['a relay under the framework', withMount({ prefix: '/__fabrika/upstream' }), { path: 'mounts.upstream.prefix', message: PATH_RULE }],
		['a relay at the framework prefix', withMount({ prefix: '/__fabrika' }), { path: 'mounts.upstream.prefix', message: PATH_RULE }],
		['a relay prefix that holds a parameter', withMount({ prefix: '/upstream/:tenant' }), { path: 'mounts.upstream.prefix', message: PATH_RULE }],
		['a relay prefix that ends in a slash', withMount({ prefix: '/upstream/' }), { path: 'mounts.upstream.prefix', message: PATH_RULE }],
		['a relay row whose prefix holds a parameter', {
			...artifact,
			endpoints: swapRow('upstream.put', { path: '/upstream/:tenant/*' }),
		}, refusedRow('upstream.put')],
		['a relay without a method', withMount({ methods: [] }), {
			path: 'mounts.upstream.methods',
			message: 'Too small: expected array to have >=1 items',
		}],
		['a relay that names a method twice', withMount({ methods: ['DELETE', 'GET', 'GET', 'PUT'] }), {
			path: 'mounts.upstream.methods',
			message: 'a relay names each method once',
		}],
		['a relay method no relay serves', withMount({ methods: ['DELETE', 'GET', 'HEAD', 'PUT'] }), {
			path: 'mounts.upstream.methods.2',
			message: 'Invalid option: expected one of "DELETE"|"GET"|"PATCH"|"POST"|"PUT"',
		}],
		['a relay above the time ceiling', withMount({ timeoutMs: RELAY_LIMITS.maxTimeoutMs + 1 }), {
			path: 'mounts.upstream.timeoutMs',
			message: `Too big: expected number to be <=${RELAY_LIMITS.maxTimeoutMs}`,
		}],
		['a relay without steps', withMount({ steps: {} }), { path: 'mounts.upstream.steps', message: 'a relay has at least one step' }],
		['a step above the time ceiling', withMount({ steps: { ...steps, record: { ...steps['record'], timeoutMs: 25_001 } } }), {
			path: 'mounts.upstream.steps.record.timeoutMs',
			message: 'Too big: expected number to be <=25000',
		}],
		['a step whose input is no object', withMount({ steps: { ...steps, record: { ...steps['record'], input: { type: 'null' } } } }), {
			path: 'mounts.upstream.steps.record',
			message: "a step's input is an object",
		}],
		[
			'a step that takes a file',
			withMount({ steps: { ...steps, record: { ...steps['record'], input: { type: 'object', fields: { scan: { type: 'file', kind: 'scan' } } } } } }),
			{
				path: 'mounts.upstream.steps.record',
				message: STEP_REACH,
			},
		],
		[
			'a step that answers a signed token',
			withMount({
				steps: { ...steps, record: { ...steps['record'], output: { type: 'nullable', inner: { type: 'token', purpose: 'invite' } } } },
			}),
			{ path: 'mounts.upstream.steps.record', message: STEP_REACH },
		],
		['a step name the header cannot carry', withMount({ steps: { 'check-bearer': steps['authorize'] } }), {
			path: 'mounts.upstream.steps.check-bearer',
			message: 'Invalid key in record',
		}],
		['a relay with a field of another mount', withMount({ actions: ['crm.read'] }), {
			path: 'mounts.upstream',
			message: 'Unrecognized key: "actions"',
		}],
	])('refuses %s', (_, value, expected) => {
		expect(issuesOf(value)).toContainEqual(expected)
	})

	/** The relay moved to `prefix` whole: its mount, its rows and its reservation, so only where it lies is new. */
	const atPrefix = (prefix: string) => ({
		...artifact,
		mounts: { ...artifact.mounts, upstream: { ...relayMount(artifact), prefix } },
		endpoints: artifact.endpoints.map((row) => (row.kind === 'relay' ? { ...row, path: `${prefix}/*` } : row)),
		reservedPrefixes: [...new Set(artifact.reservedPrefixes.map((reserved) => (reserved === '/upstream' ? prefix : reserved)))],
	})

	test('the relay moved whole to a prefix of its own parses', () => {
		expect(issuesOf(atPrefix('/elsewhere'))).toEqual([])
	})

	test('refuses a relay whose prefix is not reserved: a method it does not name would reach a root SPA there', () => {
		const reservedPrefixes = artifact.reservedPrefixes.filter((reserved) => reserved !== '/upstream')
		expect(issuesOf({ ...artifact, reservedPrefixes })).toEqual([{
			path: 'reservedPrefixes',
			message: "relay 'upstream' reserves its prefix '/upstream'",
		}])
	})

	test.each<[string, string, string]>([
		['the prefix of an RPC mount', '/api', "takes the path of mount 'api' ('/api')"],
		['a path under an RPC mount', '/api/deals', "lies under mount 'api' ('/api')"],
		['the prefix of a link mount', '/s', "takes the path of mount 'shared' ('/s')"],
		['the path of a webhook', '/hooks/github', "takes the path of mount 'github' ('/hooks/github')"],
		['a prefix above a webhook', '/hooks', "holds mount 'github' ('/hooks/github')"],
		['the path of a health mount', '/healthz', "takes the path of mount 'health' ('/healthz')"],
	])('refuses a relay at %s', (_, prefix, relation) => {
		expect(issuesOf(atPrefix(prefix))).toContainEqual({ path: 'mounts.upstream', message: `relay 'upstream' at '${prefix}' ${relation}` })
	})

	const publicArtifact = compileContract(publicContract, publicTables)
	const publicRow = publicArtifact.endpoints.find((row) => row.kind === 'public' && row.source.kind === 'mount')

	test.each<string>(['PUT', 'PATCH', 'DELETE'])('refuses %s on a public procedure', (method) => {
		if (publicRow === undefined) throw new Error('the public fixture has a public procedure')
		expect(issuesOf(publicArtifact)).toEqual([])
		const endpoints = publicArtifact.endpoints.map((row) => (row.id === publicRow.id ? { ...row, method } : row))
		expect(issuesOf({ ...publicArtifact, endpoints })).toContainEqual(refusedRow(publicRow.id, publicArtifact))
	})

	test.each<[string, string, string, string]>([
		['the path of a public procedure', '/upstream', '/upstream', 'takes the path of'],
		['a prefix above a public procedure', '/upstream', '/upstream/register', 'holds'],
		['a prefix under a public procedure', '/upstream/inner', '/upstream', 'lies under'],
	])('refuses a relay at %s', (_, prefix, publicPath, relation) => {
		if (publicRow === undefined) throw new Error('the public fixture has a public procedure')
		const moved = atPrefix(prefix)
		// A public procedure's own http.path: the row form is the fixture's, only its path is the relay's neighbour.
		const register = { ...publicRow, id: 'register', path: publicPath }
		expect(issuesOf({ ...moved, endpoints: [...moved.endpoints, register] })).toContainEqual({
			path: 'mounts.upstream',
			message: `relay 'upstream' at '${prefix}' ${relation} the public row 'register' ('${publicPath}')`,
		})
	})
})
