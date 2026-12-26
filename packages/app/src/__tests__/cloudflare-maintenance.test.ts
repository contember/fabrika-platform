// The environment object's maintenance barrier (ADR-0069 §3): transitions published to R2 by conditional puts, the
// drain of what runs, the write fence and the cold starts, each driven through Control's ops requests and checked by
// what ordinary traffic sees. Each object is constructed directly over bun:sqlite, as workerd constructs it, with an
// in-memory bucket whose versions, conflicts and failures the test controls, and workerd's input gate: while a storage
// transaction or `blockConcurrencyWhile` runs, no other event reaches the object.

import { defineApp, defineVocabulary, file } from '@fabrika/app/contract'
import {
	ENDPOINT_HEADER,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_OBJECTS,
	FABRIKA_LIVE_KEYS,
	FABRIKA_OPS_KEY_DIGESTS,
	formatOpsKeyDigests,
	opsKeyDigest,
	type OpsMigrationRecord,
	type OpsPublishedState,
	parseOpsMigrateAck,
	parseOpsMigrationFailure,
	parseOpsStateAck,
	parseOpsView,
	PROXY_SECRET_HEADER,
} from '@fabrika/auth-core'
import { scoped, type TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { Database as BunDatabase } from 'bun:sqlite'
import { describe, expect, spyOn, test } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import { applicationMigrations } from '../build'
import { type ApplicationState, createContractWorker, FabrikaApplication } from '../cloudflare'
import { ALARM_RETRY_MS, ALARM_SLACK_MS, TICK_HEADER } from '../cloudflare/application'
import { type FrozenRecord, MaintenanceBarrier, type MaintenanceStore } from '../cloudflare/maintenance'
import { CLOUDFLARE_FILES_BINDING, CLOUDFLARE_VERSION_BINDING } from '../cloudflare/names'
import { OPS_ENDPOINT } from '../cloudflare/ops'
import { type ContractImplementation, serve } from '../implement'
import { admitInvocation, runGated } from '../implement/dispatch'
import type { JobClock } from '../jobs/runner'
import type { NotesTable } from './cloudflare-fixture/src/db/schema.generated'
import { vocabulary } from './cloudflare-fixture/src/vocabulary'
import { dailyAhead } from './fixtures/cron-ahead'
import {
	endpointHeaderFor,
	frameworkEnvFor,
	grant,
	keepingProcessEnvironment,
	keySource,
	ORIGIN,
	PROXY_SECRET,
	token,
	workloadTokensFor,
} from './fixtures/implement/harness'
import { isMigrationRecordKey, RecordObjects } from './fixtures/migration-records'

const FIXTURE_ROOT = join(import.meta.dir, 'cloudflare-fixture')
const OPS_KEY = 'ops-key-of-the-environment-0123456789abcdef'
const STATE_KEY = '__fabrika/ops/application.json'
const WORKSPACE = { type: 'workspace', value: 'w1' }
/** The file sweep's name: a framework job, which the alarm runs like the contract's. */
const SWEEP_JOB = 'fabrika-file-sweep'
/** A stored timestamp past the sweep's grace and the file retention window. */
const LONG_AGO = '2020-01-01T00:00:00.000Z'

/** The fixture's notes, and documents: an application-wide table whose column references a stored file. */
interface DB {
	notes: NotesTable
	documents: { id: string; file: string }
}

const columns: TypedColumnList<DB> = {
	notes: { columns: ['id', 'workspace_id', 'title', 'created_by', 'version'], foreignKeys: [] },
	documents: { columns: ['id', 'file'], foreignKeys: [] },
}

const tables = defineTables(vocabulary, columns)({
	notes: {
		scope: { dimension: 'note', key: 'id', in: { dimension: 'workspace', column: 'workspace_id' } },
		actions: { read: 'notes.read', insert: 'notes.write', update: 'notes.write' },
		insert: ['title'],
		update: ['title'],
		version: 'version',
		createdBy: 'created_by',
	},
	documents: {
		scope: { app: 'one shelf of documents per environment' },
		actions: { read: 'notes.read', insert: 'notes.write' },
		insert: ['file'],
		files: { file: 'attachments' },
	},
})

const DOCUMENTS_MIGRATION = {
	name: '20261025120000_documents.sql',
	sql: 'CREATE TABLE documents (id TEXT PRIMARY KEY, file TEXT NOT NULL REFERENCES fabrika_files (id)) STRICT;',
}

const app = defineApp(vocabulary, tables)

/** An application whose open pages learn of a change, over the fixture's notes. */
const liveVocabulary = defineVocabulary({
	app: 'notes',
	realtime: true,
	dimensions: { workspace: {}, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read notes', 'notes.write': 'Write notes' },
	roles: { editor: { grants: ['notes.read', 'notes.write'] } },
})
const liveTables = defineTables(liveVocabulary, columns)({
	notes: {
		scope: { dimension: 'note', key: 'id', in: { dimension: 'workspace', column: 'workspace_id' } },
		actions: { read: 'notes.read' },
	},
	documents: { scope: { app: 'one shelf of documents per environment' }, actions: { read: 'notes.read' } },
})
const liveContract = defineApp(liveVocabulary, liveTables).contract((c) => ({
	health: c.health('/healthz'),
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
}))

/** What the handlers of the contract below wait for; each test sets the ones it holds. */
const holds: {
	afterWrite: (() => Promise<void>) | null
	job: ((signal: AbortSignal) => Promise<void>) | null
} = { afterWrite: null, job: null }

const NewNote = z.strictObject({ workspaceId: z.string().min(1), title: z.string().min(1) })
const InWorkspace = z.strictObject({ workspaceId: z.string().min(1) })
const Created = z.strictObject({ id: z.uuid() })
const Titles = z.strictObject({ titles: z.array(z.string()) })

const notes = app.group({ callers: ['human'] }, (r) => ({
	create: r.mutation({ input: NewNote, output: Created, access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' } })
		.handle(async ({ input, ctx }) => {
			const { id } = await ctx.db.target.notes.insert({ title: input.title })
			await holds.afterWrite?.()
			return { id }
		}),
	createAndAttach: r.mutation({ input: NewNote, output: Created, access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' } })
		.handle(async ({ input, ctx }) => {
			const { id } = await ctx.db.target.notes.insert({ title: input.title })
			await ctx.files.put('attachments', new TextEncoder().encode(input.title), { type: 'text/plain' })
			return { id }
		}),
	createAndKick: r.mutation({
		input: NewNote,
		output: Created,
		access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' },
		kicks: ['slow'],
	}).handle(async ({ input, ctx }) => {
		const { id } = await ctx.db.target.notes.insert({ title: input.title })
		ctx.kick('slow')
		return { id }
	}),
	titles: r.query({ input: InWorkspace, output: Titles, access: { action: 'notes.read', in: 'workspace', from: 'workspaceId' } })
		.handle(async ({ ctx }) => ({ titles: (await ctx.db.target.notes.list({ orderBy: [['title', 'asc']] })).items.map((note) => note.title) })),
	upload: r.mutation({ input: z.strictObject({ file: file('attachments') }), output: Created, access: { action: 'notes.write', app: true } })
		.handle(async ({ input, ctx }) => ({ id: (await ctx.db.app.documents.insert({ file: input.file })).id })),
}))

// Daily, twelve hours from the time this file loads, so the schedule never comes due on its own while the file runs.
const slow = app.cron(dailyAhead(12), { actions: ['notes.read'] }).handle(async ({ ctx }) => {
	await holds.job?.(ctx.signal)
})

const alerts = app.webhook('/hooks/alerts', {
	boundTo: 'app',
	actions: ['notes.write'],
	scheme: { bearer: true },
	input: z.strictObject({ id: z.string() }),
})
	.handle(async () => {})

const contract = app.contract((c) => ({
	api: c.rpc('/api', { notes }),
	health: c.health('/healthz'),
	files: { attachments: c.files({ maxBytes: 4096, types: ['text/plain'] }) },
	jobs: { slow },
	alerts,
}))

/**
 * The environment's bucket: the maintenance state's versioned object, with the conditions R2 applies and failures a
 * test injects, and the stored files' objects.
 */
class Bucket {
	readonly objects = new Map<string, { readonly body: string; readonly etag: string }>()
	readonly files = new Map<string, Uint8Array>()
	readonly records = new RecordObjects()
	/** Every key a file's object was written under, and every key deleted, in order. */
	readonly written: string[] = []
	readonly deleted: string[] = []
	/** How many of the next reads, or puts, of the maintenance state fail. */
	failReads = 0
	failPuts = 0
	/** Runs before each put of the maintenance state is applied, so a test can act while it is in flight. */
	beforePut: (() => Promise<void>) | null = null
	/** Runs before a file's object is deleted, so a test can hold the sweep there. */
	beforeDelete: (() => Promise<void>) | null = null
	/** Runs before each read is answered, so a test can see which reads are in flight together and hold them. */
	beforeGet: ((key: string) => Promise<void>) | null = null
	puts = 0
	#versions = 0

	set(state: OpsPublishedState): void {
		this.objects.set(STATE_KEY, { body: JSON.stringify(state), etag: `v${++this.#versions}` })
	}

	state(): unknown {
		const stored = this.objects.get(STATE_KEY)
		return stored === undefined ? null : JSON.parse(stored.body)
	}

	head = (key: string) => {
		const bytes = this.files.get(key)
		return Promise.resolve(bytes === undefined ? null : { size: bytes.byteLength, etag: `f-${key}` })
	}

	delete = async (key: string) => {
		await this.beforeDelete?.()
		this.deleted.push(key)
		this.files.delete(key)
	}

	get = async (key: string) => {
		await this.beforeGet?.(key)
		return await this.#read(key)
	}

	#read(key: string) {
		if (isMigrationRecordKey(key)) {
			return this.records.get(key)
		}
		if (key !== STATE_KEY) {
			const bytes = this.files.get(key)
			return Promise.resolve(bytes === undefined ? null : { size: bytes.byteLength, etag: `f-${key}`, body: new Blob([bytes.slice()]).stream() })
		}
		if (this.failReads > 0) {
			this.failReads--
			return Promise.reject(new Error('R2 is unavailable'))
		}
		const stored = this.objects.get(key)
		return Promise.resolve(stored === undefined ? null : { etag: stored.etag, text: () => Promise.resolve(stored.body) })
	}

	put = async (
		key: string,
		body: string | Uint8Array,
		options: { readonly onlyIf: { readonly etagMatches?: string; readonly etagDoesNotMatch?: string } },
	) => {
		if (isMigrationRecordKey(key)) {
			return await this.records.put(key, body, options)
		}
		if (key !== STATE_KEY) {
			if (typeof body === 'string' || this.files.has(key)) return null
			this.files.set(key, body)
			this.written.push(key)
			return { etag: `f-${key}`, size: body.byteLength }
		}
		if (typeof body !== 'string') throw new Error('the maintenance state is JSON text')
		this.puts++
		await this.beforePut?.()
		if (this.failPuts > 0) {
			this.failPuts--
			throw new Error('R2 is unavailable')
		}
		const stored = this.objects.get(key)
		const { etagMatches, etagDoesNotMatch } = options.onlyIf
		if ((etagMatches !== undefined && stored?.etag !== etagMatches) || (etagDoesNotMatch === '*' && stored !== undefined)) {
			return null
		}
		const etag = `v${++this.#versions}`
		this.objects.set(key, { body, etag })
		return { etag }
	}
}

/**
 * workerd's input gate: while a storage transaction or a `blockConcurrencyWhile` callback runs, no other event is
 * delivered to the object, nor the answer of an I/O call started outside it. One nested inside a callback already holds
 * the gate.
 */
class InputGate {
	#closed: Promise<void> | null = null
	readonly #inside = new AsyncLocalStorage<true>()

	/** Whether a critical section holds the gate. */
	get held(): boolean {
		return this.#closed !== null
	}

	/** An I/O call (R2, IAM): one started outside a critical section is answered only once no section holds the gate. */
	async io<T>(call: () => Promise<T>): Promise<T> {
		if (this.#inside.getStore() === true) {
			return await call()
		}
		try {
			return await call()
		} finally {
			while (this.#closed !== null) {
				await this.#closed
			}
		}
	}

	async hold<T>(work: () => Promise<T>): Promise<T> {
		if (this.#inside.getStore() === true) {
			return await work()
		}
		while (this.#closed !== null) {
			await this.#closed
		}
		const opened = Promise.withResolvers<void>()
		this.#closed = opened.promise
		try {
			return await this.#inside.run(true, work)
		} finally {
			this.#closed = null
			opened.resolve()
		}
	}

	async deliver<T>(event: () => Promise<T>): Promise<T> {
		while (this.#closed !== null) {
			await this.#closed
		}
		return await event()
	}
}

/** The object as its Worker reaches it, and as workerd fires its alarm: each is an event the input gate delivers. */
interface ObjectStub {
	fetch(request: Request): Promise<Response>
	alarm(): Promise<void>
	/** Whether a critical section holds the instance's input gate. */
	held(): boolean
}

interface Started {
	readonly object: ObjectStub
	readonly database: BunDatabase
	readonly bucket: Bucket
	/** What the object handed to `waitUntil`. */
	readonly pending: Promise<unknown>[]
	readonly loads: { count: number }
	/** The object's synchronous KV, which a restore rewinds with the database. */
	readonly kv: Map<string, unknown>
	/** Every time the object armed its alarm, `null` for a delete, in order. */
	readonly alarms: (number | null)[]
	/** Another instance of the same object over the same database and bucket, as after an eviction. */
	restart(): ObjectStub
	/** Another instance in a fresh isolate, which has booted no application yet, as when a hibernated object wakes. */
	restartIsolate(): ObjectStub
}

interface StartOptions {
	/** The application; the contract above by default. */
	readonly implementation?: () => ContractImplementation
	readonly bucket?: Bucket
	readonly database?: BunDatabase
	readonly load?: () => Promise<{ readonly default: ContractImplementation }>
	readonly clock?: JobClock
	/** Application migrations after the fixture's. */
	readonly migrations?: readonly { readonly name: string; readonly sql: string }[]
	/** The value of the version metadata binding; absent by default, as in a local run. */
	readonly version?: unknown
	/** Whether the storage hands out bookmarks, as workerd's does; one per call, in lexical order. */
	readonly bookmarks?: boolean
	/** IAM's key set call; the test signing keys by default. */
	readonly getJwks?: () => Promise<unknown>
}

/** IAM's token exchange for the jobs' keys waits for `held`, which a test sets. */
const iam: { held: Promise<void> } = { held: Promise.resolve() }

async function start(options: StartOptions = {}): Promise<Started> {
	const implement = options.implementation ?? (() => serve(contract, { database: scoped(tables) }))
	const implementation = implement()
	const loads = { count: 0 }
	const migrations = [...(await applicationMigrations(FIXTURE_ROOT)), DOCUMENTS_MIGRATION, ...(options.migrations ?? [])]
	const register = (loaded: ContractImplementation) =>
		createContractWorker(() => {
			loads.count++
			return options.load?.() ?? Promise.resolve({ default: loaded })
		}, {
			migrations,
			...(options.clock === undefined ? {} : { clock: options.clock }),
		})
	register(implementation)
	const database = options.database ?? new BunDatabase(':memory:')
	const bucket = options.bucket ?? new Bucket()
	const tokens = workloadTokensFor(implementation)
	const pending: Promise<unknown>[] = []
	const alarms: (number | null)[] = []
	const getJwks = options.getJwks ?? (() => keySource.getJwks())
	// The bindings one instance sees: each call is I/O its input gate delivers.
	const envFor = (gate: InputGate) => ({
		...frameworkEnvFor(implementation),
		FABRIKA_PROXY_SECRET: PROXY_SECRET,
		IAM: {
			getJwks: () => gate.io(getJwks),
			mintFromKey: (input: { app: string; key: string }) =>
				gate.io(async () => {
					await iam.held
					return await tokens.exchange(input)
				}),
		},
		[CLOUDFLARE_FILES_BINDING]: {
			head: (key: string) => gate.io(() => bucket.head(key)),
			get: (key: string) => gate.io(() => bucket.get(key)),
			put: (...args: Parameters<Bucket['put']>) => gate.io(() => bucket.put(...args)),
			delete: (key: string) => gate.io(() => bucket.delete(key)),
		},
		[FABRIKA_OPS_KEY_DIGESTS]: formatOpsKeyDigests([opsKeyDigest(OPS_KEY)]),
		...(options.implementation === undefined ? {} : {
			[FABRIKA_LIVE_KEYS]: Buffer.alloc(32, 7).toString('base64url'),
			ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
		}),
		[FABRIKA_APPLICATION_OBJECT]: 'application',
		[FABRIKA_APPLICATION_OBJECTS]: 'application',
		...(options.version === undefined ? {} : { [CLOUDFLARE_VERSION_BINDING]: options.version }),
	})
	let bookmarks = 0
	const bookmark = () => Promise.resolve(`bm-${String(++bookmarks).padStart(8, '0')}`)
	// The object's KV outlives an instance, as its SQLite does: a restarted instance knows the name it was reached under.
	const kv = new Map<string, unknown>()
	const instance = (): ObjectStub => {
		const gate = new InputGate()
		const inner = bunSqliteStorage(database)
		const state: ApplicationState = {
			// The size and the alarm the ops view reads, which workerd's storage has.
			storage: {
				...inner,
				sql: { exec: inner.sql.exec, databaseSize: 0 },
				getAlarm: () => Promise.resolve(alarms.at(-1) ?? null),
				setAlarm: (time) => Promise.resolve(void alarms.push(time)),
				deleteAlarm: () => Promise.resolve(void alarms.push(null)),
				transaction: (closure) => gate.hold(() => inner.transaction(closure)),
				kv: { get: (key) => kv.get(key), put: (key, value) => void kv.set(key, value), delete: (key) => kv.delete(key) },
				...(options.bookmarks === true ? { getCurrentBookmark: bookmark } : {}),
			},
			blockConcurrencyWhile: (callback) => gate.hold(callback),
			waitUntil: (promise) => void pending.push(promise),
		}
		const object = new FabrikaApplication(state, envFor(gate))
		return {
			fetch: (request) => gate.deliver(() => object.fetch(request)),
			alarm: () => gate.deliver(() => object.alarm()),
			held: () => gate.held,
		}
	}
	const restartIsolate = (): ObjectStub => {
		// A fresh isolate loads the module again, and its data layer binds anew.
		register(implement())
		return instance()
	}
	return { object: instance(), database, bucket, pending, loads, kv, alarms, restart: instance, restartIsolate }
}

function opsRequest(operation: string, body: unknown): Request {
	return new Request(`${ORIGIN}/__fabrika/ops/${operation}`, {
		method: 'POST',
		headers: {
			[PROXY_SECRET_HEADER]: PROXY_SECRET,
			[ENDPOINT_HEADER]: OPS_ENDPOINT,
			Authorization: `Bearer ${OPS_KEY}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(body),
	})
}

async function transition(object: ObjectStub, generation: number, mode: OpsPublishedState['mode']): Promise<Response> {
	return await object.fetch(opsRequest('state', { object: 'application', generation, mode }))
}

async function maintenance(object: ObjectStub): Promise<unknown> {
	const response = await object.fetch(opsRequest('inspect', { object: 'application', content: false }))
	expect(response.status).toBe(200)
	return parseOpsView(await response.json())?.maintenance
}

type Procedure = 'create' | 'createAndAttach' | 'createAndKick' | 'titles' | 'upload'

async function procedureRequest(procedure: Procedure, contentType: string, body: BodyInit): Promise<Request> {
	const path = `/api/notes.${procedure}`
	return new Request(`${ORIGIN}${path}`, {
		method: 'POST',
		headers: {
			[PROXY_SECRET_HEADER]: PROXY_SECRET,
			'X-Fabrika-Token': await token('user', [grant('notes.read', WORKSPACE), grant('notes.write', WORKSPACE), grant('notes.write')]),
			'X-Fabrika-Endpoint': endpointHeaderFor(serve(contract, { database: scoped(tables) }), 'POST', path) ?? '',
			'Content-Type': contentType,
			'Sec-Fetch-Site': 'same-origin',
		},
		body,
	})
}

async function call(object: ObjectStub, procedure: Procedure, input: unknown): Promise<Response> {
	return await object.fetch(await procedureRequest(procedure, 'application/json', JSON.stringify(input)))
}

/**
 * A body whose bytes from `split` on arrive only once the test releases them. `waiting` resolves once the reader took
 * the first bytes and asked for more: the request was admitted and is reading its body.
 */
function heldBody(bytes: Uint8Array, split: number): { readonly body: ReadableStream<Uint8Array>; readonly waiting: Promise<void>; release(): void } {
	const waiting = Promise.withResolvers<void>()
	const released = Promise.withResolvers<void>()
	let pulls = 0
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			pulls++
			if (pulls === 1) {
				controller.enqueue(bytes.slice(0, split))
				return
			}
			waiting.resolve()
			await released.promise
			controller.enqueue(bytes.slice(split))
			controller.close()
		},
	})
	return { body, waiting: waiting.promise, release: () => released.resolve() }
}

const BOUNDARY = 'maintenance-boundary'

/** A form's body: the input part, then one text file under the field `file`. */
function uploadForm(content: string): Uint8Array<ArrayBuffer> {
	const text = [
		`--${BOUNDARY}`,
		'Content-Disposition: form-data; name="input"',
		'Content-Type: application/json',
		'',
		'{}',
		`--${BOUNDARY}`,
		'Content-Disposition: form-data; name="file"; filename="note.txt"',
		'Content-Type: text/plain',
		'',
		content,
		`--${BOUNDARY}--`,
		'',
	].join('\r\n')
	return new TextEncoder().encode(text)
}

async function upload(object: ObjectStub, body: BodyInit): Promise<Response> {
	return await object.fetch(await procedureRequest('upload', `multipart/form-data; boundary=${BOUNDARY}`, body))
}

const health = () => new Request(`${ORIGIN}/healthz`, { headers: { [PROXY_SECRET_HEADER]: PROXY_SECRET } })
const tick = () => new Request(`${ORIGIN}/`, { method: 'POST', headers: { [PROXY_SECRET_HEADER]: PROXY_SECRET, [TICK_HEADER]: String(Date.now()) } })

/** Moves every pending wake of `job` a second into the past, as time passing to its due time would. */
function makeDue(database: BunDatabase, job: string): void {
	database.query('update fabrika_wakes set due_at = ? where job = ?').run(Date.now() - 1_000, job)
}

function noteTitles(database: BunDatabase): string[] {
	return database.query<{ title: string }, []>('select title from notes order by title').all().map((row) => row.title)
}

function hasTable(database: BunDatabase, name: string): boolean {
	return database.query<{ name: string }, [string]>("select name from sqlite_schema where type = 'table' and name = ?").get(name) !== null
}

function storedFiles(database: BunDatabase): { status: string; object_key: string }[] {
	return database.query<{ status: string; object_key: string }, []>('select status, object_key from fabrika_files order by created_at').all()
}

function queuedDeletions(database: BunDatabase): string[] {
	return database.query<{ object_key: string }, []>('select object_key from fabrika_file_deletions order by object_key').all().map((row) =>
		row.object_key
	)
}

/** Whether `promise` settled within a few turns of the event loop. */
async function settles(promise: Promise<unknown>): Promise<boolean> {
	let settled = false
	void promise.then(() => (settled = true), () => (settled = true))
	await Bun.sleep(20)
	return settled
}

/** Waits until `condition` holds, a turn of the event loop at a time. */
async function until(condition: () => boolean): Promise<void> {
	for (let turn = 0; turn < 200 && !condition(); turn++) {
		await Bun.sleep(1)
	}
	expect(condition()).toBe(true)
}

async function acked(response: Response): Promise<unknown> {
	expect(response.status).toBe(200)
	return parseOpsStateAck(await response.json())
}

/** A refusal of maintenance: 503 with `Retry-After`. */
function refusedForMaintenance(response: Response): void {
	expect(response.status).toBe(503)
	expect(response.headers.get('Retry-After')).toBe('30')
}

describe('the write fence and the drain', () => {
	test('a mutation admitted before read-only and paused in its body rolls back on the stale generation: 503, and the drain waits for it', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database } = await start()
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'before' })).status).toBe(200)
			const held = heldBody(new TextEncoder().encode(JSON.stringify({ workspaceId: 'w1', title: 'in flight' })), 8)
			const mutation = object.fetch(await procedureRequest('create', 'application/json', held.body))
			// Admitted and reading its body: no transaction is open yet, so the transition is delivered.
			await held.waiting
			const restricting = transition(object, 1, 'read-only')
			expect(await settles(restricting)).toBe(false)
			// The switch came before any await: a new mutation is refused while the first still runs.
			refusedForMaintenance(await call(object, 'create', { workspaceId: 'w1', title: 'after' }))
			held.release()
			// Its write ran in its transaction, and the fence refused the commit: a maintenance refusal, nothing kept.
			refusedForMaintenance(await mutation)
			expect(await acked(await restricting)).toEqual({ generation: 1, mode: 'read-only', stillRunning: 0 })
			expect(noteTitles(database)).toEqual(['before'])
			const read = await call(object, 'titles', { workspaceId: 'w1' })
			expect(read.status).toBe(200)
			expect(await read.json()).toEqual({ result: { titles: ['before'] } })
		})
	})

	test('a transition sent while a write holds the object transaction is delivered once it committed', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database, bucket } = await start()
			const written = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			holds.afterWrite = () => {
				written.resolve()
				return release.promise
			}
			try {
				const mutation = call(object, 'create', { workspaceId: 'w1', title: 'in flight' })
				await written.promise
				const restricting = transition(object, 1, 'read-only')
				expect(await settles(restricting)).toBe(false)
				// The input gate holds the transition back: it has not switched the mode or put anything yet.
				expect(bucket.puts).toBe(0)
				release.resolve()
				expect((await mutation).status).toBe(200)
				expect(await acked(await restricting)).toEqual({ generation: 1, mode: 'read-only', stillRunning: 0 })
			} finally {
				holds.afterWrite = null
			}
			expect(noteTitles(database)).toEqual(['in flight'])
		})
	})

	test('a put whose commit the fence refuses is a known rollback: its object is deleted at once', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database, bucket } = await start()
			const held = heldBody(new TextEncoder().encode(JSON.stringify({ workspaceId: 'w1', title: 'attached' })), 8)
			const mutation = object.fetch(await procedureRequest('createAndAttach', 'application/json', held.body))
			await held.waiting
			const restricting = transition(object, 1, 'read-only')
			expect(await settles(restricting)).toBe(false)
			held.release()
			refusedForMaintenance(await mutation)
			await acked(await restricting)
			// The bytes reached R2 inside the handler; the rolled-back pending row left only the request knowing them.
			expect(bucket.written).toHaveLength(1)
			expect(bucket.deleted).toEqual(bucket.written)
			expect(bucket.files.size).toBe(0)
			expect(noteTitles(database)).toEqual([])
			expect(storedFiles(database)).toEqual([])
		})
	})

	test('the drain stops a kicked run and waits until its handler settled', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, pending } = await start()
			const started = Promise.withResolvers<AbortSignal>()
			const release = Promise.withResolvers<void>()
			holds.job = (signal) => {
				started.resolve(signal)
				return release.promise
			}
			try {
				expect((await call(object, 'createAndKick', { workspaceId: 'w1', title: 'kicks' })).status).toBe(200)
				const signal = await started.promise
				const closing = transition(object, 1, 'closed')
				expect(await settles(closing)).toBe(false)
				expect(signal.aborted).toBe(true)
				release.resolve()
				expect(await acked(await closing)).toEqual({ generation: 1, mode: 'closed', stillRunning: 0 })
				await Promise.all(pending)
			} finally {
				holds.job = null
			}
			expect((await object.fetch(health())).status).toBe(503)
		})
	})

	test('the drain stops a scheduled run the alarm started and waits until its handler settled', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database, pending } = await start()
			// The first event repairs the jobs' wakes; the cron wake of the job is then made due.
			expect((await object.fetch(health())).status).toBe(200)
			await Promise.all(pending.splice(0))
			makeDue(database, 'slow')
			const started = Promise.withResolvers<AbortSignal>()
			const release = Promise.withResolvers<void>()
			holds.job = (signal) => {
				started.resolve(signal)
				return release.promise
			}
			try {
				await object.alarm()
				const signal = await started.promise
				const closing = transition(object, 1, 'closed')
				expect(await settles(closing)).toBe(false)
				expect(signal.aborted).toBe(true)
				release.resolve()
				expect(await acked(await closing)).toEqual({ generation: 1, mode: 'closed', stillRunning: 0 })
				await Promise.all(pending)
			} finally {
				holds.job = null
			}
		})
	})

	test('the drain waits for an IAM exchange the attempt stopped waiting for at its deadline', async () => {
		await keepingProcessEnvironment(async () => {
			// Waits of a minute or more (the attempt's deadline) end only when the test ends them.
			const long: (() => void)[] = []
			const clock: JobClock = {
				random: () => 0,
				wait: (ms, signal) =>
					new Promise<void>((resolve) => {
						if (ms < 60_000 || signal.aborted) {
							resolve()
							return
						}
						long.push(resolve)
						signal.addEventListener('abort', () => resolve(), { once: true })
					}),
			}
			const { object, database, pending } = await start({ clock })
			expect((await object.fetch(health())).status).toBe(200)
			await Promise.all(pending.splice(0))
			makeDue(database, 'slow')
			const exchange = Promise.withResolvers<void>()
			iam.held = exchange.promise
			try {
				await object.alarm()
				await until(() => long.length === 1)
				long[0]?.()
				// The run returned: its attempt timed out while IAM still holds the exchange.
				await Promise.all(pending.splice(0))
				const closing = transition(object, 1, 'closed')
				expect(await settles(closing)).toBe(false)
				exchange.resolve()
				expect(await acked(await closing)).toEqual({ generation: 1, mode: 'closed', stillRunning: 0 })
			} finally {
				iam.held = Promise.resolve()
				exchange.resolve()
			}
		})
	})

	test('a restriction while the alarm waits out the slack arms nothing and reports nothing', async () => {
		await keepingProcessEnvironment(async () => {
			const slack: (() => void)[] = []
			const clock: JobClock = {
				random: () => 0,
				wait: (ms, signal) =>
					new Promise<void>((resolve) => {
						if (ms <= ALARM_SLACK_MS) {
							slack.push(resolve)
							return
						}
						signal.addEventListener('abort', () => resolve(), { once: true })
					}),
			}
			const { object, database, pending, alarms } = await start({ clock })
			expect((await object.fetch(health())).status).toBe(200)
			await Promise.all(pending.splice(0))
			database.query('update fabrika_wakes set due_at = ? where job = ?').run(Date.now() + 30, 'slow')
			const logged: string[] = []
			const log = spyOn(console, 'error').mockImplementation((...line: unknown[]) => void logged.push(line.map(String).join(' ')))
			try {
				const armed = alarms.length
				const firing = object.alarm()
				await until(() => slack.length === 1)
				expect(await acked(await transition(object, 1, 'closed'))).toEqual({ generation: 1, mode: 'closed', stillRunning: 0 })
				slack[0]?.()
				await firing
				await Promise.all(pending)
				expect(alarms).toHaveLength(armed)
				expect(logged.filter((line) => line.includes('AlarmFailed') || line.includes('alarm_failed'))).toEqual([])
			} finally {
				log.mockRestore()
			}
		})
	})

	test('a later generation of open while the alarm waits out the slack takes no job, yet arms the alarm', async () => {
		await keepingProcessEnvironment(async () => {
			const slack: (() => void)[] = []
			const clock: JobClock = {
				random: () => 0,
				wait: (ms, signal) =>
					new Promise<void>((resolve) => {
						if (ms <= ALARM_SLACK_MS) {
							slack.push(resolve)
							return
						}
						signal.addEventListener('abort', () => resolve(), { once: true })
					}),
			}
			const { object, database, pending, alarms } = await start({ clock })
			expect((await object.fetch(health())).status).toBe(200)
			await Promise.all(pending.splice(0))
			const due = Date.now() + 30
			database.query('update fabrika_wakes set due_at = ? where job = ?').run(due, 'slow')
			const armed = alarms.length
			const firing = object.alarm()
			await until(() => slack.length === 1)
			// No reopening follows a transition that stays open, so the alarm itself must leave the next wake armed.
			expect(await acked(await transition(object, 1, 'open'))).toEqual({ generation: 1, mode: 'open', stillRunning: 0 })
			slack[0]?.()
			await firing
			await Promise.all(pending)
			expect(alarms.length).toBeGreaterThan(armed)
			expect(alarms.at(-1)).toBe(due)
		})
	})

	test('the drain stops a framework run, the file sweep, and its writes after the switch are fenced', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database, bucket, pending } = await start()
			expect((await object.fetch(health())).status).toBe(200)
			await Promise.all(pending.splice(0))
			// Two tombstones past the retention window, whose objects the sweep deletes one after the other.
			for (const key of ['attachments/first', 'attachments/second']) {
				bucket.files.set(key, new TextEncoder().encode(key))
				database.query('insert into fabrika_file_deletions (object_key, recorded_at) values (?, ?)').run(key, LONG_AGO)
			}
			const deleting = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			bucket.beforeDelete = () => {
				bucket.beforeDelete = null
				deleting.resolve()
				return release.promise
			}
			makeDue(database, SWEEP_JOB)
			await object.alarm()
			await deleting.promise
			const closing = transition(object, 1, 'closed')
			expect(await settles(closing)).toBe(false)
			release.resolve()
			expect(await acked(await closing)).toEqual({ generation: 1, mode: 'closed', stillRunning: 0 })
			await Promise.all(pending)
			// The first object went; the claim of the second is a write the fence refused, so its tombstone stays.
			expect(bucket.deleted).toEqual(['attachments/first'])
			expect(queuedDeletions(database)).toEqual(['attachments/second'])
			expect(bucket.files.has('attachments/second')).toBe(true)
		})
	})

	test('read-only admits reads only, and an event admitted before a transition admits nothing more', async () => {
		const barrier = await MaintenanceBarrier.load({ read: () => Promise.resolve(null), put: () => Promise.resolve('v1') })
		const before = barrier.event()
		expect(await barrier.transition({ generation: 1, mode: 'read-only' })).toMatchObject({ kind: 'acknowledged' })
		expect(runGated(before, () => admitInvocation('read'))).toBeNull()
		const after = barrier.event()
		expect(runGated(after, () => admitInvocation('read'))).not.toBeNull()
		for (const kind of ['write', 'webhook', 'kick', 'job', 'framework-job'] as const) {
			expect(runGated(after, () => admitInvocation(kind))).toBeNull()
		}
		// Outside an object nothing is gated.
		expect(admitInvocation('write')).not.toBeNull()
	})

	test('a webhook delivery is refused outside open, and the sender retries', async () => {
		await keepingProcessEnvironment(async () => {
			const { object } = await start()
			const path = `/hooks/alerts/${crypto.randomUUID()}`
			const delivery = () =>
				new Request(`${ORIGIN}${path}`, {
					method: 'POST',
					headers: {
						[PROXY_SECRET_HEADER]: PROXY_SECRET,
						'X-Fabrika-Endpoint': endpointHeaderFor(serve(contract, { database: scoped(tables) }), 'POST', path) ?? '',
						'Content-Type': 'application/json',
						Authorization: 'Bearer the-senders-own-token',
					},
					body: JSON.stringify({ id: 'evt_1' }),
				})
			// Open: the delivery reaches the webhook, which refuses a binding it does not know.
			expect((await object.fetch(delivery())).status).not.toBe(503)
			for (const [generation, mode] of [[1, 'read-only'], [2, 'closed']] as const) {
				await acked(await transition(object, generation, mode))
				refusedForMaintenance(await object.fetch(delivery()))
			}
		})
	})

	test('work running past the bound is counted in the acknowledgement, not waited for', async () => {
		const barrier = await MaintenanceBarrier.load({ read: () => Promise.resolve(null), put: () => Promise.resolve('v1') }, { drainBoundMs: 10 })
		const admission = barrier.event().admit('write')
		if (admission === null) throw new Error('an open object admits a write')
		const job = barrier.event().admit('job')
		if (job === null) throw new Error('an open object admits a job')
		// A handler that outlived its attempt counts on its own, past the run.
		const outliving = Promise.withResolvers<void>()
		job.track(outliving.promise)
		const result = await barrier.transition({ generation: 1, mode: 'closed' })
		expect(result).toEqual({ kind: 'acknowledged', ack: { generation: 1, mode: 'closed', stillRunning: 3 } })
		// The drain stops a run at once; a request gets the handler's share of the bound and is fenced instead.
		expect(job.signal.aborted).toBe(true)
		expect(admission.signal.aborted).toBe(false)
		admission.release()
		job.release()
		outliving.resolve()
	})

	test('in read-only and closed the alarm and the repair tick run nothing, write nothing and arm nothing', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database, pending, alarms } = await start()
			expect((await object.fetch(health())).status).toBe(200)
			await Promise.all(pending.splice(0))
			makeDue(database, 'slow')
			let ran = 0
			holds.job = () => {
				ran++
				return Promise.resolve()
			}
			try {
				for (const [generation, mode] of [[1, 'read-only'], [2, 'closed']] as const) {
					await acked(await transition(object, generation, mode))
					const changes = database.query<{ changes: number }, []>('select total_changes() as changes').get()?.changes
					const armed = alarms.length
					await object.alarm()
					expect((await object.fetch(tick())).status).toBe(204)
					await Promise.all(pending.splice(0))
					expect(database.query<{ changes: number }, []>('select total_changes() as changes').get()?.changes).toBe(changes)
					expect(alarms).toHaveLength(armed)
				}
				expect(ran).toBe(0)
				// Opening arms the alarm at once; it repairs and runs the job whose wake is overdue.
				const opened = Date.now()
				await acked(await transition(object, 3, 'open'))
				expect(alarms.at(-1)).toBeGreaterThanOrEqual(opened)
				await object.alarm()
				await Promise.all(pending.splice(0))
				expect(ran).toBe(1)
			} finally {
				holds.job = null
			}
		})
	})
})

describe('an upload in flight at the switch', () => {
	test('counts in the drain, its pending row stays as the cleanup intent, and after an eviction the sweep removes its bytes', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database, bucket, pending, restart } = await start()
			// An upload that committed before the switch: its row references its file, whose object stays.
			expect((await upload(object, uploadForm('kept'))).status).toBe(200)
			const [committed] = storedFiles(database)
			expect(committed).toMatchObject({ status: 'live' })

			// Past the bytes the type is sniffed from, so the file is staged before the body stalls.
			const form = uploadForm('interrupted '.repeat(60))
			const held = heldBody(form, form.byteLength - 20)
			const uploading = upload(object, held.body)
			// The pending row committed on its own before the first byte; the bytes are still on their way.
			await until(() => storedFiles(database).length === 2)
			await held.waiting
			const restricting = transition(object, 1, 'read-only')
			expect(await settles(restricting)).toBe(false)
			held.release()
			refusedForMaintenance(await uploading)
			expect(await acked(await restricting)).toEqual({ generation: 1, mode: 'read-only', stillRunning: 0 })
			// The bytes reached R2 and the record of their size was fenced: the committed pending row is what knows them.
			const interrupted = bucket.written.find((key) => key !== committed?.object_key)
			expect(interrupted).toBeDefined()
			expect(storedFiles(database)).toEqual([
				{ status: 'live', object_key: committed?.object_key ?? '' },
				{ status: 'pending', object_key: interrupted ?? '' },
			])
			expect(bucket.deleted).toEqual([])

			// Evicted; the next instance opens, and the sweep runs past the grace, then past the retention window.
			const next = restart()
			await acked(await transition(next, 2, 'open'))
			database.query('update fabrika_files set created_at = ?').run(LONG_AGO)
			makeDue(database, SWEEP_JOB)
			await next.alarm()
			await Promise.all(pending.splice(0))
			expect(storedFiles(database)).toEqual([{ status: 'live', object_key: committed?.object_key ?? '' }])
			expect(queuedDeletions(database)).toEqual([interrupted ?? ''])
			database.query('update fabrika_file_deletions set recorded_at = ?').run(LONG_AGO)
			makeDue(database, SWEEP_JOB)
			await next.alarm()
			await Promise.all(pending.splice(0))
			expect(bucket.deleted).toEqual([interrupted ?? ''])
			expect(bucket.files.has(interrupted ?? '')).toBe(false)
			expect(bucket.files.has(committed?.object_key ?? '')).toBe(true)
		})
	})
})

describe('publishing to R2', () => {
	test('opening writes R2 first: while the put is in flight, and after it failed, the object stays restrictive', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object } = await start({ bucket })
			await acked(await transition(object, 1, 'read-only'))
			let during = 0
			bucket.beforePut = async () => {
				bucket.beforePut = null
				during = (await call(object, 'create', { workspaceId: 'w1', title: 'during' })).status
			}
			bucket.failPuts = 1
			expect((await transition(object, 2, 'open')).status).toBe(503)
			expect(during).toBe(503)
			expect(await maintenance(object)).toEqual({ mode: 'read-only', generation: 1, published: true })
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'refused' })).status).toBe(503)
			expect(await acked(await transition(object, 2, 'open'))).toEqual({ generation: 2, mode: 'open', stillRunning: 0 })
			expect(bucket.state()).toEqual({ generation: 2, mode: 'open' })
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'opened' })).status).toBe(200)
		})
	})

	test('a restricting put that fails keeps the mode pending; the retry puts again and acknowledges only then', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object } = await start({ bucket })
			bucket.failPuts = 1
			expect((await transition(object, 1, 'closed')).status).toBe(503)
			expect(await maintenance(object)).toEqual({ mode: 'closed', generation: 1, published: false })
			expect((await object.fetch(health())).status).toBe(503)
			expect(bucket.state()).toBeNull()
			expect(await acked(await transition(object, 1, 'closed'))).toEqual({ generation: 1, mode: 'closed', stillRunning: 0 })
			expect(await maintenance(object)).toEqual({ mode: 'closed', generation: 1, published: true })
			expect(bucket.state()).toEqual({ generation: 1, mode: 'closed' })
		})
	})

	test('a lost answer is retried under the same generation: the object drains again and answers, and puts nothing new', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object } = await start({ bucket })
			await acked(await transition(object, 1, 'read-only'))
			expect(bucket.puts).toBe(1)
			expect(await acked(await transition(object, 1, 'read-only'))).toEqual({ generation: 1, mode: 'read-only', stillRunning: 0 })
			expect(bucket.puts).toBe(1)
		})
	})

	test('a failed put and an eviction: the next instance reads the older mode, and the retry is a full transition for it', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object, restart } = await start({ bucket })
			await acked(await transition(object, 1, 'read-only'))
			bucket.failPuts = 1
			expect((await transition(object, 2, 'closed')).status).toBe(503)
			const next = restart()
			expect(await maintenance(next)).toEqual({ mode: 'read-only', generation: 1, published: true })
			expect(await acked(await transition(next, 2, 'closed'))).toEqual({ generation: 2, mode: 'closed', stillRunning: 0 })
			expect(bucket.state()).toEqual({ generation: 2, mode: 'closed' })
		})
	})

	test('a conflicting put adopts the higher generation R2 holds and refuses the request as stale', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object } = await start({ bucket })
			expect(await maintenance(object)).toEqual({ mode: 'open', generation: null, published: false })
			// A successor's instance published while this one held the version it read.
			bucket.set({ generation: 7, mode: 'closed' })
			const refused = await transition(object, 5, 'read-only')
			expect(refused.status).toBe(409)
			expect(await refused.json()).toEqual({ refused: 'stale_generation', published: { generation: 7, mode: 'closed' } })
			expect(await maintenance(object)).toEqual({ mode: 'closed', generation: 7, published: true })
			expect((await object.fetch(health())).status).toBe(503)
		})
	})

	test('a conflicting put never overwrites the same generation in another mode: it adopts it and refuses the request as stale', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object } = await start({ bucket })
			await acked(await transition(object, 4, 'read-only'))
			// Another instance published generation 5 closed over the version this one last wrote.
			bucket.set({ generation: 5, mode: 'closed' })
			const refused = await transition(object, 5, 'open')
			expect(refused.status).toBe(409)
			expect(await refused.json()).toEqual({ refused: 'stale_generation', published: { generation: 5, mode: 'closed' } })
			expect(bucket.state()).toEqual({ generation: 5, mode: 'closed' })
			expect(bucket.puts).toBe(2)
			expect(await maintenance(object)).toEqual({ mode: 'closed', generation: 5, published: true })
			refusedForMaintenance(await call(object, 'titles', { workspaceId: 'w1' }))
		})
	})

	test('a conflicting put under a lower generation puts again against the version it read', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object } = await start({ bucket })
			expect(await maintenance(object)).toEqual({ mode: 'open', generation: null, published: false })
			bucket.set({ generation: 3, mode: 'read-only' })
			expect(await acked(await transition(object, 5, 'closed'))).toEqual({ generation: 5, mode: 'closed', stillRunning: 0 })
			expect(bucket.state()).toEqual({ generation: 5, mode: 'closed' })
			expect(bucket.puts).toBe(2)
		})
	})

	test('a lower generation, or the same with another mode, is refused and leaves the state as it was', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object } = await start({ bucket })
			await acked(await transition(object, 4, 'read-only'))
			for (const [generation, mode] of [[3, 'closed'], [4, 'closed'], [2, 'read-only']] as const) {
				const refused = await transition(object, generation, mode)
				expect(refused.status).toBe(409)
				expect(await refused.json()).toEqual({ refused: 'stale_generation', published: { generation: 4, mode: 'read-only' } })
			}
			expect(await maintenance(object)).toEqual({ mode: 'read-only', generation: 4, published: true })
			expect(bucket.puts).toBe(1)
		})
	})
})

describe('cold starts', () => {
	test('an unreadable R2 answers 503 to ordinary and ops requests, and the next request reads it again', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object, loads } = await start({ bucket })
			bucket.failReads = 2
			const ordinary = await object.fetch(health())
			expect(ordinary.status).toBe(503)
			expect(ordinary.headers.get('Retry-After')).toBe('30')
			expect((await object.fetch(opsRequest('inspect', { object: 'application', content: false }))).status).toBe(503)
			expect(loads.count).toBe(0)
			expect((await object.fetch(health())).status).toBe(200)
			expect(await maintenance(object)).toEqual({ mode: 'open', generation: null, published: false })
		})
	})

	test('a stored state that does not parse is never read as open', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.objects.set(STATE_KEY, { body: '{"generation":1,"mode":"open","extra":true}', etag: 'v1' })
			const { object } = await start({ bucket })
			expect((await object.fetch(health())).status).toBe(503)
		})
	})

	test('a restricted cold start with a pending migration does not migrate or boot until the migrate request', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 2, mode: 'read-only' })
			const { object, database } = await start({ bucket })
			const refused = await call(object, 'titles', { workspaceId: 'w1' })
			expect(refused.status).toBe(503)
			expect(refused.headers.get('Retry-After')).toBe('30')
			expect(hasTable(database, 'notes')).toBe(false)
			expect(hasTable(database, 'fabrika_migrations')).toBe(false)

			const stale = await object.fetch(opsRequest('migrate', { object: 'application', generation: 1 }))
			expect(stale.status).toBe(409)
			expect(await stale.json()).toEqual({ refused: 'stale_generation', published: { generation: 2, mode: 'read-only' } })
			expect(hasTable(database, 'notes')).toBe(false)

			const migrated = await object.fetch(opsRequest('migrate', { object: 'application', generation: 2 }))
			expect(migrated.status).toBe(200)
			const ack = parseOpsMigrateAck(await migrated.json())
			expect(ack?.generation).toBe(2)
			expect(ack?.migrations.map((migration) => `${migration.bundle}/${migration.name}`)).toContain('app/20261022120000_notes.sql')
			expect(hasTable(database, 'notes')).toBe(true)
			// Read-only: the booted application serves reads and refuses writes.
			expect((await call(object, 'titles', { workspaceId: 'w1' })).status).toBe(200)
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'refused' })).status).toBe(503)
		})
	})

	test('a restricted cold start without a pending migration boots and serves reads', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const database = new BunDatabase(':memory:')
			const first = await start({ bucket, database })
			expect((await call(first.object, 'create', { workspaceId: 'w1', title: 'kept' })).status).toBe(200)
			await acked(await transition(first.object, 1, 'read-only'))
			const next = first.restart()
			const read = await call(next, 'titles', { workspaceId: 'w1' })
			expect(read.status).toBe(200)
			expect(await read.json()).toEqual({ result: { titles: ['kept'] } })
		})
	})

	test('an inspect object refuses ordinary traffic and never loads the application', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 1, mode: 'inspect' })
			const { object, loads } = await start({ bucket })
			expect((await object.fetch(health())).status).toBe(503)
			expect((await object.fetch(tick())).status).toBe(204)
			await object.alarm()
			const migrate = await object.fetch(opsRequest('migrate', { object: 'application', generation: 1 }))
			expect(migrate.status).toBe(409)
			expect(loads.count).toBe(0)
			expect(await maintenance(object)).toEqual({ mode: 'inspect', generation: 1, published: true })
		})
	})

	test('an application that fails to boot still accepts a transition', async () => {
		await keepingProcessEnvironment(async () => {
			const { object } = await start({ load: () => Promise.reject(new Error('the module exploded while loading')) })
			await expect(object.fetch(health())).rejects.toThrow('the module exploded while loading')
			expect(await acked(await transition(object, 1, 'closed'))).toEqual({ generation: 1, mode: 'closed', stillRunning: 0 })
		})
	})
})

/** The reads a cold start makes beside the barrier's state, and what each failure still answers (ADR-0069 §3, cold starts). */
describe('the reads of a cold start', () => {
	const RECORD_KEY = '__fabrika/ops/application.migration.json'
	const create = (object: ObjectStub, title: string) => call(object, 'create', { workspaceId: 'w1', title })

	test('the barrier state, the migration record and the key set are read at once; concurrent requests share the boot and one key set call', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const started = new Set<string>()
			const answer = Promise.withResolvers<void>()
			bucket.beforeGet = async (key) => {
				started.add(key === STATE_KEY ? 'state' : isMigrationRecordKey(key) ? 'record' : key)
				await answer.promise
			}
			let jwksCalls = 0
			const { object, loads } = await start({
				bucket,
				getJwks: async () => {
					jwksCalls++
					started.add('jwks')
					await answer.promise
					return await keySource.getJwks()
				},
			})
			const responses = [create(object, 'first'), call(object, 'titles', { workspaceId: 'w1' })]
			// In sequence, the record is read only once the state answered, and the key set once the application serves.
			await until(() => started.size === 3)
			expect([...started].sort()).toEqual(['jwks', 'record', 'state'])
			answer.resolve()
			expect((await Promise.all(responses)).map((response) => response.status)).toEqual([200, 200])
			expect(loads.count).toBe(1)
			expect(jwksCalls).toBe(1)
		})
	})

	test('a record read beside the barrier that R2 has not answered when the boot takes the gate is not awaited: the boot reads it again', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object, database } = await start({ bucket })
			let recordReads = 0
			bucket.beforeGet = async (key) => {
				// A cold R2 answers the record read ahead only after the boot entered its critical section.
				if (key === RECORD_KEY && ++recordReads === 1) {
					await until(() => object.held())
				}
			}
			// In workerd that answer is delivered only once the section ends: a boot that awaited it there never ended.
			const served = await Promise.race([create(object, 'served'), Bun.sleep(2_000).then(() => null)])
			expect(served?.status).toBe(200)
			expect(recordReads).toBe(2)
			expect(noteTitles(database)).toEqual(['served'])
		})
	})

	test("a restriction that arrives while the record read ahead is under way finds the cold start's migration done, never after its acknowledgement", async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object, database } = await start({ bucket })
			const reads: string[] = []
			const answer = Promise.withResolvers<void>()
			bucket.beforeGet = async (key) => {
				reads.push(key)
				if (key === RECORD_KEY && reads.filter((read) => read === RECORD_KEY).length === 1) {
					await answer.promise
				}
			}
			const served = create(object, 'served')
			await until(() => reads.includes(STATE_KEY) && reads.includes(RECORD_KEY))
			/** Whether the migration had run when the restriction was acknowledged. */
			const migratedAtAck: boolean[] = []
			const restricted = transition(object, 1, 'read-only').then((response) => {
				migratedAtAck.push(hasTable(database, 'notes'))
				return response
			})
			expect(await acked(await restricted)).toEqual({ generation: 1, mode: 'read-only', stillRunning: 0 })
			answer.resolve()
			await served
			// The cold start found the object open: it migrated before the restriction, which ADR-0069 §3 forbids after it.
			expect(migratedAtAck).toEqual([true])
			expect(hasTable(database, 'notes')).toBe(true)
		})
	})

	test('a barrier read that fails refuses, whatever the reads beside it answered, and the next request reads each again', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.failReads = 1
			bucket.records.failReads(1)
			let jwksCalls = 0
			const { object, loads, database } = await start({
				bucket,
				getJwks: () => (++jwksCalls === 1 ? Promise.reject(new Error('IAM is down')) : keySource.getJwks()),
			})
			// bun:test fails on any unhandled rejection: none of the failed reads may leave one.
			refusedForMaintenance(await create(object, 'refused'))
			expect(loads.count).toBe(0)
			expect(hasTable(database, 'notes')).toBe(false)
			expect((await create(object, 'served')).status).toBe(200)
			expect(noteTitles(database)).toEqual(['served'])
			expect(jwksCalls).toBe(2)
		})
	})

	test('a record read beside the barrier that fails is read again by the boot; when that fails too, nothing migrates and the next event does', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.records.failReads(1)
			const first = await start({ bucket })
			expect((await create(first.object, 'served')).status).toBe(200)

			const again = new Bucket()
			again.records.failReads(2)
			const next = await start({ bucket: again })
			refusedForMaintenance(await create(next.object, 'held'))
			expect(hasTable(next.database, 'notes')).toBe(false)
			expect(again.records.written).toEqual([])
			expect((await create(next.object, 'served')).status).toBe(200)
			expect(noteTitles(next.database)).toEqual(['served'])
		})
	})

	test('a key set read beside the barrier that fails is fetched again by the verification; while IAM stays down, the request is a 503', async () => {
		await keepingProcessEnvironment(async () => {
			let jwksCalls = 0
			const recovering = await start({
				getJwks: () => (++jwksCalls === 1 ? Promise.reject(new Error('IAM is down')) : keySource.getJwks()),
			})
			expect((await create(recovering.object, 'served')).status).toBe(200)
			expect(jwksCalls).toBe(2)

			const down = await start({ getJwks: () => Promise.reject(new Error('IAM is down')) })
			const refused = await create(down.object, 'refused')
			expect(refused.status).toBe(503)
			expect(noteTitles(down.database)).toEqual([])
		})
	})

	test('a record read beside the barrier is not used once an ops request started before the boot: the boot reads it again', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const reads: string[] = []
			const state = Promise.withResolvers<void>()
			bucket.beforeGet = async (key) => {
				reads.push(key)
				if (key === STATE_KEY) {
					await state.promise
				}
			}
			const { object, database } = await start({ bucket })
			const served = create(object, 'served')
			await until(() => reads.includes(RECORD_KEY))
			// The record read ahead holds none; an ops request starts, and the record changes while the state is read.
			const view = object.fetch(opsRequest('inspect', { object: 'application', content: false }))
			const other: OpsMigrationRecord = {
				id: '0192f0c4-7a1e-7c3b-9d2a-5e6f7a8b9c0d',
				version: null,
				bookmark: null,
				startDigest: '0'.repeat(64),
				files: [{ bundle: 'app', name: '20261022120000_notes.sql', checksum: 'a'.repeat(64) }],
				at: '2026-11-26T20:00:00.000Z',
				outcome: 'rolled_back',
				committedBookmark: null,
				booted: null,
			}
			bucket.records.objects.set(RECORD_KEY, { body: JSON.stringify(other), etag: 'other' })
			state.resolve()
			// With the read ahead, the boot would put its record as if none existed, conflict, and admit nothing.
			expect((await served).status).toBe(200)
			expect((await view).status).toBe(200)
			expect(bucket.records.record('application')).toMatchObject({ outcome: 'committed', booted: expect.any(String) })
			expect(bucket.records.record('application')?.id).not.toBe(other.id)
			expect(noteTitles(database)).toEqual(['served'])
		})
	})

	/** An object that booted and holds a due wake of `slow`; `restart()` gives its next instance, as after an eviction. */
	async function bootedWithDueJob(options: StartOptions): Promise<Started> {
		const started = await start(options)
		expect((await create(started.object, 'kept')).status).toBe(200)
		await Promise.all(started.pending.splice(0))
		makeDue(started.database, 'slow')
		return started
	}

	/** Counts the runs of `slow` while `work` runs. */
	async function countingRuns(work: (runs: { count: number }) => Promise<void>): Promise<void> {
		const runs = { count: 0 }
		holds.job = () => {
			runs.count++
			return Promise.resolve()
		}
		try {
			await work(runs)
		} finally {
			holds.job = null
		}
	}

	test("an alarm's cold start reads the migration record beside the barrier state and boots with that read; it reads no key set ahead", async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			let jwksCalls = 0
			const { restartIsolate, pending, loads } = await bootedWithDueJob({
				bucket,
				getJwks: () => {
					jwksCalls++
					return keySource.getJwks()
				},
			})
			const before = jwksCalls
			const reads: string[] = []
			const answer = Promise.withResolvers<void>()
			bucket.beforeGet = async (key) => {
				reads.push(key)
				await answer.promise
			}
			await countingRuns(async (runs) => {
				const firing = restartIsolate().alarm()
				// In sequence, the record is read only once the state answered.
				await until(() => reads.includes(STATE_KEY) && reads.includes(RECORD_KEY))
				// No key set read ahead: the first verification, a job's workload token, comes after the boot.
				expect(jwksCalls).toBe(before)
				answer.resolve()
				await firing
				await Promise.all(pending.splice(0))
				expect(runs.count).toBe(1)
			})
			// The boot took the read started beside the state rather than reading the record again.
			expect(reads.filter((key) => key === RECORD_KEY)).toHaveLength(1)
			// A fresh isolate loaded the application again.
			expect(loads.count).toBe(2)
		})
	})

	test("a record read beside an alarm's barrier that R2 has not answered when its boot takes the gate is not awaited: the boot reads it again", async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { restartIsolate, pending } = await bootedWithDueJob({ bucket })
			let recordReads = 0
			await countingRuns(async (runs) => {
				const object = restartIsolate()
				bucket.beforeGet = async (key) => {
					// A cold R2 answers the record read ahead only after the boot entered its critical section.
					if (key === RECORD_KEY && ++recordReads === 1) {
						await until(() => object.held())
					}
				}
				// In workerd that answer is delivered only once the section ends: a boot that awaited it there never ended.
				const fired = await Promise.race([object.alarm().then(() => true), Bun.sleep(2_000).then(() => false)])
				expect(fired).toBe(true)
				await Promise.all(pending.splice(0))
				expect(runs.count).toBe(1)
			})
			expect(recordReads).toBe(2)
		})
	})

	test("a record read beside an alarm's barrier that fails is read again by its boot; when that fails too, no job runs and the alarm is armed again", async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { restart, pending, alarms, database } = await bootedWithDueJob({ bucket })
			const reads: string[] = []
			bucket.beforeGet = (key) => Promise.resolve(void reads.push(key))
			const logged: string[] = []
			const log = spyOn(console, 'error').mockImplementation((...line: unknown[]) => void logged.push(line.map(String).join(' ')))
			try {
				await countingRuns(async (runs) => {
					bucket.records.failReads(1)
					await restart().alarm()
					await Promise.all(pending.splice(0))
					expect(runs.count).toBe(1)
					expect(reads.filter((key) => key === RECORD_KEY)).toHaveLength(2)

					makeDue(database, 'slow')
					const written = bucket.records.written.length
					bucket.records.failReads(2)
					const next = restart()
					const armed = alarms.length
					const failedAt = Date.now()
					await next.alarm()
					await Promise.all(pending.splice(0))
					expect(runs.count).toBe(1)
					expect(bucket.records.written).toHaveLength(written)
					expect(alarms).toHaveLength(armed + 1)
					expect(alarms.at(-1)).toBeGreaterThanOrEqual(failedAt + ALARM_RETRY_MS)
					expect(logged).toEqual(['fabrika: the alarm failed: alarm_failed'])

					await next.alarm()
					await Promise.all(pending.splice(0))
					expect(runs.count).toBe(2)
				})
			} finally {
				log.mockRestore()
			}
		})
	})

	test("an alarm's cold start whose barrier is not open, or unreadable, boots nothing and runs nothing, whatever the record read beside it answered", async () => {
		await keepingProcessEnvironment(async () => {
			const restricted = await start()
			// An ops request names the object without booting it.
			await acked(await transition(restricted.object, 1, 'read-only'))
			const reads: string[] = []
			restricted.bucket.beforeGet = (key) => Promise.resolve(void reads.push(key))
			restricted.bucket.records.failReads(1)
			const armed = restricted.alarms.length
			// bun:test fails on any unhandled rejection: the record read no boot takes may leave none.
			await restricted.restart().alarm()
			expect(reads).toContain(RECORD_KEY)
			expect(restricted.loads.count).toBe(0)
			expect(hasTable(restricted.database, 'notes')).toBe(false)
			expect(restricted.alarms).toHaveLength(armed)
			expect(restricted.bucket.records.written).toEqual([])

			const unreadable = await start()
			expect(await maintenance(unreadable.object)).toMatchObject({ mode: 'open' })
			unreadable.bucket.failReads = 1
			unreadable.bucket.records.failReads(1)
			const next = unreadable.restart()
			const before = unreadable.alarms.length
			// Fails closed: a state R2 could not give is never read as `open`, and the next alarm reads it again.
			await next.alarm()
			expect(unreadable.loads.count).toBe(0)
			expect(hasTable(unreadable.database, 'notes')).toBe(false)
			expect(unreadable.alarms).toHaveLength(before)
			await next.alarm()
			expect(unreadable.loads.count).toBe(1)
			expect(hasTable(unreadable.database, 'notes')).toBe(true)
		})
	})
})

describe('the store the barrier publishes through', () => {
	test('one transition runs at a time: the next waits for the drain of the one before it', async () => {
		const puts: number[] = []
		const store: MaintenanceStore = {
			read: () => Promise.resolve(null),
			put: (state) => {
				puts.push(state.generation)
				return Promise.resolve(`v${state.generation}`)
			},
		}
		const barrier = await MaintenanceBarrier.load(store)
		const write = barrier.event().admit('write')
		if (write === null) throw new Error('an open object admits a write')
		const first = barrier.transition({ generation: 1, mode: 'read-only' })
		const second = barrier.transition({ generation: 2, mode: 'closed' })
		expect(await settles(first)).toBe(false)
		expect(puts).toEqual([1])
		write.release()
		expect(await first).toMatchObject({ kind: 'acknowledged', ack: { generation: 1 } })
		expect(await second).toMatchObject({ kind: 'acknowledged', ack: { generation: 2 } })
		expect(puts).toEqual([1, 2])
	})
})

describe("a data step in the barrier's turn", () => {
	/** R2 as a versioned map; `gate` holds every put until it settles. */
	function gatedStore(): { readonly store: MaintenanceStore; hold(): () => void } {
		let held: { state: OpsPublishedState; version: string } | null = null
		let gate: Promise<void> = Promise.resolve()
		return {
			store: {
				read: () => Promise.resolve(held),
				put: async (state, version) => {
					await gate
					if ((held?.version ?? null) !== version) return null
					held = { state, version: `v${state.generation}` }
					return held.version
				},
			},
			hold() {
				const release = Promise.withResolvers<void>()
				gate = release.promise
				return release.resolve
			},
		}
	}

	test('runs only under the published generation, with its mode, and a stale step names what R2 holds', async () => {
		const { store } = gatedStore()
		const barrier = await MaintenanceBarrier.load(store, { drainBoundMs: 10 })
		const work = (mode: OpsPublishedState['mode']) => Promise.resolve({ value: mode, holdUntil: null })
		expect(barrier.published).toBeNull()
		expect(await barrier.step(1, work)).toEqual({ kind: 'stale', published: null })
		await barrier.transition({ generation: 3, mode: 'inspect' })
		expect(barrier.published).toEqual({ generation: 3, mode: 'inspect' })
		expect(await barrier.step(3, work)).toEqual({ kind: 'ran', value: 'inspect' })
		expect(await barrier.step(2, work)).toEqual({ kind: 'stale', published: { generation: 3, mode: 'inspect' } })
	})

	test('a step waits for the put of a pending state; one R2 never confirmed runs no step and names what R2 last confirmed', async () => {
		const { store, hold } = gatedStore()
		const barrier = await MaintenanceBarrier.load(store, { drainBoundMs: 10 })
		await barrier.transition({ generation: 3, mode: 'read-only' })
		const release = hold()
		// Pending: memory switched to closed at 4 before the put; the step queued behind it validates once it settles.
		const closing = barrier.transition({ generation: 4, mode: 'closed' })
		let ran = false
		const step = barrier.step(4, () => {
			ran = true
			return Promise.resolve({ value: null, holdUntil: null })
		})
		expect(await settles(step)).toBe(false)
		release()
		expect((await closing).kind).toBe('acknowledged')
		expect(await step).toEqual({ kind: 'ran', value: null })
		expect(ran).toBe(true)
		// A put that fails leaves the state pending: the step is stale, naming 4 closed, what R2 confirmed.
		const failing = await MaintenanceBarrier.load({ read: store.read, put: () => Promise.reject(new Error('R2 is down')) }, { drainBoundMs: 10 })
		expect((await failing.transition({ generation: 5, mode: 'inspect' })).kind).toBe('failed')
		expect(await failing.step(5, () => Promise.resolve({ value: null, holdUntil: null }))).toEqual({
			kind: 'stale',
			published: { generation: 4, mode: 'closed' },
		})
		expect(failing.published).toEqual({ generation: 4, mode: 'closed' })
	})

	test('a transition waits for a running step, and then for what the step holds the turn until', async () => {
		const { store } = gatedStore()
		const barrier = await MaintenanceBarrier.load(store, { drainBoundMs: 10 })
		await barrier.transition({ generation: 1, mode: 'inspect' })
		const running = Promise.withResolvers<void>()
		const holding = Promise.withResolvers<void>()
		const step = barrier.step(1, async () => {
			await running.promise
			return { value: 'answered', holdUntil: holding.promise }
		})
		const opened = barrier.transition({ generation: 2, mode: 'open' })
		expect(await settles(opened)).toBe(false)
		running.resolve()
		expect(await step).toEqual({ kind: 'ran', value: 'answered' })
		expect(await settles(opened)).toBe(false)
		holding.resolve()
		expect((await opened).kind).toBe('acknowledged')
	})

	test('a step that rejects releases the turn', async () => {
		const { store } = gatedStore()
		const barrier = await MaintenanceBarrier.load(store, { drainBoundMs: 10 })
		await barrier.transition({ generation: 1, mode: 'inspect' })
		await expect(barrier.step(1, () => Promise.reject(new Error('the step failed')))).rejects.toThrow('the step failed')
		expect((await barrier.transition({ generation: 2, mode: 'open' })).kind).toBe('acknowledged')
	})

	test('a step requested while a transition publishes runs after it, under the generation it published', async () => {
		const { store, hold } = gatedStore()
		const barrier = await MaintenanceBarrier.load(store, { drainBoundMs: 10 })
		await barrier.transition({ generation: 1, mode: 'inspect' })
		const release = hold()
		const opened = barrier.transition({ generation: 2, mode: 'open' })
		const step = barrier.step(1, () => Promise.resolve({ value: null, holdUntil: null }))
		expect(await settles(step)).toBe(false)
		release()
		expect((await opened).kind).toBe('acknowledged')
		expect(await step).toEqual({ kind: 'stale', published: { generation: 2, mode: 'open' } })
	})
})

describe('the stretch of modes that write nothing', () => {
	/** R2 as a map of the state and the frozen record; `stored` seeds what a cold start finds. */
	function frozenStore(stored: { state?: OpsPublishedState; frozen?: FrozenRecord } = {}) {
		let held = stored.state === undefined ? null : { state: stored.state, version: 'v0' }
		let frozen = stored.frozen ?? null
		const store: MaintenanceStore = {
			read: () => Promise.resolve(held),
			put: (state) => {
				held = { state, version: `v${state.generation}` }
				return Promise.resolve(held.version)
			},
			readFrozen: () => Promise.resolve(frozen),
			putFrozen: (record) => {
				frozen = record
				return Promise.resolve()
			},
		}
		return { store, frozen: () => frozen, state: () => held?.state ?? null }
	}

	test('restricting starts it, restricted to restricted keeps it, open ends it, and restricting again starts anew', async () => {
		const { store, frozen } = frozenStore()
		const barrier = await MaintenanceBarrier.load(store, { drainBoundMs: 10 })
		expect(barrier.frozenSince).toBeNull()
		await barrier.transition({ generation: 1, mode: 'read-only' })
		expect(barrier.frozenSince).toBe(1)
		await barrier.transition({ generation: 2, mode: 'closed' })
		await barrier.transition({ generation: 3, mode: 'inspect' })
		expect(barrier.frozenSince).toBe(1)
		expect(frozen()).toEqual({ generation: 3, since: 1 })
		await barrier.transition({ generation: 4, mode: 'open' })
		expect(barrier.frozenSince).toBeNull()
		await barrier.transition({ generation: 5, mode: 'read-only' })
		expect(barrier.frozenSince).toBe(5)
	})

	test('a data step that writes starts it again at the current generation, before it writes', async () => {
		const { store, frozen } = frozenStore()
		const barrier = await MaintenanceBarrier.load(store, { drainBoundMs: 10 })
		await barrier.transition({ generation: 1, mode: 'read-only' })
		await barrier.transition({ generation: 2, mode: 'inspect' })
		const result = await barrier.step(2, async () => {
			await barrier.restrictedWrite()
			return { value: frozen(), holdUntil: null }
		})
		expect(result).toEqual({ kind: 'ran', value: { generation: 2, since: 2 } })
		expect(barrier.frozenSince).toBe(2)
	})

	test('a cold start resumes a record written at the published generation', async () => {
		const { store } = frozenStore({ state: { generation: 4, mode: 'read-only' }, frozen: { generation: 4, since: 2 } })
		expect((await MaintenanceBarrier.load(store)).frozenSince).toBe(2)
	})

	test.each(
		[
			['no record', undefined],
			['a record of an older generation, as after a put that failed or a release that kept none', { generation: 3, since: 2 }],
			['a record of a newer generation', { generation: 5, since: 2 }],
		] as const,
	)('a restricted cold start with %s starts the stretch at the published generation', async (_, frozen) => {
		const { store } = frozenStore({ state: { generation: 4, mode: 'read-only' }, ...(frozen === undefined ? {} : { frozen }) })
		expect((await MaintenanceBarrier.load(store)).frozenSince).toBe(4)
	})

	test('an open cold start has none, whatever record is left', async () => {
		const { store } = frozenStore({ state: { generation: 4, mode: 'open' }, frozen: { generation: 4, since: 2 } })
		expect((await MaintenanceBarrier.load(store)).frozenSince).toBeNull()
	})

	test('a put of the record that fails leaves the transition acknowledged and the next cold start conservative', async () => {
		const { store, state } = frozenStore()
		const failing: MaintenanceStore = { ...store, putFrozen: () => Promise.reject(new Error('R2 is down')) }
		const barrier = await MaintenanceBarrier.load(failing, { drainBoundMs: 10 })
		await barrier.transition({ generation: 1, mode: 'read-only' })
		expect((await barrier.transition({ generation: 2, mode: 'read-only' })).kind).toBe('acknowledged')
		expect(barrier.frozenSince).toBe(1)
		expect(state()).toEqual({ generation: 2, mode: 'read-only' })
		expect((await MaintenanceBarrier.load(store)).frozenSince).toBe(2)
	})
})

describe('the migrating boot through the object', () => {
	const VERSION = { id: '5a1c3f0e-1111-4c2d-9e3a-0123456789ab', tag: '', timestamp: '2026-11-26T20:00:00.000Z' }
	const BROKEN = { name: '20291231000000_broken.sql', sql: 'CREATE TABLE broken (id TEXT PRIMARY KEY) STRICT;\nINSERT INTO no_such_table VALUES (1);' }
	const migrate = (object: ObjectStub, generation = 2) => object.fetch(opsRequest('migrate', { object: 'application', generation }))

	test('migrate answers the record it committed and marked booted, with the Worker version and both bookmarks', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 2, mode: 'read-only' })
			const { object } = await start({ bucket, version: VERSION, bookmarks: true })
			const response = await migrate(object)
			expect(response.status).toBe(200)
			const ack = parseOpsMigrateAck(await response.json())
			// The answer names the version that answers, beside the version that wrote the record.
			expect(ack?.version).toBe(VERSION.id)
			const record = ack?.record
			expect(record).toMatchObject({ version: VERSION.id, bookmark: 'bm-00000001', outcome: 'committed', committedBookmark: 'bm-00000002' })
			expect(record?.booted).toEqual(expect.any(String))
			expect(record?.files.map((file) => `${file.bundle}/${file.name}`)).toContain('app/20261022120000_notes.sql')
			expect(bucket.records.record('application')).toEqual(record ?? null)
		})
	})

	test('an open cold start writes booted before its first ordinary event; a failed put of it admits nothing and migrates nothing again', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			// The record and its outcome land; the put of booted fails.
			bucket.records.failPuts(1, 2)
			const { object, database } = await start({ bucket })
			const held = await call(object, 'create', { workspaceId: 'w1', title: 'held' })
			expect(held.status).toBe(503)
			expect(hasTable(database, 'notes')).toBe(true)
			expect(noteTitles(database)).toEqual([])
			expect(bucket.records.record('application')).toMatchObject({ outcome: 'committed', booted: null })
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'served' })).status).toBe(200)
			expect(bucket.records.record('application')?.booted).toEqual(expect.any(String))
			expect(bucket.records.written).toHaveLength(3)
		})
	})

	test('a failing file rolls the whole set back: migrate is 422 rolled_back, and ordinary traffic gets the failure', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 2, mode: 'read-only' })
			const { object, database } = await start({ bucket, migrations: [BROKEN] })
			const response = await migrate(object)
			expect(response.status).toBe(422)
			const failure = parseOpsMigrationFailure(await response.json())
			expect(failure?.reason).toBe('rolled_back')
			expect(failure?.record).toEqual(bucket.records.record('application') ?? undefined)
			expect(hasTable(database, 'notes')).toBe(false)
			expect(hasTable(database, 'fabrika_migrations')).toBe(false)
			await expect(call(object, 'titles', { workspaceId: 'w1' })).rejects.toThrow('rolled_back')
		})
	})

	test('a record that cannot be written migrates nothing: migrate is 422 record_unwritable, and the next migrate runs', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 2, mode: 'read-only' })
			bucket.records.failPuts(1)
			const { object, database } = await start({ bucket })
			const response = await migrate(object)
			expect(response.status).toBe(422)
			const failure = parseOpsMigrationFailure(await response.json())
			expect(failure?.reason).toBe('record_unwritable')
			expect(failure?.record.outcome).toBeNull()
			expect(bucket.records.record('application')).toBeNull()
			expect(hasTable(database, 'fabrika_migrations')).toBe(false)
			expect((await migrate(object)).status).toBe(200)
			expect(hasTable(database, 'notes')).toBe(true)
		})
	})

	test('in open, a record that cannot be written is a 503 to ordinary traffic, and the next event migrates', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.records.failPuts(1)
			const { object, database } = await start({ bucket })
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'held' })).status).toBe(503)
			expect(hasTable(database, 'notes')).toBe(false)
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'served' })).status).toBe(200)
			expect(noteTitles(database)).toEqual(['served'])
		})
	})

	test('without the version metadata binding, or bookmarks, the record names neither', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const { object } = await start({ bucket })
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'kept' })).status).toBe(200)
			expect(bucket.records.record('application')).toMatchObject({ version: null, bookmark: null, committedBookmark: null, outcome: 'committed' })
		})
	})

	const LOADER_FAILURE = () => Promise.reject(new Error('the module exploded while loading'))

	test('a reset between the commit and its outcome: the next migrate reconciles committed, migrates nothing again, and boots', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 2, mode: 'read-only' })
			// The record lands; the put of the outcome fails, as the end of the event after the commit would leave it.
			bucket.records.failPuts(1, 1)
			const { object, database } = await start({ bucket })
			expect((await migrate(object)).status).toBe(503)
			expect(hasTable(database, 'notes')).toBe(true)
			expect(bucket.records.record('application')?.outcome).toBeNull()
			const response = await migrate(object)
			expect(response.status).toBe(200)
			expect(parseOpsMigrateAck(await response.json())?.record).toMatchObject({ outcome: 'committed', booted: expect.any(String) })
			expect(bucket.records.written).toHaveLength(3)
		})
	})

	test('a commit never booted, then a boot that fails elsewhere: migrate is 422 committed with the record, and its I/O failure a 503', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 2, mode: 'read-only' })
			const database = new BunDatabase(':memory:')
			// The record and its outcome land; the put of booted fails, and the instance is gone before it lands.
			bucket.records.failPuts(1, 2)
			const first = await start({ bucket, database })
			expect((await migrate(first.object)).status).toBe(503)
			const committed = bucket.records.record('application')
			if (committed === null) throw new Error('expected the record')
			expect(committed).toMatchObject({ outcome: 'committed', booted: null })
			// The next isolate cannot load the application.
			const next = await start({ bucket, database, load: LOADER_FAILURE })
			bucket.records.failReads(1)
			expect((await migrate(next.object)).status).toBe(503)
			const response = await migrate(next.object)
			expect(response.status).toBe(422)
			expect(parseOpsMigrationFailure(await response.json())).toEqual({
				refused: 'migration_failed',
				reason: 'committed',
				record: committed,
				version: null,
			})
			await expect(call(next.object, 'titles', { workspaceId: 'w1' })).rejects.toThrow('the module exploded while loading')
		})
	})

	test('a commit left without an outcome, then a boot that fails elsewhere: the record is reconciled and answered as committed', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 2, mode: 'read-only' })
			const database = new BunDatabase(':memory:')
			bucket.records.failPuts(1, 1)
			expect((await migrate((await start({ bucket, database })).object)).status).toBe(503)
			const next = await start({ bucket, database, load: LOADER_FAILURE, bookmarks: true })
			const response = await migrate(next.object)
			expect(response.status).toBe(422)
			const failure = parseOpsMigrationFailure(await response.json())
			expect(failure?.reason).toBe('committed')
			expect(failure?.record).toMatchObject({ outcome: 'committed', committedBookmark: 'bm-00000001', booted: null })
			expect(bucket.records.record('application')).toEqual(failure?.record ?? null)
		})
	})

	test('a boot that keeps failing while the record cannot be read keeps its backoff: ordinary traffic is a 503 that loads nothing again', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const database = new BunDatabase(':memory:')
			bucket.records.failPuts(1, 2)
			expect((await call((await start({ bucket, database })).object, 'create', { workspaceId: 'w1', title: 'held' })).status).toBe(503)
			bucket.set({ generation: 2, mode: 'open' })
			const next = await start({ bucket, database, load: LOADER_FAILURE })
			bucket.records.failReads(1_000)
			let now = Date.parse('2026-11-26T20:00:00.000Z')
			const clock = spyOn(Date, 'now').mockImplementation(() => now)
			try {
				for (let request = 0; request < 5; request++) {
					expect((await call(next.object, 'titles', { workspaceId: 'w1' })).status).toBe(503)
				}
				expect(next.loads.count).toBe(1)
				// Past the first backoff the next event boots again, once.
				now += 1_001
				for (let request = 0; request < 3; request++) {
					expect((await call(next.object, 'titles', { workspaceId: 'w1' })).status).toBe(503)
				}
				expect(next.loads.count).toBe(2)
				// An explicit migrate reads the record again, and answers 503 while it cannot.
				expect((await migrate(next.object)).status).toBe(503)
				expect(next.loads.count).toBe(3)
			} finally {
				clock.mockRestore()
			}
		})
	})

	test('a boot that fails with no record of a commit stays the empty 500', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			bucket.set({ generation: 2, mode: 'read-only' })
			const { object } = await start({ bucket, load: LOADER_FAILURE })
			const response = await migrate(object)
			expect(response.status).toBe(500)
			expect(await response.text()).toBe('')
		})
	})

	test('a record another writer put first: the put conflicts, nothing is admitted, and the next event reads it again and migrates', async () => {
		await keepingProcessEnvironment(async () => {
			const bucket = new Bucket()
			const other: OpsMigrationRecord = {
				id: '0192f0c4-7a1e-7c3b-9d2a-5e6f7a8b9c0d',
				version: null,
				bookmark: null,
				startDigest: '0'.repeat(64),
				files: [{ bundle: 'app', name: '20261022120000_notes.sql', checksum: 'a'.repeat(64) }],
				at: '2026-11-26T20:00:00.000Z',
				outcome: 'rolled_back',
				committedBookmark: null,
				booted: null,
			}
			bucket.records.beforePut = (key) => {
				bucket.records.beforePut = null
				bucket.records.objects.set(key, { body: JSON.stringify(other), etag: 'other' })
			}
			const { object, database } = await start({ bucket })
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'held' })).status).toBe(503)
			expect(hasTable(database, 'notes')).toBe(false)
			expect(bucket.records.record('application')).toEqual(other)
			expect((await call(object, 'create', { workspaceId: 'w1', title: 'served' })).status).toBe(200)
			const record = bucket.records.record('application')
			expect(record).toMatchObject({ outcome: 'committed', booted: expect.any(String) })
			expect(record?.id).not.toBe(other.id)
			expect(noteTitles(database)).toEqual(['served'])
		})
	})
})

describe('whoever has access after a maintenance (ADR-0106)', () => {
	const live = { implementation: () => serve(liveContract, { database: scoped(liveTables) }) }
	/** What waits to be told to the hub, and what was, as the first change after it would. */
	const ends = (database: BunDatabase): string[] => {
		const found = database.query<{ topic: string }, []>("select topic from fabrika_live_changes where topic like '-%'").all()
		database.run("delete from fabrika_live_changes where topic like '-%'")
		return found.map((row) => row.topic)
	}

	test("a restore to an earlier time ends everybody's access before the object serves again, though the triggers stand", async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database, kv, restart } = await start(live)
			await acked(await transition(object, 1, 'open'))
			expect((await object.fetch(health())).status).toBe(200)
			ends(database)
			// Neither the next event nor the next instance of the same opening ends anything.
			expect((await object.fetch(health())).status).toBe(200)
			expect((await restart().fetch(health())).status).toBe(200)
			expect(ends(database)).toEqual([])

			const [rows, keys] = [database.serialize(), [...kv]]
			await acked(await transition(object, 2, 'inspect'))
			// The storage of before it, at the generation the operation opens it at.
			const rewound = await start({ ...live, database: BunDatabase.deserialize(rows), bucket: bucketOpenAt(3) })
			for (const [key, value] of keys) rewound.kv.set(key, value)
			expect((await rewound.object.fetch(health())).status).toBe(200)
			expect(ends(rewound.database)).toEqual(['-*'])
			expect((await rewound.restart().fetch(health())).status).toBe(200)
			expect(ends(rewound.database)).toEqual([])
		})
	})

	test("an import into another object ends everybody's access, though no trigger stood to be dropped", async () => {
		await keepingProcessEnvironment(async () => {
			const from = await start(live)
			expect((await from.object.fetch(health())).status).toBe(200)
			// As the importer leaves it: the rows, and no trigger.
			for (const { name } of from.database.query<{ name: string }, []>("select name from sqlite_schema where type = 'trigger'").all()) {
				from.database.run(`drop trigger "${name}"`)
			}
			ends(from.database)
			const filled = await start({ ...live, database: from.database, bucket: bucketOpenAt(2) })
			expect((await filled.object.fetch(health())).status).toBe(200)
			expect(ends(filled.database)).toEqual(['-*'])
		})
	})

	test('an application without `realtime` gets no row of it', async () => {
		await keepingProcessEnvironment(async () => {
			const { object, database } = await start({ bucket: bucketOpenAt(2) })
			expect((await object.fetch(health())).status).toBe(200)
			expect(ends(database)).toEqual([])
		})
	})

	function bucketOpenAt(generation: number): Bucket {
		const bucket = new Bucket()
		bucket.set({ generation, mode: 'open' })
		return bucket
	}
})
