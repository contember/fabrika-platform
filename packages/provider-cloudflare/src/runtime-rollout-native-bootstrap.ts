import type { D1Database } from '@cloudflare/workers-types'
import { WorkerEntrypoint } from 'cloudflare:workers'

// Establish the cyclic DATA binding before the full trusted version receives authority.
export class Data extends WorkerEntrypoint<{ DB: D1Database }> {
	async execute(_request: unknown): Promise<never> {
		throw new Error('Trusted candidate is not active')
	}
}

export default {
	fetch(): Response {
		return new Response(null, { status: 404 })
	},
}
