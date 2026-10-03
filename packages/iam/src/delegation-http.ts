import { type IamDelegationRpc, parseDelegateAccessInput, parseDelegateAccessResult } from '@fabrika/auth-core'
import { hashToken, timingSafeEqualHex } from './secret'

export const DELEGATION_PATH = '/delegation/delegateAccess'

export async function handleDelegationHttp(request: Request, rpc: IamDelegationRpc, key: string): Promise<Response> {
	if (key === '') return new Response(null, { status: 404 })
	if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
	const match = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')
	if (match?.[1] === undefined || !timingSafeEqualHex(await hashToken(match[1]), await hashToken(key))) return new Response(null, { status: 401 })
	if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json') || request.body === null) {
		return new Response(null, { status: 400 })
	}
	const reader = request.body.getReader()
	const decoder = new TextDecoder('utf-8', { fatal: true })
	let body = '', size = 0
	let value: unknown
	try {
		while (true) {
			const chunk = await reader.read()
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > 65_536) {
				await reader.cancel()
				return new Response(null, { status: 413 })
			}
			body += decoder.decode(chunk.value, { stream: true })
		}
		value = JSON.parse(body + decoder.decode())
	} catch {
		return new Response(null, { status: 400 })
	}
	const input = parseDelegateAccessInput(value)
	if (input === null) return new Response(null, { status: 400 })
	const result = parseDelegateAccessResult(await rpc.delegateAccess(input))
	if (result === null) return new Response(null, { status: 502 })
	return Response.json(result, { headers: { 'cache-control': 'no-store' } })
}
