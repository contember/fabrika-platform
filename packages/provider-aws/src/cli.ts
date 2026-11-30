// What `fabrika app register` runs for an application on AWS. The manifest Control registers is the contract's digest
// and its health endpoint (`AwsAppArtifact`), and both are read from the checkout the way Control reads the contract
// from a commit: `@fabrika/check`'s static reader over the application's files, which runs no application code. Nothing
// is built: CodeBuild builds the image from the commit a deploy names.
//
// - **No config needed.** An AWS config declares the app id alone (`authoring.ts`). When `fabrika.config.ts` is there, it
//   must be an AWS config of the contract's application. Without one, the command takes `--provider=aws`. That is the way
//   for an application outside this repository while `@fabrika/provider-aws` is unpublished. A path named by `--config`
//   must exist.
// - **A health endpoint is required**: the task's health check requests it, and the deploy waits on it.

import { contractDigest } from '@fabrika/auth-core'
import { CONTRACT_FILE, contractReaderInputs, readContractSource } from '@fabrika/check/contract'
import type { AppCli } from '@fabrika/provider-contract/app-cli'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isAwsAppConfig } from './authoring'
import { AWS_APP_ARTIFACT_VERSION, AWS_PROVIDER, type AwsAppArtifact, awsAppArtifactCodec } from './codecs'

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true

/** The files the contract reader asks for under `root`, read until it asks for none: what Control reads at a commit. */
function contractFiles(root: string): ReadonlyMap<string, string> {
	if (!isFile(join(root, CONTRACT_FILE))) {
		throw new Error(`aws: an application on AWS is a contract application, and ${join(root, CONTRACT_FILE)} is missing`)
	}
	const files = new Map<string, string>()
	for (;;) {
		const missing = contractReaderInputs(files, (path) => isFile(join(root, path)))
		if (missing.length === 0) return files
		for (const path of missing) files.set(path, readFileSync(join(root, path), 'utf8'))
	}
}

/** The artifact of the application at `root`: its contract's digest and its health endpoint, the first by id. */
export function readAwsAppArtifact(root: string): AwsAppArtifact & { readonly app: string } {
	const contract = readContractSource(contractFiles(root))
	const health = contract.endpoints.filter((row) => row.kind === 'health').sort((left, right) => left.id < right.id ? -1 : 1)[0]
	if (health === undefined) {
		throw new Error("aws: an application on AWS needs a health endpoint for its task's health check (allowed form: health: c.health('/healthz'))")
	}
	return { app: contract.app, ...awsAppArtifactCodec.decode({ contractDigest: contractDigest(contract), healthPath: health.path }) }
}

/** The path `fabrika` takes when no `--config` is given. Any other path was named, so it must exist. */
const DEFAULT_CONFIG = './fabrika.config.ts'

/** The config at `path`, when there is one, must be an AWS application's, of the contract's application. */
async function checkConfig(path: string, app: string): Promise<void> {
	if (!isFile(path)) return
	const loaded: unknown = await import(path)
	const config: unknown = typeof loaded === 'object' && loaded !== null ? Reflect.get(loaded, 'default') : undefined
	if (!isAwsAppConfig(config)) throw new Error(`aws: ${path} must default-export defineApp({ id }) from @fabrika/provider-aws`)
	if (config.id !== app) throw new Error(`aws: the contract declares app \`${app}\`, but ${path} is app \`${config.id}\``)
}

/**
 * The text `fabrika app register` sends: the artifact, with the `manifestVersion` the command labels the envelope with.
 * One manifest serves every environment: nothing in it is an environment's.
 */
export async function awsRegistrationManifest(options: { readonly config: string; readonly env: string }): Promise<string> {
	const config = resolve(process.cwd(), options.config)
	// The default path may be absent; one named by `--config` may not, or a typo would register whatever contract sits in
	// its directory without the config the caller meant ever being read.
	if (!isFile(config) && options.config !== DEFAULT_CONFIG) throw new Error(`aws: the config ${config} is not a file`)
	const { app, contractDigest: digest, healthPath } = readAwsAppArtifact(dirname(config))
	await checkConfig(config, app)
	return `${JSON.stringify({ manifestVersion: AWS_APP_ARTIFACT_VERSION, contractDigest: digest, healthPath }, null, '\t')}\n`
}

/** What `fabrika app register` runs for an application on AWS; its image is built by CodeBuild, not by `app build`. */
export const appCli: AppCli = {
	provider: AWS_PROVIDER,
	entryRuntime: 'bun',
	registrationManifest: awsRegistrationManifest,
}
