import { DELIVERY_COMPILER_MAX_REQUEST_BYTES, deliveryModelRevisionSha256, parseDeliveryTrustedSourceBundle } from '@fabrika/control-contract'
import { z } from 'zod'
import { fail } from '../api/domain'
import type { DeliveryCompilationManifest } from '../delivery-compilation'
import { assertDeliveryRevisionReference, deliveryRevisionEvidenceSchema } from '../delivery-revision-evidence'
import type { DeliverySourceCompilerPort } from '../source-connection-port'

const compilerResponse = z.object({
	revision: deliveryRevisionEvidenceSchema,
	modelPaths: z.array(z.string()),
	compiledFiles: z.array(z.object({ path: z.string(), content: z.string() }).strict()),
}).strict()

/** This endpoint is operator-configured and authenticated; public request data never selects it. */
export class HttpDeliverySourceCompiler implements DeliverySourceCompilerPort, DeliveryCompilationManifest {
	private readonly endpoint: string
	readonly compilationSemantics: DeliveryCompilationManifest['compilationSemantics']
	constructor(
		private readonly options: {
			readonly endpoint: string
			readonly key: string
			readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
			readonly compilationSemantics?: DeliveryCompilationManifest['compilationSemantics']
		},
	) {
		const url = new URL(options.endpoint)
		if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || options.key.length < 32) {
			throw new Error('invalid private delivery compiler configuration')
		}
		this.endpoint = url.href
		this.compilationSemantics = options.compilationSemantics
	}

	async compile(input: Parameters<DeliverySourceCompilerPort['compile']>[0]) {
		const { signal: caller, ...request } = input
		const signal = AbortSignal.any([caller, AbortSignal.timeout(120000)])
		let response: Response
		try {
			const body = JSON.stringify(request)
			if (new TextEncoder().encode(body).byteLength > DELIVERY_COMPILER_MAX_REQUEST_BYTES) throw new Error()
			response = await (this.options.fetch ?? fetch)(this.endpoint, {
				method: 'POST',
				redirect: 'error',
				credentials: 'omit',
				signal,
				headers: { authorization: `Bearer ${this.options.key}`, 'content-type': 'application/json' },
				body,
			})
		} catch {
			fail(503, 'trusted delivery compiler unavailable')
		}
		if (!response.ok) fail(503, 'trusted delivery compiler unavailable')
		const value = await readPrivateDeliveryJson(response, signal)
		const evidence = (() => {
			try {
				return compilerResponse.parse(value)
			} catch {
				fail(409, 'invalid authoritative compilation evidence')
			}
		})()
		const revision = evidence.revision
		const files = [...revision.files].sort((left, right) => left.path.localeCompare(right.path))
		await assertDeliveryRevisionReference(revision, input)
		const authoritativeModels = files.filter((file) => evidence.modelPaths.includes(file.path))
		if (await deliveryModelRevisionSha256(authoritativeModels) !== await deliveryModelRevisionSha256(input.modelFiles)) {
			fail(409, 'model changes do not match the authoritative builder revision')
		}
		const bundle = parseDeliveryTrustedSourceBundle({
			version: 1,
			bundleId: input.revisionId,
			source: input.source,
			registration: input.registration,
			modelPaths: evidence.modelPaths,
			compiledFiles: evidence.compiledFiles,
			sha256: '0'.repeat(64),
		})
		return { modelPaths: bundle.modelPaths, compiledFiles: bundle.compiledFiles }
	}
}

export async function readPrivateDeliveryJson(response: Response, signal: AbortSignal, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
	const reader = response.body?.getReader()
	if (reader === undefined) fail(503, 'private delivery response unavailable')
	const chunks: Uint8Array[] = []
	let size = 0
	const cancel = () => {
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', cancel, { once: true })
	try {
		while (true) {
			const chunk = await reader.read()
			signal.throwIfAborted()
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > maxBytes) fail(503, 'private delivery response too large')
			chunks.push(chunk.value)
		}
	} finally {
		signal.removeEventListener('abort', cancel)
		await reader.cancel().catch(() => {})
		reader.releaseLock()
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	try {
		const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
		return value
	} catch {
		fail(503, 'invalid private delivery response')
	}
}
