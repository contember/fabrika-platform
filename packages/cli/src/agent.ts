// `fabrika agent`: an agent's access to one deployed application environment, as the person who approves it (ADR-0090).
// `login` runs the device grant of IAM's client `agent-cli`; `call` sends one procedure call and `mcp` serves the
// application's tools to an MCP client, both with an access token that never leaves this process.

import {
	AGENT_CLIENT_ID,
	type AgentGrantScope,
	agentGrantScopeTokens,
	agentScopeToken,
	DEFAULT_AGENT_SCOPE_MODE,
	isAgentLabel,
	MAX_AGENT_GRANT_ACTION_LENGTH,
	MAX_AGENT_GRANT_ACTIONS,
	MAX_AGENT_GRANT_SCOPE_LENGTH,
	parseAgentGrantScope,
	parseAgentScope,
} from '@fabrika/auth-core'
import { AGENT_GRANT_MAX_LIFETIME_SECONDS, type OAuthDeviceGrantLifetime } from '@fabrika/iam-contract'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { relayMcp } from './agent-mcp.js'
import {
	type AuthorizationServer,
	type ControlBearer,
	type ControlOAuthDependencies,
	CREDENTIAL_HELPER_VARIABLE,
	defaultControlOAuthDependencies,
	grantBearer,
	type GrantClient,
	lifetimeNote,
	parseDeviceLifetime,
	resourceServer,
	runDeviceGrant,
} from './control-oauth.js'
import { carriesKey } from './control.js'
import { credentialOriginOf } from './credential-origin.js'

export const AGENT_USAGE = `fabrika agent — an agent's access to one deployed application, as the person who approves it

Usage:
  fabrika agent login <origin> [--scope=<scope>] [--action=<action>]… [--lifetime=<1h|24h|7d|30d>] [--label=<name>]
  fabrika agent call <origin> <path> [--scope=<scope>] [--action=<action>]… [--input=<file>|-] [--get]
  fabrika agent mcp <origin> [--scope=<scope>] [--action=<action>]…

<origin> is the application environment's own address, https://<host>. An agent reaches the RPC mounts whose groups list
the caller 'agent' in the application's contract.

login asks for access. It prints a link and a code on stderr; the person opens the link, checks the application and the
scope, and approves. The grant lasts as long as the person picks (--lifetime is the longest they are offered), and never
longer than their sign-in. --label names the agent on that page and in the application's records.

call sends one JSON request to a procedure, as POST /api/<group>.<procedure>, and prints its result as JSON on stdout.
--input is a file with the JSON input, or - for stdin; without it the input is {}. --get calls a procedure the
application serves over GET, whose input is the path's query string. Files are neither sent nor received.

mcp is the stdio server of an MCP client: it hands the client's messages to the application's tools at <origin>/mcp and
runs until the client closes it. In Claude Code: claude mcp add <name> -- fabrika agent mcp <origin> --scope=write. The
application names its tools and the environment has to serve them.

--scope is read (the default) or write, or either narrowed to one value of a dimension the application declares:
read:project=p-1. --action cuts the grant to one action of the application's contract, --action=deals.update, and may be
repeated; without it the agent gets every action the person holds, except those the application gives an agent only by
name. The person may take actions away from the request, and add none. Each scope with its actions is a grant of its own,
so call and mcp take the --scope and --action that login asked for.

The refresh token is stored through ${CREDENTIAL_HELPER_VARIABLE}, a command that takes get and store, and is never
printed. The person ends the grant on their IAM account page.
`

const AGENT_CLIENT: GrantClient = { id: AGENT_CLIENT_ID, login: '`fabrika agent login`' }

export interface AgentCommandDependencies {
	readonly oauth: ControlOAuthDependencies
	/** The text `--input` names; `-` is stdin. */
	readonly readInput: (path: string) => Promise<string>
	/** The lines of stdin, as an MCP client writes them. */
	readonly lines: () => AsyncIterable<string>
	readonly write: (text: string) => void
}

/** One grant this machine may hold: the application's origin and the scope it was asked with, its tokens joined by a space. */
interface AgentGrantRequest {
	readonly origin: string
	readonly scope: string
}

/**
 * The key the credential helper stores a grant under. A helper keeps one token per `origin`, and an application may have a
 * grant per scope, so each gets an origin of its own: under `.invalid` (RFC 6761), where no real one lies, and made of the
 * letters, digits, dots and dashes every helper already takes in a host. `issuer` is the IAM that issued the grant, so an
 * application that later names another authorization server finds no grant to send there.
 */
export function agentCredentialKey({ origin, scope }: AgentGrantRequest, issuer: string): string {
	const host = new URL(origin).host.replaceAll(/[^A-Za-z0-9.-]/g, '-')
	const digest = createHash('sha256').update(`${issuer}\n${origin}\n${scope}`).digest('hex').slice(0, 32)
	return `https://${host}.${digest}.fabrika-agent.invalid`
}

interface AgentArguments {
	readonly positionals: readonly string[]
	readonly values: ReadonlyMap<string, string>
	readonly actions: readonly string[]
	readonly get: boolean
}

function parseArguments(command: string, argv: readonly string[], allowed: readonly string[]): AgentArguments {
	const positionals: string[] = []
	const values = new Map<string, string>()
	const actions: string[] = []
	let get = false
	for (const arg of argv) {
		if (!arg.startsWith('-')) {
			positionals.push(arg)
			continue
		}
		const [, name, value] = /^--([a-z]+)(?:=(.*))?$/s.exec(arg) ?? []
		if (name === undefined || !allowed.includes(name)) throw new Error(`agent ${command} takes no ${arg.split('=')[0]}\n\n${AGENT_USAGE}`)
		if (name === 'get') {
			if (value !== undefined) throw new Error('--get takes no value')
			get = true
			continue
		}
		if (value === undefined || value === '') throw new Error(`--${name} needs a value: --${name}=<value>`)
		if (name === 'action') {
			actions.push(value)
			continue
		}
		if (values.has(name)) throw new Error(`--${name} is given twice`)
		values.set(name, value)
	}
	return { positionals, values, actions, get }
}

function grantRequest(
	command: string,
	raw: string | undefined,
	{ values, actions }: AgentArguments,
): AgentGrantRequest & { readonly granted: AgentGrantScope } {
	if (raw === undefined) throw new Error(`agent ${command} needs the application's origin\n\n${AGENT_USAGE}`)
	const origin = credentialOriginOf(raw)
	if (origin === null) throw new Error("the application's origin must be https://<host> alone; plain http only to localhost")
	const scope = parseAgentScope(values.get('scope') ?? DEFAULT_AGENT_SCOPE_MODE)
	if (scope === null) throw new Error('--scope must be read, write, read:<dimension>=<value> or write:<dimension>=<value>')
	const tokens = agentGrantScopeTokens({ scope, actions: actions.length === 0 ? null : actions })
	const granted = parseAgentGrantScope(tokens)
	if (granted === null) {
		throw new Error(
			`--action is an action of the application's contract, as deals.update, each given once: at most ${MAX_AGENT_GRANT_ACTIONS} of them, `
				+ `${MAX_AGENT_GRANT_ACTION_LENGTH} characters each and ${MAX_AGENT_GRANT_SCOPE_LENGTH} in all with the scope`,
		)
	}
	return { origin, scope: tokens.join(' '), granted }
}

/** The flags that name a grant, as a person would type them. */
const grantFlags = ({ scope, actions }: AgentGrantScope): string =>
	[`--scope=${agentScopeToken(scope)}`, ...(actions ?? []).map((action) => `--action=${action}`)].join(' ')

/** The IAM of the application; refused before any grant is asked for or spent when it cannot cut one to the named actions. */
async function locate(origin: string, granted: AgentGrantScope, deps: ControlOAuthDependencies): Promise<AuthorizationServer> {
	const absent = `${origin} takes no agent: it is no application whose approved contract lists the caller 'agent'`
	const server = await resourceServer(origin, absent, deps)
	if (granted.actions !== null && !server.agentActions) {
		throw new Error(`${server.issuer} cannot cut a grant to actions; the installation needs an upgrade before --action works there`)
	}
	return server
}

async function login(argv: readonly string[], deps: AgentCommandDependencies): Promise<void> {
	const args = parseArguments('login', argv, ['scope', 'action', 'lifetime', 'label'])
	const { positionals, values } = args
	const [raw, ...extra] = positionals
	if (extra.length > 0) throw new Error(`agent login takes one origin, not also ${extra[0]}`)
	const request = grantRequest('login', raw, args)
	const label = values.get('label')
	if (label !== undefined && !isAgentLabel(label)) {
		throw new Error('--label is at most 64 characters, with no control character and no space at either end')
	}
	const rawLifetime = values.get('lifetime')
	const lifetime: OAuthDeviceGrantLifetime | undefined = rawLifetime === undefined
		? undefined
		: parseDeviceLifetime(rawLifetime, AGENT_GRANT_MAX_LIFETIME_SECONDS)
	const server = await locate(request.origin, request.granted, deps.oauth)
	const approved = await runDeviceGrant(
		AGENT_CLIENT,
		server,
		{ scope: request.scope, resources: [request.origin], lifetime, ...(label === undefined ? {} : { label }) },
		agentCredentialKey(request, server.issuer),
		lifetimeNote(lifetime, 'The person who approves picks how long the grant lasts.'),
		deps.oauth,
	)
	if (approved !== undefined && approved !== request.scope) {
		deps.oauth.note(`The person approved ${approved}, not ${request.scope}.`)
	}
	deps.oauth.note(`Approved. Call the application with: fabrika agent call ${request.origin} <path> ${grantFlags(request.granted)}`)
}

/** The framework's envelope and nothing else: a procedure without a result answers `{}`, and other JSON is a file. */
const answerSchema = z.strictObject({ result: z.unknown().optional(), error: z.unknown().optional() })
const refusalSchema = z.object({ type: z.string(), message: z.string(), issues: z.unknown().optional(), data: z.unknown().optional() })

/** What the application refused, on one line and, where it says more (the input's issues, a link), that as JSON below. */
function refusal(status: number, error: unknown): Error {
	const parsed = refusalSchema.safeParse(error)
	if (!parsed.success) return new Error(`the application answered HTTP ${status}`)
	const { type, message, issues, data } = parsed.data
	const more = issues === undefined && data === undefined ? '' : `\n${JSON.stringify({ issues, data }, null, 2)}`
	return new Error(`HTTP ${status} ${type}: ${message}${more}`)
}

/** The refusal of an answer that is no envelope. The proxy's challenge says why (RFC 6750 §3.1); a grant is refused only with one. */
function proxyRefusal(response: Response, requested: string): Error {
	if (response.ok) return new Error('the application answered no JSON result; agent call receives no file')
	const challenge = response.headers.get('www-authenticate') ?? ''
	if (response.status === 401) {
		if (!/\berror="invalid_token"/.test(challenge)) {
			return new Error("HTTP 401: the procedure is not open to agents: its contract does not list the caller 'agent'. Another login does not help")
		}
		return new Error(
			"HTTP 401: the application refused the agent's token. The grant ended, or the environment no longer lets an agent write; "
				+ `run ${AGENT_CLIENT.login} again`,
		)
	}
	const needed = /\berror="insufficient_scope".*\bscope="([^"]+)"/.exec(challenge)?.[1]
	const scope = needed === undefined ? null : parseAgentScope(needed)
	if (scope !== null && agentScopeToken(scope) === requested) {
		return new Error(
			`HTTP ${response.status}: the procedure needs ${requested}, and the person approved this grant for less; run ${AGENT_CLIENT.login} again to ask anew`,
		)
	}
	if (scope !== null) return new Error(`HTTP ${response.status}: the procedure needs --scope=${agentScopeToken(scope)}`)
	return new Error(`HTTP ${response.status}: the application refused the call`)
}

/** The procedure's URL: `path` on the application's own origin, so the token goes nowhere else. */
function procedureUrl(origin: string, path: string, get: boolean): string {
	const url = path.startsWith('/') && URL.canParse(path, origin) ? new URL(path, origin) : null
	if (url === null || url.origin !== origin || url.hash !== '') throw new Error('the path starts with /, as /api/<group>.<procedure>')
	if (!get && url.search !== '') throw new Error('a query string is the input of a --get call; pass this one with --input')
	return url.href
}

function parsedJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}

async function jsonInput(path: string, read: (path: string) => Promise<string>): Promise<string> {
	const text = await read(path)
	try {
		return JSON.stringify(JSON.parse(text))
	} catch {
		throw new Error(`${path === '-' ? 'stdin' : path} is not valid JSON`)
	}
}

/** Access tokens of the grant `login` stored for `request`. */
async function storedGrant(request: ReturnType<typeof grantRequest>, deps: ControlOAuthDependencies): Promise<ControlBearer> {
	const server = await locate(request.origin, request.granted, deps)
	return grantBearer(
		{
			client: AGENT_CLIENT,
			key: agentCredentialKey(request, server.issuer),
			name: `${request.scope} at ${request.origin}`,
			uncovered: `the application no longer lists the caller 'agent', or its address moved`,
		},
		() => Promise.resolve(server),
		deps,
	)
}

/** Serves the application's tools on stdio. A grant that answers no token ends it at once, with the reason on stderr. */
async function mcp(argv: readonly string[], deps: AgentCommandDependencies): Promise<void> {
	const args = parseArguments('mcp', argv, ['scope', 'action'])
	const [raw, ...extra] = args.positionals
	if (extra.length > 0) throw new Error(`agent mcp takes one origin, not also ${extra[0]}`)
	const request = grantRequest('mcp', raw, args)
	const bearer = await storedGrant(request, deps.oauth)
	await bearer(request.origin)
	await relayMcp({
		origin: request.origin,
		bearer,
		login: `fabrika agent login ${request.origin} ${grantFlags(request.granted)}`,
		lines: deps.lines(),
		write: deps.write,
		fetch: deps.oauth.fetch,
	})
}

async function call(argv: readonly string[], deps: AgentCommandDependencies): Promise<void> {
	const args = parseArguments('call', argv, ['scope', 'action', 'input', 'get'])
	const { positionals, values, get } = args
	const [raw, path, ...extra] = positionals
	if (extra.length > 0) throw new Error(`agent call takes one origin and one path, not also ${extra[0]}`)
	const request = grantRequest('call', raw, args)
	if (path === undefined) throw new Error(`agent call needs the procedure's path\n\n${AGENT_USAGE}`)
	const input = values.get('input')
	if (get && input !== undefined) throw new Error('a --get call takes its input in the query string, not from --input')
	const url = procedureUrl(request.origin, path, get)
	const body = get ? undefined : input === undefined ? '{}' : await jsonInput(input, deps.readInput)
	const token = await (await storedGrant(request, deps.oauth))(request.origin)
	const headers = { accept: 'application/json', authorization: `Bearer ${token}` }
	let response: Response
	try {
		response = await deps.oauth.fetch(
			url,
			body === undefined
				? { method: 'GET', headers, redirect: 'manual' }
				: { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body, redirect: 'manual' },
		)
	} catch {
		throw new Error(`${request.origin} did not answer. A call that changes data may have run`)
	}
	const text = await response.text()
	if (carriesKey(text, token)) throw new Error("The application's answer carried the access token; it was dropped")
	const answer = answerSchema.safeParse(response.ok && response.headers.has('content-disposition') ? null : parsedJson(text))
	if (!answer.success) throw proxyRefusal(response, agentScopeToken(request.granted.scope))
	if (!response.ok || answer.data.error !== undefined) throw refusal(response.status, answer.data.error)
	deps.write(`${JSON.stringify(answer.data.result ?? null, null, 2)}\n`)
}

export async function runAgentCommand(command: string | undefined, argv: readonly string[], deps: AgentCommandDependencies): Promise<void> {
	if (command === 'login') return login(argv, deps)
	if (command === 'call') return call(argv, deps)
	if (command === 'mcp') return mcp(argv, deps)
	throw new Error(`Unknown agent command: ${command ?? '(missing)'}\n\n${AGENT_USAGE}`)
}

export async function runAgentCli(command: string | undefined, argv: readonly string[]): Promise<void> {
	const helper = process.env[CREDENTIAL_HELPER_VARIABLE]?.trim()
	if (helper === undefined || helper === '') {
		throw new Error(`${CREDENTIAL_HELPER_VARIABLE} is required: the refresh token is stored through it and never printed`)
	}
	await runAgentCommand(command, argv, {
		oauth: defaultControlOAuthDependencies(helper, process.env, fetch),
		readInput: (path) => path === '-' ? Bun.stdin.text() : Bun.file(path).text(),
		lines: () => console,
		write: (text) => process.stdout.write(text),
	})
}
