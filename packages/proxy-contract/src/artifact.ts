import { parseProxyManifestJson } from './index'
import { prop } from './json'

export const PROXY_ARTIFACT_PATH = '/__fabrika/private/proxy-artifact'
export const PROXY_ARTIFACT_MAX_BYTES = 1024 * 1024

export interface ProxyArtifactProof {
	readonly format: 'fabrika-proxy-artifact-v1'
	readonly state: 'verified'
	readonly manifestJson: string
	readonly proxyBuildCommitSha: string
	readonly caddyConfigJson: string
}

export function parseProxyArtifactProof(value: unknown): ProxyArtifactProof | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
	const keys = Object.keys(value).sort()
	if (keys.join(',') !== 'caddyConfigJson,format,manifestJson,proxyBuildCommitSha,state') return null
	const manifestJson = prop(value, 'manifestJson'), commit = prop(value, 'proxyBuildCommitSha'), config = prop(value, 'caddyConfigJson')
	if (
		prop(value, 'format') !== 'fabrika-proxy-artifact-v1' || prop(value, 'state') !== 'verified'
		|| typeof manifestJson !== 'string' || new TextEncoder().encode(manifestJson).byteLength > 256 * 1024
		|| parseProxyManifestJson(manifestJson) === null || typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)
		|| typeof config !== 'string' || new TextEncoder().encode(config).byteLength > PROXY_ARTIFACT_MAX_BYTES
	) return null
	return { format: 'fabrika-proxy-artifact-v1', state: 'verified', manifestJson, proxyBuildCommitSha: commit, caddyConfigJson: config }
}
