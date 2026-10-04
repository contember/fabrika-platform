import type { SqlDatabase } from '@fabrika/platform'
import {
	createExecutionProvider,
	type ExecutionAccess,
	type ExecutionArtifact,
	ExecutionContractError,
	type ExecutionFailure,
	type ExecutionObservation,
	type ExecutionProviderModule,
} from '@fabrika/provider-contract'
import { join } from 'node:path'
import { z } from 'zod'
import { type CustodyRecord, DockerCustody } from './custody'
import { readOutput, stageFiles } from './files'
import { type DockerProcessRunner, processResultSchema, runDockerProcess } from './process'
import {
	attemptSchema,
	checkInputSchema,
	type DockerExecutionConfigInput,
	dockerExecutionConfigSchema,
	type DockerExecutionHandle,
	dockerExecutionHandleSchema,
	type DockerExecutionTarget,
	dockerExecutionTargetSchema,
	hash,
	observationSchema,
	parse,
	PROVIDER_ID,
	recipeMatches,
} from './schemas'

export { dockerExecutionMigrationBundle, dockerExecutionPostgresMigrationPlan } from './migrations'
export { captureOutput, type DockerProcessRequest, type DockerProcessResult, type DockerProcessRunner, runDockerProcess } from './process'
export {
	type DockerExecutionConfig,
	type DockerExecutionConfigInput,
	dockerExecutionConfigSchema,
	type DockerExecutionHandle,
	dockerExecutionHandleSchema,
	type DockerExecutionTarget,
	dockerExecutionTargetSchema,
} from './schemas'

export interface DockerExecutionProviderOptions {
	readonly database: SqlDatabase
	readonly config: DockerExecutionConfigInput
	readonly processRunner?: DockerProcessRunner
}

function safeErrorCategory(error: ExecutionContractError): ExecutionFailure['category'] {
	try {
		const category = observationSchema.shape.failure.unwrap().shape.category.safeParse(error.category)
		return category.success ? category.data : 'invalid-input'
	} catch {
		return 'invalid-input'
	}
}

async function sanitized<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation()
	} catch (error) {
		if (error instanceof ExecutionContractError) throw new ExecutionContractError(safeErrorCategory(error))
		throw new ExecutionContractError('transport')
	}
}

const inspectionSchema = z.array(z.object({
	Name: z.string(),
	Config: z.object({ Labels: z.record(z.string(), z.string()) }),
	State: z.object({ Status: z.enum(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']), ExitCode: z.number().int() }),
})).length(1)
const inventoryScopeSchema = z.object({
	installationId: z.string().uuid(),
	after: z.string().uuid().optional(),
	limit: z.number().int().min(1).max(100),
}).strict()

export function createDockerExecutionProvider(
	options: DockerExecutionProviderOptions,
): ExecutionProviderModule<'docker-execution', DockerExecutionTarget> {
	const { config, approvedRecipeJson } = (() => {
		try {
			// Hash the original operator object before parsing: legacy recipe identity includes JSON key order.
			const approvedRecipeJson = JSON.stringify(options.config.recipe)
			const config = parse(dockerExecutionConfigSchema, options.config)
			if (hash(approvedRecipeJson) !== config.recipeDigest) throw new ExecutionContractError('invalid-input')
			Object.freeze(config.recipe)
			Object.freeze(config)
			return { config, approvedRecipeJson }
		} catch {
			throw new ExecutionContractError('invalid-input')
		}
	})()
	const custody = new DockerCustody(options.database, config.installationId, hash(JSON.stringify(config)))
	const runner = options.processRunner ?? runDockerProcess
	const targetJson = JSON.stringify({ operatorPresetReference: config.operatorPresetReference })
	const name = (reference: string) => `fabrika-exec-${config.installationId}-${reference}`
	const docker = async (args: string[], signal: AbortSignal, timeoutMs = 10_000) => {
		signal.throwIfAborted()
		const result = parse(
			processResultSchema,
			await runner({
				argv: ['docker', '--host', config.dockerHost, ...args],
				env: { PATH: config.path, HOME: config.home },
				timeoutMs,
				signal,
			}),
		)
		signal.throwIfAborted()
		return result
	}
	const inspectContainer = async (row: CustodyRecord, signal: AbortSignal) => {
		const result = await docker(['container', 'inspect', name(row.reference)], signal)
		if (result.exitCode !== 0 || result.stdout.overflow) throw new ExecutionContractError('transport')
		const inspection = parse(inspectionSchema, JSON.parse(result.stdout.text))[0]
		if (!inspection) throw new ExecutionContractError('transport')
		if (
			inspection.Name !== `/${name(row.reference)}`
			|| inspection.Config.Labels['fabrika.execution.provider'] !== PROVIDER_ID
			|| inspection.Config.Labels['fabrika.execution.installation'] !== config.installationId
			|| inspection.Config.Labels['fabrika.execution.attempt'] !== row.attempt_id
		) throw new ExecutionContractError('ownership-mismatch')
		return inspection
	}
	const exists = async (reference: string, signal: AbortSignal) => {
		const result = await docker(['container', 'ls', '--all', '--filter', `name=^/${name(reference)}$`, '--format', '{{json .Names}}'], signal)
		if (result.exitCode !== 0 || result.stdout.overflow) throw new ExecutionContractError('transport')
		const lines = result.stdout.text.trim() ? result.stdout.text.trim().split('\n') : []
		if (lines.length > 1) throw new ExecutionContractError('transport')
		for (const line of lines) {
			if (parse(z.string(), JSON.parse(line)) !== name(reference)) throw new ExecutionContractError('ownership-mismatch')
		}
		return lines.length === 1
	}
	const denied: ExecutionObservation = { state: 'failed', health: 'unhealthy', artifact: null, failure: { category: 'denied', resolution: 'none' } }
	const checkFailure = (category: 'command-failed' | 'invalid-input'): ExecutionObservation => ({
		state: 'failed',
		health: 'unhealthy',
		artifact: null,
		failure: { category, resolution: 'none' },
	})
	const checkAccess = async (access: ExecutionAccess) => {
		access.signal.throwIfAborted()
		await access.assertCurrent()
		access.signal.throwIfAborted()
	}

	return createExecutionProvider({
		id: PROVIDER_ID,
		target: {
			version: 1,
			encode: (value: DockerExecutionTarget) => parse(dockerExecutionTargetSchema, value),
			decode: (value) => parse(dockerExecutionTargetSchema, value),
		},
		handle: {
			version: 1,
			encode: (value: DockerExecutionHandle) => parse(dockerExecutionHandleSchema, value),
			decode: (value) => parse(dockerExecutionHandleSchema, value),
		},
		prepare: (input) =>
			sanitized(async () => {
				const attempt = parse(attemptSchema, input.attempt)
				if (attempt.installationId !== config.installationId) throw new ExecutionContractError('ownership-mismatch')
				if (input.target.operatorPresetReference !== config.operatorPresetReference) throw new ExecutionContractError('denied')
				return { reference: await custody.prepare(attempt, targetJson) }
			}),
		dispatch: (handle, input, access) =>
			sanitized(async () => {
				const row = await custody.get(handle.reference)
				if (input.kind === 'preview') throw new ExecutionContractError('denied')
				const check = parse(checkInputSchema, input)
				if (
					check.recipeDigest !== config.recipeDigest
					|| !recipeMatches(check.recipe, config.recipe)
				) throw new ExecutionContractError('invalid-input')
				const inputDigest = hash(JSON.stringify({
					kind: 'check',
					recipe: approvedRecipeJson,
					recipeDigest: check.recipeDigest,
					files: [...check.files].sort((left, right) => left.path.localeCompare(right.path)),
					timeoutMs: check.timeoutMs,
				}))
				if (row.input_digest !== null && row.input_digest !== inputDigest) throw new ExecutionContractError('invalid-input')
				if (row.tombstone === 1) throw new ExecutionContractError('denied')
				if (row.result_json !== null) return
				const owner = await custody.admit(handle.reference, inputDigest)
				if (owner === null) {
					const latest = await custody.get(handle.reference)
					if (latest.input_digest === null) throw new ExecutionContractError('capacity')
					if (latest.input_digest !== inputDigest) throw new ExecutionContractError('invalid-input')
					if (latest.tombstone === 1) throw new ExecutionContractError('denied')
					return
				}
				let invoked = false
				try {
					await checkAccess(access)
					if (!await custody.isSendable(handle.reference, owner)) throw new ExecutionContractError('denied')
					await stageFiles(config, handle.reference, check)
					await checkAccess(access)
					if (!await custody.isSendable(handle.reference, owner)) throw new ExecutionContractError('denied')
					access.signal.throwIfAborted()
					const relative = join(config.installationId, handle.reference)
					const args = [
						'run',
						'--name',
						name(handle.reference),
						'--pull',
						'never',
						'--network',
						'none',
						'--user',
						`${config.uid}:${config.gid}`,
						'--read-only',
						'--cap-drop',
						'ALL',
						'--security-opt',
						'no-new-privileges',
						'--pids-limit',
						String(config.recipe.pids),
						'--memory',
						config.recipe.memory,
						'--cpus',
						config.recipe.cpus,
						'--tmpfs',
						'/tmp:rw,nosuid,nodev,noexec,size=32m',
						'--log-driver',
						'none',
						'--label',
						`fabrika.execution.provider=${PROVIDER_ID}`,
						'--label',
						`fabrika.execution.installation=${config.installationId}`,
						'--label',
						`fabrika.execution.attempt=${row.attempt_id}`,
						'--mount',
						`type=bind,src=${join(config.hostDataRoot, relative, 'source')},dst=/app,readonly`,
						'--mount',
						`type=bind,src=${join(config.hostDataRoot, relative, 'output')},dst=/out`,
						'--workdir',
						'/app',
						config.recipe.image,
						'sh',
						'-c',
						config.recipe.command,
					]
					invoked = true
					const result = await docker(args, access.signal, check.timeoutMs)
					const inspection = await inspectContainer(row, access.signal)
					if (inspection.State.Status !== 'exited' || inspection.State.ExitCode !== result.exitCode) throw new ExecutionContractError('transport')
					let observation: ExecutionObservation = checkFailure('command-failed')
					if (result.exitCode === 0) {
						try {
							const content = await readOutput(config, handle.reference)
							const artifact: ExecutionArtifact = {
								digest: hash(content),
								revisionDigest: custody.attempt(row).revisionDigest,
								recipeDigest: config.recipeDigest,
								executionProvider: PROVIDER_ID,
								format: 'bun-server-js-v1',
								bytes: content.byteLength,
							}
							observation = { state: 'succeeded', health: 'healthy', artifact, failure: null }
						} catch {
							observation = checkFailure('invalid-input')
						}
					}
					await custody.complete(handle.reference, owner, observation, 'completed')
				} catch (error) {
					if (!invoked) await custody.complete(handle.reference, owner, denied, 'not-sent')
					throw error
				}
			}),
		inspect: (handle, signal) =>
			sanitized(async () => {
				signal.throwIfAborted()
				return custody.observation(await custody.get(handle.reference))
			}),
		readArtifact: (handle, signal) =>
			sanitized(async () => {
				signal.throwIfAborted()
				const row = await custody.get(handle.reference)
				const observation = row.result_json === null ? null : parse(observationSchema, JSON.parse(row.result_json))
				const artifact = observation?.artifact
				if (
					!artifact || artifact.executionProvider !== PROVIDER_ID || artifact.recipeDigest !== config.recipeDigest
					|| artifact.revisionDigest !== custody.attempt(row).revisionDigest
				) throw new ExecutionContractError('incompatible')
				const bytes = await readOutput(config, handle.reference)
				if (bytes.byteLength !== artifact.bytes || hash(bytes) !== artifact.digest) throw new ExecutionContractError('invalid-input')
				signal.throwIfAborted()
				return bytes
			}),
		renew: (handle, access) =>
			sanitized<'not-required'>(async () => {
				await custody.get(handle.reference)
				await checkAccess(access)
				return 'not-required'
			}),
		stop: (handle, access) =>
			sanitized(async () => {
				const row = await custody.get(handle.reference)
				const owner = await custody.tombstoneAndAdmitCleanup(handle.reference)
				if (owner === null) {
					return (await custody.get(handle.reference)).terminated === 1 && await custody.active(handle.reference) === null
						? 'confirmed'
						: 'unknown'
				}
				try {
					await checkAccess(access)
					if (await exists(handle.reference, access.signal)) {
						await inspectContainer(row, access.signal)
						await checkAccess(access)
						const removed = await docker(['rm', '--force', name(handle.reference)], access.signal)
						if (removed.exitCode !== 0 || removed.stdout.overflow) return 'unknown'
						if (await exists(handle.reference, access.signal)) return 'unknown'
					}
					return await custody.terminated(handle.reference, owner) ? 'confirmed' : 'unknown'
				} catch {
					return 'unknown'
				}
			}),
		forward: (handle) =>
			sanitized(async () => {
				await custody.get(handle.reference)
				throw new ExecutionContractError('denied')
			}),
		inventory: (scope, signal) =>
			sanitized(async () => {
				signal.throwIfAborted()
				const parsed = parse(inventoryScopeSchema, scope)
				if (parsed.installationId !== config.installationId) throw new ExecutionContractError('ownership-mismatch')
				const rows = await custody.inventory(parsed.after, parsed.limit + 1)
				const selected = rows.slice(0, parsed.limit)
				const items = await Promise.all(selected.map(async (record) => {
					const row = await custody.get(record.reference)
					return { handle: { reference: row.reference }, attempt: custody.attempt(row), observation: await custody.observation(row) }
				}))
				signal.throwIfAborted()
				return { items, next: rows.length > parsed.limit ? selected.at(-1)?.reference ?? null : null }
			}),
	})
}
