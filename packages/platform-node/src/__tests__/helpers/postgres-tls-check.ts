// `bun run --filter @fabrika/platform-node postgres-tls:check`: runs the server half of `postgres-tls.test.ts`, which
// skips without a server, against a throwaway PostgreSQL that speaks TLS. It holds that Bun checks a database server's
// certificate and name, which every connection of the platform and of an application to a managed database rests on, so
// a Bun upgrade that changes it fails CI's `platform-image` job. It needs docker and openssl.
//
// The certificates are the ones `docs/reference/portability-surface.md` ("PostgreSQL over TLS") makes by hand: a CA of
// this run's own, and a server certificate that names `localhost` and not `127.0.0.1`.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const PACKAGE = resolve(import.meta.dir, '..', '..', '..')
const IMAGE = 'postgres:18-alpine'
const READY_ATTEMPTS = 60

/** Runs a command and answers what it printed; a non-zero exit throws with the end of its error output. */
async function output(command: readonly string[], cwd: string): Promise<string> {
	const child = Bun.spawn([...command], { cwd, stdout: 'pipe', stderr: 'pipe' })
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	if (code !== 0) throw new Error(`${command.slice(0, 2).join(' ')} exited ${code}: ${stderr.trim().slice(-500)}`)
	return stdout.trim()
}

async function certificates(dir: string): Promise<void> {
	const openssl = (...args: readonly string[]): Promise<string> => output(['openssl', ...args], dir)
	const key = ['-newkey', 'rsa:2048', '-nodes']
	await openssl('req', '-x509', ...key, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=fabrika-test-ca')
	await openssl('req', ...key, '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost')
	await Bun.write(join(dir, 'san.ext'), 'subjectAltName=DNS:localhost\n')
	const signed = ['-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'san.ext']
	await openssl('x509', '-req', '-in', 'server.csr', ...signed, '-out', 'server.crt')
}

/** The server's start: PostgreSQL reads a key only its own user may read, so both files are copied for it. */
const START = [
	'install -o postgres -g postgres -m 600 /tls/server.key /tls/server.crt /tmp/',
	'exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key',
].join(' && ')

async function ready(container: string, cwd: string): Promise<void> {
	for (let attempt = 1; attempt <= READY_ATTEMPTS; attempt += 1) {
		// By TCP: the server that runs while the image initializes its data listens on a socket file alone.
		const probe = Bun.spawn(['docker', 'exec', container, 'pg_isready', '--host=127.0.0.1', '--username=postgres'], {
			stdout: 'ignore',
			stderr: 'ignore',
		})
		if (await probe.exited === 0) return
		await Bun.sleep(1000)
	}
	throw new Error(`the server was not ready after ${READY_ATTEMPTS} s: ${await output(['docker', 'logs', '--tail', '20', container], cwd)}`)
}

async function main(): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), 'fabrika-postgres-tls-'))
	const container = `fabrika-postgres-tls-${crypto.randomUUID().slice(0, 8)}`
	try {
		await certificates(dir)
		const server = ['--publish', '127.0.0.1::5432', '--env', 'POSTGRES_PASSWORD=postgres', '--volume', `${dir}:/tls:ro`]
		await output(['docker', 'run', '--detach', '--name', container, ...server, IMAGE, 'sh', '-c', START], dir)
		await ready(container, dir)
		const port = (await output(['docker', 'port', container, '5432/tcp'], dir)).split('\n')[0]?.split(':').at(-1)
		if (port === undefined || !/^\d+$/.test(port)) throw new Error('docker published no port for the server')
		const env = {
			...process.env,
			FABRIKA_TEST_POSTGRES_TLS_URL: `postgres://postgres:postgres@localhost:${port}/postgres`,
			FABRIKA_TEST_POSTGRES_TLS_CA: join(dir, 'ca.pem'),
		}
		const tests = Bun.spawn(['bun', 'test', 'src/__tests__/postgres-tls.test.ts'], { cwd: PACKAGE, stdout: 'inherit', stderr: 'inherit', env })
		if (await tests.exited !== 0) throw new Error('the tests failed')
	} finally {
		await Bun.spawn(['docker', 'rm', '--force', '--volumes', container], { stdout: 'ignore', stderr: 'ignore' }).exited
		await rm(dir, { recursive: true, force: true })
	}
}

if (import.meta.main) {
	try {
		await main()
	} catch (error) {
		console.error(`postgres-tls:check failed: ${error instanceof Error ? error.message : String(error)}`)
		process.exit(1)
	}
}
