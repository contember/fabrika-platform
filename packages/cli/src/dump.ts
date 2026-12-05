// `fabrika control dump`: one database backup the provider stored, written to a local file, for a copy outside the
// installation's account. Control hands a one-time link (`data.dump`); this downloads it at once and never prints it.

import type { DataDumpDto, DataDumpInput } from '@fabrika/control-contract'
import { lstat, open, rename, unlink } from 'node:fs/promises'

export const DUMP_USAGE = `\`dump\` downloads a database backup the provider stored, to a new file, for a copy outside the installation's
account:

  fabrika control dump --store=<db|operationsdb> --out=<file> [--fresh] [--json]
  fabrika control dump --app=<id> --env=<name> --out=<file> [--fresh] [--json]

\`--store\` names one of the installation's own databases (on Zerops \`db\` holds IAM and Control, \`operationsdb\`
Operations); \`--app\` and \`--env\` an application environment's. A \`cheap\` namespace's applications share one
database, and its backup holds all of them. Without \`--fresh\` the newest stored backup is downloaded; \`--fresh\`
takes one first and waits up to 50 seconds for it (one still running then is a 504: run again without \`--fresh\`
once it is stored, and check the backup's name). On Zerops the file is a zip of one \`pg_dump\` custom-format file
per database, restored with \`pg_restore\`. The file is created with mode 0600 and never overwritten. A failed
download leaves no file; a killed one leaves <file>.partial, which the next run refuses until it is removed. stdout
prints <file> <bytes> <database> <backup> <taken at>, tab-separated, and \`--json\` the answer with the file and its size;
neither prints the link, which works once and only for minutes. It needs \`data.dump\` granted globally, which no
\`auth device\` preset carries: issue a key holding only it (\`key issue --permissions=data.dump\`) and pass it as
FABRIKA_CONTROL_KEY.`

/** The subject the flags name: exactly one of `--store`, or `--app` with `--env`. */
export const dumpInput = (values: { store?: string; app?: string; env?: string; fresh: boolean }): DataDumpInput => {
	const fresh = values.fresh ? { fresh: true } : {}
	if (values.store !== undefined) {
		if (values.app !== undefined || values.env !== undefined) throw new Error('--store names an installation database; it takes no --app or --env')
		return { kind: 'installation', store: values.store, ...fresh }
	}
	if (values.app === undefined || values.env === undefined) throw new Error('dump needs --store=<name>, or --app=<id> with --env=<name>')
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

/** What `--json` prints: the answer without the link, and where it went. */
export const dumpJson = (dto: DataDumpDto, written: DumpWritten): Omit<DataDumpDto, 'url'> & DumpWritten => {
	const { url: _link, ...rest } = dto
	return { ...rest, ...written }
}
