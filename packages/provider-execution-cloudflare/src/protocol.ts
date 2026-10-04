import { ExecutionContractError } from '@fabrika/provider-contract'
import { z } from 'zod'
import { attemptSchema, BASE_BUN_VERSION, checkSchema, digestSchema, hash, parse, uuidSchema } from './schemas'

export const jobSchema = z.object({
	reference: uuidSchema,
	attempt: attemptSchema,
	input: checkSchema,
	inputDigest: digestSchema,
}).strict().refine((value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 256_000)
export type BrokerJob = z.infer<typeof jobSchema>
export const executeRequestSchema = z.object({ owner: uuidSchema, job: jobSchema }).strict()
export type ExecuteRequest = z.infer<typeof executeRequestSchema>
export const terminateRequestSchema = z.object({ reference: uuidSchema, owner: uuidSchema }).strict()
export type TerminateRequest = z.infer<typeof terminateRequestSchema>
export const terminationSchema = z.object({ terminated: z.literal(true) }).strict()

export const receiptSchema = z.object({
	reference: uuidSchema,
	operationId: uuidSchema,
	attemptId: uuidSchema,
	inputDigest: digestSchema,
	requestDigest: digestSchema,
	baseImage: z.string(),
	brokerSourceDigest: digestSchema,
	bunVersion: z.literal(BASE_BUN_VERSION),
	uid: z.literal(2023),
	workloadClosed: z.literal(true),
	exitCode: z.number().int().min(0).max(255),
	outcome: z.enum(['completed', 'aborted']),
	abortReason: z.enum(['timeout', 'stdio-overflow']).nullable(),
	artifact: z.object({ digest: digestSchema, bytes: z.number().int().min(1).max(1_000_000) }).strict().nullable(),
}).strict().refine((value) => (value.outcome === 'completed') === (value.abortReason === null))

export interface PrivateContainerPort {
	/** The recorded DO owner durably closes custody; losing the RPC response grants no new send. */
	execute(request: ExecuteRequest): Promise<void>
	terminate(request: TerminateRequest): Promise<unknown>
}

export async function assertExecutionKey(configured: unknown, presented: unknown): Promise<void> {
	if (typeof configured !== 'string' || configured.length < 32 || typeof presented !== 'string' || presented.length > 4096) {
		throw new ExecutionContractError('denied')
	}
	const expected = await hash(configured)
	const actual = await hash(presented)
	let different = 0
	for (let index = 0; index < expected.length; index++) different |= expected.charCodeAt(index) ^ actual.charCodeAt(index)
	if (different !== 0) throw new ExecutionContractError('denied')
}

export async function boundedBytes(body: ReadableStream<Uint8Array> | null, maximum: number): Promise<Uint8Array> {
	if (!body) throw new ExecutionContractError('invalid-input')
	const reader = body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const next = await reader.read()
			if (next.done) break
			size += next.value.byteLength
			if (size > maximum) throw new ExecutionContractError('invalid-input')
			chunks.push(next.value)
		}
	} catch (error) {
		await reader.cancel().catch(() => {})
		throw error
	} finally {
		reader.releaseLock()
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}

export async function readReceipt(response: Response) {
	if (response.status !== 200) throw new ExecutionContractError('transport')
	const bytes = await boundedBytes(response.body, 4096)
	return parse(receiptSchema, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
}
