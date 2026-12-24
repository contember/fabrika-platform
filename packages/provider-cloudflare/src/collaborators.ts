import type { ContractArtifact } from '@fabrika/auth-core'
import { CONTRACT_FILE, readApplicationTree } from '@fabrika/check'
import { readContractSource } from '@fabrika/check/contract'
import type { SchemaReconciler } from '@fabrika/provider-contract'
import { lstat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { type Definition, deploy as oblakaDeploy, type DeployResult as OblakaDeployResult } from 'oblaka-iac'
import { type CloudflareAppConfig, isCloudflareAppConfig } from './authoring'
import type { MigrationFile } from './postgres-bundle'
import type { DatabaseProvisioner } from './provision-database'
import { RUNNER_OUTCOME_FILE_ENV, type RunnerOutcomeFile } from './runner-protocol'
import type { CloudflareApiFetch } from './worker-secrets'

export interface CommandSpec {
	readonly command: string
	readonly args: string[]
	readonly cwd: string
	readonly env?: Record<string, string>
	/** Names dropped from the INHERITED environment: a child that runs checkout code gets no platform credential. */
	readonly omitEnv?: readonly string[]
	readonly stdin?: string
	readonly signal?: AbortSignal
	/** Each piece of the child's output as it arrives; the result still carries the whole of it. */
	readonly onOutput?: CommandOutput
}

/** Where a child's output goes while it runs. */
export type CommandOutput = (stream: 'stdout' | 'stderr', text: string) => void

export interface CommandResult {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
}

export type CommandRunner = (spec: CommandSpec) => Promise<CommandResult>

export interface ProvisionInput {
	readonly definition: Definition
	readonly accountId: string
	readonly apiToken: string
	readonly env: string
	readonly cwd: string
	readonly stateNamespace: string
	readonly dryRun: boolean
}

export type OblakaProvisioner = (input: ProvisionInput) => Promise<OblakaDeployResult>

/** Hand the run's outcome back to the runner, which folds it into the terminal status the control plane reads. */
export type OutcomeWriter = (outcome: RunnerOutcomeFile) => Promise<void>

export interface LoadedCloudflareConfig {
	readonly config: CloudflareAppConfig
	readonly cwd: string
}

export type CloudflareConfigLoader = (cwd: string, configPath: string) => Promise<LoadedCloudflareConfig>

/** The contract an application root declares, or null when it has no `fabrika.contract.ts`. */
export type ContractReader = (root: string) => Promise<ContractArtifact | null>

export interface CloudflareCollaborators {
	readonly loadConfig: CloudflareConfigLoader
	readonly readContract: ContractReader
	readonly runCommand: CommandRunner
	readonly provision: OblakaProvisioner
	readonly writeOutcome: OutcomeWriter
	/** Cloudflare's API, read before a Custom Domain deploys (`assertCustomDomainsOwned`). */
	readonly cloudflareApi: CloudflareApiFetch
	/** What provisions a Postgres environment's database (`provision-database`); `platformDatabaseProvisioner` when absent. */
	readonly databaseProvisioner?: DatabaseProvisioner
	/** The framework's Postgres migrations at the application's release, for a local deploy; `readFrameworkPostgresMigrations` when absent. */
	readonly frameworkMigrations?: (appDir: string) => Promise<readonly MigrationFile[]>
	/** Where the check of a Postgres application's schema looks for PostgreSQL's server binaries; `postgresServerDirectories()` when absent. */
	readonly postgresServerDirectories?: readonly string[]
}

export const loadCloudflareConfig = async (cwd: string, configPath: string): Promise<LoadedCloudflareConfig & { readonly absolutePath: string }> => {
	const absolutePath = resolve(cwd, configPath)
	const loaded: unknown = await import(absolutePath)
	if (typeof loaded !== 'object' || loaded === null || !('default' in loaded) || !isCloudflareAppConfig(loaded.default)) {
		throw new Error(`Cloudflare config at ${absolutePath} must export a valid default defineApp(...) value`)
	}
	return { config: loaded.default, absolutePath, cwd: resolve(absolutePath, '..') }
}

const defaultLoadConfig: CloudflareConfigLoader = async (cwd, configPath) => {
	const loaded = await loadCloudflareConfig(cwd, configPath)
	return { config: loaded.config, cwd: loaded.cwd }
}

const isMissingFile = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT'

/**
 * Read the contract from the checkout's text with the static reader Control runs at the commit (ADR-0005): nothing
 * is executed. A `fabrika.contract.ts` that is not a regular file is refused, so a link cannot hide the contract.
 */
const defaultReadContract: ContractReader = async (root) => {
	const entry = await lstat(join(root, CONTRACT_FILE)).catch((error: unknown) => {
		if (isMissingFile(error)) return null
		throw error
	})
	if (entry === null) return null
	if (!entry.isFile()) {
		throw new Error(`cloudflare: \`${CONTRACT_FILE}\` is not a regular file`)
	}
	const tree = await readApplicationTree(root)
	return readContractSource(tree.files)
}

const childEnvironment = (spec: CommandSpec): Record<string, string | undefined> => {
	const inherited: Record<string, string | undefined> = { ...process.env }
	for (const name of spec.omitEnv ?? []) {
		delete inherited[name]
	}
	return { ...inherited, ...spec.env }
}

/** The whole text of a child's stream, handed to `onOutput` piece by piece as it is read. */
const readOutput = async (stream: ReadableStream<Uint8Array>, onText?: (text: string) => void): Promise<string> => {
	const decoder = new TextDecoder()
	let text = ''
	for await (const chunk of stream) {
		const piece = decoder.decode(chunk, { stream: true })
		text += piece
		if (piece !== '') onText?.(piece)
	}
	const tail = decoder.decode()
	if (tail !== '') onText?.(tail)
	return text + tail
}

const defaultRunCommand: CommandRunner = async (spec) => {
	const proc = Bun.spawn([spec.command, ...spec.args], {
		cwd: spec.cwd,
		env: childEnvironment(spec),
		stdin: spec.stdin === undefined ? 'inherit' : new TextEncoder().encode(spec.stdin),
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const kill = (): void => {
		proc.kill()
	}
	if (spec.signal?.aborted === true) {
		kill()
	}
	spec.signal?.addEventListener('abort', kill, { once: true })
	// A failed `onOutput` stops the child; the streams are still read to their end, so it has exited when this throws.
	let outputFailure: { readonly error: unknown } | undefined
	const onOutput = spec.onOutput
	const forward = (stream: 'stdout' | 'stderr') =>
		onOutput === undefined ? undefined : (text: string): void => {
			if (outputFailure !== undefined) return
			try {
				onOutput(stream, text)
			} catch (error) {
				outputFailure = { error }
				kill()
			}
		}
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			readOutput(proc.stdout, forward('stdout')),
			readOutput(proc.stderr, forward('stderr')),
			proc.exited,
		])
		if (outputFailure !== undefined) throw outputFailure.error
		return { exitCode, stdout, stderr }
	} finally {
		spec.signal?.removeEventListener('abort', kill)
	}
}

const defaultProvision: OblakaProvisioner = (input) =>
	oblakaDeploy(input.definition, {
		accountId: input.accountId,
		apiToken: input.apiToken,
		env: input.env,
		cwd: input.cwd,
		stateNamespace: input.stateNamespace,
		remote: !input.dryRun,
		dryRun: input.dryRun,
	})

const defaultWriteOutcome: OutcomeWriter = async (outcome) => {
	const path = process.env[RUNNER_OUTCOME_FILE_ENV]
	if (path === undefined || path === '') {
		throw new Error(`${RUNNER_OUTCOME_FILE_ENV} is not set: this run has nowhere to report its outcome`)
	}
	await writeFile(path, JSON.stringify(outcome), 'utf8')
}

export const defaultCloudflareCollaborators: CloudflareCollaborators = {
	loadConfig: defaultLoadConfig,
	readContract: defaultReadContract,
	runCommand: defaultRunCommand,
	provision: defaultProvision,
	writeOutcome: defaultWriteOutcome,
	cloudflareApi: (url, init) => fetch(url, init),
}

export type { SchemaReconciler }
