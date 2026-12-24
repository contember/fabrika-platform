// How a database export job ends (ADR-0070 §2). Its container works for minutes with nobody waiting on it: Control asks
// for the status in its maintenance passes, and the job's Durable Object looks on its own, so a container that hangs or
// stops ends the job too.

import type { DatabaseExportStatus } from '@fabrika/provider-cloudflare/runner'

/** The first look at the container and each one after it; each also keeps the container from being reaped as idle. */
export const EXPORT_POLL_S = 30
/**
 * The export's own limit, not a deploy's (`RUN_DEADLINE_MS`): it waits up to 15 minutes for the bookmark, and downloads,
 * checks and rewrites the whole database. It bounds a stuck job; how long one takes is the size of the database.
 */
export const EXPORT_DEADLINE_MS = 2 * 60 * 60 * 1000

export interface ExportPorts {
	readonly now: () => number
	/** The status the job ended with, or null while none is stored. */
	ended(): Promise<DatabaseExportStatus | null>
	end(status: DatabaseExportStatus): Promise<void>
	/** The container's answer, `lost` when it holds no job (it was replaced), or null when it does not answer. */
	observe(): Promise<DatabaseExportStatus | 'lost' | null>
	/** Whether the container was stopped for good, by a cancel or by an earlier look. */
	cancelled(): Promise<boolean>
	/** Stops the container for good. Idempotent; throws when the stop fails. */
	stop(): Promise<void>
}

/**
 * The job's status now. An outcome the container answered is stored before the container is stopped, so a failed stop
 * cannot lose it; past the limit or after a cancel the container is stopped first, so a hung job never outlives its
 * stored failure.
 */
export const settleExport = async (ports: ExportPorts, deadline: number): Promise<DatabaseExportStatus> => {
	const stored = await ports.ended()
	if (stored !== null) return stored
	const observed = await ports.observe()
	if (observed === 'lost' || (observed !== null && observed.state !== 'running')) {
		const status: DatabaseExportStatus = observed === 'lost' ? { state: 'failed', code: 'export_lost' } : observed
		await ports.end(status)
		await ports.stop()
		return status
	}
	const late = ports.now() > deadline
	if (!late && !(await ports.cancelled())) return { state: 'running' }
	const status: DatabaseExportStatus = { state: 'failed', code: late ? 'export_timed_out' : 'export_lost' }
	await ports.stop()
	await ports.end(status)
	return status
}
