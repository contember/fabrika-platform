import { jsonValueSchema } from '@fabrika/data-contract'
import { canonicalJson } from '@fabrika/data-core'
import { parseProxyArtifactProof, parseProxyManifestJson, PROXY_ARTIFACT_MAX_BYTES, PROXY_ARTIFACT_PATH } from '@fabrika/proxy-contract'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { ZeropsApi } from './api'
import { placementIdentifier, placementObject } from './runtime-placement'

export { parseProxyArtifactProof, PROXY_ARTIFACT_MAX_BYTES, PROXY_ARTIFACT_PATH } from '@fabrika/proxy-contract'

export const ZEROPS_PROXY_ARTIFACT_INSPECT_PATH = '/__fabrika/private/proxy-artifact-inspect'
export const ZEROPS_PROXY_ARTIFACT_BINDING_PATH = '.fabrika/placement.json'

export type ZeropsProxyArtifactFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>

export interface ZeropsProxyArtifactBinding {
	readonly namespaceId: string
	readonly projectId: string
	readonly proxyServiceId: string
	readonly proxyHostname: string
}

export function parseZeropsProxyArtifactBinding(value: unknown): ZeropsProxyArtifactBinding {
	const raw = placementObject(value, ['namespaceId', 'projectId', 'proxyServiceId', 'proxyHostname'])
	const { namespaceId, projectId, proxyServiceId, proxyHostname } = raw
	if (typeof namespaceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(namespaceId)) refuse()
	if (typeof proxyHostname !== 'string' || !/^[a-z0-9]{1,25}$/.test(proxyHostname)) refuse()
	return {
		namespaceId,
		projectId: placementIdentifier(projectId),
		proxyServiceId: placementIdentifier(proxyServiceId),
		proxyHostname,
	}
}

/** Attach only to the existing trusted revision's private listener, with its compiled operator binding and rollout key. */
export function createZeropsProxyArtifactReadHandler(options: {
	readonly binding: ZeropsProxyArtifactBinding
	readonly inspectorHostname: string
	readonly key: string
	readonly fetch?: ZeropsProxyArtifactFetch
}) {
	const binding = parseZeropsProxyArtifactBinding(options.binding)
	if (!/^[a-z0-9]{1,25}$/.test(options.inspectorHostname)) throw new Error('invalid trusted inspector hostname')
	if (options.key.length < 32 || options.key.length > 4096) throw new Error('proxy artifact inspector requires the private rollout key')
	const expected = createHash('sha256').update(options.key).digest()
	return async (request: Request): Promise<Response> => {
		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)])
		try {
			signal.throwIfAborted()
			const url = new URL(request.url)
			if (
				url.origin !== `http://${options.inspectorHostname}:8080` || request.method !== 'POST' || url.pathname !== ZEROPS_PROXY_ARTIFACT_INSPECT_PATH
				|| url.search || url.hash
			) return new Response(null, { status: 404 })
			const presented = createHash('sha256').update(request.headers.get('x-fabrika-rollout-key') ?? '').digest()
			if (!timingSafeEqual(expected, presented)) return new Response(null, { status: 401 })
			if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json' || request.body === null) refuse()
			const reader = request.body.getReader(), chunks: Uint8Array[] = []
			let size = 0
			try {
				for (;;) {
					const next = await abortable(reader.read(), signal)
					if (next.done) break
					size += next.value.byteLength
					if (size > 4096) refuse()
					chunks.push(next.value)
				}
			} finally {
				void reader.cancel().catch(() => {})
				reader.releaseLock()
			}
			const raw = placementObject(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))), [
				'namespaceId',
				'projectId',
				'proxyServiceId',
				'proxyVersionId',
			])
			const { namespaceId, projectId, proxyServiceId, proxyVersionId } = raw
			if (
				namespaceId !== binding.namespaceId || projectId !== binding.projectId || proxyServiceId !== binding.proxyServiceId
				|| typeof proxyVersionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(proxyVersionId)
			) refuse()
			const response = await abortable(
				(options.fetch ?? fetch)(new Request(`http://${binding.proxyHostname}:8081${PROXY_ARTIFACT_PATH}`, { method: 'GET', redirect: 'error', signal })),
				signal,
			)
			const proof = await readProof(response, signal)
			return Response.json(proof, { headers: { 'cache-control': 'no-store' } })
		} catch {
			return new Response(null, { status: 503 })
		}
	}
}

export interface ZeropsProxyArtifactNamespace {
	readonly namespaceId: string
	readonly projectId: string
	readonly proxyServiceId: string
	readonly proxyBuildFromGit: string
	readonly proxyBuildCommitSha: string
	readonly approvedManifestJson: string
	readonly approvedProxyVersionId: string
}

export interface ZeropsProxyArtifactInspection {
	readonly namespace: ZeropsProxyArtifactNamespace
	readonly candidate: unknown
	readonly manifestJson: string
	readonly proxyVersionId: string
	readonly signal: AbortSignal
}

export interface ZeropsProxyArtifactResult {
	readonly state: 'verified' | 'unknown'
	readonly proxyVersionId: string
	readonly manifestSha256: string
	readonly proxyBuildCommitSha: string
}

export interface ZeropsProxyArtifactInspectorOptions {
	readonly api: Pick<ZeropsApi, 'getService' | 'getAppVersion'>
	readonly resolvePrivateOrigin: (
		input: { readonly namespaceId: string; readonly projectId: string; readonly proxyServiceId: string },
		signal: AbortSignal,
	) => Promise<string>
	readonly buildExpectedCaddyConfig: (input: {
		readonly projectId: string
		readonly proxyServiceId: string
		readonly proxyVersionId: string
		readonly proxyBuildCommitSha: string
		readonly manifestJson: string
	}) => Promise<string>
	/** A project-local authenticated Source bridge can implement fetch; it must preserve the fixed target and raw response. */
	readonly fetch?: ZeropsProxyArtifactFetch
}

function refuse(): never {
	throw new Error('proxy artifact proof unavailable')
}
function hash(text: string): string {
	return createHash('sha256').update(text).digest('hex')
}
function configHash(text: string): string {
	return hash(canonicalJson(jsonValueSchema.parse(JSON.parse(text))))
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted()
	let abort = () => {}
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () => reject(new DOMException('Aborted', 'AbortError'))
		signal.addEventListener('abort', abort, { once: true })
	})
	try {
		return await Promise.race([promise, cancelled])
	} finally {
		signal.removeEventListener('abort', abort)
	}
}

async function readProof(response: Response, signal: AbortSignal) {
	if (response.status !== 200 || response.redirected || response.body === null) {
		void response.body?.cancel().catch(() => {})
		refuse()
	}
	const reader = response.body.getReader(), chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const next = await abortable(reader.read(), signal)
			if (next.done) break
			size += next.value.byteLength
			if (size > PROXY_ARTIFACT_MAX_BYTES) refuse()
			chunks.push(next.value)
		}
		const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
		const raw: unknown = JSON.parse(text), proof = parseProxyArtifactProof(raw)
		if (proof === null) refuse()
		return proof
	} finally {
		void reader.cancel().catch(() => {})
		reader.releaseLock()
	}
}

export function createZeropsProxyArtifactInspector(options: ZeropsProxyArtifactInspectorOptions) {
	return {
		async inspectProxy(input: ZeropsProxyArtifactInspection): Promise<ZeropsProxyArtifactResult> {
			const unknown: ZeropsProxyArtifactResult = { state: 'unknown', proxyVersionId: '', manifestSha256: '', proxyBuildCommitSha: '' }
			const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
			try {
				signal.throwIfAborted()
				const namespace = input.namespace
				if (
					!/^[a-f0-9]{40}$/.test(namespace.proxyBuildCommitSha) || Buffer.byteLength(input.manifestJson) > 256 * 1024
					|| parseProxyManifestJson(input.manifestJson) === null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.proxyVersionId)
				) refuse()
				const originText = await abortable(
					options.resolvePrivateOrigin(
						{ namespaceId: namespace.namespaceId, projectId: namespace.projectId, proxyServiceId: namespace.proxyServiceId },
						signal,
					),
					signal,
				)
				const origin = new URL(originText)
				if (
					origin.protocol !== 'http:' || origin.port !== '8081' || origin.username || origin.password || origin.pathname !== '/' || origin.search
					|| origin.hash
					|| !/^[a-z0-9]{1,25}$/.test(origin.hostname)
				) refuse()
				const verifyNative = async () => {
					const service = await abortable(options.api.getService({ serviceId: namespace.proxyServiceId, signal }), signal)
					const version = await abortable(options.api.getAppVersion({ appVersionId: input.proxyVersionId, signal }), signal)
					if (
						service.id !== namespace.proxyServiceId || service.projectId !== namespace.projectId || service.name !== origin.hostname
						|| service.status !== 'ACTIVE'
						|| service.activeAppVersionId !== input.proxyVersionId || version.id !== input.proxyVersionId
						|| version.serviceStackId !== namespace.proxyServiceId
						|| version.projectId !== namespace.projectId || version.status !== 'ACTIVE'
					) refuse()
					return version
				}
				await verifyNative()
				const expectedConfig = await abortable(
					options.buildExpectedCaddyConfig({
						projectId: namespace.projectId,
						proxyServiceId: namespace.proxyServiceId,
						proxyVersionId: input.proxyVersionId,
						proxyBuildCommitSha: namespace.proxyBuildCommitSha,
						manifestJson: input.manifestJson,
					}),
					signal,
				)
				if (Buffer.byteLength(expectedConfig) > PROXY_ARTIFACT_MAX_BYTES) refuse()
				const response = await abortable(
					(options.fetch ?? fetch)(new Request(`${origin.origin}${PROXY_ARTIFACT_PATH}`, { method: 'GET', redirect: 'error', signal })),
					signal,
				)
				const proof = await readProof(response, signal)
				if (
					proof.manifestJson !== input.manifestJson || proof.proxyBuildCommitSha !== namespace.proxyBuildCommitSha
					|| configHash(proof.caddyConfigJson) !== configHash(expectedConfig)
				) refuse()
				const version = await verifyNative()
				signal.throwIfAborted()
				return { state: 'verified', proxyVersionId: version.id, manifestSha256: hash(proof.manifestJson), proxyBuildCommitSha: proof.proxyBuildCommitSha }
			} catch {
				return unknown
			}
		},
	}
}
