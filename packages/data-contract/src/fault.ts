import { z } from 'zod'

export const dataFaultCodeSchema = z.enum([
	'invalid_input',
	'unauthenticated',
	'forbidden',
	'not_found',
	'conflict',
	'too_large',
	'quota',
	'unavailable',
])
export const dataFaultSchema = z.strictObject({ code: dataFaultCodeSchema, message: z.string().min(1).max(200) })

export type DataFaultCode = z.infer<typeof dataFaultCodeSchema>
export type DataFault = z.infer<typeof dataFaultSchema>

export const DATA_FAULT_HTTP_STATUS: Readonly<Record<DataFaultCode, number>> = Object.freeze({
	invalid_input: 400,
	unauthenticated: 401,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	too_large: 413,
	quota: 429,
	unavailable: 503,
})
