// A relay (`app.relay`, ADR-0100) and its steps (`app.step`) in the static reader: Control reads them from source into
// the same artifact the evaluated modules compile to, with each step in place, a const of the module or an import, and
// never requests a module only the relay's handler imports. The literal rule, the slice and the reader refuse a relay
// written outside the kit's forms.

import { compileContract, ContractError } from '@fabrika/app/contract'
import { canonicalArtifactJson } from '@fabrika/auth-core'
import { afterAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { app } from '../../../app/src/__tests__/kit-fixture/src/app-kit'
import { companies } from '../../../app/src/__tests__/kit-fixture/src/companies/endpoints'
import { tables } from '../../../app/src/__tests__/kit-fixture/src/db/tables'
import { deals } from '../../../app/src/__tests__/kit-fixture/src/deals/endpoints'
import { pipeline } from '../../../app/src/__tests__/kit-fixture/src/exports'
import { github, ledger, ledgers } from '../../../app/src/__tests__/kit-fixture/src/hooks'
import { close } from '../../../app/src/__tests__/kit-fixture/src/jobs'
import { shared } from '../../../app/src/__tests__/kit-fixture/src/shared'
import { checkApplication } from '../check'
import { ContractSourceError, readContractSource } from '../contract'
import { evaluateInBun, fetchedByControl, KIT_ROOT, materialize, readTree, removeMaterialized } from './colocated-helpers'

afterAll(removeMaterialized)

const CONTRACT = `import { app } from './src/app-kit'
import { companies } from './src/companies/endpoints'
import { deals } from './src/deals/endpoints'
import { pipeline } from './src/exports'
import { plain, upstream } from './src/gateway/endpoints'
import { github, ledger, ledgers } from './src/hooks'
import { close } from './src/jobs'
import { shared } from './src/shared'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { deals, companies, ledgers }),
	shared,
	github,
	ledger,
	health: c.health('/healthz'),
	jobs: { close },
	exports: { pipeline },
	upstream,
	plain,
}))
`

const SCHEMAS = `import { z } from 'zod/v4'

export const Bearer = z.strictObject({ token: z.string(), method: z.string(), path: z.string() })
export const Grant = z.strictObject({ allowed: z.boolean(), key: z.nullable(z.string()) })
export const Forwarded = z.strictObject({ path: z.string(), status: z.int() })
export const Recorded = z.strictObject({ ok: z.boolean() })
`

const STEPS = `import { app } from '../app-kit'
import { Bearer, Grant } from './schemas'

export const authorize = app.step({ input: Bearer, output: Grant }).handle(({ input, ctx }) => {
	ctx.app('crm.read')
	return { allowed: input.token !== '', key: input.token === '' ? null : 'upstream-key' }
})
`

const ENDPOINTS = `import { app } from '../app-kit'
import { forward } from './forward'
import { Forwarded, Recorded } from './schemas'
import { authorize } from './steps'

const record = app.step({ input: Forwarded, output: Recorded, limits: { timeoutMs: 20_000 } }).handle(({ ctx }) => {
	ctx.app('crm.write')
	return { ok: true }
})

const PlainSteps = { authorize }

const Edge = { issuer: 'https://edge.example/oidc', jwks: 'https://keys.edge.example/jwks.json', algorithms: ['RS256', 'ES256'], maxAgeMs: 60_000 } as const

export const upstream = app.relay('/upstream', {
	methods: ['PUT', 'GET', 'DELETE'],
	actions: ['crm.read', 'crm.write'],
	steps: {
		authorize,
		record,
		audit: app.step({ input: Forwarded, output: Recorded }).handle(() => ({ ok: true })),
	},
	limits: { maxBytes: 67_108_864, timeoutMs: 120_000 },
	egress: ['https://api.example.com'],
	issuers: { ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks', keysUnavailable: 'refuse' }, edge: Edge },
}).handle(async ({ request, ctx }) => {
	const path = new URL(request.url).pathname
	const grant = await ctx.run.authorize({ token: request.headers.get('authorization') ?? '', method: request.method, path })
	if (!grant.allowed || grant.key === null) return new Response(null, { status: 403 })
	const answer = await forward(request, grant.key, ctx.signal)
	await ctx.run.record({ path, status: answer.status })
	return answer
})

export const plain = app.relay('/plain', { methods: ['POST'], actions: ['crm.read'], steps: PlainSteps }).handle(() => new Response(null, { status: 204 }))
`

/** Imported by the relay's handler alone. */
const FORWARD = `export const forward = (request: Request, key: string, signal: AbortSignal): Promise<Response> =>
	fetch(\`https://api.example.com/\${new URL(request.url).pathname.slice(1)}\`, {
		method: request.method,
		headers: { authorization: \`Bearer \${key}\` },
		body: request.body,
		redirect: 'manual',
		signal,
	})
`

const source = (endpoints = ENDPOINTS, forward = FORWARD): Map<string, string> =>
	new Map([
		...readTree(KIT_ROOT),
		['fabrika.contract.ts', CONTRACT],
		['src/gateway/schemas.ts', SCHEMAS],
		['src/gateway/steps.ts', STEPS],
		['src/gateway/endpoints.ts', endpoints],
		['src/gateway/forward.ts', forward],
	])

const Bearer = z.strictObject({ token: z.string(), method: z.string(), path: z.string() })
const Grant = z.strictObject({ allowed: z.boolean(), key: z.nullable(z.string()) })
const Forwarded = z.strictObject({ path: z.string(), status: z.int() })
const Recorded = z.strictObject({ ok: z.boolean() })

const authorize = app.step({ input: Bearer, output: Grant }).handle(() => ({ allowed: true, key: null }))
const record = app.step({ input: Forwarded, output: Recorded, limits: { timeoutMs: 20_000 } }).handle(() => ({ ok: true }))
const PlainSteps = { authorize }
const Edge = {
	issuer: 'https://edge.example/oidc',
	jwks: 'https://keys.edge.example/jwks.json',
	algorithms: ['RS256', 'ES256'],
	maxAgeMs: 60_000,
} as const
const upstream = app.relay('/upstream', {
	methods: ['PUT', 'GET', 'DELETE'],
	actions: ['crm.read', 'crm.write'],
	steps: { authorize, record, audit: app.step({ input: Forwarded, output: Recorded }).handle(() => ({ ok: true })) },
	limits: { maxBytes: 67_108_864, timeoutMs: 120_000 },
	egress: ['https://api.example.com'],
	issuers: { ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks', keysUnavailable: 'refuse' }, edge: Edge },
}).handle(() => new Response(null))
const plain = app.relay('/plain', { methods: ['POST'], actions: ['crm.read'], steps: PlainSteps }).handle(() => new Response(null, { status: 204 }))

const evaluated = compileContract(
	app.contract((c) => ({
		api: c.rpc('/api', { deals, companies, ledgers }),
		shared,
		github,
		ledger,
		health: c.health('/healthz'),
		jobs: { close },
		exports: { pipeline },
		upstream,
		plain,
	})),
	tables,
)

/** The reader's findings on `files`, as `file:line:col rule message`, or `ContractError`'s problems. */
const refusals = (files: ReadonlyMap<string, string>): readonly string[] => {
	try {
		readContractSource(files)
	} catch (error) {
		if (error instanceof ContractSourceError) {
			return error.findings.map((finding) => `${finding.file}:${finding.line}:${finding.column} ${finding.rule} ${finding.message}`)
		}
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

/** The 1-based line of `endpoints` that holds `text`. */
const lineOf = (endpoints: string, text: string): number => endpoints.split('\n').findIndex((line) => line.includes(text)) + 1

/** `ENDPOINTS` with `from` replaced, which must occur in it. */
const endpointsWith = (from: string, to: string): string => {
	expect(ENDPOINTS).toContain(from)
	return ENDPOINTS.replace(from, to)
}

describe('a relay in the static reader', () => {
	test('reads into the same artifact as the evaluated contract, each step in place, a const or an import', () => {
		const read = readContractSource(fetchedByControl(source()))
		expect(read).toEqual(evaluated)
		expect(canonicalArtifactJson(read)).toBe(canonicalArtifactJson(evaluated))
		const mount = read.mounts['upstream']
		expect(mount?.kind === 'relay' ? Object.keys(mount.steps).sort() : []).toEqual(['audit', 'authorize', 'record'])
		expect(read.endpoints.filter((row) => row.kind === 'relay').map((row) => row.id)).toEqual([
			'plain.post',
			'upstream.delete',
			'upstream.get',
			'upstream.put',
		])
		expect(read.declared?.['upstream.relay']?.egress).toEqual(['https://api.example.com'])
		expect(mount?.kind === 'relay' ? mount.issuers : undefined).toEqual({
			ci: {
				issuer: 'https://token.ci.example',
				jwks: 'https://token.ci.example/.well-known/jwks',
				algorithms: ['RS256'],
				maxAgeMs: 600_000,
				keysUnavailable: 'refuse',
			},
			edge: { issuer: 'https://edge.example/oidc', jwks: 'https://keys.edge.example/jwks.json', algorithms: ['ES256', 'RS256'], maxAgeMs: 60_000 },
		})
		const plainMount = read.mounts['plain']
		expect(plainMount?.kind === 'relay' && !('issuers' in plainMount)).toBe(true)
	})

	test('reads the artifact Bun evaluates from the same files', () => {
		const directory = materialize(source())
		expect(evaluateInBun(join(directory, 'fabrika.contract.ts'), join(directory, 'src/db/tables.ts'))).toEqual({
			ok: true,
			json: canonicalArtifactJson(readContractSource(source())),
		})
	})

	test("a module only the relay's handler imports is never requested, and a broken one changes nothing", () => {
		expect(fetchedByControl(source()).has('src/gateway/forward.ts')).toBe(false)
		expect(canonicalArtifactJson(readContractSource(source(ENDPOINTS, 'throw new Error(((')))).toBe(canonicalArtifactJson(evaluated))
	})
})

describe('a relay written outside the kit forms is refused', () => {
	test('a list of methods that is not a literal (literal)', () => {
		const endpoints = endpointsWith("methods: ['PUT', 'GET', 'DELETE'],", "methods: ['PUT', 'GET'].concat(['DELETE']),")
		expect(refusals(source(endpoints))[0]).toStartWith(`src/gateway/endpoints.ts:${lineOf(endpoints, '.concat(')}:11 literal `)
	})

	test('a step a function builds (literal)', () => {
		const endpoints = endpointsWith(
			'audit: app.step({ input: Forwarded, output: Recorded }).handle(() => ({ ok: true })),',
			'audit: auditStep(),',
		)
		expect(refusals(source(endpoints))[0]).toStartWith(`src/gateway/endpoints.ts:${lineOf(endpoints, 'auditStep()')}:10 literal `)
	})

	test('a named handler of a relay or of a step is refused at its handle, and its module is never requested (literal)', () => {
		for (
			const [from, to, named] of [
				['.handle(() => new Response(null, { status: 204 }))', '.handle(serve)', 'serve'],
				['.handle(() => ({ ok: true })),', '.handle(acknowledge),', 'acknowledge'],
			] as const
		) {
			const endpoints = endpointsWith(from, to).replace("import { forward } from './forward'", `import { ${named}, forward } from './forward'`)
			const files = source(endpoints)
			expect(fetchedByControl(files).has('src/gateway/forward.ts')).toBe(false)
			const line = lineOf(endpoints, to)
			const column = (endpoints.split('\n')[line - 1] ?? '').indexOf('handle(') + 1
			expect(refusals(files)).toContain(
				`src/gateway/endpoints.ts:${line}:${column} literal a handler other than one inline function beside its builder`,
			)
		}
	})

	test('a step that is no app.step call (contract)', () => {
		const endpoints = endpointsWith(
			'audit: app.step({ input: Forwarded, output: Recorded }).handle(() => ({ ok: true })),',
			'audit: { input: Forwarded, output: Recorded },',
		)
		expect(refusals(source(endpoints))).toEqual([
			`src/gateway/endpoints.ts:${lineOf(endpoints, 'audit: {')}:10 contract step 'audit' is a object`,
		])
	})

	test("a step's input that is no object schema (contract)", () => {
		const endpoints = endpointsWith('audit: app.step({ input: Forwarded,', 'audit: app.step({ input: Forwarded.optional(),')
		expect(refusals(source(endpoints))).toEqual([
			`src/gateway/endpoints.ts:${lineOf(endpoints, 'Forwarded.optional()')}:28 contract the input of step 'audit' is not an object schema`,
		])
	})

	test('a method no relay serves (contract)', () => {
		const endpoints = endpointsWith("methods: ['PUT', 'GET', 'DELETE'],", "methods: ['PUT', 'HEAD'],")
		expect(refusals(source(endpoints))).toEqual([`src/gateway/endpoints.ts:${lineOf(endpoints, "'HEAD'")}:19 contract 'HEAD' is not a relay method`])
	})

	test('an option a step does not take and reach a relay never declares are refused in the words of buildArtifact', () => {
		const step = refusals(source(endpointsWith('limits: { timeoutMs: 20_000 } })', "limits: { timeoutMs: 20_000 }, sql: 'read' })")))
		expect(step.some((problem) => problem.startsWith("mount 'upstream' step 'record': 'sql' is not an option of"))).toBe(true)
		const relay = refusals(source(endpointsWith("egress: ['https://api.example.com'],", "egress: ['https://api.example.com'],\n\tsql: 'write',")))
		expect(relay.some((problem) => problem.startsWith("mount 'upstream': declares sql, which a relay never does"))).toBe(true)
	})

	test("an issuer's key set over http, an algorithm no issuer signs with, a misspelt field and a keysUnavailable other than refuse are refused in the words of buildArtifact", () => {
		expect(refusals(source(endpointsWith("jwks: 'https://token.ci.example/.well-known/jwks'", "jwks: 'http://token.ci.example/.well-known/jwks'"))))
			.toEqual([`mount 'upstream' issuer 'ci': jwks "http://token.ci.example/.well-known/jwks" is not an 'https:' URL`])
		expect(refusals(source(endpointsWith("algorithms: ['RS256', 'ES256']", "algorithms: ['RS256', 'HS256']")))).toEqual([
			`mount 'upstream' issuer 'edge': "HS256" is not an algorithm an issuer may sign with (allowed: 'ES256', 'RS256')`,
		])
		const misspelt = refusals(source(endpointsWith('maxAgeMs: 60_000 }', 'maxAge: 60_000 }')))
		expect(misspelt.some((problem) => problem.startsWith("mount 'upstream' issuer 'edge': 'maxAge' is not"))).toBe(true)
		expect(refusals(source(endpointsWith("keysUnavailable: 'refuse'", "keysUnavailable: 'grace'")))).toEqual([
			`mount 'upstream' issuer 'ci': keysUnavailable "grace" is not a policy (allowed: keysUnavailable: 'refuse', or none)`,
		])
	})
})

describe('the checker over a relay', () => {
	/** The findings in `src/gateway/`, as `file:line:col rule`. */
	const gateway = async (files: ReadonlyMap<string, string>): Promise<string[]> =>
		(await checkApplication({ root: KIT_ROOT, files }))
			.filter((finding) => finding.file.startsWith('src/gateway/'))
			.map((finding) => `${finding.file}:${finding.line}:${finding.column} ${finding.rule}`)

	test("a fetch the relay's egress admits passes; a handler outside endpoints.ts is a hint", async () => {
		expect(await gateway(source())).toEqual([`src/gateway/steps.ts:4:69 handler-location`])
	})

	test('a fetch to an origin the relay does not declare is refused (cross-app-fetch)', async () => {
		const findings = await gateway(source(ENDPOINTS, FORWARD.replace('https://api.example.com/', 'https://other.example.com/')))
		expect(findings).toContain('src/gateway/forward.ts:2:2 cross-app-fetch')
	})
})
