const BLOCK_BYTES = 512
const USTAR_NAME_BYTES = 100
const FILE_MODE = 0o664
const EXECUTABLE_MODE = 0o775
const DIRECTORY_MODE = 0o775

export interface RepositoryFile {
	readonly path: string
	readonly contents: Uint8Array<ArrayBuffer>
	readonly executable: boolean
}

export interface GitArchiveInput {
	/** The single top-level directory GitHub names `<owner>-<repo>-<short sha>/`. */
	readonly prefix: string
	readonly commitSha: string
	readonly mtimeSeconds: number
	readonly files: readonly RepositoryFile[]
}

/**
 * The gzip tarball GitHub's tarball endpoint serves: `git archive` output, whose pax global header
 * carries the commit id as `comment` and whose every entry sits under one top-level directory.
 */
export function gitArchiveTarball(input: GitArchiveInput): Uint8Array<ArrayBuffer> {
	const blocks: Uint8Array<ArrayBuffer>[] = []
	const record = paxRecord('comment', input.commitSha)
	blocks.push(header('pax_global_header', 0o666, record.byteLength, 'g', input.mtimeSeconds), padded(record))
	blocks.push(header(input.prefix, DIRECTORY_MODE, 0, '5', input.mtimeSeconds))
	const directories = new Set<string>()
	for (const file of [...input.files].sort((left, right) => left.path.localeCompare(right.path))) {
		const segments = file.path.split('/')
		for (let depth = 1; depth < segments.length; depth++) {
			const directory = `${segments.slice(0, depth).join('/')}/`
			if (directories.has(directory)) continue
			directories.add(directory)
			blocks.push(header(`${input.prefix}${directory}`, DIRECTORY_MODE, 0, '5', input.mtimeSeconds))
		}
		const mode = file.executable ? EXECUTABLE_MODE : FILE_MODE
		blocks.push(header(`${input.prefix}${file.path}`, mode, file.contents.byteLength, '0', input.mtimeSeconds), padded(file.contents))
	}
	blocks.push(new Uint8Array(BLOCK_BYTES * 2))
	return Bun.gzipSync(concat(blocks))
}

function header(path: string, mode: number, size: number, type: '0' | '5' | 'g', mtimeSeconds: number): Uint8Array<ArrayBuffer> {
	const block = new Uint8Array(BLOCK_BYTES)
	const name = new TextEncoder().encode(path)
	// Every fixture path fits; a longer one would need a pax `path` record, which nothing here writes.
	if (name.byteLength > USTAR_NAME_BYTES) throw new Error(`repository path is too long for a ustar header: ${path}`)
	block.set(name, 0)
	writeOctal(block, 100, 8, mode)
	writeOctal(block, 108, 8, 0)
	writeOctal(block, 116, 8, 0)
	writeOctal(block, 124, 12, size)
	writeOctal(block, 136, 12, mtimeSeconds)
	block.fill(0x20, 148, 156)
	block[156] = type.charCodeAt(0)
	block.set(new TextEncoder().encode('ustar\u000000'), 257)
	let checksum = 0
	for (const byte of block) checksum += byte
	writeText(block, 148, `${checksum.toString(8).padStart(6, '0')}\u0000 `)
	return block
}

function paxRecord(keyword: string, value: string): Uint8Array<ArrayBuffer> {
	const body = ` ${keyword}=${value}\n`
	let length = body.length
	while (`${length}${body}`.length !== length) length = `${length}${body}`.length
	return new TextEncoder().encode(`${length}${body}`)
}

function writeOctal(block: Uint8Array, offset: number, width: number, value: number): void {
	writeText(block, offset, `${value.toString(8).padStart(width - 1, '0')}\u0000`)
}

function writeText(block: Uint8Array, offset: number, text: string): void {
	block.set(new TextEncoder().encode(text), offset)
}

function padded(contents: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
	const remainder = contents.byteLength % BLOCK_BYTES
	if (remainder === 0) return contents
	const out = new Uint8Array(contents.byteLength + BLOCK_BYTES - remainder)
	out.set(contents)
	return out
}

function concat(parts: readonly Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0))
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.byteLength
	}
	return out
}
