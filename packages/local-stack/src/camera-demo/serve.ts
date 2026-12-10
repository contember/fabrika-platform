// The camera demo behind the real proxy chain: the scanner application's manifest entry, compiled from its contract,
// served by caddy 2.10.2 with the generated config in front of the proxy's own decision service, which forwards to a
// static server of the page. Nothing here sets a header policy: Caddy sets the one `@fabrika/proxy-core/headers` defines.
//
//   FABRIKA_TEST_CADDY_BIN=./caddy bun packages/local-stack/src/camera-demo/serve.ts [--port=18190] [--undeclared]
//
// Open http://scanner.localhost:<port>/ (a `*.localhost` host is a secure context, so `getUserMedia` works over http).
// `--undeclared` serves the same application without `csp.camera` and `csp.wasm`.

import { compileContract } from '@fabrika/app/contract'
import { contractDigest, proxySecretVariable } from '@fabrika/auth-core'
import { buildCaddyConfig } from '@fabrika/proxy'
import { contractProxyEntry, contractProxyTable } from '@fabrika/proxy-core/manifest'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { declared, undeclared } from './contract'

const HOST = 'scanner.localhost'
const APP_ID = 'scanner@demo'
const PROXY_MAIN = new URL('../../../proxy/src/main.ts', import.meta.url).pathname
const WEB = new URL('./web/', import.meta.url).pathname

const { values } = parseArgs({ options: { port: { type: 'string', default: '18190' }, undeclared: { type: 'boolean', default: false } } })
const caddyBin = process.env['FABRIKA_TEST_CADDY_BIN'] ?? ''
if (caddyBin === '') {
	console.error('set FABRIKA_TEST_CADDY_BIN to a caddy 2.10.2 binary (docker cp it out of caddy:2.10.2-alpine)')
	process.exit(2)
}

function freePort(): number {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
	const port = listener.port
	listener.stop(true)
	return port
}

const script = await Bun.build({ entrypoints: [join(WEB, 'scanner.ts')], target: 'browser', minify: false })
const bundle = script.outputs[0]
if (!script.success || bundle === undefined) {
	console.error('the page script does not build')
	process.exit(1)
}
const scannerJs = await bundle.text()

const secret = randomBytes(32).toString('hex')
const upstream = Bun.serve({
	hostname: '127.0.0.1',
	port: 0,
	fetch(request) {
		// Only the proxy holds the secret, so an answer here was decided there (ADR-0022 rule 5).
		if (request.headers.get('X-Fabrika-Proxy-Secret') !== secret) return new Response('not through the proxy', { status: 403 })
		const path = new URL(request.url).pathname
		if (path === '/healthz') return new Response('ok')
		if (path === '/scanner.js') return new Response(scannerJs, { headers: { 'Content-Type': 'text/javascript' } })
		if (path === '/scanner.css') return new Response(Bun.file(join(WEB, 'scanner.css')), { headers: { 'Content-Type': 'text/css' } })
		return new Response(Bun.file(join(WEB, 'index.html')), { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
	},
})

const artifact = compileContract(values.undeclared ? undeclared : declared, {})
const entry = contractProxyEntry({
	id: APP_ID,
	hosts: [HOST],
	upstream: `127.0.0.1:${upstream.port}`,
	scheme: 'http',
	table: contractProxyTable(artifact, contractDigest(artifact)),
})
const manifest = { apps: [entry] }
const authPort = freePort()
const config = buildCaddyConfig(manifest, {
	authUpstream: `127.0.0.1:${authPort}`,
	listen: [`127.0.0.1:${values.port}`],
	healthListen: [`127.0.0.1:${freePort()}`],
})

const dir = mkdtempSync(join(tmpdir(), 'fabrika-camera-demo-'))
writeFileSync(join(dir, 'proxy.manifest.json'), JSON.stringify(manifest))
writeFileSync(join(dir, 'caddy.json'), JSON.stringify(config))

// The page is public, so the decision asks IAM nothing; the issuer names a port nothing listens on.
const auth = Bun.spawn(['bun', PROXY_MAIN], {
	env: {
		PATH: process.env['PATH'] ?? '',
		FABRIKA_IAM_ISSUER: 'http://127.0.0.1:9',
		FABRIKA_IAM_KEY: 'camera-demo-has-no-iam',
		FABRIKA_PROXY_MANIFEST: join(dir, 'proxy.manifest.json'),
		FABRIKA_PROXY_PORT: String(authPort),
		[proxySecretVariable(APP_ID)]: secret,
	},
	stdout: 'inherit',
	stderr: 'inherit',
})
const caddy = Bun.spawn([caddyBin, 'run', '--config', join(dir, 'caddy.json')], {
	env: { HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir, [proxySecretVariable(APP_ID)]: secret },
	stdout: 'ignore',
	stderr: 'ignore',
})

function stop(): void {
	caddy.kill()
	auth.kill()
	void upstream.stop(true)
	rmSync(dir, { recursive: true, force: true })
	process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

console.info(`camera demo (${values.undeclared ? 'undeclared' : 'csp.camera + csp.wasm declared'}): http://${HOST}:${values.port}/`)
