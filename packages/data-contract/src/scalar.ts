import { z } from 'zod'
import { DATA_LIMITS } from './limits.js'
import { nameSchema, uniqueItems } from './primitives.js'

export const scalarSchema = z.discriminatedUnion('type', [
	z.strictObject({ type: z.literal('text'), maxLength: z.int().positive().max(DATA_LIMITS.maxTextLength) }),
	z.strictObject({ type: z.literal('integer'), min: z.int32(), max: z.int32() }).refine(value => value.min <= value.max, 'Invalid integer range'),
	z.strictObject({ type: z.literal('boolean') }),
	z.strictObject({ type: z.literal('decimal'), precision: z.int().min(1).max(15), scale: z.int().min(0).max(6) })
		.refine(value => value.scale <= value.precision, 'Scale exceeds precision'),
	z.strictObject({ type: z.literal('time') }),
	z.strictObject({
		type: z.literal('enum'),
		values: z.array(nameSchema).min(1).max(DATA_LIMITS.maxEnumValues).refine(uniqueItems, 'Duplicate enum values'),
	}),
	z.strictObject({
		type: z.literal('json'),
		maxBytes: z.int().positive().max(DATA_LIMITS.maxJsonBytes),
		maxDepth: z.int().positive().max(DATA_LIMITS.maxJsonDepth),
	}),
])

export type Scalar = z.infer<typeof scalarSchema>
