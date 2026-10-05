import type { SqlDatabase } from '@fabrika/platform'
import { z } from 'zod'
import { fail } from '../api/domain'
import { deliveryEvidenceSha256 } from '../delivery-revision-evidence'

const rowSchema = z.object({
	run_id: z.string().uuid(),
	identity_json: z.string(),
	identity_sha256: z.string().regex(/^[a-f0-9]{64}$/),
	artifact_json: z.string().nullable(),
	artifact_sha256: z.string().nullable(),
	approval_reference: z.string().uuid().nullable(),
	handle_json: z.string().nullable(),
}).strict()
export type NativePublishedRuntimeAdmission = z.infer<typeof rowSchema>

export class NativePublishedRuntimeRepository {
	constructor(private readonly sql: SqlDatabase) {}
	async get(runId: string): Promise<NativePublishedRuntimeAdmission | null> {
		const raw = await this.sql.prepare('SELECT * FROM delivery_native_published_runs WHERE run_id = ?').bind(runId).first<unknown>()
		if (raw === null) return null
		const parsed = rowSchema.safeParse(raw)
		if (!parsed.success || parsed.data.run_id !== runId || await deliveryEvidenceSha256(parsed.data.identity_json) !== parsed.data.identity_sha256) {
			fail(409, 'native published run custody changed')
		}
		const value = parsed.data
		if (
			(value.artifact_json === null) !== (value.approval_reference === null) || (value.artifact_json === null) !== (value.artifact_sha256 === null)
			|| (value.artifact_json === null && value.handle_json !== null)
		) fail(409, 'native published locator custody changed')
		if (value.artifact_json !== null && await deliveryEvidenceSha256(value.artifact_json) !== value.artifact_sha256) {
			fail(409, 'native published artifact custody changed')
		}
		return value
	}
	async claim(runId: string, identity: string): Promise<void> {
		z.string().uuid().parse(runId)
		const inserted = await this.sql.prepare(`INSERT INTO delivery_native_published_runs (run_id, identity_json, identity_sha256)
			SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL)
			ON CONFLICT DO NOTHING RETURNING run_id`).bind(runId, identity, await deliveryEvidenceSha256(identity), runId).first<{ run_id: string }>()
		if (inserted === null) fail(503, 'native published artifact preparation already claimed')
	}
	async reserveArtifact(runId: string, identity: string, reference: string, artifact: string): Promise<void> {
		z.string().uuid().parse(reference)
		const pinned = await this.sql.prepare(`UPDATE delivery_native_published_runs SET artifact_json = ?, artifact_sha256 = ?, approval_reference = ?
			WHERE run_id = ? AND identity_json = ? AND approval_reference IS NULL RETURNING run_id`)
			.bind(artifact, await deliveryEvidenceSha256(artifact), reference, runId, identity).first<{ run_id: string }>()
		if (pinned === null) fail(409, 'native published artifact locator conflicted')
	}
	async reserveHandle(runId: string, identity: string, handle: string): Promise<void> {
		await this.sql.prepare(`UPDATE delivery_native_published_runs SET handle_json = ?
			WHERE run_id = ? AND identity_json = ? AND approval_reference IS NOT NULL AND handle_json IS NULL`)
			.bind(handle, runId, identity).run()
		const pinned = await this.get(runId)
		if (pinned?.identity_json !== identity || pinned.handle_json !== handle) fail(409, 'native published runtime handle conflicted')
	}
}
