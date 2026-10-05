import { jsonValueSchema } from '@fabrika/data-contract'
import { canonicalJson } from '@fabrika/data-core'
import {
	parseProxyArtifactProof,
	parseProxyManifestJson,
	PROXY_ARTIFACT_MAX_BYTES,
	PROXY_ARTIFACT_PATH,
	type ProxyArtifactProof,
} from '@fabrika/proxy-contract'
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { buildCaddyConfig, type CaddyBuildOptions } from './caddy'

export const PROXY_CADDY_AUTOSAVE_PATH = './.config/caddy/autosave.json'

export function buildHostedDefaultCaddyConfigJson(manifestJson: string): string {
	return buildHostedCaddyConfigJson(manifestJson, {
		authUpstream: '127.0.0.1:9000',
		listen: [':8080', ':8082', ':8083', ':8084', ':8085', ':8086'],
	})
}

export function proxyCaddyConfigSha256(json: string): string {
	return createHash('sha256').update(canonicalJson(jsonValueSchema.parse(JSON.parse(json)))).digest('hex')
}

export function buildHostedCaddyConfigJson(manifestJson: string, options: CaddyBuildOptions): string {
	const manifest = parseProxyManifestJson(manifestJson)
	if (manifest === null || Buffer.byteLength(manifestJson) > 256 * 1024) throw new Error('invalid hosted proxy manifest')
	return JSON.stringify(buildCaddyConfig(manifest, { ...options, artifactProof: true }))
}

export interface BakedProxyArtifact extends ProxyArtifactProof {
	readonly authPort: number
}

export async function readLoadedProxyConfig(artifact: BakedProxyArtifact, autosavePath = PROXY_CADDY_AUTOSAVE_PATH): Promise<string> {
	if ((await stat(autosavePath)).size > PROXY_ARTIFACT_MAX_BYTES) throw new Error('loaded Caddy configuration exceeded its bound')
	const actual = await Bun.file(autosavePath).text()
	if (Buffer.byteLength(actual) > PROXY_ARTIFACT_MAX_BYTES || proxyCaddyConfigSha256(actual) !== proxyCaddyConfigSha256(artifact.caddyConfigJson)) {
		throw new Error('loaded Caddy configuration does not match the compiled proxy artifact')
	}
	return actual
}

export function createHostedProxyService(
	artifact: BakedProxyArtifact,
	verify: (request: Request) => Promise<Response> | Response,
	autosavePath = PROXY_CADDY_AUTOSAVE_PATH,
) {
	const proof = parseProxyArtifactProof({
		format: artifact.format,
		state: artifact.state,
		manifestJson: artifact.manifestJson,
		proxyBuildCommitSha: artifact.proxyBuildCommitSha,
		caddyConfigJson: artifact.caddyConfigJson,
	})
	if (proof === null) throw new Error('invalid compiled proxy artifact')
	let started = false
	return async (request: Request): Promise<Response> => {
		const url = new URL(request.url)
		try {
			if (url.pathname === PROXY_ARTIFACT_PATH) {
				if (request.method !== 'GET' || url.search) return new Response(null, { status: 404 })
				const caddyConfigJson = await readLoadedProxyConfig(artifact, autosavePath)
				const body = JSON.stringify({ ...proof, caddyConfigJson })
				if (Buffer.byteLength(body) > PROXY_ARTIFACT_MAX_BYTES) throw new Error('proxy artifact response exceeded its bound')
				return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
			}
			if (!started) {
				await readLoadedProxyConfig(artifact, autosavePath)
				started = true
			}
			return await verify(request)
		} catch {
			return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } })
		}
	}
}
