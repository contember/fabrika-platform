import type { FetchLike } from '@fabrika/auth'
import { canonicalJson } from '@fabrika/data-core'
import { z } from 'zod'
import { privateRpcOrigin, withPrivateRpcDeadline } from '../../../auth/src/private-rpc-http'
import { deliveryModelRevisionSha256, deliveryTrustedSourceBundleSha256, parseDeliveryTrustedSourceBundle } from '../../../control-contract/src/index'
import { type ConnectedRevisionReceipt, connectedRevisionReceiptSchema } from '../../../control/src/db/revision-source-enrollments'
import { type RevisionEnrollmentInput, revisionEnrollmentInputSchema } from '../../../control/src/revision-provisioning'
import { REVISION_PROVISIONING_PATH } from '../../../control/src/revision-provisioning-transport'
import { readBoundedBody } from '../../../data-core/src/data-http'
import { sourceRevisionCompilerArtifacts } from '../../../source-zerops/src/revision-binding'
import type { HostedPreviewInput } from '../hosted-lifecycle-contracts'
import { BuilderError } from '../model'
import { sha256 } from '../persistence/contracts'
import { hostedCompilerKeySchema } from './hosted-config'

const MAX_PROVISIONING_BYTES = 1_048_576
const PROVISIONING_TIMEOUT_MS = 120_000
const connectedProvisioningEnvelopeSchema = z.object({ result: z.unknown() }).strict()

export interface HostedRevisionProvisioner {
	enroll(input: HostedPreviewInput): Promise<ConnectedRevisionReceipt>
}

export interface ControlRevisionProvisioningRpc {
	enrollRevision(caller: { secret: string }, input: RevisionEnrollmentInput): Promise<unknown>
}

type RevisionEnrollmentExchange = (input: RevisionEnrollmentInput, signal: AbortSignal) => Promise<unknown>

function createHostedRevisionProvisioner(exchange: RevisionEnrollmentExchange): HostedRevisionProvisioner {
	return {
		async enroll(input) {
			try {
				const definition = input.compilation.revision.definition
				if (!definition) throw new Error()
				const expected = revisionEnrollmentInputSchema.parse({
					bindingId: input.binding.id,
					revisionId: input.identity.revisionId,
					revisionDigest: input.identity.revisionDigest,
					datasetId: input.identity.datasetId,
					modelDigest: sha256(canonicalJson(definition)),
					revision: input.compilation.revision,
				})
				const receipt = await withPrivateRpcDeadline(PROVISIONING_TIMEOUT_MS, input.signal, async signal => {
					const result = connectedRevisionReceiptSchema.parse(await exchange(expected, signal))
					const expectedBundle = parseDeliveryTrustedSourceBundle({
						...result.compilation.bundle,
						compiledFiles: input.compilation.compiledFiles,
						modelPaths: input.compilation.modelPaths,
					})
					if (
						JSON.stringify(result.compilation.input) !== JSON.stringify(expected)
						|| result.compilation.sourceBindingId !== input.binding.sourceBindingId
						|| result.iam.dataRegistrationId !== input.binding.dataRegistrationId
						|| result.iam.constraintsDigest !== input.binding.dataConstraintsDigest
						|| result.compilation.bundle.registration.appId !== input.binding.application.appId
						|| result.compilation.bundle.registration.env !== input.binding.application.environment
						|| JSON.stringify(result.compilation.bundle.compiledFiles) !== JSON.stringify(expectedBundle.compiledFiles)
						|| JSON.stringify(result.compilation.bundle.modelPaths) !== JSON.stringify(expectedBundle.modelPaths)
						|| result.compilation.modelFilesSha256 !== await deliveryModelRevisionSha256(expected.revision.files)
						|| result.compilation.bundle.sha256 !== await deliveryTrustedSourceBundleSha256(result.compilation.bundle)
					) throw new Error()
					const artifacts = sourceRevisionCompilerArtifacts(result.compilation.bundle)
					if (artifacts.compiledFilesSha256 !== result.source.compiledFilesSha256) throw new Error()
					signal.throwIfAborted()
					return result
				})
				return receipt
			} catch {
				throw new BuilderError('Connected revision provisioning refused or requires durable recovery.', 503)
			}
		},
	}
}

export function createHttpHostedRevisionProvisioner(options: { origin: string; key: string; fetch?: FetchLike }): HostedRevisionProvisioner {
	const origin = privateRpcOrigin(options.origin, 'Invalid private Control revision provisioning origin')
	const key = hostedCompilerKeySchema.parse(options.key)
	const transport = options.fetch ?? fetch
	return createHostedRevisionProvisioner(async (input, signal) => {
		const body = JSON.stringify(input)
		if (new TextEncoder().encode(body).byteLength > MAX_PROVISIONING_BYTES) throw new Error()
		const response = await transport(`${origin}${REVISION_PROVISIONING_PATH}`, {
			method: 'POST',
			headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
			body,
			credentials: 'omit',
			redirect: 'manual',
			signal,
		})
		try {
			if (response.status !== 200 || response.redirected || response.headers.get('content-type')?.split(';')[0] !== 'application/json') throw new Error()
			const bytes = await readBoundedBody(response.body, MAX_PROVISIONING_BYTES, signal)
			const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
			return connectedProvisioningEnvelopeSchema.parse(value).result
		} finally {
			if (!response.body?.locked) await response.body?.cancel().catch(() => {})
		}
	})
}

export function createNativeHostedRevisionProvisioner(rpc: ControlRevisionProvisioningRpc, configuredKey: string): HostedRevisionProvisioner {
	const key = hostedCompilerKeySchema.parse(configuredKey)
	return createHostedRevisionProvisioner(input => rpc.enrollRevision({ secret: key }, input))
}
