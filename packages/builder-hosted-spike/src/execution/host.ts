import { chmod, chown, lstat, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { BuilderError, type Revision } from '../model'
import { type Candidate, CHECK_RECIPE, type Claim } from '../persistence/contracts'
import { type CapturedDockerOutput, captureDockerOutput, DOCKER_INVENTORY_OUTPUT_LIMIT, dockerContainerNames } from './docker-output'

export const executionHostConfigSchema = z.object({
	dataRoot: z.string().regex(/^\/[A-Za-z0-9_./-]+$/),
	hostDataRoot: z.string().regex(/^\/[A-Za-z0-9_./-]+$/),
	dockerHost: z.string().regex(/^(unix:\/\/\/[A-Za-z0-9_./-]+|ssh:\/\/[A-Za-z0-9_.@-]+)$/),
	uid: z.number().int().min(1),
	gid: z.number().int().min(1),
	forwarderContainer: z.string().regex(/^[A-Za-z0-9_.-]+$/),
	networkPrefix: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
	checkTimeoutMs: z.number().int().min(1_000).max(300_000).default(60_000),
	publicOriginTemplate: z.string().min(1),
}).strict().superRefine((config, ctx) => {
	if (!config.publicOriginTemplate.includes('{projectId}') || !config.publicOriginTemplate.includes('{environment}')) {
		ctx.addIssue({ code: 'custom', message: 'Public origin template must include projectId and environment placeholders' })
	}
	try {
		const url = new URL(config.publicOriginTemplate.replace('{projectId}', 'project').replace('{environment}', 'preview'))
		if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error()
	} catch {
		ctx.addIssue({ code: 'custom', message: 'Public origin template must be an HTTPS origin' })
	}
})
export type ExecutionHostConfig = z.infer<typeof executionHostConfigSchema>

export interface ExecutionHost {
	check(claim: Claim, revision: Revision, signal: AbortSignal): Promise<Uint8Array | null>
	start(candidate: Candidate, artifact: Uint8Array, signal: AbortSignal): Promise<void>
	healthy(container: string, signal: AbortSignal): Promise<boolean>
	stop(container: string): Promise<void>
	containers(): Promise<string[]>
}

interface DockerResult {
	exitCode: number
	output: string
	stdout: CapturedDockerOutput
}
const containerSchema = z.string().regex(/^fabrika-builder-[a-f0-9-]+-\d+$/)
const networkInspectionSchema = z.array(z.object({ Internal: z.literal(true), Labels: z.record(z.string(), z.string()).nullable() })).length(1)

export class DockerExecutionHost implements ExecutionHost {
	readonly config: ExecutionHostConfig
	constructor(config: ExecutionHostConfig) {
		this.config = executionHostConfigSchema.parse(config)
	}

	private async docker(args: string[], timeout = 10_000, signal?: AbortSignal, stdoutLimit = 16_000): Promise<DockerResult> {
		signal?.throwIfAborted()
		const { PATH, HOME } = process.env
		const child = Bun.spawn(['docker', '--host', this.config.dockerHost, ...args], {
			stdout: 'pipe',
			stderr: 'pipe',
			stdin: 'ignore',
			timeout,
			env: { PATH: PATH ?? '/usr/bin:/bin', HOME: HOME ?? '/' },
		})
		const abort = () => child.kill()
		signal?.addEventListener('abort', abort, { once: true })
		try {
			const [stdout, stderr, exitCode] = await Promise.all([
				captureDockerOutput(child.stdout, stdoutLimit),
				captureDockerOutput(child.stderr, 16_000),
				child.exited,
			])
			signal?.throwIfAborted()
			return { exitCode, output: `${stdout.text}${stderr.text}`.slice(0, 16_000), stdout }
		} finally {
			signal?.removeEventListener('abort', abort)
		}
	}
	private async directory(path: string): Promise<void> {
		await mkdir(path, { recursive: true })
		await chown(path, this.config.uid, this.config.gid)
		await chmod(path, 0o770)
	}
	private limits(): string[] {
		return [
			'--user',
			`${this.config.uid}:${this.config.gid}`,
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
			'--log-driver',
			'none',
			'--pull',
			'never',
		]
	}
	private labels(): string[] {
		return ['--label', 'fabrika.builder=true']
	}

	async check(claim: Claim, revision: Revision, signal: AbortSignal): Promise<Uint8Array | null> {
		const relative = join('checks', claim.container)
		const root = join(this.config.dataRoot, relative)
		await mkdir(join(root, 'source'), { recursive: true })
		for (const file of revision.files) {
			const target = join(root, 'source', file.path)
			await mkdir(join(target, '..'), { recursive: true })
			await Bun.write(target, file.content)
		}
		await this.directory(join(root, 'output'))
		try {
			const result = await this.docker(
				[
					'run',
					'--name',
					containerSchema.parse(claim.container),
					...this.labels(),
					'--network',
					'none',
					...this.limits(),
					'--mount',
					`type=bind,src=${join(this.config.hostDataRoot, relative, 'source')},dst=/app,readonly`,
					'--mount',
					`type=bind,src=${join(this.config.hostDataRoot, relative, 'output')},dst=/out`,
					'--workdir',
					'/app',
					CHECK_RECIPE.image,
					'sh',
					'-c',
					CHECK_RECIPE.command,
				],
				this.config.checkTimeoutMs,
				signal,
			)
			if (result.exitCode !== 0) return null
			const path = join(root, 'output', 'server.js')
			const stat = await lstat(path)
			if (!stat.isFile() || stat.size < 1 || stat.size > 1_000_000) throw new BuilderError('Build output is not a bounded regular file')
			return new Uint8Array(await Bun.file(path).arrayBuffer())
		} finally {
			await this.stop(claim.container)
			await rm(root, { recursive: true, force: true })
		}
	}

	private network(projectId: string, kind: Candidate['kind']): string {
		return `${this.config.networkPrefix}-${projectId}-${kind}`
	}
	/** Networks are provisioned with host firewall rules before execution, never created ad hoc. */
	private async verifyNetwork(candidate: Candidate, signal: AbortSignal): Promise<{ network: string; writerIp: string }> {
		const network = this.network(candidate.projectId, candidate.kind)
		const result = await this.docker(['network', 'inspect', network], 10_000, signal)
		if (result.exitCode !== 0) throw new BuilderError('Project execution network is missing', 503)
		const inspection = networkInspectionSchema.parse(JSON.parse(result.output))
		const labels = inspection[0]?.Labels
		if (
			labels?.['fabrika.project'] !== candidate.projectId || labels?.['fabrika.environment'] !== candidate.kind
			|| labels?.['fabrika.isolation'] !== 'host-firewall-v1'
		) {
			throw new BuilderError('Project execution network has no verified isolation contract', 503)
		}
		const endpoints = z.array(z.object({ Containers: z.record(z.string(), z.object({ Name: z.string() })).nullable() })).parse(
			JSON.parse(result.output),
		)
		for (const endpoint of Object.values(endpoints[0]?.Containers ?? {})) {
			if (endpoint.Name !== this.config.forwarderContainer && endpoint.Name !== candidate.container) {
				throw new BuilderError('Unexpected endpoint on project execution network', 503)
			}
		}
		const writerIp = z.ipv4().parse(labels?.['fabrika.writer-ip'])
		return { network, writerIp }
	}
	async start(candidate: Candidate, artifact: Uint8Array, signal: AbortSignal): Promise<void> {
		const { network, writerIp } = await this.verifyNetwork(candidate, signal)
		const relative = join('runtimes', candidate.container)
		const data = join('application-data', candidate.projectId, candidate.kind)
		await mkdir(join(this.config.dataRoot, relative, 'app'), { recursive: true })
		await Bun.write(join(this.config.dataRoot, relative, 'app', 'server.js'), artifact)
		await this.directory(join(this.config.dataRoot, data))
		const result = await this.docker(
			[
				'run',
				'--detach',
				'--name',
				containerSchema.parse(candidate.container),
				...this.labels(),
				'--label',
				`fabrika.project=${candidate.projectId}`,
				'--label',
				`fabrika.environment=${candidate.kind}`,
				// Docker's atomic IPAM allocation fences delayed starts at the external writer boundary.
				'--network',
				network,
				'--ip',
				writerIp,
				...this.limits(),
				'--mount',
				`type=bind,src=${join(this.config.hostDataRoot, relative, 'app')},dst=/app,readonly`,
				'--mount',
				`type=bind,src=${join(this.config.hostDataRoot, data)},dst=/data`,
				'--workdir',
				'/app',
				CHECK_RECIPE.image,
				'bun',
				'/app/server.js',
			],
			10_000,
			signal,
		)
		if (result.exitCode !== 0) throw new BuilderError('Could not start application container', 503)
	}
	async healthy(container: string, signal: AbortSignal): Promise<boolean> {
		for (let attempt = 0; attempt < 30; attempt++) {
			const result = await this.docker(
				[
					'exec',
					containerSchema.parse(container),
					'bun',
					'-e',
					"const r = await fetch('http://127.0.0.1:3000/healthz', {signal: AbortSignal.timeout(1000), redirect: 'manual'}); process.exit(r.status === 200 ? 0 : 1)",
				],
				2_000,
				signal,
			)
			if (result.exitCode === 0) return true
			signal.throwIfAborted()
			await Bun.sleep(250)
		}
		return false
	}
	async stop(container: string): Promise<void> {
		containerSchema.parse(container)
		await this.docker(['rm', '--force', container])
		const inspect = await this.docker(['container', 'ls', '--all', '--filter', `name=^/${container}$`, '--format', '{{.Names}}'])
		if (inspect.exitCode !== 0 || inspect.output.trim() !== '') throw new BuilderError('External container stop is not confirmed', 503)
		await rm(join(this.config.dataRoot, 'runtimes', container), { recursive: true, force: true })
		await rm(join(this.config.dataRoot, 'checks', container), { recursive: true, force: true })
	}
	async containers(): Promise<string[]> {
		const result = await this.docker(
			['container', 'ls', '--all', '--filter', 'label=fabrika.builder=true', '--format', '{{.Names}}'],
			10_000,
			undefined,
			DOCKER_INVENTORY_OUTPUT_LIMIT,
		)
		if (result.exitCode !== 0) throw new BuilderError('Could not inspect execution host', 503)
		return dockerContainerNames(result.stdout)
	}
	publicOrigin(projectId: string, kind: Candidate['kind']): string {
		z.string().uuid().parse(projectId)
		return this.config.publicOriginTemplate.replace('{projectId}', projectId).replace('{environment}', kind)
	}
}
