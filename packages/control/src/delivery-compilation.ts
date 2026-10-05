import {
	assertDeliverySourceObservation,
	parseCreateDeliveryPublicationRequest,
	parseDeliveryRegistrationIdentity,
	parseDeliverySourceBinding,
	parseDeliverySourceObservation,
} from '@fabrika/control-contract'
import { z } from 'zod'
import type { DeliverySourceCompilerPort } from './source-connection-port'

export const READ_ONLY_DELIVERY_COMPILATION = 'readonly-deterministic'

/** Operator assertion: no execution, allocation or external writes; identical revisions produce identical output. */
export interface DeliveryCompilationManifest {
	readonly compilationSemantics?: typeof READ_ONLY_DELIVERY_COMPILATION
}

export function readOnlyDeliveryCompiler(compiler: DeliverySourceCompilerPort): boolean {
	return 'compilationSemantics' in compiler && compiler.compilationSemantics === READ_ONLY_DELIVERY_COMPILATION
}

const reservationSchema = z.object({
	input: z.unknown().transform(parseCreateDeliveryPublicationRequest),
	source: z.unknown().transform(parseDeliverySourceBinding),
	registration: z.unknown().transform(parseDeliveryRegistrationIdentity),
	observation: z.unknown().transform(parseDeliverySourceObservation),
	timestamp: z.number().int().nonnegative(),
}).strict()

export function parseDeliveryCompilationReservation(value: unknown) {
	const reservation = reservationSchema.parse(value)
	assertDeliverySourceObservation(reservation.source, reservation.registration, reservation.observation)
	return reservation
}
