// `fabrika control dump`: one database backup the provider stored, written to a local file, for a copy outside the
// installation's account. Control hands a one-time link (`data.dump`); this downloads it at once and never prints it.
// With `--backup`, one of an environment's consistent backups, written as a SQLite file.

import { OPS_DUMP_MANIFEST_MAX_BYTES, type OpsDumpManifest, readOpsDumpManifest } from '@fabrika/auth-core'
import type { DataDumpDto, DataDumpInput } from '@fabrika/control-contract'
import { chmod, lstat, open, rename, stat, unlink } from 'node:fs/promises'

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
rows against its count and hash, so \`sqlite3 <file>\` reads it and \`fabrika env import\` loads it. The backup's data is
downloaded beside it under <file>.dump.partial and removed once the file is written.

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
 * `<path>.partial`, synced, and renamed only once the whole body arrived (its `Content-Length`, when sent). Both names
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
		await refuseExisting(path, 'a copy is never overwritten')
		await rename(partial, path)
	} catch (error) {
		await unlink(partial).catch(() => {})
		throw error
	}
	return { dump, written: { path, bytes: written } }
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
 * Ask Control for a consistent backup's links (`ask`), read its manifest, download its data under `<path>.dump`, and
 * write both as a new SQLite file at `path`, through `<path>.partial`, with mode 0600 (the process's umask is 077 while
 * it is written, journal included). Every name is refused before Control is asked. No redirect is followed and no
 * error carries a link; the downloaded data is removed whatever happens.
 */
export const downloadBackupAsSqlite = async (
	path: string,
	ask: () => Promise<DataDumpDto>,
	fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
	write: (manifest: OpsDumpManifest, dataPath: string, path: string) => Promise<{ readonly tables: SqliteDumpWritten['tables'] }>,
): Promise<{ dump: DataDumpDto; written: SqliteDumpWritten }> => {
	const partial = `${path}.partial`
	const data = `${path}.dump`
	await refuseExisting(path, 'a copy is never overwritten')
	await refuseExisting(partial, 'an earlier write into it broke off: remove it and run again')
	await refuseExisting(data, 'an earlier download broke off: remove it and run again')
	await refuseExisting(`${data}.partial`, 'an earlier download broke off: remove it and run again')
	const dto = await ask()
	const manifestUrl = dto.manifestUrl
	if (manifestUrl === undefined) throw new Error('the control plane handed no manifest link: its release does not hand out a consistent backup')
	const manifest = await readManifest(manifestUrl, fetchImpl)
	const previous = process.umask(0o077)
	try {
		await downloadDump(data, () => Promise.resolve(dto), fetchImpl)
		const { tables } = await write(manifest, data, partial)
		await chmod(partial, 0o600)
		await refuseExisting(path, 'a copy is never overwritten')
		await rename(partial, path)
		return { dump: dto, written: { path, bytes: (await stat(path)).size, tables } }
	} catch (error) {
		await unlink(partial).catch(() => {})
		throw error
	} finally {
		process.umask(previous)
		await unlink(data).catch(() => {})
	}
}

/** The manifest at `url`: no redirect, at most the wire's bound, parsed by the wire's reader. */
const readManifest = async (url: string, fetchImpl: (url: string, init: RequestInit) => Promise<Response>): Promise<OpsDumpManifest> => {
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
	const declared = Number(response.headers.get('content-length') ?? '0')
	if (declared > OPS_DUMP_MANIFEST_MAX_BYTES) {
		await response.body?.cancel().catch(() => {})
		throw new Error("the backup's manifest is larger than a manifest may be")
	}
	let text: string
	try {
		text = await response.text()
	} catch {
		throw new Error("the backup's manifest broke off")
	}
	const manifest = readOpsDumpManifest(text)
	if (manifest === null || !manifest.consistent) throw new Error("the backup's manifest is not a consistent backup's")
	return manifest
}
