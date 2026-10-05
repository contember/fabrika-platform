import type { SqlDatabase } from '@fabrika/platform'
import { z } from 'zod'
import { fail } from '../api/domain'
import { parseHostedDeliveryBinding } from '../hosted-delivery-binding'
import { runtimeAllocationRequestSchema, runtimeProxyArtifactBindingSchema } from '../runtime-preview-contract'
import type { DeliveryRegistryFence } from './delivery-admission'

export const runtimeAllocationAdmissionSchema = z.object({
	input: runtimeAllocationRequestSchema,
	hosted: z.unknown().transform(parseHostedDeliveryBinding),
	selectionJson: z.string().min(2).max(262_144),
	proxyArtifactBinding: runtimeProxyArtifactBindingSchema,
}).strict()
export type RuntimeAllocationAdmission = z.infer<typeof runtimeAllocationAdmissionSchema>

const rowSchema = z.object({
	operation_id: z.string().uuid(),
	binding_id: z.string().uuid(),
	project_id: z.string().uuid(),
	revision_id: z.string().uuid(),
	identity_json: z.string(),
	state: z.enum(['reserved', 'claimed', 'completed']),
	worker_id: z.string().uuid().nullable(),
}).strict()

export interface StoredRuntimeAllocation {
	readonly admission: RuntimeAllocationAdmission
	readonly state: 'reserved' | 'claimed' | 'completed'
	readonly workerId: string | null
}

function read(raw: unknown): StoredRuntimeAllocation {
	try {
		const row = rowSchema.parse(raw), admission = runtimeAllocationAdmissionSchema.parse(JSON.parse(row.identity_json))
		if (
			row.identity_json !== JSON.stringify(admission) || row.operation_id !== admission.input.operationId
			|| row.binding_id !== admission.input.bindingId || row.project_id !== admission.input.projectId || row.revision_id !== admission.input.revisionId
			|| admission.hosted.bindingId !== row.binding_id || (row.state === 'reserved') !== (row.worker_id === null)
		) fail(409, 'stored allocation admission changed')
		return { admission, state: row.state, workerId: row.worker_id }
	} catch {
		fail(409, 'stored allocation admission changed')
	}
}

export class RuntimeAllocationRepository {
	constructor(private readonly sql: SqlDatabase) {}
	async get(operationId: string): Promise<StoredRuntimeAllocation | null> {
		const row = await this.sql.prepare('SELECT * FROM runtime_allocation_admissions WHERE operation_id = ?').bind(operationId).first<unknown>()
		return row === null ? null : read(row)
	}
	async forRevision(bindingId: string, projectId: string, revisionId: string): Promise<StoredRuntimeAllocation | null> {
		const rows = await this.sql.prepare(
			'SELECT * FROM runtime_allocation_admissions WHERE binding_id = ? AND project_id = ? AND revision_id = ? LIMIT 2',
		)
			.bind(bindingId, projectId, revisionId).all<unknown>()
		if (rows.results.length > 1) fail(409, 'ambiguous allocation admission')
		return rows.results.length === 0 ? null : read(rows.results[0])
	}
	async reserve(raw: RuntimeAllocationAdmission, fence: DeliveryRegistryFence): Promise<StoredRuntimeAllocation> {
		const admission = runtimeAllocationAdmissionSchema.parse(raw), { input } = admission, json = JSON.stringify(admission)
		await this.sql.prepare(`INSERT INTO runtime_allocation_admissions (operation_id, binding_id, project_id, revision_id, identity_json, state)
			SELECT ?, ?, ?, ?, ?, 'reserved' WHERE ${fence.predicate} ON CONFLICT DO NOTHING`)
			.bind(input.operationId, input.bindingId, input.projectId, input.revisionId, json, ...fence.bindings).run()
		const stored = await this.get(input.operationId)
		if (stored === null || JSON.stringify(stored.admission) !== json) fail(409, 'allocation admission conflicted or registry changed')
		return stored
	}
	async claim(stored: StoredRuntimeAllocation, workerId: string): Promise<boolean> {
		const row = await this.sql.prepare(`UPDATE runtime_allocation_admissions SET state = 'claimed', worker_id = ?
			WHERE operation_id = ? AND identity_json = ? AND state = 'reserved' AND worker_id IS NULL RETURNING operation_id`)
			.bind(workerId, stored.admission.input.operationId, JSON.stringify(stored.admission)).first<{ operation_id: string }>()
		return row !== null
	}
	async complete(stored: StoredRuntimeAllocation): Promise<void> {
		const row = await this.sql.prepare(`UPDATE runtime_allocation_admissions SET state = 'completed'
			WHERE operation_id = ? AND identity_json = ? AND state IN ('claimed', 'completed') AND worker_id IS NOT NULL RETURNING operation_id`)
			.bind(stored.admission.input.operationId, JSON.stringify(stored.admission)).first<{ operation_id: string }>()
		if (row === null) fail(409, 'allocation admission changed before completion')
	}
}
