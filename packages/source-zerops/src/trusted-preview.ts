import type { SqlDatabase } from '@fabrika/platform'
import {
	parseZeropsRuntimePlacementBinding,
	parseZeropsRuntimeRoleSourceIdentity,
	zeropsRuntimePlacementSourceIdentity,
} from '@fabrika/provider-zerops'
import type {
	FabrikaManifest,
	ZeropsRuntimePlacementBinding,
	ZeropsRuntimePlacementOptions,
	ZeropsRuntimePlacementPlan,
	ZeropsRuntimeRolePlacementBinding,
	ZeropsRuntimeRoleSourceIdentity,
	ZeropsRuntimeUploadInput,
	ZeropsRuntimeUploadReceipt,
	ZeropsSourcePrivateBindingV2,
} from '@fabrika/provider-zerops'
import { createHash } from 'node:crypto'
import { mutationIdentifier, mutationObject } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import type { RepositorySource } from './repository'
import { gzipStream, validateUploadUrl } from './service'
import type { SourceUploadFetch } from './service'
import { safeRepositoryPath, SOURCE_DESCRIPTOR_PATH, SOURCE_SUBMODULE_MARKER } from './tar'

export interface ZeropsTrustedPreviewRegistration {
	readonly placement: ZeropsRuntimePlacementBinding
	readonly schema: FabrikaManifest['app']['schema']
	readonly datasetId: string
	readonly generation: string
	readonly executionFence: number
	readonly definitionSha256: string
	readonly migration: { readonly path: string; readonly contents: string; readonly sha256: string }
	readonly files: {
		readonly trusted: readonly { readonly path: string; readonly sha256: string }[]
		readonly generated: readonly { readonly path: string; readonly sha256: string }[]
	}
	readonly githubInstallationId?: number
	readonly privateSourceBinding?: ZeropsSourcePrivateBindingV2
}

export async function installZeropsRegisteredData(
	registration: ZeropsRegisteredData,
	input: Parameters<ZeropsRuntimePlacementOptions['installData']>[0],
	openDatabase: ZeropsTrustedPreviewOptions['openDatabase'],
): Promise<ZeropsPreparedDataInstallReceipt> {
	const placement = registration.placement, allocation = placement.allocation
	assertZeropsRegisteredDataPlacement(registration, input.state)
	if (
		JSON.stringify(input.schema) !== JSON.stringify(registration.schema)
		|| !UUID.test(registration.datasetId) || !SHA256.test(registration.generation) || !SHA256.test(registration.definitionSha256)
		|| !Number.isSafeInteger(registration.executionFence) || registration.executionFence < 1 || registration.executionFence > 2147483647
		|| sha256(registration.migration.contents) !== registration.migration.sha256 || Buffer.byteLength(registration.migration.contents) > 256 * 1024
	) refuse()
	input.signal.throwIfAborted()
	const connection = await openDatabase({ projectId: placement.trustedProjectId, serviceId: allocation.postgresServiceId, signal: input.signal })
		.catch(() => {
			throw new SourceMutationError('unavailable')
		})
	try {
		if (connection.projectId !== placement.trustedProjectId || connection.serviceId !== allocation.postgresServiceId) refuse()
		input.signal.throwIfAborted()
		const db = connection.database, evidence = installEvidence(registration)
		// Installation and its identity assertion share one transaction; lost completion is never retried here.
		await db.batch([
			db.prepare(registration.migration.contents),
			db.prepare(RECEIPT_DDL),
			db.prepare(`INSERT INTO ${RECEIPT_TABLE} (dataset_id, evidence_json) VALUES (?, ?)`).bind(registration.datasetId, evidence),
			db.prepare(`INSERT INTO data_assertions (token, conflict_ok) SELECT ?, CASE WHEN
				(SELECT COUNT(*) FROM data_dataset_state) = 1 AND (SELECT COUNT(*) FROM data_definitions) = 1 AND EXISTS (
				SELECT 1 FROM data_dataset_state s JOIN data_definitions d ON d.dataset_id = s.dataset_id
				WHERE s.dataset_id = ? AND s.active_revision = ? AND s.generation = ? AND s.execution_fence = ?
				AND d.revision_id = s.active_revision AND d.generation = s.generation AND d.definition_digest = ?
				) THEN 1 ELSE 0 END`).bind(
				input.state.attemptId,
				registration.datasetId,
				input.plan.runtimeRoles.revisionId,
				registration.generation,
				registration.executionFence,
				registration.definitionSha256,
			),
			db.prepare('DELETE FROM data_assertions WHERE token = ?').bind(input.state.attemptId),
		])
		input.signal.throwIfAborted()
		const row = await db.prepare(`SELECT evidence_json FROM ${RECEIPT_TABLE} WHERE dataset_id = ?`).bind(registration.datasetId).first<unknown>()
		if (typeof row !== 'object' || row === null || !('evidence_json' in row) || row.evidence_json !== evidence) {
			throw new SourceMutationError('outcome-unknown')
		}
		return {
			state: 'installed',
			appId: input.plan.appId,
			env: input.plan.env,
			revisionId: input.plan.runtimeRoles.revisionId,
			datasetId: registration.datasetId,
			generation: registration.generation,
			executionFence: registration.executionFence,
			postgresServiceId: allocation.postgresServiceId,
			sourceIdentity: input.plan.sourceIdentity,
			sourceDescriptorSha256: input.plan.sourceDescriptorSha256,
			definitionSha256: registration.definitionSha256,
			migrationSha256: registration.migration.sha256,
			evidenceSha256: sha256(evidence),
		}
	} catch {
		throw new SourceMutationError('outcome-unknown')
	} finally {
		await connection.close().catch(() => {
			throw new SourceMutationError('outcome-unknown')
		})
	}
}

export function assertZeropsRegisteredDataPlacement(
	registration: ZeropsRegisteredData,
	state: Parameters<ZeropsRuntimePlacementOptions['installData']>[0]['state'],
): void {
	const placement = registration.placement, allocation = placement.allocation
	if (
		state.postgresServiceId !== allocation.postgresServiceId || state.trustedServiceId !== allocation.trustedServiceId
		|| state.generatedServiceId !== allocation.generatedServiceId || state.trustedProjectId !== placement.trustedProjectId
		|| state.executionProjectId !== placement.executionProjectId
	) refuse()
}

export async function inspectZeropsRegisteredData(
	registration: ZeropsRegisteredData,
	signal: AbortSignal,
	openDatabase: ZeropsTrustedPreviewOptions['openDatabase'],
): Promise<ZeropsPreparedDataInstallReceipt> {
	const placement = registration.placement, allocation = placement.allocation, evidence = installEvidence(registration)
	signal.throwIfAborted()
	const connection = await openDatabase({ projectId: placement.trustedProjectId, serviceId: allocation.postgresServiceId, signal })
	try {
		if (connection.projectId !== placement.trustedProjectId || connection.serviceId !== allocation.postgresServiceId) refuse()
		const row = await connection.database.prepare(`SELECT r.evidence_json FROM ${RECEIPT_TABLE} r
			JOIN data_dataset_state s ON s.dataset_id = r.dataset_id JOIN data_definitions d ON d.dataset_id = s.dataset_id
			WHERE r.dataset_id = ? AND s.active_revision = ? AND s.generation = ? AND s.execution_fence = ?
			AND d.revision_id = s.active_revision AND d.generation = s.generation AND d.definition_digest = ?
			AND (SELECT COUNT(*) FROM data_dataset_state) = 1 AND (SELECT COUNT(*) FROM data_definitions) = 1`)
			.bind(
				registration.datasetId,
				placement.runtimeRoles.revisionId,
				registration.generation,
				registration.executionFence,
				registration.definitionSha256,
			).first<unknown>()
		const raw = mutationObject(row, ['evidence_json'])
		if (raw['evidence_json'] !== evidence) throw new SourceMutationError('conflict')
		signal.throwIfAborted()
		return {
			state: 'installed',
			appId: placement.appId,
			env: placement.env,
			revisionId: placement.runtimeRoles.revisionId,
			datasetId: registration.datasetId,
			generation: registration.generation,
			executionFence: registration.executionFence,
			postgresServiceId: allocation.postgresServiceId,
			sourceIdentity: zeropsRuntimePlacementSourceIdentity(placement),
			sourceDescriptorSha256: placement.sourceDescriptorSha256,
			definitionSha256: registration.definitionSha256,
			migrationSha256: registration.migration.sha256,
			evidenceSha256: sha256(evidence),
		}
	} catch (error) {
		throw error instanceof SourceMutationError ? error : new SourceMutationError('unavailable')
	} finally {
		await connection.close()
	}
}

export interface ZeropsTrustedPreviewOptions {
	/** Resolves immutable compiler evidence from private custody, never from request metadata. */
	readonly resolveRegistration: (plan: ZeropsRuntimePlacementPlan) => Promise<ZeropsTrustedPreviewRegistration>
	/** The backend SQL-install bridge opens the exact allocated PostgreSQL service. */
	readonly openDatabase: (input: {
		readonly projectId: string
		readonly serviceId: string
		readonly signal: AbortSignal
	}) => Promise<{
		readonly projectId: string
		readonly serviceId: string
		readonly database: SqlDatabase
		close(): Promise<void>
	}>
	readonly repository: RepositorySource
	readonly uploadFetch?: SourceUploadFetch
}

export interface ZeropsTrustedPreviewInstallReceipt {
	readonly state: 'installed'
	readonly appId: string
	readonly env: string
	readonly revisionId: string
	readonly datasetId: string
	readonly generation: string
	readonly executionFence: number
	readonly postgresServiceId: string
	readonly commitSha: string
	readonly sourceDescriptorSha256: string
	readonly definitionSha256: string
	readonly migrationSha256: string
	readonly evidenceSha256: string
}

export interface ZeropsRegisteredData extends Omit<ZeropsTrustedPreviewRegistration, 'placement'> {
	readonly placement: ZeropsRuntimeRolePlacementBinding
}

export interface ZeropsPreparedDataInstallReceipt extends Omit<ZeropsTrustedPreviewInstallReceipt, 'commitSha'> {
	readonly sourceIdentity: ZeropsRuntimeRoleSourceIdentity
}

export function parseZeropsPreparedDataInstallReceipt(value: unknown): ZeropsPreparedDataInstallReceipt {
	const raw = mutationObject(value, [
		'state',
		'appId',
		'env',
		'revisionId',
		'datasetId',
		'generation',
		'executionFence',
		'postgresServiceId',
		'sourceIdentity',
		'sourceDescriptorSha256',
		'definitionSha256',
		'migrationSha256',
		'evidenceSha256',
	])
	const executionFence = raw['executionFence']
	if (
		raw['state'] !== 'installed' || typeof executionFence !== 'number' || !Number.isSafeInteger(executionFence) || executionFence < 1
		|| executionFence > 2147483647
	) refuse()
	const digest = (value: unknown) => {
		if (typeof value !== 'string' || !SHA256.test(value)) refuse()
		return value
	}
	return {
		state: 'installed',
		appId: mutationIdentifier(raw['appId']),
		env: mutationIdentifier(raw['env']),
		revisionId: mutationIdentifier(raw['revisionId']),
		datasetId: mutationIdentifier(raw['datasetId']),
		generation: digest(raw['generation']),
		executionFence,
		postgresServiceId: mutationIdentifier(raw['postgresServiceId']),
		sourceIdentity: parseZeropsRuntimeRoleSourceIdentity(raw['sourceIdentity']),
		sourceDescriptorSha256: digest(raw['sourceDescriptorSha256']),
		definitionSha256: digest(raw['definitionSha256']),
		migrationSha256: digest(raw['migrationSha256']),
		evidenceSha256: digest(raw['evidenceSha256']),
	}
}

export interface ZeropsTrustedPreviewCollaborators {
	readonly installData: (input: Parameters<ZeropsRuntimePlacementOptions['installData']>[0]) => Promise<ZeropsTrustedPreviewInstallReceipt>
	readonly upload: (input: ZeropsRuntimeUploadInput) => Promise<ZeropsRuntimeUploadReceipt>
}

const RECEIPT_TABLE = 'fabrika_preview_install'
const RECEIPT_DDL = `CREATE TABLE ${RECEIPT_TABLE} (dataset_id TEXT PRIMARY KEY, evidence_json TEXT NOT NULL)`
const SHA256 = /^[a-f0-9]{64}$/
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

function sha256(value: string): string {
	return createHash('sha256').update(value).digest('hex')
}

function refuse(): never {
	throw new SourceMutationError('refused')
}

function registrationSnapshot(value: ZeropsTrustedPreviewRegistration, plan: ZeropsRuntimePlacementPlan): ZeropsTrustedPreviewRegistration {
	const registration = structuredClone(value)
	const placement = parseZeropsRuntimePlacementBinding(registration.placement)
	if (
		placement.appId !== plan.appId || placement.env !== plan.env || placement.commitSha !== plan.commitSha
		|| placement.repository.owner !== plan.repository.owner || placement.repository.name !== plan.repository.name
		|| placement.sourceDescriptorSha256 !== plan.sourceDescriptorSha256
		|| JSON.stringify(placement.runtimeRoles) !== JSON.stringify(plan.runtimeRoles)
		|| JSON.stringify(placement.allocation) !== JSON.stringify(plan.allocation)
		|| placement.trustedProjectId !== plan.trusted.projectId || placement.executionProjectId !== plan.execution.projectId
		|| !UUID.test(registration.datasetId) || !SHA256.test(registration.generation) || !SHA256.test(registration.definitionSha256)
		|| !Number.isSafeInteger(registration.executionFence) || registration.executionFence < 1 || registration.executionFence > 2147483647
		|| !safeRepositoryPath(registration.migration.path) || !registration.migration.path.endsWith('.sql')
		|| typeof registration.migration.contents !== 'string' || Buffer.byteLength(registration.migration.contents) > 256 * 1024
		|| registration.migration.contents.length === 0 || !SHA256.test(registration.migration.sha256)
		|| sha256(registration.migration.contents) !== registration.migration.sha256
	) refuse()
	for (const files of [registration.files.trusted, registration.files.generated]) {
		if (
			files.length === 0 || files.length > 256 || new Set(files.map(file => file.path)).size !== files.length
			|| files.some(file => !safeRepositoryPath(file.path) || file.path === SOURCE_SUBMODULE_MARKER || !SHA256.test(file.sha256))
			|| files.some(file => file.path === SOURCE_DESCRIPTOR_PATH && file.sha256 !== plan.sourceDescriptorSha256)
		) refuse()
	}
	if (registration.files.generated.some(file => file.path === registration.migration.path)) refuse()
	if (!registration.files.trusted.some(file => file.path === registration.migration.path && file.sha256 === registration.migration.sha256)) refuse()
	if (
		registration.githubInstallationId !== undefined
		&& (!Number.isSafeInteger(registration.githubInstallationId) || registration.githubInstallationId < 1)
	) refuse()
	if (
		registration.privateSourceBinding !== undefined && (
			!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(registration.privateSourceBinding.connectionId)
			|| !Number.isSafeInteger(registration.privateSourceBinding.installationId) || registration.privateSourceBinding.installationId < 1
			|| (registration.githubInstallationId !== undefined && registration.githubInstallationId !== registration.privateSourceBinding.installationId)
		)
	) refuse()
	return { ...registration, placement }
}

function repositoryCustody(registration: ZeropsTrustedPreviewRegistration): {
	githubInstallationId?: number
	privateBinding?: ZeropsSourcePrivateBindingV2
} {
	if (registration.privateSourceBinding !== undefined) return { privateBinding: registration.privateSourceBinding }
	return registration.githubInstallationId === undefined ? {} : { githubInstallationId: registration.githubInstallationId }
}

function installEvidence(registration: ZeropsRegisteredData): string {
	const placement = registration.placement
	return JSON.stringify({
		appId: placement.appId,
		env: placement.env,
		revisionId: placement.runtimeRoles.revisionId,
		datasetId: registration.datasetId,
		generation: registration.generation,
		executionFence: registration.executionFence,
		definitionSha256: registration.definitionSha256,
		migrationSha256: registration.migration.sha256,
		repository: placement.repository,
		...('commitSha' in placement ? { commitSha: placement.commitSha } : { sourceIdentity: placement.sourceIdentity }),
		sourceDescriptorSha256: placement.sourceDescriptorSha256,
		allocationSha256: placement.runtimeRoles.allocationSha256,
		postgresServiceId: placement.allocation.postgresServiceId,
	})
}

/** Attach these concrete collaborators to the existing ordered placement session. No implicit migrations or retries. */
export function createZeropsTrustedPreviewCollaborators(options: ZeropsTrustedPreviewOptions): ZeropsTrustedPreviewCollaborators {
	const uploadFetch = options.uploadFetch ?? ((url, init) => fetch(url, init))
	return {
		async installData(input) {
			input.signal.throwIfAborted()
			if (!('commitSha' in input.plan) || input.plan.sourceIdentity.kind !== 'published') refuse()
			const registration = registrationSnapshot(await options.resolveRegistration(input.plan), input.plan)
			const allocation = registration.placement.allocation
			if (
				input.state.trustedProjectId !== registration.placement.trustedProjectId
				|| input.state.postgresServiceId !== allocation.postgresServiceId
				|| input.state.trustedServiceId !== allocation.trustedServiceId || input.state.generatedServiceId !== allocation.generatedServiceId
				|| JSON.stringify(input.schema) !== JSON.stringify(registration.schema)
			) refuse()
			input.signal.throwIfAborted()
			const sourceSignal = AbortSignal.any([input.signal, AbortSignal.timeout(10 * 60_000)])
			const migrationArchive = await options.repository.archive({
				repository: input.plan.repository,
				commitSha: input.plan.commitSha,
				descriptorSha256: input.plan.sourceDescriptorSha256,
				files: [{ path: registration.migration.path, sha256: registration.migration.sha256 }],
				...repositoryCustody(registration),
				signal: sourceSignal,
			})
			try {
				const reader = migrationArchive.body.getReader()
				try {
					while (!(await reader.read()).done) sourceSignal.throwIfAborted()
				} finally {
					reader.releaseLock()
				}
				const summary = await migrationArchive.completed
				if (summary.commitSha !== input.plan.commitSha || summary.descriptorSha256 !== input.plan.sourceDescriptorSha256) refuse()
				sourceSignal.throwIfAborted()
			} finally {
				migrationArchive.dispose()
			}
			const installed = await installZeropsRegisteredData(registration, input, options.openDatabase)
			return { ...installed, commitSha: input.plan.commitSha }
		},
		async upload(input) {
			input.signal.throwIfAborted()
			if (!('commitSha' in input.plan) || input.source.sourceIdentity.kind !== 'published') refuse()
			const registration = registrationSnapshot(await options.resolveRegistration(input.plan), input.plan)
			const allocation = registration.placement.allocation
			if (
				input.source.repository.owner !== input.plan.repository.owner || input.source.repository.name !== input.plan.repository.name
				|| input.source.sourceIdentity.commitSha !== input.plan.commitSha || input.descriptorSha256 !== input.plan.sourceDescriptorSha256
				|| input.source.githubInstallationId !== (registration.privateSourceBinding?.installationId ?? registration.githubInstallationId)
				|| input.state.trustedServiceId !== allocation.trustedServiceId || input.state.generatedServiceId !== allocation.generatedServiceId
				|| input.state.trustedProjectId !== registration.placement.trustedProjectId
				|| input.state.executionProjectId !== registration.placement.executionProjectId
				|| input.appVersionId !== (input.role === 'trusted' ? input.state.trustedVersionId : input.state.generatedVersionId)
				|| input.appVersionId.length === 0 || (input.role !== 'trusted' && input.role !== 'generated')
			) refuse()
			validateUploadUrl(input.uploadUrl)
			const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10 * 60_000)])
			const archive = await options.repository.archive({
				repository: input.source.repository,
				commitSha: input.source.sourceIdentity.commitSha,
				descriptorSha256: input.descriptorSha256,
				...repositoryCustody(registration),
				files: registration.files[input.role],
				signal,
			})
			try {
				signal.throwIfAborted()
				const response = await uploadFetch(input.uploadUrl, {
					method: 'PUT',
					body: gzipStream(archive.body),
					redirect: 'error',
					duplex: 'half',
					signal,
					headers: { 'content-type': 'application/octet-stream' },
				})
				await response.body?.cancel()
				if (!response.ok || signal.aborted) throw new SourceMutationError('outcome-unknown')
				archive.dispose()
				const summary = await archive.completed
				if (summary.commitSha !== input.source.sourceIdentity.commitSha || summary.descriptorSha256 !== input.descriptorSha256 || signal.aborted) {
					throw new SourceMutationError('outcome-unknown')
				}
				return { appVersionId: input.appVersionId, sourceIdentity: input.source.sourceIdentity, descriptorSha256: summary.descriptorSha256 }
			} catch {
				throw new SourceMutationError('outcome-unknown')
			} finally {
				archive.dispose()
			}
		},
	}
}
