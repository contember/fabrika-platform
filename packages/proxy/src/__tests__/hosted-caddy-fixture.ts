import { PROXY_ARTIFACT_PATH } from '@fabrika/proxy-contract'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { BakedProxyArtifact } from '../hosted-artifact'

async function docker(args: string[]): Promise<string> {
	const child = Bun.spawn(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' })
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	if (code !== 0) throw new Error(`Caddy fixture failed: ${stderr}`)
	return stdout.trim()
}

/** Artifact-only fixture: production listeners are isolated in Docker; application authorization stays denied. No Git, install or image pull. */
export async function startHostedCaddyArtifactFixture(options: {
	readonly artifact: BakedProxyArtifact
	readonly caddyImage: string
	readonly runtimeImage?: string
}) {
	const directory = await mkdtemp('/tmp/opencode/proxy-caddy-artifact-fixture-')
	const root = resolve(import.meta.dir, '../../../..')
	const name = `fabrika-proxy-artifact-fixture-${crypto.randomUUID()}`
	let created = false
	const close = async () => {
		if (created) await docker(['rm', '-f', name])
		created = false
		await rm(directory, { recursive: true, force: true })
	}
	try {
		await Bun.write(
			`${directory}/artifact.json`,
			JSON.stringify({
				authPort: options.artifact.authPort,
				proof: {
					format: options.artifact.format,
					state: options.artifact.state,
					manifestJson: options.artifact.manifestJson,
					proxyBuildCommitSha: options.artifact.proxyBuildCommitSha,
					caddyConfigJson: options.artifact.caddyConfigJson,
				},
			}),
		)
		await Bun.write(`${directory}/caddy.json`, options.artifact.caddyConfigJson)
		await Bun.write(
			`${directory}/main.ts`,
			`
import { createHostedProxyService } from ${JSON.stringify(`${root}/packages/proxy/src/hosted-artifact.ts`)}
import { parseProxyArtifactProof } from ${JSON.stringify(`${root}/packages/proxy-contract/src/artifact.ts`)}
const raw: unknown = await Bun.file('./artifact.json').json()
if (typeof raw !== 'object' || raw === null) throw new Error('invalid artifact fixture')
const proof = parseProxyArtifactProof(Reflect.get(raw, 'proof')), authPort: unknown = Reflect.get(raw, 'authPort')
if (proof === null || typeof authPort !== 'number' || !Number.isInteger(authPort) || authPort < 1 || authPort > 65535) throw new Error('invalid artifact fixture')
const artifact = {...proof, authPort}
Bun.serve({ hostname: '127.0.0.1', port: artifact.authPort, fetch: createHostedProxyService(artifact, () => new Response(null, {status: 503})) })
const caddy = Bun.spawn(['./caddy', 'run', '--config', './caddy.json'], {stdout: 'inherit', stderr: 'inherit'})
process.exit(await caddy.exited)
`,
		)
		const user = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`
		await docker([
			'run',
			'--pull=never',
			'--rm',
			'--user',
			user,
			'-v',
			`${directory}:/evidence`,
			'--entrypoint',
			'cp',
			options.caddyImage,
			'/usr/bin/caddy',
			'/evidence/caddy',
		])
		await docker([
			'run',
			'--pull=never',
			'--rm',
			'-d',
			'--name',
			name,
			'--user',
			user,
			'-v',
			`${root}:${root}:ro`,
			'-v',
			`${directory}:/evidence`,
			'-w',
			'/evidence',
			'-e',
			'XDG_CONFIG_HOME=/evidence/.config',
			'-p',
			'127.0.0.1::8080',
			'-p',
			'127.0.0.1::8081',
			'--entrypoint',
			'bun',
			options.runtimeImage ?? 'oven/bun:1.3.14-alpine',
			'./main.ts',
		])
		created = true
		const publicBinding = await docker(['port', name, '8080/tcp'])
		const privateBinding = await docker(['port', name, '8081/tcp'])
		const publicOrigin = `http://${publicBinding}`, privateOrigin = `http://${privateBinding}`
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				const response = await fetch(`${privateOrigin}${PROXY_ARTIFACT_PATH}`, { redirect: 'error', signal: AbortSignal.timeout(1000) })
				if (response.status === 200) return { publicOrigin, privateOrigin, directory, name, close }
			} catch {}
			await Bun.sleep(50)
		}
		throw new Error(`Caddy artifact fixture did not start: ${await docker(['logs', '--tail', '20', name])}`)
	} catch (error) {
		await close()
		throw error
	}
}
