import { defineApp } from '@fabrika/provider-zerops'
import { notesGates } from './fabrika.gates'
import { NOTES_APP_ID, notesSchema } from './fabrika.schema'

export default defineApp({
	id: NOTES_APP_ID,
	schema: notesSchema,
	// Control injects FABRIKA_APP_ORIGIN from the stored app environment's public_origin.
	target: {
		platform: 'zerops',
		services: () => [
			{ hostname: 'notesdb', type: 'postgresql:single@18', profile: 'oltp-hobby', priority: 100 },
			{
				hostname: 'notesapi',
				type: 'alpine/bun@1.3',
				priority: 10,
				enableSubdomainAccess: false,
				minContainers: 1,
				maxContainers: 2,
			},
		],
		proxy: { upstream: 'notesapi:3000', gates: notesGates },
		deployService: 'notesapi',
		zeropsSetup: 'notesapi',
	},
})
