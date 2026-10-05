import type { DeliveryRegistrationIdentityDto, DeliverySourceBindingDto, DeliveryTrustedSourceBundleDto } from '@fabrika/control-contract'
import { sourceRevisionCompilerArtifacts } from '@fabrika/source-zerops/revision-binding'
import { z } from 'zod'
import { fail } from './api/domain'
import type { ControlRepositories } from './db'
import type { StoredDeliveryPublication } from './db/delivery-workflow'

const storedReferenceSchema = z.object({ revisionId: z.string().min(1), revisionDigest: z.string().regex(/^[a-f0-9]{64}$/) })

export async function requireStoredRevisionSourcePublication(repositories: ControlRepositories, stored: StoredDeliveryPublication): Promise<void> {
	const reference = storedReferenceSchema.parse(JSON.parse(stored.inputJson))
	await requireRevisionSourcePublication(
		repositories,
		reference,
		stored.intent.publication.source,
		stored.intent.publication.registration,
		stored.bundle,
	)
}

/** A static template identifies the trusted revision-provisioning binding, not an admissible publication ref. */
export async function requireRevisionSourcePublication(
	repositories: ControlRepositories,
	reference: { revisionId: string; revisionDigest: string },
	source: DeliverySourceBindingDto,
	registration: DeliveryRegistrationIdentityDto,
	bundle?: DeliveryTrustedSourceBundleDto,
): Promise<void> {
	const hosted = await repositories.delivery.getHostedBinding(registration.appId, registration.env)
	if (hosted === null || hosted.source.ref !== 'refs/heads/fabrika/template') return
	const receipt = await repositories.revisionSources.accepted(hosted.bindingId, reference.revisionId)
	if (
		receipt === null || receipt.compilation.input.revisionDigest !== reference.revisionDigest
		|| JSON.stringify(receipt.source.source) !== JSON.stringify(source) || JSON.stringify(receipt.source.registration) !== JSON.stringify(registration)
	) fail(409, 'publication requires connected IAM and Source revision enrollment')
	const iam = await repositories.delivery.revisions.accepted(hosted.bindingId, reference.revisionId)
	if (iam === null || JSON.stringify(iam) !== JSON.stringify(receipt.iam)) fail(409, 'publication IAM receipt identity changed')
	if (bundle !== undefined) {
		const artifacts = sourceRevisionCompilerArtifacts(bundle)
		if (
			JSON.stringify(artifacts.modelPaths) !== JSON.stringify(receipt.source.modelPaths)
			|| artifacts.compiledFilesSha256 !== receipt.source.compiledFilesSha256
			|| artifacts.trustedSourceBundleSha256 !== receipt.source.trustedSourceBundleSha256
		) fail(409, 'publication compiler output differs from enrolled Source evidence')
	}
}
