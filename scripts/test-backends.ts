// Throwaway PostgreSQL and SeaweedFS containers for a local run of the main suite, the same backends `ci.yml`'s test job
// has; `scripts/test-timings.ts` uses them. `scripts/__tests__/test-backends.test.ts` fails when the two drift apart.

import { randomUUID } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')

/** The test job's shard axis of the matrix; every shard runs against every PostgreSQL major. */
export const TEST_SHARDS: readonly number[] = [1, 2, 3, 4]

/** Each main-suite file's measured duration, which `bun test --timings` splits the shards by; `bun run test:timings` rewrites it. */
export const TEST_TIMINGS_FILE = 'test-timings.json'

export const S3_START_STEP_NAME = 'Start SeaweedFS'
export const POSTGRES_SETTINGS_STEP_NAME = 'Run the test Postgres without durability'

/** A test database needs no durability: a relation drop's WAL flush stalled DDL-heavy suites past their timeout. */
export const POSTGRES_TEST_SETTINGS: Readonly<Record<string, string>> = { fsync: 'off', full_page_writes: 'off', synchronous_commit: 'off' }

/** The test job's PostgreSQL majors in the gate: the one Zerops runs. `ci.yml`'s nightly run adds 17. */
export const POSTGRES_MAJORS: readonly string[] = ['18']

/** The test job's PostgreSQL majors in `ci.yml`'s nightly run: every major the platform supports. */
export const NIGHTLY_POSTGRES_MAJORS: readonly string[] = ['17', '18']
export const postgresImage = (major: string): string => `postgres:${major}-alpine`
export const SEAWEEDFS_IMAGE = 'chrislusf/seaweedfs:4.42'

/** The test job's S3 values in `ci.yml`, less the endpoint, whose port is chosen per run here. */
export const S3_VALUES = {
	FABRIKA_TEST_S3_BUCKET: 'fabrika-test',
	FABRIKA_TEST_S3_ACCESS_KEY_ID: 'fabrika-test',
	FABRIKA_TEST_S3_SECRET_ACCESS_KEY: 'fabrika-test-secret',
	FABRIKA_TEST_S3_REGION: 'us-east-1',
}

const READINESS_ATTEMPTS = 60

/** One test job's backend: the environment values that name it, and the container this run started for it. */
export interface Backend {
	readonly env: Record<string, string>
	/** Removed once its test job ends. */
	readonly container?: string
}

const capture = async (command: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
	const child = Bun.spawn([...command], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' })
	const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	return { exitCode, stdout, stderr }
}

const succeeds = async (command: readonly string[]): Promise<boolean> => (await capture(command)).exitCode === 0

/** The containers this run started, removed at the end whatever happened. */
const containers = new Set<string>()

export const removeContainers = async (names: readonly string[]): Promise<void> => {
	for (const name of names) containers.delete(name)
	if (names.length > 0) await capture(['docker', 'rm', '--force', '--volumes', ...names])
}

export const removeAllContainers = (): Promise<void> => removeContainers([...containers])

const startContainer = async (prefix: string, args: readonly string[]): Promise<string> => {
	const name = `${prefix}-${randomUUID().slice(0, 8)}`
	containers.add(name)
	const started = await capture(['docker', 'run', '--detach', '--name', name, ...args])
	if (started.exitCode !== 0) throw new Error(`could not start the ${prefix} container`)
	return name
}

/** The loopback port docker chose for a container port published as `127.0.0.1::<port>`. */
const publishedPort = async (name: string, containerPort: number): Promise<string> => {
	const { stdout } = await capture(['docker', 'port', name, `${containerPort}/tcp`])
	const port = stdout.trim().split('\n')[0]?.split(':').at(-1)
	if (port === undefined || !/^\d+$/.test(port)) throw new Error(`${name} publishes no port for ${containerPort}`)
	return port
}

const waitUntil = async (what: string, probe: readonly string[]): Promise<void> => {
	for (let attempt = 1; attempt <= READINESS_ATTEMPTS; attempt += 1) {
		if (await succeeds(probe)) return
		await Bun.sleep(1000)
	}
	throw new Error(`${what} was not ready after ${READINESS_ATTEMPTS} s`)
}

/** A loopback port no socket holds right now, picked by the OS. */
const freeLoopbackPort = (): number => {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
	const { port } = listener
	listener.stop(true)
	return port
}

/** Another process may bind the free port before PostgreSQL does; the server then exits and a new port is tried. */
const POSTGRES_PORT_ATTEMPTS = 3

/** Only when docker reports it stopped: a failed inspect (an interrupted run) says nothing about the container. */
const containerExited = async (name: string): Promise<boolean> => {
	const { exitCode, stdout } = await capture(['docker', 'inspect', '--format', '{{.State.Running}}', name])
	return exitCode === 0 && stdout.trim() === 'false'
}

/** PostgreSQL logs to stderr, which `docker logs` replays on its own stderr. */
const containerLogs = async (name: string, tail: string): Promise<string> => {
	const { stdout, stderr } = await capture(['docker', 'logs', '--tail', tail, name])
	return stdout + stderr
}

/** True once this container's server answers on the port, false when the container exited first. */
const postgresReady = async (name: string, major: string, port: number): Promise<boolean> => {
	// On the host network another server may hold the port; only the container's own log proves its server bound it.
	const listening = `listening on IPv4 address "127.0.0.1", port ${port}`
	for (let attempt = 1; attempt <= READINESS_ATTEMPTS; attempt += 1) {
		if (
			(await containerLogs(name, 'all')).includes(listening)
			// Over TCP: the entrypoint's temporary init server listens on the socket only, so it never answers this probe.
			&& await succeeds(['docker', 'exec', name, 'pg_isready', '--host=127.0.0.1', `--port=${port}`, '--username=postgres'])
		) return true
		if (await containerExited(name)) return false
		await Bun.sleep(1000)
	}
	throw new Error(`PostgreSQL ${major} was not ready after ${READINESS_ATTEMPTS} s`)
}

/** PostgreSQL 18 moved its data directory under `/var/lib/postgresql`; earlier majors keep it in `data/` below. */
const postgresDataDir = (major: string): string => Number(major) >= 18 ? '/var/lib/postgresql' : '/var/lib/postgresql/data'

/** On the host network, so a run creates no bridge interface for it; it listens on loopback only, its data on tmpfs. */
export const startPostgres = async (major: string): Promise<Backend> => {
	for (let attempt = 1; attempt <= POSTGRES_PORT_ATTEMPTS; attempt += 1) {
		const port = freeLoopbackPort()
		const name = await startContainer(`fabrika-check-ci-postgres-${major}`, [
			'--network',
			'host',
			'--tmpfs',
			postgresDataDir(major),
			'--env',
			`PGPORT=${port}`,
			'--env',
			'POSTGRES_PASSWORD=postgres',
			// initdb trusts loopback TCP by default; over the bridge, as in CI, a client came from the gateway and needed its password.
			'--env',
			'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256',
			postgresImage(major),
			'postgres',
			'-c',
			'listen_addresses=127.0.0.1',
			...Object.entries(POSTGRES_TEST_SETTINGS).flatMap(([name, value]) => ['-c', `${name}=${value}`]),
		])
		if (await postgresReady(name, major, port)) {
			return { env: { FABRIKA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres` }, container: name }
		}
		console.warn(`PostgreSQL ${major} exited before it was ready on port ${port}:\n${await containerLogs(name, '20')}`)
		await removeContainers([name])
	}
	throw new Error(`PostgreSQL ${major} exited before it was ready, ${POSTGRES_PORT_ATTEMPTS} times; its log is printed above`)
}

export const startSeaweedfs = async (): Promise<Backend> => {
	const name = await startContainer('fabrika-check-ci-s3', [
		'--publish',
		'127.0.0.1::9000',
		'--env',
		`AWS_ACCESS_KEY_ID=${S3_VALUES.FABRIKA_TEST_S3_ACCESS_KEY_ID}`,
		'--env',
		`AWS_SECRET_ACCESS_KEY=${S3_VALUES.FABRIKA_TEST_S3_SECRET_ACCESS_KEY}`,
		'--env',
		`S3_BUCKET=${S3_VALUES.FABRIKA_TEST_S3_BUCKET}`,
		SEAWEEDFS_IMAGE,
		'mini',
		'-dir=/data',
		'-s3.port=9000',
		'-s3.autoCreateBucket=false',
		'-master.telemetry=false',
	])
	await waitUntil('SeaweedFS', [
		'docker',
		'exec',
		name,
		'curl',
		'-fsS',
		'-o',
		'/dev/null',
		`http://127.0.0.1:8888/buckets/${S3_VALUES.FABRIKA_TEST_S3_BUCKET}/?limit=1`,
	])
	return { env: { ...S3_VALUES, FABRIKA_TEST_S3_ENDPOINT: `http://127.0.0.1:${await publishedPort(name, 9000)}` }, container: name }
}

/**
 * One test job per CPU the run may use (`availableParallelism` honours the process's CPU affinity, so a lease's CPUs):
 * a job waits on its PostgreSQL much of the time, which runs outside the lease.
 */
export const testJobWorkers = (jobs: number): number => Math.max(1, Math.min(availableParallelism(), jobs))
