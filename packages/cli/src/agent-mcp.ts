// `fabrika agent mcp`: an MCP client's stdio server that hands every message to `/mcp` of one application (ADR-0109) with
// an agent's access token, which never leaves this process. It knows no tool and decides nothing: the application's
// proxy answers, so a client sees what the grant allows and nothing here has to be updated with the application.

import { z } from 'zod'
import type { ControlBearer, ControlOAuthDependencies } from './control-oauth.js'
import { carriesKey } from './control.js'

/** The proxy waits this long for a tool; a client that gives up sooner says so to its own person. */
const ANSWER_TIMEOUT_MS = 150_000
/** The version a message carries itself since the stateless protocol; before it, the one `initialize` agreed on. */
const VERSION_META = 'io.modelcontextprotocol/protocolVersion'

const idSchema = z.union([z.string(), z.number()])
type MessageId = z.infer<typeof idSchema>

const messageSchema = z.object({
	jsonrpc: z.literal('2.0'),
	id: idSchema.optional(),
	method: z.string(),
	params: z.object({ name: z.string().optional(), _meta: z.record(z.unknown()).optional() }).passthrough().optional(),
}).passthrough()
type Message = z.infer<typeof messageSchema>

const answerSchema = z.object({ jsonrpc: z.literal('2.0') }).passthrough()
const agreedSchema = z.object({ result: z.object({ protocolVersion: z.string() }) })

export interface McpRelay {
	readonly origin: string
	readonly bearer: ControlBearer
	/** How the person asks for the grant again, as a command to type. */
	readonly login: string
	/** One JSON-RPC message in a line, as an MCP client writes them to a stdio server. */
	readonly lines: AsyncIterable<string>
	readonly write: (text: string) => void
	readonly fetch: ControlOAuthDependencies['fetch']
}

function parsed(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

/** Why the proxy answered no JSON-RPC message, in words the client shows its person. */
function refusal(response: Response, { origin, login }: McpRelay): string {
	switch (response.status) {
		case 401:
			return `${origin} refused the agent's token. The grant ended, or the environment no longer lets an agent write; run \`${login}\` again`
		case 404:
			return `${origin} serves no tools. A person with access.approve for the whole installation turns them on in the console`
		case 429:
			return `too many calls; wait ${response.headers.get('retry-after') ?? '60'} s`
		default:
			return `${origin} answered HTTP ${response.status}`
	}
}

/** Relays until the client closes its end, then waits for the answers still on their way. */
export async function relayMcp(relay: McpRelay): Promise<void> {
	let agreed: string | undefined
	const running = new Set<Promise<void>>()
	const say = (message: unknown): void => relay.write(`${JSON.stringify(message)}\n`)
	const fail = (id: MessageId | null, code: number, message: string): void => say({ jsonrpc: '2.0', id, error: { code, message } })

	const send = async (message: Message, line: string): Promise<void> => {
		const { id, method, params } = message
		const own = params?._meta?.[VERSION_META]
		const version = typeof own === 'string' ? own : agreed
		// A notification has no answer, so neither has one that failed.
		const refuse = (reason: string): void => {
			if (id !== undefined) fail(id, -32603, reason)
		}
		let token: string
		try {
			token = await relay.bearer(relay.origin)
		} catch (cause) {
			return refuse(cause instanceof Error ? cause.message : 'the grant answers no token')
		}
		let response: Response
		let text: string
		try {
			response = await relay.fetch(`${relay.origin}/mcp`, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					accept: 'application/json, text/event-stream',
					'content-type': 'application/json',
					...(version === undefined ? {} : { 'mcp-protocol-version': version }),
					...(typeof own === 'string' ? { 'mcp-method': method, ...(params?.name === undefined ? {} : { 'mcp-name': params.name }) } : {}),
				},
				// As the client wrote it: a number JavaScript cannot hold is the proxy's to refuse, not this process's to change.
				body: line,
				redirect: 'manual',
				signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
			})
			text = await response.text()
		} catch {
			return refuse(`${relay.origin} did not answer. A call that changes data may have run`)
		}
		if (id === undefined) return
		if (carriesKey(text, token)) return refuse("the application's answer carried the access token; it was dropped")
		const answer = answerSchema.safeParse(parsed(text))
		if (!answer.success) return refuse(refusal(response, relay))
		if (method === 'initialize') agreed = agreedSchema.safeParse(answer.data).data?.result.protocolVersion ?? agreed
		// The proxy names no message in an answer it gives before it reads one, and this answer is to this message.
		say({ ...answer.data, id })
	}

	for await (const line of relay.lines) {
		if (line.trim() === '') continue
		const raw = parsed(line)
		if (raw === undefined) {
			fail(null, -32700, 'the line is not JSON')
			continue
		}
		const message = messageSchema.safeParse(raw)
		if (!message.success) {
			fail(null, -32600, 'the line is no JSON-RPC 2.0 request')
			continue
		}
		const task = send(message.data, line).finally(() => running.delete(task))
		running.add(task)
	}
	await Promise.all(running)
}
