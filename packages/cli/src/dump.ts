// `fabrika control dump`: one database backup the provider stored, written to a local file, for a copy outside the
// installation's account. Control hands a one-time link (`data.dump`); this downloads it at once and never prints it.

import type { DataDumpDto, DataDumpInput } from '@fabrika/control-contract'
import { open, rename, unlink } from 'node:fs/promises'

export const DUMP_USAGE = `\`dump\` downloads a database backup the provider stored, to a new file, for a copy outside the installation's
account:

  fabrika control dump --store=<db|operationsdb> --out=<file> [--fresh] [--json]
  fabrika control dump --app=<id> --env=<name> --out=<file> [--fresh] [--json]

\`--store\` names one of the installation's own databases (on Zerops \`db\` holds IAM and Control, \`operationsdb\`
Operations); \`--app\` and \`--env\` an application environment's. A \`cheap\` namespace's applications share one
database, and its backup holds all of them. Without \`--fresh\` the newest stored backup is downloaded; \`--fresh\`
takes one first and waits up to 3 minutes for it (one still running then is a 504: run again without \`--fresh\` once
it is stored). On Zerops the file is a zip of one \`pg_dump\` custom-format file per database, restored with
\`pg_restore\`. The file is created with mode 0600 and never overwritten, and a download that breaks off leaves none.
stdout prints <file> <bytes> <database> <backup> <taken at>, and \`--json\` the answer with the file and its size;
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

/**
 * Download the link into `path`: a new file with mode 0600, written under `<path>.partial` and renamed only once the
 * whole body arrived (its `Content-Length`, when sent). The provider's listed size is not the body's: Zerops lists the
 * stored, encrypted file. No redirect is followed: the link is the whole credential, and a redirect would hand it on.
 * No error carries the link: a transport error's own message may quote it, so only the fact is reported.
 */
export const downloadDump = async (
	dump: Pick<DataDumpDto, 'url'>,
	path: string,
	fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
): Promise<DumpWritten> => {
	const partial = `${path}.partial`
	// Refuse an existing file before the one-time link is spent.
	const target = await open(path, 'wx', 0o600)
	await target.close()
	let written = 0
	try {
		const file = await open(partial, 'wx', 0o600)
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
				await file.write(chunk.value)
				written += chunk.value.byteLength
			}
			if (length !== null && Number(length) !== written) {
				throw new Error(`the backup download ended at ${written} bytes of ${length}`)
			}
		} finally {
			await file.close()
		}
		await rename(partial, path)
	} catch (error) {
		await unlink(partial).catch(() => {})
		await unlink(path).catch(() => {})
		throw error
	}
	return { path, bytes: written }
}

/** The row stdout prints; never the link. */
export const dumpLine = (dto: DataDumpDto, written: DumpWritten): string =>
	[written.path, written.bytes, dto.store, dto.backup, dto.takenAt ?? '-'].join(' ')

/** What `--json` prints: the answer without the link, and where it went. */
export const dumpJson = (dto: DataDumpDto, written: DumpWritten): Omit<DataDumpDto, 'url'> & DumpWritten => {
	const { url: _link, ...rest } = dto
	return { ...rest, ...written }
}
