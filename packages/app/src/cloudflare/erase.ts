// The ops operation `erase` (ADR-0113 §5): reads, then empties for good, an object a move left outside the environment's
// data jurisdiction. Only such an object serves it: `FabrikaApplication` calls this instead of `serveOps` while its own
// id lies outside, and `serveOps` refuses the operation, so no request reaches the object of ordinary traffic.

import {
	OPS_DATA_REFUSED_STATUS,
	type OpsDataRefusal,
	type OpsEraseAck,
	type OpsEraseContents,
	opsEraseDigest,
	opsEraseEmpty,
	type OpsEraseRequest,
	parseOpsEraseAck,
	parseOpsEraseContents,
} from '@fabrika/auth-core'
import { jsonResponse } from '../errors.js'
import { MIGRATION_LEDGER, migrationLedger, type OpsStorage, tableNames } from './ops.js'

/** What the steps need of the object's storage; a Durable Object's storage has every member. */
export interface EraseStorage extends OpsStorage {
	/** `deleteAll` leaves the alarm below compatibility date 2026-02-24, which is the application's to choose. */
	deleteAlarm?(): Promise<void>
}

/**
 * One step. `erase` compares what the object holds with what a person approved before it deletes anything, and answers
 * what is left, which is nothing. An empty object is erased already, so a repeated step answers the same.
 */
export async function serveErase(storage: EraseStorage, request: OpsEraseRequest): Promise<Response> {
	const before = contentsOf(storage)
	if (request.step === 'look' || opsEraseEmpty(before)) {
		return answer({ step: request.step, contents: before })
	}
	if (opsEraseDigest(before) !== request.contents) {
		const refusal: OpsDataRefusal = { refused: 'contents_changed', table: null }
		return jsonResponse(refusal, OPS_DATA_REFUSED_STATUS)
	}
	const { deleteAll, deleteAlarm } = storage
	if (deleteAll === undefined || deleteAlarm === undefined) {
		throw new Error("the object's storage has no deleteAll or deleteAlarm; a Durable Object's storage has them")
	}
	await deleteAlarm.call(storage)
	await deleteAll.call(storage)
	const after = contentsOf(storage)
	if (!opsEraseEmpty(after)) {
		throw new Error('the object still holds data after it was erased')
	}
	return answer({ step: 'erase', contents: after })
}

function contentsOf(storage: EraseStorage): OpsEraseContents {
	const { kv } = storage
	const list = kv?.list
	if (kv === undefined || list === undefined || storage.sql.databaseSize === undefined) {
		throw new Error("the object's storage has no synchronous KV or no size; a Durable Object's storage has them")
	}
	const tables = tableNames(storage)
	const contents = parseOpsEraseContents({
		sizeBytes: storage.sql.databaseSize,
		tables: tables.map((name) => ({ name, rows: fullCount(storage, name) })),
		migrations: tables.includes(MIGRATION_LEDGER) ? migrationLedger(storage) : [],
		entries: Array.from(list.call(kv)).length,
	})
	if (contents === null) {
		throw new Error("what the object holds does not parse as the wire's contents")
	}
	return contents
}

/** Every row, not the capped count of the other views: what is deleted for good is stated in full. */
function fullCount(storage: OpsStorage, table: string): unknown {
	return storage.sql.exec(`select count(*) as count from "${table.replaceAll('"', '""')}"`).toArray()[0]?.['count']
}

function answer(ack: OpsEraseAck): Response {
	if (parseOpsEraseAck(ack) === null) {
		throw new Error("the object's answer does not parse as the wire's acknowledgement")
	}
	return jsonResponse(ack, 200)
}
