import { type AppGates, type AppSchema, isOAuthResourceUri } from '@fabrika/auth-core'

export const BUILDER_APP_ID = 'fabrika-builder-spike'
export const RUNTIME_APP_ID = 'fabrika-builder-runtime-spike'
export const BUILDER_ORIGIN = 'http://builder.fabrika.localhost:18080'
export const PREVIEW_ORIGIN = 'http://preview.fabrika.localhost:18080'
export const STAGING_ORIGIN = 'http://staging.fabrika.localhost:18080'

export const builderSchema = {
	scopes: [{ type: 'organization', label: 'Organization' }, { type: 'binding', label: 'Operator-configured binding' }, {
		type: 'project',
		label: 'Application project',
	}],
	actions: [
		{ action: 'project.create', description: 'Create an application project' },
		{ action: 'project.read', description: 'Read source, checks and review' },
		{ action: 'project.write', description: 'Edit application source and run checks' },
		{ action: 'project.review', description: 'Review an exact application revision' },
		{ action: 'project.pull-request.create', description: 'Request bounded source publication and a pull request' },
		{ action: 'project.pull-request.merge', description: 'Request merging an exact pull request head' },
		{ action: 'project.deploy', description: 'Request deployment to an authorized configured environment' },
	],
	roles: {
		creator: { name: 'Project creator', permissions: ['project.create'] },
		developer: { name: 'Developer', permissions: ['project.read', 'project.write', 'project.pull-request.create'] },
		reviewer: { name: 'Reviewer', permissions: ['project.read', 'project.review'] },
	},
} satisfies AppSchema

export const runtimeSchema: AppSchema = {
	scopes: [{ type: 'project', label: 'Application project' }],
	actions: [{ action: 'runtime.read', description: 'Use a preview or staging application' }],
	roles: { user: { name: 'Application user', permissions: ['runtime.read'] } },
}

export function createBuilderGates(resource: string): AppGates {
	if (!isOAuthResourceUri(resource) || new URL(resource).pathname !== '/mcp' || new URL(resource).search !== '') {
		throw new Error('Configure the exact builder MCP resource URI')
	}
	return {
		rules: [
			{ path: '/healthz', kind: 'public' },
			{ path: '/mcp', kind: 'oauth', resource, scopes: ['builder'] },
			{ path: '/api/*', kind: 'human' },
			{ path: '/*', kind: 'human' },
		],
	}
}

export const builderGates = createBuilderGates(`${BUILDER_ORIGIN}/mcp`)

export const runtimeGates: AppGates = {
	rules: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }],
}
