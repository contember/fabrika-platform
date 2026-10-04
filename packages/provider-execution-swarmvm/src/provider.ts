import type { SqlDatabase } from '@fabrika/platform'
import {
	createExecutionProvider,
	type ExecutionAccess,
	ExecutionContractError,
	type ExecutionFailure,
	type ExecutionObservation,
	type ExecutionProviderModule,
} from '@fabrika/provider-contract'
import { z } from 'zod'
import {
	beginRequest,
	binding,
	brokerCommand,
	type BrokerReceipt,
	type BrokerRequest,
	checkSchema,
	decodeChunk,
	hash,
	parse,
	parseJson,
	sha256Schema,
	sourceChunks,
	strictText,
	SWARM_VM_PROVIDER_ID,
	type SwarmVmConfig,
	type SwarmVmConfigInput,
	swarmVmConfigSchema,
	swarmVmHandleSchema,
	type SwarmVmTarget,
	swarmVmTargetSchema,
	TRANSPORT_BYTES,
	uuidSchema,
	validateReceipt,
} from './broker-protocol'
import { SwarmClient } from './client'
import { type CustodyRecord, CustodyStore, requestDigest } from './custody'
import { type Admission, attemptSchema, type CustodyHandle } from './custody-schemas'
import { joinBytes } from './encoding'
import { CustodyError, normalizeCustodyError, normalizeSwarmError, SwarmError } from './errors'
import { SwarmVmArtifacts } from './provider-artifacts'
import { acquiredContainerSchema, containerSchema } from './schemas'

export interface SwarmVmExecutionProviderOptions {
	database: SqlDatabase
	config: SwarmVmConfigInput
	client?: Pick<SwarmClient, 'acquire' | 'exec' | 'get' | 'renew' | 'delete'>
}
const failureCategorySchema = z.enum([
	'denied',
	'invalid-input',
	'ownership-mismatch',
	'incompatible',
	'capacity',
	'transport',
	'command-failed',
	'provider-refused',
	'cleanup-unconfirmed',
])
const providerAttemptSchema = attemptSchema.extend({
	installationId: uuidSchema,
	operationId: uuidSchema,
	attemptId: uuidSchema,
	projectId: uuidSchema,
	revisionId: uuidSchema,
	revisionDigest: sha256Schema,
})
function category(error: unknown): ExecutionFailure['category'] {
	try {
		if (error instanceof ExecutionContractError) {
			const parsed = failureCategorySchema.safeParse(error.category)
			return parsed.success ? parsed.data : 'invalid-input'
		}
		if (error instanceof CustodyError) {
			const normalized = normalizeCustodyError(error)
			if (normalized.category === 'admission-denied') return 'capacity'
			if (normalized.category === 'owner-mismatch' || normalized.category === 'binding-mismatch' || normalized.category === 'not-found') {
				return 'ownership-mismatch'
			}
			return normalized.category === 'storage-fault' ? 'transport' : 'invalid-input'
		}
		if (error instanceof SwarmError) return normalizeSwarmError(error).category === 'container-action' ? 'provider-refused' : 'transport'
	} catch {}
	return 'transport'
}
async function sanitized<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation()
	} catch (error) {
		throw new ExecutionContractError(category(error))
	}
}
async function current(access: ExecutionAccess): Promise<void> {
	try {
		access.signal.throwIfAborted()
		await access.assertCurrent()
		access.signal.throwIfAborted()
	} catch {
		throw new ExecutionContractError('ownership-mismatch')
	}
}
function observation(
	state: ExecutionObservation['state'],
	artifact: ExecutionObservation['artifact'] = null,
	failure: ExecutionObservation['failure'] = null,
): ExecutionObservation {
	return { state, artifact, failure, health: null }
}

export async function createSwarmVmExecutionProvider(
	options: SwarmVmExecutionProviderOptions,
): Promise<ExecutionProviderModule<'swarmvm-execution', SwarmVmTarget>> {
	const config: SwarmVmConfig = (() => {
		try {
			const rawRecipe = JSON.stringify(options.config.recipe)
			const parsed = parse(swarmVmConfigSchema, options.config)
			if (hash(rawRecipe) !== parsed.recipeDigest) throw new ExecutionContractError('invalid-input')
			Object.freeze(parsed.recipe)
			return Object.freeze(parsed)
		} catch {
			throw new ExecutionContractError('invalid-input')
		}
	})()
	const key = await crypto.subtle.importKey('raw', config.encryptionKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
	const custody = new CustodyStore({
		db: options.database,
		installationId: config.installationId,
		poolBindingId: config.poolBindingReference,
		leaseKey: key,
	})
	const artifacts = new SwarmVmArtifacts(options.database, config.installationId, config.recipeDigest)
	const client = options.client
		?? new SwarmClient({
			baseOrigin: config.apiOrigin,
			apiToken: config.apiToken,
			fetch: (url, init) => fetch(url, init),
			maxBodyBytes: TRANSPORT_BYTES,
			maxLineBytes: TRANSPORT_BYTES,
		})
	const owned = new Map<string, { admission: Admission; begin: ReturnType<typeof beginRequest> }>()
	const validateRecord = (record: CustodyRecord): CustodyRecord => {
		parse(providerAttemptSchema, record.attempt)
		if (record.input !== null) {
			const input = parse(checkSchema, record.input)
			if (input.recipeDigest !== config.recipeDigest || JSON.stringify(input.recipe) !== JSON.stringify(config.recipe)) {
				throw new ExecutionContractError('incompatible')
			}
		}
		return record
	}
	const readRecord = async (handle: CustodyHandle): Promise<CustodyRecord> => validateRecord(await custody.read(handle))
	const broker = async (row: CustodyRecord, request: BrokerRequest, signal: AbortSignal): Promise<BrokerReceipt> => {
		if (row.containerId === null) throw new ExecutionContractError('ownership-mismatch')
		const result = await client.exec(row.containerId, await custody.lease(row.handle), {
			command: brokerCommand(config.brokerPath, request),
			timeoutSeconds: 600,
		}, { signal })
		if (
			result.state !== 'exited' || result.exitCode !== 0 || result.reason !== null || result.stderr.length !== 0
			|| result.stdout.length > TRANSPORT_BYTES
		) throw new ExecutionContractError('provider-refused')
		return validateReceipt(parseJson(strictText(result.stdout)), request, config)
	}
	const complete = async (
		row: CustodyRecord,
		admission: Admission,
		begin: ReturnType<typeof beginRequest>,
		receipt: BrokerReceipt,
		signal: AbortSignal,
	) => {
		if (receipt.state !== 'completed' || !receipt.workloadClosed || receipt.exitCode === null) throw new ExecutionContractError('provider-refused')
		let content: Uint8Array | null = null
		if (receipt.exitCode === 0) {
			if (receipt.artifact === null) throw new ExecutionContractError('provider-refused')
			const chunks: Uint8Array[] = []
			let offset = 0
			while (offset < receipt.artifact.bytes) {
				const fragment = await broker(row, { ...binding(begin), action: 'artifact', offset }, signal)
				if (
					fragment.state !== 'completed' || !fragment.workloadClosed || fragment.exitCode !== 0 || fragment.data === null
					|| fragment.artifact?.digest !== receipt.artifact.digest || fragment.artifact.bytes !== receipt.artifact.bytes
				) throw new ExecutionContractError('provider-refused')
				const bytes = decodeChunk(fragment.data)
				if (bytes.length === 0 || offset + bytes.length > receipt.artifact.bytes) throw new ExecutionContractError('provider-refused')
				chunks.push(bytes)
				offset += bytes.length
			}
			content = joinBytes(chunks)
			if (hash(content) !== receipt.artifact.digest) throw new ExecutionContractError('provider-refused')
		} else if (receipt.artifact !== null) throw new ExecutionContractError('provider-refused')
		await artifacts.persist(row, content)
		await custody.complete(admission)
		owned.delete(row.handle.reference)
	}
	const cleanup = async (handle: CustodyHandle, access: ExecutionAccess): Promise<'confirmed' | 'unknown'> => {
		if ((await custody.tombstone(handle)).active) return 'unknown'
		if (await custody.stopped(handle) === 'confirmed') return 'confirmed'
		const row = await readRecord(handle)
		if (!row.owned || row.containerId === null || row.inputHash === null || row.input === null) return 'unknown'
		const input = parse(checkSchema, row.input)
		const begin = beginRequest(handle.reference, row.inputHash, input)
		let admission: Admission
		try {
			admission = await custody.admit(handle, 'cleanup', await requestDigest({ ...binding(begin), action: 'terminate-and-delete' }))
		} catch {
			return 'unknown'
		}
		let sent = false
		try {
			await current(access)
			custody.markSent(admission)
			sent = true
			const terminated = await broker(row, { ...binding(begin), action: 'terminate' }, access.signal)
			if (terminated.state !== 'terminated' || !terminated.workloadClosed) return 'unknown'
			await current(access)
			if (await client.delete(row.containerId, await custody.lease(handle), access.signal) !== 'confirmed') return 'unknown'
			let absent = false
			try {
				await client.get(row.containerId, access.signal)
			} catch (error) {
				const normalized = normalizeSwarmError(error)
				absent = normalized.category === 'container-action' && normalized.status === 400 && normalized.reasons?.includes('container-not-found') === true
			}
			if (!absent) return 'unknown'
			await custody.completeCleanup(admission, 'deleted')
			return await custody.stopped(handle)
		} catch {
			if (!sent) await custody.closeNotSent(admission)
			return 'unknown'
		}
	}
	const inspect = async (handle: CustodyHandle, signal: AbortSignal): Promise<ExecutionObservation> => {
		signal.throwIfAborted()
		let row = await readRecord(handle)
		const owner = owned.get(handle.reference)
		if (row.activeAdmissionId !== null && owner !== undefined && owner.admission.id === row.activeAdmissionId) {
			try {
				const status = await broker(row, { ...binding(owner.begin), action: 'status' }, signal)
				if (status.state === 'completed' && status.workloadClosed) await complete(row, owner.admission, owner.begin, status, signal)
			} catch {}
			row = await readRecord(handle)
		}
		const result = await artifacts.read(row)
		if (row.activeAdmissionId !== null) return observation('unknown', null, { category: 'transport', resolution: 'operator' })
		if (row.tombstoned) {
			return observation(
				await custody.stopped(handle) === 'confirmed' ? 'stopped' : 'unknown',
				result?.artifact ?? null,
				await custody.stopped(handle) === 'confirmed' ? null : { category: 'cleanup-unconfirmed', resolution: 'operator' },
			)
		}
		if (result !== null) {
			return observation(result.outcome, result.artifact, result.outcome === 'failed' ? { category: 'command-failed', resolution: 'none' } : null)
		}
		return observation(row.inputHash === null ? 'prepared' : 'pending')
	}
	return createExecutionProvider({
		id: SWARM_VM_PROVIDER_ID,
		target: { version: 1, encode: (value: SwarmVmTarget) => parse(swarmVmTargetSchema, value), decode: (value) => parse(swarmVmTargetSchema, value) },
		handle: { version: 1, encode: (value: CustodyHandle) => parse(swarmVmHandleSchema, value), decode: (value) => parse(swarmVmHandleSchema, value) },
		prepare: (input) =>
			sanitized(async () => {
				const attempt = parse(providerAttemptSchema, input.attempt)
				if (
					attempt.installationId !== config.installationId || input.target.poolBindingReference !== config.poolBindingReference
				) throw new ExecutionContractError('ownership-mismatch')
				return custody.prepare({ attempt, target: { poolBindingId: input.target.poolBindingReference } })
			}),
		dispatch: (handle, input, access) =>
			sanitized(async () => {
				if (input.kind !== 'check') throw new ExecutionContractError('denied')
				if (hash(JSON.stringify(input.recipe)) !== config.recipeDigest) throw new ExecutionContractError('invalid-input')
				const check = parse(checkSchema, input)
				if (
					check.recipeDigest !== config.recipeDigest || JSON.stringify(check.recipe) !== JSON.stringify(config.recipe)
				) throw new ExecutionContractError('invalid-input')
				await custody.bindInput(handle, check)
				let row = await readRecord(handle)
				if (row.tombstoned) throw new ExecutionContractError('denied')
				if (row.activeAdmissionId !== null || await artifacts.read(row) !== null) return
				if (row.containerId === null) {
					const allocate = await custody.admit(
						handle,
						'allocate',
						await requestDigest({ start: true, clean: true, leaseTtlSeconds: config.leaseTtlSeconds }),
					)
					let sent = false
					try {
						await current(access)
						if ((await custody.read(handle)).tombstoned) {
							await custody.closeNotSent(allocate)
							return
						}
						custody.markSent(allocate)
						sent = true
						const acquired = parse(
							acquiredContainerSchema,
							await client.acquire({ start: true, clean: true, leaseTtlSeconds: config.leaseTtlSeconds }, access.signal),
						)
						await custody.completeAllocation(allocate, { containerId: acquired.id, lease: acquired.lease })
						row = await readRecord(handle)
						if (row.tombstoned) {
							await cleanup(handle, access)
							return
						}
						if (!acquired.current || acquired.dirty || acquired.status !== 'ACTIVE' || acquired.lockState !== 'reserved') {
							throw new ExecutionContractError('incompatible')
						}
					} catch (error) {
						if (!sent) await custody.closeNotSent(allocate)
						throw error
					}
				}
				if (row.inputHash === null) throw new ExecutionContractError('invalid-input')
				const begin = beginRequest(handle.reference, row.inputHash, check)
				const execute = await custody.admit(handle, 'execute', await requestDigest(begin))
				owned.set(handle.reference, { admission: execute, begin })
				let sent = false
				try {
					await current(access)
					if ((await custody.read(handle)).tombstoned) {
						await custody.closeNotSent(execute)
						owned.delete(handle.reference)
						await cleanup(handle, access)
						return
					}
					custody.markSent(execute)
					sent = true
					if (row.containerId === null) throw new ExecutionContractError('ownership-mismatch')
					const resource = parse(containerSchema, await client.get(row.containerId, access.signal))
					if (
						resource.id !== row.containerId || !resource.current || resource.dirty || resource.status !== 'ACTIVE' || resource.lockState !== 'reserved'
					) throw new ExecutionContractError('incompatible')
					const ready = await broker(row, begin, access.signal)
					if (ready.state !== 'ready' || !ready.workloadClosed) throw new ExecutionContractError('provider-refused')
					for (const fragment of sourceChunks(begin, check)) {
						await current(access)
						const uploaded = await broker(row, fragment, access.signal)
						if (uploaded.state !== 'ready' || !uploaded.workloadClosed) throw new ExecutionContractError('provider-refused')
					}
					await current(access)
					if ((await custody.read(handle)).tombstoned) {
						const status = await broker(row, { ...binding(begin), action: 'status' }, access.signal)
						if (status.state !== 'ready' || !status.workloadClosed) return
						await artifacts.persist(row, null)
						await custody.complete(execute)
						owned.delete(handle.reference)
						await cleanup(handle, access)
						return
					}
					const receipt = await broker(row, { ...binding(begin), action: 'run' }, access.signal)
					await complete(row, execute, begin, receipt, access.signal)
					if ((await custody.read(handle)).tombstoned) await cleanup(handle, access)
				} catch (error) {
					if (!sent) {
						await custody.closeNotSent(execute)
						owned.delete(handle.reference)
					}
					throw error
				}
			}),
		inspect: (handle, signal) => sanitized(() => inspect(handle, signal)),
		readArtifact: (handle, signal) =>
			sanitized(async () => {
				signal.throwIfAborted()
				const result = await artifacts.read(await readRecord(handle))
				if (result?.content === null || result === null) throw new ExecutionContractError('incompatible')
				signal.throwIfAborted()
				return result.content
			}),
		renew: (handle, access) =>
			sanitized(async () => {
				await current(access)
				const row = await readRecord(handle)
				if (row.tombstoned) return 'expired'
				if (await artifacts.read(row) !== null || row.containerId === null && row.activeAdmissionId === null) return 'not-required'
				if (row.activeAdmissionId !== null || row.containerId === null) return 'unknown'
				const admission = await custody.admit(handle, 'renew', await requestDigest({ action: 'renew', reference: handle.reference }))
				let sent = false
				try {
					await current(access)
					if ((await custody.read(handle)).tombstoned) {
						await custody.closeNotSent(admission)
						return 'expired'
					}
					custody.markSent(admission)
					sent = true
					const renewed = parse(containerSchema, await client.renew(row.containerId, await custody.lease(handle), access.signal))
					if (renewed.id !== row.containerId || renewed.lockState !== 'reserved') return 'unknown'
					await custody.complete(admission)
					return 'renewed'
				} catch {
					if (!sent) await custody.closeNotSent(admission)
					return 'unknown'
				}
			}),
		stop: (handle, access) => sanitized(() => cleanup(handle, access)),
		forward: () =>
			sanitized(async () => {
				throw new ExecutionContractError('denied')
			}),
		inventory: (scope, signal) =>
			sanitized(async () => {
				signal.throwIfAborted()
				const parsed = parse(z.strictObject({ installationId: uuidSchema, after: uuidSchema.optional(), limit: z.number().int().min(1).max(100) }), scope)
				if (parsed.installationId !== config.installationId) throw new ExecutionContractError('ownership-mismatch')
				const records = await custody.inventory({ ...(parsed.after === undefined ? {} : { after: parsed.after }), limit: parsed.limit + 1 })
				const page = records.slice(0, parsed.limit).map(validateRecord)
				return {
					items: await Promise.all(
						page.map(async (record) => ({ handle: record.handle, attempt: record.attempt, observation: await inspect(record.handle, signal) })),
					),
					next: records.length > parsed.limit ? page.at(-1)?.handle.reference ?? null : null,
				}
			}),
	})
}
