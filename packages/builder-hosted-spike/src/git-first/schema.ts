import type { AppGates } from '@fabrika/auth'
import { createBuilderGates } from '../schema'

export { builderSchema as gitBuilderSchema } from '../schema'

export function createGitBuilderGates(resource: string): AppGates {
	return {
		rules: [
			{ path: '/.well-known/oauth-protected-resource/mcp', kind: 'public' },
			...createBuilderGates(resource).rules,
		],
	}
}
