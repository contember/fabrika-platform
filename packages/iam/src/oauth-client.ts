import { type OAuthClientMetadataDocument, parseOAuthClientMetadata } from '@fabrika/iam-contract'
import type { ManagedOAuthClient, OAuthConfig } from './oauth-config'

const cached = new Map<string, { expiresAt: number; metadata: OAuthClientMetadataDocument }>()

export async function managedClient(config: OAuthConfig, clientId: string): Promise<OAuthClientMetadataDocument | null> {
	const registration = config.clients.find((client) => client.clientId === clientId)
	if (registration === undefined) return null
	const key = JSON.stringify(registration)
	const existing = cached.get(key)
	if (existing !== undefined && existing.expiresAt > Date.now()) return existing.metadata
	cached.delete(key)
	const metadata = await fetchMetadata(registration)
	if (metadata !== null) {
		if (cached.size >= 64) cached.clear()
		cached.set(key, { expiresAt: Date.now() + 300_000, metadata })
	}
	return metadata
}

async function fetchMetadata(registration: ManagedOAuthClient): Promise<OAuthClientMetadataDocument | null> {
	try {
		const response = await fetch(registration.metadataUrl, {
			redirect: 'error',
			signal: AbortSignal.timeout(5000),
			headers: { accept: 'application/json' },
		})
		if (!response.ok || response.body === null || Number(response.headers.get('content-length') ?? '0') > 16_384) {
			await response.body?.cancel()
			return null
		}
		const reader = response.body.getReader()
		const decoder = new TextDecoder('utf-8', { fatal: true })
		let bytes = 0, body = ''
		while (true) {
			const chunk = await reader.read()
			if (chunk.done) break
			bytes += chunk.value.byteLength
			if (bytes > 16_384) {
				await reader.cancel()
				return null
			}
			body += decoder.decode(chunk.value, { stream: true })
		}
		body += decoder.decode()
		const value: unknown = JSON.parse(body)
		return parseOAuthClientMetadata(value, registration)
	} catch {
		return null
	}
}
