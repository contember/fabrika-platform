import { CallToolResultSchema, DiscoverResultSchema, JSONRPCErrorResponseSchema, JSONRPCResultResponseSchema } from '@modelcontextprotocol/core'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { BUILDER_ORIGIN } from '../src/schema'
import { stateCredential } from './support'

const enabled = process.env['FABRIKA_BUILDER_E2E'] === '1'
const version = '2026-07-28'
const meta = {
	'io.modelcontextprotocol/protocolVersion': version,
	'io.modelcontextprotocol/clientInfo': { name: 'fabrika-raw-protocol-e2e', version: '1.0.0' },
	'io.modelcontextprotocol/clientCapabilities': {},
}

function send(method: string, params: object = {}, overrides: Record<string, string | null> = {}) {
	const headers = new Headers({
		authorization: `Bearer ${stateCredential('machine.env', 'FABRIKA_LOCAL_MACHINE_KEY')}`,
		'content-type': 'application/json',
		accept: 'application/json, text/event-stream',
		'MCP-Protocol-Version': version,
		'Mcp-Method': method,
	})
	for (const [name, value] of Object.entries(overrides)) {
		if (value === null) headers.delete(name)
		else headers.set(name, value)
	}
	return fetch(`${BUILDER_ORIGIN}/mcp`, {
		method: 'POST',
		headers,
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { _meta: meta, ...params } }),
		redirect: 'manual',
	})
}

test.skipIf(!enabled)('modern MCP calls work without initialize or discovery and ignore session headers', async () => {
	for (const session of ['unused-session', 'another-session']) {
		const response = await send('tools/call', { name: 'list_projects', arguments: {} }, { 'Mcp-Name': 'list_projects', 'Mcp-Session-Id': session })
		expect(response.status).toBe(200)
		expect(response.headers.has('Mcp-Session-Id')).toBe(false)
		const rpc = JSONRPCResultResponseSchema.parse(await response.json())
		expect(rpc.result['resultType']).toBe('complete')
		const result = CallToolResultSchema.parse(rpc.result)
		expect(result.isError).not.toBe(true)
		expect(z.object({ projects: z.array(z.object({ id: z.string().uuid() })) }).safeParse(result.structuredContent).success).toBe(true)
	}
	const response = await send('server/discover')
	expect(response.status).toBe(200)
	const discovery = DiscoverResultSchema.parse(JSONRPCResultResponseSchema.parse(await response.json()).result)
	expect(discovery.supportedVersions).toEqual([version])
})

test.skipIf(!enabled)('modern MCP rejects header mismatches and missing per-request metadata', async () => {
	const cases: { method: string; params: object; headers: Record<string, string | null> }[] = [
		{ method: 'tools/list', params: {}, headers: { 'Mcp-Method': 'tools/call' } },
		{ method: 'tools/list', params: {}, headers: { 'MCP-Protocol-Version': '2025-11-25' } },
		{ method: 'tools/list', params: {}, headers: { 'MCP-Protocol-Version': null } },
		{ method: 'tools/list', params: {}, headers: { 'Mcp-Method': null } },
		{ method: 'tools/call', params: { name: 'list_projects', arguments: {} }, headers: { 'Mcp-Name': 'create_project' } },
		{ method: 'tools/call', params: { name: 'list_projects', arguments: {} }, headers: {} },
	]
	for (const input of cases) {
		const response = await send(input.method, input.params, input.headers)
		expect(response.status).toBe(400)
		expect(JSONRPCErrorResponseSchema.parse(await response.json()).error.code).toBe(-32020)
	}
	for (
		const _meta of [
			{},
			{ 'io.modelcontextprotocol/protocolVersion': version },
			{ ...meta, 'io.modelcontextprotocol/clientInfo': 'invalid' },
			{ ...meta, 'io.modelcontextprotocol/clientCapabilities': undefined },
		]
	) {
		const response = await send('tools/list', { _meta })
		expect(response.status).toBe(400)
		expect(JSONRPCErrorResponseSchema.parse(await response.json()).error.code).toBe(-32602)
	}
	const response = await send('tools/list', { _meta: { ...meta, 'io.modelcontextprotocol/clientInfo': undefined } })
	expect(response.status).toBe(200)
	expect(JSONRPCResultResponseSchema.parse(await response.json()).result['resultType']).toBe('complete')
})

test.skipIf(!enabled)('modern-only MCP rejects legacy initialize, unsupported versions and session methods', async () => {
	const cases: { method: string; params: object; headers: Record<string, string> }[] = [
		{
			method: 'initialize',
			params: { _meta: {}, protocolVersion: '2025-11-25', clientInfo: { name: 'legacy', version: '1.0.0' }, capabilities: {} },
			headers: { 'MCP-Protocol-Version': '2025-11-25' },
		},
		{
			method: 'tools/list',
			params: { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
			headers: { 'MCP-Protocol-Version': '2099-01-01' },
		},
	]
	for (const input of cases) {
		const response = await send(input.method, input.params, input.headers)
		expect(response.status).toBe(400)
		const error = JSONRPCErrorResponseSchema.parse(await response.json()).error
		expect(error.code).toBe(-32022)
		expect(z.object({ supported: z.array(z.string()) }).parse(error.data).supported).toEqual([version])
	}
	for (const method of ['GET', 'DELETE']) {
		const response = await fetch(`${BUILDER_ORIGIN}/mcp`, {
			method,
			headers: { authorization: `Bearer ${stateCredential('machine.env', 'FABRIKA_LOCAL_MACHINE_KEY')}` },
			redirect: 'manual',
		})
		expect(response.status).toBe(405)
	}
})
