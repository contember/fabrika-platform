import { copyFile, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import type { CaddyBuildOptions } from './caddy'
import { type BakedProxyArtifact, buildHostedCaddyConfigJson, buildHostedDefaultCaddyConfigJson } from './hosted-artifact'

async function git(root: string, args: string[]): Promise<string> {
	const process = Bun.spawn(['git', '-C', root, ...args], { stdout: 'pipe', stderr: 'ignore' })
	const text = await new Response(process.stdout).text()
	if (await process.exited !== 0) throw new Error('hosted proxy build requires a clean Git checkout')
	return text.trim()
}

export async function readCleanProxyBuildCommit(sourceRoot: string): Promise<string> {
	const root = await git(sourceRoot, ['rev-parse', '--show-toplevel'])
	if (root !== resolve(sourceRoot)) throw new Error('hosted proxy build must use the repository checkout root')
	const commit = await git(root, ['rev-parse', 'HEAD'])
	if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('invalid proxy checkout commit')
	if (await git(root, ['status', '--porcelain', '--untracked-files=no']) !== '') throw new Error('hosted proxy build requires clean tracked bytes')
	if (await git(root, ['ls-files', '--others', '--exclude-standard', 'packages', 'scripts']) !== '') {
		throw new Error('hosted proxy build refuses untracked source files')
	}
	return commit
}

async function verifyCompiledSources(root: string, entry: string, metadataPath: string) {
	const metadata: unknown = await Bun.file(metadataPath).json()
	if (typeof metadata !== 'object' || metadata === null) throw new Error('missing proxy build metadata')
	const inputs: unknown = Reflect.get(metadata, 'inputs')
	if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) throw new Error('invalid proxy build metadata')
	for (const input of Object.keys(inputs)) {
		const path = await realpath(resolve(root, input))
		if (path === entry) continue
		const name = relative(root, path)
		if (name.startsWith('../') || name === '..') throw new Error('compiled proxy source is outside its checkout')
		if (name.startsWith('node_modules/')) continue
		const committed = await git(root, ['rev-parse', '--verify', `HEAD:${name}`])
		const actual = await git(root, ['hash-object', path])
		if (committed !== actual) throw new Error('compiled proxy source differs from its Git blob')
	}
}

export class HostedProxyPublicationRollbackError extends AggregateError {
	override readonly errors: unknown[]
	constructor(errors: unknown[], readonly recoveryPath: string | null) {
		super(
			errors,
			recoveryPath === null
				? 'hosted proxy publication and rollback failed; no predecessor configuration existed'
				: `hosted proxy publication and rollback failed; predecessor configuration preserved at ${recoveryPath}`,
		)
		this.name = 'HostedProxyPublicationRollbackError'
		this.errors = errors
	}
}

async function publishHostedArtifact(compiledBinary: string, binaryPath: string, caddyPath: string, caddyConfigJson: string) {
	const binaryStage = await mkdtemp(`${dirname(binaryPath)}/.hosted-binary-`)
	let configStage: string | undefined
	let preserveConfigStage = false
	let failure: unknown
	let failed = false
	try {
		configStage = await mkdtemp(`${dirname(caddyPath)}/.hosted-config-`)
		const previousConfig = `${configStage}/previous.json`
		let hadConfig = true
		try {
			await copyFile(caddyPath, previousConfig)
		} catch (error) {
			if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
			hadConfig = false
		}
		await copyFile(compiledBinary, `${binaryStage}/proxy`)
		await writeFile(`${configStage}/caddy.json`, `${caddyConfigJson}\n`)
		// Each rename is atomic on its destination filesystem; restart rejects a mismatched pair through the loaded-config check.
		await rename(`${configStage}/caddy.json`, caddyPath)
		try {
			await rename(`${binaryStage}/proxy`, binaryPath)
		} catch (error) {
			try {
				if (hadConfig) await rename(previousConfig, caddyPath)
				else await rm(caddyPath)
			} catch (rollbackError) {
				preserveConfigStage = hadConfig
				throw new HostedProxyPublicationRollbackError([error, rollbackError], hadConfig ? previousConfig : null)
			}
			throw error
		}
	} catch (error) {
		failure = error
		failed = true
	}
	const cleanup = [rm(binaryStage, { recursive: true, force: true })]
	if (configStage !== undefined && !preserveConfigStage) cleanup.push(rm(configStage, { recursive: true, force: true }))
	const cleanupErrors: unknown[] = []
	for (const result of await Promise.allSettled(cleanup)) {
		if (result.status === 'rejected') cleanupErrors.push(result.reason)
	}
	if (cleanupErrors.length > 0) {
		if (failure instanceof HostedProxyPublicationRollbackError) {
			failure.errors.push(...cleanupErrors)
		} else {
			failure = new AggregateError(failed ? [failure, ...cleanupErrors] : cleanupErrors, 'hosted proxy publication cleanup failed')
		}
		failed = true
	}
	if (failed) throw failure
}

export async function buildHostedProxyArtifact(options: {
	readonly manifestPath: string
	readonly caddyPath: string
	readonly binaryPath: string
	readonly caddyOptions?: CaddyBuildOptions
	readonly target?: 'bun-linux-x64-musl' | 'bun-linux-x64'
}): Promise<BakedProxyArtifact> {
	const binaryPath = resolve(options.binaryPath), caddyPath = resolve(options.caddyPath)
	if (binaryPath === caddyPath) throw new Error('hosted proxy executable and configuration need distinct output paths')
	const root = resolve(import.meta.dir, '../../..')
	const proxyBuildCommitSha = await readCleanProxyBuildCommit(root)
	const manifestJson = await Bun.file(options.manifestPath).text()
	const auth = /^127\.0\.0\.1:([0-9]+)$/.exec(options.caddyOptions?.authUpstream ?? '127.0.0.1:9000')
	const authPort = Number(auth?.[1])
	if (!Number.isInteger(authPort) || authPort < 1 || authPort > 65535) throw new Error('hosted proxy auth listener must be loopback')
	const artifact: BakedProxyArtifact = {
		format: 'fabrika-proxy-artifact-v1',
		state: 'verified',
		manifestJson,
		proxyBuildCommitSha,
		caddyConfigJson: options.caddyOptions === undefined
			? buildHostedDefaultCaddyConfigJson(manifestJson)
			: buildHostedCaddyConfigJson(manifestJson, options.caddyOptions),
		authPort,
	}
	const temporary = await mkdtemp(`${import.meta.dir}/.hosted-build-`)
	let failure: unknown
	let failed = false
	try {
		const entry = `${temporary}/main.ts`
		const metadataPath = `${temporary}/metafile.json`
		const compiledBinary = `${temporary}/fabrika-proxy`
		await Bun.write(entry, `import { startProxy } from '../main'\nawait startProxy(${JSON.stringify(artifact)})\n`)
		const process = Bun.spawn([
			'bun',
			'build',
			'--compile',
			`--metafile=${metadataPath}`,
			`--target=${options.target ?? 'bun-linux-x64-musl'}`,
			entry,
			'--outfile',
			compiledBinary,
		], { cwd: root, stdout: 'inherit', stderr: 'inherit' })
		if (await process.exited !== 0) throw new Error('hosted proxy compilation failed')
		await verifyCompiledSources(root, entry, metadataPath)
		if (await git(root, ['rev-parse', 'HEAD']) !== proxyBuildCommitSha || await git(root, ['status', '--porcelain', '--untracked-files=no']) !== '') {
			throw new Error('proxy checkout changed during compilation')
		}
		const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', 'packages', 'scripts'])
		const allowed = new Set([entry, metadataPath, compiledBinary].map(path => relative(root, path)))
		if (untracked.split('\n').some(path => path !== '' && !allowed.has(path))) throw new Error('proxy source inventory changed during compilation')
		await publishHostedArtifact(compiledBinary, binaryPath, caddyPath, artifact.caddyConfigJson)
	} catch (error) {
		failure = error
		failed = true
	}
	try {
		await rm(temporary, { recursive: true, force: true })
	} catch (cleanupError) {
		if (failure instanceof HostedProxyPublicationRollbackError) {
			failure.errors.push(cleanupError)
		} else {
			failure = new AggregateError(failed ? [failure, cleanupError] : [cleanupError], 'hosted proxy build cleanup failed')
		}
		failed = true
	}
	if (failed) throw failure
	return artifact
}

if (import.meta.main) {
	const [
		manifestPath = './proxy.manifest.json',
		caddyPath = './caddy.json',
		binaryPath = './fabrika-proxy',
	] = Bun.argv.slice(2)
	if (Bun.argv.slice(2).length > 3) throw new Error('hosted proxy CLI uses the fixed approved default recipe')
	await buildHostedProxyArtifact({ manifestPath, caddyPath, binaryPath })
}
