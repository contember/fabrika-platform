/**
 * Build-time CLI: `proxy.manifest.json` → `caddy.json`.
 *
 * Runs in the Zerops build phase (see `zerops.yaml`), so the config is baked into the artifact and a
 * manifest change ships with the app's next deploy — the mechanism
 * `docs/archive/08-distribute-gate-config-to-proxy.md` chose over pushing to Caddy's admin API.
 *
 *   bun run src/generate-config.ts [manifest] [out] [--auth-upstream host:port] [--listen :8080]
 *                                 [--trusted-proxies 10.0.0.0/8,…]
 *
 * `--trusted-proxies` (or `FABRIKA_PROXY_TRUSTED_PROXIES`, so an operator can set it as a build
 * variable without a code change) is what turns `{http.vars.client_ip}` from the socket peer into
 * the real client. It is EMPTY by default on purpose — see `CaddyBuildOptions.trustedProxies`.
 */

import { isApplicationEntry, parseProxyManifest } from '@fabrika/proxy-core/manifest'
import { z } from 'zod'
import { buildCaddyConfig, type CaddyBuildOptions } from './caddy'

interface Args {
	manifest: string
	out: string
	options: CaddyBuildOptions
}

const sessionOwnerSchema = z.object({ issuer: z.string(), upstream: z.string() }).strict().nullable()

function parseArgs(argv: string[]): Args {
	const positional: string[] = []
	const flags = new Map<string, string>()
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === undefined) {
			continue
		}
		if (arg.startsWith('--')) {
			const value = argv[i + 1]
			if (value === undefined) {
				throw new Error(`missing value for ${arg}`)
			}
			flags.set(arg.slice(2), value)
			i++
			continue
		}
		positional.push(arg)
	}
	const options: CaddyBuildOptions = { authUpstream: flags.get('auth-upstream') ?? '127.0.0.1:9000' }
	const ownerJson = Bun.env['FABRIKA_PROXY_SESSION_OWNER_JSON']
	if (ownerJson !== undefined) {
		const owner = sessionOwnerSchema.parse(JSON.parse(ownerJson))
		if (owner !== null) options.iamSessionOwner = owner
	}
	const listen = flags.get('listen')
	if (listen !== undefined) {
		options.listen = listen.split(',')
	}
	const trustedProxies = flags.get('trusted-proxies') ?? Bun.env['FABRIKA_PROXY_TRUSTED_PROXIES']
	if (trustedProxies !== undefined && trustedProxies.trim() !== '') {
		options.trustedProxies = trustedProxies.split(',').map((range) => range.trim())
	}
	return {
		manifest: positional[0] ?? './proxy.manifest.json',
		out: positional[1] ?? './caddy.json',
		options,
	}
}

const args = parseArgs(Bun.argv.slice(2))
const raw: unknown = await Bun.file(args.manifest).json()
const manifest = parseProxyManifest(raw)
if (manifest === null) {
	console.error(`invalid proxy manifest: ${args.manifest}`)
	process.exit(1)
}
// Installation entries make this a platform proxy, which fronts IAM: its build must have named IAM's route.
if (manifest.apps.some((app) => !isApplicationEntry(app))) args.options.requireIamSessionOwner = true

await Bun.write(args.out, `${JSON.stringify(buildCaddyConfig(manifest, args.options), null, '\t')}\n`)
console.info(`wrote ${args.out} (${manifest.apps.length} app(s))`)
