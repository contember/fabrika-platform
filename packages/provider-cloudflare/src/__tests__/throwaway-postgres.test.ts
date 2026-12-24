import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { CommandResult } from '../collaborators'
import { clusterParent, findPostgresServer, postgresServerDirectories, withThrowawayPostgres } from '../throwaway-postgres'
import { isRunning, realPostgresServer } from './helpers/postgres-server'

const roots: string[] = []
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const temporary = async (): Promise<string> => {
	const root = await mkdtemp(join(tmpdir(), 'fabrika-throwaway-postgres-'))
	roots.push(root)
	return root
}

/** A directory of programs, and what their `initdb --version` prints. */
const programs = async (root: string, name: string, files: readonly string[]): Promise<string> => {
	const directory = join(root, name)
	await mkdir(directory)
	for (const file of files) await writeFile(join(directory, file), '')
	return directory
}

describe('findPostgresServer', () => {
	test('takes the first directory with both programs of PostgreSQL 18, by their version and not by the path', async () => {
		const root = await temporary()
		const versions = new Map<string, CommandResult>()
		const directory = async (name: string, files: readonly string[], version: string, exitCode = 0) => {
			const path = await programs(root, name, files)
			versions.set(join(path, 'initdb'), { exitCode, stdout: `initdb (PostgreSQL) ${version}\n`, stderr: '' })
			return path
		}
		const both = ['initdb', 'pg_ctl']
		const directories = [
			join(root, 'absent'),
			await directory('client-only', ['initdb'], '18.4'),
			await directory('major-16', both, '16.10 (Ubuntu 16.10-0ubuntu0.24.04.1)'),
			await directory('major-180', both, '180.1'),
			await directory('broken', both, '18.4', 127),
			await directory('major-18', both, '18.7 (Ubuntu 18.7-1.pgdg24.04+5)'),
			await directory('another-18', both, '18.8'),
		]
		const asked: string[] = []
		const command = async (path: string, args: readonly string[]): Promise<CommandResult> => {
			expect(args).toEqual(['--version'])
			asked.push(path)
			return versions.get(path) ?? { exitCode: 1, stdout: '', stderr: '' }
		}
		expect(await findPostgresServer(directories, command)).toBe(join(root, 'major-18'))
		expect(asked.map((path) => dirname(path).slice(root.length + 1))).toEqual(['major-16', 'major-180', 'broken', 'major-18'])
		expect(await findPostgresServer(directories.slice(0, 5), command)).toBeNull()
	})

	test("the packages' own directories come before PATH, whose relative entries are left out", () => {
		const directories = postgresServerDirectories('/usr/bin::bin:/opt/pg/bin')
		expect(directories[0]).toBe('/usr/lib/postgresql/18/bin')
		expect(directories.slice(-2)).toEqual(['/usr/bin', '/opt/pg/bin'])
		expect(directories).not.toContain('bin')
	})
})

describe('clusterParent', () => {
	test('is the temporary directory while a unix socket below it has a path the system takes, and `/tmp` otherwise', () => {
		// As the runner names the build's: the workspace, a run id (a UUID) and `.build/tmp`.
		const sandbox = `/workspace/${'0'.repeat(36)}.build/tmp`
		expect(clusterParent(sandbox)).toBe(sandbox)
		const socket = (parent: string): number => `${parent}/fabrika-postgres-XXXXXX/.s.PGSQL.5432`.length
		const longest = `/${'d'.repeat(100 - socket(''))}`.slice(0, -1)
		expect(socket(longest)).toBe(100)
		expect(clusterParent(longest)).toBe(longest)
		expect(clusterParent(`${longest}d`)).toBe('/tmp')
		// A path `pg_ctl`'s shell would split.
		expect(clusterParent('/tmp/a b')).toBe('/tmp')
	})
})

test('a signal that comes while the server is being stopped still ends the run, once the cluster is gone', async () => {
	const root = await temporary()
	const postgres = await programs(root, 'postgres', ['initdb', 'pg_ctl'])
	const commands: string[] = []
	const command = async (_: string, args: readonly string[]): Promise<CommandResult> => {
		commands.push(args.at(-1) ?? '')
		if (args.at(-1) === 'stop') process.emit('SIGTERM')
		return { exitCode: 0, stdout: 'initdb (PostgreSQL) 18.1\n', stderr: '' }
	}
	const run = withThrowawayPostgres({ directories: [postgres], command, signal: new AbortController().signal }, async () => 'checked')
	await expect(run).rejects.toThrow('aborted')
	expect(commands.slice(-2)).toEqual(['start', 'stop'])
})

const server = await realPostgresServer('throwaway-postgres.test.ts')
describe.skipIf(server === null)('withThrowawayPostgres on a real PostgreSQL 18', () => {
	test('a process stopped by SIGTERM stops its server and removes the cluster', async () => {
		const root = await temporary()
		const ready = join(root, 'ready')
		const script = `
import { writeFile } from 'node:fs/promises'
import { defaultCloudflareCollaborators } from ${JSON.stringify(resolve(import.meta.dir, '..', 'collaborators.ts'))}
import { withThrowawayPostgres } from ${JSON.stringify(resolve(import.meta.dir, '..', 'throwaway-postgres.ts'))}
const command = (name, args) => defaultCloudflareCollaborators.runCommand({ command: name, args: [...args], cwd: ${JSON.stringify(root)} })
await withThrowawayPostgres({ directories: [${JSON.stringify(server)}], command, signal: new AbortController().signal }, async (url, signal) => {
	const sql = new Bun.SQL(url, { max: 1 })
	const [row] = await sql\`SELECT version(), lower('ČŽ') AS lowered, current_setting('server_encoding') AS encoding, current_setting('listen_addresses') AS addresses\`
	await sql.close()
	await writeFile(${JSON.stringify(ready)}, JSON.stringify({ ...row, directory: decodeURIComponent(url.split('?path=')[1]) }))
	// As a command of the build does, this keeps the process alive until the signal aborts it.
	for (let waited = 0; waited < 20_000 && !signal.aborted; waited += 20) await Bun.sleep(20)
	throw new Error(signal.aborted ? 'interrupted' : 'not interrupted')
})
`
		const child = Bun.spawn([process.execPath, '-e', script], { cwd: root, stdout: 'ignore', stderr: 'pipe' })
		while (!existsSync(ready) && child.exitCode === null) await Bun.sleep(50)
		await Bun.sleep(50)
		const report = JSON.parse(await readFile(ready, 'utf8'))
		expect(report).toMatchObject({ version: expect.stringContaining('PostgreSQL 18.'), lowered: 'čž', encoding: 'UTF8', addresses: '' })
		const pid = Number((await readFile(join(report.directory, 'data', 'postmaster.pid'), 'utf8')).split('\n')[0])
		child.kill('SIGTERM')
		const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
		expect(code).toBe(1)
		expect(stderr).toContain('interrupted')
		expect(isRunning(pid)).toBe(false)
		expect(existsSync(report.directory)).toBe(false)
	}, 30_000)
})
