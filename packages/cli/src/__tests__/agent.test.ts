import type { RpcFetch } from '@fabrika/app'
import { describe, expect, test } from 'bun:test'
import { type AgentCommandDependencies, agentCredentialKey, runAgentCommand } from '../agent.js'
import type { ControlOAuthDependencies } from '../control-oauth.js'

const APP = 'https://crm.example.test'
const IAM = 'https://iam.example.test'

/** An application's metadata and procedures, and IAM's endpoints: refresh tokens rotate, and a spent one is refused. */
function fakeApplication(
	options: { approvedScope?: string; actions?: boolean; issuer?: () => string; metadata?: () => Response; answer?: (request: Request) => Response } =
		{},
) {
	const starts: URLSearchParams[] = []
	const calls: Request[] = []
	const live = new Map<string, string>()
	let serial = 0
	const issue = (scope: string): Response => {
		const refresh = `rt-${++serial}`
		live.set(refresh, scope)
		return Response.json({ access_token: `at-${serial}-${scope}`, token_type: 'Bearer', expires_in: 300, refresh_token: refresh, scope })
	}
	const fetch: RpcFetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url === `${APP}/.well-known/oauth-protected-resource`) {
			return options.metadata?.() ?? Response.json({ resource: APP, authorization_servers: [options.issuer?.() ?? IAM] })
		}
		if (request.url.endsWith('/.well-known/oauth-authorization-server')) {
			const { origin: issuer } = new URL(request.url)
			return Response.json({
				issuer,
				token_endpoint: `${issuer}/oauth/token`,
				device_authorization_endpoint: `${issuer}/oauth/device_authorization`,
				...(options.actions === false ? {} : { agent_action_scopes_supported: true }),
			})
		}
		if (request.url.startsWith(APP)) {
			calls.push(request.clone())
			return options.answer?.(request) ?? Response.json({ result: { ok: true } })
		}
		const form = new URLSearchParams(await request.text())
		if (request.url === `${IAM}/oauth/device_authorization`) {
			starts.push(form)
			return Response.json({
				device_code: `device-code:${form.get('scope')}`,
				user_code: 'BCDF-GHJK',
				verification_uri: `${IAM}/oauth/device`,
				expires_in: 1800,
				interval: 5,
			})
		}
		if (form.get('grant_type') === 'refresh_token') {
			const token = form.get('refresh_token') ?? ''
			const scope = live.get(token)
			live.delete(token)
			return scope === undefined ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : issue(scope)
		}
		return issue(options.approvedScope ?? (form.get('device_code') ?? '').slice('device-code:'.length))
	}
	return { fetch, starts, calls }
}

/** `run` invokes one command as its own process would: with nothing kept from the last one but the helper's store. */
function commandLine(application: ReturnType<typeof fakeApplication>, inputs: Readonly<Record<string, string>> = {}) {
	const stored = new Map<string, string>()
	const notes: string[] = []
	const output: string[] = []
	let clock = 1_000_000
	const oauth: ControlOAuthDependencies = {
		fetch: application.fetch,
		helper: {
			get: async (origin) => stored.get(origin) ?? null,
			store: async (origin, token) => void stored.set(origin, token),
		},
		lock: async () => async () => {},
		now: () => clock,
		sleep: async (ms) => void (clock += ms),
		note: (line) => notes.push(line),
	}
	const deps: AgentCommandDependencies = {
		oauth,
		readInput: async (path) => inputs[path] ?? '',
		write: (text) => output.push(text),
	}
	return { stored, notes, output, run: (...argv: string[]) => runAgentCommand(argv[0], argv.slice(1), deps) }
}

const bearer = (request: Request | undefined) => request?.headers.get('authorization')

describe('fabrika agent login', () => {
	test('asks for one application, scope, lifetime and label, and shows the link and never a token', async () => {
		const application = fakeApplication()
		const cli = commandLine(application)
		await cli.run('login', APP, '--scope=write:project=p-1', '--lifetime=30d', '--label=Import agent')
		expect(Object.fromEntries(application.starts[0] ?? [])).toEqual({
			client_id: 'agent-cli',
			resource: APP,
			scope: 'write:project=p-1',
			lifetime: '2592000',
			agent_label: 'Import agent',
		})
		expect(cli.output).toEqual([])
		expect(cli.notes.join('\n')).toContain(`Open ${IAM}/oauth/device and confirm the code BCDF-GHJK.`)
		expect(cli.notes.join('\n')).toContain(`fabrika agent call ${APP} <path> --scope=write:project=p-1`)
		expect(cli.notes.join('\n')).not.toMatch(/rt-|at-/)
		expect([...cli.stored.values()]).toEqual(['rt-1'])
	})

	test('says so when the person approved less than the agent asked for', async () => {
		const cli = commandLine(fakeApplication({ approvedScope: 'read' }))
		await cli.run('login', APP, '--scope=write')
		expect(cli.notes).toContain('The person approved read, not write.')
	})

	test('asks for the actions in order, and names what the person took away', async () => {
		const application = fakeApplication({ approvedScope: 'write action:deals.read' })
		const cli = commandLine(application)
		await cli.run('login', APP, '--action=deals.update', '--scope=write', '--action=deals.read')
		expect(application.starts[0]?.get('scope')).toBe('write action:deals.read action:deals.update')
		expect(cli.notes).toContain('The person approved write action:deals.read, not write action:deals.read action:deals.update.')
		expect(cli.notes.join('\n')).toContain(`fabrika agent call ${APP} <path> --scope=write --action=deals.read --action=deals.update`)
		// The grant answers to the flags it was asked with, in any order.
		await cli.run('call', APP, '/api/deals.list', '--scope=write', '--action=deals.update', '--action=deals.read')
		await expect(cli.run('call', APP, '/api/deals.list', '--scope=write')).rejects.toThrow(`holds no grant for write at ${APP}`)
	})

	test('refuses --action at an IAM that does not announce it, before it asks anyone or spends a refresh', async () => {
		const options = { actions: true }
		const application = fakeApplication(options)
		const cli = commandLine(application)
		await cli.run('login', APP, '--action=deals.read')
		options.actions = false
		const refused = `${IAM} cannot cut a grant to actions; the installation needs an upgrade`
		await expect(cli.run('login', APP, '--action=deals.read')).rejects.toThrow(refused)
		await expect(cli.run('call', APP, '/api/deals.list', '--action=deals.read')).rejects.toThrow(refused)
		expect(application.starts).toHaveLength(1)
		expect([...cli.stored.values()]).toEqual(['rt-1'])
		await cli.run('login', APP)
	})

	test('refuses, before anyone is asked, what is no application for agents and what IAM would refuse', async () => {
		const application = fakeApplication({ metadata: () => new Response('not found', { status: 404 }) })
		const cli = commandLine(application)
		await expect(cli.run('login', APP)).rejects.toThrow("no application whose approved contract lists the caller 'agent'")
		await expect(cli.run('login', 'http://crm.example.test')).rejects.toThrow('must be https://<host> alone')
		await expect(cli.run('login', APP, '--scope=admin')).rejects.toThrow('--scope must be read, write')
		for (const actions of [['--action=*'], ['--action=deals.*'], ['--action=deals.read', '--action=deals.read'], ['--action=deals']]) {
			await expect(cli.run('login', APP, ...actions)).rejects.toThrow("--action is an action of the application's contract")
		}
		await expect(cli.run('login', APP, '--lifetime=2d')).rejects.toThrow('--lifetime must be one of 1h, 24h, 7d, 30d')
		await expect(cli.run('login', APP, '--label= x')).rejects.toThrow('--label is at most 64 characters')
		await expect(cli.run('login', APP, '--scopes=read')).rejects.toThrow('agent login takes no --scopes')
		expect(application.starts).toEqual([])
	})
})

describe('the stored grants of one application', () => {
	test('a second grant with another scope leaves the first one usable, and each call takes the grant of its --scope', async () => {
		const application = fakeApplication()
		const cli = commandLine(application)
		await cli.run('login', APP, '--scope=read')
		await cli.run('login', APP, '--scope=write:project=p-1')
		expect(cli.stored.size).toBe(2)
		await cli.run('call', APP, '/api/deals.list')
		await cli.run('call', APP, '/api/deals.update', '--scope=write:project=p-1')
		await cli.run('call', APP, '/api/deals.list', '--scope=read')
		expect(application.calls.map(bearer)).toEqual(['Bearer at-3-read', 'Bearer at-4-write:project=p-1', 'Bearer at-5-read'])
		await expect(cli.run('call', APP, '/api/deals.list', '--scope=write')).rejects.toThrow(`holds no grant for write at ${APP}`)
	})

	test('an application that later names another authorization server gets no refresh token sent there', async () => {
		let issuer = IAM
		const application = fakeApplication({ issuer: () => issuer })
		const cli = commandLine(application)
		await cli.run('login', APP)
		issuer = 'https://other-iam.example.test'
		await expect(cli.run('call', APP, '/api/deals.list')).rejects.toThrow(`holds no grant for read at ${APP}`)
		expect([...cli.stored.values()]).toEqual(['rt-1'])
	})

	test('a key is an https origin of letters, digits, dots and dashes that no application can have', () => {
		const keys = [
			agentCredentialKey({ origin: APP, scope: 'read' }, IAM),
			agentCredentialKey({ origin: APP, scope: 'read' }, 'https://other-iam.example.test'),
			agentCredentialKey({ origin: APP, scope: 'write' }, IAM),
			agentCredentialKey({ origin: 'http://localhost:18080', scope: 'read' }, IAM),
			agentCredentialKey({ origin: 'http://[::1]:18080', scope: 'read' }, IAM),
		]
		expect(new Set(keys).size).toBe(keys.length)
		for (const key of keys) {
			expect(key).toMatch(/^https:\/\/[A-Za-z0-9.-]+\.invalid$/)
			expect(new URL(key).origin).toBe(key)
		}
	})
})

describe('fabrika agent call', () => {
	const signedIn = async (application: ReturnType<typeof fakeApplication>, inputs?: Readonly<Record<string, string>>) => {
		const cli = commandLine(application, inputs)
		await cli.run('login', APP)
		return cli
	}

	test('posts the JSON input to the application alone, follows no redirect, and prints the result', async () => {
		const application = fakeApplication({ answer: () => Response.json({ result: { id: 'd-1' } }) })
		const cli = await signedIn(application, { '-': '{ "id": "d-1" }' })
		await cli.run('call', APP, '/api/deals.update', '--input=-')
		const [request] = application.calls
		expect(request?.method).toBe('POST')
		expect(request?.headers.get('content-type')).toBe('application/json')
		expect(request?.redirect).toBe('manual')
		expect(await request?.json()).toEqual({ id: 'd-1' })
		expect(cli.output).toEqual(['{\n  "id": "d-1"\n}\n'])
	})

	test('without --input it sends {}, and --get puts the input in the query string', async () => {
		const application = fakeApplication()
		const cli = await signedIn(application)
		await cli.run('call', APP, '/api/deals.list')
		await cli.run('call', APP, '/api/deals.top?limit=3', '--get')
		expect(await application.calls[0]?.text()).toBe('{}')
		expect([application.calls[1]?.method, application.calls[1]?.url]).toEqual(['GET', `${APP}/api/deals.top?limit=3`])
	})

	test('sends nothing to another origin, and refuses an input that is no JSON before it spends a refresh', async () => {
		const application = fakeApplication()
		const cli = await signedIn(application, { 'broken.json': '{' })
		for (const path of ['//evil.example.test/api', 'https://evil.example.test/', '/\\evil.example.test/', 'api/deals.list']) {
			await expect(cli.run('call', APP, path)).rejects.toThrow('the path starts with /')
		}
		await expect(cli.run('call', APP, '/api/deals.update', '--input=broken.json')).rejects.toThrow('broken.json is not valid JSON')
		expect(application.calls).toEqual([])
		expect([...cli.stored.values()]).toEqual(['rt-1'])
	})

	test("a refusal names the application's error, or the scope the proxy asks for, and prints nothing on stdout", async () => {
		const answers = [
			Response.json({ error: { type: 'validation', message: 'Invalid input', issues: [{ path: ['id'] }] } }, { status: 400 }),
			Response.json({ error: { type: 'not_found', message: 'No such report' } }, {
				status: 404,
				headers: { 'content-disposition': 'attachment' },
			}),
			new Response('forbidden', {
				status: 403,
				headers: { 'www-authenticate': `Bearer resource_metadata="${APP}/x", error="insufficient_scope", scope="write:project=p-1"` },
			}),
			new Response('forbidden', { status: 403, headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="read"' } }),
			new Response('unauthorized', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } }),
			new Response('unauthorized', { status: 401 }),
			new Response(null, { status: 302, headers: { location: 'https://evil.example.test/' } }),
			new Response('a,b', { headers: { 'content-type': 'text/csv' } }),
			Response.json({ rows: [1, 2] }),
			Response.json({ result: 1 }, { headers: { 'content-disposition': 'attachment; filename="report.json"' } }),
		]
		const cli = await signedIn(fakeApplication({ answer: () => answers.shift() ?? Response.error() }))
		const call = () => cli.run('call', APP, '/api/deals.update')
		await expect(call()).rejects.toThrow(/^HTTP 400 validation: Invalid input\n[^]*"id"/)
		await expect(call()).rejects.toThrow('HTTP 404 not_found: No such report')
		await expect(call()).rejects.toThrow('HTTP 403: the procedure needs --scope=write:project=p-1')
		await expect(call()).rejects.toThrow('the person approved this grant for less')
		await expect(call()).rejects.toThrow('run `fabrika agent login` again')
		await expect(call()).rejects.toThrow('the procedure is not open to agents')
		await expect(call()).rejects.toThrow('HTTP 302: the application refused the call')
		for (let file = 0; file < 3; file++) await expect(call()).rejects.toThrow('agent call receives no file')
		expect(cli.output).toEqual([])
	})

	test('drops an answer that repeats the access token, whatever its content type', async () => {
		const types = ['application/json', 'text/plain']
		const cli = await signedIn(fakeApplication({
			answer: (request) =>
				new Response(JSON.stringify({ result: request.headers.get('authorization') }), { headers: { 'content-type': types.shift() ?? '' } }),
		}))
		for (let answer = 0; answer < 2; answer++) {
			await expect(cli.run('call', APP, '/api/echo')).rejects.toThrow("The application's answer carried the access token; it was dropped")
		}
		expect(cli.output).toEqual([])
	})
})
