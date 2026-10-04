import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import {
	createExecutionProvider,
	type ExecutionAccess,
	ExecutionContractError,
	type ExecutionObservation,
	type ExecutionProviderModule,
} from '@fabrika/provider-contract'
import { CloudflareCustody } from './custody'
import { boundedBytes, type PrivateContainerPort } from './protocol'
import { jobSchema, terminationSchema } from './protocol'
import {
	attemptSchema,
	checkSchema,
	type CloudflareExecutionConfig,
	type CloudflareExecutionHandle,
	type CloudflareExecutionTarget,
	configSchema,
	handleSchema,
	hash,
	inputDigest,
	inventorySchema,
	observationSchema,
	parse,
	PROVIDER_ID,
	recipeMatches,
	targetSchema,
} from './schemas'

export type { ExecuteRequest, PrivateContainerPort, TerminateRequest } from './protocol'
export type { CloudflareExecutionConfig, CloudflareExecutionHandle, CloudflareExecutionTarget } from './schemas'
export { configSchema, handleSchema, targetSchema } from './schemas'

export interface CloudflareExecutionProviderOptions {
	readonly database: SqlDatabase
	readonly config: CloudflareExecutionConfig
	readonly containers: PrivateContainerPort
	readonly artifacts: BlobStore
}

export async function sanitized<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation()
	} catch (error) {
		if (error instanceof ExecutionContractError) {
			const category = (() => {
				try {
					const parsed = observationSchema.shape.failure.unwrap().shape.category.safeParse(error.category)
					return parsed.success ? parsed.data : 'invalid-input'
				} catch {
					return 'invalid-input'
				}
			})()
			throw new ExecutionContractError(category)
		}
		throw new ExecutionContractError('transport')
	}
}

export async function approvedConfiguration(value: CloudflareExecutionConfig) {
	const approvedRecipeJson = JSON.stringify(value.recipe)
	const config = parse(configSchema, value)
	if (await hash(approvedRecipeJson) !== config.recipeDigest) throw new ExecutionContractError('invalid-input')
	Object.freeze(config.recipe)
	Object.freeze(config.resources)
	Object.freeze(config)
	const configurationDigest = await hash(JSON.stringify({ config, approvedRecipeJson }))
	return { config, approvedRecipeJson, configurationDigest }
}

export function artifactKey(installationId: string, reference: string): string {
	return `execution-cloudflare/${installationId}/${reference}/server.js`
}

export async function createCloudflareExecutionProvider(
	options: CloudflareExecutionProviderOptions,
): Promise<ExecutionProviderModule<'cloudflare-execution', CloudflareExecutionTarget>> {
	return sanitized(async () => {
		const { config, approvedRecipeJson, configurationDigest } = await approvedConfiguration(options.config)
		const custody = new CloudflareCustody(options.database, config.installationId, configurationDigest)
		const accessCurrent = async (access: ExecutionAccess) => {
			access.signal.throwIfAborted()
			await access.assertCurrent()
			access.signal.throwIfAborted()
		}
		const denied: ExecutionObservation = { state: 'failed', health: 'unhealthy', artifact: null, failure: { category: 'denied', resolution: 'none' } }
		return createExecutionProvider({
			id: PROVIDER_ID,
			target: {
				version: 1,
				encode: (value: CloudflareExecutionTarget) => parse(targetSchema, value),
				decode: (value) => parse(targetSchema, value),
			},
			handle: {
				version: 1,
				encode: (value: CloudflareExecutionHandle) => parse(handleSchema, value),
				decode: (value) => parse(handleSchema, value),
			},
			prepare: (input) =>
				sanitized(async () => {
					const attempt = parse(attemptSchema, input.attempt)
					if (attempt.installationId !== config.installationId) throw new ExecutionContractError('ownership-mismatch')
					if (input.target.operatorPresetReference !== config.operatorPresetReference) throw new ExecutionContractError('denied')
					return { reference: await custody.prepare(attempt, JSON.stringify(input.target)) }
				}),
			dispatch: (handle, input, access) =>
				sanitized(async () => {
					const row = await custody.get(handle.reference)
					if (input.kind === 'preview') throw new ExecutionContractError('denied')
					const check = parse(checkSchema, input)
					if (check.recipeDigest !== config.recipeDigest || !recipeMatches(check.recipe, config.recipe)) throw new ExecutionContractError('invalid-input')
					const digest = await inputDigest(check, approvedRecipeJson)
					const job = parse(jobSchema, { reference: handle.reference, attempt: custody.attempt(row), input: check, inputDigest: digest })
					if (row.input_digest !== null && row.input_digest !== digest) throw new ExecutionContractError('invalid-input')
					if (row.tombstone === 1) throw new ExecutionContractError('denied')
					if (row.result_json !== null) return
					const owner = await custody.admit(handle.reference, digest)
					if (owner === null) {
						const latest = await custody.get(handle.reference)
						if (latest.tombstone === 1) throw new ExecutionContractError('denied')
						if (latest.input_digest === null) throw new ExecutionContractError('capacity')
						if (latest.input_digest !== digest) throw new ExecutionContractError('invalid-input')
						return
					}
					let sent = false
					try {
						await accessCurrent(access)
						if (!await custody.isSendable(handle.reference, owner)) throw new ExecutionContractError('denied')
						sent = true
						await options.containers.execute({ owner, job })
					} catch (error) {
						if (!sent) await custody.complete(handle.reference, owner, denied, 'not-sent')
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
					const artifact = row.result_json === null ? null : parse(observationSchema, JSON.parse(row.result_json)).artifact
					if (
						!artifact || artifact.executionProvider !== PROVIDER_ID || artifact.format !== 'bun-server-js-v1'
						|| artifact.recipeDigest !== config.recipeDigest || artifact.revisionDigest !== custody.attempt(row).revisionDigest
					) throw new ExecutionContractError('incompatible')
					const object = await options.artifacts.get(artifactKey(config.installationId, handle.reference))
					const bytes = await boundedBytes(object?.body ?? null, 1_000_000)
					if (bytes.byteLength !== artifact.bytes || await hash(bytes) !== artifact.digest) throw new ExecutionContractError('invalid-input')
					signal.throwIfAborted()
					return bytes
				}),
			renew: (handle, access) =>
				sanitized<'not-required'>(async () => {
					await custody.get(handle.reference)
					await accessCurrent(access)
					return 'not-required'
				}),
			stop: (handle, access) =>
				sanitized(async () => {
					await custody.get(handle.reference)
					const owner = await custody.tombstoneAndAdmitCleanup(handle.reference)
					if (owner === null) {
						return (await custody.get(handle.reference)).terminated === 1 && await custody.active(handle.reference) === null
							? 'confirmed'
							: 'unknown'
					}
					try {
						await accessCurrent(access)
						parse(terminationSchema, await options.containers.terminate({ reference: handle.reference, owner }))
						return await custody.terminate(handle.reference, owner) ? 'confirmed' : 'unknown'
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
					const parsed = parse(inventorySchema, scope)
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
	})
}
