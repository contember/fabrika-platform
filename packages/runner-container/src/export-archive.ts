// The ZIP Cloudflare streams for a Durable Object's database export, unpacked while it arrives. Cloudflare writes every
// entry stored, with its size and checksum only after the data, so the archive is read front to back once and each entry
// goes straight to its own file: the disk never holds the archive beside the database it contains.
//
// An export can end early with a body that ends cleanly (HTTP 200, no transport error), so nothing but the archive's own
// end says it is whole. `ExportArchive.finish` therefore refuses a stream without a central directory that names exactly
// the entries read.

/** Where an entry's bytes go, in order. */
export interface EntrySink {
	write(bytes: Uint8Array): Promise<void>
	close(): Promise<void>
}

export interface ArchiveEntry {
	readonly name: string
	readonly size: number
	readonly crc32: number
}

/** The archive is cut short, damaged, or not in the form Cloudflare documents. The message holds no data of the database. */
export class ExportArchiveError extends Error {
	override readonly name = 'ExportArchiveError'
}

const LOCAL_HEADER = 0x04034b50
const DESCRIPTOR = Buffer.from([0x50, 0x4b, 0x07, 0x08])
const CENTRAL_ENTRY = 0x02014b50
const END_64 = 0x06064b50
const END_64_LOCATOR = 0x07064b50
const END = 0x06054b50

const LOCAL_HEADER_BYTES = 30
/** Signature, CRC-32 and two 64-bit sizes. */
const DESCRIPTOR_BYTES = 24
/** General purpose bit 3: the checksum and the sizes follow the data. */
const SIZES_FOLLOW = 0x8
const STORED = 0
const NAME_MAX = 255

export class ExportArchive {
	private pending: Buffer = Buffer.alloc(0)
	private readonly read: ArchiveEntry[] = []
	private open: { name: string; sink: EntrySink; size: number; crc: number } | null = null
	/** The bytes after the last entry; an archive of a handful of entries ends within a few hundred. */
	private directory = false

	/** `sink` opens where the entry `name` goes; it refuses a name it does not expect by throwing. */
	constructor(private readonly sink: (name: string) => Promise<EntrySink>) {}

	async write(chunk: Uint8Array): Promise<void> {
		const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
		this.pending = this.pending.length === 0 ? bytes : Buffer.concat([this.pending, bytes])
		while (await this.advance()) {
			// Each turn consumes a header, a run of data or a descriptor.
		}
	}

	/** The entries, once the archive proved whole. */
	async finish(): Promise<readonly ArchiveEntry[]> {
		if (this.open !== null || !this.directory) {
			await this.abort()
			throw new ExportArchiveError('the export ended before the archive did')
		}
		this.checkDirectory(this.pending)
		return this.read
	}

	/** Closes the entry being written, if any; what it wrote is incomplete. */
	async abort(): Promise<void> {
		const { open } = this
		this.open = null
		await open?.sink.close()
	}

	private async advance(): Promise<boolean> {
		if (this.directory) return false
		return this.open === null ? await this.header() : await this.data(this.open)
	}

	private async header(): Promise<boolean> {
		if (this.pending.length < 4) return false
		const signature = this.pending.readUInt32LE(0)
		if (signature === CENTRAL_ENTRY) {
			this.directory = true
			return false
		}
		if (signature !== LOCAL_HEADER) throw new ExportArchiveError('the export is not a ZIP archive Cloudflare documents')
		if (this.pending.length < LOCAL_HEADER_BYTES) return false
		const flags = this.pending.readUInt16LE(6)
		const method = this.pending.readUInt16LE(8)
		const nameLength = this.pending.readUInt16LE(26)
		const length = LOCAL_HEADER_BYTES + nameLength + this.pending.readUInt16LE(28)
		if (method !== STORED || (flags & SIZES_FOLLOW) === 0 || nameLength > NAME_MAX) {
			throw new ExportArchiveError('an entry of the export is not stored with its size after it')
		}
		if (this.pending.length < length) return false
		const name = this.pending.toString('utf8', LOCAL_HEADER_BYTES, LOCAL_HEADER_BYTES + nameLength)
		this.pending = this.pending.subarray(length)
		this.open = { name, sink: await this.sink(name), size: 0, crc: 0 }
		return true
	}

	private async data(entry: { name: string; sink: EntrySink; size: number; crc: number }): Promise<boolean> {
		// The data may hold the descriptor's signature too: it ends only where the checksum and both sizes after it fit.
		let from = 0
		for (;;) {
			const at = this.pending.indexOf(DESCRIPTOR, from)
			if (at === -1) {
				// A signature may be split between this chunk and the next.
				await this.take(entry, Math.max(0, this.pending.length - (DESCRIPTOR.length - 1)))
				return false
			}
			if (this.pending.length < at + DESCRIPTOR_BYTES) {
				await this.take(entry, at)
				return false
			}
			const size = BigInt(entry.size + at)
			if (this.pending.readBigUInt64LE(at + 8) === size && this.pending.readBigUInt64LE(at + 16) === size) {
				const crc = this.pending.readUInt32LE(at + 4)
				await this.take(entry, at)
				if (entry.crc !== crc) throw new ExportArchiveError(`the checksum of ${entry.name} does not match its data`)
				this.pending = this.pending.subarray(DESCRIPTOR_BYTES)
				this.open = null
				await entry.sink.close()
				this.read.push({ name: entry.name, size: entry.size, crc32: entry.crc })
				return true
			}
			from = at + 1
		}
	}

	private async take(entry: { sink: EntrySink; size: number; crc: number }, length: number): Promise<void> {
		if (length === 0) return
		const bytes = this.pending.subarray(0, length)
		entry.crc = Bun.hash.crc32(bytes, entry.crc)
		entry.size += length
		await entry.sink.write(bytes)
		this.pending = this.pending.subarray(length)
	}

	/** The central directory names every entry read, in order, with the same size and checksum, and its end follows. */
	private checkDirectory(bytes: Buffer): void {
		let at = 0
		for (const entry of this.read) {
			if (bytes.length < at + 46 || bytes.readUInt32LE(at) !== CENTRAL_ENTRY) throw new ExportArchiveError('the archive lists fewer files than it holds')
			const nameLength = bytes.readUInt16LE(at + 28)
			const extraLength = bytes.readUInt16LE(at + 30)
			const name = bytes.toString('utf8', at + 46, at + 46 + nameLength)
			if (name !== entry.name || bytes.readUInt32LE(at + 16) !== entry.crc32) throw new ExportArchiveError('the archive lists other files than it holds')
			at += 46 + nameLength + extraLength + bytes.readUInt16LE(at + 32)
		}
		const ends = [END_64, END_64_LOCATOR, END]
		for (const [index, length] of [56, 20, 22].entries()) {
			if (bytes.length < at + length || bytes.readUInt32LE(at) !== ends[index]) throw new ExportArchiveError('the export ended before the archive did')
			if (index === 0 && bytes.readBigUInt64LE(at + 32) !== BigInt(this.read.length)) {
				throw new ExportArchiveError('the archive counts other files than it holds')
			}
			at += length
		}
		if (at !== bytes.length) throw new ExportArchiveError('the archive holds more after its end')
	}
}
