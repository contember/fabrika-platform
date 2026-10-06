import { uuidv7 } from '@fabrika/auth-core'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { testBinding } from '../../../builder-hosted-spike/src/consumer/test-harness'
import { CHECK_RECIPE, RECIPE_DIGEST } from '../../../builder-hosted-spike/src/persistence/contracts'
import { type DockerProcessRequest, type DockerProcessRunner, runDockerProcess } from '../../../provider-execution-docker/src/process'
import { providerConfig } from '../../../provider-execution-swarmvm/broker/fixtures'
import { downBuilder, prepareBuilderSettings, stopExecutionWorkspaces } from '../builder-spike'

let directory: string

beforeEach(async () => {
	directory = mkdtempSync('/tmp/opencode/builder-setup-')
	await Bun.write(resolve(directory, 'platform-db.env'), 'POSTGRES_PASSWORD=existing-db-secret\n')
	await Bun.write(
		resolve(directory, 'control.env'),
		'FABRIKA_CONTROL_RUN_LOGS_ACCESS_KEY_ID=existing-key\nFABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY=existing-secret\n',
	)
	await Bun.write(resolve(directory, 'iam.env'), 'FABRIKA_IAM_RPC_KEY=existing-rpc-key\n')
	await Bun.write(resolve(directory, 'machine.env'), 'FABRIKA_LOCAL_MACHINE_KEY=existing-machine-key\n')
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

test('builder preparation adds complete async settings and preserves legacy state and stable identities', async () => {
	const original = '# Existing operator settings\nFABRIKA_IAM_RPC_KEY=existing-rpc-key\nOPERATOR_NOTE=preserve-me\n'
	await Bun.write(resolve(directory, 'builder.env'), original)
	await Bun.write(resolve(directory, 'builder.sqlite'), 'historical-state-must-not-be-converted')
	const immutable = ['platform-db.env', 'control.env', 'iam.env', 'machine.env', 'builder.sqlite']
	const before = immutable.map((name) => readFileSync(resolve(directory, name), 'utf8'))
	const first = await prepareBuilderSettings(directory)
	const content = readFileSync(resolve(directory, 'builder.env'), 'utf8')
	expect(content.startsWith(original)).toBe(true)
	expect(first.env.FABRIKA_BUILDER_DATABASE_URL).toBe('postgres://postgres:existing-db-secret@platform-db:5432/builder')
	expect(first.env.FABRIKA_BUILDER_S3_BUCKET).toBe('run-logs')
	expect(first.env.FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY).toBe('existing-secret')
	expect(first.execution.hostDataRoot).toBe(resolve(directory, 'builder-checks'))
	expect(first.execution.dataRoot).toBe('/workspace/packages/local-stack/.state/builder-checks')
	expect(first.execution.dockerHost).toBe('unix:///var/run/docker.sock')
	expect(first.execution.uid).toBeGreaterThan(0)
	expect(first.execution.gid).toBeGreaterThan(0)
	expect(first.env.FABRIKA_BUILDER_BINDINGS).toHaveLength(1)
	expect(first.env.FABRIKA_BUILDER_BINDINGS[0]).toMatchObject({
		id: first.execution.operatorPresetReference,
		repository: { owner: 'contember', name: 'fabrika-platform', connectionId: 'local-fixture-not-connected' },
		executionTarget: { provider: 'docker-execution', version: 1, payload: { operatorPresetReference: first.execution.operatorPresetReference } },
		dataRegistrationId: 'local-fixture-not-provisioned',
	})
	expect(statSync(resolve(directory, 'builder.env')).mode & 0o777).toBe(0o600)
	expect(await prepareBuilderSettings(directory)).toEqual(first)
	expect(readFileSync(resolve(directory, 'builder.env'), 'utf8')).toBe(content)
	expect(immutable.map((name) => readFileSync(resolve(directory, name), 'utf8'))).toEqual(before)
})

test('builder preparation preserves explicit operator bindings rather than replacing them with the local fixture', async () => {
	const operatorPresetReference = uuidv7()
	const binding = {
		...testBinding('operator-application'),
		executionTarget: { provider: 'docker-execution', version: 1, payload: { operatorPresetReference } },
	}
	const original = `FABRIKA_BUILDER_BINDINGS=${JSON.stringify([binding])}\n`
		+ `FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE=${operatorPresetReference}\n`
	await Bun.write(resolve(directory, 'builder.env'), original)
	const config = await prepareBuilderSettings(directory)
	expect(config.env.FABRIKA_BUILDER_BINDINGS).toEqual([binding])
	expect(readFileSync(resolve(directory, 'builder.env'), 'utf8').startsWith(original)).toBe(true)
	expect(await prepareBuilderSettings(directory)).toEqual(config)
})

test('invalid operator settings fail without replacing their file or rotating backing credentials', async () => {
	for (
		const setting of [
			'FABRIKA_BUILDER_UID=0',
			'FABRIKA_BUILDER_INSTALLATION_ID=not-a-uuid',
			'FABRIKA_IAM_RPC_KEY=different-rpc-key',
			'FABRIKA_BUILDER_S3_BUCKET=unknown-bucket',
			'FABRIKA_BUILDER_DOCKER_HOST=unix:///unmounted/docker.sock',
			'FABRIKA_BUILDER_ORIGIN=http://unregistered.localhost:18080',
			'FABRIKA_BUILDER_BINDINGS={"arbitrary":"target"}',
		]
	) {
		await Bun.write(resolve(directory, 'builder.env'), `${setting}\n`)
		await expect(prepareBuilderSettings(directory)).rejects.toThrow()
		expect(readFileSync(resolve(directory, 'builder.env'), 'utf8')).toBe(`${setting}\n`)
	}
})

test('the Docker-only local composition rejects valid Swarm settings before writing or cleaning up', async () => {
	const binding = {
		...testBinding('operator-application'),
		executionTarget: {
			provider: 'swarmvm-execution',
			version: 1,
			payload: { poolBindingReference: providerConfig.poolBindingReference },
		},
	}
	const configuration = {
		provider: 'swarmvm-execution',
		config: {
			...providerConfig,
			encryptionKey: Buffer.from(providerConfig.encryptionKey).toString('base64'),
			recipe: CHECK_RECIPE,
			recipeDigest: RECIPE_DIGEST,
		},
	}
	const original = `FABRIKA_BUILDER_INSTALLATION_ID=${providerConfig.installationId}\n`
		+ `FABRIKA_BUILDER_BINDINGS=${JSON.stringify([binding])}\n`
		+ `FABRIKA_BUILDER_EXECUTION_CONFIG=${JSON.stringify(configuration)}\n`
	const path = resolve(directory, 'builder.env')
	await Bun.write(path, original)
	await expect(prepareBuilderSettings(directory)).rejects.toThrow('This local setup requires Docker execution.')
	expect(readFileSync(path, 'utf8')).toBe(original)
	const docker = dockerFixture([])
	await expect(downBuilder({ directory, runner: docker.runner })).rejects.toThrow('existing execution identity')
	expect(docker.commands).toEqual([])
})

test('explicit Docker execution must use the same roots as the Compose mount', async () => {
	const parsed = await prepareBuilderSettings(directory)
	const path = resolve(directory, 'builder.env')
	const original = readFileSync(path, 'utf8')
	const configured = (config: typeof parsed.execution) =>
		original
		+ `FABRIKA_BUILDER_EXECUTION_CONFIG=${JSON.stringify({ provider: 'docker-execution', config })}\n`
	await Bun.write(path, configured(parsed.execution))
	expect((await prepareBuilderSettings(directory)).execution).toEqual(parsed.execution)
	for (
		const changed of [
			{ ...parsed.execution, dataRoot: '/workspace/packages/local-stack/.state/other-checks' },
			{ ...parsed.execution, hostDataRoot: resolve(directory, 'other-checks') },
		]
	) {
		const settings = configured(changed)
		await Bun.write(path, settings)
		await expect(prepareBuilderSettings(directory)).rejects.toThrow('roots must match the Compose mount')
		expect(readFileSync(path, 'utf8')).toBe(settings)
		const docker = dockerFixture([])
		await expect(downBuilder({ directory, runner: docker.runner })).rejects.toThrow('existing execution identity')
		expect(docker.commands).toEqual([])
	}
})

test('builder composition waits for real SQL/S3 services and keeps the Docker socket out of generated code', async () => {
	const compose = Bun.YAML.parse(await Bun.file(resolve(import.meta.dir, '../../compose.builder.yaml')).text())
	expect(compose).toMatchObject({
		services: {
			builder: {
				env_file: '.state/builder.env',
				networks: ['platform'],
				cap_drop: ['ALL'],
				security_opt: ['no-new-privileges:true'],
				volumes: expect.arrayContaining(['../..:/workspace:ro', '/var/run/docker.sock:/var/run/docker.sock']),
				depends_on: {
					'platform-db': { condition: 'service_healthy' },
					'object-storage': { condition: 'service_healthy' },
					iam: { condition: 'service_healthy' },
				},
			},
		},
	})
	expect(JSON.stringify(compose)).not.toContain('FABRIKA_BUILDER_RUNTIME_NETWORK')
})

interface Container {
	id: string
	labels: Record<string, string>
}

function dockerFixture(containers: Container[], beforeCommand: (request: DockerProcessRequest) => Promise<void> = async () => {}) {
	const remaining = new Map(containers.map((container) => [container.id, container]))
	const commands: (readonly string[])[] = []
	const runner: DockerProcessRunner = async (request) => {
		commands.push(request.argv)
		await beforeCommand(request)
		let text = ''
		if (request.argv.includes('ps')) {
			const filters = request.argv.flatMap((arg, index) => arg === '--filter' ? [request.argv[index + 1] ?? ''] : [])
			const selected = [...remaining.values()].filter((container) =>
				filters.every((filter) => {
					const separator = filter.indexOf('=')
					const coordinate = filter.slice(separator + 1)
					const valueSeparator = coordinate.indexOf('=')
					return filter.slice(0, separator) === 'label'
						&& container.labels[coordinate.slice(0, valueSeparator)] === coordinate.slice(valueSeparator + 1)
				})
			)
			text = selected.map((container) => container.id).join('\n')
		}
		const removing = request.argv.indexOf('rm')
		if (removing !== -1) { for (const id of request.argv.slice(removing + 2)) remaining.delete(id) }
		return { exitCode: 0, stdout: { text, overflow: false }, stderr: { text: '', overflow: false } }
	}
	return { runner, remaining, commands }
}

test('down waits for builder shutdown before preserving foreign execution installations and providers', async () => {
	const config = await prepareBuilderSettings(directory)
	const original = readFileSync(resolve(directory, 'builder.env'), 'utf8')
	const id = config.execution.installationId
	let release = () => {}
	const shutdown = new Promise<void>((resolve) => {
		release = resolve
	})
	let admitted = () => {}
	const stopping = new Promise<void>((resolve) => {
		admitted = resolve
	})
	const docker = dockerFixture([
		{ id: 'aaaaaaaaaaaa', labels: { 'fabrika.execution.provider': 'docker-execution', 'fabrika.execution.installation': id } },
		{ id: 'bbbbbbbbbbbb', labels: { 'fabrika.execution.provider': 'docker-execution', 'fabrika.execution.installation': uuidv7() } },
		{ id: 'cccccccccccc', labels: { 'fabrika.execution.provider': 'other-provider', 'fabrika.execution.installation': id } },
		{ id: 'dddddddddddd', labels: { 'fabrika.builder-spike': 'true' } },
		{ id: 'eeeeeeeeeeee', labels: { 'fabrika.builder': 'true' } },
	], async (request) => {
		if (request.argv.includes('compose') && request.argv.includes('stop')) {
			admitted()
			await shutdown
		}
	})
	const pending = downBuilder({ directory, runner: docker.runner })
	await stopping
	expect(docker.commands.length).toBe(1)
	expect(docker.remaining.size).toBe(5)
	release()
	await pending
	expect([...docker.remaining.keys()]).toEqual(['bbbbbbbbbbbb', 'cccccccccccc'])
	expect(docker.commands.at(-1)).toContain('down')
	expect(readFileSync(resolve(directory, 'builder.env'), 'utf8')).toBe(original)
})

test('missing builder settings permit only historical cleanup and never generate an execution identity', async () => {
	const docker = dockerFixture([
		{ id: 'aaaaaaaaaaaa', labels: { 'fabrika.execution.provider': 'docker-execution', 'fabrika.execution.installation': uuidv7() } },
		{ id: 'bbbbbbbbbbbb', labels: { 'fabrika.builder': 'true' } },
		{ id: 'cccccccccccc', labels: { 'com.docker.compose.project': 'fabrika-builder-spike', 'com.docker.compose.service': 'builder' } },
	])
	await downBuilder({ directory, runner: docker.runner })
	expect(docker.remaining.has('aaaaaaaaaaaa')).toBe(true)
	expect(docker.remaining.has('bbbbbbbbbbbb')).toBe(false)
	expect(docker.commands.find((command) => command.includes('stop'))).toContain('cccccccccccc')
	expect(docker.commands.some((command) => command.some((arg) => arg.includes('fabrika.execution.')))).toBe(false)
	expect(await Bun.file(resolve(directory, 'builder.env')).exists()).toBe(false)
})

test('invalid persisted installation refuses every cleanup command', async () => {
	await prepareBuilderSettings(directory)
	const path = resolve(directory, 'builder.env')
	await Bun.write(path, readFileSync(path, 'utf8').replace(/^FABRIKA_BUILDER_INSTALLATION_ID=.+$/m, 'FABRIKA_BUILDER_INSTALLATION_ID=${installation}'))
	const docker = dockerFixture([])
	await expect(downBuilder({ directory, runner: docker.runner })).rejects.toThrow('existing execution identity')
	expect(docker.commands).toEqual([])
})

test('an unconfirmed builder stop prevents workspace deletion', async () => {
	await prepareBuilderSettings(directory)
	const docker = dockerFixture([], async () => {
		throw new Error('private-error-sentinel')
	})
	await expect(downBuilder({ directory, runner: docker.runner })).rejects.toThrow('cleanup is unconfirmed')
	expect(docker.commands.length).toBe(1)
	expect(docker.commands[0]).toContain('stop')
})

test('truncated Docker inventory is unconfirmed cleanup and cannot authorize deletion', async () => {
	const config = await prepareBuilderSettings(directory)
	const commands: (readonly string[])[] = []
	const runner: DockerProcessRunner = async (request) => {
		commands.push(request.argv)
		return { exitCode: 0, stdout: { text: 'aaaaaaaaaaaa', overflow: true }, stderr: { text: '', overflow: false } }
	}
	await expect(stopExecutionWorkspaces(config.execution, runner)).rejects.toThrow('cleanup is unconfirmed')
	expect(commands.length).toBe(1)
	expect(commands.some((command) => command.includes('rm'))).toBe(false)
})

const { FABRIKA_BUILDER_LIFECYCLE_WITNESS } = process.env
const liveEnabled = FABRIKA_BUILDER_LIFECYCLE_WITNESS === '1'

async function liveDocker(argv: string[]) {
	const { PATH, HOME } = process.env
	return runDockerProcess({
		argv: ['docker', '--host', 'unix:///var/run/docker.sock', ...argv],
		env: { PATH: PATH ?? '/usr/bin:/bin', HOME: HOME ?? '/var/empty' },
		timeoutMs: 30_000,
		signal: AbortSignal.timeout(30_000),
	})
}

const imageAvailable = liveEnabled && (await liveDocker(['image', 'inspect', CHECK_RECIPE.image]).catch(() => null))?.exitCode === 0
const witnessContainers: string[] = []

afterEach(async () => {
	let failed = false
	for (const id of witnessContainers.splice(0)) {
		try {
			if ((await liveDocker(['container', 'inspect', id])).exitCode === 0) {
				const removed = await liveDocker(['rm', '--force', id])
				if (removed.exitCode !== 0) failed = true
			}
		} catch {
			failed = true
		}
	}
	if (failed) throw new Error('Disposable lifecycle witness cleanup failed.')
})

test.skipIf(!imageAvailable)('real Docker cleanup removes only this installation and provider, regardless of container names', async () => {
	const config = await prepareBuilderSettings(directory)
	for (
		const coordinate of [
			{ provider: 'docker-execution', installation: config.execution.installationId },
			{ provider: 'docker-execution', installation: uuidv7() },
			{ provider: 'other-provider', installation: config.execution.installationId },
		]
	) {
		const result = await liveDocker([
			'run',
			'--detach',
			'--pull',
			'never',
			'--network',
			'none',
			'--user',
			'1000:1000',
			'--read-only',
			'--cap-drop',
			'ALL',
			'--security-opt',
			'no-new-privileges',
			'--memory',
			'32m',
			'--cpus',
			'0.1',
			'--pids-limit',
			'8',
			'--name',
			`fabrika-exec-${config.execution.installationId}-${uuidv7()}`,
			'--label',
			`fabrika.execution.provider=${coordinate.provider}`,
			'--label',
			`fabrika.execution.installation=${coordinate.installation}`,
			CHECK_RECIPE.image,
			'sleep',
			'300',
		])
		const id = result.stdout.text.trim()
		if (result.exitCode !== 0 || result.stdout.overflow || !/^[a-f0-9]{64}$/.test(id)) {
			throw new Error('Disposable lifecycle witness container creation failed.')
		}
		witnessContainers.push(id)
	}
	await stopExecutionWorkspaces(config.execution)
	for (const [index, id] of witnessContainers.entries()) {
		const exists = await liveDocker(['container', 'inspect', id])
		expect(exists.exitCode === 0).toBe(index !== 0)
	}
}, 60_000)
