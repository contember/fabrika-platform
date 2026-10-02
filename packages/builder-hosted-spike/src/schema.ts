import type { AppGates, AppSchema } from '@fabrika/auth-core'

export const BUILDER_APP_ID = 'fabrika-builder-spike'
export const RUNTIME_APP_ID = 'fabrika-builder-runtime-spike'
export const BUILDER_ORIGIN = 'http://builder.fabrika.localhost:18080'
export const PREVIEW_ORIGIN = 'http://preview.fabrika.localhost:18080'
export const STAGING_ORIGIN = 'http://staging.fabrika.localhost:18080'

export const builderSchema: AppSchema = {
	scopes: [{ type: 'project', label: 'Application project' }],
	actions: [
		{ action: 'project.create', description: 'Create an application project' },
		{ action: 'project.read', description: 'Read source, checks and review' },
		{ action: 'project.write', description: 'Edit application source and run checks' },
		{ action: 'project.review', description: 'Review an exact application revision' },
		{ action: 'project.publish', description: 'Publish an approved revision to local staging' },
	],
	roles: {
		developer: { name: 'Developer', permissions: ['project.read', 'project.write', 'project.publish'] },
		reviewer: { name: 'Reviewer', permissions: ['project.read', 'project.review'] },
	},
}

export const runtimeSchema: AppSchema = {
	scopes: [{ type: 'project', label: 'Application project' }],
	actions: [{ action: 'runtime.read', description: 'Use a preview or staging application' }],
	roles: { user: { name: 'Application user', permissions: ['runtime.read'] } },
}

export const builderGates: AppGates = {
	rules: [
		{ path: '/healthz', kind: 'public' },
		{ path: '/mcp', kind: 'service' },
		{ path: '/api/*', kind: 'service' },
		{ path: '/api/*', kind: 'human' },
		{ path: '/*', kind: 'human' },
	],
}

export const runtimeGates: AppGates = {
	rules: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }],
}
