import type { AppGates } from '@fabrika/auth'

export const notesGates: AppGates = {
	rules: [
		{ path: '/healthz', kind: 'public' },
		{ path: '/*', kind: 'human' },
	],
}
