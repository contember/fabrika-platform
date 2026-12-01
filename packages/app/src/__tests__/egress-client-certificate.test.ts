// `clientCertificates` (ADR-0093): a site presents a client certificate (mutual TLS) to an exact origin its `egress`
// lists. The contract names the application variables that hold it; `boot` reads them; the guard attaches them to every
// hop to that origin, and only to it, with the server's certificate always checked. A handler never passes `tls`,
// `proxy` or `unix` itself. The last block runs a real handshake against a local Bun server and needs `openssl` on PATH.

import { compileContract, defineApp, defineVocabulary, parseContractArtifact } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { type ClientCertificate, installEgressGuard, readCertificateVariables, runAsSite, siteEgress } from '../implement/egress'

const PARTNER = 'https://partner.example.com'
const OTHER = 'https://hooks.example.com'
const CERT = '-----BEGIN CERTIFICATE-----\nMIIBclient\n-----END CERTIFICATE-----\n'
const KEY = '-----BEGIN PRIVATE KEY-----\nMIIBkey\n-----END PRIVATE KEY-----\n'
const CA = '-----BEGIN CERTIFICATE-----\nMIIBpartnerca\n-----END CERTIFICATE-----\n'
const VARIABLES = { cert: 'PARTNER_TLS_CERT', key: 'PARTNER_TLS_KEY', passphrase: 'PARTNER_TLS_PASSPHRASE', ca: 'PARTNER_TLS_CA' }
const ENV = { PARTNER_TLS_CERT: CERT, PARTNER_TLS_KEY: KEY, PARTNER_TLS_PASSPHRASE: 'correct horse', PARTNER_TLS_CA: CA }

const vocabulary = defineVocabulary({
	app: 'mtls',
	dimensions: { project: {} },
	actions: { 'projects.read': 'Read projects' },
	roles: { reader: { grants: ['projects.read'] } },
})
const app = defineApp(vocabulary)
const Answer = z.strictObject({ status: z.int() })
const Target = z.strictObject({ url: z.string() })

const calls = app.group({ callers: ['human'] }, (r) => ({
	submit: r.query({
		input: Target,
		output: Answer,
		access: { action: 'projects.read', app: true },
		egress: [PARTNER, OTHER],
		clientCertificates: { [PARTNER]: VARIABLES },
	}).handle(async ({ input }) => ({ status: (await fetch(input.url)).status })),
}))
const contract = app.contract((c) => ({ api: c.rpc('/api', { calls }) }))

function refusalOf(build: () => unknown): string {
	try {
		build()
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
	return ''
}

describe('the build and the artifact', () => {
	test('records the variables of each certificate under its site, never a value', () => {
		const artifact = compileContract(contract, {})
		expect(artifact.declared?.['api.calls.submit']?.clientCertificates).toEqual({ [PARTNER]: VARIABLES })
		expect(JSON.stringify(artifact)).not.toContain('BEGIN')
	})

	const refused = (egress: readonly `https://${string}`[], clientCertificates: unknown): string => {
		const group = app.group({ callers: ['human'] }, (r) => ({
			call: r.query({
				input: Target,
				output: Answer,
				access: { action: 'projects.read', app: true },
				egress,
				// The declaration as a cast or widened one would carry it: the build refuses it again.
				...JSON.parse(JSON.stringify({ clientCertificates })),
			}).handle(() => ({ status: 200 })),
		}))
		return refusalOf(() => compileContract(app.contract((c) => ({ api: c.rpc('/api', { group }) })), {}))
	}

	test('refuses an origin the site does not list, a pattern, and none at all', () => {
		expect(refused([OTHER], { [PARTNER]: VARIABLES })).toContain("names 'https://partner.example.com', which the site's egress does not list")
		expect(refused(['https://*.example.com'], { 'https://*.example.com': VARIABLES })).toContain('which is not an exact https origin')
		expect(refused([PARTNER], {})).toContain('clientCertificates is not an object of origins')
	})

	test('refuses every field but cert, key, passphrase and ca: no rejectUnauthorized, serverName or checkServerIdentity', () => {
		expect(refused([PARTNER], { [PARTNER]: { ...VARIABLES, rejectUnauthorized: false } })).toContain("'rejectUnauthorized' is not a field here")
		expect(refused([PARTNER], { [PARTNER]: { ...VARIABLES, serverName: 'other.example.com' } })).toContain("'serverName' is not a field here")
		expect(refused([PARTNER], { [PARTNER]: { ...VARIABLES, checkServerIdentity: 'x' } })).toContain("'checkServerIdentity' is not a field here")
		expect(refused([PARTNER], { [PARTNER]: { cert: 'PARTNER_TLS_CERT' } })).toContain('needs cert and key')
	})

	test('refuses a value where a variable name belongs, a FABRIKA_ variable, one variable twice, and a key no log would scrub', () => {
		// The refusal never repeats the value: a key or passphrase pasted inline must not reach the build's output.
		const pastedKey = refused([PARTNER], { [PARTNER]: { ...VARIABLES, key: KEY } })
		expect(pastedKey).toContain("gives the key of 'https://partner.example.com' something that is not the name of an application variable")
		expect(pastedKey).not.toContain('MIIBkey')
		expect(pastedKey).not.toContain('BEGIN')
		const pastedPassphrase = refused([PARTNER], { [PARTNER]: { ...VARIABLES, passphrase: 'correct horse battery' } })
		expect(pastedPassphrase).toContain("gives the passphrase of 'https://partner.example.com' something")
		expect(pastedPassphrase).not.toContain('correct horse battery')
		expect(refused([PARTNER], { [PARTNER]: { ...VARIABLES, key: 'FABRIKA_TOKEN_KEYS' } })).toContain('never FABRIKA_*')
		expect(refused([PARTNER], { [PARTNER]: { cert: 'PARTNER_TLS_KEY', key: 'PARTNER_TLS_KEY' } })).toContain('one application variable for two fields')
		expect(refused([PARTNER], { [PARTNER]: { cert: 'PARTNER_TLS_CERT', key: 'PARTNER_PEM' } })).toContain('a name the runtime does not scrub')
	})

	test("refuses one beside a cron job's egress: 'public'", () => {
		const crawl = app.cron('0 * * * *', { actions: ['projects.read'], egress: 'public', clientCertificates: { [PARTNER]: VARIABLES } }).handle(() => {})
		expect(refusalOf(() => compileContract(app.contract(() => ({ jobs: { crawl } })), {}))).toContain(
			"declares clientCertificates beside egress: 'public'",
		)
	})

	test('the artifact parser refuses a certificate for an origin the site does not list', () => {
		const artifact = compileContract(contract, {})
		const declared = artifact.declared?.['api.calls.submit']
		expect(() => parseContractArtifact({ ...artifact, declared: { 'api.calls.submit': { ...declared, egress: [OTHER] } } })).toThrow(
			"which the site's egress does not list",
		)
	})
})

describe('boot reads the variables', () => {
	const declared = { 'api.calls.submit': { egress: [PARTNER], clientCertificates: { [PARTNER]: VARIABLES } } }

	test('reads each named variable once, and names a missing or non-PEM one without its value', () => {
		const problems: string[] = []
		expect(readCertificateVariables(declared, ENV, { presentsClientCertificates: true }, problems)).toEqual(ENV)
		expect(problems).toEqual([])
		readCertificateVariables(
			declared,
			{ ...ENV, PARTNER_TLS_KEY: '', PARTNER_TLS_CA: 'not a certificate' },
			{ presentsClientCertificates: true },
			problems,
		)
		expect(problems).toEqual([
			"site 'api.calls.submit' presents a client certificate to https://partner.example.com, with its key in the application variable PARTNER_TLS_KEY, which is not set",
			"site 'api.calls.submit' presents a client certificate to https://partner.example.com, with its ca in the application variable PARTNER_TLS_CA, which holds no PEM block (-----BEGIN …)",
		])
	})

	test("refuses a runtime whose fetch presents none, a Worker's", () => {
		const problems: string[] = []
		readCertificateVariables(declared, ENV, { presentsClientCertificates: false }, problems)
		expect(problems).toEqual([
			"site 'api.calls.submit' presents a client certificate to https://partner.example.com, and this runtime's fetch presents none (a client certificate needs the Bun runtime, not a Worker)",
		])
	})

	test('a kit without the variables does not boot', () => {
		expect(refusalOf(() => testKit(serve(contract, { database: null }), { env: {} }))).toContain(
			'with its cert in the application variable PARTNER_TLS_CERT, which is not set',
		)
	})
})

describe('the guard attaches the certificate', () => {
	let fetchStub: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>> | undefined
	afterEach(() => {
		fetchStub?.mockRestore()
		fetchStub = undefined
	})

	/** A partner that answers each URL by `routes`, recording each hop's URL, `tls`, `keepalive` and `Host`. */
	function partner(routes: Record<string, () => Response>) {
		const sent: { url: string; tls: unknown; keepalive: unknown; host: string | null }[] = []
		fetchStub = spyOn(globalThis, 'fetch').mockImplementation(
			Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input)
				sent.push({
					url,
					tls: init === undefined ? undefined : Reflect.get(init, 'tls'),
					keepalive: init?.keepalive,
					host: new Headers(init?.headers).get('host'),
				})
				return routes[url]?.() ?? new Response('ok', { status: 200 })
			}, { preconnect: fetch.preconnect }),
		)
		installEgressGuard()
		return sent
	}

	const certificate: ClientCertificate = { cert: CERT, key: KEY, passphrase: 'correct horse', ca: CA }
	const egress = { origins: [PARTNER, OTHER], certificates: new Map([[PARTNER, certificate]]) }
	const presented = {
		cert: CERT,
		key: KEY,
		passphrase: 'correct horse',
		ca: CA,
		rejectUnauthorized: true,
		serverName: 'partner.example.com',
	}

	test('to its origin only, with the server checked against the origin, no pooled connection and no Host of its own', async () => {
		const sent = partner({})
		await runAsSite("procedure 'submit'", egress, () => fetch(`${PARTNER}/v1/orders`, { headers: { host: 'other.partner.example.com' } }))
		await runAsSite("procedure 'submit'", egress, () => fetch('https://PARTNER.example.com./v1/orders'))
		await runAsSite("procedure 'submit'", egress, () => fetch(`${OTHER}/in`))
		expect(sent).toEqual([
			{ url: `${PARTNER}/v1/orders`, tls: presented, keepalive: false, host: null },
			{ url: 'https://partner.example.com./v1/orders', tls: presented, keepalive: false, host: null },
			{ url: `${OTHER}/in`, tls: undefined, keepalive: undefined, host: null },
		])
	})

	test('a redirect from its origin to another declared origin goes there without it', async () => {
		const sent = partner({ [`${PARTNER}/v1/orders`]: () => new Response(null, { status: 307, headers: { location: `${OTHER}/in` } }) })
		await runAsSite("procedure 'submit'", egress, () => fetch(`${PARTNER}/v1/orders`, { method: 'POST', body: 'order' }))
		expect(sent.map(({ url, tls }) => ({ url, tls }))).toEqual([{ url: `${PARTNER}/v1/orders`, tls: presented }, {
			url: `${OTHER}/in`,
			tls: undefined,
		}])
	})

	test("refuses a handler's own tls even to the certificate's origin, and sends nothing", async () => {
		const sent = partner({})
		for (
			const tls of [{ cert: CERT, key: KEY }, { rejectUnauthorized: false }, { serverName: 'other.example.com' }, {
				checkServerIdentity: () => undefined,
			}]
		) {
			const refusal = await runAsSite("procedure 'submit'", egress, () => fetch(`${PARTNER}/v1/orders`, { tls }))
				.catch((error: unknown) => error)
			expect(refusal).toMatchObject({ reason: 'refused_transport' })
		}
		expect(sent).toEqual([])
	})

	test('a site without a certificate, or under no declaration, presents none', async () => {
		const sent = partner({})
		await runAsSite("procedure 'plain'", [PARTNER], () => fetch(`${PARTNER}/v1/orders`))
		const withoutVariables = siteEgress({ egress: [PARTNER], clientCertificates: { [PARTNER]: VARIABLES } }, null, {})
		await runAsSite("procedure 'unread'", withoutVariables, () => fetch(`${PARTNER}/v1/orders`))
		expect(sent.map(({ tls }) => tls)).toEqual([undefined, undefined])
	})

	test('a booted handler presents the certificate its site declares, read from the variables', async () => {
		const sent = partner({})
		const kit = testKit(serve(contract, { database: null }), { env: ENV })
		const call = kit.browser(kit.testCaller([{ action: 'projects.read' }]))
		const ask = async (url: string) =>
			call('/api/calls.submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) })
		expect((await ask(`${PARTNER}/v1/orders`)).status).toBe(200)
		expect((await ask(`${OTHER}/in`)).status).toBe(200)
		expect(sent.map(({ url, tls }) => ({ url, tls }))).toEqual([{ url: `${PARTNER}/v1/orders`, tls: presented }, {
			url: `${OTHER}/in`,
			tls: undefined,
		}])
	})
})

const openssl = Bun.which('openssl')
describe.skipIf(openssl === null)('a real handshake against a server that requires a client certificate (needs openssl)', () => {
	let directory = ''
	let server: ReturnType<typeof Bun.serve> | undefined
	let origin = ''
	const files: Record<string, string> = {}
	const PASSPHRASE = 'partner passphrase'

	/** A throwaway self-signed certificate, its key encrypted under `passphrase` when one is given. */
	function selfSigned(name: string, subject: string, extension: string, passphrase: string | null): void {
		const made = Bun.spawnSync([
			openssl ?? 'openssl',
			'req',
			'-x509',
			'-newkey',
			'ec',
			'-pkeyopt',
			'ec_paramgen_curve:prime256v1',
			...(passphrase === null ? ['-nodes'] : ['-passout', `pass:${passphrase}`]),
			'-days',
			'1',
			'-subj',
			subject,
			'-addext',
			extension,
			'-keyout',
			join(directory, `${name}-key.pem`),
			'-out',
			join(directory, `${name}-cert.pem`),
		])
		expect(made.exitCode).toBe(0)
		files[`${name}-cert`] = readFileSync(join(directory, `${name}-cert.pem`), 'utf8')
		files[`${name}-key`] = readFileSync(join(directory, `${name}-key.pem`), 'utf8')
	}

	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), 'fabrika-mtls-'))
		selfSigned('server', '/CN=localhost', 'subjectAltName=DNS:localhost', null)
		selfSigned('client', '/CN=fabrika-client', 'extendedKeyUsage=clientAuth', PASSPHRASE)
		selfSigned('stranger', '/CN=stranger', 'subjectAltName=DNS:localhost', null)
		selfSigned('elsewhere', '/CN=elsewhere.example', 'subjectAltName=DNS:elsewhere.example', null)
		server = Bun.serve({
			hostname: 'localhost',
			port: 0,
			tls: {
				cert: files['server-cert'],
				key: files['server-key'],
				ca: files['client-cert'],
				requestCert: true,
				rejectUnauthorized: true,
			},
			fetch: () => new Response('authenticated'),
		})
		origin = `https://localhost:${server.port}`
	})
	afterAll(async () => {
		await server?.stop(true)
		rmSync(directory, { recursive: true, force: true })
	})

	const failure = async (work: () => Promise<Response>): Promise<unknown> => await work().then(() => null, (error: unknown) => error)
	const declared = (certificate: ClientCertificate) => ({ origins: [origin], certificates: new Map([[origin, certificate]]) })

	test('the server refuses a request without a client certificate', async () => {
		installEgressGuard()
		expect(await failure(() => fetch(`${origin}/`, { tls: { ca: files['server-cert'] }, keepalive: false }))).not.toBeNull()
	})

	test('the declared certificate, its key under its passphrase, passes', async () => {
		installEgressGuard()
		const certificate = { cert: files['client-cert'] ?? '', key: files['client-key'] ?? '', passphrase: PASSPHRASE, ca: files['server-cert'] ?? '' }
		const answer = await runAsSite("procedure 'submit'", declared(certificate), () => fetch(`${origin}/`))
		expect(await answer.text()).toBe('authenticated')
	})

	test('the server is still checked: a server the declared CA does not vouch for is refused', async () => {
		installEgressGuard()
		const certificate = { cert: files['client-cert'] ?? '', key: files['client-key'] ?? '', passphrase: PASSPHRASE, ca: files['stranger-cert'] ?? '' }
		expect(await failure(() => runAsSite("procedure 'submit'", declared(certificate), () => fetch(`${origin}/`)))).not.toBeNull()
	})

	test("the server's name is checked even when the declared CA vouches for its certificate, issued for another host", async () => {
		installEgressGuard()
		// A partner's private CA usually signs many hosts: one it signed for another name answers on the declared origin.
		const elsewhere = Bun.serve({
			hostname: 'localhost',
			port: 0,
			tls: { cert: files['elsewhere-cert'], key: files['elsewhere-key'], ca: files['client-cert'], requestCert: true, rejectUnauthorized: true },
			fetch: () => new Response('authenticated'),
		})
		try {
			const target = `https://localhost:${elsewhere.port}`
			const client = { cert: files['client-cert'] ?? '', key: files['client-key'] ?? '', passphrase: PASSPHRASE }
			// The certificate and the CA are otherwise good: under the name the certificate was issued for, it passes.
			const named = await fetch(`${target}/`, {
				keepalive: false,
				tls: { ...client, ca: files['elsewhere-cert'] ?? '', serverName: 'elsewhere.example' },
			})
			expect(await named.text()).toBe('authenticated')
			const certificate = { ...client, ca: files['elsewhere-cert'] ?? '' }
			const refusal = await failure(() =>
				runAsSite("procedure 'submit'", { origins: [target], certificates: new Map([[target, certificate]]) }, () => fetch(`${target}/`))
			)
			expect(String(refusal)).toContain('ERR_TLS_CERT_ALTNAME_INVALID')
		} finally {
			await elsewhere.stop(true)
		}
	})
})
