import { parseDeliverySourceBinding } from '@fabrika/control-contract'
import type { HttpService } from '@fabrika/platform'
import { nativeCanonical, nativeDigest, nativeWait } from '@fabrika/provider-cloudflare/runtime-rollout-native'
import { parseNativeRuntimeRolloutApproval } from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { z } from 'zod'
import { readBoundedBody } from '../../data-core/src/data-http'
import { fail } from './api/domain'
import type { PublishedDeploymentEvidence } from './published-deployment'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const nativePublishedArtifactReceiptSchema = z.object({
	kind: z.literal('published'),
	approval: z.unknown().transform(parseNativeRuntimeRolloutApproval),
	source: z.object({
		runId: z.string().uuid(),
		publicationId: z.string().uuid(),
		revisionId: z.string().uuid(),
		revisionDigest: digest,
		commitSha: z.string().regex(/^[a-f0-9]{40}$/),
		binding: z.unknown().transform(parseDeliverySourceBinding),
		modelDigest: digest,
		trustedSourceBundleSha256: digest,
	}).strict(),
}).strict()
export type NativePublishedArtifactReceipt = z.infer<typeof nativePublishedArtifactReceiptSchema>

export async function assertNativePublishedArtifactEvidence(
	receipt: NativePublishedArtifactReceipt,
	evidence: PublishedDeploymentEvidence,
): Promise<void> {
	const { source, approval } = receipt, expected = evidence.connected.compilation
	if (
		source.runId !== evidence.runId || source.publicationId !== evidence.publication.publicationId
		|| source.revisionId !== expected.input.revisionId || source.revisionDigest !== expected.input.revisionDigest
		|| source.commitSha !== evidence.subject.expectedCommitSha || source.modelDigest !== expected.modelFilesSha256
		|| source.trustedSourceBundleSha256 !== expected.bundle.sha256 || nativeCanonical(source.binding) !== nativeCanonical(evidence.observation.source)
		|| approval.operation !== approval.reference || approval.revision !== source.revisionId
		|| approval.appId !== expected.bundle.registration.appId || approval.environment !== expected.bundle.registration.env
		|| approval.sourceDigest !== await nativeDigest(nativeCanonical(source))
	) fail(409, 'published native artifact evidence changed')
}

export class HttpNativePublishedArtifacts {
	constructor(private readonly options: { readonly service: HttpService; readonly key: string }) {
		z.string().min(32).max(1024).regex(/^\S+$/).parse(options.key)
	}
	private async call(action: 'prepare-published' | 'load-published', input: { runId: string } | { reference: string }, signal: AbortSignal) {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
		const response = await nativeWait(
			deadline,
			() =>
				this.options.service.fetch(
					new Request(`https://trusted-compiler.internal/private/cloudflare-artifacts/${action}`, {
						method: 'POST',
						headers: { authorization: `Bearer ${this.options.key}`, 'content-type': 'application/json' },
						body: JSON.stringify(input),
						signal: deadline,
						redirect: 'error',
					}),
				),
		)
		try {
			if (!response.ok || response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
				fail(503, 'published native artifact custody unavailable')
			}
			const bytes = await readBoundedBody(response.body, 1_048_576, deadline)
			const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
			return z.object({ result: nativePublishedArtifactReceiptSchema }).strict().parse(raw).result
		} finally {
			if (!response.body?.locked) await response.body?.cancel().catch(() => {})
		}
	}
	async prepare(runId: string, signal: AbortSignal): Promise<NativePublishedArtifactReceipt> {
		const id = z.string().uuid().parse(runId)
		const receipt = await this.call('prepare-published', { runId: id }, signal)
		if (receipt.source.runId !== id) fail(409, 'published native artifact run changed')
		z.string().uuid().parse(receipt.approval.reference)
		return receipt
	}
	async load(reference: string, signal: AbortSignal): Promise<NativePublishedArtifactReceipt> {
		const id = z.string().uuid().parse(reference)
		const receipt = await this.call('load-published', { reference: id }, signal)
		if (receipt.approval.reference !== id) fail(409, 'published native artifact locator changed')
		return receipt
	}
}
