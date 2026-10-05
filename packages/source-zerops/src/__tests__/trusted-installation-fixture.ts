import type { SqlDatabase } from '@fabrika/platform'
import { planZeropsRuntimePlacement, zeropsRuntimePlacementSourceIdentity } from '@fabrika/provider-zerops'
import type { ZeropsRuntimePlacementState, ZeropsRuntimeRolePlacementBinding, ZeropsRuntimeUploadInput } from '@fabrika/provider-zerops'
import { parseZeropsRuntimeVersionAssignment } from '@fabrika/provider-zerops/trusted-startup'
import type { ZeropsRuntimeVersionAssignment } from '@fabrika/provider-zerops/trusted-startup'
import { afterEach } from 'bun:test'
import { RuntimePlacementRepository } from '../../../control/src/db/runtime-placement'
import { compileDefinitionInstall } from '../../../data-core/src/sql-schema'
import { createZeropsTrustedInstallationPort, type ZeropsTrustedInstallationPort } from '../trusted-installation'
import { fixture as probeFixture } from './candidate-verifier.test'
import { SourceTestDatabase } from './mutation-database'
import type { preparedFixture } from './prepared-artifact.test'

const close: (() => void)[] = []
afterEach(() => {
	for (const dispose of close.splice(0)) dispose()
})

export interface TrustedInstallationFixture {
	readonly port: ZeropsTrustedInstallationPort
	readonly input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }
	readonly state: ZeropsRuntimePlacementState
	readonly probe: Awaited<ReturnType<typeof probeFixture>>
	readonly assignment: ZeropsRuntimeVersionAssignment
	counts(): { readonly assignmentReads: number; readonly inspectionReads: number }
}

export async function trustedInstallationFixture(h: Awaited<ReturnType<typeof preparedFixture>>, options: {
	readonly database?: SqlDatabase
	readonly placement?: ZeropsRuntimeRolePlacementBinding
} = {}): Promise<TrustedInstallationFixture> {
	const signal = new AbortController().signal
	const receipt = await h.port.prepare(h.request, signal)
	const preparedBinding = await h.port.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, signal)
	const binding = options.placement ?? preparedBinding
	const manifest = await h.port.resolveManifest(receipt.sourceIdentity, h.request.allocationSha256, signal)
	const plan = planZeropsRuntimePlacement(manifest, binding)
	const repository = new RuntimePlacementRepository(h.allocationCustody.controlDatabase)
	const identity = JSON.stringify({ bindingId: h.h.registration.binding.id, plan })
	const scopes = [`repository:${plan.repository.owner}/${plan.repository.name}`, `app:${plan.appId}/${plan.env}`]
	const attemptId = crypto.randomUUID()
	await repository.claim(attemptId, identity, scopes)
	await repository.beforeMutation(attemptId, identity, 'create-version:generated')
	const generated = await h.allocationCustody.native.api.createAppVersion({
		serviceId: binding.allocation.generatedServiceId,
		name: plan.runtimeRoles.revisionId,
		signal,
	})
	await repository.beforeMutation(attemptId, identity, 'create-version:trusted')
	const trusted = await h.allocationCustody.native.api.createAppVersion({
		serviceId: binding.allocation.trustedServiceId,
		name: plan.runtimeRoles.revisionId,
		signal,
	})
	const state: ZeropsRuntimePlacementState = {
		attemptId,
		trustedProjectId: binding.trustedProjectId,
		executionProjectId: binding.executionProjectId,
		trustedServiceId: binding.allocation.trustedServiceId,
		postgresServiceId: binding.allocation.postgresServiceId,
		generatedServiceId: binding.allocation.generatedServiceId,
		trustedVersionId: trusted.id,
		generatedVersionId: generated.id,
		processIds: [],
		userDataProcesses: [],
	}
	await repository.beforeMutation(attemptId, identity, 'upload:trusted')
	const assignment = parseZeropsRuntimeVersionAssignment({
		attemptId,
		placement: binding,
		trustedVersionId: state.trustedVersionId,
		generatedVersionId: state.generatedVersionId,
	})
	await repository.reserveVersionAssignment(attemptId, identity, JSON.stringify(assignment))
	const kernel = {
		datasetId: h.evidence.data.datasetId,
		revisionId: h.request.revisionId,
		generation: h.evidence.data.generation,
		executionFence: h.evidence.data.executionFence,
		definitionDigest: h.evidence.data.definitionSha256,
	}
	const authorityInspection = await h.port.resolveAuthorityInspection(receipt.sourceIdentity, h.request.allocationSha256, signal)
	let dataDatabase = options.database
	if (dataDatabase === undefined) {
		const database = new SourceTestDatabase()
		close.push(() => database.sqlite.close())
		const installed = await compileDefinitionInstall({
			definition: h.h.definition,
			dialect: 'sqlite',
			datasetId: kernel.datasetId,
			revisionId: kernel.revisionId,
			generation: kernel.generation,
			executionFence: kernel.executionFence,
		})
		await database.batch(installed.statements.map(statement => database.prepare(statement.text).bind(...statement.values)))
		dataDatabase = database
	}
	const probe = await probeFixture({
		placement: preparedBinding,
		plan: planZeropsRuntimePlacement(manifest, preparedBinding),
		definition: h.h.definition,
		kernel,
		state,
		authorityInspection,
		database: dataDatabase,
	})
	let assignmentReads = 0, inspectionReads = 0
	const port = createZeropsTrustedInstallationPort({
		store: h.store,
		uploadFetch: h.uploadFetch,
		async resolveVersionAssignment(input, readSignal) {
			assignmentReads++
			const allocation = await h.allocationCustody.allocations.read({
				bindingId: h.h.registration.binding.id,
				operationId: h.request.allocationId,
				revisionId: h.request.revisionId,
				revisionDigest: h.request.revisionDigest,
			}, readSignal)
			if (JSON.stringify(allocation) !== JSON.stringify(h.allocation)) throw new Error('Original allocation changed')
			return parseZeropsRuntimeVersionAssignment(JSON.parse(await repository.readVersionAssignment(input.state.attemptId, identity, scopes)))
		},
		async resolveInspection() {
			inspectionReads++
			return { registrationId: 'candidate-inspector', enrollment: await probe.inspectEnrollment() }
		},
	})
	h.setTrustedInstallation(port)
	const input = {
		plan,
		state,
		role: 'trusted',
		source: { runId: crypto.randomUUID(), repository: binding.repository, sourceIdentity: zeropsRuntimePlacementSourceIdentity(binding) },
		appVersionId: state.trustedVersionId,
		descriptorSha256: plan.sourceDescriptorSha256,
		uploadUrl: trusted.uploadUrl,
		signal,
	} satisfies Parameters<typeof h.port.upload>[0]
	return { port, input, state, probe, assignment, counts: () => ({ assignmentReads, inspectionReads }) }
}
