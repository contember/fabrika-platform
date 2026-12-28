// The Worker of `packed-contract.test.ts`: reads a stored contract as Control does and packs it again.

import { contractDigest } from '@fabrika/auth-core'
import { parseStoredArtifact } from '../../approval/formats'
import { packContract } from '../../approval/packed-contract'

export default {
	async fetch(request: Request): Promise<Response> {
		if (request.method !== 'POST') return new Response('ready')
		try {
			const { contract } = parseStoredArtifact(await request.json())
			return Response.json({ digest: contractDigest(contract), packed: packContract(contract) })
		} catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : 'unknown' })
		}
	},
}
