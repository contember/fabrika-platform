import { reconcileSchema } from '@fabrika/auth'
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
import { resolve } from 'node:path'
import { registerLocalApps } from './app-registration'
import { ensureMachineKey, readStateEnv } from './machine-key'
import { COMPOSE_FILE, localPlatformProxyManifest, prepareLocalStack, REPO_ROOT, STATE_DIR } from './prepare'

const PROJECT = 'fabrika-builder-spike'
const overlay = resolve(import.meta.dir, '../compose.builder.yaml')

async function compose(args: string[]): Promise<void> {
	const child = Bun.spawn(['docker', 'compose', '--project-name', PROJECT, '--file', COMPOSE_FILE, '--file', overlay, ...args], {
		cwd: REPO_ROOT,
		stdout: 'inherit',
		stderr: 'inherit',
		stdin: 'ignore',
		env: {
			...process.env,
			FABRIKA_BUILDER_HOST_DATA_ROOT: resolve(STATE_DIR, 'builder'),
			FABRIKA_BUILDER_UID: String(process.getuid?.() ?? 1000),
			FABRIKA_BUILDER_GID: String(process.getgid?.() ?? 1000),
		},
	})
	if (await child.exited !== 0) throw new Error('Builder spike Docker composition failed.')
}

async function prepare(): Promise<void> {
	await prepareLocalStack()
	const rpcKey = readStateEnv(resolve(STATE_DIR, 'iam.env'), 'FABRIKA_IAM_RPC_KEY')
	if (!rpcKey) throw new Error('Local IAM RPC credential is missing.')
	await Bun.write(resolve(STATE_DIR, 'builder.env'), `FABRIKA_IAM_RPC_KEY=${rpcKey}\n`)
	const manifest: ProxyManifest = {
		apps: [
			...localPlatformProxyManifest().apps,
			{ id: BUILDER_APP_ID, hosts: [new URL(BUILDER_ORIGIN).hostname], upstream: 'builder:3000', gates: builderGates, scheme: 'http' },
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
	await ensureMachineKey()
}

async function stopWorkspaces(): Promise<void> {
	const child = Bun.spawn(['docker', 'ps', '-aq', '--filter', 'label=fabrika.builder-spike=true'], { stdout: 'pipe', stderr: 'ignore' })
	const ids = (await new Response(child.stdout).text()).trim().split(/\s+/).filter(Boolean)
	if (await child.exited !== 0) throw new Error('Could not inspect spike workspaces.')
	if (ids.length > 0) {
		const stop = Bun.spawn(['docker', 'rm', '--force', ...ids], { stdout: 'ignore', stderr: 'inherit' })
		if (await stop.exited !== 0) throw new Error('Could not stop spike workspaces.')
	}
}

try {
	const command = Bun.argv[2]
	if (command === 'up') {
		await prepare()
		await compose(['up', '--detach', '--build', '--wait', '--remove-orphans'])
		await register()
		console.info(`Builder ready: ${BUILDER_ORIGIN}`)
	} else if (command === 'down') {
		await stopWorkspaces()
		await compose(['down', '--remove-orphans'])
	} else if (command === 'status') {
		await compose(['ps'])
	} else {
		throw new Error('usage: bun src/builder-spike.ts <up|down|status>')
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : 'Builder spike failed')
	process.exitCode = 1
}
