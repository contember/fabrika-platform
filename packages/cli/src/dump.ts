// `fabrika control dump`: one database backup the provider stored, written to a local file, for a copy outside the
// installation's account. Control hands a one-time link (`data.dump`); this downloads it at once and never prints it.
// With `--backup`, one of an environment's consistent backups, written as a SQLite file.

import { OPS_DUMP_MANIFEST_MAX_BYTES, type OpsDumpManifest, readOpsDumpManifest, sha256Hex } from '@fabrika/auth-core'
import type { DataDumpDto, DataDumpInput } from '@fabrika/control-contract'
import { constants } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdtemp, open, rm, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export const DUMP_USAGE = `\`dump\` downloads a database backup the provider stored, to a new file, for a copy outside the installation's
account:

  fabrika control dump --store=<db|operationsdb> --out=<file> [--fresh] [--json]
  fabrika control dump --app=<id> --env=<name> --out=<file> [--fresh] [--json]
  fabrika control dump --app=<id> --env=<name> --backup=<id> --out=<file.sqlite> [--json]

\`--store\` names one of the installation's own databases (on Zerops \`db\` holds IAM and Control, \`operationsdb\`
Operations); \`--app\` and \`--env\` an application environment's. A \`cheap\` namespace's applications share one
database, and its backup holds all of them. Without \`--fresh\` the newest stored backup is downloaded; \`--fresh\`
takes one first and waits up to 50 seconds for it (one still running then is a 504: run again without \`--fresh\`
once it is stored, and check the backup's name). On Zerops the file is a zip of one \`pg_dump\` custom-format file
per database, restored with \`pg_restore\`. The file is created with mode 0600 and never overwritten. A failed
download leaves no file; a killed one leaves <file>.partial, which the next run refuses until it is removed. stdout
prints <file> <bytes> <database> <backup> <taken at>, tab-separated, and \`--json\` the answer with the file and its size;
neither prints the link, which works once and only for minutes.

\`--backup\` names one of the environment's consistent backups instead, the id \`fabrika env backups\` lists (on
Cloudflare), the one a restore took of its rewound original (\`rewound\`) included: it holds the rows as they were at
the restore's time. It is written as a SQLite file, each part checked against the backup's manifest and each table's
rows against its count and hash, so \`sqlite3 <file>\` reads it. The backup's data and the file being written stay in
a private directory beside it, \`.<file>.<random>\`, removed when the command ends; a killed run leaves it, holding the
backup's data, for you to remove. A backup whose rehearsal failed is handed out too: the
checks above are the file's own.

It needs \`data.dump\` granted globally, which no \`auth device\` preset carries: issue a key holding only it
(\`key issue --permissions=data.dump\`) and pass it as FABRIKA_CONTROL_KEY.`

/** The subject the flags name: exactly one of `--store`, or `--app` with `--env`, and `--backup` only beside them. */
export const dumpInput = (values: { store?: string; app?: string; env?: string; backup?: string; fresh: boolean }): DataDumpInput => {
	const fresh = values.fresh ? { fresh: true } : {}
	if (values.store !== undefined) {
		if (values.app !== undefined || values.env !== undefined) throw new Error('--store names an installation database; it takes no --app or --env')
		if (values.backup !== undefined) throw new Error("--backup names an environment's backup; it takes --app and --env, not --store")
		return { kind: 'installation', store: values.store, ...fresh }
	}
	if (values.app === undefined || values.env === undefined) throw new Error('dump needs --store=<name>, or --app=<id> with --env=<name>')
	if (values.backup !== undefined) {
		if (values.fresh) throw new Error('--backup downloads that backup as it is; it takes no --fresh')
		return { kind: 'environment', appId: values.app, env: values.env, backup: values.backup }
	}
	return { kind: 'environment', appId: values.app, env: values.env, ...fresh }
}

export interface DumpWritten {
	readonly path: string
	readonly bytes: number
}

/** Refuse a name that exists; any other failure to look is the caller's to see. */
const refuseExisting = async (name: string, why: string): Promise<void> => {
	try {
		await lstat(name)
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
		throw error
	}
	throw new Error(`${name} exists; ${why}`)
}

/**
 * Ask Control for the link (`ask`) and download it into `path`: a new file with mode 0600, written under
 * `<path>.partial`, synced, and given its name only once the whole body arrived (its `Content-Length`, when sent). Both names
 * are refused before Control is asked, because asking takes a fresh backup, writes the audit row and mints the link.
 * The provider's listed size is not the body's: Zerops lists the stored, encrypted file. No redirect is followed: the
 * link is the whole credential, and a redirect would hand it on. No error carries the link: a transport error's own
 * message may quote it, so only the fact is reported.
 */
export const downloadDump = async <T extends Pick<DataDumpDto, 'url'>>(
	path: string,
	ask: () => Promise<T>,
	fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
): Promise<{ dump: T; written: DumpWritten }> => {
	const partial = `${path}.partial`
	await refuseExisting(path, 'a copy is never overwritten')
	await refuseExisting(partial, 'an earlier download into it broke off: remove it and run again')
	const dump = await ask()
	// `wx`: a file that appeared since the check is someone else's and is left alone.
	const file = await open(partial, 'wx', 0o600)
	let written = 0
	try {
		try {
			let response: Response
			try {
				response = await fetchImpl(dump.url, { redirect: 'manual' })
			} catch {
				throw new Error('the backup download got no answer')
			}
			if (response.status !== 200 || response.body === null) {
				await response.body?.cancel().catch(() => {})
				throw new Error(`the backup download answered ${response.status}; the link works once and only for minutes, so ask for another`)
			}
			const length = response.headers.get('content-length')
			const reader = response.body.getReader()
			for (;;) {
				let chunk: Awaited<ReturnType<typeof reader.read>>
				try {
					chunk = await reader.read()
				} catch {
					throw new Error(`the backup download broke off after ${written} bytes`)
				}
				if (chunk.done) break
				let offset = 0
				while (offset < chunk.value.byteLength) {
					const { bytesWritten } = await file.write(chunk.value, offset)
					if (bytesWritten === 0) throw new Error(`writing ${partial} stopped after ${written + offset} bytes`)
					offset += bytesWritten
				}
				written += offset
			}
			if (length !== null && Number(length) !== written) {
				throw new Error(`the backup download ended at ${written} bytes of ${length}`)
			}
			await file.sync()
		} finally {
			await file.close()
		}
		await publish(partial, path)
	} catch (error) {
		await unlink(partial).catch(() => {})
		throw error
	}
	return { dump, written: { path, bytes: written } }
}

/** Filesystems that take no hard link (FAT, exFAT, many network and FUSE mounts) answer one of these. */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])

/**
 * Give `staged` the name `path` unless something holds it already, then drop the staged name: never a replacement.
 * Where the filesystem takes no hard link, the bytes are copied to a name created exclusively instead.
 */
const publish = async (staged: string, path: string): Promise<void> => {
	try {
		await link(staged, path)
	} catch (error) {
		const code = error instanceof Error && 'code' in error ? error.code : undefined
		if (code === 'EEXIST') throw new Error(`${path} exists; a copy is never overwritten`)
		if (typeof code !== 'string' || !NO_HARD_LINKS.has(code)) throw error
		await copyExclusive(staged, path)
	}
	await unlink(staged)
}

const copyExclusive = async (staged: string, path: string): Promise<void> => {
	try {
		await copyFile(staged, path, constants.COPYFILE_EXCL)
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new Error(`${path} exists; a copy is never overwritten`)
		// The name was ours from the exclusive create on; a copy that broke off leaves nothing behind.
		await unlink(path).catch(() => {})
		throw error
	}
}

/** The row stdout prints; never the link. */
export const dumpLine = (dto: DataDumpDto, written: DumpWritten): string =>
	[written.path, written.bytes, dto.store, dto.backup, dto.takenAt ?? '-'].join('\t')

/** What `--json` prints: the answer without either link, and where it went. */
export const dumpJson = <W extends DumpWritten>(dto: DataDumpDto, written: W): Omit<DataDumpDto, 'url' | 'manifestUrl'> & W => {
	const { url: _link, manifestUrl: _manifestLink, ...rest } = dto
	return { ...rest, ...written }
}

/** A consistent backup written as a SQLite file, and each table's rows the file holds. */
export interface SqliteDumpWritten extends DumpWritten {
	readonly tables: readonly { readonly name: string; readonly rows: number }[]
}

/**
 * Ask Control for a consistent backup's links (`ask`), read its manifest and hold it to the digest Control checked,
 * download its data and write both as a SQLite file with mode 0600, in a new private directory beside `path`, then give
 * it the name `path` unless something took that name meanwhile. `path` is refused before Control is asked. No redirect
 * is followed and no error carries a link; the directory is removed whatever happens.
 */
export const downloadBackupAsSqlite = async (
	path: string,
	ask: () => Promise<DataDumpDto>,
	fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
	write: (manifest: OpsDumpManifest, dataPath: string, path: string) => Promise<{ readonly tables: SqliteDumpWritten['tables'] }>,
): Promise<{ dump: DataDumpDto; written: SqliteDumpWritten }> => {
	await refuseExisting(path, 'a copy is never overwritten')
	// mkdtemp makes the directory 0700 under a fresh name, so no other process's file is ever in it.
	const staging = await mkdtemp(join(dirname(path), `.${basename(path)}.`))
	try {
		const dto = await ask()
		const { manifestUrl, manifestSha256 } = dto
		if (manifestUrl === undefined || manifestSha256 === undefined) {
			throw new Error('the control plane handed no manifest link: its release does not hand out a consistent backup')
		}
		const manifest = await readManifest(manifestUrl, manifestSha256, fetchImpl)
		const data = join(staging, 'data.ndjson.gz')
		const sqlite = join(staging, 'backup.sqlite')
		await downloadDump(data, () => Promise.resolve(dto), fetchImpl)
		const { tables } = await write(manifest, data, sqlite)
		await chmod(sqlite, 0o600)
		const bytes = (await stat(sqlite)).size
		await publish(sqlite, path)
		return { dump: dto, written: { path, bytes, tables } }
	} finally {
		await rm(staging, { recursive: true, force: true })
	}
}

/** The manifest at `url`: no redirect, read up to the wire's bound, the text Control checked (`sha256`), parsed by the wire's reader. */
const readManifest = async (
	url: string,
	sha256: string,
	fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
): Promise<OpsDumpManifest> => {
	let response: Response
	try {
		response = await fetchImpl(url, { redirect: 'manual' })
	} catch {
		throw new Error("the backup's manifest got no answer")
	}
	if (response.status !== 200) {
		await response.body?.cancel().catch(() => {})
		throw new Error(`the backup's manifest answered ${response.status}; the link works only for minutes, so ask for another`)
	}
	const bytes = await readBounded(response, OPS_DUMP_MANIFEST_MAX_BYTES)
	let text: string
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		throw new Error("the backup's manifest is not UTF-8 text")
	}
	if (sha256Hex(text) !== sha256) throw new Error("the backup's manifest is not the one the control plane checked")
	const manifest = readOpsDumpManifest(text)
	if (manifest === null || !manifest.consistent) throw new Error("the backup's manifest is not a consistent backup's")
	return manifest
}

/** The body of `response`, refused once it passes `limit` bytes, whatever its headers say. */
const readBounded = async (response: Response, limit: number): Promise<Uint8Array> => {
	if (response.body === null) return new Uint8Array()
	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		let chunk: Awaited<ReturnType<typeof reader.read>>
		try {
			chunk = await reader.read()
		} catch {
			throw new Error("the backup's manifest broke off")
		}
		if (chunk.done) break
		size += chunk.value.byteLength
		if (size > limit) {
			await reader.cancel().catch(() => {})
			throw new Error("the backup's manifest is larger than a manifest may be")
		}
		chunks.push(chunk.value)
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}
