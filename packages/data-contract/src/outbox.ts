import { z } from 'zod'
import { jsonObjectSchema, stableIdSchema } from './primitives.js'

export const outboxEffectSchema = z.strictObject({ integrationId: stableIdSchema, payload: jsonObjectSchema })

export type OutboxEffect = z.infer<typeof outboxEffectSchema>
