// `bun run test:pooler`: the Hyperdrive engine's suites and the job lease and cancel suites over postgres.js, through
// PgBouncer in transaction mode in front of the server FABRIKA_TEST_POSTGRES_URL names. Hyperdrive pools the same way:
// a client keeps a server connection for one transaction, and the next transaction may get another one. So the suites
// see what a Worker sees: no session state outlives a transaction, `pg_backend_pid()` names the server connection only
// while its transaction lasts, and a role's default reaches a pooled connection only when the pooler logs in anew.
//
// With FABRIKA_TEST_POSTGRES_POOLER (`host:port`) set, the suites use that pooler; it must run in transaction mode,
// authenticate every role of the server (an `auth_query`), and pass `search_path` on (`track_extra_parameters`), which
// the suites that open their own schema as the provisioning role send as a startup parameter. Otherwise this starts
// PgBouncer with docker on the host network, listening on loopback, and removes it at the end. Without
// FABRIKA_TEST_POSTGRES_URL, or without docker outside CI, it skips and says what to set, as every Postgres-backed suite
// does. On PostgreSQL before 18 it runs only `ROLE_DEFAULT_SUITES`. The URL is a credential and is never printed.

import { SQL } from 'bun'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')

export const PGBOUNCER_IMAGE = 'edoburu/pgbouncer:v1.26.2-p0'

/** The suites that run through the pooler: the engine's own, and every one that fences, cancels or claims a job run. */
export const POOLER_SUITES: readonly string[] = [
	'packages/db/src/__tests__/hyperdrive.test.ts',
	'packages/db/src/__tests__/job-leases.test.ts',
	'packages/db/src/__tests__/job-wakes.test.ts',
	'packages/db/src/__tests__/request-receipts.test.ts',
	'packages/app/src/__tests__/jobs.test.ts',
	'packages/app/src/__tests__/claim-rearm.test.ts',
	'packages/app/src/__tests__/mutation-kick.test.ts',
	'packages/app/src/__tests__/queue-job.test.ts',
]

/**
 * The suites whose engine connects as a role whose default search_path is its schema, with no startup parameter, as
 * the runtime does. The others open a schema of their own as the provisioning role and send it as a startup
 * `search_path`, which PgBouncer can carry from one server connection to the next only where the server reports it,
 * from PostgreSQL 18 on: before that, a server connection keeps whatever the client before set.
 */
export const ROLE_DEFAULT_SUITES: readonly string[] = ['packages/db/src/__tests__/hyperdrive.test.ts']

/** The first PostgreSQL major that reports `search_path` to the client (`GUC_REPORT`), so PgBouncer can track it. */
export const SEARCH_PATH_REPORTED_SINCE = 18

/**
 * PgBouncer in transaction mode in front of `host:port`. Every role logs in through `auth_query` as the provisioning
 * role, so the roles a test database creates need no entry of their own; their SCRAM secret is read from `pg_shadow`
 * and PgBouncer logs in to the server with the client's own proof. Idle server connections close after 5 s: a role a
 * suite dropped leaves none behind for long, and the server's connection limit stays the suites'.
 */
export function pgbouncerConfig(server: { readonly host: string; readonly port: string; readonly user: string }, listenPort: number): string {
	return [
		'[databases]',
		`* = host=${server.host} port=${server.port} auth_user=${server.user}`,
		'',
		'[pgbouncer]',
		'listen_addr = 127.0.0.1',
		`listen_port = ${listenPort}`,
		'unix_socket_dir =',
		'pool_mode = transaction',
		'auth_type = scram-sha-256',
		'auth_file = /etc/pgbouncer/userlist.txt',
		'auth_query = SELECT usename, passwd FROM pg_shadow WHERE usename = $1',
		'max_client_conn = 1000',
		'default_pool_size = 20',
		'server_idle_timeout = 5',
		'track_extra_parameters = search_path',
		'ignore_startup_parameters = extra_float_digits',
		'',
	].join('\n')
}

/** PgBouncer's auth file: one `"user" "password"` line; a `"` in either is doubled. */
export function pgbouncerUserlist(user: string, password: string): string {
	const quoted = (value: string): string => `"${value.replaceAll('"', '""')}"`
	return `${quoted(user)} ${quoted(password)}\n`
}

const capture = async (command: readonly string[]): Promise<{ readonly exitCode: number; readonly output: string }> => {
	const child = Bun.spawn([...command], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' })
	const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	return { exitCode, output: stdout + stderr }
}

/** A loopback port no socket holds right now, picked by the OS. */
const freeLoopbackPort = (): number => {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
	const { port } = listener
	listener.stop(true)
	return port
}

/** True once a statement runs through the pooler as the provisioning role; the error itself is not printed. */
async function poolerAnswers(url: string, pooler: string): Promise<boolean> {
	const pooled = new URL(url)
	const [host, port] = pooler.split(':')
	pooled.hostname = host ?? ''
	pooled.port = port ?? ''
	const sql = new SQL({ url: pooled.toString(), adapter: 'postgres', max: 1, prepare: false, connectionTimeout: 2 })
	try {
		await sql.unsafe('select 1')
		return true
	} catch {
		return false
	} finally {
		await sql.close()
	}
}

/** The server's major version, read directly. */
async function serverMajor(url: string): Promise<number> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1, prepare: false })
	try {
		const [row] = await sql.unsafe('show server_version_num')
		const value: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, 'server_version_num') : undefined
		const version = Number(value)
		if (!Number.isInteger(version)) throw new Error('the server answered no server_version_num')
		return Math.floor(version / 10_000)
	} finally {
		await sql.close()
	}
}

interface StartedPooler {
	readonly pooler: string
	readonly stop: () => Promise<void>
}

const ATTEMPTS = 3
const READINESS_ATTEMPTS = 60

async function startPgbouncer(url: string): Promise<StartedPooler> {
	const server = new URL(url)
	const user = decodeURIComponent(server.username)
	const password = decodeURIComponent(server.password)
	// The image runs PgBouncer as its own user, which reads the files through the bind mount.
	const directory = await mkdtemp(join(tmpdir(), 'fabrika-pgbouncer-'))
	await chmod(directory, 0o755)
	const cleanups: (() => Promise<void>)[] = [() => rm(directory, { recursive: true, force: true })]
	const stop = async (): Promise<void> => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	}
	try {
		await writeFile(join(directory, 'userlist.txt'), pgbouncerUserlist(user, password), { mode: 0o644 })
		for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
			const port = freeLoopbackPort()
			const config = pgbouncerConfig({ host: server.hostname, port: server.port === '' ? '5432' : server.port, user }, port)
			await writeFile(join(directory, 'pgbouncer.ini'), config, { mode: 0o644 })
			const name = `fabrika-test-pgbouncer-${crypto.randomUUID().slice(0, 8)}`
			const started = await capture([
				'docker',
				'run',
				'--detach',
				'--name',
				name,
				'--network',
				'host',
				'--volume',
				`${directory}:/etc/pgbouncer:ro`,
				'--entrypoint',
				'pgbouncer',
				PGBOUNCER_IMAGE,
				'/etc/pgbouncer/pgbouncer.ini',
			])
			if (started.exitCode !== 0) throw new Error(`could not start PgBouncer:\n${started.output}`)
			const remove = async (): Promise<void> => {
				await capture(['docker', 'rm', '--force', '--volumes', name])
			}
			cleanups.push(remove)
			const pooler = `127.0.0.1:${port}`
			for (let probe = 1; probe <= READINESS_ATTEMPTS; probe += 1) {
				if (await poolerAnswers(url, pooler)) return { pooler, stop }
				const running = await capture(['docker', 'inspect', '--format', '{{.State.Running}}', name])
				if (running.output.trim() === 'false') break
				await Bun.sleep(500)
			}
			// PgBouncer prints no credential: its log names roles and addresses only.
			console.warn(`PgBouncer did not answer on port ${port}:\n${(await capture(['docker', 'logs', '--tail', '20', name])).output}`)
			cleanups.pop()
			await remove()
		}
		throw new Error(`PgBouncer did not answer, ${ATTEMPTS} times; its log is printed above`)
	} catch (error) {
		await stop()
		throw error
	}
}

async function main(): Promise<number> {
	const url = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? ''
	if (url === '') {
		console.warn('test:pooler skipped: set FABRIKA_TEST_POSTGRES_URL to run the suites through PgBouncer')
		return 0
	}
	const given = process.env['FABRIKA_TEST_POSTGRES_POOLER'] ?? ''
	if (given === '' && (await capture(['docker', 'info', '--format', '{{.ServerVersion}}'])).exitCode !== 0) {
		// CI has docker: there a missing one is a failure, not a skip.
		if (process.env['CI'] === 'true') throw new Error('test:pooler needs docker to start PgBouncer')
		console.warn('test:pooler skipped: docker is not available; start a pooler and set FABRIKA_TEST_POSTGRES_POOLER=host:port')
		return 0
	}
	const started = given === '' ? await startPgbouncer(url) : undefined
	const interrupt = (): void => {
		void (started?.stop() ?? Promise.resolve()).finally(() => process.exit(130))
	}
	process.on('SIGINT', interrupt)
	process.on('SIGTERM', interrupt)
	try {
		const pooler = started?.pooler ?? given
		const major = await serverMajor(url)
		const suites = major >= SEARCH_PATH_REPORTED_SINCE ? POOLER_SUITES : ROLE_DEFAULT_SUITES
		if (suites !== POOLER_SUITES) {
			console.warn(
				`PostgreSQL ${major} does not report search_path, so the pooler cannot carry a startup search_path: running only ${suites.join(', ')}`,
			)
		}
		console.info(`Running ${suites.length} suites over postgres.js through the pooler at ${pooler}`)
		const child = Bun.spawn(['bun', 'test', ...suites], {
			cwd: ROOT,
			env: {
				...process.env,
				FABRIKA_TEST_POSTGRES_DRIVER: 'postgres-js',
				FABRIKA_TEST_POSTGRES_POOLER: pooler,
			},
			stdout: 'inherit',
			stderr: 'inherit',
		})
		return await child.exited
	} finally {
		await started?.stop()
	}
}

if (import.meta.main) process.exit(await main())
