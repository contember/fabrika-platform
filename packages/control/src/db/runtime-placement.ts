import type { SqlDatabase } from '@fabrika/platform'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { fail } from '../api/domain'

const rowSchema = z.object({
	operation_id: z.string().uuid(),
	identity_json: z.string().min(2).max(1_048_576),
	identity_sha256: z.string().regex(/^[a-f0-9]{64}$/),
	state: z.enum(['claimed', 'completed']),
	selection_json: z.string().nullable(),
	version_assignment_json: z.string().min(2).max(1_048_576).nullable(),
	version_assignment_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
}).strict()
export type RuntimePlacementAdmission = z.infer<typeof rowSchema>
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export class RuntimePlacementRepository {
	constructor(private readonly sql: SqlDatabase) {}
	async get(operationId: string): Promise<RuntimePlacementAdmission | null> {
		const raw = await this.sql.prepare('SELECT * FROM runtime_placement_admissions WHERE operation_id = ?').bind(operationId).first<unknown>()
		if (raw === null) return null
		const parsed = rowSchema.safeParse(raw)
		if (!parsed.success || digest(parsed.data.identity_json) !== parsed.data.identity_sha256) fail(409, 'stored runtime placement changed')
		if (
			(parsed.data.version_assignment_json === null) !== (parsed.data.version_assignment_sha256 === null)
			|| (parsed.data.version_assignment_json !== null && digest(parsed.data.version_assignment_json) !== parsed.data.version_assignment_sha256)
		) fail(409, 'stored runtime version assignment changed')
		return parsed.data
	}
	async claim(operationId: string, identity: string, scopes: readonly string[]): Promise<'fresh' | 'unknown'> {
		z.string().uuid().parse(operationId)
		const previous = await this.get(operationId)
		if (previous !== null) {
			if (previous.identity_json !== identity) fail(409, 'runtime placement identity changed')
			return 'unknown'
		}
		if (scopes.length !== 2 || new Set(scopes).size !== 2) fail(409, 'runtime placement exclusion required')
		try {
			const inserted = this.sql.prepare(`INSERT INTO runtime_placement_admissions (operation_id, identity_json, identity_sha256, state)
				VALUES (?, ?, ?, 'claimed') ON CONFLICT DO NOTHING RETURNING operation_id`).bind(operationId, identity, digest(identity))
			const exclusions = scopes.map(scope =>
				this.sql.prepare(`INSERT INTO runtime_placement_exclusions (scope_key, operation_id)
				VALUES (?, ?) RETURNING operation_id`).bind(scope, operationId)
			)
			const results = await this.sql.batch<{ operation_id: string }>([inserted, ...exclusions])
			if (results[0]?.results.length !== 1) fail(409, 'runtime placement already claimed')
		} catch {
			fail(409, 'runtime placement exclusion conflicted')
		}
		return 'fresh'
	}
	async beforeMutation(operationId: string, identity: string, action: string): Promise<void> {
		const row = await this.get(operationId)
		if (row === null || row.identity_json !== identity || row.state !== 'claimed') fail(409, 'runtime placement admission changed')
		const exclusions = await this.sql.prepare('SELECT scope_key FROM runtime_placement_exclusions WHERE operation_id = ?').bind(operationId).all<
			{ scope_key: string }
		>()
		if (exclusions.results.length !== 2) fail(409, 'runtime placement exclusion changed')
		const inserted = await this.sql.prepare(`INSERT INTO runtime_placement_effects (operation_id, action)
			SELECT ?, ? WHERE EXISTS (SELECT 1 FROM runtime_placement_admissions WHERE operation_id = ? AND identity_json = ? AND state = 'claimed')
			ON CONFLICT DO NOTHING RETURNING operation_id`).bind(operationId, action, operationId, identity).first<{ operation_id: string }>()
		if (inserted === null) fail(503, 'runtime placement effect requires reconciliation')
	}
	async reserveSelection(operationId: string, identity: string, selection: string): Promise<string> {
		await this.sql.prepare(`UPDATE runtime_placement_admissions SET selection_json = ?
			WHERE operation_id = ? AND identity_json = ? AND state = 'claimed' AND selection_json IS NULL`)
			.bind(selection, operationId, identity).run()
		const row = await this.get(operationId)
		if (row === null || row.identity_json !== identity || row.selection_json !== selection) fail(409, 'runtime placement selection changed')
		return selection
	}
	async reserveVersionAssignment(operationId: string, identity: string, assignment: string): Promise<string> {
		z.string().min(2).max(1_048_576).parse(assignment)
		const original = await this.get(operationId)
		if (original === null || original.identity_json !== identity || original.state !== 'claimed') {
			fail(409, 'runtime version assignment admission changed')
		}
		const assigned = await this.sql.prepare(`UPDATE runtime_placement_admissions
			SET version_assignment_json = ?, version_assignment_sha256 = ?
			WHERE operation_id = ? AND identity_json = ? AND state = 'claimed' AND version_assignment_json IS NULL
			AND (SELECT COUNT(*) FROM runtime_placement_exclusions WHERE operation_id = ?) = 2
			AND (SELECT COUNT(*) FROM runtime_placement_effects WHERE operation_id = ?
				AND action IN ('create-version:generated', 'create-version:trusted', 'upload:trusted')) = 3
			RETURNING operation_id`).bind(assignment, digest(assignment), operationId, identity, operationId, operationId).first<{ operation_id: string }>()
		const pinned = await this.get(operationId)
		if (
			pinned === null || pinned.identity_json !== identity || pinned.state !== 'claimed' || pinned.version_assignment_json !== assignment
			|| (assigned === null && original.version_assignment_json !== assignment)
		) fail(409, 'runtime version assignment conflicted')
		await this.assertAssignmentClaims(operationId)
		return assignment
	}
	private async assertAssignmentClaims(operationId: string): Promise<void> {
		const authorized = await this.sql.prepare(`SELECT operation_id FROM runtime_placement_admissions
			WHERE operation_id = ? AND state = 'claimed'
			AND (SELECT COUNT(*) FROM runtime_placement_exclusions WHERE operation_id = ?) = 2
			AND (SELECT COUNT(*) FROM runtime_placement_effects WHERE operation_id = ?
				AND action IN ('create-version:generated', 'create-version:trusted', 'upload:trusted')) = 3`)
			.bind(operationId, operationId, operationId).first<{ operation_id: string }>()
		if (authorized === null) fail(409, 'runtime version assignment authority changed')
	}
	async readVersionAssignment(operationId: string, identity: string, scopes: readonly string[]): Promise<string> {
		const row = await this.get(operationId)
		if (row === null || row.identity_json !== identity || row.version_assignment_json === null) fail(409, 'runtime version assignment unavailable')
		if (row.state === 'claimed') {
			await this.assertAssignmentClaims(operationId)
			const exclusions = await this.sql.prepare('SELECT scope_key FROM runtime_placement_exclusions WHERE operation_id = ?')
				.bind(operationId).all<{ scope_key: string }>()
			if (
				scopes.length !== 2 || exclusions.results.length !== 2
				|| exclusions.results.some(exclusion => !scopes.includes(exclusion.scope_key))
			) fail(409, 'runtime version assignment exclusion changed')
		}
		return row.version_assignment_json
	}
	async finish(operationId: string, identity: string): Promise<void> {
		const original = await this.get(operationId)
		if (original === null || original.identity_json !== identity || original.selection_json === null) fail(409, 'runtime placement completion changed')
		if (original.state === 'completed') {
			const remaining = await this.sql.prepare('SELECT scope_key FROM runtime_placement_exclusions WHERE operation_id = ?').bind(operationId).all()
			if (remaining.results.length !== 0) fail(409, 'runtime placement completion changed')
			return
		}
		const updated = this.sql.prepare(`UPDATE runtime_placement_admissions SET state = 'completed'
			WHERE operation_id = ? AND identity_json = ? AND state = 'claimed' AND selection_json IS NOT NULL RETURNING operation_id`)
			.bind(operationId, identity)
		const remove = this.sql.prepare(`DELETE FROM runtime_placement_exclusions WHERE operation_id = ? AND EXISTS (
			SELECT 1 FROM runtime_placement_admissions WHERE operation_id = ? AND identity_json = ? AND state = 'completed') RETURNING operation_id`)
			.bind(operationId, operationId, identity)
		const results = await this.sql.batch<{ operation_id: string }>([updated, remove])
		if (results[0]?.results.length === 0 && results[1]?.results.length === 0) {
			const completed = await this.get(operationId)
			if (completed?.identity_json === identity && completed.state === 'completed' && completed.selection_json === original.selection_json) return
		}
		if (results[0]?.results.length !== 1 || results[1]?.results.length !== 2) fail(409, 'runtime placement completion changed')
	}
}
