// The throwaway PostgreSQL a Postgres application's schema check runs on (ADR-0065 §10), as the Zerops build has one
// (`buildSchemaChecksCommand` of `@fabrika/app`). The build holds no database credential (ADR-0086), so `fabrika db
// codegen --verify` reads a cluster this process creates empty, migrated from scratch by the application's own CLI. The
// cluster listens on a unix socket in a private directory only, which a sandbox without network does not cut off.

import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandResult } from './collaborators'

/** The major of the application databases the platform runs, and of the runner image's server binaries. */
export const THROWAWAY_POSTGRES_MAJOR = 18

/** Where that major's packages put the server binaries, none of them on `PATH`: PGDG on Debian and on RHEL, Homebrew. */
const PACKAGE_DIRECTORIES: readonly string[] = [
	`/usr/lib/postgresql/${THROWAWAY_POSTGRES_MAJOR}/bin`,
	`/usr/pgsql-${THROWAWAY_POSTGRES_MAJOR}/bin`,
	`/opt/homebrew/opt/postgresql@${THROWAWAY_POSTGRES_MAJOR}/bin`,
	`/usr/local/opt/postgresql@${THROWAWAY_POSTGRES_MAJOR}/bin`,
]

/** The directories the server binaries are looked for in, in order: the packages' own, then `PATH`. */
export const postgresServerDirectories = (path: string = process.env['PATH'] ?? ''): readonly string[] => [
	...PACKAGE_DIRECTORIES,
	...path.split(':').filter((directory) => directory.startsWith('/')),
]

/** Runs one of the server's own programs to its end; none of them is a command of the checkout. */
export type ServerCommand = (command: string, args: readonly string[]) => Promise<CommandResult>

const isFile = (path: string): Promise<boolean> => stat(path).then((stats) => stats.isFile(), () => false)

/** The first of `directories` that holds the server binaries of the required major, whatever its name says; null without one. */
export const findPostgresServer = async (directories: readonly string[], command: ServerCommand): Promise<string | null> => {
	for (const directory of directories) {
		const initdb = join(directory, 'initdb')
		if (!(await isFile(initdb)) || !(await isFile(join(directory, 'pg_ctl')))) continue
		const version = await command(initdb, ['--version'])
		if (version.exitCode === 0 && /\(PostgreSQL\) (\d+)/.exec(version.stdout)?.[1] === String(THROWAWAY_POSTGRES_MAJOR)) return directory
	}
	return null
}

const DIRECTORY_PREFIX = 'fabrika-postgres-'
/** The socket's name for the default port, which the connection URL leaves out. */
const SOCKET_FILE = '.s.PGSQL.5432'
/** A unix socket's path holds 107 bytes on Linux and 103 on macOS. */
const MAX_SOCKET_PATH_BYTES = 100
/** `pg_ctl` hands the server its options through a shell. */
const SHELL_WORD = /^\/[A-Za-z0-9._@+/-]*$/

/**
 * Where the cluster's private directory is made: the process's own temporary directory (`TMPDIR`, in a runner the run's),
 * or `/tmp` when the socket's path below it would be too long for a unix socket or no single shell word.
 */
export const clusterParent = (temporary: string = tmpdir()): string => {
	// `mkdtemp` appends six characters.
	const socket = join(temporary, `${DIRECTORY_PREFIX}XXXXXX`, SOCKET_FILE)
	return SHELL_WORD.test(temporary) && Buffer.byteLength(socket) <= MAX_SOCKET_PATH_BYTES ? temporary : '/tmp'
}

const failed = (what: string, result: CommandResult, detail: string): Error =>
	new Error(`check: the throwaway PostgreSQL ${what} (exit ${result.exitCode}): ${(detail.trim() || '(no output)').slice(-2000)}`)

export interface ThrowawayPostgresOptions {
	/** Where the server binaries are looked for (`postgresServerDirectories`). */
	readonly directories: readonly string[]
	/** Never the run's abort signal: each program is short, and the one that stops the server must run after an abort. */
	readonly command: ServerCommand
	readonly signal: AbortSignal
}

/**
 * Run `use` on a fresh cluster and remove it, whatever happened: `use` failed, the run was aborted, or this process got
 * SIGINT or SIGTERM. `use` gets the superuser's URL and a signal that also covers those two, since `pg_ctl` detaches the
 * server from this process's group. A server that could not be stopped ends by itself within a minute: it exits once its
 * pid file is gone.
 */
export const withThrowawayPostgres = async <T>(
	options: ThrowawayPostgresOptions,
	use: (url: string, signal: AbortSignal) => Promise<T>,
): Promise<T> => {
	const { command } = options
	const server = await findPostgresServer(options.directories, command)
	if (server === null) {
		throw new Error(
			`check: this machine has no PostgreSQL ${THROWAWAY_POSTGRES_MAJOR} server (\`initdb\` and \`pg_ctl\`) to check a Postgres application's schema on; install \`postgresql-${THROWAWAY_POSTGRES_MAJOR}\` from apt.postgresql.org or \`postgresql@${THROWAWAY_POSTGRES_MAJOR}\` with Homebrew, or put its directory on PATH`,
		)
	}
	// Mode 0700, so no other user reaches the socket or the password file.
	const directory = await mkdtemp(join(clusterParent(), DIRECTORY_PREFIX))
	const interrupted = new AbortController()
	const interrupt = (): void => interrupted.abort()
	process.once('SIGINT', interrupt)
	process.once('SIGTERM', interrupt)
	const data = join(directory, 'data')
	const pgCtl = join(server, 'pg_ctl')
	let used: Awaited<ReturnType<typeof use>>
	try {
		const password = randomBytes(16).toString('hex')
		const passwordFile = join(directory, 'password')
		await writeFile(passwordFile, password, { mode: 0o600, flag: 'wx' })
		// The build has no locale of its own, which would mean SQL_ASCII. The builtin provider is the same on every system.
		const created = await command(join(server, 'initdb'), [
			`--pgdata=${data}`,
			'--username=fabrika',
			'--auth=scram-sha-256',
			`--pwfile=${passwordFile}`,
			'--encoding=UTF8',
			'--locale=C',
			'--locale-provider=builtin',
			'--builtin-locale=C.UTF-8',
			'--no-sync',
			'--no-instructions',
		])
		if (created.exitCode !== 0) throw failed('could not be created', created, created.stderr)
		await rm(passwordFile, { force: true })
		const log = join(directory, 'server.log')
		const started = await command(pgCtl, [
			`--pgdata=${data}`,
			`--log=${log}`,
			'--wait',
			`--options=-c listen_addresses= -c unix_socket_directories=${directory} -c fsync=off`,
			'start',
		])
		if (started.exitCode !== 0) throw failed('did not start', started, await readFile(log, 'utf8').catch(() => started.stderr))
		// `path` is the socket's directory; the host only names a loopback one, all `fabrika db migrate` takes here.
		used = await use(
			`postgresql://fabrika:${password}@localhost/postgres?path=${encodeURIComponent(directory)}`,
			AbortSignal.any([options.signal, interrupted.signal]),
		)
	} finally {
		await command(pgCtl, [`--pgdata=${data}`, '--mode=immediate', '--wait', 'stop']).catch(() => null)
		await rm(directory, { recursive: true, force: true })
		process.off('SIGINT', interrupt)
		process.off('SIGTERM', interrupt)
	}
	// Taken here, the signal no longer ends the process: one that came during the cleanup still ends the build.
	interrupted.signal.throwIfAborted()
	return used
}
