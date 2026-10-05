import { type SqlDatabase, SqlDeployLocks } from '@fabrika/platform'
import { zeropsNamespaceTargetCodec } from '@fabrika/provider-zerops'
import { z } from 'zod'
import { NamespaceEffectRepository } from '../db/namespace-effects'
import { ControlRegistryRepository } from '../db/registry'
import { NamespaceOwnership } from '../namespace-ownership'
import { parseProviderEnvelope } from '../run-lifecycle'
import { uuidv7 } from '../uuid'
import {
	parseZeropsRuntimeSelectionNamespace,
	parseZeropsSelectionManifest,
	type ZeropsProxyRollReceipt,
	type ZeropsRuntimeSelectionNamespace,
	zeropsSelectionDigest,
} from './zerops-runtime-selection'

const rowSchema = z.object({
	proxy_service_id: z.string(),
	namespace_id: z.string(),
	initial_namespace_json: z.string(),
	proxy_version_id: z.string(),
	manifest_json: z.string(),
	manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/),
	winning_operation_id: z.string().nullable(),
	winning_receipt_json: z.string().nullable(),
	generation: z.number().int().nonnegative(),
})
const ownershipCoordinatesSchema = z.object({
	namespaceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
	projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/).optional(),
	proxyServiceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/).optional(),
}).strict()
export type ZeropsNamespaceOwnershipCoordinates = z.infer<typeof ownershipCoordinatesSchema>

export interface ZeropsApprovedProxyHead {
	readonly namespaceId: string
	readonly proxyServiceId: string
	readonly initialNamespace: ZeropsRuntimeSelectionNamespace
	readonly proxyVersionId: string
	readonly manifestJson: string
	readonly manifestSha256: string
	readonly winningOperationId: string | null
	readonly generation: number
}

function refused(): never {
	throw new Error('zerops selection: approved head conflict; reconciliation required')
}

/** Operator enrollment and observation only. Advancement stays inside the verified effect engine. */
export function createZeropsProxyHeadCustody(sql: SqlDatabase) {
	const custody = createProxyHeadStore(sql)
	return {
		enroll: custody.enroll,
		approvedHead: custody.approvedHead,
		resolveApprovedNamespace: custody.resolveApprovedNamespace,
		assertUnmanagedNamespace: custody.assertUnmanagedNamespace,
	}
}

export function createProxyHeadStore(sql: SqlDatabase) {
	/** Retained enrollment owns the entire project against raw provisioning, including undiscovered proxy-hostname aliases. */
	async function assertUnmanagedNamespace(raw: ZeropsNamespaceOwnershipCoordinates, signal: AbortSignal): Promise<void> {
		const coordinates = ownershipCoordinatesSchema.parse(raw)
		signal.throwIfAborted()
		const result = await sql.prepare('SELECT namespace_id, proxy_service_id, initial_namespace_json FROM zerops_proxy_approved_heads').all<unknown>()
		signal.throwIfAborted()
		const registrations = z.array(rowSchema.pick({ namespace_id: true, proxy_service_id: true, initial_namespace_json: true })).parse(result.results)
		for (const row of registrations) {
			const initial = parseZeropsRuntimeSelectionNamespace(JSON.parse(row.initial_namespace_json))
			if (initial.namespaceId !== row.namespace_id || initial.proxyServiceId !== row.proxy_service_id) refused()
			if (
				initial.namespaceId === coordinates.namespaceId || initial.proxyServiceId === coordinates.proxyServiceId
				|| initial.projectId === coordinates.projectId
			) refused()
		}
	}
	async function approvedHead(namespaceId: string, proxyServiceId: string, signal: AbortSignal): Promise<ZeropsApprovedProxyHead | null> {
		signal.throwIfAborted()
		const raw = await sql.prepare(`SELECT proxy_service_id, namespace_id, initial_namespace_json, proxy_version_id, manifest_json,
			manifest_sha256, winning_operation_id, winning_receipt_json, generation FROM zerops_proxy_approved_heads WHERE proxy_service_id = ?`).bind(
			proxyServiceId,
		).first<unknown>()
		if (raw === null) return null
		const row = rowSchema.parse(raw), initialNamespace = parseZeropsRuntimeSelectionNamespace(JSON.parse(row.initial_namespace_json))
		parseZeropsSelectionManifest(row.manifest_json)
		if (
			row.namespace_id !== namespaceId || row.proxy_service_id !== proxyServiceId || initialNamespace.namespaceId !== namespaceId
			|| initialNamespace.proxyServiceId !== proxyServiceId || zeropsSelectionDigest(row.manifest_json) !== row.manifest_sha256
			|| (row.winning_operation_id === null) !== (row.winning_receipt_json === null)
		) refused()
		if (row.winning_receipt_json !== null) {
			const winner = z.object({
				state: z.literal('selected'),
				operationId: z.string(),
				proxyServiceId: z.string(),
				proxyVersionId: z.string(),
				manifestSha256: z.string(),
			}).parse(JSON.parse(row.winning_receipt_json))
			if (
				winner.operationId !== row.winning_operation_id || winner.proxyServiceId !== proxyServiceId || winner.proxyVersionId !== row.proxy_version_id
				|| winner.manifestSha256 !== row.manifest_sha256
			) refused()
		} else if (
			row.proxy_version_id !== initialNamespace.approvedProxyVersionId || row.manifest_json !== initialNamespace.approvedManifestJson
			|| row.generation !== 0
		) refused()
		return {
			namespaceId,
			proxyServiceId,
			initialNamespace,
			proxyVersionId: row.proxy_version_id,
			manifestJson: row.manifest_json,
			manifestSha256: row.manifest_sha256,
			winningOperationId: row.winning_operation_id,
			generation: row.generation,
		}
	}
	async function enroll(raw: ZeropsRuntimeSelectionNamespace, signal: AbortSignal): Promise<ZeropsApprovedProxyHead> {
		const initial = parseZeropsRuntimeSelectionNamespace(raw)
		signal.throwIfAborted()
		const effects = new NamespaceEffectRepository(sql)
		const existing = await approvedHead(initial.namespaceId, initial.proxyServiceId, signal)
		if (existing !== null && JSON.stringify(existing.initialNamespace) !== JSON.stringify(initial)) refused()
		if ((await effects.read(initial.namespaceId))?.writer === 'runtime') {
			if (existing === null) refused()
			return existing
		}
		const registry = new ControlRegistryRepository(sql), locks = new SqlDeployLocks(sql)
		const owner = await NamespaceOwnership.acquire(registry, {
			acquire: (key, holder) => locks.acquire(key, holder, 30 * 60 * 1000),
			renew: (key, holder) => locks.renew(key, holder, 30 * 60 * 1000),
			release: (key, holder) => locks.release(key, holder),
		}, initial.namespaceId)
		if (owner === null) refused()
		try {
			const row = owner.row
			if (row.provider !== 'zerops' || row.state !== 'ready') refused()
			const envelope = parseProviderEnvelope(row.provider_target_json, 'namespace enrollment')
			if (envelope.provider !== 'zerops' || envelope.version !== zeropsNamespaceTargetCodec.version) refused()
			const target = zeropsNamespaceTargetCodec.decode(envelope.payload)
			if (
				target.projectId !== initial.projectId || target.proxyServiceId !== initial.proxyServiceId || !target.ready
				|| target.proxyBuild !== undefined || target.pendingImportServices !== undefined
			) refused()
			if (target.proxySource !== undefined && target.proxySource.commitSha !== initial.proxyBuildCommitSha) refused()
			if ((await effects.read(initial.namespaceId))?.operation_id != null) refused()
			const unresolved = await sql.prepare(
				'SELECT operation_id FROM zerops_proxy_write_admission WHERE proxy_service_id = ? AND operation_id IS NOT NULL',
			)
				.bind(initial.proxyServiceId).first()
			if (unresolved !== null) refused()
			for (const other of await registry.listDeploymentNamespaces()) {
				if (other.provider !== 'zerops' || other.id === row.id) continue
				const otherEnvelope = parseProviderEnvelope(other.provider_target_json, 'namespace ownership')
				const otherTarget = zeropsNamespaceTargetCodec.decode(otherEnvelope.payload)
				if (
					otherTarget.projectId === initial.projectId || otherTarget.proxyServiceId === initial.proxyServiceId
					|| ((other.state === 'pending' || other.state === 'provisioning') && otherTarget.projectId === undefined)
				) refused()
			}
			const invocation = owner.invocation
			const operation = await effects.begin({
				invocation,
				writer: 'ordinary',
				operationId: uuidv7(),
				resources: [
					{ provider: 'zerops', kind: 'project', id: initial.projectId },
					{ provider: 'zerops', kind: 'proxy', id: initial.proxyServiceId },
				],
			})
			await effects.finish(invocation, operation)
			await effects.enroll(invocation, row.provider_target_json, [
				sql.prepare(`INSERT INTO zerops_proxy_approved_heads
				(proxy_service_id, namespace_id, initial_namespace_json, proxy_version_id, manifest_json, manifest_sha256,
				winning_operation_id, winning_receipt_json, generation)
				SELECT ?, ?, ?, ?, ?, ?, NULL, NULL, 0 FROM namespace_effect_ownership
				WHERE namespace_id = ? AND writer = 'runtime' AND invocation_holder = ?
				ON CONFLICT (proxy_service_id) DO NOTHING`).bind(
					initial.proxyServiceId,
					initial.namespaceId,
					JSON.stringify(initial),
					initial.approvedProxyVersionId,
					initial.approvedManifestJson,
					zeropsSelectionDigest(initial.approvedManifestJson),
					initial.namespaceId,
					invocation.holder,
				),
			])
			const head = await approvedHead(initial.namespaceId, initial.proxyServiceId, signal)
			if (head === null || JSON.stringify(head.initialNamespace) !== JSON.stringify(initial)) refused()
			return head
		} finally {
			await owner.close()
		}
	}
	async function resolveApprovedNamespace(initial: ZeropsRuntimeSelectionNamespace, signal: AbortSignal): Promise<ZeropsRuntimeSelectionNamespace> {
		const registered = parseZeropsRuntimeSelectionNamespace(initial)
		const head = await approvedHead(registered.namespaceId, registered.proxyServiceId, signal)
		if (head === null || JSON.stringify(head.initialNamespace) !== JSON.stringify(registered)) refused()
		return { ...head.initialNamespace, approvedProxyVersionId: head.proxyVersionId, approvedManifestJson: head.manifestJson }
	}
	async function advance(input: {
		readonly namespace: ZeropsRuntimeSelectionNamespace
		readonly expectedProxyVersionId: string
		readonly expectedManifestSha256: string
		readonly manifestJson: string
		readonly receipt: ZeropsProxyRollReceipt
	}, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted()
		const receipt = input.receipt
		if (
			receipt.state !== 'selected' || receipt.proxyVersionId === undefined || receipt.proxyServiceId !== input.namespace.proxyServiceId
			|| receipt.manifestSha256 !== zeropsSelectionDigest(input.manifestJson)
		) refused()
		const head = await approvedHead(input.namespace.namespaceId, input.namespace.proxyServiceId, signal)
		if (head === null) refused()
		if (head.winningOperationId === receipt.operationId) {
			if (head.proxyVersionId !== receipt.proxyVersionId || head.manifestJson !== input.manifestJson) refused()
			return
		}
		if (head.proxyVersionId !== input.expectedProxyVersionId || head.manifestSha256 !== input.expectedManifestSha256) refused()
		const result = await sql.prepare(`UPDATE zerops_proxy_approved_heads SET proxy_version_id = ?, manifest_json = ?, manifest_sha256 = ?,
			winning_operation_id = ?, winning_receipt_json = ?, generation = generation + 1 WHERE proxy_service_id = ? AND namespace_id = ?
			AND proxy_version_id = ? AND manifest_sha256 = ? AND generation = ?`).bind(
			receipt.proxyVersionId,
			input.manifestJson,
			receipt.manifestSha256,
			receipt.operationId,
			JSON.stringify(receipt),
			input.namespace.proxyServiceId,
			input.namespace.namespaceId,
			input.expectedProxyVersionId,
			input.expectedManifestSha256,
			head.generation,
		).run()
		if (result.meta.changes !== 1) refused()
	}
	return { enroll, approvedHead, resolveApprovedNamespace, assertUnmanagedNamespace, advance }
}
