// What `compileContract` refuses that the types let through, and what `buildArtifact` refuses in a declaration a
// reader of source could produce. Every refusal names where it is and the allowed form.

import { appSchemaSchema } from '@fabrika/auth'
import { canonicalArtifactJson, type SchemaShape, type TablePolicyArtifact, type WebhookScheme } from '@fabrika/auth-core'
import { MAX_CSP_ORIGINS } from '@fabrika/proxy-core/headers'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import {
	type AnyContract,
	buildArtifact,
	compileContract,
	type ContractDeclaration,
	ContractError,
	type CspDeclaration,
	defineContract,
	describeContract,
	type MountDeclaration,
	parseContractArtifact,
	type ProcedureDeclaration,
	schemaFromContract,
} from '../contract'
import { contract as notes } from './fixtures/notes-app/fabrika.contract'

const vocabulary = {
	app: 'tasks',
	dimensions: { workspace: { creator: 'owner', members: { manage: 'tasks.admin', list: 'tasks.read' } }, task: { in: 'workspace' } },
	actions: { 'tasks.read': 'Read tasks', 'tasks.write': 'Write tasks', 'tasks.admin': 'Manage the workspace' },
	roles: { owner: { grants: ['tasks.read', 'tasks.write', 'tasks.admin'], member: { scope: 'workspace', assignableBy: ['owner'] } } },
} as const

const Id = z.strictObject({ id: z.uuid() })
/** The notes fixture's tables without its 0.5 form inbox, which a 0.7 contract no longer declares. */
const { contact_messages: _inbox, ...noteTables } = notesArtifact.tables

function problemsOf(compile: () => unknown): readonly string[] {
	try {
		compile()
	} catch (error) {
		if (error instanceof ContractError) {
			return error.problems
		}
		throw error
	}
	throw new Error('the contract compiled')
}

function compileProblems(contract: AnyContract, tables: Readonly<Record<string, TablePolicyArtifact>> = {}): readonly string[] {
	return problemsOf(() => compileContract(contract, tables))
}

describe('compileContract refuses what the types let through', () => {
	test('an input declared with z.object, which strips undeclared keys instead of refusing them', () => {
		const contract = defineContract(vocabulary, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				get: c.query({ input: z.object({ id: z.uuid() }), output: Id, access: { action: 'tasks.read', on: 'task', from: 'id' } }),
			}),
		}))
		expect(compileProblems(contract)).toEqual([
			"mount 'api' procedure 'get' input: the object admits undeclared keys (allowed: z.strictObject({ … }))",
		])
	})

	test('refinements, transforms, regex flags and format options, each with its place', () => {
		const contract = defineContract(vocabulary, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				refined: c.query({ output: z.strictObject({ id: z.string().refine((value) => value.length > 0) }), access: { member: true } }),
				transformed: c.query({ output: z.strictObject({ n: z.string().transform((value) => value.length) }), access: { member: true } }),
				flagged: c.query({ output: z.strictObject({ sku: z.string().regex(/^a$/i) }), access: { member: true } }),
				offset: c.query({ output: z.strictObject({ at: z.iso.datetime({ offset: true }) }), access: { member: true } }),
			}),
		}))
		expect(compileProblems(contract)).toEqual([
			"mount 'api' procedure 'refined' output.id: a 'custom' check is outside the contract subset (allowed: the supported z subset of packages/check/CLAUDE.md)",
			"mount 'api' procedure 'transformed' output.n: a 'pipe' schema is outside the contract subset (allowed: the supported z subset of packages/check/CLAUDE.md)",
			"mount 'api' procedure 'flagged' output.sku: the pattern /^a$/ has flags (allowed: a pattern without flags)",
			"mount 'api' procedure 'offset' output.at: the string format 'datetime' with these options is outside the contract subset (allowed: the supported z subset of packages/check/CLAUDE.md)",
		])
	})

	test('a path no matcher reads literally, a path the framework reserves, and two endpoints on one path', () => {
		const contract = defineContract(vocabulary, (c) => ({
			params: c.rpc('/api/:x', { callers: ['machine'] }, {}),
			internal: c.health('/__fabrika/health'),
			first: c.health('/healthz'),
			second: c.health('/healthz'),
		}))
		expect(compileProblems(contract)).toEqual([
			"mount 'params': '/api/:x' is not a literal path (allowed: '/api', segments of letters, digits and '._~-', no trailing '/')",
			"mount 'internal': '/__fabrika/health' is under /__fabrika, which the framework reserves",
			"endpoints: the endpoint table is invalid:\n- 'second' and 'first' both serve GET /healthz\n- reserved prefix '/api/:x' must be a literal path below the root, without a trailing '/'",
		])
	})

	test('jobs, CSP origins, imports and files that name nothing real', () => {
		const contract = defineContract(vocabulary, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, { list: c.query({ output: Id, access: { action: 'tasks.read', over: 'workspace' } }) }),
			files: {
				attachments: c.files({ maxBytes: 1024, types: ['image/*'] }),
			},
			jobs: { nightly: c.cron('@daily', { actions: ['tasks.write'], limits: { timeoutMs: 600 } }) },
			imports: {
				catalog: { app: 'catalog', export: 'products', version: 1, digest: 'sha256:00', procedures: ['get'], usedBy: ['api.missing'] },
			},
			csp: {
				connectSrc: [{ origin: 'https://maps.example.com/tiles', purpose: 'Map tiles' }],
				frameAncestors: [{ origin: 'https://*.example.com', purpose: 'Any portal' }],
			},
		}))
		expect(compileProblems(contract)).toEqual([
			"files 'attachments': 'image/*' is not an exact media type (allowed: 'image/png'; no wildcards or parameters)",
			"job 'nightly': schedule '@daily' is not five cron fields separated by single spaces (allowed: '0 3 * * *')",
			"import 'catalog': usedBy 'api.missing' is not a procedure of this contract (allowed: an id such as 'api.products.show')",
			"csp connectSrc: 'https://maps.example.com/tiles' is not an https origin (allowed: 'https://maps.example.com', no path or wildcard)",
			"csp frameAncestors: 'https://*.example.com' is not an https origin (allowed: 'https://maps.example.com', no path or wildcard)",
		])
	})

	test('at most 16 origins per CSP directive, the bound the proxy manifest also holds', () => {
		const origins = (count: number) => Array.from({ length: count }, (_, index) => ({ origin: `https://tiles${index}.example`, purpose: 'Map tiles' }))
		const withImgSrc = (count: number) => defineContract(vocabulary, () => ({ csp: { imgSrc: origins(count) } }))
		expect(compileContract(withImgSrc(MAX_CSP_ORIGINS), {}).csp.imgSrc).toHaveLength(16)
		expect(compileProblems(withImgSrc(MAX_CSP_ORIGINS + 1))).toEqual(['csp imgSrc: 17 origins exceed the limit of 16'])
	})

	test('the camera and WebAssembly are declared with a purpose, each on its own, and are off otherwise', () => {
		const withCsp = (csp: CspDeclaration) => defineContract(vocabulary, () => ({ csp }))
		expect('camera' in compileContract(withCsp({}), {}).csp).toBe(false)
		expect('wasm' in compileContract(withCsp({}), {}).csp).toBe(false)
		const camera = compileContract(withCsp({ camera: { purpose: 'Scan a barcode' } }), {}).csp
		expect(camera.camera).toEqual({ purpose: 'Scan a barcode' })
		expect('wasm' in camera).toBe(false)
		expect(compileContract(withCsp({ wasm: { purpose: 'Decode a barcode' } }), {}).csp.wasm).toEqual({ purpose: 'Decode a barcode' })
		expect(compileProblems(withCsp({ camera: { purpose: ' ' } }))).toEqual(['csp camera purpose: is empty'])
		const withOrigin = { purpose: 'Decode', origin: 'https://decoder.example' }
		expect(compileProblems(withCsp({ wasm: withOrigin }))).toEqual([
			"csp wasm: 'origin' is not a field here (allowed: purpose)",
		])
	})

	test('table policies that disagree with the contract, and a form inbox', () => {
		const contract = defineContract(vocabulary, () => ({}))
		const tasks: TablePolicyArtifact = {
			scope: { mode: 'dimension', dimension: 'task', key: 'id', container: null },
			actions: { read: 'tasks.read', insert: 'tasks.write', update: null, delete: null },
			insert: [],
			update: [],
			version: null,
			createdBy: null,
			columns: {},
		}
		const messages: TablePolicyArtifact = {
			scope: { mode: 'inbox', form: 'contact' },
			actions: { read: 'tasks.read', insert: null, update: null, delete: null },
			insert: [],
			update: [],
			version: null,
			createdBy: null,
			columns: {},
		}
		expect(compileProblems(contract, { tasks, messages })).toEqual([
			"table 'tasks': lies in 'nothing', but the contract puts 'task' in 'workspace'",
			"table 'messages': is a form inbox, and no form fills one any more: make it an application table (scope: { app: '<why>' }) a public procedure inserts into",
		])
	})

	test('a file collection is refused with the form that replaces it', () => {
		const collection = { maxBytes: 1024, types: ['image/png'] } as const
		for (const [key, value] of [['owner', 'tasks'], ['read', 'tasks.read'], ['write', 'tasks.write'], ['delete', 'tasks.write']] as const) {
			Object.defineProperty(collection, key, { value, enumerable: true })
		}
		const contract = defineContract(vocabulary, (c) => ({ files: { attachments: c.files(collection) } }))
		expect(compileProblems(contract)).toEqual([
			"files 'attachments': is a file collection (owner, read, write, delete), which no longer exists: declare the kind c.files({ types, maxBytes, scan? }) and a table with a file column of it (files: { <column>: '<kind>' })",
		])
	})

	test('an option that names a field the builder sets is refused, and never replaces it', () => {
		const webhookOptions = { scheme: 'github-sha256', boundTo: 'app', actions: ['tasks.write'], input: Id } as const
		Object.defineProperty(webhookOptions, 'kind', { value: 'form', enumerable: true })
		Object.defineProperty(webhookOptions, 'path', { value: '/contact', enumerable: true })
		const cronOptions = { actions: ['tasks.write'] } as const
		Object.defineProperty(cronOptions, 'schedule', { value: '* * * * *', enumerable: true })
		Object.defineProperty(cronOptions, 'retry', { value: 3, enumerable: true })
		Object.defineProperty(cronOptions, 'scope', { value: 'app', enumerable: true })
		const contract = defineContract(vocabulary, (c) => ({
			hook: c.webhook('/hooks/github', webhookOptions),
			jobs: { nightly: c.cron('0 3 * * *', cronOptions) },
		}))
		const hook = contract.surface.hook
		expect([hook.kind, hook.path, hook.unknownOptions]).toEqual(['webhook', '/hooks/github', ['kind', 'path']])
		expect(contract.surface.jobs.nightly.schedule).toBe('0 3 * * *')
		expect(compileProblems(contract)).toEqual([
			"mount 'hook': 'kind' is set by c.webhook itself and cannot be an option; remove it",
			"mount 'hook': 'path' is set by c.webhook itself and cannot be an option; remove it",
			"job 'nightly': 'schedule' is set by c.cron itself and cannot be an option; remove it",
			"job 'nightly': 'retry' is not an option of c.cron (allowed: actions, limits, retries)",
			"job 'nightly': 'scope' is not an option of c.cron (allowed: actions, limits, retries)",
		])
	})

	test('a string literal or an enum is a scope coordinate', () => {
		const contract = defineContract(vocabulary, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				byLiteral: c.query({ input: z.strictObject({ id: z.literal('alpha') }), output: Id, access: { action: 'tasks.read', on: 'task', from: 'id' } }),
				byEnum: c.query({
					input: z.strictObject({ id: z.enum(['alpha', 'beta']) }),
					output: Id,
					access: { action: 'tasks.read', in: 'workspace', from: 'id' },
				}),
			}),
		}))
		expect(compileContract(contract, {}).endpoints.map((row) => row.id)).toEqual(['api.byEnum', 'api.byLiteral'])
	})

	test('a constraint the artifact parser would refuse is refused when compiling', () => {
		const contract = defineContract(vocabulary, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				short: c.query({ output: z.strictObject({ id: z.string().max(-1) }), access: { member: true } }),
				stepless: c.query({ output: z.strictObject({ n: z.number().multipleOf(0) }), access: { member: true } }),
			}),
		}))
		expect(compileProblems(contract)).toEqual([
			"mount 'api' procedure 'short' output.id: the length -1 is not a whole number of at least 0",
			"mount 'api' procedure 'stepless' output.n: .multipleOf(0) is not a positive step",
		])
	})

	test('crossOrigin is no option of a procedure: admission.origins opens one', () => {
		const options = { output: Id, access: { member: true } } as const
		Object.defineProperty(options, 'crossOrigin', { value: true, enumerable: true })
		const contract = defineContract(vocabulary, (c) => ({ api: c.rpc('/api', { callers: ['human', 'machine'] }, { open: c.query(options) }) }))
		expect(compileProblems(contract)).toEqual([
			"procedure 'api.open': 'crossOrigin' is not an option of c.query and c.mutation (allowed: input, output, access, actions, admission, limits, http, session)",
		])
	})

	test('mcp is no option of a procedure: only the staged kit declares a tool', () => {
		const options = { output: Id, access: { member: true } } as const
		Object.defineProperty(options, 'mcp', { value: { name: 'open_desk', description: 'Opens it.' }, enumerable: true })
		const contract = defineContract(vocabulary, (c) => ({ api: c.rpc('/api', { callers: ['agent'] }, { open: c.query(options) }) }))
		expect(compileProblems(contract)).toEqual([
			"procedure 'api.open': 'mcp' is not an option of c.query and c.mutation (allowed: input, output, access, actions, admission, limits, http, session)",
		])
	})

	test('the compiled artifact is parsed before it is returned', () => {
		const reference: TablePolicyArtifact = {
			scope: { mode: 'reference', reason: '' },
			actions: { read: 'tasks.read', insert: null, update: null, delete: null },
			insert: [],
			update: [],
			version: null,
			createdBy: null,
			columns: {},
		}
		const contract = defineContract(vocabulary, (c) => ({ health: c.health('/healthz') }))
		expect(compileProblems(contract, { countries: reference })).toEqual([
			'artifact tables.countries.scope.reason: Too small: expected string to have >=1 characters',
		])
	})

	test('a webhook verifier is a preset or a framework-owned shape, recorded as written', () => {
		const hook = (scheme: WebhookScheme) =>
			defineContract(vocabulary, (c) => ({ hook: c.webhook('/hooks/in', { scheme, boundTo: 'app', actions: ['tasks.write'], input: Id }) }))
		const shopify: WebhookScheme = { hmac: { header: 'X-Shopify-Hmac-Sha256', algorithm: 'sha256', encoding: 'base64', signed: 'body' } }
		const row = (scheme: WebhookScheme) => compileContract(hook(scheme), {}).endpoints.find((endpoint) => endpoint.id === 'hook')
		for (const scheme of ['stripe', 'standard-webhooks', shopify] satisfies WebhookScheme[]) {
			expect(compileContract(hook(scheme), {}).mounts['hook']).toMatchObject({ kind: 'webhook', scheme })
			expect(row(scheme)).not.toHaveProperty('authorization')
		}
		for (const scheme of [{ basic: true }, { bearer: true }] satisfies WebhookScheme[]) {
			expect(compileContract(hook(scheme), {}).mounts['hook']).toMatchObject({ kind: 'webhook', scheme })
			expect(row(scheme)).toMatchObject({ kind: 'webhook', authorization: 'forward' })
		}
		const refused = (scheme: unknown) => {
			const options = { scheme: 'stripe', boundTo: 'app', actions: ['tasks.write'], input: Id } as const
			Object.defineProperty(options, 'scheme', { value: scheme, enumerable: true })
			return compileProblems(defineContract(vocabulary, (c) => ({ hook: c.webhook('/hooks/in', options) })))
		}
		expect(refused('acme')[0]).toStartWith(`mount 'hook': scheme "acme" is not a verifier (allowed: scheme: 'github-sha256'`)
		expect(refused({ hmac: { header: 'X-Sig', algorithm: 'md5', encoding: 'hex', signed: 'body' } })[0]).toContain('(hmac.algorithm:')
		expect(refused({ hmac: { header: 'X-Sig', algorithm: 'sha256', encoding: 'hex', signed: 'timestamp.body' } })[0]).toContain(
			"signed: 'timestamp.body' names its timestamp header, and only it does",
		)
		expect(refused({ hmac: { header: 'X Sig', algorithm: 'sha256', encoding: 'hex', signed: 'body' } })[0]).toContain('is not a header name')
		expect(refused({ basic: true, bearer: true })[0]).toContain('is not a verifier')
	})

	test('applies the defaults in one place', () => {
		const contract = defineContract(vocabulary, (c) => ({
			hook: c.webhook('/hooks/github', { scheme: 'github-sha256', boundTo: 'app', actions: ['tasks.write'], input: Id }),
			jobs: { nightly: c.cron('0 3 * * *', { actions: ['tasks.write'] }) },
		}))
		const artifact = compileContract(contract, {})
		expect(artifact.jobs['nightly']).toEqual({
			schedule: '0 3 * * *',
			actions: ['tasks.write'],
			scope: { kind: 'app' },
			timeoutMs: 840000,
			retries: 0,
		})
		expect(artifact.endpoints[0]?.admission).toEqual({ contentTypes: ['application/json'], maxBytes: 1048576 })
		expect(artifact.mounts['hook']).toEqual({
			kind: 'webhook',
			path: '/hooks/github',
			scheme: 'github-sha256',
			boundTo: { kind: 'app' },
			actions: ['tasks.write'],
			timeoutMs: 10000,
		})
	})

	test('a webhook and a job bound their time, and a webhook its body — up to the 48 MiB of inbound mail — within their ceilings', () => {
		const bounded = (limits: object, jobLimits: object) => {
			const hook = { scheme: 'github-sha256', boundTo: 'app', actions: ['tasks.write'], input: Id } as const
			const job = { actions: ['tasks.write'] } as const
			Object.defineProperty(hook, 'limits', { value: limits, enumerable: true })
			Object.defineProperty(job, 'limits', { value: jobLimits, enumerable: true })
			return defineContract(vocabulary, (c) => ({ hook: c.webhook('/hooks/github', hook), jobs: { nightly: c.cron('0 3 * * *', job) } }))
		}
		const artifact = compileContract(bounded({ maxBytes: 4096, timeoutMs: 30000 }, { timeoutMs: 3600000 }), {})
		expect(artifact.mounts['hook']).toMatchObject({ timeoutMs: 30000 })
		expect(artifact.endpoints.find((row) => row.id === 'hook')?.admission).toEqual({ contentTypes: ['application/json'], maxBytes: 4096 })
		expect(artifact.jobs['nightly']?.timeoutMs).toBe(3600000)
		const mail = compileContract(bounded({ maxBytes: 50331648 }, {}), {})
		expect(mail.endpoints.find((row) => row.id === 'hook')?.admission).toEqual({ contentTypes: ['application/json'], maxBytes: 50331648 })
		expect(compileProblems(bounded({ maxBytes: 50331649, timeoutMs: 120000 }, { timeoutMs: 172800000, maxBytes: 1 }))).toEqual([
			"mount 'hook': limits.maxBytes 50331649 is not a whole number of bytes from 1 to 50331648",
			"mount 'hook': limits.timeoutMs 120000 is not a whole number of ms from 1 to 60000",
			"job 'nightly': declares limits.maxBytes, and a job reads no body (allowed: limits: { timeoutMs? })",
			"job 'nightly': limits.timeoutMs 172800000 is not a whole number of ms from 1 to 86400000",
		])
	})
})

describe('buildArtifact refuses a declaration the types would refuse', () => {
	const base = describeContract(notes)
	const api = base.mounts['api']
	const shared = base.mounts['shared']
	if (api?.kind !== 'rpc' || shared?.kind !== 'link') {
		throw new Error('the notes fixture changed')
	}
	const output: SchemaShape = { type: 'null' }
	const withMounts = (mounts: Readonly<Record<string, MountDeclaration<SchemaShape>>>): ContractDeclaration<SchemaShape> => ({ ...base, mounts })
	const build = (contract: ContractDeclaration<SchemaShape>) => problemsOf(() => buildArtifact(contract, noteTables))

	test('an access that mixes two forms, a typo, an optional from field, and a create in a query', () => {
		const problems = build(withMounts({
			...base.mounts,
			api: {
				...api,
				procedures: {
					mixed: { '~kind': 'procedure', type: 'query', input: null, output, access: { member: true, action: 'notes.read', over: 'workspace' } },
					typo: { '~kind': 'procedure', type: 'query', input: null, output, access: { action: 'notes.raed', over: 'workspace' } },
					optional: {
						'~kind': 'procedure',
						type: 'query',
						input: { type: 'object', fields: { id: { type: 'optional', inner: { type: 'null' } } } },
						output,
						access: { action: 'notes.read', on: 'note', from: 'id' },
					},
					create: { '~kind': 'procedure', type: 'query', input: null, output, access: { action: 'workspaces.create', creates: 'workspace' } },
				},
			},
		}))
		expect(problems.filter((problem) => problem.startsWith('procedure'))).toEqual([
			`procedure 'api.mixed': access {"member":true,"action":"notes.read","over":"workspace"} is not one access form (allowed: { member: true }, { action, over }, { action, in, from }, { action, on, from }, { action, creates }, { action, app: true })`,
			"procedure 'api.typo': 'notes.raed' is not an action of the contract — did you mean 'notes.read'?",
			"procedure 'api.optional': access.from 'id' is not a required string field of the input (allowed: a string, a string literal or an enum)",
			"procedure 'api.create': creates a 'workspace' in a query (allowed: c.mutation)",
		])
	})

	test("only an RPC procedure opens to the environment's listed origins", () => {
		const products = base.exports['products']
		if (products === undefined) {
			throw new Error('the notes fixture changed')
		}
		const listed = { origins: 'listed' }
		const problems = build({
			...withMounts({
				...base.mounts,
				api: {
					...api,
					procedures: { open: { '~kind': 'procedure', type: 'query', input: null, output, access: { member: true }, admission: listed, declared: {} } },
				},
				shared: {
					...shared,
					procedures: {
						note: { '~kind': 'procedure', type: 'query', input: null, output, access: { action: 'notes.read' }, admission: listed, declared: {} },
					},
				},
			}),
			exports: {
				...base.exports,
				products: {
					...products,
					procedures: {
						list: {
							'~kind': 'procedure',
							type: 'query',
							input: null,
							output,
							access: { action: 'notes.read', over: 'workspace' },
							admission: listed,
							declared: {},
						},
					},
				},
			},
		})
		expect(problems.filter((problem) => problem.includes('origin'))).toEqual([
			`procedure 'shared.note': admission.origins "listed" is not an origin rule here (allowed: 'same-origin')`,
			"procedure 'products.v1.list': is called by a consuming application, from its server, never cross-origin (allowed: admission.origins: 'same-origin')",
		])
		const opened = buildArtifact(
			withMounts({
				...base.mounts,
				api: {
					...api,
					procedures: {
						...api.procedures,
						open: { '~kind': 'procedure', type: 'query', input: null, output, access: { member: true }, admission: listed, declared: {} },
					},
				},
			}),
			noteTables,
		)
		expect(opened.endpoints.find((row) => row.id === 'api.open')?.crossOrigin).toBe('environment')
	})

	test('an app form beside a dimension, on an RPC procedure and on an export procedure', () => {
		const products = base.exports['products']
		if (products === undefined) {
			throw new Error('the notes fixture changed')
		}
		// A const, not a literal: the types refuse the literal, and a reader of source could still produce this value.
		const both = { action: 'notes.read', app: true, over: 'workspace' } as const
		const problems = build({
			...withMounts({
				...base.mounts,
				api: { ...api, procedures: { both: { '~kind': 'procedure', type: 'query', input: null, output, access: both } } },
			}),
			exports: {
				...base.exports,
				products: { ...products, procedures: { list: { '~kind': 'procedure', type: 'query', input: null, output, access: both } } },
			},
		})
		expect(problems.filter((problem) => problem.startsWith('procedure'))).toEqual([
			expect.stringContaining(`procedure 'api.both': access {"action":"notes.read","app":true,"over":"workspace"} is not one access form`),
			"procedure 'products.v1.list': an export procedure reads in one dimension (allowed: { action, over }, { action, in, from }, { action, on, from })",
			expect.stringContaining(`procedure 'products.v1.list': access {"action":"notes.read","app":true,"over":"workspace"} is not one access form`),
		])
	})

	test('a wildcard grant or action, and a link procedure outside the link grants', () => {
		const problems = build({
			...withMounts({
				...base.mounts,
				shared: { ...shared, procedures: { note: { '~kind': 'procedure', type: 'query', input: null, output, access: { action: 'notes.write' } } } },
			}),
			actions: { ...base.actions, 'notes.*': 'Everything' },
			roles: { ...base.roles, everything: { grants: ['*'] } },
		})
		expect(problems).toEqual([
			"action 'notes.*': an action is exact, dot-separated words (allowed: 'notes.read'; no '*')",
			"role 'everything': '*' is not an action of the contract",
			"procedure 'shared.note': needs 'notes.write', which the link does not grant (grants: notes.read)",
		])
	})

	test("a table read with 'any' is an application table, and its writes name actions of the contract", () => {
		const countries = noteTables['countries']
		if (countries === undefined) throw new Error('the notes fixture changed')
		const board: TablePolicyArtifact = {
			...countries,
			scope: { mode: 'app', reason: 'notices of the whole board', key: 'id' },
			actions: { read: 'any', insert: 'notes.write', update: null, delete: null },
		}
		expect(buildArtifact(base, { ...noteTables, board }).tables['board']?.actions.read).toBe('any')
		const anyCountries = { ...countries, actions: { ...countries.actions, read: 'any' } }
		expect(problemsOf(() => buildArtifact(base, { ...noteTables, countries: anyCountries }))).toEqual([
			"table 'countries': is read with 'any', which only an application table is; name its read actions",
		])
	})

	test('a locale IAM does not speak, and a display name that is not one short line', () => {
		expect(build({ ...base, locale: 'de', displayName: ' Notes\n' })).toEqual([
			"locale: 'de' is not a language IAM speaks (allowed: 'en', 'cs', 'uk')",
			'displayName: is empty or starts or ends with whitespace',
		])
		expect(build({ ...base, displayName: 'N'.repeat(81) })).toEqual(['displayName: is longer than 80 characters'])
		expect(build({ ...base, displayName: 'Notes\u0007' })).toEqual(['displayName: contains a control character'])
	})

	test('an e-mail template with an unknown placeholder, without {{actionUrl}}, or of a message IAM does not send', () => {
		expect(build({
			...base,
			mail: {
				invitation: { cs: { subject: 'Pozvánka od {{inviter}}', text: 'Přijměte ji: {{actionUrl}}' } },
				reset: { en: { subject: 'Reset\nBcc: x', text: 'No link here.' } },
				enrollment: { cs: { subject: '{{displayName}} {{actionUrl}}', text: '{{actionUrl}}' } },
				welcome: { en: { subject: 'Hi', text: '{{actionUrl}}' } },
			},
		})).toEqual([
			'mail.invitation.cs: the subject names {{inviter}}, which the invitation message does not fill (allowed: {{displayName}}, {{recipient}}, {{inviterLabel}}, {{companyLabel}}, {{message}}, {{actionUrl}}, {{appUrl}}, {{expiry}})',
			'mail.reset.en: the subject is not one line: it contains a line break or a control character',
			'mail.reset.en: the text has no {{actionUrl}}: IAM puts the one-time link there',
			'mail.enrollment.cs: the subject has no words of its own: a value may be empty',
			'mail.enrollment.cs: the subject names {{actionUrl}}: the one-time link belongs in the text, never in a header',
			"mail 'welcome': is not a message IAM sends (allowed: 'invitation', 'enrollment', 'reset', 'signIn')",
		])
		const reset = { subject: 'Nové heslo do {{displayName}}', text: 'Odkaz: {{actionUrl}} (platí do {{expiry}})' }
		expect(buildArtifact({ ...base, mail: { reset: { cs: reset } } }, noteTables).mail).toEqual({ reset: { cs: reset } })
	})

	test('a sign-in e-mail that places the link or the code, has an address or HTML: IAM writes that part', () => {
		const signIn = (template: { subject: string; text: string; html?: string }) => ({ signIn: { en: template } })
		expect(build({ ...base, mail: signIn({ subject: 'Your code {{code}}', text: 'Open {{actionUrl}} or example.test', html: '<p>Hello</p>' }) }))
			.toEqual([
				'mail.signIn.en: the subject names {{code}}, which the signIn message does not fill (allowed: {{displayName}})',
				'mail.signIn.en: the text names {{actionUrl}}, which the signIn message does not fill (allowed: {{displayName}})',
				'mail.signIn.en: the HTML has no place in this message: IAM lays it out itself',
				'mail.signIn.en: the text names an address of its own, example.test: write {{appUrl}} or an e-mail address, and a space after each full stop',
			])
		const whole = { subject: 'Sign in to {{displayName}}', text: 'Welcome back to {{displayName}}.' }
		expect(buildArtifact({ ...base, mail: signIn(whole) }, noteTables).mail).toEqual(signIn(whole))
	})

	test('an e-mail template that joins the action link to something or names an address of its own', () => {
		expect(build({
			...base,
			mail: { reset: { en: { subject: 'Reset', text: 'Open {{actionUrl}}.\nHelp: www.other.example' } } },
		})).toEqual([
			'mail.reset.en: the text joins {{actionUrl}} to other characters: leave only a space or a line break on each side of it, no bracket and no full stop',
			'mail.reset.en: the text names an address of its own, www.other.example: write {{appUrl}} or an e-mail address, and a space after each full stop',
		])
	})

	test('an HTML body of an e-mail outside the closed subset, and one inside it carried to the artifact', () => {
		const reset = (html: string) => ({ reset: { en: { subject: 'Reset', text: '{{actionUrl}}', html } } })
		expect(build({ ...base, mail: reset('<a href="{{actionUrl}}">Reset</a><iframe src="https://evil.test"></iframe>') })).toEqual([
			'mail.reset.en: the HTML has <iframe>, which an e-mail body may not use (allowed: <a>, <b>, <blockquote>, <br>, <div>, <em>, <h1>, <h2>, <h3>, <hr>, <i>, <li>, <ol>, <p>, <span>, <strong>, <u>, <ul>)',
		])
		const html = '<p><a href="{{actionUrl}}">Reset</a></p>'
		expect(buildArtifact({ ...base, mail: reset(html) }, noteTables).mail?.reset?.en?.html).toBe(html)
	})

	test('members of the application name actions of the catalog, and its directory needs them', () => {
		expect(build({ ...base, members: { manage: 'people.manage', list: 'notes.read' } })).toEqual([
			"members.manage: 'people.manage' is not an action of the contract",
		])
		expect(build({ ...base, directory: 'labels' })).toEqual(['directory: declares a directory and no members: { manage, list } whose list it labels'])
		expect(buildArtifact({ ...base, members: { manage: 'notes.write', list: 'notes.read' } }, noteTables).members).toEqual({
			manage: 'notes.write',
			list: 'notes.read',
		})
	})

	test("a dimension's listed values: carried sorted to the artifact and the IAM schema, absent when undeclared, refused when malformed", () => {
		const listed = (values: readonly { value: string; label?: string }[]) => ({
			...base,
			dimensions: { ...base.dimensions, workspace: { ...base.dimensions['workspace'], values } },
		})
		const artifact = buildArtifact(listed([{ value: 'globex' }, { value: 'acme', label: 'Acme' }]), noteTables)
		expect(artifact.dimensions['workspace']?.values).toEqual([{ value: 'acme', label: 'Acme' }, { value: 'globex' }])
		expect(schemaFromContract(artifact).scopes.find((scope) => scope.type === 'workspace')?.values).toEqual([
			{ value: 'acme', label: 'Acme' },
			{ value: 'globex' },
		])
		const plain = buildArtifact(base, noteTables)
		expect('values' in (plain.dimensions['workspace'] ?? {})).toBe(false)
		expect(schemaFromContract(plain).scopes.some((scope) => 'values' in scope)).toBe(false)
		expect(build(listed([]))).toEqual(["dimension 'workspace' values: lists no value (allowed: at least one, or no values field)"])
		expect(build(listed([{ value: 'acme' }, { value: 'acme' }]))).toEqual(["dimension 'workspace' values: lists the value 'acme' twice"])
		expect(build(listed([{ value: 'acme', label: ' ' }]))).toEqual([
			"dimension 'workspace' values: labels the value 'acme' with ' ' (allowed: 1 to 120 characters)",
		])
	})

	test("a dimension's value source: a person's query over it answering { values }, carried to the IAM schema with its path and action", () => {
		const text: SchemaShape = {
			type: 'string',
			format: null,
			minLength: null,
			maxLength: null,
			pattern: null,
			startsWith: null,
			endsWith: null,
			includes: null,
		}
		const valuesShape: SchemaShape = {
			type: 'object',
			fields: {
				values: {
					type: 'array',
					items: { type: 'object', fields: { value: text, label: { type: 'optional', inner: text } } },
					minItems: null,
					maxItems: 500,
				},
			},
		}
		const sourced = (valuesFrom: string, procedure: ProcedureDeclaration<SchemaShape>) => ({
			...withMounts({ ...base.mounts, api: { ...api, procedures: { ...api.procedures, workspaceValues: procedure } } }),
			dimensions: { ...base.dimensions, workspace: { ...base.dimensions['workspace'], valuesFrom } },
		})
		const good: ProcedureDeclaration<SchemaShape> = {
			'~kind': 'procedure',
			type: 'query',
			input: null,
			output: valuesShape,
			access: { action: 'notes.read', over: 'workspace' },
		}
		const artifact = buildArtifact(sourced('api.workspaceValues', good), noteTables)
		expect(artifact.dimensions['workspace']?.valuesFrom).toBe('api.workspaceValues')
		const scope = schemaFromContract(artifact).scopes.find((entry) => entry.type === 'workspace')
		expect(scope?.valueSource).toEqual({ endpoint: 'api.workspaceValues', path: '/api/workspaceValues', action: 'notes.read' })
		expect(appSchemaSchema.safeParse(schemaFromContract(artifact)).success).toBe(true)
		expect(schemaFromContract(buildArtifact(base, noteTables)).scopes.some((entry) => 'valueSource' in entry)).toBe(false)

		const where = "dimension 'workspace' valuesFrom"
		expect(build(sourced('api.nothing', good))).toEqual([`${where}: 'api.nothing' is not a procedure of the contract`])
		expect(build(sourced('api.workspaceValues', { ...good, type: 'mutation' }))).toContain(
			`${where}: 'api.workspaceValues' is not a query procedure (allowed: r.query(…) of an rpc mount)`,
		)
		expect(build(sourced('api.workspaceValues', { ...good, access: { action: 'notes.read', app: true } }))).toEqual([
			`${where}: 'api.workspaceValues' does not require an action over 'workspace' (allowed: access: { action: '<action>', over: 'workspace' })`,
		])
		const managed = sourced('api.workspaceValues', good)
		const managedWorkspace = { ...managed.dimensions['workspace'], members: { manage: 'notes.read', list: 'notes.read' } }
		expect(build({ ...managed, dimensions: { ...managed.dimensions, workspace: managedWorkspace } })).toContain(
			`${where}: 'api.workspaceValues' requires 'notes.read', which manages the members of 'workspace' (allowed: an action that reads, not members.manage)`,
		)
		expect(build(sourced('api.workspaceValues', { ...good, input: { type: 'object', fields: {} } }))).toEqual([
			`${where}: 'api.workspaceValues' takes an input (allowed: no input)`,
		])
		expect(build(sourced('api.workspaceValues', { ...good, output: { type: 'array', items: text, minItems: null, maxItems: null } }))).toEqual([
			`${where}: 'api.workspaceValues' does not answer { values: [{ value: string, label?: string }] }`,
		])
	})

	test("a directory other than 'labels', or one on a dimension that declares no members", () => {
		const problems = build({
			...base,
			dimensions: {
				...base.dimensions,
				note: { in: 'workspace', directory: 'labels' },
				workspace: { ...base.dimensions['workspace'], directory: 'names' },
			},
		})
		expect(problems).toEqual([
			"dimension 'workspace': its directory is 'names' (allowed: 'labels')",
			"dimension 'note': declares a directory and no members: { manage, list } whose list it labels",
		])
	})

	test('external on a role that is not a membership role, or a value other than true', () => {
		const problems = build({
			...base,
			roles: {
				...base.roles,
				support: { grants: ['contacts.read'], external: true },
				editor: { grants: ['notes.read'], member: { scope: 'workspace', assignableBy: ['owner'] }, external: false },
			},
		})
		expect(problems).toEqual([
			"role 'support': is declared external and is not a membership role: only a role with member: { scope, … } may admit externals",
			"role 'editor': its external is false (allowed: external: true, or no external)",
		])
	})

	test('an external membership role reaches the artifact; a role without it keeps the shape it had, so digests stay', () => {
		const artifact = buildArtifact(
			{
				...base,
				roles: { ...base.roles, partner: { grants: ['notes.read'], member: { scope: 'workspace', assignableBy: ['owner'] }, external: true } },
			},
			noteTables,
		)
		expect(artifact.roles['partner']).toEqual({ grants: ['notes.read'], member: { scope: 'workspace', assignableBy: ['owner'] }, external: true })
		expect(Object.keys(artifact.roles['editor'] ?? {}).sort()).toEqual(['grants', 'member'])
		expect(canonicalArtifactJson(buildArtifact(base, noteTables))).not.toContain('"external"')
	})

	test('the artifact boundary refuses external on a role that is not a membership role; translation carries the flag', () => {
		const member = { grants: ['notes.read'], member: { scope: 'workspace', assignableBy: ['owner'] }, external: true }
		const parsed = parseContractArtifact({ ...notesArtifact, roles: { ...notesArtifact.roles, partner: member } })
		expect(schemaFromContract(parsed).roles['partner']).toMatchObject({ member: { scope: 'workspace' }, external: true })

		const loose = { ...notesArtifact, roles: { ...notesArtifact.roles, partner: { grants: ['notes.read'], member: null, external: true } } }
		expect(() => parseContractArtifact(loose)).toThrow('only a membership role admits external principals')
		// An artifact that skipped the parser still reaches IAM with the flag, and IAM's own parser refuses it.
		const translated = schemaFromContract({
			...notesArtifact,
			roles: { ...notesArtifact.roles, partner: { grants: ['notes.read'], member: null, external: true } },
		})
		expect(translated.roles['partner']?.external).toBe(true)
		expect(appSchemaSchema.safeParse(translated).success).toBe(false)
	})

	test('assignableBy names a membership role of the same dimension or an application-wide role, and IAM takes it unchanged', () => {
		const assignable = (assignableBy: readonly string[]) => ({
			...base,
			roles: {
				...base.roles,
				author: { grants: ['notes.read'], member: { scope: 'note', assignableBy: ['author'] } },
				editor: { grants: ['notes.read'], member: { scope: 'workspace', assignableBy } },
			},
		})
		const artifact = buildArtifact(assignable(['owner', 'support']), noteTables)
		expect(artifact.roles['editor']?.member).toEqual({ scope: 'workspace', assignableBy: ['owner', 'support'] })
		const schema = schemaFromContract(parseContractArtifact(artifact))
		expect(schema.roles['editor']?.member).toEqual({ scope: 'workspace', assignableBy: ['owner', 'support'] })
		expect(appSchemaSchema.safeParse(schema).success).toBe(true)

		expect(build(assignable(['author', 'nobody', 'toString']))).toEqual(
			['author', 'nobody', 'toString'].map((assigner) =>
				`role 'editor': is assignable by '${assigner}', which is neither a membership role of 'workspace' nor an application-wide role (a role with no member)`
			),
		)
	})

	test("a role named after one of IAM's own roles", () => {
		const problems = build({ ...base, roles: { ...base.roles, admin: { grants: ['notes.read'] } } })
		expect(problems).toEqual(["role 'admin': is a role IAM defines itself for every application (reserved: admin); choose another name"])
	})

	test('a create of a dimension that lies in another one', () => {
		const problems = build({
			...withMounts({
				...base.mounts,
				api: {
					...api,
					procedures: {
						...api.procedures,
						draft: { '~kind': 'procedure', type: 'mutation', input: null, output, access: { action: 'notes.write', creates: 'note' } },
					},
				},
			}),
			dimensions: { ...base.dimensions, note: { in: 'workspace', creator: 'author' } },
			roles: { ...base.roles, author: { grants: ['notes.read', 'notes.write'], member: { scope: 'note', assignableBy: ['author'] } } },
		})
		expect(problems).toEqual([
			"procedure 'api.draft': creates a 'note', which lies in 'workspace' (allowed: a dimension without in; a contained value is a row a store inserts)",
		])
	})

	test('an unscoped write of a reference table, which no site writes', () => {
		const problems = build(withMounts({
			...base.mounts,
			api: {
				...api,
				procedures: {
					...api.procedures,
					fill: {
						'~kind': 'procedure',
						type: 'mutation',
						input: null,
						output,
						access: { member: true },
						declared: { unscoped: { countries: 'write', notes: 'write' } },
					},
				},
			},
		}))
		expect(problems).toEqual([
			"procedure 'api.fill': declares unscoped 'countries': 'write', and no site writes a reference table: its rows come from a migration (allowed: 'read')",
		])
	})

	test('an unscoped write of a view, which no site writes', () => {
		const view: TablePolicyArtifact = {
			scope: { mode: 'child', parent: 'notes', key: 'note_id', column: 'note_id', inherit: ['workspace_id'] },
			actions: { read: 'notes.read', insert: null, update: null, delete: null },
			insert: [],
			update: [],
			version: null,
			createdBy: null,
			columns: {},
			view: true,
		}
		const fill = (mode: 'read' | 'write') =>
			withMounts({
				...base.mounts,
				api: {
					...api,
					procedures: {
						...api.procedures,
						fill: {
							'~kind': 'procedure',
							type: 'mutation',
							input: null,
							output,
							access: { member: true },
							declared: { unscoped: { note_summaries: mode } },
						},
					},
				},
			})
		const tables = { ...noteTables, note_summaries: view }
		expect(problemsOf(() => buildArtifact(fill('write'), tables))).toEqual([
			"procedure 'api.fill': declares unscoped 'note_summaries': 'write', and no site writes a view: its rows come from the tables it reads (allowed: 'read')",
		])
		expect(buildArtifact(fill('read'), tables).tables['note_summaries']?.view).toBe(true)
	})

	test('an access view is carried as declared (ADR-0076)', () => {
		const notesTable = noteTables['notes']
		if (notesTable === undefined) throw new Error('the notes fixture changed')
		const access = { owner: { view: 'note_owners', row: 'note_id', principal: 'principal_id', member: null } }
		const related = { ...base, relations: { owner: { dimension: 'workspace' } } }
		const viewed = { ...noteTables, notes: { ...notesTable, access } }
		expect(buildArtifact(related, viewed).tables['notes']?.access).toEqual(access)
		expect(buildArtifact(base, noteTables).tables['notes']).not.toHaveProperty('access')
		// A relation reached by an access view alone needs no table that confers it; one reached by neither is refused.
		expect(problemsOf(() => buildArtifact(related, noteTables))).toEqual([
			"relation 'owner': is conferred by 0 tables; exactly one table declares confers.owner, or a table names an access view for it",
		])
		const unbound = { owner: { view: 'note_owners', row: 'note_id', principal: null, member: null } }
		expect(() => buildArtifact(related, { ...noteTables, notes: { ...notesTable, access: unbound } })).toThrow(
			/binds the principal, a member node or both/,
		)
		expect(problemsOf(() => buildArtifact(base, viewed))).toEqual([
			"table 'notes': names an access view for 'owner', which is not a relation of the vocabulary",
		])
	})

	test('a mutation in an export', () => {
		const products = base.exports['products']
		if (products === undefined) {
			throw new Error('the notes fixture changed')
		}
		const problems = build({
			...base,
			exports: {
				products: {
					...products,
					procedures: { put: { '~kind': 'procedure', type: 'mutation', input: null, output, access: { action: 'notes.read', over: 'workspace' } } },
				},
			},
		})
		expect(problems).toEqual(["procedure 'products.v1.put': an export serves queries only (allowed: c.query)"])
	})
})
