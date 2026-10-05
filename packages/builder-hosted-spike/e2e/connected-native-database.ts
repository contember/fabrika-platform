import { mkdtemp, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'

const ownerLabel = 'dev.fabrika.connected-native.owner'
const serviceLabel = 'dev.fabrika.connected-native.postgres'
const custodyPostgresKey = 'FABRIKA_TEST_POSTGRES_URL'
const custodyStorageKey = 'FABRIKA_TEST_S3_ENDPOINT'
const imageSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const serviceSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
const labelsSchema = z.record(z.string(), z.string())
const environmentSchema = z.object({
	FABRIKA_CONNECTED_NATIVE_OWNER: z.uuid(),
	FABRIKA_CONNECTED_NATIVE_NETWORK: z.string().regex(/^fabrika-connected-native-[a-f0-9-]+$/),
	FABRIKA_CONNECTED_NATIVE_POSTGRES_IMAGE: imageSchema,
	FABRIKA_CONNECTED_NATIVE_BUN_IMAGE: imageSchema,
	FABRIKA_CONNECTED_NATIVE_REPOSITORY: z.string().refine(isAbsolute),
})

export interface ConnectedNativePostgres {
	serviceName: string
	containerName: string
	connectionString: string
}

export interface ConnectedNativeHarnessResult {
	exitCode: number
	stdout: string
	stderr: string
}

async function docker(args: string[], environment: Record<string, string> = {}, timeoutMs = 120_000): Promise<ConnectedNativeHarnessResult> {
	const child = Bun.spawn(['docker', ...args], {
		env: { ...process.env, ...environment },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		signal: AbortSignal.timeout(timeoutMs),
	})
	const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() }
}

async function checkedDocker(args: string[], environment?: Record<string, string>): Promise<string> {
	const result = await docker(args, environment)
	// Docker errors can contain environment values. Keep credentials out of diagnostics.
	if (result.exitCode !== 0) throw new Error(`Connected native infrastructure Docker ${args[0]} failed (exit ${result.exitCode})`)
	return result.stdout
}

/** Trusted test infrastructure only; never attach generated execution to this network or mount its socket. */
export class ConnectedNativeDatabaseNetwork {
	private readonly databases = new Map<string, Promise<ConnectedNativePostgres>>()
	private closed = false
	private constructor(
		readonly networkName: string,
		private readonly owner: string,
		private readonly postgresImage: string,
		private readonly bunImage: string,
		readonly repositoryRoot: string,
		private readonly ownsNetwork: boolean,
	) {}

	static async create(options: { postgresImage: string; bunImage: string; repositoryRoot?: string }) {
		const postgresImage = imageSchema.parse(options.postgresImage), bunImage = imageSchema.parse(options.bunImage)
		for (const image of [postgresImage, bunImage]) {
			if ((await checkedDocker(['image', 'inspect', '--format', '{{.Id}}', image])) !== image) {
				throw new Error('Connected native infrastructure requires the exact cached image ID')
			}
		}
		const owner = crypto.randomUUID(), networkName = `fabrika-connected-native-${owner}`
		await checkedDocker(['network', 'create', '--internal', '--label', `${ownerLabel}=${owner}`, networkName])
		return new ConnectedNativeDatabaseNetwork(
			networkName,
			owner,
			postgresImage,
			bunImage,
			resolve(options.repositoryRoot ?? join(import.meta.dir, '../../..')),
			true,
		)
	}

	static async fromEnvironment(environment = process.env) {
		const values = environmentSchema.parse(environment)
		const network = new ConnectedNativeDatabaseNetwork(
			values.FABRIKA_CONNECTED_NATIVE_NETWORK,
			values.FABRIKA_CONNECTED_NATIVE_OWNER,
			values.FABRIKA_CONNECTED_NATIVE_POSTGRES_IMAGE,
			values.FABRIKA_CONNECTED_NATIVE_BUN_IMAGE,
			values.FABRIKA_CONNECTED_NATIVE_REPOSITORY,
			false,
		)
		await network.assertOwned('network', network.networkName)
		return network
	}

	private environment() {
		return {
			FABRIKA_CONNECTED_NATIVE_OWNER: this.owner,
			FABRIKA_CONNECTED_NATIVE_NETWORK: this.networkName,
			FABRIKA_CONNECTED_NATIVE_POSTGRES_IMAGE: this.postgresImage,
			FABRIKA_CONNECTED_NATIVE_BUN_IMAGE: this.bunImage,
			FABRIKA_CONNECTED_NATIVE_REPOSITORY: this.repositoryRoot,
		}
	}

	provisionPostgres(serviceName: string): Promise<ConnectedNativePostgres> {
		serviceSchema.parse(serviceName)
		if (this.closed) throw new Error('Connected native infrastructure is closed')
		let database = this.databases.get(serviceName)
		if (!database) {
			database = this.createPostgres(serviceName)
			this.databases.set(serviceName, database)
		}
		return database
	}

	private async createPostgres(serviceName: string): Promise<ConnectedNativePostgres> {
		await this.assertOwned('network', this.networkName)
		const containerName = `${this.networkName}-pg-${serviceName}`
		const existing = await checkedDocker([
			'container',
			'ls',
			'--all',
			'--filter',
			`label=${ownerLabel}=${this.owner}`,
			'--filter',
			`label=${serviceLabel}=${serviceName}`,
			'--format',
			'{{.Names}}',
		])
		let password: string
		if (existing) {
			if (existing !== containerName) throw new Error('Connected native Postgres ownership is ambiguous')
			await this.assertOwned('container', containerName)
			if ((await checkedDocker(['inspect', '--format', '{{.Image}}', containerName])) !== this.postgresImage) {
				throw new Error('Connected native Postgres image changed')
			}
			const variables = z.array(z.string()).parse(JSON.parse(await checkedDocker(['inspect', '--format', '{{json .Config.Env}}', containerName])))
			const passwords = variables.filter(value => value.startsWith('POSTGRES_PASSWORD='))
			if (passwords.length !== 1 || !passwords[0]) throw new Error('Connected native Postgres credentials missing')
			password = passwords[0].slice('POSTGRES_PASSWORD='.length)
		} else {
			password = crypto.randomUUID()
			await checkedDocker([
				'run',
				'--detach',
				'--pull=never',
				'--name',
				containerName,
				'--label',
				`${ownerLabel}=${this.owner}`,
				'--label',
				`${serviceLabel}=${serviceName}`,
				'--network',
				this.networkName,
				'--network-alias',
				serviceName,
				'--memory=256m',
				'--cpus=1',
				'--pids-limit=128',
				'--env',
				'POSTGRES_PASSWORD',
				'--env',
				'POSTGRES_USER=fabrika',
				'--env',
				'POSTGRES_DB=fabrika',
				this.postgresImage,
			], { POSTGRES_PASSWORD: password })
		}
		for (let attempt = 0; attempt < 200; attempt++) {
			const readiness = await docker(['exec', containerName, 'pg_isready', '--host=127.0.0.1', '--port=5432', '--username=fabrika', '--dbname=fabrika'])
			if (readiness.exitCode === 0) {
				return { serviceName, containerName, connectionString: `postgresql://fabrika:${encodeURIComponent(password)}@${serviceName}:5432/fabrika` }
			}
			await Bun.sleep(50)
		}
		throw new Error('Connected native Postgres did not become ready')
	}

	async runHarness(options: { command: string[]; environment?: Record<string, string>; timeoutMs?: number }): Promise<ConnectedNativeHarnessResult> {
		if (this.closed || options.command.length === 0) throw new Error('Connected native harness cannot start')
		await this.assertOwned('network', this.networkName)
		const scratch = await mkdtemp('/tmp/opencode/fabrika-connected-native-harness-')
		const containerName = `${this.networkName}-harness-${crypto.randomUUID()}`
		const environment: Record<string, string> = { ...options.environment, ...this.environment() }
		const postgresUrl = environment[custodyPostgresKey], s3Endpoint = environment[custodyStorageKey]
		const connectCustody = postgresUrl !== undefined || s3Endpoint !== undefined
		try {
			if (postgresUrl !== undefined) {
				const url = new URL(postgresUrl)
				if (
					!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]', 'fabrika-custody-postgres'].includes(url.hostname)
				) {
					throw new Error('Connected custody requires the designated local PostgreSQL test endpoint')
				}
				url.hostname = 'fabrika-custody-postgres'
				url.port = '5432'
				environment[custodyPostgresKey] = url.toString()
			}
			if (s3Endpoint !== undefined) environment[custodyStorageKey] = 'http://fabrika-custody-storage:9000'
			if (connectCustody) await checkedDocker(['network', 'inspect', '--format', '{{.Name}}', 'fabrika-connected-test-custody'])
			await checkedDocker(
				[
					'create',
					'--pull=never',
					'--name',
					containerName,
					'--label',
					`${ownerLabel}=${this.owner}`,
					'--network',
					this.networkName,
					'--memory=2g',
					'--cpus=2',
					'--pids-limit=256',
					'--mount',
					`type=bind,source=${this.repositoryRoot},target=${this.repositoryRoot},readonly`,
					'--mount',
					`type=bind,source=${scratch},target=/tmp/opencode`,
					'--mount',
					'type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock',
					'--workdir',
					this.repositoryRoot,
					...Object.keys(environment).flatMap(key => ['--env', key]),
					'--entrypoint',
					options.command[0] ?? 'bun',
					this.bunImage,
					...options.command.slice(1),
				],
				environment,
			)
			if (connectCustody) await checkedDocker(['network', 'connect', 'fabrika-connected-test-custody', containerName])
			const result = await docker(['start', '--attach', containerName], {}, options.timeoutMs ?? 120_000)
			return await this.redactHarnessResult(result, { ...options.environment, ...environment })
		} finally {
			const exists = await checkedDocker(['container', 'ls', '--all', '--filter', `name=^/${containerName}$`, '--format', '{{.Names}}'])
			if (exists) {
				await this.assertOwned('container', containerName)
				await checkedDocker(['rm', '--force', '--volumes', containerName])
			}
			await rm(scratch, { recursive: true, force: true })
		}
	}

	private async redactHarnessResult(result: ConnectedNativeHarnessResult, environment: Record<string, string>): Promise<ConnectedNativeHarnessResult> {
		const secrets = new Set<string>()
		for (const [key, value] of Object.entries(environment)) {
			if (/SECRET|PASSWORD|TOKEN|(?:^|_)KEY(?:_|$)|POSTGRES_URL|DATABASE_URL/.test(key) && value.length > 0) secrets.add(value)
			if (/^postgres(?:ql)?:\/\//.test(value)) {
				const password = decodeURIComponent(new URL(value).password)
				if (password) secrets.add(password)
			}
		}
		const databases = await checkedDocker([
			'container',
			'ls',
			'--all',
			'--filter',
			`label=${ownerLabel}=${this.owner}`,
			'--filter',
			`label=${serviceLabel}`,
			'--format',
			'{{.ID}}',
		])
		for (const container of databases.split('\n').filter(Boolean)) {
			await this.assertOwned('container', container)
			const variables = z.array(z.string()).parse(JSON.parse(await checkedDocker(['inspect', '--format', '{{json .Config.Env}}', container])))
			for (const variable of variables) {
				if (variable.startsWith('POSTGRES_PASSWORD=')) secrets.add(variable.slice('POSTGRES_PASSWORD='.length))
			}
		}
		let { stdout, stderr } = result
		for (const secret of [...secrets].filter(Boolean).sort((left, right) => right.length - left.length)) {
			stdout = stdout.replaceAll(secret, '[private credential]')
			stderr = stderr.replaceAll(secret, '[private credential]')
		}
		return { exitCode: result.exitCode, stdout, stderr }
	}

	private async assertOwned(kind: 'network' | 'container', name: string) {
		const format = kind === 'network' ? '{{json .Labels}}' : '{{json .Config.Labels}}'
		const labels = labelsSchema.parse(JSON.parse(await checkedDocker([kind, 'inspect', '--format', format, name])))
		if (labels[ownerLabel] !== this.owner) throw new Error('Connected native infrastructure ownership changed')
	}

	async close(): Promise<void> {
		if (this.closed) return
		if (!this.ownsNetwork) throw new Error('Only the host owner can close connected native infrastructure')
		await this.assertOwned('network', this.networkName)
		const containers = await checkedDocker(['container', 'ls', '--all', '--filter', `label=${ownerLabel}=${this.owner}`, '--format', '{{.ID}}'])
		for (const container of containers.split('\n').filter(Boolean)) {
			await this.assertOwned('container', container)
			await checkedDocker(['rm', '--force', '--volumes', container])
		}
		await checkedDocker(['network', 'rm', this.networkName])
		await this.assertClosed()
		this.closed = true
	}

	async assertClosed(): Promise<void> {
		for (const kind of ['container', 'network']) {
			if (
				await checkedDocker([
					kind,
					'ls',
					...(kind === 'container' ? ['--all'] : []),
					'--filter',
					`label=${ownerLabel}=${this.owner}`,
					'--format',
					'{{.ID}}',
				])
			) {
				throw new Error('Connected native infrastructure resources remain after cleanup')
			}
		}
	}
}
