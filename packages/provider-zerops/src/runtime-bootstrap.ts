import { createHash } from 'node:crypto'
import { renderYaml } from './compile'
import { placementIdentifier } from './runtime-placement'

export type ZeropsRuntimeBootstrapType = 'alpine/bun@1.3' | 'alpine/nodejs@22' | 'alpine/nodejs@24'

const HEALTH_SOURCE = `import { createServer } from 'node:http'
createServer((request, response) => {
  response.writeHead(request.method === 'GET' && request.url === '/healthz' ? 200 : 404)
  response.end()
}).listen(8080, '0.0.0.0')
`

/** Fixed platform code; no user files, environment, DATA authority, or repository download. */
export function zeropsRuntimeBootstrap(hostname: string, type: ZeropsRuntimeBootstrapType) {
	placementIdentifier(hostname)
	if (!/^[a-z0-9]{1,25}$/.test(hostname) || !['alpine/bun@1.3', 'alpine/nodejs@22', 'alpine/nodejs@24'].includes(type)) {
		throw new Error('zerops: invalid runtime bootstrap selector')
	}
	const descriptor = renderYaml({
		zerops: [{
			setup: hostname,
			build: { base: [type], buildCommands: ['true'], deployFiles: ['health.js'] },
			run: { base: type, start: `${type === 'alpine/bun@1.3' ? 'bun' : 'node'} health.js`, ports: [{ port: 8080, httpSupport: true }] },
			deploy: { readinessCheck: { httpGet: { port: 8080, path: '/healthz' } } },
		}],
	})
	return {
		descriptor,
		descriptorSha256: createHash('sha256').update(descriptor).digest('hex'),
		files: [{ path: 'health.js', content: HEALTH_SOURCE }, { path: 'zerops.yaml', content: descriptor }],
	}
}

export type ZeropsRuntimeBootstrapUpload = (input: {
	readonly appVersionId: string
	readonly uploadUrl: string
	readonly hostname: string
	readonly type: ZeropsRuntimeBootstrapType
	readonly signal: AbortSignal
}) => Promise<{ readonly appVersionId: string; readonly descriptorSha256: string }>
