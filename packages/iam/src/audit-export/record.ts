// One exported record: a row of `auth_log` or `audit_events` as one JSON line, under the number the export gave it.
//
// The line is what an auditor reads in the sink, so its fields are named once here and never derived from the
// column list: a new column reaches the export when it is added below. `diff` and `metadata` are the stored JSON text,
// as stored, so a line carries exactly what the database holds.

/** A sign-in decision (`auth_log`), as exported. */
export interface AuthLogExportRecord {
	readonly seq: number
	readonly source: 'auth_log'
	readonly id: string
	readonly requestId: string
	readonly app: string
	readonly kind: string
	readonly principalId: string | null
	readonly credentialId: string | null
	readonly decision: string
	readonly reason: string | null
	readonly privileged: boolean
	readonly terminalId: string | null
	readonly assertedBy: string | null
	readonly clientIp: string | null
	readonly userAgent: string | null
	/** Unix seconds. */
	readonly createdAt: number
}

/** A change or an administrator's request (`audit_events`), as exported. */
export interface AuditEventExportRecord {
	readonly seq: number
	readonly source: 'audit_events'
	readonly id: string
	readonly requestId: string
	readonly principalId: string | null
	readonly principalLabel: string
	readonly credentialId: string | null
	readonly actorId: string | null
	readonly actorLabel: string | null
	readonly app: string
	readonly action: string
	readonly resourceType: string
	readonly resourceId: string | null
	/** The stored JSON text; dropped (with `truncated`) only when the line would not fit its sink. */
	readonly diff: string | null
	readonly metadata: string | null
	readonly clientIp: string | null
	readonly userAgent: string | null
	/** Unix seconds. */
	readonly createdAt: number
	readonly truncated?: true
}

export type AuditExportRecord = AuthLogExportRecord | AuditEventExportRecord

/** A record as the sink receives it: its number and its line, without the newline. */
export interface ExportLine {
	readonly seq: number
	readonly text: string
}

/**
 * The record as one line of at most `maxBytes` UTF-8 bytes. An audit event too large for its sink keeps every field
 * but `diff` and `metadata` and says it was truncated, so one oversized row never stops the export; the database
 * keeps the whole row. A line that is still too large is an error.
 */
export function exportLine(record: AuditExportRecord, maxBytes: number): ExportLine {
	const text = JSON.stringify(record)
	if (utf8Length(text) <= maxBytes) return { seq: record.seq, text }
	if (record.source === 'audit_events') {
		const truncated = JSON.stringify({ ...record, diff: null, metadata: null, truncated: true })
		if (utf8Length(truncated) <= maxBytes) return { seq: record.seq, text: truncated }
	}
	throw new Error(`audit export: record ${record.seq} does not fit one line of its sink`)
}

/** The sequence number a line the export wrote carries, or an error for a line it did not write. */
export function lineSequence(text: string): number {
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		throw new Error('audit export: the sink holds a line this export did not write')
	}
	const seq = typeof parsed === 'object' && parsed !== null && 'seq' in parsed ? parsed.seq : undefined
	if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
		throw new Error('audit export: the sink holds a line this export did not write')
	}
	return seq
}

export function utf8Length(text: string): number {
	return new TextEncoder().encode(text).byteLength
}
