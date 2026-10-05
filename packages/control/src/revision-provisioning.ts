import {
	type DataAuthorityProvisioningCaller,
	type EnrollDataAuthorityTargetInput,
	type IamDataAuthorityProvisioningRpc,
	type KeyGrant,
	parseDataAuthorityProvisioningCaller,
	parseEnrollDataAuthorityInspectionTargetInput,
	parseEnrollDataAuthorityInspectionTargetResult,
	parseEnrollDataAuthorityTargetInput,
	parseEnrollDataAuthorityTargetResult,
	parseEnrollmentPermissions,
} from '@fabrika/auth-core'
import { parseDeliveryRegistrationIdentity, parseDeliverySourceBinding, parseDeliveryTrustedSourceBundle } from '@fabrika/control-contract'
import { canonicalJson } from '@fabrika/data-core'
import { z } from 'zod'
import { fail } from './api/domain'
import type { ControlRepositories } from './db'
import { deliveryRegistrationIdentity } from './delivery-registration'
import { assertDeliveryRevisionReference, deliveryEvidenceSha256, deliveryRevisionEvidenceSchema } from './delivery-revision-evidence'
import { enrollTrustedHostedDeliveryBinding, parseHostedDeliveryBinding, parseHostedDeliveryBindingsConfig } from './hosted-delivery-binding'
import { uuidv7 } from './uuid'

const identifier = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
function canonicalPermissions(permissions: readonly KeyGrant[]) {
	return permissions.map(permission => ({ action: permission.action, scope: permission.scope == null ? null : { ...permission.scope } }))
		.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)))
}
const permissionsSchema = z.unknown().transform(value => {
	const permissions = parseEnrollmentPermissions(value)
	if (permissions === null) fail(400, 'invalid revision enrollment permissions')
	return canonicalPermissions(permissions)
}).refine(permissions => new Set(permissions.map(canonicalJson)).size === permissions.length, 'duplicate permissions')

const operatorBindingSchema = z.object({
	bindingId: identifier,
	sourceBindingId: identifier,
	dataRegistrationId: identifier,
	constraintsDigest: digest,
	permissions: permissionsSchema,
	inspectionReaders: z.array(
		z.object({
			inspectionRegistrationId: identifier,
			source: z.object({ app: identifier, audience: z.string().min(1).max(2048).refine(value => !value.includes('*')) }).strict(),
		}).strict(),
	).min(1).max(16).optional().transform(readers => {
		if (readers === undefined) return undefined
		if (new Set(readers.map(canonicalJson)).size !== readers.length) fail(400, 'duplicate revision inspection reader')
		return readers.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)))
	}),
}).strict()

export function parseRevisionProvisioningConfig(raw: string | undefined) {
	if (raw === undefined) return []
	if (new TextEncoder().encode(raw).byteLength > 65536) fail(400, 'revision enrollment configuration exceeds byte limit')
	const value: unknown = JSON.parse(raw)
	const bindings = z.array(operatorBindingSchema).max(256).parse(value)
	if (new Set(bindings.map(binding => binding.bindingId)).size !== bindings.length) fail(400, 'duplicate revision enrollment binding')
	return bindings
}

export const revisionEnrollmentInputSchema = z.object({
	bindingId: identifier,
	revisionId: z.string().uuid(),
	revisionDigest: digest,
	datasetId: z.string().uuid(),
	modelDigest: digest,
	revision: deliveryRevisionEvidenceSchema,
}).strict()
export type RevisionEnrollmentInput = z.input<typeof revisionEnrollmentInputSchema>

const targetInputSchema = z.unknown().transform(value => {
	const input = parseEnrollDataAuthorityTargetInput(value)
	if (input === null) fail(409, 'invalid stored revision enrollment target')
	return input
})

const inspectionTargetSchema = z.unknown().transform(value => {
	const input = parseEnrollDataAuthorityInspectionTargetInput(value)
	if (input === null) fail(409, 'invalid stored revision inspection target')
	return input
})

export const revisionEnrollmentReceiptSchema = z.object({
	version: z.literal(1),
	receiptId: z.string().uuid(),
	bindingId: identifier,
	sourceBindingId: identifier,
	dataRegistrationId: identifier,
	provisioningRegistrationId: identifier,
	configurationSha256: digest,
	registration: z.unknown().transform(parseDeliveryRegistrationIdentity),
	source: z.unknown().transform(parseDeliverySourceBinding),
	revisionId: z.string().uuid(),
	revisionDigest: digest,
	datasetId: z.string().uuid(),
	modelDigest: digest,
	constraintsDigest: digest,
	targets: z.array(targetInputSchema).min(1).max(64),
	inspectionTargets: z.array(inspectionTargetSchema).min(1).max(1024).optional(),
}).strict().superRefine((receipt, context) => {
	const actionIds = new Set<string>()
	for (const entry of receipt.targets) {
		const target = entry.target
		if (
			target.appId !== receipt.registration.appId || target.environment !== receipt.registration.env
			|| target.datasetId !== receipt.datasetId || target.revisionId !== receipt.revisionId || target.constraintsDigest !== receipt.constraintsDigest
			|| entry.dataRegistrationId !== receipt.dataRegistrationId || entry.publishedSource.sourceBindingId !== receipt.sourceBindingId
			|| entry.publishedSource.registrationSha256 !== receipt.registration.sha256
			|| entry.metadata?.actionModelDigest !== receipt.modelDigest
			|| entry.requestId !== `control-revision:${receipt.receiptId}:${target.actionId}` || actionIds.has(target.actionId)
			|| receipt.source.provider !== receipt.registration.provider
		) context.addIssue({ code: 'custom', message: 'revision enrollment receipt identity changed' })
		actionIds.add(target.actionId)
	}
	const inspectionIds = new Set<string>()
	for (const inspection of receipt.inspectionTargets ?? []) {
		const { exactInput } = inspection
		const target = receipt.targets.find(entry => entry.target.actionId === exactInput.target.actionId)
		if (
			target === undefined || canonicalJson({ ...exactInput.target }) !== canonicalJson({ ...target.target })
			|| canonicalJson({ ...exactInput.publishedSource }) !== canonicalJson({ ...target.publishedSource })
			|| exactInput.dataRegistrationId !== receipt.dataRegistrationId || inspectionIds.has(inspection.requestId)
			|| !inspection.requestId.startsWith(`control-inspection:${receipt.receiptId}:${exactInput.target.actionId}:`)
		) {
			context.addIssue({ code: 'custom', message: 'revision inspection receipt identity changed' })
		}
		inspectionIds.add(inspection.requestId)
	}
})

export type RevisionEnrollmentReceipt = z.infer<typeof revisionEnrollmentReceiptSchema>

export const revisionEnrollmentIdentitySchema = z.object({
	input: revisionEnrollmentInputSchema,
	configuration: z.object({ hosted: z.unknown().transform(parseHostedDeliveryBinding), data: operatorBindingSchema }).strict(),
	configurationSha256: digest,
	provisioningRegistrationId: identifier,
}).strict()
export type RevisionEnrollmentIdentity = z.infer<typeof revisionEnrollmentIdentitySchema>

export async function assertRevisionEnrollmentIdentity(identity: RevisionEnrollmentIdentity): Promise<void> {
	const { input, configuration } = identity
	await assertDeliveryRevisionReference(input.revision, input)
	if (
		input.revision.definition === undefined || await deliveryEvidenceSha256(canonicalJson(input.revision.definition)) !== input.modelDigest
		|| configuration.hosted.bindingId !== input.bindingId || configuration.data.bindingId !== input.bindingId
		|| await deliveryEvidenceSha256(canonicalJson({
				hosted: { ...configuration.hosted, source: { ...configuration.hosted.source }, registration: { ...configuration.hosted.registration } },
				data: configuration.data,
			})) !== identity.configurationSha256
	) fail(409, 'revision enrollment identity changed')
}

export function deriveRevisionEnrollmentReceipt(identity: RevisionEnrollmentIdentity, receiptId: string): RevisionEnrollmentReceipt {
	const { input, configuration: { hosted, data }, configurationSha256, provisioningRegistrationId } = identity
	const definition = input.revision.definition
	if (definition === undefined) fail(409, 'revision enrollment definition missing')
	const targets: EnrollDataAuthorityTargetInput[] = [...definition.actions].sort((left, right) => left.id.localeCompare(right.id)).map(action => {
		const permissions = data.permissions.filter(permission => permission.action === action.permission)
		if (permissions.length === 0) fail(403, 'revision action is outside the operator permission ceiling')
		return {
			requestId: `control-revision:${receiptId}:${action.id}`,
			dataRegistrationId: data.dataRegistrationId,
			publishedSource: { sourceBindingId: data.sourceBindingId, registrationSha256: hosted.registration.sha256 },
			target: {
				appId: hosted.registration.appId,
				environment: hosted.registration.env,
				datasetId: input.datasetId,
				revisionId: input.revisionId,
				actionId: action.id,
				constraintsDigest: data.constraintsDigest,
			},
			permissions,
			metadata: { actionModelDigest: input.modelDigest },
		}
	})
	return revisionEnrollmentReceiptSchema.parse({
		version: 1,
		receiptId,
		bindingId: input.bindingId,
		sourceBindingId: data.sourceBindingId,
		dataRegistrationId: data.dataRegistrationId,
		provisioningRegistrationId,
		configurationSha256,
		registration: hosted.registration,
		source: hosted.source,
		revisionId: input.revisionId,
		revisionDigest: input.revisionDigest,
		datasetId: input.datasetId,
		modelDigest: input.modelDigest,
		constraintsDigest: data.constraintsDigest,
		targets,
		...(data.inspectionReaders === undefined ? {} : {
			inspectionTargets: targets.flatMap(entry =>
				data.inspectionReaders?.map((reader, index) => ({
					requestId: `control-inspection:${receiptId}:${entry.target.actionId}:${index}`,
					inspectionRegistrationId: reader.inspectionRegistrationId,
					exactInput: {
						dataRegistrationId: entry.dataRegistrationId,
						publishedSource: entry.publishedSource,
						target: entry.target,
						source: reader.source,
					},
				})) ?? []
			),
		}),
	})
}

export interface RevisionProvisioningOptions {
	readonly repositories: ControlRepositories
	readonly iam: Pick<IamDataAuthorityProvisioningRpc, 'enrollTarget' | 'enrollInspectionTarget'>
	readonly caller: DataAuthorityProvisioningCaller
	readonly hostedBindings: () => string | undefined
	readonly dataBindings: () => string | undefined
}

/** Only trusted provisioning code supplies compiler evidence; this API never accepts a model's identity assertion. */
export function createRevisionProvisioner(options: RevisionProvisioningOptions) {
	return {
		async enrollRevision(raw: unknown, expectedConfigurationSha256?: string): Promise<RevisionEnrollmentReceipt> {
			const input = revisionEnrollmentInputSchema.parse(raw)
			await assertDeliveryRevisionReference(input.revision, input)
			const definition = input.revision.definition
			if (definition === undefined || definition.actions.length === 0) fail(409, 'revision enrollment requires a definition with actions')
			if (await deliveryEvidenceSha256(canonicalJson(definition)) !== input.modelDigest) fail(409, 'revision model digest changed')
			const caller = parseDataAuthorityProvisioningCaller(options.caller)
			if (caller === null || caller.secret.length < 32) fail(503, 'revision provisioner credential unavailable')
			const configured = resolveConfiguration(options, input.bindingId)
			const configurationSha256 = await deliveryEvidenceSha256(canonicalJson(configured))
			if (expectedConfigurationSha256 !== undefined && configurationSha256 !== expectedConfigurationSha256) {
				fail(409, 'revision enrollment configuration differs from compiler reservation')
			}
			const hosted = await enrollTrustedHostedDeliveryBinding(options.repositories, configured.hosted)
			parseDeliveryTrustedSourceBundle({
				version: 1,
				bundleId: input.revisionId,
				source: hosted.source,
				registration: hosted.registration,
				modelPaths: [],
				compiledFiles: input.revision.files,
				sha256: '0'.repeat(64),
			})
			const fence = await options.repositories.delivery.workflow.captureRegistryFence(hosted.registration.appId, hosted.registration.env)
			if (
				canonicalJson({ ...await deliveryRegistrationIdentity(options.repositories, hosted.registration.appId, hosted.registration.env) })
					!== canonicalJson({ ...hosted.registration })
			) {
				fail(409, 'revision delivery registration changed')
			}
			const enrollmentIdentity = { input, configuration: configured, configurationSha256, provisioningRegistrationId: caller.registrationId }
			const receipt = deriveRevisionEnrollmentReceipt(enrollmentIdentity, uuidv7())
			const identity = canonicalJson({
				input: { ...input, revision: { ...input.revision, definition } },
				configuration: configured,
				configurationSha256,
				provisioningRegistrationId: caller.registrationId,
			})
			const stored = await options.repositories.delivery.revisions.reserve(receipt, identity, fence)
			for (const target of stored.targets) {
				const result = parseEnrollDataAuthorityTargetResult(
					await options.iam.enrollTarget(caller, target).catch(() => fail(503, 'IAM revision enrollment unavailable')),
				)
				if (result === null) fail(503, 'invalid IAM revision enrollment response')
				if (!result.ok) fail(result.code === 'unavailable' ? 503 : 403, 'IAM revision enrollment refused')
				const permissions = permissionsSchema.safeParse(result.permissions)
				if (
					!permissions.success || canonicalJson({ ...result.target }) !== canonicalJson({ ...target.target })
					|| canonicalJson(permissions.data) !== canonicalJson(canonicalPermissions(target.permissions))
					|| result.metadata?.actionModelDigest !== target.metadata?.actionModelDigest
				) {
					fail(409, 'IAM revision enrollment output changed')
				}
			}
			for (const inspection of stored.inspectionTargets ?? []) {
				const result = parseEnrollDataAuthorityInspectionTargetResult(
					await options.iam.enrollInspectionTarget(caller, inspection).catch(() => fail(503, 'IAM revision inspection enrollment unavailable')),
				)
				if (result === null) fail(503, 'invalid IAM revision inspection enrollment response')
				if (!result.ok) fail(result.code === 'unavailable' ? 503 : result.code === 'conflict' ? 409 : 403, 'IAM revision inspection enrollment refused')
				const { exactInput } = inspection, { enrollment } = result
				if (
					enrollment.registrationId !== exactInput.dataRegistrationId || enrollment.appId !== exactInput.target.appId
					|| enrollment.env !== exactInput.target.environment || enrollment.datasetId !== exactInput.target.datasetId
					|| enrollment.revisionId !== exactInput.target.revisionId || enrollment.actionId !== exactInput.target.actionId
					|| enrollment.constraintsDigest !== exactInput.target.constraintsDigest || enrollment.actionModelDigest !== stored.modelDigest
					|| canonicalJson(enrollment.source) !== canonicalJson(exactInput.source)
					|| canonicalJson({ ...enrollment.publishedSource }) !== canonicalJson({ ...exactInput.publishedSource })
				) {
					fail(409, 'IAM revision inspection enrollment output changed')
				}
			}
			if (await deliveryEvidenceSha256(canonicalJson(resolveConfiguration(options, input.bindingId))) !== configurationSha256) {
				fail(409, 'revision enrollment operator configuration changed')
			}
			await options.repositories.delivery.revisions.accept(stored, identity, fence)
			return stored
		},
	}
}

function resolveConfiguration(options: RevisionProvisioningOptions, bindingId: string) {
	const hosted = parseHostedDeliveryBindingsConfig(options.hostedBindings()).find(binding => binding.bindingId === bindingId)
	const data = parseRevisionProvisioningConfig(options.dataBindings()).find(binding => binding.bindingId === bindingId)
	if (hosted === undefined || data === undefined) fail(403, 'revision enrollment operator binding unavailable')
	return { hosted: { ...hosted, registration: { ...hosted.registration }, source: { ...hosted.source } }, data }
}
