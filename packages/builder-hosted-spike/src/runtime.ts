import { chmod, chown, lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { BuilderError, type Job, type Revision, type Runtime } from './model'
import type { BuilderStore } from './store'

const IMAGE = 'oven/bun:1.3.14-alpine'
const OUTPUT_LIMIT = 16_000
const artifactSchema = z.string().min(1).max(1_000_000)

interface DockerResult {
	exitCode: number
	output: string
}

async function boundedOutput(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader()
	const decoder = new TextDecoder()
	let output = ''
	for (;;) {
		const chunk = await reader.read()
		if (chunk.done) break
		const text = decoder.decode(chunk.value, { stream: true })
		if (output.length < OUTPUT_LIMIT) output += text.slice(0, OUTPUT_LIMIT - output.length)
	}
	return output
}

export class DockerRuntime {
	private readonly active = new Set<string>()

	constructor(
		private readonly store: BuilderStore,
		private readonly dataRoot: string,
		private readonly hostDataRoot: string,
		private readonly network: string,
		private readonly uid: number,
		private readonly gid: number,
	) {}

	private async docker(args: string[], timeout = 60_000): Promise<DockerResult> {
		const child = Bun.spawn(['docker', ...args], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', timeout })
		const [stdout, stderr, exitCode] = await Promise.all([boundedOutput(child.stdout), boundedOutput(child.stderr), child.exited])
		return { exitCode, output: `${stdout}${stderr}`.slice(0, OUTPUT_LIMIT) }
	}

	private async writableDirectory(path: string): Promise<void> {
		await mkdir(path, { recursive: true })
		await chown(path, this.uid, this.gid)
		await chmod(path, 0o770)
	}

	check(revision: Revision): Job {
		if (this.active.has(revision.projectId)) throw new BuilderError('A check is already running for this project.')
		const job: Job = {
			id: Bun.randomUUIDv7(),
			projectId: revision.projectId,
			revisionId: revision.id,
			status: 'running',
			log: '',
			createdAt: new Date().toISOString(),
			finishedAt: null,
			artifact: null,
		}
		this.active.add(revision.projectId)
		this.store.saveJob(job)
		void this.runCheck(job, revision).finally(() => this.active.delete(revision.projectId))
		return job
	}

	private async runCheck(job: Job, revision: Revision): Promise<void> {
		const relativeRoot = join('checks', job.id)
		const root = join(this.dataRoot, relativeRoot)
		const container = `fabrika-spike-check-${job.id}`
		try {
			await mkdir(join(root, 'source'), { recursive: true })
			for (const file of revision.files) {
				const target = join(root, 'source', file.path)
				await mkdir(join(target, '..'), { recursive: true })
				await Bun.write(target, file.content)
			}
			await this.writableDirectory(join(root, 'output'))
			const result = await this.docker([
				'run',
				'--rm',
				'--name',
				container,
				'--label',
				'fabrika.builder-spike=true',
				'--network',
				'none',
				...this.limits(),
				'--mount',
				`type=bind,src=${join(this.hostDataRoot, relativeRoot, 'source')},dst=/app,readonly`,
				'--mount',
				`type=bind,src=${join(this.hostDataRoot, relativeRoot, 'output')},dst=/out`,
				'--workdir',
				'/app',
				IMAGE,
				'sh',
				'-c',
				'bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js',
			])
			const outputPath = join(root, 'output', 'server.js')
			if (result.exitCode === 0 && !(await lstat(outputPath)).isFile()) throw new BuilderError('Build output must be a regular file.')
			const artifact = result.exitCode === 0 ? artifactSchema.parse(await Bun.file(outputPath).text()) : null
			this.store.saveJob({
				...job,
				status: result.exitCode === 0 ? 'passed' : 'failed',
				log: result.output,
				artifact,
				finishedAt: new Date().toISOString(),
			})
		} catch {
			this.store.saveJob({
				...job,
				status: 'failed',
				log: 'Workspace check could not complete. Inspect Docker availability and the source.',
				finishedAt: new Date().toISOString(),
			})
		} finally {
			await this.docker(['rm', '--force', container], 10_000).catch(() => {})
		}
	}

	private limits(): string[] {
		return [
			'--user',
			`${this.uid}:${this.gid}`,
			'--read-only',
			'--cap-drop',
			'ALL',
			'--security-opt',
			'no-new-privileges',
			'--pids-limit',
			'64',
			'--memory',
			'256m',
			'--cpus',
			'1',
			'--tmpfs',
			'/tmp:rw,nosuid,nodev,size=32m',
		]
	}

	async start(projectId: string, revisionId: string, kind: Runtime['kind'], beforeActivation?: () => void): Promise<Runtime> {
		const job = this.store.checkedJob(projectId, revisionId)
		if (job.artifact === null) throw new BuilderError('Build artifact is missing.')
		const previous = this.store.runtime(projectId, kind)
		const container = `fabrika-spike-${kind}-${Bun.randomUUIDv7()}`
		const relativeRoot = join('runtimes', container)
		const root = join(this.dataRoot, relativeRoot)
		const data = join('application-data', projectId, kind)
		await mkdir(join(root, 'app'), { recursive: true })
		await Bun.write(join(root, 'app', 'server.js'), job.artifact)
		await this.writableDirectory(join(this.dataRoot, data))
		try {
			const result = await this.docker([
				'run',
				'--detach',
				'--name',
				container,
				'--label',
				'fabrika.builder-spike=true',
				'--network',
				this.network,
				...this.limits(),
				'--mount',
				`type=bind,src=${join(this.hostDataRoot, relativeRoot, 'app')},dst=/app,readonly`,
				'--mount',
				`type=bind,src=${join(this.hostDataRoot, data)},dst=/data`,
				'--workdir',
				'/app',
				IMAGE,
				'bun',
				'/app/server.js',
			])
			if (result.exitCode !== 0) throw new BuilderError('Could not start the application container.', 503)
			await this.waitHealthy(container)
			beforeActivation?.()
			const runtime: Runtime = { projectId, kind, revisionId, jobId: job.id, container, createdAt: new Date().toISOString() }
			this.store.saveRuntime(runtime)
			if (previous) await this.docker(['rm', '--force', previous.container], 10_000).catch(() => {})
			return runtime
		} catch (error) {
			await this.docker(['rm', '--force', container], 10_000).catch(() => {})
			throw error
		}
	}

	private async waitHealthy(container: string): Promise<void> {
		for (let attempt = 0; attempt < 30; attempt++) {
			try {
				const response = await fetch(`http://${container}:3000/healthz`, { signal: AbortSignal.timeout(1_000), redirect: 'manual' })
				if (response.status === 200) return
			} catch {}
			await Bun.sleep(250)
		}
		throw new BuilderError('The application did not become healthy. The previous application remains selected.', 503)
	}
}
