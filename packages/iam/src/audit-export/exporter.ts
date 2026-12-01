// The export of `auth_log` and `audit_events` to a sink outside IAM's database (ADR-0094), as JSON lines in the order
// `AuditExportRepository` gives them.
//
// It runs inside each IAM process of a long-running composition, and the database's lease lets one of them export at
// a time. It is not a scheduled job: an installation service has one job, and a minute between passes would leave a
// sign-in unexported for that long.
//
// No gap and no duplicate across restarts: the database records how far the sink holds the rows, and after each
// takeover of the lease, and after any failed append, the sink itself is asked first. A crash between an append and the
// database's record of it is then read back from the sink instead of being sent twice.

import type { AuditExportRepository } from '../repositories/audit-export'
import { type AuditExportRecord, type ExportLine, exportLine, utf8Length } from './record'

/** A place records go. Implementations: `src/node/audit-export/`; which ones exist and which are designed: ADR-0094. */
export interface AuditSink {
	/** Names the sink, stable across restarts; another identity starts the export over into it. */
	readonly identity: string
	/** The most UTF-8 bytes of one line. */
	readonly maxLineBytes: number
	/** The most lines, and their bytes, one append takes. */
	readonly maxBatchLines: number
	readonly maxBatchBytes: number
	/** The highest `seq` the sink holds, 0 when it holds none. Throws when it cannot tell. */
	lastSequence(signal: AbortSignal): Promise<number>
	/** Append the lines, in their order. Resolves once the sink holds every one; throws otherwise. */
	append(lines: readonly ExportLine[], signal: AbortSignal): Promise<void>
}

export interface AuditExporterOptions {
	readonly repository: AuditExportRepository
	readonly sink: AuditSink
	/** This process, unique among IAM's processes. */
	readonly holder: string
	/** Unix seconds; tests set it. */
	readonly now?: () => number
	readonly leaseSeconds?: number
}

/** Rows placed per pass. */
const PLACE_LIMIT = 500
const DEFAULT_LEASE_SECONDS = 60

/** What one pass did: exported lines, found nothing to export, or did not hold the lease. */
export type ExportPass = 'exported' | 'idle' | 'not-holder'

export class AuditExporter {
	readonly #repository: AuditExportRepository
	readonly #sink: AuditSink
	readonly #holder: string
	readonly #now: () => number
	readonly #leaseSeconds: number
	/** Whether the database's position was read back from the sink since this process last took the lease or failed. */
	#readBack = false

	constructor(options: AuditExporterOptions) {
		this.#repository = options.repository
		this.#sink = options.sink
		this.#holder = options.holder
		this.#now = options.now ?? (() => Math.floor(Date.now() / 1000))
		this.#leaseSeconds = options.leaseSeconds ?? DEFAULT_LEASE_SECONDS
	}

	/** One pass: take or renew the lease, place new rows, append one batch. */
	async pass(signal: AbortSignal): Promise<ExportPass> {
		const sink = this.#sink.identity
		const now = this.#now()
		if (!await this.#repository.acquire(this.#holder, sink, now, now + this.#leaseSeconds)) {
			this.#readBack = false
			return 'not-holder'
		}
		try {
			if (!this.#readBack) {
				const held = await this.#sink.lastSequence(signal)
				if (!await this.#repository.acknowledge(this.#holder, sink, held)) return this.#lost()
				this.#readBack = true
			}
			await this.#repository.sequence(this.#holder, sink, PLACE_LIMIT)
			const { exported } = await this.#repository.state()
			const lines = this.#batch(await this.#repository.after(exported, this.#sink.maxBatchLines))
			if (lines.length === 0) return 'idle'
			// A lease that ran out while this pass worked: another process may already append.
			if (this.#now() >= now + this.#leaseSeconds) return this.#lost()
			await this.#sink.append(lines, signal)
			const last = lines[lines.length - 1]
			if (last === undefined || !await this.#repository.advance(this.#holder, sink, exported, last.seq)) return this.#lost()
			return 'exported'
		} catch (error) {
			// The sink may hold part of what failed: ask it before the next append.
			this.#readBack = false
			throw error
		}
	}

	/** Give the lease up; the next process takes it without waiting for it to run out. */
	async release(): Promise<void> {
		this.#readBack = false
		await this.#repository.release(this.#holder)
	}

	#lost(): ExportPass {
		this.#readBack = false
		return 'not-holder'
	}

	#batch(records: readonly AuditExportRecord[]): ExportLine[] {
		const lines: ExportLine[] = []
		let bytes = 0
		for (const record of records) {
			const line = exportLine(record, this.#sink.maxLineBytes)
			const size = utf8Length(line.text)
			if (lines.length > 0 && bytes + size > this.#sink.maxBatchBytes) break
			lines.push(line)
			bytes += size
		}
		return lines
	}
}

export interface AuditExportLoopOptions {
	readonly exporter: AuditExporter
	readonly signal: AbortSignal
	/** Between passes that found nothing, and after a pass that did not hold the lease. */
	readonly idleMs?: number
	/** After a failed pass, doubling up to `maxBackoffMs`. */
	readonly backoffMs?: number
	readonly maxBackoffMs?: number
}

/**
 * Run passes until `signal` aborts, then give the lease up. A pass that exported runs the next at once, so a backlog
 * drains without waiting. A failure is logged by its message alone (an AWS answer may echo request details) and retried.
 */
export async function runAuditExport(options: AuditExportLoopOptions): Promise<void> {
	const { exporter, signal } = options
	const idleMs = options.idleMs ?? 5_000
	const backoffMs = options.backoffMs ?? 5_000
	const maxBackoffMs = options.maxBackoffMs ?? 300_000
	let failures = 0
	while (!signal.aborted) {
		let wait = idleMs
		try {
			const result = await exporter.pass(signal)
			if (failures > 0) console.info('audit export: recovered')
			failures = 0
			if (result === 'exported') continue
		} catch (error) {
			if (signal.aborted) break
			failures++
			wait = Math.min(backoffMs * 2 ** (failures - 1), maxBackoffMs)
			console.error(`audit export failed (attempt ${failures}):`, error instanceof Error ? error.message : 'unknown error')
		}
		await sleep(wait, signal)
	}
	try {
		await exporter.release()
	} catch (error) {
		console.error('audit export: releasing the lease failed:', error instanceof Error ? error.message : 'unknown error')
	}
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms)
		function done(): void {
			clearTimeout(timer)
			signal.removeEventListener('abort', done)
			resolve()
		}
		signal.addEventListener('abort', done, { once: true })
	})
}
