#!/usr/bin/env bun
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isZeropsAppConfig } from './authoring'
import { parseZeropsCliArgs } from './cli-args'
import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	type FabrikaManifest,
	manifestServiceHostnames,
	ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES,
} from './manifest'
import { runZeropsNamespaceCommand } from './namespace-command'
import type { ZeropsAppConfig } from './types'

const USAGE = `Zerops app tools

Usage:
  fabrika app build --provider=zerops --env=<env> [--config=<path>] [--output=<path>]
  fabrika namespace plan --provider=zerops --id=<id> --env=<env> --preset=<cheap|mid|full> [namespace options]
  fabrika namespace create --provider=zerops --id=<id> --env=<env> --preset=<cheap|mid|full> [namespace options] [--control-url=<url>]
  fabrika namespace adopt --provider=zerops --id=<id> --env=<env> --preset=<cheap|mid|full> --project-id=<id> [namespace options] [--control-url=<url>]
  fabrika namespace reconcile --provider=zerops --id=<id> [--control-url=<url>]

Options:
  --env=<env>                    Environment.
  --config=<path>                App config (default: ./fabrika.config.ts).
  --output=<path>                Artifact path (default: ./fabrika.manifest.json).
  --id=<id>                      Namespace id.
  --preset=<cheap|mid|full>      Provider-owned namespace preset.
  --exclusive-app=<id>           App reserved by a full namespace.
  --project-id=<id>              Existing Zerops project id for adoption.
  --project-name=<name>          Zerops project name (default: namespace id).
  --core-package=<tier>          LIGHT or SERIOUS.
  --public-access=<mode>         custom-domain or zerops-subdomain.
  --postgres-type=<type>         Cheap-tier PostgreSQL type.
  --postgres-profile=<profile>   Cheap-tier PostgreSQL profile.
  --proxy-build-from-git=<url>   Public proxy source; or FABRIKA_ZEROPS_PROXY_BUILD_FROM_GIT.
  --control-url=<url>            Control origin; or FABRIKA_CONTROL_URL.
  -h, --help                     Show this help.

Mutating namespace commands read the Bearer credential from FABRIKA_CONTROL_TOKEN.
`

const property = (value: unknown, key: string): unknown => typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined

const loadConfig = async (path: string): Promise<ZeropsAppConfig> => {
	const absolute = resolve(process.cwd(), path)
	const loaded: unknown = await import(absolute)
	const config = property(loaded, 'default')
	if (!isZeropsAppConfig(config)) {
		throw new Error(`Config at ${absolute} must default-export defineApp({ target: { platform: 'zerops', ... } })`)
	}
	return config
}

export const readZeropsSourceDescriptor = async (root: string = process.cwd()) => {
	const path = resolve(root, 'zerops.yaml')
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			throw new Error(`Missing repository-root Zerops source descriptor: ${path}`)
		}
		if (error instanceof Error && 'code' in error && error.code === 'ELOOP') {
			throw new Error(`Repository-root Zerops source descriptor must not be a symlink: ${path}`)
		}
		throw error
	})
	try {
		const metadata = await file.stat()
		if (!metadata.isFile()) {
			throw new Error(`Repository-root Zerops source descriptor must be a regular file: ${path}`)
		}
		if (metadata.size > ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES) {
			throw new Error(`Zerops source descriptor exceeds ${ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES} bytes: ${path}`)
		}
		const bytes = await file.readFile()
		let contents: string
		try {
			contents = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
		} catch {
			throw new Error(`Zerops source descriptor is not valid UTF-8: ${path}`)
		}
		return await createZeropsArtifactSourceDescriptor(contents)
	} finally {
		await file.close()
	}
}

export interface ZeropsManifestBuildOptions {
	/** App config path, resolved against the working directory like `--config`. */
	readonly config: string
	readonly env: string
}

const compileManifest = async (options: ZeropsManifestBuildOptions): Promise<FabrikaManifest> => {
	const config = await loadConfig(options.config)
	const sourceDescriptor = await readZeropsSourceDescriptor()
	return compileFabrikaManifest(config, options.env, sourceDescriptor)
}

const serializeManifest = (manifest: FabrikaManifest): string => `${JSON.stringify(manifest, null, '\t')}\n`

/** The exact text `build` writes to `fabrika.manifest.json`, produced in memory and written nowhere. */
export const buildZeropsManifestText = async (options: ZeropsManifestBuildOptions): Promise<string> =>
	serializeManifest(await compileManifest(options))

export const runZeropsCli = async (argv: readonly string[]): Promise<void> => {
	const args = parseZeropsCliArgs(argv)
	if (args.help || args.command === undefined) {
		console.info(USAGE)
		return
	}
	if (args.command === 'namespace') {
		await runZeropsNamespaceCommand(args, {
			source: process.env,
			fetch: globalThis.fetch,
			write: (value) => console.info(value.trimEnd()),
		})
		return
	}
	if (args.command !== 'build') {
		throw new Error(`Unknown command: ${args.command}\n${USAGE}`)
	}
	if (args.env === undefined || args.env === '') {
		throw new Error('`build` requires --env=<env>')
	}
	const manifest = await compileManifest({ config: args.config, env: args.env })
	const output = resolve(process.cwd(), args.output)
	await Bun.write(output, serializeManifest(manifest))
	console.info(`wrote ${output} (${manifestServiceHostnames(manifest).length} service(s))`)
}

if (import.meta.main) {
	await runZeropsCli(process.argv.slice(2)).catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error))
		process.exit(1)
	})
}
