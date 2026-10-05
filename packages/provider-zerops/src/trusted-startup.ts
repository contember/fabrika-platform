import { parseInspectDataAuthorityEnrollmentInput } from '@fabrika/auth-core'
import type { InspectDataAuthorityEnrollmentInput } from '@fabrika/auth-core'
import { jsonObjectSchema, jsonValueSchema, querySchema } from '@fabrika/data-contract'
import type { JsonObject, Query } from '@fabrika/data-contract'
import { canonicalJson } from '@fabrika/data-core'
import { parseZeropsCandidateEnrollment, parseZeropsCandidateIdentity, parseZeropsCandidateKernel } from './candidate-verifier'
import type { ZeropsCandidateEnrollment, ZeropsCandidateIdentity, ZeropsCandidateKernel } from './candidate-verifier'
import { parseZeropsRuntimeRolePlacementBinding, placementIdentifier, placementObject, zeropsRuntimeRolesFromAllocation } from './runtime-placement'
import type { ZeropsRuntimeRolePlacementBinding } from './runtime-placement'

export const ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH = '.fabrika/installed-candidate.json'
export const ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES = 65_536

export interface ZeropsRuntimeVersionAssignment {
	readonly attemptId: string
	readonly placement: ZeropsRuntimeRolePlacementBinding
	readonly trustedVersionId: string
	readonly generatedVersionId: string
}

export interface ZeropsCandidateHealth {
	readonly path: string
	readonly actionId: string
	readonly input: JsonObject
	readonly query: Query
}

export interface ZeropsCompiledCandidateProbe {
	readonly inspectionInput: InspectDataAuthorityEnrollmentInput
	readonly health: ZeropsCandidateHealth
}

export interface ZeropsTrustedStartupManifest {
	readonly formatVersion: 1
	readonly attemptId: string
	readonly candidate: ZeropsCandidateIdentity
	readonly kernel: ZeropsCandidateKernel
	readonly enrollment: ZeropsCandidateEnrollment
	readonly inspection: { readonly registrationId: string; readonly input: InspectDataAuthorityEnrollmentInput }
	readonly health: ZeropsCandidateHealth
}

function refused(): never {
	throw new Error('zerops: trusted startup identity unavailable or invalid')
}

function inspectionInput(value: unknown): InspectDataAuthorityEnrollmentInput {
	const raw = placementObject(value, ['dataRegistrationId', 'publishedSource', 'target', 'source'])
	const { publishedSource, target, source } = raw
	placementObject(publishedSource, ['sourceBindingId', 'registrationSha256'])
	placementObject(target, ['appId', 'environment', 'datasetId', 'revisionId', 'actionId', 'constraintsDigest'])
	placementObject(source, ['app', 'audience'])
	const input = parseInspectDataAuthorityEnrollmentInput(raw)
	if (input === null || input.source.app !== input.target.appId || input.source.audience !== input.source.app) refused()
	return input
}

function health(value: unknown): ZeropsCandidateHealth {
	const { path, actionId, input, query } = placementObject(value, ['path', 'actionId', 'input', 'query'])
	if (typeof path !== 'string' || path.length > 2048 || !path.startsWith('/') || path.includes('*')) refused()
	const url = new URL(path, 'https://candidate.invalid')
	if (url.origin !== 'https://candidate.invalid' || url.pathname !== path || url.search || url.hash) refused()
	return { path, actionId: placementIdentifier(actionId), input: jsonObjectSchema.parse(input), query: querySchema.parse(query) }
}

export function parseZeropsCompiledCandidateProbe(value: unknown): ZeropsCompiledCandidateProbe {
	const { inspectionInput: rawInput, health: rawHealth } = placementObject(value, ['inspectionInput', 'health'])
	const input = inspectionInput(rawInput), checkedHealth = health(rawHealth)
	if (checkedHealth.actionId !== input.target.actionId) refused()
	return { inspectionInput: input, health: checkedHealth }
}

export function parseZeropsRuntimeVersionAssignment(value: unknown): ZeropsRuntimeVersionAssignment {
	const { attemptId, placement: rawPlacement, trustedVersionId: rawTrusted, generatedVersionId: rawGenerated } = placementObject(value, [
		'attemptId',
		'placement',
		'trustedVersionId',
		'generatedVersionId',
	])
	const placement = parseZeropsRuntimeRolePlacementBinding(rawPlacement), allocation = placement.allocation, request = allocation.request
	const trustedVersionId = placementIdentifier(rawTrusted), generatedVersionId = placementIdentifier(rawGenerated)
	if (
		trustedVersionId === generatedVersionId
		|| [trustedVersionId, generatedVersionId].some(id => id === allocation.trustedEmptyVersionId || id === allocation.bootstrapVersionId)
		|| placement.appId !== request.appId || placement.env !== request.env
		|| JSON.stringify(placement.repository) !== JSON.stringify(request.repository)
		|| placement.trustedProjectId !== request.trustedProjectId || placement.executionProjectId !== request.executionProjectId
		|| placement.proxyServiceId !== request.proxyServiceId || placement.iamServiceId !== request.iamServiceId
		|| placement.maxTrustedServices !== request.maxTrustedServices || placement.maxExecutionServices !== request.maxExecutionServices
		|| JSON.stringify(placement.executionServices) !== JSON.stringify(request.executionServices)
		|| JSON.stringify(placement.runtimeRoles) !== JSON.stringify(zeropsRuntimeRolesFromAllocation(allocation))
	) refused()
	return { attemptId: placementIdentifier(attemptId), placement, trustedVersionId, generatedVersionId }
}

export function parseZeropsTrustedStartupManifest(value: unknown): ZeropsTrustedStartupManifest {
	const json = jsonValueSchema.parse(value)
	if (new TextEncoder().encode(canonicalJson(json)).byteLength > ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES) refused()
	const {
		formatVersion,
		attemptId,
		candidate: rawCandidate,
		kernel: rawKernel,
		enrollment: rawEnrollment,
		inspection: rawInspection,
		health: rawHealth,
	} = placementObject(json, [
		'formatVersion',
		'attemptId',
		'candidate',
		'kernel',
		'enrollment',
		'inspection',
		'health',
	])
	if (formatVersion !== 1) refused()
	const candidate = parseZeropsCandidateIdentity(rawCandidate), kernel = parseZeropsCandidateKernel(rawKernel)
	const enrollment = parseZeropsCandidateEnrollment(rawEnrollment)
	const { registrationId, input: rawInput } = placementObject(rawInspection, ['registrationId', 'input'])
	const input = inspectionInput(rawInput), checkedHealth = health(rawHealth), target = input.target
	if (
		candidate.appId !== enrollment.appId || candidate.env !== enrollment.env
		|| candidate.trustedVersionId === candidate.generatedVersionId
		|| (candidate.sourceIdentity.kind === 'preview' && candidate.sourceIdentity.revisionId !== kernel.revisionId)
		|| kernel.datasetId !== enrollment.datasetId || kernel.revisionId !== enrollment.revisionId
		|| kernel.definitionDigest !== enrollment.actionModelDigest
		|| input.dataRegistrationId !== enrollment.registrationId || target.appId !== candidate.appId || target.environment !== candidate.env
		|| target.datasetId !== kernel.datasetId || target.revisionId !== kernel.revisionId || target.constraintsDigest !== enrollment.constraintsDigest
		|| target.actionId !== enrollment.actionId || checkedHealth.actionId !== enrollment.actionId
	) refused()
	const result: ZeropsTrustedStartupManifest = {
		formatVersion: 1,
		attemptId: placementIdentifier(attemptId),
		candidate,
		kernel,
		enrollment,
		inspection: { registrationId: placementIdentifier(registrationId), input },
		health: checkedHealth,
	}
	if (new TextEncoder().encode(canonicalJson(jsonValueSchema.parse(result))).byteLength > ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES) refused()
	return result
}

export function decodeZeropsTrustedStartupManifest(text: string): ZeropsTrustedStartupManifest {
	if (new TextEncoder().encode(text).byteLength > ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES) refused()
	return parseZeropsTrustedStartupManifest(JSON.parse(text))
}
