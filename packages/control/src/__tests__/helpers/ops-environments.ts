// A fake of every environment's application objects as Control sees them over the ops channel: a published state per
// object judged by the wire's own rule, a database that dumps into a few parts, import targets (`rehearsal` and any
// clone) that import like the object's importer, a migration ledger the `migrate` request extends, and an original that
// rewinds like the object's restore steps. Its answers are the wire's shapes, so Control's records of them parse again.

import {
	OPS_DUMP_PART_SIZE,
	OPS_EMPTY_TABLE_HASH,
	type OpsDataRefusalReason,
	type OpsDumpCursor,
	type OpsDumpManifest,
	type OpsDumpTable,
	type OpsEraseAck,
	type OpsEraseContents,
	opsEraseDigest,
	opsEraseEmpty,
	type OpsEraseRequest,
	type OpsExportPartAck,
	type OpsExportRequest,
	opsImportDigest,
	type OpsImportRequest,
	type OpsInspectRequest,
	type OpsMigrateRequest,
	type OpsMigration,
	type OpsMigrationFailureReason,
	type OpsMigrationRecord,
	type OpsPublishedState,
	type OpsRestoreRequest,
	type OpsStateAck,
	type OpsStateRequest,
	opsTransitionRefused,
	type OpsUploadedPart,
	parseOpsDumpManifest,
	sha256Hex,
} from '@fabrika/auth-core'
import { expect } from 'bun:test'
import type {
	OpsAnswer,
	OpsDataAnswer,
	OpsExportAck,
	OpsFencedAnswer,
	OpsImportAck,
	OpsInspection,
	OpsMigrateAnswer,
	OpsRestoreAck,
	OpsTarget,
	OpsTransport,
} from '../../data-operations'

/** The environment `requests()` lists by default, and the framework release every fake object runs. */
export const FAKE_ENV = 'prod'
export const GATED = '0.9.0'
const ENV = FAKE_ENV
const BOOT_FAILED_AT = '2027-01-15T08:00:00.000Z'

const digest = (text: string): string => sha256Hex(text)

export type Sent =
	| { readonly op: 'inspect'; readonly env: string; readonly object: string }
	| { readonly op: 'state'; readonly env: string; readonly object: string; readonly generation: number; readonly mode: string }
	| { readonly op: 'export'; readonly env: string; readonly step: string; readonly generation: number | null; readonly part?: number }
	| {
		readonly op: 'import'
		readonly env: string
		readonly object: string
		readonly step: string
		readonly generation: number
		readonly part?: number
	}
	| {
		readonly op: 'restore'
		readonly env: string
		readonly object: string
		readonly step: string
		readonly generation: number | null
		readonly sentinel: string
		/** The migration record an in-place rewind names; `null` for a side restore's step. */
		readonly record: string | null
		/** The target an `arm` names; `null` for every other step. */
		readonly target: string | null
	}
	| { readonly op: 'migrate'; readonly env: string; readonly object: string; readonly generation: number }
	| { readonly op: 'erase'; readonly env: string; readonly object: string; readonly step: string }

/** What the fake does with one request: answer it, apply it and lose the answer, never receive it, or refuse it. */
export type Fault = 'down' | 'lose' | 'not_served' | { readonly refused: OpsDataRefusalReason; readonly table?: string }

/** A dump as the provider's export job leaves it in the bucket. */
export interface ExportedDump {
	readonly manifest: OpsDumpManifest
	readonly parts: readonly OpsExportPartAck[]
}

/** An import target's KV marker: the backup it loads and the parts it holds. */
interface Marker {
	readonly dump: string
	readonly loaded: Set<number>
}

/** An import target other than `rehearsal`: its marker, whether it holds tables, and the backup it completed. */
interface ImportTarget {
	marker: Marker | null
	tables: boolean
	completed: string | null
}

/** What an original's restore steps keep: each operation's sentinel with what its `prepare` answered. */
interface Rewind {
	readonly sentinels: Map<string, { readonly current: string; readonly target: string }>
	/** How many `arm`s it received. */
	arms: number
}

/**
 * Every environment's objects as Control sees them: a published state per object judged by the wire's own rule, a
 * database that dumps into `parts` parts, and a `rehearsal` target that imports like the object's importer. Its answers
 * are the wire's shapes, so Control's records of them parse again.
 */
export class FakeEnvironments implements OpsTransport {
	readonly published = new Map<string, OpsPublishedState>()
	readonly sent: Sent[] = []
	fault: (sent: Sent) => Fault | undefined | Promise<Fault | undefined> = () => undefined
	parts = 3
	/** The parts whose rows have a deferred foreign key, which the link pass sets. */
	deferred = new Set([2])
	/** Export `begin`s answered: each starts another upload. */
	begins = 0
	/**
	 * Per object, the generation its current stretch of modes that write nothing began at; `open` ends it (ADR-0070 §2).
	 */
	readonly stretches = new Map<string, number>()
	/** Each dump's recorded `begin`: as the exporter, a retried one replays it and a step outside its stretch is refused. */
	readonly dumps = new Map<string, { readonly since: number; readonly uploadId: string }>()
	rehearsal: { marker: Marker | null; tables: boolean } = { marker: null, tables: false }
	/** The application object's migration ledger, which `inspect` reports and `migrate` extends. */
	ledger: OpsMigration[] = []
	/** The migration ledger and a column of each table's DDL a dump's manifest states; a change is a changed schema. */
	dumpLedger: OpsMigration[] = []
	dumpColumn = 'id'
	/** The release and contract digest a dump's manifest states. */
	dumpRelease = GATED
	dumpContract = 'contract'
	/** The application migrations the deployed release bundles: `migrate` applies the ones the ledger lacks. */
	bundled: string[] = []
	/** The checksum each bundled file's ledger row records, as the object hashes the file's text; `digest(name)` by default. */
	readonly checksums = new Map<string, string>()
	/**
	 * Why the deployed version's migrating boot fails (ADR-0069 §3): `migrate` answers its 422 with the record, and a
	 * `committed` one applies the files first.
	 */
	failure: OpsMigrationFailureReason | null = null
	/** The deployed Worker version's id, which every `migrate` answer names; each `deployVersion` uploads a new one. */
	version = 'version-0001'
	/** The version the last `deployVersion` replaced, which still answers the next `previousAnswers` `migrate` requests. */
	previous: { readonly bundled: readonly string[]; readonly failure: OpsMigrationFailureReason | null; readonly version: string } | null = null
	previousAnswers = 0
	/** A failed migrating boot succeeds when its version retries it (the record put lands after all): it answers `ok`. */
	recovers = false
	/** Whether the Worker has the version metadata binding: without it, every answer names the version `null`. */
	versioned = true
	/** Whether the application fails to boot: `migrate` then answers the 500 a failed boot is, which reads as unreachable. */
	bootFails = false
	/** The objects whose view reports a failed boot. */
	readonly bootFailures = new Set<string>()
	/** Each object's own migration ledger, where it is not `ledger`. */
	readonly ledgers = new Map<string, OpsMigration[]>()
	/** The object the deployed version sends ordinary traffic to; a restore step refuses it as `serving_object`. */
	serving = 'application'
	/** Import targets other than `rehearsal`, by object. */
	readonly imports = new Map<string, ImportTarget>()
	readonly rewinds = new Map<string, Rewind>()
	/** Whether an `arm` resets the object, rewinding its KV (so its sentinel) and its ledger to `rewoundLedger`. */
	resets = true
	rewoundLedger: OpsMigration[] | null = null
	/**
	 * The rows each table of an object dumps, 3 unless set; a reset sets the rewound object's to `rewoundRows`, and a clone's
	 * completed import of a dump this fake exported sets the clone's to that dump's.
	 */
	readonly rows = new Map<string, number>()
	rewoundRows: number | null = null
	/** The bookmark a failed migration's record names; `null` where the runtime has none. */
	recordBookmark: string | null = RECORD_BOOKMARK
	/** Whether the target time lies outside the recovery window. */
	bookmarkUnavailable = false
	/**
	 * The rows the migrations wrote into each table of a clone, which a `begin` that asks answers as `seeded` (ADR-0099);
	 * `null` for a release before the field, whose `begin` answers none.
	 */
	seededRows: number | null = 3
	/** Whether the rows the migrations wrote differ from the backup's while their count matches: another hash. */
	seededEdited = false
	/** Whether the export's part answers and the importer's `seeded` state stable hashes (ADR-0070 §4), as a release with them does. */
	stableHashes = false
	/** Whether the rows the migrations wrote differ from the backup's also without their time- and random-defaulted columns. */
	seededStableEdited = false
	/** The digest a clone's import steps must name, as the importer holds them to the uploaded manifest; `null`: any. */
	importDigest: string | null = null
	/** The manifest each export wrote beside its parts, by `<object>/<dump>`, as the object writes it to the files bucket. */
	readonly manifests = new Map<string, OpsDumpManifest>()
	/** The objects the deployed version lists, which the channel alone reaches (the uniform refusal otherwise); `null`: any. */
	listed: ReadonlySet<string> | null = null

	/** What an object outside the jurisdiction holds, where it is not the fake's default; an erased one holds nothing. */
	readonly outside = new Map<string, OpsEraseContents>()

	/** `application` holds its dumped tables and its ledger; any other object never booted. */
	heldOutside(object: string): OpsEraseContents {
		const held = this.outside.get(object)
		if (held !== undefined) return held
		if (object !== 'application') return NOTHING_HELD
		const tables = Array.from({ length: this.parts }, (_, index) => ({ name: `t${index + 1}`, rows: this.rows.get(object) ?? 3 }))
		return { sizeBytes: 4096, tables, migrations: this.ledgers.get(object) ?? this.ledger, entries: 2 }
	}

	async erase(target: OpsTarget, request: OpsEraseRequest): Promise<OpsDataAnswer<OpsEraseAck>> {
		const sent: Sent = { op: 'erase', env: target.env, object: request.object, step: request.step }
		this.sent.push(sent)
		const fault = await this.fault(sent)
		if (fault === 'down') return { kind: 'unavailable', reason: 'unreachable' }
		if (fault === 'not_served') return { kind: 'unavailable', reason: 'not_served' }
		if (typeof fault === 'object') return { kind: 'refused', refusal: { refused: fault.refused, table: fault.table ?? null } }
		const held = this.heldOutside(request.object)
		if (request.step === 'erase' && !opsEraseEmpty(held)) {
			if (opsEraseDigest(held) !== request.contents) return refusal('contents_changed')
			this.outside.set(request.object, NOTHING_HELD)
		}
		if (fault === 'lose') return { kind: 'unavailable', reason: 'unreachable' }
		return { kind: 'ok', value: { step: request.step, contents: this.heldOutside(request.object) } }
	}

	private unlisted(object: string): boolean {
		return this.listed !== null && !this.listed.has(object)
	}

	/**
	 * A deploy of a version bundling `bundled`, whose migrating boot fails with `failure`. Cloudflare updates an active
	 * object deferred, so the version it replaces answers the next `previousAnswers` `migrate` requests.
	 */
	deployVersion(bundled: readonly string[], failure: OpsMigrationFailureReason | null = null, previousAnswers = 0): void {
		this.previous = { bundled: this.bundled, failure: this.failure, version: this.version }
		this.previousAnswers = previousAnswers
		this.bundled = [...bundled]
		this.failure = failure
		this.version = `version-${String(Number(this.version.slice('version-'.length)) + 1).padStart(4, '0')}`
	}

	async inspect(target: OpsTarget, request: OpsInspectRequest): Promise<OpsAnswer<OpsInspection>> {
		const sent: Sent = { op: 'inspect', env: target.env, object: request.object }
		this.sent.push(sent)
		if ((await this.fault(sent)) === 'down') return { kind: 'unavailable', reason: 'unreachable' }
		if (this.unlisted(request.object)) return { kind: 'unavailable', reason: 'channel_refused' }
		const published = this.published.get(key(target, request.object))
		return {
			kind: 'ok',
			value: {
				content: false,
				view: {
					release: GATED,
					maintenance: published === undefined ? { mode: 'open', generation: null, published: false } : { ...published, published: true },
					database: { sizeBytes: 4096, tables: [] },
					migrations: this.ledgers.get(request.object) ?? this.ledger,
					scheduler: { alarm: null },
					jobs: [],
					files: [],
					webhooks: [],
					bootFailure: this.bootFails || this.bootFailures.has(request.object) ? { at: BOOT_FAILED_AT } : null,
				},
			},
		}
	}

	async state(target: OpsTarget, request: OpsStateRequest): Promise<OpsFencedAnswer<OpsStateAck>> {
		const sent: Sent = { op: 'state', env: target.env, object: request.object, generation: request.generation, mode: request.mode }
		this.sent.push(sent)
		const fault = await this.fault(sent)
		if (fault === 'down') return { kind: 'unavailable', reason: 'unreachable' }
		if (fault === 'not_served') return { kind: 'unavailable', reason: 'not_served' }
		if (this.unlisted(request.object)) return { kind: 'unavailable', reason: 'channel_refused' }
		const current = this.published.get(key(target, request.object)) ?? null
		if (opsTransitionRefused(current, request)) return { kind: 'stale', published: current }
		this.published.set(key(target, request.object), { generation: request.generation, mode: request.mode })
		if (request.mode === 'open') this.stretches.delete(key(target, request.object))
		else if (current === null || current.mode === 'open') this.stretches.set(key(target, request.object), request.generation)
		if (fault === 'lose') return { kind: 'unavailable', reason: 'unreachable' }
		return { kind: 'ok', value: { generation: request.generation, mode: request.mode, stillRunning: 0 } }
	}

	/**
	 * Boots the object and applies the bundled migrations its ledger lacks, only under the published generation and not
	 * in `inspect`; a failed boot answers the 500 that reads as unreachable, and a failed migrating boot its 422.
	 */
	async migrate(target: OpsTarget, request: OpsMigrateRequest): Promise<OpsMigrateAnswer> {
		const sent: Sent = { op: 'migrate', env: target.env, object: request.object, generation: request.generation }
		this.sent.push(sent)
		const fault = await this.fault(sent)
		if (fault === 'down' || this.bootFails || this.bootFailures.has(request.object)) return { kind: 'unavailable', reason: 'unreachable' }
		if (fault === 'not_served') return { kind: 'unavailable', reason: 'not_served' }
		if (this.unlisted(request.object)) return { kind: 'unavailable', reason: 'channel_refused' }
		const published = this.published.get(key(target, request.object)) ?? null
		if (published === null || published.generation !== request.generation || published.mode === 'inspect') return { kind: 'stale', published }
		const ledger = this.ledgers.get(request.object) ?? this.ledger
		const answering = this.previous !== null && this.previousAnswers > 0
			? this.previous
			: { bundled: this.bundled, failure: this.failure, version: this.version }
		if (answering !== this.previous) this.previous = null
		else this.previousAnswers--
		const failure = this.recovers ? null : answering.failure
		const applied = new Set(ledger.map((row) => row.name))
		const pending = answering.bundled.filter((name) => !applied.has(name))
		if (failure !== 'rolled_back' && failure !== 'record_unwritable') {
			for (const name of pending) ledger.push({ bundle: 'app', name, checksum: this.checksumOf(name), appliedAt: BOOT_FAILED_AT })
		}
		if (fault === 'lose') return { kind: 'unavailable', reason: 'unreachable' }
		const version = this.versioned ? answering.version : null
		if (failure !== null) {
			const files = (pending.length > 0 ? pending : answering.bundled).map((name) => ({ bundle: 'app', name, checksum: this.checksumOf(name) }))
			const record = { ...failedRecord(failure, files, version), bookmark: this.recordBookmark }
			return { kind: 'failed', failure: { refused: 'migration_failed', reason: failure, record, version } }
		}
		return { kind: 'ok', value: { generation: request.generation, migrations: [...ledger], record: null, version } }
	}

	private checksumOf(name: string): string {
		return this.checksums.get(name) ?? digest(name)
	}

	async export(target: OpsTarget, request: OpsExportRequest): Promise<OpsDataAnswer<OpsExportAck>> {
		const sent: Sent = {
			op: 'export',
			env: target.env,
			step: request.step,
			generation: request.generation,
			...(request.step === 'part' ? { part: request.part } : {}),
		}
		this.sent.push(sent)
		const fault = await this.fault(sent)
		if (fault === 'down') return { kind: 'unavailable', reason: 'unreachable' }
		if (fault === 'not_served') return { kind: 'unavailable', reason: 'not_served' }
		if (typeof fault === 'object') return { kind: 'refused', refusal: { refused: fault.refused, table: fault.table ?? null } }
		// A diagnostic step runs in any mode (ADR-0070 §2); Control sends only its `begin`, for the bookmark.
		if (!request.consistent && request.step === 'begin') return this.exportAnswer(request, 0)
		const published = this.published.get(key(target, request.object)) ?? null
		if (published === null || published.generation !== request.generation) return { kind: 'stale', published }
		if (published.mode === 'open') return { kind: 'refused', refusal: { refused: 'wrong_mode', table: null } }
		const since = this.stretches.get(key(target, request.object))
		const begun = this.dumps.get(request.dump)
		if (since === undefined) return { kind: 'refused', refusal: { refused: 'wrong_mode', table: null } }
		if (begun !== undefined && (begun.since !== since || (request.step !== 'begin' && request.uploadId !== begun.uploadId))) {
			return { kind: 'refused', refusal: { refused: 'ledger_mismatch', table: null } }
		}
		if (begun === undefined && request.step !== 'begin') return { kind: 'refused', refusal: { refused: 'ledger_mismatch', table: null } }
		const answer: OpsDataAnswer<OpsExportAck> = begun !== undefined && request.step === 'begin'
			? { kind: 'ok', value: { step: 'begin', uploadId: begun.uploadId, bookmark: 'bookmark-0001' } }
			: this.exportAnswer(request, since)
		return fault === 'lose' ? { kind: 'unavailable', reason: 'unreachable' } : answer
	}

	/** What the provider's export job leaves of the object at `bookmark`: the dump the object's own export would write. */
	exportedDump(source: { readonly object: string; readonly dump: string; readonly bookmark: string }): ExportedDump {
		const { object, dump, bookmark } = source
		const scope = { object, dump, generation: 0, consistent: true, uploadId: 'job' }
		const parts = Array.from({ length: this.parts }, (_, index) => {
			const part = index + 1
			const answer = this.exportAnswer({ ...scope, step: 'part', part, cursor: part === 1 ? null : cursorAt(part) }, 0)
			if (answer.kind !== 'ok' || answer.value.step !== 'part') throw new Error('the fake dumped no part')
			return answer.value
		})
		const uploaded = parts.map((part) => part.uploaded)
		const answer = this.exportAnswer({ ...scope, step: 'complete', bookmark, parts: uploaded, tables: parts.flatMap((part) => part.tables) }, 0)
		if (answer.kind !== 'ok' || answer.value.step !== 'complete') throw new Error('the fake completed no dump')
		return { manifest: answer.value.manifest, parts }
	}

	/** Part `part`'s table as the export answers it: with its stable hash when the release states one. */
	private answered(part: number, rows: number): OpsDumpTable {
		const dumped = table(part, rows)
		return this.stableHashes ? { ...dumped, stableHash: rows === 0 ? dumped.hash : digest(`stable t${part} ${rows}`) } : dumped
	}

	private exportAnswer(request: OpsExportRequest, since: number): OpsDataAnswer<OpsExportAck> {
		const rows = this.rows.get(request.object) ?? 3
		switch (request.step) {
			case 'begin': {
				this.begins++
				const uploadId = `upload-${this.begins}`
				this.dumps.set(request.dump, { since, uploadId })
				return { kind: 'ok', value: { step: 'begin', uploadId, bookmark: 'bookmark-0001' } }
			}
			case 'part': {
				expect(request.cursor).toEqual(request.part === 1 ? null : cursorAt(request.part))
				const next = request.part < this.parts ? cursorAt(request.part + 1) : null
				return {
					kind: 'ok',
					value: { step: 'part', uploaded: uploadedPart(request.part, this.parts), tables: [this.answered(request.part, rows)], next },
				}
			}
			case 'complete': {
				const parts = Array.from({ length: this.parts }, (_, index) => uploadedPart(index + 1, this.parts))
				expect(request.parts).toEqual(parts)
				expect(request.tables).toEqual(parts.map((part) => this.answered(part.part, rows)))
				const manifest = parseOpsDumpManifest({
					format: 1,
					dump: request.dump,
					object: request.object,
					consistent: request.consistent,
					createdAt: '2027-01-15T08:00:00.000Z',
					bookmark: request.bookmark,
					release: this.dumpRelease,
					contractDigest: `sha256:${digest(this.dumpContract)}`,
					ddl: request.tables.map((dumped) => ({
						type: 'table',
						name: dumped.name,
						table: dumped.name,
						sql: `CREATE TABLE ${dumped.name} (${this.dumpColumn})`,
					})),
					migrations: this.dumpLedger,
					tables: request.tables.map(({ name, rows: count, hash }) => ({ name, rows: count, hash })),
					parts: request.parts.map(({ part, size, sha256 }) => ({ part, size, sha256 })),
				})
				if (manifest === null) throw new Error('the fake wrote a manifest the wire refuses')
				this.manifests.set(`${request.object}/${request.dump}`, manifest)
				return { kind: 'ok', value: { step: 'complete', manifest } }
			}
		}
	}

	async import(target: OpsTarget, request: OpsImportRequest): Promise<OpsDataAnswer<OpsImportAck>> {
		const sent: Sent = {
			op: 'import',
			env: target.env,
			object: request.object,
			step: request.step,
			generation: request.generation,
			...(request.step === 'part' || request.step === 'link' ? { part: request.part } : {}),
		}
		this.sent.push(sent)
		const fault = await this.fault(sent)
		if (fault === 'down') return { kind: 'unavailable', reason: 'unreachable' }
		if (typeof fault === 'object') return { kind: 'refused', refusal: { refused: fault.refused, table: fault.table ?? null } }
		if (this.unlisted(request.object)) return { kind: 'unavailable', reason: 'channel_refused' }
		const published = this.published.get(key(target, request.object)) ?? null
		if (published === null || published.generation !== request.generation) return { kind: 'stale', published }
		if (published.mode !== 'inspect') return refusal('wrong_mode')
		const answer = this.importAnswer(request)
		return fault === 'lose' ? { kind: 'unavailable', reason: 'unreachable' } : answer
	}

	private importAnswer(request: OpsImportRequest): OpsDataAnswer<OpsImportAck> {
		if (request.object !== 'rehearsal') return this.cloneAnswer(request)
		const target = this.rehearsal
		if (request.step === 'discard') {
			if (target.marker === null) return refusal('no_import')
			this.rehearsal = { marker: null, tables: false }
			return { kind: 'ok', value: { step: 'discard' } }
		}
		if (request.step === 'begin') {
			if ((target.marker !== null && target.marker.dump !== request.source.dump) || (target.marker === null && target.tables)) {
				return refusal('not_fresh')
			}
			this.rehearsal = { marker: target.marker ?? { dump: request.source.dump, loaded: new Set() }, tables: true }
			return { kind: 'ok', value: { step: 'begin', parts: this.parts } }
		}
		const marker = target.marker
		if (marker === null || marker.dump !== request.source.dump) return refusal('no_import')
		switch (request.step) {
			case 'part':
				marker.loaded.add(request.part)
				return { kind: 'ok', value: { step: 'part', part: request.part, rows: 3, deferred: this.deferred.has(request.part) ? 2 : 0 } }
			case 'link':
				if (marker.loaded.size !== this.parts) return refusal('part_mismatch')
				return { kind: 'ok', value: { step: 'link', part: request.part, rows: 2 } }
			case 'verify': {
				// Two steps: every table but the last, then the last.
				if (request.cursor === null && this.parts > 1) {
					const verified = Array.from({ length: this.parts - 1 }, (_, index) => table(index + 1))
					return { kind: 'ok', value: { step: 'verify', tables: verified, next: { ...cursorAt(this.parts), after: '7', rows: 1, hash: digest('x') } } }
				}
				return { kind: 'ok', value: { step: 'verify', tables: [table(this.parts)], next: null } }
			}
			case 'complete':
				throw new Error('a rehearsal never completes the import: complete clears the marker discard needs')
		}
	}

	/** An import into a clone, which `complete` finishes like the object's importer: the marker goes, a receipt stays. */
	private cloneAnswer(request: OpsImportRequest): OpsDataAnswer<OpsImportAck> {
		const target = this.imports.get(request.object) ?? { marker: null, tables: false, completed: null }
		this.imports.set(request.object, target)
		if (request.step === 'discard') {
			if (target.marker === null) return refusal('no_import')
			this.imports.set(request.object, { marker: null, tables: false, completed: null })
			return { kind: 'ok', value: { step: 'discard' } }
		}
		if (this.importDigest !== null && request.digest !== this.importDigest) {
			return refusal('digest_mismatch')
		}
		// Like the importer, every step that names a digest holds the manifest it reads now to it.
		const read = this.manifests.get(`${request.source.object}/${request.source.dump}`)
		if (request.digest !== undefined && read !== undefined && opsImportDigest(read) !== request.digest) {
			return refusal('digest_mismatch')
		}
		if (request.step === 'begin') {
			if ((target.marker !== null && target.marker.dump !== request.source.dump) || (target.marker === null && target.tables)) {
				return refusal('not_fresh')
			}
			target.marker ??= { dump: request.source.dump, loaded: new Set() }
			target.tables = true
			const written = (index: number): OpsDumpTable => {
				const rows = this.answered(index + 1, this.seededRows ?? 0)
				const edited = this.seededEdited ? { ...rows, hash: digest(`edited t${index + 1}`) } : rows
				return this.seededStableEdited ? { ...edited, stableHash: digest(`edited stable t${index + 1}`) } : edited
			}
			const seeded = request.seeded === true && this.seededRows !== null
				? { seeded: Array.from({ length: this.parts }, (_, index) => written(index)) }
				: {}
			return { kind: 'ok', value: { step: 'begin', parts: this.parts, ...seeded } }
		}
		const marker = target.marker
		if (marker === null || marker.dump !== request.source.dump) {
			if (request.step === 'complete' && target.completed === request.source.dump) {
				return { kind: 'ok', value: { step: 'complete', source: request.source } }
			}
			return refusal('no_import')
		}
		switch (request.step) {
			case 'part':
				marker.loaded.add(request.part)
				return { kind: 'ok', value: { step: 'part', part: request.part, rows: 3, deferred: this.deferred.has(request.part) ? 2 : 0 } }
			case 'link':
				if (marker.loaded.size !== this.parts) return refusal('part_mismatch')
				return { kind: 'ok', value: { step: 'link', part: request.part, rows: 2 } }
			case 'verify': {
				const next = { ...cursorAt(this.parts), after: '7', rows: 1, hash: digest('x') }
				if (request.cursor === null && this.parts > 1) {
					const verified = Array.from({ length: this.parts - 1 }, (_, index) => table(index + 1))
					return { kind: 'ok', value: { step: 'verify', tables: verified, next } }
				}
				// Like the importer, only the cursor it handed out goes on.
				if (request.cursor !== null && !Bun.deepEquals(request.cursor, next)) return refusal('verify_mismatch')
				return { kind: 'ok', value: { step: 'verify', tables: [table(this.parts)], next: null } }
			}
			case 'complete': {
				if (marker.loaded.size !== this.parts) return refusal('part_mismatch')
				this.imports.set(request.object, { marker: null, tables: true, completed: request.source.dump })
				const loaded = this.manifests.get(`${request.source.object}/${request.source.dump}`)
				if (loaded !== undefined) this.rows.set(request.object, loaded.tables[0]?.rows ?? 0)
				return { kind: 'ok', value: { step: 'complete', source: request.source } }
			}
		}
	}

	/**
	 * The original's restore steps as `cloudflare/restore.ts` serves them: `prepare` and `arm` under the published
	 * generation, refused on the serving object and outside `inspect`; `verify` in any mode.
	 */
	async restore(target: OpsTarget, request: OpsRestoreRequest): Promise<OpsDataAnswer<OpsRestoreAck>> {
		const generation = request.step === 'verify' ? null : request.generation
		const sent: Sent = {
			op: 'restore',
			env: target.env,
			object: request.object,
			step: request.step,
			generation,
			sentinel: request.sentinel,
			record: 'record' in request ? request.record ?? null : null,
			target: request.step === 'arm' ? request.target : null,
		}
		this.sent.push(sent)
		const fault = await this.fault(sent)
		if (fault === 'down') return { kind: 'unavailable', reason: 'unreachable' }
		if (fault === 'not_served') return { kind: 'unavailable', reason: 'not_served' }
		if (typeof fault === 'object') return { kind: 'refused', refusal: { refused: fault.refused, table: fault.table ?? null } }
		if (this.unlisted(request.object)) return { kind: 'unavailable', reason: 'channel_refused' }
		const rewind = this.rewinds.get(request.object) ?? { sentinels: new Map(), arms: 0 }
		this.rewinds.set(request.object, rewind)
		if (request.step === 'verify') {
			const answer: OpsDataAnswer<OpsRestoreAck> = {
				kind: 'ok',
				value: { step: 'verify', sentinel: rewind.sentinels.has(request.sentinel) ? 'present' : 'absent', bookmark: 'bookmark-0005' },
			}
			return fault === 'lose' ? { kind: 'unavailable', reason: 'unreachable' } : answer
		}
		const published = this.published.get(key(target, request.object)) ?? null
		if (published === null || published.generation !== request.generation) return { kind: 'stale', published }
		// The in-place rewind of a failed migration names its record, and runs on the serving object (ADR-0070 §9).
		const inPlace = 'record' in request && request.record !== undefined
		if (request.object === this.serving && !inPlace) return refusal('serving_object')
		if (published.mode !== 'inspect') return refusal('wrong_mode')
		if (this.bookmarkUnavailable) return refusal('bookmark_unavailable')
		let answer: OpsDataAnswer<OpsRestoreAck>
		if (request.step === 'prepare') {
			const kept = rewind.sentinels.get(request.sentinel) ?? { current: 'bookmark-0009', target: inPlace ? RECORD_BOOKMARK : 'bookmark-0005' }
			rewind.sentinels.set(request.sentinel, kept)
			answer = { kind: 'ok', value: { step: 'prepare', ...kept } }
		} else {
			rewind.arms++
			if (this.resets) {
				// The next session starts at the target, before `prepare` wrote the sentinel.
				rewind.sentinels.delete(request.sentinel)
				if (this.rewoundLedger !== null) this.ledgers.set(request.object, this.rewoundLedger)
				if (this.rewoundRows !== null) this.rows.set(request.object, this.rewoundRows)
			}
			answer = { kind: 'ok', value: { step: 'arm', undo: 'bookmark-undo' } }
		}
		return fault === 'lose' ? { kind: 'unavailable', reason: 'unreachable' } : answer
	}

	requests(env = ENV): string[] {
		return this.sent.flatMap((sent) => {
			if (sent.env !== env) return []
			if (sent.op === 'inspect') return [sent.object === 'application' ? 'inspect' : `inspect ${sent.object}`]
			if (sent.op === 'state') return [`state ${sent.object} ${sent.mode} @${sent.generation}`]
			if (sent.op === 'migrate') return [sent.object === 'application' ? `migrate @${sent.generation}` : `migrate ${sent.object} @${sent.generation}`]
			if (sent.op === 'restore') return [`restore ${sent.object} ${sent.step}${sent.generation === null ? '' : ` @${sent.generation}`}`]
			if (sent.op === 'erase') return [`erase ${sent.object} ${sent.step}`]
			const part = sent.part === undefined ? '' : ` ${sent.part}`
			const object = sent.op === 'import' && sent.object !== 'rehearsal' ? ` ${sent.object}` : ''
			return [`${sent.op}${object} ${sent.step}${part} @${sent.generation}`]
		})
	}
}

/** The bookmark before a failed migration's transaction, which its record names. */
const RECORD_BOOKMARK = 'bookmark-0001'

const NOTHING_HELD: OpsEraseContents = { sizeBytes: 0, tables: [], migrations: [], entries: 0 }

/** The record a failed migrating boot answers with, as the object writes it for `reason`. */
function failedRecord(reason: OpsMigrationFailureReason, files: OpsMigrationRecord['files'], version: string | null): OpsMigrationRecord {
	return {
		id: '0192c4a0-0000-7000-8000-00000000f00d',
		version,
		bookmark: RECORD_BOOKMARK,
		startDigest: digest('ledger'),
		files,
		at: BOOT_FAILED_AT,
		outcome: reason === 'record_unwritable' ? null : reason,
		committedBookmark: reason === 'committed' ? 'bookmark-0002' : null,
		booted: null,
	}
}

export function key(target: OpsTarget, object: string): string {
	return `${target.appId}/${target.env}/${object}`
}

function refusal(refused: OpsDataRefusalReason): OpsDataAnswer<never> {
	return { kind: 'refused', refusal: { refused, table: null } }
}

export function table(part: number, rows = 3): OpsDumpTable {
	return { name: `t${part}`, rows, hash: digest(`t${part} ${rows}`) }
}

export function cursorAt(part: number): OpsDumpCursor {
	return { table: `t${part}`, after: null, rows: 0, hash: OPS_EMPTY_TABLE_HASH }
}

function uploadedPart(part: number, parts: number): OpsUploadedPart {
	return { part, size: part < parts ? OPS_DUMP_PART_SIZE : 4096, sha256: digest(`part ${part}`), etag: `etag-${part}` }
}
