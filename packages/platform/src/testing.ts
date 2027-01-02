import {
	assertObjectRange,
	type BlobStore,
	type FileObjectStore,
	type JobQueue,
	ObjectExistsError,
	type ObjectMetadata,
	type ObjectRange,
	ObjectRangeError,
	ObjectTooLargeError,
	type ObjectWriteOptions,
	type StoredObject,
} from './ports'
import type { SqlDatabase, SqlQueryResult, SqlRunResult, SqlStatement } from './sql'

/** The most values D1 binds to one statement. */
export const D1_MAX_BOUND_VALUES = 100

/** Refuses what D1 refuses. Every test stand-in for D1 calls it from `bind()`: SQLite itself takes 32,766 values. */
export function refuseOverD1Limit(values: readonly unknown[]): void {
	if (values.length > D1_MAX_BOUND_VALUES) {
		throw new Error(`D1_ERROR: too many SQL variables: ${values.length} bound, at most ${D1_MAX_BOUND_VALUES}`)
	}
}

/** A blob store that keeps string values in memory. */
export class MemoryBlobs implements BlobStore {
	readonly values = new Map<string, string>()

	put(key: string, value: string | ArrayBuffer | ReadableStream): Promise<void> {
		if (typeof value !== 'string') throw new Error('test blob store accepts strings only')
		this.values.set(key, value)
		return Promise.resolve()
	}

	get(key: string): Promise<{ body: ReadableStream; text(): Promise<string> } | null> {
		const value = this.values.get(key)
		if (value === undefined) return Promise.resolve(null)
		return Promise.resolve({ body: new Blob([value]).stream(), text: () => Promise.resolve(value) })
	}

	delete(key: string): Promise<void> {
		this.values.delete(key)
		return Promise.resolve()
	}
}

/** A file object store in memory, with the port's size bound enforced while the body streams. */
export class MemoryFileObjects implements FileObjectStore {
	readonly objects = new Map<string, { readonly bytes: Uint8Array<ArrayBuffer>; readonly contentType: string; readonly version: string }>()
	#writes = 0

	async write(key: string, body: ReadableStream<Uint8Array>, options: ObjectWriteOptions): Promise<ObjectMetadata> {
		const reader = body.getReader()
		if (this.objects.has(key)) {
			await reader.cancel()
			throw new ObjectExistsError()
		}
		const chunks: Uint8Array[] = []
		let size = 0
		for (let next = await reader.read(); !next.done; next = await reader.read()) {
			size += next.value.byteLength
			if (size > options.maxBytes) {
				await reader.cancel()
				throw new ObjectTooLargeError(options.maxBytes)
			}
			chunks.push(next.value)
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		this.replace(key, bytes, options.contentType)
		return { size, contentType: options.contentType }
	}

	/** Puts `bytes` under `key` whatever it held, under a new version: what a write outside the upload path does. */
	replace(key: string, bytes: Uint8Array<ArrayBuffer>, contentType = 'application/octet-stream'): void {
		this.#writes++
		this.objects.set(key, { bytes, contentType, version: `"memory-${this.#writes}"` })
	}

	read(key: string): Promise<StoredObject | null> {
		const object = this.objects.get(key)
		if (object === undefined) return Promise.resolve(null)
		return Promise.resolve({
			size: object.bytes.byteLength,
			contentType: object.contentType,
			version: object.version,
			body: new Blob([object.bytes]).stream(),
		})
	}

	async readVersion(key: string, version: string): Promise<StoredObject | null> {
		const object = await this.read(key)
		return object?.version === version ? object : null
	}

	async readRange(key: string, version: string | null, range: ObjectRange, signal?: AbortSignal): Promise<StoredObject | null> {
		assertObjectRange(range)
		signal?.throwIfAborted()
		const { offset, length } = range
		const object = this.objects.get(key)
		if (object === undefined || (version !== null && object.version !== version)) return null
		const size = object.bytes.byteLength
		if (offset + length > size) throw new ObjectRangeError()
		return { size, contentType: object.contentType, version: object.version, body: new Blob([object.bytes.slice(offset, offset + length)]).stream() }
	}

	delete(key: string): Promise<void> {
		this.objects.delete(key)
		return Promise.resolve()
	}
}

/** A queue that records every sent message. */
export class MemoryQueue<T> implements JobQueue<T> {
	readonly messages: T[] = []

	send(message: T): Promise<void> {
		this.messages.push(message)
		return Promise.resolve()
	}
}

/** A queue that accepts and discards every message. */
export class EmptyQueue<T> implements JobQueue<T> {
	send(): Promise<void> {
		return Promise.resolve()
	}
}

/** A database for code paths that must not query it. */
export const unusedDatabase: SqlDatabase = {
	prepare() {
		throw new Error('database access was not expected')
	},
	batch() {
		return Promise.reject(new Error('database access was not expected'))
	},
}

/**
 * Counts what work on `inner` costs on D1, where every call is a round trip: `trips`, the calls, a batch being one;
 * `batches` among them; and `chain`, how many of them followed one another. Calls made together wait for one turn of the
 * event loop and count once in the chain.
 */
export class RoundTripDatabase implements SqlDatabase {
	trips = 0
	batches = 0
	chain = 0
	#turn: Promise<void> | null = null

	constructor(private readonly inner: SqlDatabase) {}

	prepare(sql: string): SqlStatement {
		return new RoundTripStatement(this, this.inner.prepare(sql))
	}

	async batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		this.batches += 1
		await this.trip()
		return this.inner.batch<T>(statements.map((statement) => {
			if (!(statement instanceof RoundTripStatement)) throw new Error('a statement of another database')
			return statement.inner
		}))
	}

	/** What `work` answers, and what it cost. */
	async measure<T>(work: () => Promise<T>): Promise<{ value: T; trips: number; batches: number; chain: number }> {
		this.trips = 0
		this.batches = 0
		this.chain = 0
		const value = await work()
		return { value, trips: this.trips, batches: this.batches, chain: this.chain }
	}

	trip(): Promise<void> {
		this.trips += 1
		this.#turn ??= new Promise((resolve) => {
			setTimeout(() => {
				this.#turn = null
				this.chain += 1
				resolve()
			}, 0)
		})
		return this.#turn
	}
}

class RoundTripStatement implements SqlStatement {
	constructor(private readonly db: RoundTripDatabase, readonly inner: SqlStatement) {}

	bind(...values: unknown[]): SqlStatement {
		return new RoundTripStatement(this.db, this.inner.bind(...values))
	}

	async first<T = Record<string, unknown>>(): Promise<T | null> {
		await this.db.trip()
		return this.inner.first<T>()
	}

	async all<T = Record<string, unknown>>(): Promise<SqlQueryResult<T>> {
		await this.db.trip()
		return this.inner.all<T>()
	}

	async run(): Promise<SqlRunResult> {
		await this.db.trip()
		return this.inner.run()
	}
}
