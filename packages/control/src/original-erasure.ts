// Erases for good what a move into the data jurisdiction left outside it (ADR-0113 §5): the original objects, then the
// old files bucket. `planOriginalErasure` is the dry run; a person approves its digest; the maintenance pass deletes.
// Every pass proves again, before it deletes, that the environment serves from the moved copy (`prove`).

import {
	type OpsEraseAck,
	type OpsEraseContents,
	opsEraseDigest,
	opsEraseEmpty,
	type OpsEraseRequest,
	type OpsMigration,
	sha256Hex,
} from '@fabrika/auth-core'
import type { DataOriginalObject, DataOriginalsErasureDto, DataOriginalsPlan } from '@fabrika/control-contract'
import { type DeployLocks, uuidv7 } from '@fabrika/platform'
import { isLeaseLoss, type ProviderFilesObject, ProviderFilesRefusedError, type ProviderFilesRelocation } from '@fabrika/provider-contract'
import { z } from 'zod'
import {
	backupExpired,
	type HeldOperation,
	latestOperation,
	ledgerWithin,
	type OpsDataAnswer,
	type OpsTarget,
	type OpsTransport,
	recordedFilesLocation,
	recordedMaintenance,
	recordedObjectJurisdiction,
	recordedObjects,
	servesMeanwhile,
	unsettledPointerMove,
} from './data-operations'
import { type BackupRow, type ControlRepositories, type OriginalErasureRow, readTableRows, type RelocationRow, type RestoreRow } from './db'
import { acquireLease, type Lease, type LeaseClock, runLeaseKey } from './lease'

/** A bucket of more pages than this is no erasure's: its listing is read whole at every check. */
export const ERASURE_LIST_PAGES = 50
/** One pass deletes at most this long in an environment, counted from its first deletion, so a long check never starves it. */
export const ERASURE_PASS_MS = 60 * 1000
export const ERASURE_PASS_ENVIRONMENTS = 4
/** The keys of the files without another copy are approved by name and recorded, in JSON of at most this size: a D1 value holds 2 MB. */
export const ERASURE_MISSING_BYTES = 1_500_000
/** Files handed to the provider between two looks at whether a person stopped the erasure. */
export const ERASURE_STEP_FILES = 100

export interface OriginalErasureDeps {
	repositories: Pick<
		ControlRepositories,
		'dataOperations' | 'applicationObjects' | 'relocations' | 'restores' | 'backups' | 'runs' | 'originalErasures'
	>
	lock: DeployLocks
	leaseClock?: LeaseClock
	ops: OpsTransport
	/** Without its `eraseOutside` nothing is planned or erased. */
	files?: ProviderFilesRelocation
	/** Whether the pass is out of time; checked before each deletion step. */
	passSpent?: () => boolean
	/** Unix seconds. */
	now?: () => number
}

/** Why an erasure cannot start. A running one waits with the same code and deletes nothing until the reason is gone. */
export type OriginalErasureRefusal =
	| 'no_erasure'
	| 'not_moved'
	| 'move_unsettled'
	| 'operation_running'
	| 'not_open'
	/** The application does not bind the bucket the move filled. */
	| 'bucket_not_bound'
	| 'bucket_not_outside'
	| 'object_unanswered'
	| 'no_backup_since_move'
	/** An object outside gave no usable answer, or the running release does not serve the erasure. */
	| 'originals_unanswered'
	| 'ledger_mismatch'
	/** The original does not hold the rows the move's dump recorded. */
	| 'copy_unproven'
	| 'too_many_files'
	| 'too_many_missing'
	| 'files_unavailable'
	| 'files_refused'
	| 'nothing_left'

/** The codes an erasure fails with. Nothing else ends one early; a new one goes on from what is left. */
export const CONTENTS_CHANGED_CODE = 'contents_changed'
export const BUCKET_CHANGED_CODE = 'bucket_changed'
/** The new bucket lacks a file no person saw missing: the old one may be its last copy. */
export const FILES_MISSING_CODE = 'files_missing'
export const ERASURE_STOPPED_CODE = 'stopped'

/** The pass threw; the log says what. */
export const PASS_FAILED_CODE = 'pass_failed'
/** A deploy or another operation held the environment, or took it over. */
export const ENVIRONMENT_BUSY_CODE = 'environment_busy'

type Refused = { readonly kind: 'refused'; readonly reason: OriginalErasureRefusal }
type Held<T> = { readonly kind: 'ok'; readonly value: T } | Refused

const refused = (reason: OriginalErasureRefusal): Refused => ({ kind: 'refused', reason })

/** What an erasure deletes, as its record keeps it: `contents` is the object's `opsEraseDigest`, `null` for an empty one. */
const erasurePlan = z.object({
	objects: z.array(z.object({ name: z.string().min(1), contents: z.string().nullable() }).strict()),
	bucket: z.object({ name: z.string().min(1), listing: z.string(), missing: z.array(z.string()).readonly() }).strict().nullable(),
}).strict()
type ErasurePlan = z.infer<typeof erasurePlan>

/** What a person approves: the move, everything the erasure deletes, and which of the files nothing else holds. */
const planDigest = (moveId: string, { objects, bucket }: ErasurePlan): string =>
	sha256Hex(JSON.stringify([
		moveId,
		objects.map(({ name, contents }) => [name, contents]),
		bucket === null ? null : [bucket.name, bucket.listing, bucket.missing],
	]))

interface Planned {
	readonly dto: DataOriginalsPlan
	readonly erases: ErasurePlan
}

export type OriginalErasurePlan = { readonly kind: 'planned'; readonly plan: DataOriginalsPlan } | Refused

/** The dry run: what an erasure would delete, or why none can start. It deletes and records nothing. */
export async function planOriginalErasure(deps: OriginalErasureDeps, target: OpsTarget, signal: AbortSignal): Promise<OriginalErasurePlan> {
	const planned = await plan(new Access(deps, target, signal))
	return planned.kind === 'ok' ? { kind: 'planned', plan: planned.value.dto } : planned
}

export interface StartOriginalErasureInput extends OpsTarget {
	/** The digest of the plan a person approved. */
	readonly digest: string
	/** An opaque principal id (`runActor`). */
	readonly actor: string
	readonly held?: HeldOperation
}

export type OriginalErasureStart =
	| { readonly kind: 'started'; readonly erasure: OriginalErasureRow }
	| { readonly kind: 'refused'; readonly reason: OriginalErasureRefusal | 'erasure_running' | 'plan_changed' }
	| { readonly kind: 'busy' }

/** Record the erasure of exactly what `digest` names, for the maintenance pass to carry out. */
export async function startOriginalErasure(deps: OriginalErasureDeps, input: StartOriginalErasureInput): Promise<OriginalErasureStart> {
	const key = runLeaseKey(input.appId, input.env)
	if (input.held !== undefined && input.held.lease.key !== key) throw new Error("the held lease is not the environment's")
	return await underLease(deps, key, input.held?.lease, async (lease) => {
		const erasures = deps.repositories.originalErasures
		if ((await erasures.latest(input.appId, input.env))?.state === 'running') return { kind: 'refused', reason: 'erasure_running' }
		const planned = await plan(new Access(deps, input, lease.signal))
		if (planned.kind === 'refused') return planned
		if (planned.value.dto.digest !== input.digest) return { kind: 'refused', reason: 'plan_changed' }
		const id = input.held?.id ?? uuidv7()
		lease.assertWritten(
			await erasures.create({
				id,
				appId: input.appId,
				env: input.env,
				operationId: planned.value.dto.moveId,
				plan: JSON.stringify(planned.value.erases),
				digest: input.digest,
				actor: input.actor,
			}, lease.fence()),
		)
		const erasure = await erasures.get(id)
		if (erasure === null) throw new Error('an erasure vanished')
		return { kind: 'started', erasure }
	})
}

/** Stop the environment's running erasure before its next step; `null` when none runs. What it deleted stays deleted. */
export async function stopOriginalErasure(
	deps: { repositories: Pick<ControlRepositories, 'originalErasures'> },
	target: OpsTarget,
): Promise<OriginalErasureRow | null> {
	return await deps.repositories.originalErasures.stop(target.appId, target.env, ERASURE_STOPPED_CODE)
}

/** `waiting` and `paused` leave it running for the next pass; `ended` found it ended by somebody else. */
export type OriginalErasureAdvance = 'succeeded' | 'failed' | 'waiting' | 'paused' | 'ended' | 'busy'

/** One pass of a running erasure, from wherever the last one stopped. */
export async function advanceOriginalErasure(deps: OriginalErasureDeps, id: string): Promise<OriginalErasureAdvance> {
	const row = await deps.repositories.originalErasures.get(id)
	if (row === null || row.state !== 'running') return 'ended'
	const outcome = await underLease(deps, runLeaseKey(row.app_id, row.env), undefined, async (lease) => {
		const pass = new Pass(deps, row, lease)
		return { kind: 'advanced' as const, advance: await pass.run() }
	})
	return outcome.kind === 'busy' ? 'busy' : outcome.advance
}

/** The maintenance pass over every environment's running erasure, each bounded and isolated from the others. */
export async function runOriginalErasures(deps: OriginalErasureDeps & { readonly clock: () => number }): Promise<void> {
	if (deps.files?.eraseOutside === undefined) return
	for (const row of await deps.repositories.originalErasures.listRunning(ERASURE_PASS_ENVIRONMENTS)) {
		const name = `${row.app_id}/${row.env}`
		let end: number | null = null
		const passSpent = (): boolean => {
			end ??= deps.clock() + ERASURE_PASS_MS
			return deps.clock() >= end
		}
		try {
			// Before the attempt: one that is busy or throws goes behind the others too.
			await deps.repositories.originalErasures.attempted(row.id)
			const advance = await advanceOriginalErasure({ ...deps, passSpent: deps.passSpent ?? passSpent }, row.id)
			if (advance === 'busy') await deps.repositories.originalErasures.attempted(row.id, ENVIRONMENT_BUSY_CODE)
			console.info(`original erasure: ${name} ${advance}`)
		} catch (error) {
			// The message only: an error object may carry a request, and so a key.
			console.warn(`original erasure: ${name} failed: ${error instanceof Error ? error.message : 'unknown error'}`)
			await deps.repositories.originalErasures.attempted(row.id, PASS_FAILED_CODE).catch(() => {
				console.warn(`original erasure: ${name}: its failure was not recorded`)
			})
		}
	}
}

export function toErasureDto(row: OriginalErasureRow): DataOriginalsErasureDto {
	return {
		id: row.id,
		moveId: row.operation_id,
		digest: row.digest,
		state: row.state,
		step: row.step,
		errorCode: row.error_code,
		waitingCode: row.waiting_code,
		filesDeleted: row.files_deleted,
		actor: row.actor,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		finishedAt: row.finished_at,
	}
}

async function underLease<T>(
	deps: OriginalErasureDeps,
	key: string,
	held: Lease | undefined,
	work: (lease: Lease) => Promise<T>,
): Promise<T | { readonly kind: 'busy' }> {
	// The execution that holds the lease keeps it, and a loss of it is that execution's to report.
	if (held !== undefined) return await work(held)
	const lease = await acquireLease(deps.lock, key, deps.leaseClock)
	if (lease === null) return { kind: 'busy' }
	try {
		return await work(lease)
	} catch (error) {
		if (isLeaseLoss(error)) return { kind: 'busy' }
		throw error
	} finally {
		await lease.release()
	}
}

/** The environment's objects and buckets, until `signal` aborts. */
class Access {
	constructor(readonly deps: OriginalErasureDeps, readonly target: OpsTarget, readonly signal: AbortSignal) {}

	/** One call of the provider: a refusal for good and an unclear answer are both reasons to delete nothing. */
	async files<T>(call: (signal: AbortSignal) => Promise<T>): Promise<Held<T>> {
		try {
			return { kind: 'ok', value: await call(this.signal) }
		} catch (error) {
			this.signal.throwIfAborted()
			if (!(error instanceof ProviderFilesRefusedError)) return refused('files_unavailable')
			console.warn(
				`original erasure: the storage of ${this.target.appId}/${this.target.env} refused a request: ${error.status} ${error.code ?? 'no code'}`,
			)
			return refused('files_refused')
		}
	}

	async erase(request: OpsEraseRequest): Promise<OpsDataAnswer<OpsEraseAck>> {
		return await this.deps.ops.erase(this.target, request, this.signal)
	}

	/** What an object outside holds now. */
	async look(object: string): Promise<Held<OpsEraseContents>> {
		const answer = await this.erase({ object, step: 'look' })
		return answer.kind === 'ok' ? { kind: 'ok', value: answer.value.contents } : refused('originals_unanswered')
	}
}

interface Proof {
	readonly relocation: RelocationRow
	readonly restore: RestoreRow
	readonly files: ProviderFilesRelocation
	/** `files.eraseOutside` of this environment. */
	readonly eraseOutside: (bucket: string, keys: readonly string[]) => Promise<{ readonly gone: boolean }>
	readonly sources: readonly string[]
	readonly serving: string
	readonly servingLedger: readonly OpsMigration[]
	readonly backup: BackupRow
	/** Where the old bucket lies; `null` once it is gone. */
	readonly sourceAt: string | null
}

/**
 * That the environment's move ended, and that the application serves from what it filled: Control's record, the bucket the
 * running version binds and the object that answers all say so, and a later backup of that object exists.
 */
async function prove(access: Access): Promise<Held<Proof>> {
	const { deps, target } = access
	const { repositories } = deps
	const files = deps.files
	const eraseOutside = files?.eraseOutside?.bind(files)
	if (files === undefined || eraseOutside === undefined) return refused('no_erasure')
	const relocation = await repositories.relocations.latestMove(target.appId, target.env)
	if (relocation === null || relocation.source_objects === null) return refused('not_moved')
	if ((await recordedObjectJurisdiction(deps, target)) !== relocation.target_location) return refused('not_moved')
	const latest = await latestOperation(deps, target)
	if (latest?.state === 'running' && !servesMeanwhile(latest)) return refused('operation_running')
	const move = await repositories.dataOperations.get(relocation.operation_id)
	const restore = await repositories.restores.get(relocation.operation_id)
	if (move === null || move.finished_at === null || restore === null) return refused('move_unsettled')
	if ((await unsettledPointerMove(deps, target)) !== null) return refused('move_unsettled')
	if ((await recordedFilesLocation(deps, target)) !== relocation.target_location) return refused('move_unsettled')
	const { object: serving } = await recordedObjects(deps, target)
	// A moved environment serves a clone of its own name; one of the old names in the jurisdiction is the empty object.
	const sources = relocation.source_objects.split(',')
	if (sources.includes(serving)) return refused('move_unsettled')
	// Without the object the move dumped among them, nothing below would compare what the copy came from.
	if (!sources.includes(restore.original)) return refused('copy_unproven')
	if (files.bucketName(target, relocation.source_location) !== relocation.source_bucket) return refused('bucket_not_outside')
	if ((await recordedMaintenance(deps, target)) !== 'open') return refused('not_open')

	const buckets = await access.files((signal) => Promise.all([files.bound(target, signal), files.location(relocation.source_bucket, signal)]))
	if (buckets.kind !== 'ok') return buckets
	const [bound, sourceAt] = buckets.value
	if (bound !== relocation.target_bucket || bound === relocation.source_bucket) return refused('bucket_not_bound')
	if (sourceAt === relocation.target_location) return refused('bucket_not_outside')

	const inspected = await deps.ops.inspect(target, { object: serving, content: false }, access.signal)
	if (inspected.kind !== 'ok') return refused('object_unanswered')
	const { view } = inspected.value
	if (view.maintenance.mode !== 'open') return refused('not_open')
	const now = deps.now?.() ?? Math.floor(Date.now() / 1000)
	const backup = await repositories.backups.newestSucceededSince(target.appId, target.env, serving, move.finished_at)
	if (backup === null || backupExpired(backup, now)) return refused('no_backup_since_move')
	return {
		kind: 'ok',
		value: {
			relocation,
			restore,
			files,
			eraseOutside: (bucket, keys) => eraseOutside(target, bucket, keys, access.signal),
			sources,
			serving,
			servingLedger: view.migrations,
			backup,
			sourceAt,
		},
	}
}

interface Listing {
	readonly files: number
	readonly bytes: number
	/** The SHA-256 of every key, size and etag, in key order. */
	readonly digest: string
	readonly objects: readonly ProviderFilesObject[]
}

async function list(access: Access, files: ProviderFilesRelocation, bucket: string): Promise<Held<Listing>> {
	const objects: ProviderFilesObject[] = []
	let after: string | null = null
	for (let page = 0; page < ERASURE_LIST_PAGES; page++) {
		const from: string | null = after
		const listed: Held<Awaited<ReturnType<ProviderFilesRelocation['list']>>> = await access.files((signal) => files.list(bucket, from, signal))
		if (listed.kind !== 'ok') return listed
		objects.push(...listed.value.objects)
		after = listed.value.objects.at(-1)?.key ?? null
		if (!listed.value.truncated) return { kind: 'ok', value: await listingOf(objects) }
		if (after === null) return refused('files_unavailable')
	}
	return refused('too_many_files')
}

async function listingOf(objects: readonly ProviderFilesObject[]): Promise<Listing> {
	const text = JSON.stringify(objects.map(({ key, size, etag }) => [key, size, etag]))
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
	return {
		files: objects.length,
		bytes: objects.reduce((sum, { size }) => sum + size, 0),
		digest: [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
		objects,
	}
}

/** The platform's own objects in a files bucket: maintenance state and backups, which the application never stored. */
const PLATFORM_PREFIX = '__fabrika/'

interface Compared {
	readonly source: Listing
	/** The application's keys the bucket in the jurisdiction does not hold in the same size: the old one may have the last copy. */
	readonly missing: readonly string[]
}

async function compareBuckets(access: Access, { files, relocation }: Pick<Proof, 'files' | 'relocation'>): Promise<Held<Compared>> {
	const source = await list(access, files, relocation.source_bucket)
	if (source.kind !== 'ok') return source
	const target = await list(access, files, relocation.target_bucket)
	if (target.kind !== 'ok') return target
	const sizes = new Map(target.value.objects.map(({ key, size }) => [key, size]))
	const missing = source.value.objects.filter(({ key, size }) => !key.startsWith(PLATFORM_PREFIX) && sizes.get(key) !== size)
	return { kind: 'ok', value: { source: source.value, missing: missing.map(({ key }) => key) } }
}

async function plan(access: Access): Promise<Held<Planned>> {
	const proved = await prove(access)
	if (proved.kind !== 'ok') return proved
	const { relocation, restore, sources, serving, servingLedger, backup, sourceAt } = proved.value

	const objects: DataOriginalObject[] = []
	const erases: ErasurePlan['objects'] = []
	for (const name of sources) {
		const looked = await access.look(name)
		if (looked.kind !== 'ok') return looked
		const contents = looked.value
		const empty = opsEraseEmpty(contents)
		if (name === restore.original && !empty) {
			if (!ledgerWithin(contents.migrations, servingLedger)) return refused('ledger_mismatch')
			if (!(await holdsTheDump(access.deps, relocation.operation_id, contents))) return refused('copy_unproven')
		}
		objects.push({
			name,
			copied: name === restore.original,
			empty,
			sizeBytes: contents.sizeBytes,
			rows: contents.tables.reduce((sum, { rows }) => sum + rows, 0),
			tables: contents.tables,
			entries: contents.entries,
		})
		erases.push({ name, contents: empty ? null : opsEraseDigest(contents) })
	}

	let bucket: DataOriginalsPlan['bucket'] = null
	let erasedBucket: ErasurePlan['bucket'] = null
	if (sourceAt !== null) {
		const compared = await compareBuckets(access, proved.value)
		if (compared.kind !== 'ok') return compared
		const { source, missing } = compared.value
		if (new TextEncoder().encode(JSON.stringify(missing)).byteLength > ERASURE_MISSING_BYTES) return refused('too_many_missing')
		bucket = {
			name: relocation.source_bucket,
			location: sourceAt,
			files: source.files,
			bytes: source.bytes,
			missing: missing.length,
			missingKeys: missing,
		}
		erasedBucket = { name: relocation.source_bucket, listing: source.digest, missing }
	}
	if (bucket === null && objects.every(({ empty }) => empty)) return refused('nothing_left')

	const plan: ErasurePlan = { objects: erases, bucket: erasedBucket }
	return {
		kind: 'ok',
		value: {
			erases: plan,
			dto: {
				digest: planDigest(relocation.operation_id, plan),
				moveId: relocation.operation_id,
				jurisdiction: relocation.target_location,
				objects,
				bucket,
				serving: {
					object: serving,
					bucket: relocation.target_bucket,
					backupId: backup.id,
					backupAt: backup.created_at,
					rows: dumpedRows(backup.table_rows)?.reduce((sum, { rows }) => sum + rows, 0) ?? null,
				},
			},
		},
	}
}

/** The rows a dump recorded by table. It records `sqlite_sequence` too, which no object counts. */
const dumpedRows = (tableRows: string | null) => readTableRows(tableRows)?.filter(({ name }) => name !== 'sqlite_sequence') ?? null

/**
 * Whether the original holds, table by table, the rows the move's dump recorded, which is what the move loaded into the
 * new object and compared by hash.
 */
async function holdsTheDump(deps: OriginalErasureDeps, moveId: string, contents: OpsEraseContents): Promise<boolean> {
	const dumped = dumpedRows((await deps.repositories.backups.getForOperation(moveId))?.table_rows ?? null)
	if (dumped === null) return false
	const recorded = new Map(dumped.map(({ name, rows }) => [name, rows]))
	return recorded.size === contents.tables.length && contents.tables.every(({ name, rows }) => recorded.get(name) === rows)
}

/** One pass over `row` under `lease`. Each step is safe to repeat, so a pass that died anywhere is carried on. */
class Pass {
	private readonly access: Access
	private readonly erases: ErasurePlan

	constructor(private readonly deps: OriginalErasureDeps, private readonly row: OriginalErasureRow, private readonly lease: Lease) {
		this.access = new Access(deps, { appId: row.app_id, env: row.env }, lease.signal)
		this.erases = erasurePlan.parse(JSON.parse(row.plan))
	}

	async run(): Promise<OriginalErasureAdvance> {
		const proved = await prove(this.access)
		if (proved.kind !== 'ok') return await this.waits(proved.reason)
		const { relocation, eraseOutside, sourceAt } = proved.value
		if (relocation.operation_id !== this.row.operation_id) return await this.waits('not_moved')
		const { bucket } = this.erases
		if (planDigest(relocation.operation_id, this.erases) !== this.row.digest || (bucket !== null && bucket.name !== relocation.source_bucket)) {
			throw new Error('the recorded plan is not the one that was approved')
		}
		// Both buckets are compared before the pass deletes anything, the rows included.
		let keys: readonly string[] = []
		if (sourceAt !== null) {
			if (bucket === null) return await this.fails(BUCKET_CHANGED_CODE)
			const compared = await compareBuckets(this.access, proved.value)
			if (compared.kind !== 'ok') return await this.waits(compared.reason)
			const { source, missing } = compared.value
			const approved = new Set(bucket.missing)
			if (!this.approved(source, bucket.listing)) return await this.fails(BUCKET_CHANGED_CODE)
			if (!missing.every((key) => approved.has(key))) return await this.fails(FILES_MISSING_CODE)
			keys = source.objects.map(({ key }) => key)
		}
		if (this.row.waiting_code !== null && !(await this.written((fence) => this.erasures.waits(this.row, null, fence)))) return 'ended'
		const stopped = await this.objects()
		if (stopped !== null) return stopped
		if (sourceAt === null || bucket === null) return await this.ends()
		return await this.bucket(bucket.name, keys, eraseOutside)
	}

	/** Whether the old bucket holds only what was approved: all of it at first, and what is left of it later. */
	private approved(source: Listing, listing: string): boolean {
		if (this.row.step === 'objects') return source.digest === listing
		const after = (this.row.created_at + 1) * 1000
		return source.objects.every(({ modifiedAt }) => modifiedAt !== undefined && modifiedAt < after)
	}

	/** Erases each object that still holds exactly what was approved; `null` once all of them are empty. */
	private async objects(): Promise<OriginalErasureAdvance | null> {
		for (const { name, contents } of this.erases.objects) {
			const halted = await this.halted()
			if (halted !== null) return halted
			if (contents === null) {
				const looked = await this.access.look(name)
				if (looked.kind !== 'ok') return await this.waits(looked.reason)
				if (!opsEraseEmpty(looked.value)) return await this.fails(CONTENTS_CHANGED_CODE)
				continue
			}
			// Answers the same for one already empty, so a later pass repeats it.
			const answer = await this.access.erase({ object: name, step: 'erase', contents })
			if (answer.kind === 'refused' && answer.refusal.refused === 'contents_changed') return await this.fails(CONTENTS_CHANGED_CODE)
			if (answer.kind !== 'ok' || !opsEraseEmpty(answer.value.contents)) return await this.waits('originals_unanswered')
		}
		return null
	}

	private async bucket(name: string, keys: readonly string[], eraseOutside: Proof['eraseOutside']): Promise<OriginalErasureAdvance> {
		if (this.row.step === 'objects' && !(await this.written((fence) => this.erasures.toBucket(this.row, fence)))) return 'ended'
		for (let start = 0;; start += ERASURE_STEP_FILES) {
			const halted = await this.halted()
			if (halted !== null) return halted
			const some = keys.slice(start, start + ERASURE_STEP_FILES)
			const step = await this.access.files(() => eraseOutside(name, some))
			if (step.kind !== 'ok') return await this.waits(step.reason)
			if (some.length > 0 && !(await this.written((fence) => this.erasures.deletedFiles(this.row, some.length, fence)))) return 'ended'
			if (step.value.gone) return await this.ends()
		}
	}

	private get erasures() {
		return this.deps.repositories.originalErasures
	}

	/** Before each step: whether a person stopped the erasure, the pass is over or the lease is gone. */
	private async halted(): Promise<'ended' | 'paused' | null> {
		if (this.deps.passSpent?.() === true) return 'paused'
		const running = await this.erasures.isRunning(this.row.id)
		this.lease.assertHeld()
		return running ? null : 'ended'
	}

	private async waits(code: OriginalErasureRefusal): Promise<OriginalErasureAdvance> {
		return (await this.written((fence) => this.erasures.waits(this.row, code, fence))) ? 'waiting' : 'ended'
	}

	private async fails(code: string): Promise<OriginalErasureAdvance> {
		return (await this.written((fence) => this.erasures.fail(this.row, code, fence))) ? 'failed' : 'ended'
	}

	private async ends(): Promise<OriginalErasureAdvance> {
		return (await this.written((fence) => this.erasures.succeed(this.row, fence))) ? 'succeeded' : 'ended'
	}

	/** One fenced write; `false` when a person stopped the erasure meanwhile. A lost lease throws instead. */
	private async written(write: (fence: ReturnType<Lease['fence']>) => Promise<boolean>): Promise<boolean> {
		if (await write(this.lease.fence())) return true
		this.lease.assertWritten(!(await this.erasures.isRunning(this.row.id)))
		return false
	}
}
