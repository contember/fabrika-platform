// The container's half of the database export job: `POST /export` accepts one, `GET /export` answers how it stands.

import {
	type DatabaseExportJob,
	databaseExportJobSchema,
	type DatabaseExportStatus,
	databaseExportStatusSchema,
} from '@fabrika/provider-cloudflare/runner'
import { join } from 'node:path'

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Runs the job to its end; an outcome it cannot answer is a throw. */
export type ExportRunner = (job: DatabaseExportJob) => Promise<DatabaseExportStatus>

export const createExportHandler = (run: ExportRunner) => {
	let status: DatabaseExportStatus | null = null
	return async (request: Request): Promise<Response> => {
		if (request.method === 'GET') return status === null ? json({ error: 'no export started' }, 404) : json(status)
		if (request.method !== 'POST') return json({ error: 'not found' }, 404)
		if (status !== null) return json({ error: 'this container already took an export' }, 409)
		const parsed = databaseExportJobSchema.safeParse(await request.json().catch(() => null))
		if (!parsed.success) return json({ error: 'body is not a valid DatabaseExportJob' }, 400)
		status = { state: 'running' }
		// The process died without an outcome; nothing it said is repeated, since it held the token.
		void run(parsed.data).catch((): DatabaseExportStatus => ({ state: 'failed', code: 'export_lost' })).then((ended) => {
			status = ended
		})
		return json({ accepted: true }, 202)
	}
}

export const exportProcess = (workspace: string): ExportRunner => async (job) => {
	const child = Bun.spawn([process.execPath, join(import.meta.dir, 'export-process.ts'), workspace], {
		stdin: new Blob([JSON.stringify(job)]),
		stdout: 'pipe',
		stderr: 'inherit',
	})
	return databaseExportStatusSchema.parse(JSON.parse(await new Response(child.stdout).text()))
}
