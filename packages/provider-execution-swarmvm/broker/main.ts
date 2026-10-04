import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readFile, statfs } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import {
	beginSchema,
	binding,
	type BrokerReceipt,
	brokerReceiptSchema,
	type BrokerRequest,
	brokerRequestSchema,
	CHUNK_BYTES,
	decodeChunk,
	hash,
	imageSchema,
	MAX_ARTIFACT_BYTES,
	parse,
	parseJson,
	recipeSchema,
	sha256Schema,
	strictText,
	TRANSPORT_BYTES,
} from '../src/broker-protocol'
import { decodeBase64, encodeBase64, joinBytes } from '../src/encoding'

const configFile = '/etc/fabrika/swarmvm-broker.json'
const configSchema = z.strictObject({
	workRoot: z.string().regex(/^\/[A-Za-z0-9_./-]+$/),
	hostWorkRoot: z.string().regex(/^\/[A-Za-z0-9_./-]+$/),
	dockerHost: z.string().regex(/^unix:\/\/\/[A-Za-z0-9_./-]+$/),
	recipe: recipeSchema,
	recipeDigest: sha256Schema,
})
const sensitive = /^(?:API_TOKEN|ADMIN_TOKEN|FABRIKA_.*|AWS_.*|S3_.*|DATABASE_URL|PGPASSWORD|GITHUB_TOKEN|OAUTH_.*|JWT_.*)$/
const environmentNames = new Set(['PATH', 'HOME', 'HOSTNAME', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH', 'BUN_INSTALL_BIN'])
let stage: 'startup' | 'installation' | 'workspace' | 'image' | 'source' | 'workload' = 'startup'
async function protectedFile(path: string): Promise<void> {
	for (let current = path;; current = dirname(current)) {
		const stat = await lstat(current)
		if (stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) throw new Error('refused')
		if (current === '/') return
	}
}
async function boundedFile(path: string, maximum: number): Promise<Uint8Array> {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		const stat = await file.stat()
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) throw new Error('refused')
		const buffer = new Uint8Array(stat.size + 1)
		let position = 0
		while (position < buffer.length) {
			const read = await file.read(buffer, position, buffer.length - position, position)
			if (read.bytesRead === 0) break
			position += read.bytesRead
		}
		if (position !== stat.size) throw new Error('refused')
		return buffer.slice(0, position)
	} finally {
		await file.close()
	}
}
async function immutableFile(path: string, content: Uint8Array): Promise<void> {
	try {
		const file = await open(path, 'wx', 0o400)
		try {
			await file.writeFile(content)
			await file.sync()
		} finally {
			await file.close()
		}
	} catch (error) {
		if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw new Error('refused')
		if (hash(await boundedFile(path, content.length)) !== hash(content)) throw new Error('refused')
	}
}
async function missing(path: string): Promise<boolean> {
	try {
		await lstat(path)
		return false
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true
		throw new Error('refused')
	}
}
async function docker(config: z.infer<typeof configSchema>, args: string[]): Promise<{ code: number; stdout: string }> {
	const child = spawn('/usr/bin/docker', ['--host', config.dockerHost, ...args], {
		cwd: '/',
		env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent' },
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	const output: Uint8Array[] = []
	let size = 0
	let overflow = false
	const consume = (chunk: Buffer, retain: boolean) => {
		size += chunk.length
		if (size > TRANSPORT_BYTES) {
			overflow = true
			child.kill('SIGKILL')
		} else if (retain) output.push(new Uint8Array(chunk))
	}
	child.stdout.on('data', (chunk: Buffer) => consume(chunk, true))
	child.stderr.on('data', (chunk: Buffer) => consume(chunk, false))
	const timeout = setTimeout(() => {
		overflow = true
		child.kill('SIGKILL')
	}, 10000)
	try {
		const code = await new Promise<number>((resolve, reject) => {
			child.once('error', reject)
			child.once('close', (code) => resolve(code ?? 255))
		})
		if (overflow) throw new Error('refused')
		return { code, stdout: strictText(joinBytes(output)) }
	} finally {
		clearTimeout(timeout)
	}
}

// This trusted PID 1 drains generated output; its exit ends the entire nested PID namespace.
const bootstrap = `
import { spawn } from 'node:child_process'
if (process.getuid() !== 2023 || process.getgid() !== 2023) process.exit(78)
const child = spawn('/bin/sh', ['-c', 'ulimit -S -f 2048 && ulimit -H -f 2048 && exec /bin/sh -c "$1"', 'workload', process.argv[2]], {
  detached: true, env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, stdio: ['ignore', 'pipe', 'pipe']
})
let size = 0
const kill = () => { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch {} } }
const timer = setTimeout(() => { kill(); process.exit(124) }, Number(process.argv[1]))
const drain = chunk => { size += chunk.length; if (size > 65536) { kill(); process.exit(125) } }
child.stdout.on('data', drain); child.stderr.on('data', drain)
child.once('error', () => { clearTimeout(timer); process.exit(126) })
child.once('exit', code => { clearTimeout(timer); kill(); process.exit(code ?? 127) })
`

const inspectionSchema = z.array(z.object({
	Name: z.string(),
	Config: z.object({ Image: imageSchema, Labels: z.record(z.string(), z.string()) }),
	State: z.object({ Status: z.string(), Running: z.boolean(), ExitCode: z.number().int().min(0).max(255), Pid: z.number().int().min(0) }),
})).length(1)

async function execute(request: BrokerRequest): Promise<BrokerReceipt> {
	if (
		process.getuid?.() !== 2023 || process.getgid?.() !== 2023
		|| Object.keys(process.env).some((key) => !environmentNames.has(key))
	) throw new Error('refused')
	stage = 'installation'
	await protectedFile(process.execPath)
	await protectedFile('/usr/bin/docker')
	await protectedFile(configFile)
	const raw = parseJson(strictText(await boundedFile(configFile, 16384)))
	const config = parse(configSchema, raw)
	const rawRecipe = z.object({ recipe: z.json() }).parse(raw).recipe
	if (
		hash(JSON.stringify(rawRecipe)) !== config.recipeDigest || request.recipeDigest !== config.recipeDigest
		|| resolve(config.workRoot) !== config.workRoot || resolve(config.hostWorkRoot) !== config.hostWorkRoot
	) throw new Error('refused')
	stage = 'workspace'
	const root = await lstat(config.workRoot)
	if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== 2023 || (root.mode & 0o077) !== 0) throw new Error('refused')
	const filesystem = await statfs(config.workRoot)
	if (filesystem.type !== 0x01021994 || filesystem.blocks * filesystem.bsize > 16 * 1024 * 1024) throw new Error('refused')
	const brokerSha256 = hash(await readFile(process.execPath))
	stage = 'image'
	const imageResult = await docker(config, ['image', 'inspect', config.recipe.image])
	if (imageResult.code !== 0) throw new Error('refused')
	const images = parse(
		z.array(z.object({ RepoDigests: z.array(z.string()), Config: z.object({ Env: z.array(z.string()).nullable() }) })).length(1),
		parseJson(imageResult.stdout),
	)
	const image = images[0]
	if (
		!image?.RepoDigests.includes(config.recipe.image)
		|| image.Config.Env?.some((entry) => !environmentNames.has(entry.split('=')[0] ?? '') || sensitive.test(entry.split('=')[0] ?? ''))
	) throw new Error('refused')
	const directory = join(config.workRoot, request.jobId)
	const name = `fabrika-swarmvm-${request.jobId}`
	const metadataFile = join(directory, 'job.json')
	const runFile = join(directory, 'run.lock')
	const resultFile = join(directory, 'result.json')
	stage = 'source'
	const receipt = (
		state: BrokerReceipt['state'],
		closed: boolean,
		exitCode: number | null = null,
		artifact: BrokerReceipt['artifact'] = null,
		data: string | null = null,
	): BrokerReceipt =>
		parse(brokerReceiptSchema, {
			jobId: request.jobId,
			sourceId: request.sourceId,
			inputHash: request.inputHash,
			sourceDigest: request.sourceDigest,
			recipeDigest: request.recipeDigest,
			protocol: 1,
			action: request.action,
			requestDigest: hash(JSON.stringify(request)),
			brokerSha256,
			image: config.recipe.image,
			uid: 2023,
			platformCredentialsAbsent: true,
			state,
			workloadClosed: closed,
			exitCode,
			artifact,
			data,
			offset: request.action === 'artifact' ? request.offset : null,
		})
	if (request.action === 'begin') {
		if (hash(JSON.stringify(request.files)) !== request.sourceDigest) throw new Error('refused')
		await mkdir(directory, { recursive: true, mode: 0o700 })
		await immutableFile(metadataFile, new TextEncoder().encode(JSON.stringify(request)))
		return receipt('ready', true)
	}
	if (await missing(metadataFile)) {
		if (request.action === 'terminate' && await missing(directory)) {
			const listed = await docker(config, ['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{json .Names}}'])
			if (listed.code === 0 && listed.stdout.trim() === '') return receipt('terminated', true)
		}
		throw new Error('refused')
	}
	const job = parse(beginSchema, parseJson(strictText(await boundedFile(metadataFile, 16384))))
	if (
		JSON.stringify(binding(job))
			!== JSON.stringify({
				jobId: request.jobId,
				sourceId: request.sourceId,
				inputHash: request.inputHash,
				sourceDigest: request.sourceDigest,
				recipeDigest: request.recipeDigest,
			})
	) throw new Error('refused')
	const inspect = async () => {
		const result = await docker(config, ['container', 'inspect', name])
		if (result.code !== 0) throw new Error('refused')
		const inspection = parse(inspectionSchema, parseJson(result.stdout))[0]
		if (
			!inspection || inspection.Name !== `/${name}` || inspection.Config.Image !== config.recipe.image
			|| inspection.Config.Labels['fabrika.swarmvm.job'] !== job.jobId || inspection.Config.Labels['fabrika.swarmvm.input'] !== job.inputHash
			|| inspection.Config.Labels['fabrika.swarmvm.source'] !== job.sourceDigest
		) throw new Error('refused')
		return inspection
	}
	const artifactBytes = async () => {
		const files = await readdir(join(directory, 'output'))
		if (files.length !== 1 || files[0] !== 'server.js') throw new Error('refused')
		const bytes = await boundedFile(join(directory, 'output', 'server.js'), MAX_ARTIFACT_BYTES)
		if (bytes.length === 0) throw new Error('refused')
		strictText(bytes)
		return bytes
	}
	type WorkloadStatus = Pick<BrokerReceipt, 'state' | 'workloadClosed' | 'exitCode' | 'artifact'>
	const status = async (): Promise<WorkloadStatus> => {
		if (await missing(runFile)) return { state: 'ready', workloadClosed: true, exitCode: null, artifact: null }
		const inspection = await inspect()
		if (inspection.State.Running) return { state: 'running', workloadClosed: false, exitCode: null, artifact: null }
		if (inspection.State.Status !== 'exited' || inspection.State.Pid !== 0) {
			return { state: 'unknown', workloadClosed: false, exitCode: null, artifact: null }
		}
		const bytes = inspection.State.ExitCode === 0 ? await artifactBytes() : null
		const result: WorkloadStatus = {
			state: 'completed',
			workloadClosed: true,
			exitCode: inspection.State.ExitCode,
			artifact: bytes === null ? null : { digest: hash(bytes), bytes: bytes.length },
		}
		await immutableFile(resultFile, new TextEncoder().encode(JSON.stringify({ exitCode: result.exitCode, artifact: result.artifact })))
		return result
	}
	const report = (result: WorkloadStatus) => receipt(result.state, result.workloadClosed, result.exitCode, result.artifact)
	if (request.action === 'putchunk') {
		if (!await missing(runFile)) throw new Error('refused')
		const manifest = job.files[request.fileIndex]
		const bytes = decodeChunk(request.data)
		if (!manifest || bytes.length !== Math.min(CHUNK_BYTES, manifest.bytes - request.chunkIndex * CHUNK_BYTES) || hash(bytes) !== request.chunkDigest) {
			throw new Error('refused')
		}
		const chunks = join(directory, 'chunks', String(request.fileIndex))
		await mkdir(chunks, { recursive: true, mode: 0o700 })
		await immutableFile(join(chunks, String(request.chunkIndex)), bytes)
		return receipt('ready', true)
	}
	if (request.action === 'status') return report(await status())
	if (request.action === 'artifact') {
		const result = await status()
		if (result.exitCode !== 0 || !result.workloadClosed || result.artifact === null) throw new Error('refused')
		const bytes = await artifactBytes()
		if (request.offset >= bytes.length) throw new Error('refused')
		return receipt('completed', true, 0, result.artifact, encodeBase64(bytes.slice(request.offset, request.offset + CHUNK_BYTES)))
	}
	if (request.action === 'terminate') {
		const listed = await docker(config, ['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{json .Names}}'])
		if (listed.code !== 0) throw new Error('refused')
		const names = listed.stdout.trim() === '' ? [] : listed.stdout.trim().split('\n').map((line) => parse(z.string(), parseJson(line)))
		if (names.length > 1 || names.some((value) => value !== name)) throw new Error('refused')
		if (names.length === 0) {
			if (!await missing(runFile) && await missing(resultFile)) return receipt('unknown', false)
			return receipt('terminated', true)
		}
		await inspect()
		if ((await docker(config, ['container', 'rm', '--force', name])).code !== 0) return receipt('unknown', false)
		const remaining = await docker(config, ['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{json .Names}}'])
		return receipt(
			remaining.code === 0 && remaining.stdout.trim() === '' ? 'terminated' : 'unknown',
			remaining.code === 0 && remaining.stdout.trim() === '',
		)
	}
	if (request.action !== 'run') throw new Error('refused')
	try {
		const lock = await open(runFile, 'wx', 0o400)
		await lock.close()
	} catch {
		return report(await status())
	}
	await mkdir(join(directory, 'source'), { mode: 0o700 })
	await mkdir(join(directory, 'output'), { mode: 0o700 })
	for (const [fileIndex, manifest] of job.files.entries()) {
		const chunks: Uint8Array[] = []
		for (let offset = 0; offset < manifest.bytes; offset += CHUNK_BYTES) {
			chunks.push(await boundedFile(join(directory, 'chunks', String(fileIndex), String(offset / CHUNK_BYTES)), CHUNK_BYTES))
		}
		const bytes = joinBytes(chunks)
		if (bytes.length !== manifest.bytes || hash(bytes) !== manifest.digest || strictText(bytes).includes('\0')) throw new Error('refused')
		const path = join(directory, 'source', manifest.path)
		await mkdir(dirname(path), { recursive: true, mode: 0o755 })
		await immutableFile(path, bytes)
		await chmod(path, 0o444)
	}
	stage = 'workload'
	const create = await docker(config, [
		'container',
		'create',
		'--name',
		name,
		'--pull',
		'never',
		'--network',
		'none',
		'--user',
		'2023:2023',
		'--read-only',
		'--cap-drop',
		'ALL',
		'--security-opt',
		'no-new-privileges',
		'--pids-limit',
		String(config.recipe.pids),
		'--memory',
		config.recipe.memory,
		'--memory-swap',
		config.recipe.memory,
		'--cpus',
		config.recipe.cpus,
		'--tmpfs',
		'/tmp:rw,nosuid,nodev,noexec,size=32m',
		'--log-driver',
		'none',
		'--label',
		`fabrika.swarmvm.job=${job.jobId}`,
		'--label',
		`fabrika.swarmvm.input=${job.inputHash}`,
		'--label',
		`fabrika.swarmvm.source=${job.sourceDigest}`,
		'--mount',
		`type=bind,src=${join(config.hostWorkRoot, job.jobId, 'source')},dst=/app,readonly`,
		'--mount',
		`type=bind,src=${join(config.hostWorkRoot, job.jobId, 'output')},dst=/out`,
		'--workdir',
		'/app',
		'--env',
		'HOME=/nonexistent',
		'--env',
		'BUN_RUNTIME_TRANSPILER_CACHE_PATH=0',
		'--entrypoint',
		'/usr/local/bin/bun',
		config.recipe.image,
		'-e',
		bootstrap,
		String(job.timeoutMs),
		config.recipe.command,
	])
	if (create.code !== 0 || !/^[a-f0-9]{64}\s*$/.test(create.stdout)) throw new Error('refused')
	await inspect()
	if ((await docker(config, ['container', 'start', name])).code !== 0) throw new Error('refused')
	const deadline = performance.now() + job.timeoutMs + 20000
	while (performance.now() < deadline) {
		const result = await status()
		if (result.state === 'completed') return report(result)
		await Bun.sleep(25)
	}
	return receipt('unknown', false)
}

try {
	if (Bun.argv.length !== 3) throw new Error('refused')
	const encoded = Bun.argv[2]
	if (encoded === undefined || encoded.length > TRANSPORT_BYTES) throw new Error('refused')
	const request = parse(brokerRequestSchema, parseJson(strictText(decodeBase64(encoded))))
	process.stdout.write(`${JSON.stringify(await execute(request))}\n`)
} catch {
	process.stdout.write(`${JSON.stringify({ protocol: 1, error: 'refused', stage })}\n`)
	process.exitCode = 78
}
