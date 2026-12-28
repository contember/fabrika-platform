/**
 * An application that declares four tools, the grants that see some of them and the messages of an MCP client, shared by
 * the tests of the service and of the two compositions that serve it.
 */

import {
	AGENT_CLIENT_ID,
	type AgentActClaims,
	type BodyAdmission,
	CLIENT_ADDRESS_HEADER,
	DELEGATION_HEADER,
	ENDPOINT_HEADER,
	FABRIKA_HOP_HEADERS,
	type McpToolDefinition,
	type MintFromGrantResult,
	parseAgentScope,
	type PermissionEntry,
	PROXY_SECRET_HEADER,
	PROXY_TOKEN_HEADER,
	UNTRUSTED_FORWARD_HEADERS,
	VIA_HEADER,
} from '@fabrika/auth-core'
import { FORWARDED_HOST_HEADER, FORWARDED_METHOD_HEADER, FORWARDED_PROTO_HEADER, FORWARDED_URI_HEADER, REQUEST_ID_HEADER } from '../constants'
import type { ProxyEndpointRow, ProxyMcp } from '../manifest'
import { endpointRow, HOST, type ResourceSignOptions, signResourceToken, signToken } from './helpers'

export const RESOURCE = `https://${HOST}`
const JSON_BODY: BodyAdmission = { contentTypes: ['application/json'], maxBytes: 100_000 }

export const LIST = endpointRow({
	id: 'api.notes.list',
	kind: 'query',
	method: 'GET',
	path: '/api/notes.list',
	callers: ['human', 'agent'],
	requirement: { kind: 'action', action: 'note.read', access: { form: 'app' } },
	admission: null,
})
const SEARCH = endpointRow({
	id: 'api.notes.search',
	kind: 'query',
	method: 'POST',
	path: '/api/notes.search',
	callers: ['agent'],
	requirement: { kind: 'member' },
	admission: JSON_BODY,
})
export const SAVE = endpointRow({
	id: 'api.notes.save',
	kind: 'mutation',
	method: 'POST',
	path: '/api/notes.save',
	callers: ['human', 'agent'],
	requirement: { kind: 'action', action: 'note.write', access: { form: 'app' } },
	admission: JSON_BODY,
})
const REMOVE = endpointRow({
	id: 'api.notes.remove',
	kind: 'mutation',
	method: 'POST',
	path: '/api/notes.remove',
	callers: ['agent'],
	requirement: { kind: 'action', action: 'note.remove', access: { form: 'app' } },
	admission: JSON_BODY,
})
/** No tool may name it: an agent is not among its callers. */
export const ADMIN = endpointRow({
	id: 'api.admin.list',
	kind: 'query',
	method: 'POST',
	path: '/api/admin.list',
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: JSON_BODY,
})
export const ROWS: ProxyEndpointRow[] = [LIST, SEARCH, SAVE, REMOVE, ADMIN]

export const object = { type: 'object', additionalProperties: false } as const
export const tool = (name: string, row: { id: string; kind: string }, more: Partial<McpToolDefinition> = {}): McpToolDefinition => ({
	name,
	description: `Runs ${name}.`,
	endpoint: row.id,
	inputSchema: object,
	outputSchema: object,
	annotations: row.kind === 'query' ? { readOnlyHint: true } : { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
	...more,
})
export const TOOLS: ProxyMcp = {
	title: 'Notes',
	tools: [
		tool('list_notes', LIST, { wrapped: true, untrusted: { items: { fields: { text: { source: 'email' } } } } }),
		tool('remove_note', REMOVE),
		tool('save_note', SAVE, { keyed: true }),
		tool('search_notes', SEARCH),
	],
}

export const EVERYTHING = ['note.read', 'note.write', 'note.remove']
const permissions = (actions: readonly string[]): PermissionEntry[] => actions.map((action) => ({ action, scope: null, source: 'grant' }))

/** What IAM's exchange answers: the person's application token, already narrowed to the grant. */
export async function exchanged(scope: string, actions: readonly string[], grant = 'grant-1', audience?: string): Promise<MintFromGrantResult> {
	const parsed = parseAgentScope(scope)
	if (parsed === null) throw new Error(`not a scope: ${scope}`)
	const act: AgentActClaims = { sub: AGENT_CLIENT_ID, grant, scope: parsed, label: 'my agent' }
	return {
		ok: true,
		token: await signToken({ type: 'user', act, permissions: permissions(actions), ...(audience === undefined ? {} : { audience }) }),
		expiresAt: Math.floor(Date.now() / 1000) + 300,
	}
}

export const agentToken = (options: ResourceSignOptions = {}): Promise<string> =>
	signResourceToken({ resource: RESOURCE, clientId: AGENT_CLIENT_ID, scopes: ['read'], permissions: [], ...options })

/**
 * Every header by which an application learns who calls and how, named here one by one, and the lists the proxy strips by:
 * a header taken off a list is still forged below, and so is one added to it.
 */
export const PROXY_ONLY_HEADERS: readonly string[] = [
	...new Set([
		PROXY_TOKEN_HEADER,
		ENDPOINT_HEADER,
		DELEGATION_HEADER,
		CLIENT_ADDRESS_HEADER,
		PROXY_SECRET_HEADER,
		VIA_HEADER,
		REQUEST_ID_HEADER,
		...FABRIKA_HOP_HEADERS,
	]),
]

/** A client's own copy of each, of what an edge writes, and a session of somebody else. */
export const FORGED: Readonly<Record<string, string>> = {
	...Object.fromEntries(
		[
			...PROXY_ONLY_HEADERS,
			...UNTRUSTED_FORWARD_HEADERS,
			FORWARDED_HOST_HEADER,
			FORWARDED_METHOD_HEADER,
			FORWARDED_PROTO_HEADER,
			FORWARDED_URI_HEADER,
		].map((name) => [name, `forged-${name.toLowerCase()}`]),
	),
	Cookie: '__Host-px_session=forged-session',
}

/** The headers of a request an application received, without the id each request has of its own. */
export function comparable(headers: Headers): Record<string, string> {
	const { [REQUEST_ID_HEADER.toLowerCase()]: _own, ...rest } = Object.fromEntries(headers)
	return rest
}

export const ERAS = ['2025-11-25', '2026-07-28'] as const
export type Era = (typeof ERAS)[number]

/** One JSON-RPC request in the given protocol version, as a client of it sends it. */
export function message(method: string, params: Record<string, unknown> = {}, { era = ERAS[0], id = 1 }: { era?: Era; id?: number | string } = {}) {
	const modern = era === '2026-07-28'
	const meta = {
		'io.modelcontextprotocol/protocolVersion': era,
		'io.modelcontextprotocol/clientInfo': { name: 'client', version: '1' },
		'io.modelcontextprotocol/clientCapabilities': {},
	}
	const name = params['name']
	return {
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': era,
			...(modern ? { 'Mcp-Method': method, ...(typeof name === 'string' ? { 'Mcp-Name': name } : {}) } : {}),
		},
		body: JSON.stringify({ jsonrpc: '2.0', id, method, params: modern ? { ...params, _meta: meta } : params }),
	}
}
