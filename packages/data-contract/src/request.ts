import { z } from 'zod'
import { mutateCommandSchema, transitionCommandSchema } from './mutation.js'
import { stableIdSchema } from './primitives.js'
import { querySchema } from './query.js'

export const capabilitySchema = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
export const queryCommandSchema = z.strictObject({ type: z.literal('query'), query: querySchema })
export const dataCommandSchema = z.discriminatedUnion('type', [queryCommandSchema, mutateCommandSchema, transitionCommandSchema])
export const dataRequestSchema = z.strictObject({
	version: z.literal(1),
	capability: capabilitySchema,
	requestId: stableIdSchema,
	command: dataCommandSchema,
})

export type QueryCommand = z.infer<typeof queryCommandSchema>
export type DataCommand = z.infer<typeof dataCommandSchema>
export type DataRequest = z.infer<typeof dataRequestSchema>
