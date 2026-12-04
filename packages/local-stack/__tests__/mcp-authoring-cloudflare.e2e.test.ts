/**
 * MCP authoring on a Cloudflare installation, end to end in one process (ADR-0049 rule 9, ADR-0089 §4). With the
 * installation's switch on, every piece is built from what its stages deploy: IAM with the `OAUTH_CONFIG` its
 * `fabrika.config.ts` computes, the console's proxy Worker handler with the manifest `buildControlWorker` bakes into it,
 * and the console Worker's app chosen by the table digest and serving the skill the same config embeds. A managed MCP
 * client discovers the resource, authorizes against IAM and calls the tools through the proxy.
 *
 * It lives OUTSIDE `src/` for the reason `mcp-authoring.e2e.test.ts` does: Control's Worker graph needs the Cloudflare
 * ambient types this package's `src/` does not load.
 */

import { HttpIamRpc } from '@fabrika/auth'
import { CONTROL_APP_ID } from '@fabrika/control-contract'
import { controlMcpResource, controlMcpResourceMetadata } from '@fabrika/control/service'
import { buildIamWorker } from '@fabrika/iam/fabrika.config'
import { proxyManifestJson, Worker } from '@fabrika/provider-cloudflare'
import { createCloudflareControlProvider } from '@fabrika/provider-cloudflare/runner'
import { HttpIamGateway } from '@fabrika/proxy-core'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import buildControlConfig from '../../control/fabrika.config'
import { createHarness as createControlHarness } from '../../control/src/__tests__/helpers/harness'
import { allowAllAuth } from '../../control/src/__tests__/helpers/iam'
import { unusedSourceConnection } from '../../control/src/__tests__/helpers/source-connection'
import { AUTHOR_ACTIONS, seedWorkspaceWorld } from '../../control/src/__tests__/helpers/workspaces'
import { workerControlApp } from '../../control/src/app'
import type { Env as ControlEnv } from '../../control/src/env'
import { APP_AGENT_SKILL_DEFINE } from '../../control/src/mcp/app-rules'
import { workerMcpRoute } from '../../control/src/mcp/worker'
import { createHarness as createIamHarness, seedInlineGrant, seedUser } from '../../iam/src/__tests__/helpers/harness'
import { register } from '../../iam/src/__tests__/helpers/oauth'
import { createIamApp } from '../../iam/src/app'
import type { Env as IamEnv } from '../../iam/src/env'
import { createCloudflareProxyHandler } from '../../provider-cloudflare/src/proxy-worker'
import { authorize, callTool, discover, jwtHeader, mcpRequest, rpc, toolJson } from './mcp-authoring/client'
import { REDIRECT_URI } from './mcp-authoring/stack'

const CONSOLE_HOST = 'console.example.test'
const CONSOLE = `https://${CONSOLE_HOST}`
const MCP = `${CONSOLE}/mcp`
const IAM_HOST = 'iam.example.test'
const ISSUER = `https://${IAM_HOST}`
/** IAM's private address, the one the proxy and Control call. */
const IAM_PRIVATE = 'http://iam.internal:3000'
const CLIENT_ORIGIN = new URL(REDIRECT_URI).origin
const IAM_RPC_KEY = 'iam-rpc-key-for-the-in-process-cloudflare-mcp'
const IAM_PROXY_KEY = 'iam-proxy-key-for-the-in-process-cloudflare-mcp'
const SWITCH_ON = { FABRIKA_PLATFORM_MCP_AUTHORING: 'on' }

type Handler = (request: Request) => Promise<Response>

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Run `body` with `values` in process.env, then put back what was there before, set or not. */
function withEnvironment<T>(values: Readonly<Record<string, string>>, body: () => T): T {
	const before = Object.keys(values).map((name): [string, string | undefined] => [name, process.env[name]])
	Object.assign(process.env, values)
	try {
		return body()
	} finally {
		for (const [name, value] of before) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
	}
}

function stringVar(worker: Worker, name: string): string {
	const value = worker.options.vars?.[name]
	if (typeof value !== 'string') throw new Error(`the ${worker.options.name} Worker has no ${name} var`)
	return value
}

/** The skill as the deploy embeds it: `define` holds a JS string literal, which the Worker reads as a string. */
function embeddedSkill(worker: Worker): string {
	const literal = worker.options.define?.[APP_AGENT_SKILL_DEFINE]
	if (literal === undefined) throw new Error('the console Worker embeds no skill')
	return z.string().parse(JSON.parse(literal))
}

const unused = (): Promise<never> => Promise.reject(new Error('the runner is not exercised by this test'))

async function createCloudflareInstallation() {
	const backgroundWork: Promise<unknown>[] = []
	const exec = { waitUntil: (promise: Promise<unknown>) => void backgroundWork.push(promise) }
	const routes = new Map<string, Handler>()
	const network = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init)
		const handler = routes.get(new URL(request.url).origin)
		if (handler === undefined) return Promise.reject(new Error(`no route to ${new URL(request.url).origin} in the in-process installation`))
		return handler(request)
	}
	// IAM fetches the client's CIMD document with the global fetch; no request of this test may leave the process.
	const nativeFetch = globalThis.fetch
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(network, { preconnect: nativeFetch.preconnect }))
	cleanups.push(() => fetchSpy.mockRestore())

	const clientId = `${CLIENT_ORIGIN}/oauth/${crypto.randomUUID()}/client.json`
	routes.set(CLIENT_ORIGIN, (request) => {
		if (request.url !== clientId) return Promise.resolve(new Response('not found', { status: 404 }))
		return Promise.resolve(Response.json({
			client_id: clientId,
			client_name: 'Claude',
			redirect_uris: [REDIRECT_URI],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		}))
	})

	// Stage 1: IAM, as its workflow step deploys it with the switch on and the console's origin.
	const iamWorker = buildIamWorker({ env: 'prod', domain: IAM_HOST }, {
		FABRIKA_IAM_OIDC_ENABLED: 'false',
		FABRIKA_IAM_PASSWORD_ENABLED: 'true',
		FABRIKA_IAM_SIGNING_KEYS: 'unused-by-this-harness',
		FABRIKA_IAM_PROVISIONING_KEY: 'px_provisioning',
		FABRIKA_EMAIL_PROVIDER: 'none',
		FABRIKA_CONTROL_URL: CONSOLE,
		...SWITCH_ON,
	})
	const iamHarness = createIamHarness()
	cleanups.push(() => iamHarness.sqlite.close())
	// The MCP client is a row of IAM's registry, as the operator registers it (ADR-0089).
	await register(iamHarness.repositories, { provider: 'claude', clientId, redirectUris: [REDIRECT_URI], metadataUrl: clientId })
	const iamEnv = await iamEnvironment(iamHarness, stringVar(iamWorker, 'ISSUER'), stringVar(iamWorker, 'OAUTH_CONFIG'))
	const iam = createIamApp({ rpcKey: IAM_RPC_KEY, proxyKey: IAM_PROXY_KEY })
	const iamHandler: Handler = (request) => iam.fetch(request, iamEnv, exec)
	routes.set(ISSUER, iamHandler)
	routes.set(IAM_PRIVATE, iamHandler)

	// Stage 3: the console's proxy Worker and the console Worker behind it, from one config under the same switch.
	const proxyWorker = withEnvironment(
		{ FABRIKA_IAM_ISSUER: ISSUER, ...SWITCH_ON },
		() => buildControlConfig.resources({ env: 'prod', domain: CONSOLE_HOST }),
	)
	const appBinding = proxyWorker.options.bindings?.['APP']
	if (!(appBinding instanceof Worker)) throw new Error('the console proxy binds no console Worker')
	const controlHarness = createControlHarness()
	cleanups.push(() => controlHarness.sqlite.close())
	const world = await seedWorkspaceWorld(controlHarness.repositories, controlHarness.d1)
	const ports = world.context(allowAllAuth())
	const controlEnv: ControlEnv = {
		DB: controlHarness.d1,
		REPOSITORIES: controlHarness.repositories,
		ASSETS: { fetch: () => Promise.resolve(new Response('spa')) },
		RUN_LOGS: {
			get: (key) => ports.logs.get(key),
			put: () => Promise.reject(new Error('unused')),
			delete: () => Promise.reject(new Error('unused')),
		},
		DEPLOY_QUEUE: ports.queue,
		WAIT_UNTIL: exec.waitUntil,
		IAM: new HttpIamRpc({ origin: IAM_PRIVATE, key: IAM_RPC_KEY, fetch: network }),
		FABRIKA_IAM_ISSUER: stringVar(appBinding, 'FABRIKA_IAM_ISSUER'),
		ENVIRONMENT: 'prod',
		FABRIKA_CONTROL_DOMAIN: stringVar(appBinding, 'FABRIKA_CONTROL_DOMAIN'),
	}
	const console_ = workerControlApp(
		{
			FABRIKA_CONTROL_DOMAIN: stringVar(appBinding, 'FABRIKA_CONTROL_DOMAIN'),
			FABRIKA_SERVICE_TABLE_DIGEST: stringVar(appBinding, 'FABRIKA_SERVICE_TABLE_DIGEST'),
		},
		workerMcpRoute(embeddedSkill(appBinding), () => world.source),
	)
	// The provider as the Worker composes it: `deploy_stage` served through the isolated build.
	const provider = createCloudflareControlProvider({
		accountId: 'account',
		apiToken: 'token',
		runnerKey: 'runner',
		resolveSource: unused,
		prepareClone: unused,
		startRun: unused,
		cancelRun: () => Promise.resolve(),
	})
	const proxy = createCloudflareProxyHandler({
		IAM: new HttpIamGateway({ origin: IAM_PRIVATE, key: IAM_PROXY_KEY, fetch: network }),
		FABRIKA_IAM_ISSUER: stringVar(proxyWorker, 'FABRIKA_IAM_ISSUER'),
		FABRIKA_PROXY_MANIFEST_JSON: proxyManifestJson(proxyWorker) ?? '',
		APP: {
			fetch: (request: Request) => console_.fetch(request, { env: controlEnv, provider, sourceConnection: unusedSourceConnection('cloudflare') }, exec),
		},
	})
	routes.set(CONSOLE, proxy)
	cleanups.push(async () => {
		await Promise.allSettled(backgroundWork)
	})

	const publicOrigins = new Set([CONSOLE, ISSUER])
	const internet = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init)
		if (!publicOrigins.has(new URL(request.url).origin)) return Promise.reject(new Error(`${request.url} is not publicly routed`))
		return network(request)
	}
	const addPerson = async (email: string, actions: readonly string[]) => {
		const principalId = seedUser(iamHarness.sqlite, { sub: `sub-${email}`, email })
		seedInlineGrant(iamHarness.sqlite, principalId, [...actions], { type: 'app', value: 'shop' }, CONTROL_APP_ID)
		return iamHarness.signSession(principalId, { idpSub: null, email, authenticationMethod: 'password' })
	}
	return { internet, addPerson, clientId, world }
}

/** IAM as its Worker runs: the issuer and the OAuth config from its vars, a signing key and password sign-in. */
async function iamEnvironment(harness: ReturnType<typeof createIamHarness>, issuer: string, oauthConfig: string): Promise<IamEnv> {
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
	const unusedDatabase = {
		prepare(): never {
			throw new Error('IAM reaches its database through REPOSITORIES')
		},
		batch(): Promise<never> {
			return Promise.reject(new Error('IAM reaches its database through REPOSITORIES'))
		},
	}
	return {
		DB: unusedDatabase,
		REPOSITORIES: harness.repositories,
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ENVIRONMENT: 'prod',
		ISSUER: issuer,
		FABRIKA_IAM_SIGNING_KEYS: JSON.stringify([await crypto.subtle.exportKey('jwk', pair.privateKey)]),
		FABRIKA_IAM_PROVISIONING_KEY: '',
		OIDC_ENABLED: 'false',
		PASSWORD_ENABLED: 'true',
		OAUTH_CONFIG: oauthConfig,
	}
}

const toolListSchema = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) })
const workspaceSchema = z.object({ id: z.string(), branch: z.string(), headSha: z.string() })
const runSchema = z.object({ id: z.string(), ref: z.string(), commitSha: z.string(), status: z.string() })

test('a managed MCP client authorizes on a Cloudflare installation and drives the console through its proxy', async () => {
	const installation = await createCloudflareInstallation()
	const { internet } = installation

	// The proxy refuses an anonymous call and points at the resource metadata, which names IAM.
	const anonymous = await internet(mcpRequest(MCP, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
	expect(anonymous.status).toBe(401)
	expect(anonymous.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${controlMcpResourceMetadata(CONSOLE)}"`)
	const { resource, server } = await discover(internet, controlMcpResourceMetadata(CONSOLE))
	expect(resource).toBe(controlMcpResource(CONSOLE))

	// IAM serves the resource its config registered under the switch, to the client in its registry.
	const session = await installation.addPerson('author@acme.test', AUTHOR_ACTIONS)
	const issued = await authorize(internet, server, { clientId: installation.clientId, resource, session })
	expect(jwtHeader(issued.access_token)).toMatchObject({ typ: 'at+jwt' })
	expect(issued).toMatchObject({ token_type: 'Bearer', scope: 'authoring' })
	const token = issued.access_token

	const tools = toolListSchema.parse(await rpc(internet, MCP, token, 'tools/list', {})).result.tools.map((tool) => tool.name)
	expect(tools).toEqual(expect.arrayContaining(['get_app_rules', 'create_workspace', 'apply_changes', 'deploy_stage', 'create_pull_request']))
	const rules = await callTool(internet, MCP, token, 'get_app_rules', {})
	expect(rules.isError).toBe(false)

	const workspace = toolJson(
		await callTool(internet, MCP, token, 'create_workspace', { appId: 'shop', env: 'stage', title: 'Banner' }),
		workspaceSchema,
	)
	// A stage deploy queues a run of the workspace head; the runner builds it in isolation (`CLOUDFLARE_ISOLATED_BUILD`).
	const run = toolJson(await callTool(internet, MCP, token, 'deploy_stage', { workspaceId: workspace.id }), runSchema)
	expect(run).toMatchObject({ ref: `refs/heads/${workspace.branch}`, commitSha: workspace.headSha, status: 'pending' })
	expect(installation.world.queued).toEqual([{ runId: run.id }])
})
