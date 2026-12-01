// The audit export (ADR-0094) against both dialects: every row of `auth_log` and `audit_events` reaches the sink once,
// in the order the exporter placed them, across restarts, a lost append, a takeover of the lease and a change of sink;
// retention never deletes a row the sink does not hold.

import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { AuditExporter, type AuditSink } from '../audit-export/exporter'
import { type AuditExportRecord, type ExportLine, exportLine, lineSequence } from '../audit-export/record'
import { auditEventStatement, AuditRepository, authLogStatement, createIamRepositories, createPostgresIamRepositories } from '../db'
import { AuditExportRepository } from '../repositories/audit-export'
import { TestSqlDatabase } from './helpers/harness'
import { allMigrations } from './helpers/migrations'
import { createPostgres, hasPostgres, type PostgresFixture, postgresUrl, skipReason } from './helpers/postgres'

/** A sink in memory. `landThenFail` stores the next append and then throws, as a request that timed out after landing. */
class MemorySink implements AuditSink {
	readonly maxLineBytes = 4096
	readonly maxBatchLines = 3
	readonly maxBatchBytes = 64 * 1024
	readonly callTimeoutSeconds = 10
	/** Runs inside the next read-back, as time passing while the sink answers. */
	duringReadBack: (() => void) | undefined
	readonly lines: ExportLine[] = []
	landThenFail = false
	failBefore = false

	constructor(readonly identity: string = 'memory:one') {}

	lastSequence(): Promise<number> {
		this.duringReadBack?.()
		this.duringReadBack = undefined
		const last = this.lines[this.lines.length - 1]
		return Promise.resolve(last === undefined ? 0 : lineSequence(last.text))
	}

	append(lines: readonly ExportLine[]): Promise<void> {
		if (this.failBefore) return Promise.reject(new Error('sink unavailable'))
		this.lines.push(...lines)
		if (this.landThenFail) {
			this.landThenFail = false
			return Promise.reject(new Error('timed out'))
		}
		return Promise.resolve()
	}

	records(): AuditExportRecord[] {
		return this.lines.map((line) => JSON.parse(line.text))
	}
}

interface Backend {
	readonly db: SqlDatabase
	readonly audit: AuditRepository
	close(): Promise<void>
}

const signal = new AbortController().signal
let clock = 1_000_000

function exporter(repository: AuditExportRepository, sink: AuditSink, holder: string): AuditExporter {
	return new AuditExporter({ repository, sink, holder, now: () => clock, leaseSeconds: 60 })
}

/** Pass until the exporter finds nothing to export. */
async function drain(target: AuditExporter): Promise<void> {
	for (let pass = 0; pass < 100; pass++) {
		if (await target.pass(signal) !== 'exported') return
	}
	throw new Error('the export did not settle')
}

async function signIn(db: SqlDatabase, requestId: string): Promise<void> {
	await authLogStatement(db, {
		requestId,
		app: 'vozka',
		kind: 'authenticate',
		principalId: null,
		decision: 'allow',
		client: { ip: '198.51.100.7', userAgent: 'Mozilla/5.0' },
	}).run()
}

async function change(db: SqlDatabase, requestId: string, metadata: unknown = { note: 'x' }): Promise<void> {
	await auditEventStatement(db, {
		requestId,
		principalId: null,
		principalLabel: 'admin@example.com',
		app: 'vozka',
		action: 'iam.grant.create',
		resourceType: 'grant',
		resourceId: requestId,
		metadata,
	}).run()
}

function requestIds(sink: MemorySink): string[] {
	return sink.records().map((record) => record.requestId)
}

function suite(name: string, open: () => Promise<Backend>): void {
	describe(name, () => {
		let backend: Backend
		let repository: AuditExportRepository
		beforeAll(async () => {
			backend = await open()
			repository = new AuditExportRepository(backend.db)
		})
		afterAll(async () => {
			await backend.close()
		})
		const reset = async (sink: MemorySink): Promise<void> => {
			await backend.db.prepare('DELETE FROM auth_log').run()
			await backend.db.prepare('DELETE FROM audit_events').run()
			await backend.db.prepare('UPDATE audit_export_state SET sink = NULL, sequenced = 0, exported = 0, holder = NULL, lease_until = 0').run()
			await repository.configure(sink.identity)
			clock += 1_000
		}

		test('every row of both tables reaches the sink once, numbered in order, with its columns', async () => {
			const sink = new MemorySink()
			await reset(sink)
			await signIn(backend.db, 'r1')
			await change(backend.db, 'r2')
			await signIn(backend.db, 'r3')
			await change(backend.db, 'r4')
			await drain(exporter(repository, sink, 'a'))
			expect(requestIds(sink).sort()).toEqual(['r1', 'r2', 'r3', 'r4'])
			expect(sink.records().map((record) => record.seq)).toEqual([1, 2, 3, 4])
			const login = sink.records().find((record) => record.source === 'auth_log')
			expect(login).toMatchObject({
				app: 'vozka',
				kind: 'authenticate',
				decision: 'allow',
				clientIp: '198.51.100.7',
				userAgent: 'Mozilla/5.0',
				privileged: false,
			})
			const event = sink.records().find((record) => record.source === 'audit_events')
			expect(event).toMatchObject({ action: 'iam.grant.create', principalLabel: 'admin@example.com', metadata: '{"note":"x"}' })
			expect(await repository.state()).toMatchObject({ sequenced: 4, exported: 4 })
		})

		test('a row that commits after later ids were exported still reaches the sink', async () => {
			const sink = new MemorySink()
			await reset(sink)
			const insert = (id: number) =>
				backend.db
					.prepare(
						"INSERT INTO auth_log (id, request_id, app, kind, decision, privileged, created_at) VALUES (?, ?, 'vozka', 'authenticate', 'allow', 0, ?)",
					)
					.bind(id, `late-${id}`, clock)
					.run()
			await insert(900_002)
			await drain(exporter(repository, sink, 'a'))
			// An identity taken before the exported row's, committed after it.
			await insert(900_001)
			await drain(exporter(repository, sink, 'a'))
			expect(requestIds(sink)).toEqual(['late-900002', 'late-900001'])
		})

		test('a restart appends nothing twice and goes on with new rows', async () => {
			const sink = new MemorySink()
			await reset(sink)
			await signIn(backend.db, 'r1')
			await change(backend.db, 'r2')
			const first = exporter(repository, sink, 'a')
			await drain(first)
			await first.release()
			await signIn(backend.db, 'r3')
			await drain(exporter(repository, sink, 'b'))
			expect(requestIds(sink)).toEqual(['r1', 'r2', 'r3'])
		})

		test('an append that landed but failed is read back, not sent again', async () => {
			const sink = new MemorySink()
			await reset(sink)
			for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) await signIn(backend.db, id)
			const target = exporter(repository, sink, 'a')
			sink.landThenFail = true
			await expect(target.pass(signal)).rejects.toThrow('timed out')
			// The database still says nothing was exported; the sink holds the first batch.
			expect((await repository.state()).exported).toBe(0)
			await drain(target)
			expect(requestIds(sink)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5'])
		})

		test('an append that failed before landing is sent again', async () => {
			const sink = new MemorySink()
			await reset(sink)
			await signIn(backend.db, 'r1')
			const target = exporter(repository, sink, 'a')
			sink.failBefore = true
			await expect(target.pass(signal)).rejects.toThrow('sink unavailable')
			sink.failBefore = false
			await drain(target)
			expect(requestIds(sink)).toEqual(['r1'])
		})

		test('one process exports while it holds the lease; another takes over once it runs out, and the first then writes nothing', async () => {
			const sink = new MemorySink()
			await reset(sink)
			for (const id of ['r1', 'r2', 'r3', 'r4']) await signIn(backend.db, id)
			const a = exporter(repository, sink, 'a')
			const b = exporter(repository, sink, 'b')
			expect(await a.pass(signal)).toBe('exported')
			expect(await b.pass(signal)).toBe('not-holder')
			clock += 120
			// `a` crashed after this append, before its record: `b` reads the sink back.
			sink.lines.push(...(await repository.after((await repository.state()).exported, 1)).map((record) => exportLine(record, 4096)))
			await drain(b)
			expect(requestIds(sink)).toEqual(['r1', 'r2', 'r3', 'r4'])
			// `a` wakes up: its lease is gone, so it neither places nor records anything.
			expect(await a.pass(signal)).toBe('not-holder')
			await signIn(backend.db, 'r5')
			expect(await repository.sequence('a', sink.identity, 10)).toBe(1)
			expect((await backend.db.prepare("SELECT export_seq FROM auth_log WHERE request_id = 'r5'").first<{ export_seq: unknown }>())?.export_seq)
				.toBeNull()
			expect(await repository.advance('a', sink.identity, 4, 99)).toBe(false)
			await drain(b)
			expect(requestIds(sink)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5'])
		})

		test('a lease that runs out while a pass works stops it before the append, and the next pass reads the sink back', async () => {
			const sink = new MemorySink()
			await reset(sink)
			await signIn(backend.db, 'r1')
			const target = exporter(repository, sink, 'a')
			sink.duringReadBack = () => {
				clock += 61
			}
			expect(await target.pass(signal)).toBe('not-holder')
			expect(sink.lines).toEqual([])
			let readBacks = 0
			sink.duringReadBack = () => {
				readBacks++
			}
			await drain(target)
			expect(readBacks).toBe(1)
			expect(requestIds(sink)).toEqual(['r1'])
			expect(() => new AuditExporter({ repository, sink, holder: 'c', leaseSeconds: 19 })).toThrow('outlast two of the sink')
		})

		test('a new sink receives every row the database still keeps', async () => {
			const first = new MemorySink('memory:one')
			await reset(first)
			await signIn(backend.db, 'r1')
			await change(backend.db, 'r2')
			await drain(exporter(repository, first, 'a'))
			const second = new MemorySink('memory:two')
			await repository.configure(second.identity)
			// A process still configured with the old sink no longer exports.
			expect(await exporter(repository, first, 'old').pass(signal)).toBe('not-holder')
			clock += 120
			await drain(exporter(repository, second, 'b'))
			expect(requestIds(second).sort()).toEqual(['r1', 'r2'])
		})

		test('retention keeps what the sink does not hold, and prunes freely once no sink is configured', async () => {
			const sink = new MemorySink()
			await reset(sink)
			await signIn(backend.db, 'r1')
			await change(backend.db, 'r2')
			const future = Math.floor(Date.now() / 1000) + 3600
			expect(await backend.audit.pruneAuthLog(future)).toBe(0)
			expect(await backend.audit.pruneAuditEvents(future)).toBe(0)
			await drain(exporter(repository, sink, 'a'))
			await signIn(backend.db, 'r3')
			expect(await backend.audit.pruneAuthLog(future)).toBe(1)
			expect(await backend.audit.pruneAuditEvents(future)).toBe(1)
			await repository.configure(null)
			expect(await backend.audit.pruneAuthLog(future)).toBe(1)
		})

		test('an audit event too large for one line keeps its fields but its diff and metadata', async () => {
			const sink = new MemorySink()
			await reset(sink)
			await change(backend.db, 'big', { blob: 'x'.repeat(8192) })
			await drain(exporter(repository, sink, 'a'))
			expect(sink.records()).toMatchObject([{ requestId: 'big', metadata: null, diff: null, truncated: true }])
		})
	})
}

suite('the audit export on SQLite', () => {
	const sqlite = new Database(':memory:')
	sqlite.exec(allMigrations())
	const db = new TestSqlDatabase(sqlite)
	return Promise.resolve({ db, audit: createIamRepositories(db).audit, close: () => Promise.resolve(sqlite.close()) })
})

if (!hasPostgres) console.warn(`audit-export.test.ts ${skipReason}`)
describe.skipIf(!hasPostgres)('on Postgres', () => {
	let fixture: PostgresFixture | null = null
	suite('the audit export on Postgres', async () => {
		if (postgresUrl === null) throw new Error('unreachable: skipped without Postgres')
		fixture = await createPostgres('iam_audit_export')
		const pool = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 4 })
		return {
			db: pool,
			audit: createPostgresIamRepositories(pool).audit,
			close: async () => {
				await pool.close()
				await fixture?.close()
			},
		}
	})
})
