import {
	assertDeliveryPublicationIntent,
	deliveryModelRevisionSha256,
	deliveryPublicationIntentSha256,
	deliveryTrustedSourceBundleSha256,
	parseDeliverySourceBinding,
	parseDeliveryTrustedSourceBundle,
} from '@fabrika/control-contract'
import { canonicalJson } from '@fabrika/data-core'
import { z } from 'zod'
import { fail } from './api/domain'
import type { ControlRepositories } from './db'
import type { DeliveryRegistryFence } from './db/delivery-admission'
import { readOnlyDeliveryCompiler } from './delivery-compilation'
import { deliveryRegistrationIdentity } from './delivery-registration'
import { assertDeliveryRevisionReference, deliveryEvidenceSha256 } from './delivery-revision-evidence'
import { enrollTrustedHostedDeliveryBinding, parseHostedDeliveryBindingsConfig } from './hosted-delivery-binding'
import { parseRevisionProvisioningConfig, revisionEnrollmentInputSchema } from './revision-provisioning'
import type { DeliverySourceCompilerPort } from './source-connection-port'

const bundleSchema = z.unknown().transform(parseDeliveryTrustedSourceBundle)

export const revisionSourceCompilationSchema = z.object({
	input: revisionEnrollmentInputSchema,
	sourceBindingId: z.string().min(1).max(200),
	configurationSha256: z.string().regex(/^[a-f0-9]{64}$/),
	modelFilesSha256: z.string().regex(/^[a-f0-9]{64}$/),
	bundle: bundleSchema,
}).strict().superRefine((compilation, context) => {
	if (
		compilation.bundle.bundleId !== compilation.input.revisionId
		|| compilation.bundle.source.ref !== `refs/heads/fabrika/${compilation.input.revisionId}`
	) context.addIssue({ code: 'custom', message: 'revision source compilation identity changed' })
})

export type RevisionSourceCompilation = z.infer<typeof revisionSourceCompilationSchema>

export interface RevisionSourceCompilationOptions {
	readonly repositories: ControlRepositories
	readonly compiler: DeliverySourceCompilerPort
	readonly hostedBindings: () => string | undefined
	readonly dataBindings: () => string | undefined
}

/** The private caller supplies only revision evidence; trusted paths and bytes come exclusively from the compiler port. */
export async function compileRevisionSource(
	options: RevisionSourceCompilationOptions,
	raw: unknown,
	signal: AbortSignal,
): Promise<{ compilation: RevisionSourceCompilation; fence: DeliveryRegistryFence }> {
	const input = revisionEnrollmentInputSchema.parse(raw)
	await assertDeliveryRevisionReference(input.revision, input)
	const definition = input.revision.definition
	if (definition === undefined || await deliveryEvidenceSha256(canonicalJson(definition)) !== input.modelDigest) {
		fail(409, 'revision source model identity changed')
	}
	if (!readOnlyDeliveryCompiler(options.compiler)) fail(503, 'revision provisioning requires a readonly-deterministic compiler')
	const configured = revisionSourceConfiguration(options, input.bindingId)
	const configurationSha256 = await deliveryEvidenceSha256(canonicalJson(configured))
	if (configured.hosted.source.ref !== 'refs/heads/fabrika/template') fail(409, 'revision provisioning requires the static template binding')
	await enrollTrustedHostedDeliveryBinding(options.repositories, configured.hosted)
	const { registration } = configured.hosted
	const fence = await options.repositories.revisionSources.captureRegistryFence(registration.appId, registration.env)
	const source = parseDeliverySourceBinding({ ...configured.hosted.source, ref: `refs/heads/fabrika/${input.revisionId}` })
	const output = await options.compiler.compile({
		sourceBindingId: configured.data.sourceBindingId,
		source,
		registration,
		revisionId: input.revisionId,
		revisionDigest: input.revisionDigest,
		modelFiles: input.revision.files,
		signal,
	}).catch(() => fail(503, 'trusted revision source compiler unavailable'))
	const parsed = (() => {
		try {
			return bundleSchema.parse({
				version: 1,
				bundleId: input.revisionId,
				source,
				registration,
				modelPaths: output.modelPaths,
				compiledFiles: output.compiledFiles,
				sha256: '0'.repeat(64),
			})
		} catch {
			fail(409, 'invalid authoritative revision compiler output')
		}
	})()
	const bundle = { ...parsed, sha256: await deliveryTrustedSourceBundleSha256(parsed) }
	const identity = { name: 'Fabrika Delivery', email: 'delivery@fabrika.invalid', timestamp: 0 }
	const draft = {
		publication: {
			publicationId: input.revisionId,
			revisionId: input.revisionId,
			source,
			registration,
			expectedBaseCommitSha: '0'.repeat(40),
			expectedHeadCommitSha: null,
			trustedConfigSha256: bundle.sha256,
			intentSha256: '0'.repeat(64),
		},
		modelFiles: input.revision.files,
		commit: { message: 'Revision enrollment evidence', author: identity, committer: identity },
	}
	await assertDeliveryPublicationIntent({
		...draft,
		publication: { ...draft.publication, intentSha256: await deliveryPublicationIntentSha256(draft) },
	}, bundle).catch(() => fail(409, 'revision source compiler paths or file budget changed'))
	if (
		await deliveryModelRevisionSha256(input.revision.files.filter(file => bundle.modelPaths.includes(file.path)))
			!== await deliveryModelRevisionSha256(input.revision.files)
	) fail(409, 'revision source model files are outside compiler custody')
	if (
		await deliveryEvidenceSha256(canonicalJson(revisionSourceConfiguration(options, input.bindingId))) !== configurationSha256
		|| JSON.stringify(await deliveryRegistrationIdentity(options.repositories, registration.appId, registration.env)) !== JSON.stringify(registration)
		|| !await options.repositories.delivery.workflow.matchesRegistryFence(fence)
	) fail(409, 'revision source registration changed during compilation')
	return {
		compilation: {
			input,
			sourceBindingId: configured.data.sourceBindingId,
			configurationSha256,
			modelFilesSha256: await deliveryModelRevisionSha256(input.revision.files),
			bundle,
		},
		fence,
	}
}

export function revisionSourceConfiguration(options: Pick<RevisionSourceCompilationOptions, 'hostedBindings' | 'dataBindings'>, bindingId: string) {
	const hosted = parseHostedDeliveryBindingsConfig(options.hostedBindings()).find(binding => binding.bindingId === bindingId)
	const data = parseRevisionProvisioningConfig(options.dataBindings()).find(binding => binding.bindingId === bindingId)
	if (hosted === undefined || data === undefined) fail(403, 'revision source operator binding unavailable')
	return { hosted: { ...hosted, source: { ...hosted.source }, registration: { ...hosted.registration } }, data }
}
