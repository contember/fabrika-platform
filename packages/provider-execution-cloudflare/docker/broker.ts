import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { chmod, open, readdir, readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { boundedBytes, jobSchema } from '../src/protocol'
import { BASE_BUN_IMAGE, BASE_BUN_VERSION, type CheckInput, hash, inputDigest, parse, recipeMatches } from '../src/schemas'
import { buildWorkerArtifacts } from './artifact-builder'

const recipe: CheckInput['recipe'] = {
	image: BASE_BUN_IMAGE,
	command: 'bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js',
	network: 'none',
	uidContract: 'non-root',
	memory: '256m',
	cpus: '1',
	pids: 64,
	format: 1,
}
const recipeJson = JSON.stringify(recipe)
const recipeDigest = await hash(recipeJson)
const brokerSourceDigest = await hash(await readFile(import.meta.path))
const inheritedEnvironment = new Set(['PATH', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH', 'BUN_INSTALL_BIN', 'HOSTNAME', 'HOME'])
if (process.getuid?.() !== 0 || process.pid !== 1 || Bun.version !== BASE_BUN_VERSION) process.exit(78)
if (Object.keys(process.env).some((key) => !inheritedEnvironment.has(key))) process.exit(78)
for (const key of Object.keys(process.env)) delete process.env[key]

function isMissing(error: unknown): boolean {
	return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')
}

function killGroup(pid: number): boolean {
	try {
		process.kill(-pid, 'SIGKILL')
		return true
	} catch (error) {
		return isMissing(error)
	}
}

async function generatedProcesses(): Promise<number[]> {
	const found: number[] = []
	for (const entry of await readdir('/proc')) {
		if (!/^[1-9][0-9]*$/.test(entry)) continue
		let status: string
		try {
			status = await readFile(`/proc/${entry}/status`, 'utf8')
		} catch (error) {
			if (isMissing(error)) continue
			throw error
		}
		const uid = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status)
		const state = /^State:\s+([A-Z])/m.exec(status)?.[1]
		if (!uid || !state) throw new Error('Invalid namespace process record')
		if (uid.slice(1).some((value) => value === '2023') && state !== 'Z' && state !== 'X') found.push(Number(entry))
	}
	return found
}

async function closeGeneratedProcesses(pid: number): Promise<boolean> {
	if (!killGroup(pid)) return false
	// A detached descendant can escape the original group, but cannot escape this UID and PID namespace.
	for (let attempt = 0; attempt < 100; attempt++) {
		const generationBefore = await readFile('/proc/sys/kernel/ns_last_pid', 'utf8')
		const processes = await generatedProcesses()
		const generationAfter = await readFile('/proc/sys/kernel/ns_last_pid', 'utf8')
		if (processes.length === 0 && generationBefore === generationAfter) return true
		for (const child of processes) {
			try {
				process.kill(child, 'SIGKILL')
			} catch (error) {
				if (!isMissing(error)) return false
			}
		}
		await Bun.sleep(10)
	}
	return false
}

async function run(input: CheckInput) {
	const bootstrap = `
import { writeSync, closeSync, readdirSync, readFileSync } from 'node:fs'
if (process.getuid() === 0) {
  process.setgroups([])
  process.setgid(2023)
  process.setuid(2023)
}
if (process.getuid() !== 2023 || process.getgid() !== 2023 || process.getgroups().some(group => group !== 2023)) process.exit(78)
for (const task of readdirSync('/proc/self/task')) {
  const status = readFileSync('/proc/self/task/' + task + '/status', 'utf8')
  for (const field of ['Uid', 'Gid']) {
    const values = status.split('\\n').find(line => line.startsWith(field + ':'))?.slice(field.length + 1).trim().split(/\\s+/)
    if (!values || values.length !== 4 || values.some(value => value !== '2023')) process.exit(78)
  }
}
writeSync(3, '2023:2023')
closeSync(3)
const child = Bun.spawn({cmd: ['/bin/sh', '-c', 'ulimit -S -u 64 && ulimit -H -u 64 && exec /bin/sh -c "$1"', 'broker', ${
		JSON.stringify(recipe.command)
	}], cwd: '/app', env: process.env, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit'})
process.exit(await child.exited)
`
	const child = spawn('/usr/local/bin/bun', ['-e', bootstrap], {
		cwd: '/app',
		uid: 2023,
		gid: 2023,
		detached: true,
		env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
		stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
	})
	const identityPipe = child.stdio[3]
	if (!(identityPipe instanceof Readable)) throw new Error('Missing child identity channel')
	const identity = new Promise<string>((resolve, reject) => {
		let value = ''
		identityPipe.on('data', (chunk: Buffer) => {
			value += chunk.toString('utf8')
			if (value.length > 32) reject(new Error('Invalid child identity'))
		})
		identityPipe.once('end', () => resolve(value))
		identityPipe.once('error', reject)
	})
	let abortReason: 'timeout' | 'stdio-overflow' | null = null
	let outputBytes = 0
	const abort = (reason: 'timeout' | 'stdio-overflow') => {
		abortReason ??= reason
		if (child.pid) killGroup(child.pid)
	}
	const discard = (chunk: Buffer) => {
		outputBytes += chunk.byteLength
		if (outputBytes > 65_536) abort('stdio-overflow')
	}
	child.stdout?.on('data', discard)
	child.stderr?.on('data', discard)
	const streamsClosed = new Promise<void>((resolve) => {
		child.once('close', () => resolve())
	})
	const timeout = setTimeout(() => abort('timeout'), input.timeoutMs)
	let exitCode: number
	try {
		exitCode = await new Promise<number>((resolve, reject) => {
			child.once('error', reject)
			child.once('exit', (code) => resolve(code ?? 1))
		})
	} finally {
		clearTimeout(timeout)
	}
	if (!child.pid || !await closeGeneratedProcesses(child.pid)) throw new Error('Workload closure unconfirmed')
	await streamsClosed
	if (await identity !== '2023:2023') throw new Error('Child identity unconfirmed')
	child.stdout?.destroy()
	child.stderr?.destroy()
	return { exitCode, abortReason }
}

async function readArtifact(): Promise<Uint8Array> {
	const entries = await readdir('/out')
	if (entries.length !== 1 || entries[0] !== 'server.js') throw new Error('Invalid output directory')
	const file = await open('/out/server.js', constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		const stat = await file.stat()
		if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 1_000_000) throw new Error('Invalid output file')
		const bytes = await file.readFile()
		if (bytes.byteLength !== stat.size) throw new Error('Invalid output size')
		return new Uint8Array(bytes)
	} finally {
		await file.close()
	}
}

let admittedDigest: string | null = null
let terminal: Promise<Response> | null = null
let artifact: Uint8Array | null = null
let admittedOperation: 'check' | 'worker-build' | null = null

async function execute(body: Uint8Array): Promise<Response> {
	const job = parse(jobSchema, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)))
	if (
		!recipeMatches(job.input.recipe, recipe) || job.input.recipeDigest !== recipeDigest
		|| await inputDigest(job.input, recipeJson) !== job.inputDigest
	) return new Response(null, { status: 400 })
	for (const file of job.input.files) {
		const destination = await open(`/app/${file.path}`, 'wx', 0o444)
		try {
			await destination.writeFile(file.content, 'utf8')
		} finally {
			await destination.close()
		}
		await chmod(`/app/${file.path}`, 0o444)
	}
	const result = await run(job.input)
	if (result.exitCode === 0 && result.abortReason === null) artifact = await readArtifact()
	return Response.json({
		reference: job.reference,
		operationId: job.attempt.operationId,
		attemptId: job.attempt.attemptId,
		inputDigest: job.inputDigest,
		requestDigest: await hash(body),
		baseImage: BASE_BUN_IMAGE,
		brokerSourceDigest,
		bunVersion: Bun.version,
		uid: 2023,
		workloadClosed: true,
		exitCode: result.exitCode,
		outcome: result.abortReason === null ? 'completed' : 'aborted',
		abortReason: result.abortReason,
		artifact: artifact ? { digest: await hash(artifact), bytes: artifact.byteLength } : null,
	})
}

Bun.serve({
	hostname: '0.0.0.0',
	port: 8080,
	idleTimeout: 0,
	maxRequestBodySize: 1_000_000,
	fetch: async (request) => {
		const path = new URL(request.url).pathname
		if (path === '/artifact' && request.method === 'GET') return artifact ? new Response(new Uint8Array(artifact)) : new Response(null, { status: 404 })
		if (!['/job', '/worker-build'].includes(path) || request.method !== 'POST') return new Response(null, { status: 404 })
		try {
			const body = await boundedBytes(request.body, path === '/job' ? 256_000 : 1_000_000)
			const digest = await hash(body)
			const operation = path === '/job' ? 'check' : 'worker-build'
			if (admittedOperation !== null && admittedOperation !== operation) return new Response(null, { status: 409 })
			if (admittedDigest !== null && digest !== admittedDigest) return new Response(null, { status: 409 })
			if (terminal !== null) return (await terminal).clone()
			admittedDigest = digest
			admittedOperation = operation
			terminal = (operation === 'check' ? execute(body) : buildWorkerArtifacts(body, brokerSourceDigest).then(receipt => Response.json(receipt)))
				.catch(() => new Response(null, { status: 503 }))
			return (await terminal).clone()
		} catch {
			return new Response(null, { status: 400 })
		}
	},
	error: () => new Response(null, { status: 503 }),
})
