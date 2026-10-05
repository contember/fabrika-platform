import { expect, test } from 'bun:test'
import { parseZeropsCheckedCompilationReadRequest, parseZeropsPrepareArtifactRequest } from '../prepared-artifact'
import {
	HttpZeropsPreparedArtifactClient,
	ZEROPS_PREPARED_ARTIFACT_REQUEST_MAX_BYTES,
	ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES,
} from '../prepared-transport'

const request = {
	operationId: 'operation',
	appId: 'app',
	env: 'preview',
	revisionId: 'revision',
	revisionDigest: 'a'.repeat(64),
	compilationDigest: 'b'.repeat(64),
	allocationId: 'allocation',
	allocationSha256: 'c'.repeat(64),
}

test('only private CHECK reads accept an exact UUID pin; prepared admission cannot select a CHECK', () => {
	const checkId = '00000000-0000-4000-8000-000000000001'
	expect(parseZeropsCheckedCompilationReadRequest(request)).toEqual(request)
	expect(parseZeropsCheckedCompilationReadRequest({ ...request, checkId })).toEqual({ ...request, checkId })
	expect(() => parseZeropsPrepareArtifactRequest({ ...request, checkId })).toThrow()
	for (
		const extra of [{ checkId: 'latest' }, { checkId: null }, { checkId: undefined }, { checkId, latest: true }, {
			checkId,
			namespaceId: 'apps:preview',
		}]
	) {
		expect(() => parseZeropsCheckedCompilationReadRequest({ ...request, ...extra })).toThrow()
	}
})

test('the prepared response reader cancels an oversized stream before draining it and retains the smaller request bound', async () => {
	let pulls = 0, cancelled = false
	const chunk = new Uint8Array(16 * 1024).fill(32)
	const client = new HttpZeropsPreparedArtifactClient({
		baseUrl: 'http://source',
		provisioningKey: 'private-prepared-contract-reader-key-'.repeat(2),
		fetch: async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						pulls++
						controller.enqueue(chunk)
					},
					cancel() {
						cancelled = true
					},
				}, { highWaterMark: 0 }),
				{ headers: { 'content-length': '1' } },
			),
	})
	await expect(
		client.resolveDataRegistration(
			{ kind: 'preview', revisionId: request.revisionId, compilationDigest: request.compilationDigest, preparedArtifactSha256: 'd'.repeat(64) },
			request.allocationSha256,
			new AbortController().signal,
		),
	).rejects.toThrow('refused')
	expect(cancelled).toBe(true)
	expect(pulls).toBe(Math.floor(ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES / chunk.byteLength) + 1)
	expect(ZEROPS_PREPARED_ARTIFACT_REQUEST_MAX_BYTES).toBe(65_536)
})
