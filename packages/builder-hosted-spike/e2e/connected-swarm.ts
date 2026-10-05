import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { containerFixture } from '../../provider-execution-swarmvm/src/__tests__/fixtures'
import { brokerRequestSchema, hash, type SwarmVmConfigInput } from '../../provider-execution-swarmvm/src/broker-protocol'
import { acquireSchema, execSchema } from '../../provider-execution-swarmvm/src/schemas'
import { connectedDocker, connectedDockerResult } from './connected-docker'

const trustedImage = 'sha256:74cf14fef8743973b78bb146c7de7c203baed19c1c45586f45df71692d59bf55'
const brokerPath = '/opt/fabrika/swarmvm-broker'
const ownedLabel = 'dev.fabrika.connected-swarm.owner'

interface PoolContainer {
	id: string
	lease: string
	volume: string
	jobs: Set<string>
	deleted: boolean
}

export class ConnectedSwarmApi {
	readonly calls: { containerId: string; action: string; jobId: string }[] = []
	readonly receipts: unknown[] = []
	readonly failures: string[] = []
	loseNextRunResponse = false
	private readonly pools = new Map<string, PoolContainer>()
	private closed = false
	private constructor(
		readonly configuration: SwarmVmConfigInput,
		private readonly directory: string,
		private readonly owner: string,
	) {}

	static async create(options: {
		recipe: SwarmVmConfigInput['recipe']
		recipeDigest: string
		imageId: string
		bunVersion: string
	}) {
		const images = z.array(z.object({ Id: z.string(), RepoDigests: z.array(z.string()) })).length(1).parse(
			JSON.parse(await connectedDocker(['image', 'inspect', options.imageId])),
		)
		if (images[0]?.Id !== options.imageId || !images[0].RepoDigests.includes(options.recipe.image)) throw new Error('Exact CHECK recipe image missing')
		if (hash(JSON.stringify(options.recipe)) !== options.recipeDigest) throw new Error('CHECK recipe digest changed')
		const version = await connectedDocker([
			'run',
			'--rm',
			'--pull=never',
			'--network=none',
			'--user=2023:2023',
			'--read-only',
			'--cap-drop=ALL',
			'--security-opt=no-new-privileges',
			'--entrypoint=/usr/local/bin/bun',
			options.imageId,
			'--version',
		])
		if (version !== options.bunVersion) throw new Error('Cached CHECK Bun version changed')
		if (await connectedDocker(['image', 'inspect', '--format', '{{.Id}}', trustedImage]) !== trustedImage) {
			throw new Error('Trusted broker image missing')
		}
		const directory = await mkdtemp('/tmp/opencode/fabrika-connected-swarm-')
		try {
			const binaryDirectory = join(directory, 'fabrika'), configDirectory = join(directory, 'config')
			await mkdir(binaryDirectory, { mode: 0o755 })
			await mkdir(configDirectory, { mode: 0o755 })
			const binary = join(binaryDirectory, 'swarmvm-broker')
			const compilation = join(directory, 'compilation')
			await mkdir(compilation, { mode: 0o755 })
			const bundled = await Bun.build({
				entrypoints: [join(import.meta.dir, '../../provider-execution-swarmvm/broker/main.ts')],
				target: 'bun',
				outdir: compilation,
			})
			if (!bundled.success) throw new Error('Actual Swarm broker bundling failed')
			const compilerName = `fabrika-connected-broker-compiler-${crypto.randomUUID()}`
			try {
				await connectedDocker([
					'create',
					'--name',
					compilerName,
					'--pull=never',
					'--network=none',
					'--entrypoint=/usr/local/bin/bun',
					trustedImage,
					'build',
					'--compile',
					'/code/main.js',
					'--outfile',
					'/code/swarmvm-broker',
				])
				await connectedDocker(['cp', compilation, `${compilerName}:/code`])
				await connectedDocker(['start', compilerName])
				if (await connectedDocker(['wait', compilerName]) !== '0') throw new Error('Actual Swarm broker compilation failed')
				await connectedDocker(['cp', `${compilerName}:/code/swarmvm-broker`, binary])
			} finally {
				if (await connectedDocker(['ps', '--all', '--filter', `name=^/${compilerName}$`, '--format', '{{.Names}}'])) {
					await connectedDocker(['rm', '--force', compilerName])
				}
			}
			if (await connectedDocker(['ps', '--all', '--filter', `name=^/${compilerName}$`, '--format', '{{.Names}}'])) {
				throw new Error('Actual Swarm broker compiler closure not proven')
			}
			await chmod(binary, 0o555)
			return new ConnectedSwarmApi(
				{
					installationId: crypto.randomUUID(),
					poolBindingReference: crypto.randomUUID(),
					apiOrigin: 'https://swarm.example.test',
					apiToken: crypto.randomUUID(),
					encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
					brokerPath,
					brokerSha256: hash(await readFile(binary)),
					brokerProtocol: 1,
					recipe: options.recipe,
					recipeDigest: options.recipeDigest,
				},
				directory,
				crypto.randomUUID(),
			)
		} catch (error) {
			await rm(directory, { recursive: true, force: true })
			throw error
		}
	}

	private async acquire() {
		const id = `fabrika-connected-swarm-${crypto.randomUUID()}`, volume = `${id}-work`
		const pool: PoolContainer = { id, volume, lease: crypto.randomUUID(), jobs: new Set(), deleted: false }
		this.pools.set(id, pool)
		await connectedDocker([
			'volume',
			'create',
			'--label',
			`${ownedLabel}=${this.owner}`,
			'--driver=local',
			'--opt=type=tmpfs',
			'--opt=device=tmpfs',
			'--opt=o=size=16m,uid=2023,gid=2023,mode=0700',
			volume,
		])
		const mounted = z.array(z.object({ Mountpoint: z.string() })).length(1).parse(JSON.parse(await connectedDocker(['volume', 'inspect', volume])))[0]
		if (!mounted) throw new Error('Broker workspace mountpoint missing')
		const configDirectory = join(this.directory, 'config', id)
		await mkdir(configDirectory, { mode: 0o755 })
		await writeFile(
			join(configDirectory, 'swarmvm-broker.json'),
			JSON.stringify({
				workRoot: '/work',
				hostWorkRoot: mounted.Mountpoint,
				dockerHost: 'unix:///var/run/docker.sock',
				recipe: this.configuration.recipe,
				recipeDigest: this.configuration.recipeDigest,
			}),
			{ mode: 0o444 },
		)
		const socket = await stat('/var/run/docker.sock')
		await connectedDocker([
			'create',
			'--name',
			id,
			'--label',
			`${ownedLabel}=${this.owner}`,
			'--pull=never',
			'--network=none',
			'--user=2023:2023',
			'--group-add',
			String(socket.gid),
			'--mount',
			`type=volume,src=${volume},dst=/work`,
			'--mount',
			'type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock',
			'--entrypoint=/bin/sleep',
			trustedImage,
			'1800',
		])
		await connectedDocker(['cp', join(this.directory, 'fabrika'), `${id}:/opt/fabrika`])
		await connectedDocker(['cp', configDirectory, `${id}:/etc/fabrika`])
		await connectedDocker(['start', id])
		await connectedDocker(['exec', '--user=0:0', id, 'chown', '-R', '0:0', '/opt/fabrika', '/etc/fabrika'])
		return pool
	}

	readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
		if (this.closed) throw new Error('External Swarm substrate closed')
		const parsed = new URL(url), headers = new Headers(init.headers)
		if (
			parsed.origin !== this.configuration.apiOrigin || headers.get('authorization') !== `Bearer ${this.configuration.apiToken}`
			|| init.redirect !== 'manual' || init.credentials !== 'omit'
		) return new Response(null, { status: 403 })
		if (parsed.pathname === '/container/acquire' && init.method === 'POST') {
			if (typeof init.body !== 'string') throw new Error('External Swarm acquire body missing')
			const request = acquireSchema.parse(JSON.parse(init.body))
			if (!request.start || !request.clean || request.leaseTtlSeconds !== 600) throw new Error('External Swarm lease contract changed')
			const pool = await this.acquire().catch(error => {
				this.failures.push(error instanceof Error ? error.message : 'External Swarm acquisition failed')
				throw error
			})
			return Response.json({ ...containerFixture, id: pool.id, lease: pool.lease })
		}
		const match = /^\/container\/([^/]+)(\/exec)?$/.exec(parsed.pathname), id = match?.[1]
		const pool = id ? this.pools.get(id) : undefined
		if (!pool || pool.deleted) {
			return Response.json({ error: { code: 'containerAction', message: '', meta: [{ metadata: { reason: ['container-not-found'] } }] } }, {
				status: 400,
			})
		}
		if (init.method === 'GET' && !match?.[2]) return Response.json({ ...containerFixture, id: pool.id })
		if (headers.get('x-swarm-lease') !== pool.lease) return new Response(null, { status: 403 })
		if (init.method === 'DELETE' && !match?.[2] && parsed.search === '?wait=true') {
			await this.deletePool(pool)
			return new Response(null, { status: 200 })
		}
		if (init.method !== 'POST' || match?.[2] !== '/exec' || typeof init.body !== 'string') return new Response(null, { status: 400 })
		const command = execSchema.parse(JSON.parse(init.body))
		if (command.command.length !== 2 || command.command[0] !== brokerPath || command.timeoutSeconds !== 600) {
			throw new Error('External broker command changed')
		}
		const encoded = command.command[1]
		if (!encoded) throw new Error('External broker payload missing')
		const request = brokerRequestSchema.parse(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')))
		pool.jobs.add(request.jobId)
		this.calls.push({ containerId: pool.id, action: request.action, jobId: request.jobId })
		const result = await connectedDockerResult(['exec', '--user=2023:2023', pool.id, brokerPath, encoded])
		if (result.exitCode !== 0) this.failures.push(`Actual broker exit ${result.exitCode}: ${result.stderr.slice(0, 2000)}`)
		if (result.stdout.trim()) this.receipts.push(JSON.parse(result.stdout))
		if (request.action === 'run' && this.loseNextRunResponse) {
			this.loseNextRunResponse = false
			throw new Error('External Swarm exec response lost after actual dispatch')
		}
		return new Response(
			[
				...(result.stdout ? [{ type: 'stdout', data: Buffer.from(result.stdout).toString('base64') }] : []),
				...(result.stderr ? [{ type: 'stderr', data: Buffer.from(result.stderr).toString('base64') }] : []),
				{ type: 'exit', exitCode: result.exitCode },
			].map(line => JSON.stringify(line)).join('\n') + '\n',
		)
	}

	private async deletePool(pool: PoolContainer) {
		for (const job of pool.jobs) {
			if (await connectedDocker(['ps', '--all', '--filter', `name=^/fabrika-swarmvm-${job}$`, '--format', '{{.Names}}'])) {
				throw new Error('Generated workload closure not proven')
			}
		}
		if (await connectedDocker(['ps', '--all', '--filter', `name=^/${pool.id}$`, '--format', '{{.Names}}'])) {
			await connectedDocker(['rm', '--force', pool.id])
		}
		if (await connectedDocker(['volume', 'ls', '--filter', `name=^${pool.volume}$`, '--format', '{{.Name}}'])) {
			await connectedDocker(['volume', 'rm', pool.volume])
		}
		pool.deleted = true
	}

	async close() {
		for (const pool of this.pools.values()) {
			if (pool.deleted) continue
			for (const job of pool.jobs) {
				const name = `fabrika-swarmvm-${job}`
				if (await connectedDocker(['ps', '--all', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'])) {
					await connectedDocker(['rm', '--force', name])
				}
			}
			await this.deletePool(pool)
		}
		await rm(this.directory, { recursive: true, force: true })
		this.closed = true
		if (await connectedDocker(['ps', '--all', '--filter', `label=${ownedLabel}=${this.owner}`, '--format', '{{.Names}}'])) {
			throw new Error('External Swarm containers remain')
		}
		if (await connectedDocker(['volume', 'ls', '--filter', `label=${ownedLabel}=${this.owner}`, '--format', '{{.Name}}'])) {
			throw new Error('External Swarm workspaces remain')
		}
	}
}
