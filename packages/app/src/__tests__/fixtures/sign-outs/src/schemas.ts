import { z } from 'zod/v4'

export const Nothing = z.strictObject({})
export const Person = z.strictObject({ personId: z.string() })
export const Started = z.strictObject({ requestId: z.string(), confirmedAt: z.nullable(z.number()) })
export const Whoami = z.strictObject({ id: z.string() })
