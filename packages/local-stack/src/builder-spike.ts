import { reconcileSchema } from '@fabrika/auth'
import { uuidv7 } from '@fabrika/auth-core'
import {
	BUILDER_APP_ID,
	BUILDER_ORIGIN,
	builderGates,
	builderSchema,
	PREVIEW_ORIGIN,
	RUNTIME_APP_ID,
	runtimeGates,
	runtimeSchema,
	STAGING_ORIGIN,
} from '@fabrika/builder-hosted-spike/schema'
import { buildCaddyConfig } from '@fabrika/proxy'
import type { ProxyManifest } from '@fabrika/proxy-contract'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseServerConfiguration } from '../../builder-hosted-spike/src/consumer/config'
import { sha256 } from '../../builder-hosted-spike/src/persistence/contracts'
import { type DockerProcessRunner, processResultSchema, runDockerProcess } from '../../provider-execution-docker/src/process'
import type { DockerExecutionConfig } from '../../provider-execution-docker/src/schemas'
import { registerLocalApps } from './app-registration'
import { ensureMachineKey, readStateEnv } from './machine-key'
import { COMPOSE_FILE, localPlatformProxyManifest, prepareLocalSecrets, REPO_ROOT, STATE_DIR } from './prepare'

const PROJECT = 'fabrika-builder-spike'
const overlay = resolve(import.meta.dir, '../compose.builder.yaml')

function composeArguments(directory = STATE_DIR): string[] {
	const builderEnv = resolve(directory, 'builder.env')
	return [
		'docker',
		'compose',
		'--project-name',
		PROJECT,
		...(existsSync(builderEnv) ? ['--env-file', builderEnv] : []),
		'--file',
		COMPOSE_FILE,
		...(existsSync(builderEnv) ? ['--file', overlay] : []),
	]
}

async function compose(args: string[]): Promise<void> {
	const child = Bun.spawn([...composeArguments(), ...args], {
		cwd: REPO_ROOT,
		stdout: 'inherit',
		stderr: 'inherit',
		stdin: 'ignore',
		env: {
			...process.env,
			FABRIKA_BUILDER_HOST_DATA_ROOT: requiredSetting(STATE_DIR, 'builder.env', 'FABRIKA_BUILDER_HOST_DATA_ROOT'),
			FABRIKA_BUILDER_DATA_ROOT: requiredSetting(STATE_DIR, 'builder.env', 'FABRIKA_BUILDER_DATA_ROOT'),
		},
	})
	if (await child.exited !== 0) throw new Error('Builder spike Docker composition failed.')
}

function requiredSetting(directory: string, file: string, key: string): string {
	const value = readStateEnv(resolve(directory, file), key)
	if (!value) throw new Error(`Local ${file} is missing ${key}.`)
	return value
}

function builderEnvironment(original: string): Record<string, string> {
	const values: Record<string, string> = {}
	for (const line of original.split(/\r?\n/)) {
		if (!line || line.startsWith('#')) continue
		const separator = line.indexOf('=')
		const key = line.slice(0, separator)
		if (separator < 1 || values[key] !== undefined) throw new Error('Local builder.env contains an invalid or duplicate entry.')
		values[key] = line.slice(separator + 1)
	}
	return values
}

type LocalBuilderConfiguration = Omit<ReturnType<typeof parseServerConfiguration>, 'execution'> & { execution: DockerExecutionConfig }

function parseLocalBuilderConfiguration(settings: unknown): LocalBuilderConfiguration {
	const parsed = parseServerConfiguration(settings)
	if (parsed.executionConfiguration.provider !== 'docker-execution') {
		throw new Error('This local setup requires Docker execution.')
	}
	const execution = parsed.executionConfiguration.config
	if (execution.dataRoot !== parsed.env.FABRIKA_BUILDER_DATA_ROOT || execution.hostDataRoot !== parsed.env.FABRIKA_BUILDER_HOST_DATA_ROOT) {
		throw new Error('Local Docker execution roots must match the Compose mount.')
	}
	return { ...parsed, execution }
}

export async function prepareBuilderSettings(
	directory = STATE_DIR,
	hostDataRoot = resolve(directory, 'builder-checks'),
): Promise<LocalBuilderConfiguration> {
	const path = resolve(directory, 'builder.env')
	const original = existsSync(path) ? readFileSync(path, 'utf8') : ''
	const existing = builderEnvironment(original)
	const password = requiredSetting(directory, 'platform-db.env', 'POSTGRES_PASSWORD')
	const { FABRIKA_BUILDER_INSTALLATION_ID, FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE } = existing
	const installationId = FABRIKA_BUILDER_INSTALLATION_ID ?? uuidv7()
	const presetReference = FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE ?? uuidv7()
	const defaults = {
		FABRIKA_BUILDER_BINDINGS: JSON.stringify([{
			id: presetReference,
			organizationId: 'local-builder-fixture',
			repository: { owner: 'contember', name: 'fabrika-platform', baseBranch: 'main', connectionId: 'local-fixture-not-connected' },
			application: { appId: 'local-builder-fixture', environment: 'staging' },
			sourceBindingId: 'local-fixture-not-connected',
			executionTarget: { provider: 'docker-execution', version: 1, payload: { operatorPresetReference: presetReference } },
			dataRegistrationId: 'local-fixture-not-provisioned',
			dataConstraintsDigest: sha256('Local metadata fixture; application data is not provisioned.'),
		}]),
		FABRIKA_BUILDER_DATABASE_URL: `postgres://postgres:${encodeURIComponent(password)}@platform-db:5432/builder`,
		FABRIKA_BUILDER_S3_BUCKET: 'run-logs',
		FABRIKA_BUILDER_S3_ENDPOINT: 'http://object-storage:9000',
		FABRIKA_BUILDER_S3_REGION: 'us-east-1',
		FABRIKA_BUILDER_S3_ACCESS_KEY_ID: requiredSetting(directory, 'control.env', 'FABRIKA_CONTROL_RUN_LOGS_ACCESS_KEY_ID'),
		FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY: requiredSetting(directory, 'control.env', 'FABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY'),
		FABRIKA_BUILDER_INSTALLATION_ID: installationId,
		FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE: presetReference,
		FABRIKA_BUILDER_DOCKER_HOST: 'unix:///var/run/docker.sock',
		FABRIKA_BUILDER_DATA_ROOT: '/workspace/packages/local-stack/.state/builder-checks',
		FABRIKA_BUILDER_HOST_DATA_ROOT: hostDataRoot,
		FABRIKA_BUILDER_UID: String(process.getuid?.() || 1000),
		FABRIKA_BUILDER_GID: String(process.getgid?.() || 1000),
		FABRIKA_BUILDER_ORIGIN: BUILDER_ORIGIN,
		FABRIKA_BUILDER_PREVIEW_ORIGIN: PREVIEW_ORIGIN,
		FABRIKA_BUILDER_STAGING_ORIGIN: STAGING_ORIGIN,
		FABRIKA_IAM_ISSUER: 'http://iam.fabrika.localhost:18080',
		FABRIKA_IAM_RPC_ORIGIN: 'http://iam:18080',
		FABRIKA_IAM_RPC_KEY: requiredSetting(directory, 'iam.env', 'FABRIKA_IAM_RPC_KEY'),
	}
	const settings = { ...defaults, ...existing }
	const parsed = parseLocalBuilderConfiguration(settings)
	if (parsed.env.FABRIKA_IAM_RPC_KEY !== defaults.FABRIKA_IAM_RPC_KEY) throw new Error('Builder and local IAM RPC credentials do not match.')
	if (
		parsed.execution.dockerHost !== defaults.FABRIKA_BUILDER_DOCKER_HOST
		|| parsed.env.FABRIKA_BUILDER_ORIGIN !== defaults.FABRIKA_BUILDER_ORIGIN
		|| parsed.env.FABRIKA_BUILDER_PREVIEW_ORIGIN !== defaults.FABRIKA_BUILDER_PREVIEW_ORIGIN
		|| parsed.env.FABRIKA_BUILDER_STAGING_ORIGIN !== defaults.FABRIKA_BUILDER_STAGING_ORIGIN
		|| parsed.env.FABRIKA_IAM_ISSUER !== defaults.FABRIKA_IAM_ISSUER
		|| parsed.env.FABRIKA_IAM_RPC_ORIGIN !== defaults.FABRIKA_IAM_RPC_ORIGIN
	) throw new Error('This local setup requires its literal Docker socket, IAM address and registered public origins.')
	const database = new URL(parsed.env.FABRIKA_BUILDER_DATABASE_URL)
	if (database.hostname !== 'platform-db' || database.pathname !== '/builder' || database.port !== '5432') {
		throw new Error('This local setup requires the separate builder database on platform-db:5432.')
	}
	if (parsed.env.FABRIKA_BUILDER_S3_BUCKET !== 'run-logs' || parsed.env.FABRIKA_BUILDER_S3_ENDPOINT !== defaults.FABRIKA_BUILDER_S3_ENDPOINT) {
		throw new Error('This local setup requires the existing run-logs bucket on object-storage:9000.')
	}
	if (
		parsed.env.FABRIKA_BUILDER_S3_ACCESS_KEY_ID !== defaults.FABRIKA_BUILDER_S3_ACCESS_KEY_ID
		|| parsed.env.FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY !== defaults.FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY
	) {
		throw new Error('Builder storage credentials must match the local bucket-scoped Control credentials.')
	}
	const additions = Object.entries(defaults).filter(([key]) => existing[key] === undefined).map(([key, value]) => `${key}=${value}`)
	if (additions.length) {
		await Bun.write(path, `${original}${original && !original.endsWith('\n') ? '\n' : ''}${additions.join('\n')}\n`, { mode: 0o600 })
	}
	chmodSync(path, 0o600)
	return parsed
}

async function prepare(): Promise<void> {
	await prepareLocalSecrets()
	const config = await prepareBuilderSettings()
	mkdirSync(config.execution.hostDataRoot, { recursive: true, mode: 0o700 })
	const manifest: ProxyManifest = {
		apps: [
			...localPlatformProxyManifest().apps,
			{
				id: BUILDER_APP_ID,
				hosts: [new URL(BUILDER_ORIGIN).hostname],
				upstream: 'builder:3000',
				gates: builderGates,
				scheme: 'http',
				oauthResources: [{
					resource: `${BUILDER_ORIGIN}/mcp`,
					resourceMetadata: `${BUILDER_ORIGIN}/.well-known/oauth-protected-resource/mcp`,
					authorizationServers: [config.env.FABRIKA_IAM_ISSUER],
					scopesSupported: ['builder'],
				}],
			},
			{
				id: RUNTIME_APP_ID,
				hosts: [new URL(PREVIEW_ORIGIN).hostname, new URL(STAGING_ORIGIN).hostname],
				upstream: 'builder:3000',
				gates: runtimeGates,
				scheme: 'http',
			},
		],
	}
	await Bun.write(resolve(STATE_DIR, 'platform-proxy.manifest.json'), JSON.stringify(manifest))
	await Bun.write(
		resolve(STATE_DIR, 'platform-caddy.json'),
		JSON.stringify(buildCaddyConfig(manifest, {
			authUpstream: '127.0.0.1:9000',
			listen: [':18080'],
			healthListen: [':19080'],
		})),
	)
}

async function ensureBuilderDatabase(): Promise<void> {
	const child = Bun.spawn([
		'docker',
		'compose',
		'--project-name',
		PROJECT,
		'--env-file',
		resolve(STATE_DIR, 'builder.env'),
		'--file',
		COMPOSE_FILE,
		'--file',
		overlay,
		'exec',
		'-T',
		'platform-db',
		'psql',
		'-U',
		'postgres',
		'-d',
		'postgres',
		'--set',
		'ON_ERROR_STOP=1',
	], {
		cwd: REPO_ROOT,
		stdin: 'pipe',
		stdout: 'ignore',
		stderr: 'ignore',
	})
	child.stdin.write("SELECT 'CREATE DATABASE builder' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'builder');\n\\gexec\n")
	child.stdin.end()
	if (await child.exited !== 0) throw new Error('Could not prepare the separate local builder database.')
}

async function register(): Promise<void> {
	await registerLocalApps()
	const adminKey = readStateEnv(resolve(STATE_DIR, 'iam.env'), 'FABRIKA_IAM_PROVISIONING_KEY')
	if (!adminKey) throw new Error('Local IAM provisioning credential is missing.')
	await reconcileSchema({
		url: 'http://iam.fabrika.localhost:18080',
		app: BUILDER_APP_ID,
		schema: builderSchema,
		returnOrigins: [BUILDER_ORIGIN],
		adminKey,
	})
	await reconcileSchema({
		url: 'http://iam.fabrika.localhost:18080',
		app: RUNTIME_APP_ID,
		schema: runtimeSchema,
		returnOrigins: [PREVIEW_ORIGIN, STAGING_ORIGIN],
		adminKey,
	})
	if (!readStateEnv(resolve(STATE_DIR, 'machine.env'), 'FABRIKA_LOCAL_MACHINE_KEY')) await ensureMachineKey()
	chmodSync(resolve(STATE_DIR, 'machine.env'), 0o600)
}

async function cleanupCommand(argv: string[], runner: DockerProcessRunner, timeoutMs = 30_000): Promise<string> {
	try {
		const { PATH, HOME } = process.env
		const result = processResultSchema.parse(
			await runner({
				argv,
				env: { PATH: PATH ?? '/usr/bin:/bin', HOME: HOME ?? '/var/empty' },
				timeoutMs,
				signal: AbortSignal.timeout(timeoutMs),
			}),
		)
		if (result.exitCode !== 0 || result.stdout.overflow || result.stderr.overflow) throw new Error('Unconfirmed cleanup command')
		return result.stdout.text
	} catch {
		throw new Error('Local builder cleanup is unconfirmed; retain durable execution state for recovery.')
	}
}

async function workspaceIds(dockerHost: string, filters: readonly string[], runner: DockerProcessRunner): Promise<string[]> {
	const output = await cleanupCommand(['docker', '--host', dockerHost, 'ps', '-aq', ...filters.flatMap((filter) => ['--filter', filter])], runner)
	const ids = output.trim().split(/\s+/).filter(Boolean)
	if (ids.some((id) => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error('Local builder cleanup received invalid container identities.')
	return ids
}

async function removeWorkspaces(dockerHost: string, filters: readonly (readonly string[])[], runner: DockerProcessRunner): Promise<void> {
	const ids = new Set<string>()
	for (const group of filters) {
		for (const id of await workspaceIds(dockerHost, group, runner)) ids.add(id)
	}
	if (ids.size) await cleanupCommand(['docker', '--host', dockerHost, 'rm', '--force', ...ids], runner)
}

export async function stopExecutionWorkspaces(config: DockerExecutionConfig, runner: DockerProcessRunner = runDockerProcess): Promise<void> {
	await removeWorkspaces(config.dockerHost, [[
		'label=fabrika.execution.provider=docker-execution',
		`label=fabrika.execution.installation=${config.installationId}`,
	]], runner)
}

export async function downBuilder(options: { directory?: string; removeVolumes?: boolean; runner?: DockerProcessRunner } = {}): Promise<void> {
	const directory = options.directory ?? STATE_DIR
	const runner = options.runner ?? runDockerProcess
	const path = resolve(directory, 'builder.env')
	let config: DockerExecutionConfig | null = null
	if (existsSync(path)) {
		try {
			config = parseLocalBuilderConfiguration(builderEnvironment(readFileSync(path, 'utf8'))).execution
		} catch {
			throw new Error('Local builder.env is invalid; cleanup requires its existing execution identity.')
		}
	}
	const dockerHost = config?.dockerHost ?? 'unix:///var/run/docker.sock'
	const composeCommand = ['docker', '--host', dockerHost, ...composeArguments(directory).slice(1)]
	if (config) {
		await cleanupCommand([...composeCommand, 'stop', '--timeout', '3660', 'builder'], runner, 3_720_000)
	} else {
		const builders = await workspaceIds(dockerHost, [
			`label=com.docker.compose.project=${PROJECT}`,
			'label=com.docker.compose.service=builder',
		], runner)
		if (builders.length) await cleanupCommand(['docker', '--host', dockerHost, 'stop', '--time', '3660', ...builders], runner, 3_720_000)
	}
	try {
		await removeWorkspaces(dockerHost, [['label=fabrika.builder-spike=true'], ['label=fabrika.builder=true']], runner)
		// Operator removal never proves closure of an earlier daemon request or changes durable execution records.
		if (config) await stopExecutionWorkspaces(config, runner)
	} finally {
		await cleanupCommand([...composeCommand, 'down', '--remove-orphans', ...(options.removeVolumes ? ['--volumes'] : [])], runner)
	}
}

async function main(): Promise<void> {
	const command = Bun.argv[2]
	if (command === 'up') {
		await prepare()
		await compose(['up', '--detach', '--wait', 'platform-db', 'object-storage', 'iam'])
		await ensureBuilderDatabase()
		await compose(['up', '--detach', '--no-deps', '--build', '--wait', 'builder'])
		await compose(['up', '--detach', '--no-deps', '--wait', 'platform-proxy-auth', 'platform-proxy'])
		await register()
		console.info(`Builder ready: ${BUILDER_ORIGIN}`)
	} else if (command === 'down') {
		await downBuilder({ removeVolumes: Bun.argv.includes('--volumes') })
	} else if (command === 'status') {
		await compose(['ps'])
	} else {
		throw new Error('usage: bun src/builder-spike.ts <up|down|status> [--volumes (down only)]')
	}
}

if (import.meta.main) {
	void main().catch(() => {
		console.error('Builder spike command failed; check local configuration and service readiness.')
		process.exitCode = 1
	})
}
