import { z } from 'zod/v4'

export const ById = z.strictObject({ id: z.string().min(1) })
export const Ids = z.strictObject({ ids: z.array(z.string()) })
export const Draft = z.strictObject({ id: z.string().min(1), subject: z.string().min(1) })
export const Created = z.strictObject({ id: z.string() })
export const Held = z.strictObject({ held: z.array(z.string()) })
