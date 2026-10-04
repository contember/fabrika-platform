import type { SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import type { ExecutionAccess, ExecutionAttempt } from '@fabrika/provider-contract'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
	createDockerExecutionProvider,
	dockerExecutionMigrationBundle,
	type DockerProcessRequest,
	type DockerProcessResult,
	type DockerProcessRunner,
} from '../src'
import { type DockerExecutionConfigInput, hash } from '../src/schemas'

function binding(value: unknown): SQLQueryBindings {
	if (value === null || typeof value === 'string' || typeof value === 'number') return value
	throw new Error('Unsupported binding')
}
class Statement implements SqlStatement {
	constructor(private readonly sqlite: Database, private readonly sql: string, private readonly values: SQLQueryBindings[] = []) {}
	bind(...values: unknown[]): SqlStatement {
		return new Statement(this.sqlite, this.sql, values.map(binding))
	}
	async first<T>(): Promise<T | null> {
		return this.sqlite.query<T, SQLQueryBindings[]>(this.sql).get(...this.values)
	}
	async all<T>(): Promise<SqlQueryResult<T>> {
		return { results: this.sqlite.query<T, SQLQueryBindings[]>(this.sql).all(...this.values) }
	}
	async run() {
		return { meta: { changes: this.sqlite.query(this.sql).run(...this.values).changes } }
	}
}
export class SqliteDatabase implements SqlDatabase {
	private tail: Promise<unknown> = Promise.resolve()
	constructor(readonly sqlite: Database) {}
	prepare(sql: string): SqlStatement {
		return new Statement(this.sqlite, sql)
	}
	batch<T>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		const result = this.tail.then(async () => {
			this.sqlite.exec('BEGIN IMMEDIATE')
			try {
				const results: SqlQueryResult<T>[] = []
				for (const statement of statements) results.push(await statement.all<T>())
				this.sqlite.exec('COMMIT')
				return results
			} catch (error) {
				this.sqlite.exec('ROLLBACK')
				throw error
			}
		})
		this.tail = result.catch(() => {})
		return result
	}
}

export class Gate {
	readonly promise: Promise<void>
	release: () => void = () => {}
	constructor() {
		this.promise = new Promise((resolve) => {
			this.release = resolve
		})
	}
}
export const recipe = {
	image: 'oven/bun@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0',
	command: 'bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js',
	network: 'none',
	uidContract: 'non-root',
	memory: '256m',
	cpus: '1',
	pids: 64,
	format: 1,
} satisfies DockerExecutionConfigInput['recipe']
export const recipeDigest = hash(JSON.stringify(recipe))
export const attempt = (): ExecutionAttempt => ({
	installationId: '11111111-1111-4111-8111-111111111111',
	operationId: crypto.randomUUID(),
	attemptId: crypto.randomUUID(),
	projectId: crypto.randomUUID(),
	revisionId: crypto.randomUUID(),
	revisionDigest: 'a'.repeat(64),
	holder: 'worker',
	fence: 1,
})
export const checkInput = () => ({
	kind: 'check',
	recipe,
	recipeDigest,
	timeoutMs: 30_000,
	files: [
		{ path: 'src/app.ts', content: 'export const answer = 42' },
		{ path: 'src/server.ts', content: 'console.log(42)' },
		{ path: 'src/app.test.ts', content: "import { test, expect } from 'bun:test'; test('works', () => expect(42).toBe(42))" },
		{ path: '.fabrika/intent/brief.md', content: '# Application' },
	],
} satisfies Parameters<ReturnType<typeof createDockerExecutionProvider>['runtime']['dispatch']>[1])
export const access = (): ExecutionAccess => ({ signal: new AbortController().signal, assertCurrent: async () => {} })
export const output = (text = '', exitCode = 0): DockerProcessResult => ({
	exitCode,
	stdout: { text, overflow: false },
	stderr: { text: '', overflow: false },
})

export class FakeDocker {
	readonly requests: DockerProcessRequest[] = []
	runStarted = new Gate()
	runRelease: Gate | null = null
	runError = false
	rmError = false
	inspectWrongOwner = false
	listOverflow = false
	exitCode = 0
	container: { name: string; labels: Record<string, string> } | null = null
	readonly runner: DockerProcessRunner = async (request) => {
		this.requests.push(request)
		const args = request.argv.slice(3)
		if (args[0] === 'run') {
			const name = args[args.indexOf('--name') + 1]
			if (!name) throw new Error('Missing name')
			const labels: Record<string, string> = {}
			args.forEach((arg, index) => {
				if (arg === '--label') {
					const label = args[index + 1]?.split('=')
					if (label?.[0] && label[1]) labels[label[0]] = label[1]
				}
			})
			this.container = { name, labels }
			this.runStarted.release()
			if (this.runRelease) await this.runRelease.promise
			if (this.runError) throw new Error('secret upstream error')
			const mount = args.find((arg) => arg.startsWith('type=bind,src=') && arg.endsWith('dst=/out'))
			if (!mount) throw new Error('Missing output mount')
			await writeFile(join(mount.slice('type=bind,src='.length, -',dst=/out'.length), 'server.js'), 'export const generated = 42')
			return output('generated secret stdout', this.exitCode)
		}
		if (args[0] === 'container' && args[1] === 'inspect') {
			if (!this.container) return output('', 1)
			return output(JSON.stringify([{
				Name: `/${this.container.name}`,
				Config: { Labels: this.inspectWrongOwner ? {} : this.container.labels },
				State: { Status: 'exited', ExitCode: this.exitCode },
			}]))
		}
		if (args[0] === 'container' && args[1] === 'ls') {
			const result = output(this.container ? JSON.stringify(this.container.name) : '')
			return this.listOverflow ? { ...result, stdout: { ...result.stdout, overflow: true } } : result
		}
		if (args[0] === 'rm') {
			if (this.rmError) throw new Error('unknown removal')
			this.container = null
			return output('removed')
		}
		throw new Error('Unexpected Docker command')
	}
}

export async function fixture() {
	const root = await mkdtemp('/tmp/opencode/execution-docker-')
	const sqlite = new Database(join(root, 'custody.sqlite'))
	const db = new SqliteDatabase(sqlite)
	sqlite.exec('PRAGMA foreign_keys = ON')
	for (const migration of dockerExecutionMigrationBundle().migrations) sqlite.exec(migration.sql)
	const config: DockerExecutionConfigInput = {
		installationId: attempt().installationId,
		operatorPresetReference: '22222222-2222-4222-8222-222222222222',
		dataRoot: root,
		hostDataRoot: root,
		dockerHost: 'unix:///var/run/docker.sock',
		uid: process.getuid?.() || 1000,
		gid: process.getgid?.() || 1000,
		recipe,
		recipeDigest,
	}
	const fake = new FakeDocker()
	const create = () => createDockerExecutionProvider({ database: db, config, processRunner: fake.runner })
	const first = create()
	const second = create()
	const currentAttempt = attempt()
	const handle = await first.runtime.prepare({
		attempt: currentAttempt,
		target: first.encodeTarget({ operatorPresetReference: config.operatorPresetReference }),
	})
	return { root, sqlite, db, config, fake, first, second, handle, currentAttempt, create }
}
