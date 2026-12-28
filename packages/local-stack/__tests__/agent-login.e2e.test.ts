/**
 * `fabrika agent` at a deployed application, end to end in one process (ADR-0090): the CLI's own commands, IAM as its
 * Worker runs, and the proxy Worker's handler with an application's endpoint table. The application behind the proxy is
 * a stand-in that answers what the proxy handed it; `packages/app`'s `agent-isolation.test.ts` covers the framework's
 * side. Requests travel over an in-memory network keyed by origin.
 */

import { type McpToolDefinition, parseAccessClaims, SESSION_COOKIE, VIA_HEADER } from '@fabrika/auth-core'
import { ENDPOINT_HEADER, HttpIamGateway, PROXY_TOKEN_HEADER, silentLogger } from '@fabrika/proxy-core'
import { afterEach, expect, test } from 'bun:test'
import { type AgentCommandDependencies, runAgentCommand } from '../../cli/src/agent'
import { createHarness, seedInlineGrant, seedUser } from '../../iam/src/__tests__/helpers/harness'
import { createIamApp } from '../../iam/src/app'
import type { Env as IamEnv } from '../../iam/src/env'
import { createCloudflareProxyHandler } from '../../provider-cloudflare/src/proxy-worker'
import { contractAppWith, endpointRow } from '../../proxy-core/src/__tests__/helpers'

const APP_ID = 'crm@prod'
const APP_HOST = 'crm.example.test'
const APP = `https://${APP_HOST}`
const ISSUER = 'https://iam.example.test'
/** IAM's private address, the one the proxy calls. */
const IAM_PRIVATE = 'http://iam.internal:3000'
const PROXY_KEY = 'iam-proxy-key-for-the-in-process-agent'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const row = (kind: 'query' | 'mutation', name: string, callers = ['human', 'agent']) =>
	endpointRow({
		id: `api.deals.${name}`,
		kind,
		method: 'POST',
		path: `/api/deals.${name}`,
		callers,
		requirement: { kind: 'member' },
		admission: { contentTypes: ['application/json'], maxBytes: 1024 },
	})

/** The two procedures an agent may call, as the tools a published contract makes of them (ADR-0109). */
const tool = (name: 'list' | 'update', annotations: McpToolDefinition['annotations']): McpToolDefinition => ({
	name: `${name}_deals`,
	description: `The ${name} procedure of deals.`,
	endpoint: `api.deals.${name}`,
	annotations,
	inputSchema: { type: 'object' },
	outputSchema: { type: 'object' },
})

/** The application answers the endpoint the proxy chose and what the person's token it injected carries. */
async function application(request: Request): Promise<Response> {
	const payload = request.headers.get(PROXY_TOKEN_HEADER)?.split('.')[1] ?? ''
	const claims = parseAccessClaims(JSON.parse(Buffer.from(payload, 'base64url').toString()))
	return Response.json({
		result: {
			endpoint: request.headers.get(ENDPOINT_HEADER)?.split('@')[0],
			person: claims?.sub,
			agent: claims?.act?.label,
			...(request.headers.has(VIA_HEADER) ? { via: request.headers.get(VIA_HEADER) } : {}),
			permissions: claims?.perms.map((entry) => `${entry.action}@${entry.scope?.type ?? '*'}=${entry.scope?.value ?? '*'}`).sort(),
			input: await request.json(),
		},
	})
}

async function installation() {
	const background: Promise<unknown>[] = []
	const exec = { waitUntil: (promise: Promise<unknown>) => void background.push(promise) }
	const harness = createHarness()
	cleanups.push(async () => {
		await Promise.allSettled(background)
		harness.sqlite.close()
	})
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
	const unused = () => {
		throw new Error('IAM reaches its database through REPOSITORIES')
	}
	const env: IamEnv = {
		DB: { prepare: unused, batch: unused },
		REPOSITORIES: harness.repositories,
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ENVIRONMENT: 'prod',
		ISSUER,
		FABRIKA_IAM_SIGNING_KEYS: JSON.stringify([await crypto.subtle.exportKey('jwk', pair.privateKey)]),
		FABRIKA_IAM_PROVISIONING_KEY: '',
		OIDC_ENABLED: 'false',
		PASSWORD_ENABLED: 'true',
		// The console's own resource, which every installation serves; an application's needs no configuration.
		OAUTH_CONFIG: JSON.stringify({
			resources: [{
				app: 'vozka',
				resource: 'https://console.example.test/api/rpc',
				client: 'cli',
				scopeGrants: [{ scope: 'read', permissions: [{ action: 'deploy.read' }] }],
			}],
		}),
	}
	const iam = createIamApp({ rpcKey: 'iam-rpc-key-for-the-in-process-agent', proxyKey: PROXY_KEY })
	const iamHandler = (request: Request) => iam.fetch(request, env, exec)
	const proxy = createCloudflareProxyHandler({
		IAM: new HttpIamGateway({ origin: IAM_PRIVATE, key: PROXY_KEY, fetch: (input, init) => iamHandler(new Request(input, init)) }),
		FABRIKA_IAM_ISSUER: ISSUER,
		FABRIKA_PROXY_MANIFEST_JSON: JSON.stringify({
			apps: [
				contractAppWith([row('query', 'list'), row('mutation', 'update'), row('mutation', 'purge', ['human'])], [], {
					id: APP_ID,
					hosts: [APP_HOST],
					upstream: 'APP',
					mcp: { tools: [tool('list', { readOnlyHint: true }), tool('update', { readOnlyHint: false, destructiveHint: true, idempotentHint: false })] },
				}),
			],
		}),
		APP: { fetch: application },
	}, silentLogger)

	// The environment as Control reconciles it: its schema, its origin, and an unprotected environment's `agent-write` gate.
	await harness.repositories.appSchema.reconcileAppSchema({
		app: APP_ID,
		scopes: [{ scopeType: 'project', label: 'Project', values: [] }],
		actions: [{ action: 'deals.read' }, { action: 'deals.update' }],
		roles: [],
		contract: true,
		agentCallers: true,
	})
	await harness.repositories.handoff.setReturnOrigins(APP_ID, [APP])
	await harness.repositories.grantRequests.setGates(APP_ID, { required: false, credentials: 'off', agentWrite: 'open' }, 1, 1, {
		requestId: 'req-gate',
		principalId: null,
		principalLabel: 'control',
		app: 'propustka',
		action: 'iam.grant_approval.set',
		resourceType: 'app',
		resourceId: APP_ID,
	})
	const email = 'person@example.test'
	const person = seedUser(harness.sqlite, { sub: 'sub-person', email })
	seedInlineGrant(harness.sqlite, person, ['deals.read', 'deals.update'], null, APP_ID)
	const session = await harness.signSession(person, { idpSub: null, email, authenticationMethod: 'password' })

	const internet = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init)
		const { origin } = new URL(request.url)
		if (origin === ISSUER) return iamHandler(request)
		if (origin === APP) return proxy(request)
		return Promise.reject(new Error(`${request.url} is not publicly routed`))
	}
	return {
		internet,
		person,
		session,
		/** Let the device's next poll through at once, as if its interval had passed. */
		pollInterval: () => harness.sqlite.run('UPDATE oauth_device_authorizations SET next_poll_at = 0'),
	}
}

/** The CLI as an agent runs it; the person approves in the browser while it waits, with `decision`'s extra fields. */
function agent(platform: Awaited<ReturnType<typeof installation>>) {
	const stored = new Map<string, string>()
	const output: unknown[] = []
	let messages: readonly unknown[] = []
	let decision: Record<string, string> = {}
	let userCode: string | null = null
	const deps: AgentCommandDependencies = {
		oauth: {
			fetch: platform.internet,
			helper: {
				get: async (origin) => stored.get(origin) ?? null,
				store: async (origin, token) => void stored.set(origin, token),
			},
			lock: async () => async () => {},
			now: Date.now,
			sleep: async () => {
				if (userCode !== null) {
					const page = await platform.internet(`${ISSUER}/oauth/device`, {
						method: 'POST',
						headers: { cookie: `${SESSION_COOKIE}=${platform.session}`, origin: 'null', 'sec-fetch-site': 'same-origin' },
						body: new URLSearchParams({ user_code: userCode, decision: 'approve', lifetime: '3600', ...decision }),
					})
					expect(page.status).toBe(200)
					userCode = null
				}
				platform.pollInterval()
			},
			note: (line) => {
				userCode = /confirm the code ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1] ?? userCode
			},
		},
		readInput: async () => '{"id":"d-1"}',
		lines: async function*() {
			for (const message of messages) yield JSON.stringify(message)
		},
		write: (text) => output.push(JSON.parse(text)),
	}
	return {
		output,
		login: (approve: Record<string, string>, ...argv: string[]) => {
			decision = approve
			return runAgentCommand('login', [APP, ...argv], deps)
		},
		call: (...argv: string[]) => runAgentCommand('call', [APP, ...argv], deps),
		/** What an MCP client reads on stdout when it writes `sent` and closes. */
		mcp: async (sent: readonly unknown[], ...argv: string[]) => {
			messages = sent
			const before = output.length
			await runAgentCommand('mcp', [APP, ...argv], deps)
			return output.slice(before)
		},
	}
}

test('two grants of one agent live side by side, and each call reaches the application as the person, narrowed to its grant', async () => {
	const platform = await installation()
	const cli = agent(platform)
	await cli.login({ scope: 'read' }, '--label=Import agent')
	await cli.login({ scope: 'write:project=p-1' }, '--scope=write:project=p-1', '--label=Import agent')

	await cli.call('/api/deals.list')
	await cli.call('/api/deals.update', '--scope=write:project=p-1', '--input=-')
	await cli.call('/api/deals.list')
	const read = {
		endpoint: 'api.deals.list',
		person: platform.person,
		agent: 'Import agent',
		permissions: ['deals.read@*=*', 'deals.update@*=*'],
		input: {},
	}
	expect(cli.output).toEqual([
		read,
		{
			endpoint: 'api.deals.update',
			person: platform.person,
			agent: 'Import agent',
			permissions: ['deals.read@project=p-1', 'deals.update@project=p-1'],
			input: { id: 'd-1' },
		},
		read,
	])

	// Cut to two actions, of which the person takes one away: the application sees the one that is left.
	const cut = ['--scope=write', '--action=deals.read', '--action=deals.update']
	await cli.login({ scope: 'write', action: 'deals.read' }, ...cut)
	await cli.call('/api/deals.list', ...cut)
	expect(cli.output.at(-1)).toMatchObject({ person: platform.person, permissions: ['deals.read@*=*'] })
	await expect(cli.login({}, '--action=deals.purge')).rejects.toThrow('IAM refused the device grant: invalid_scope')

	await expect(cli.call('/api/deals.update', '--input=-')).rejects.toThrow('HTTP 403: the procedure needs --scope=write')
	await expect(cli.call('/api/deals.purge')).rejects.toThrow('HTTP 401: the procedure is not open to agents')
})

test('an MCP client reaches the tools of its grant through `fabrika agent mcp`, and each call is the person narrowed to it', async () => {
	const platform = await installation()
	const cli = agent(platform)
	await cli.login({ scope: 'read' }, '--label=Import agent')
	await cli.login({ scope: 'write:project=p-1' }, '--scope=write:project=p-1', '--label=Import agent')
	const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
	const update = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'update_deals', arguments: { id: 'd-1' } } }

	expect(await cli.mcp([list])).toMatchObject([{ id: 1, result: { tools: [{ name: 'list_deals' }] } }])
	expect(await cli.mcp([update])).toMatchObject([{ id: 2, error: { code: -32602, message: expect.stringContaining('unknown tool') } }])
	expect(await cli.mcp([update], '--scope=write:project=p-1')).toMatchObject([{
		id: 2,
		result: {
			structuredContent: {
				endpoint: 'api.deals.update',
				person: platform.person,
				agent: 'Import agent',
				via: 'mcp',
				permissions: ['deals.read@project=p-1', 'deals.update@project=p-1'],
				input: { id: 'd-1' },
			},
		},
	}])
})
