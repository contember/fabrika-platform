import { uuidv7 } from '@fabrika/auth-core'
import { nativeCanonical, nativeDigest } from '@fabrika/provider-cloudflare/runtime-rollout-native'
import type { NativeCompiledWorkerReference, NativeRuntimeRolloutApproval } from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { expect } from 'bun:test'
import {
	assertNativePublishedArtifactEvidence,
	HttpNativePublishedArtifacts,
	nativePublishedArtifactReceiptSchema,
} from '../../native-published-artifacts'
import type { PublishedDeploymentEvidence } from '../../published-deployment'

export async function verifyNativePublishedOperationBinding(evidence: PublishedDeploymentEvidence): Promise<void> {
	const { input, bundle, modelFilesSha256 } = evidence.connected.compilation
	const reference = uuidv7(), digest = 'a'.repeat(64)
	const source = {
		runId: evidence.runId,
		publicationId: evidence.publication.publicationId,
		revisionId: input.revisionId,
		revisionDigest: input.revisionDigest,
		commitSha: evidence.subject.expectedCommitSha,
		binding: evidence.observation.source,
		modelDigest: modelFilesSha256,
		trustedSourceBundleSha256: bundle.sha256,
	}
	const worker: NativeCompiledWorkerReference = {
		key: 'checked/worker',
		digest,
		format: 'cloudflare-worker-esm-v1',
		name: 'demo-worker',
		module: 'index.js',
		compatibilityDate: '2026-10-01',
		compatibilityFlags: [],
		services: [],
		variables: {},
		databaseName: null,
	}
	const approval: NativeRuntimeRolloutApproval = {
		reference,
		operation: reference,
		appId: bundle.registration.appId,
		environment: bundle.registration.env,
		revision: input.revisionId,
		sourceDigest: await nativeDigest(nativeCanonical(source)),
		compilationDigest: digest,
		expectedProxyVersion: 'prior-version',
		registration: {
			revision: input.revisionId,
			logicalDatasetId: input.datasetId,
			datasetName: 'demo-dataset',
			actionModelDigest: input.modelDigest,
			bootstrapDigest: digest,
			trustedDigest: digest,
			generatedDigest: digest,
			iamGeneration: '1',
		},
		bootstrap: { key: 'checked/bootstrap', digest },
		checkedArtifact: { key: 'checked/execution', digest, executionReference: uuidv7(), recipeDigest: digest, format: 'bun-server-js-v1' },
		trusted: worker,
		generated: worker,
		proxy: worker,
		migrations: [{ key: 'checked/migration', digest }],
		secretNames: [],
	}
	const receipt = nativePublishedArtifactReceiptSchema.parse({ kind: 'published', source, approval })
	expect(reference).not.toBe(evidence.runId)
	await assertNativePublishedArtifactEvidence(receipt, evidence)
	const client = new HttpNativePublishedArtifacts({
		key: 'trusted-published-operation-read-key',
		service: { fetch: async () => Response.json({ result: receipt }) },
	})
	const signal = AbortSignal.timeout(5000)
	expect(await client.prepare(evidence.runId, signal)).toEqual(receipt)
	expect(await client.load(reference, signal)).toEqual(receipt)
	await expect(client.prepare(uuidv7(), signal)).rejects.toMatchObject({ httpStatus: 409 })
	await expect(client.load(uuidv7(), signal)).rejects.toMatchObject({ httpStatus: 409 })
	const changedSource = { ...source, runId: uuidv7() }
	await expect(assertNativePublishedArtifactEvidence({
		...receipt,
		source: changedSource,
		approval: { ...approval, sourceDigest: await nativeDigest(nativeCanonical(changedSource)) },
	}, evidence)).rejects.toMatchObject({ httpStatus: 409 })
	await expect(assertNativePublishedArtifactEvidence({ ...receipt, approval: { ...approval, operation: evidence.runId } }, evidence))
		.rejects.toMatchObject({ httpStatus: 409 })
	expect(() => nativePublishedArtifactReceiptSchema.parse({ ...receipt, approval: { ...approval, operation: evidence.runId } })).toThrow()
	await expect(assertNativePublishedArtifactEvidence({ ...receipt, approval: { ...approval, revision: uuidv7() } }, evidence))
		.rejects.toMatchObject({ httpStatus: 409 })
}
