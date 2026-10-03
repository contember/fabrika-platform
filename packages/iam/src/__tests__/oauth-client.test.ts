import { uuidv7 } from '@fabrika/auth-core'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { managedClient } from '../oauth-client'
import type { OAuthConfig } from '../oauth-config'
import { fetchImplementation } from './helpers/oauth'

let restore = () => {}
afterEach(() => restore())

function registration() {
	const clientId = `https://managed.example.test/cimd/${uuidv7()}`
	const metadataUrl = `https://operator.example.test/metadata/${uuidv7()}`
	const config: OAuthConfig = {
		clients: [{ provider: 'chatgpt', clientId, metadataUrl, redirectUris: ['https://managed.example.test/callback'] }],
		resources: [],
		delegationRoutes: [],
		nativeCeilings: [],
	}
	const metadata = {
		client_id: clientId,
		redirect_uris: ['https://managed.example.test/callback'],
		client_name: 'Managed',
		token_endpoint_auth_method: 'none',
		grant_types: ['authorization_code'],
		response_types: ['code'],
	}
	return { config, metadata, clientId, metadataUrl }
}

describe('operator-managed CIMD boundary', () => {
	test('fetches only the exact configured URL, refuses caller URLs without fetching, and caches a validated default profile', async () => {
		const f = registration()
		let calls = 0
		const stub = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async (input, init) => {
			calls++
			expect(input).toBe(f.metadataUrl)
			expect(init?.redirect).toBe('error')
			expect(init?.signal instanceof AbortSignal).toBe(true)
			return Response.json(f.metadata)
		}))
		restore = () => stub.mockRestore()
		expect(await managedClient(f.config, 'https://attacker.example.test/metadata') === null).toBe(true)
		expect(calls).toBe(0)
		expect((await managedClient(f.config, f.clientId))?.grant_types).toEqual(['authorization_code'])
		expect(await managedClient(f.config, f.clientId) !== null).toBe(true)
		expect(calls).toBe(1)
		f.config.clients = []
		expect(await managedClient(f.config, f.clientId) === null).toBe(true)
	})
	for (const problem of ['timeout', 'redirect', 'bytes', 'identity', 'redirect-list', 'authentication', 'malformed']) {
		test(`fails closed on metadata ${problem}`, async () => {
			const f = registration()
			const stub = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async () => {
				if (problem === 'timeout' || problem === 'redirect') throw new Error('fetch refused')
				if (problem === 'bytes') return new Response('x'.repeat(16_385))
				if (problem === 'malformed') return new Response('{')
				if (problem === 'identity') return Response.json({ ...f.metadata, client_id: `${f.clientId}/other` })
				if (problem === 'redirect-list') return Response.json({ ...f.metadata, redirect_uris: ['https://attacker.example.test/callback'] })
				return Response.json({ ...f.metadata, token_endpoint_auth_method: 'client_secret_basic' })
			}))
			restore = () => stub.mockRestore()
			expect(await managedClient(f.config, f.clientId) === null).toBe(true)
		})
	}
})
