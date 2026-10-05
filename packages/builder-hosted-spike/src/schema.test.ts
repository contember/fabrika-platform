import type { AuthContext, AuthContextAuthentication, DownstreamDelegationGrant, Scope } from '@fabrika/auth'
import { type PermissionEntry, permits } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { canCreateWithBinding } from './bindings'
import { requireCreationPermission, requireDownstreamConsent, requireInteractiveSession, requireMcpOAuth } from './consumer/authorization'
import { parsePreviewOrigin, publicConfigSchema } from './consumer/config'
import {
	applyChangesInputSchema,
	createProjectInputSchema,
	createPullRequestInputSchema,
	deliveryApprovalInputSchema,
	deployEnvironmentInputSchema,
	feedbackInputSchema,
	readFilesInputSchema,
	revisionOperationInputSchema,
} from './consumer/inputs'
import { testBinding } from './consumer/test-harness'
import { builderSchema, createBuilderGates } from './schema'

const projectId = '0199a644-3300-7000-8000-000000000001'
const revisionId = '0199a644-3300-7000-8000-000000000002'
const plan = { summary: 'A bounded change.', decisions: [], acceptance: ['The form persists requests.'] }
const nativeSession: AuthContextAuthentication = { kind: 'session', sessionId: 'session-1' }
const targetGrant: DownstreamDelegationGrant = {
	app: 'vozka',
	resource: 'https://console.example.test/api/rpc',
	permissions: [{ action: 'source.pull-request.create', scope: { type: 'app', value: 'requests' } }],
	targets: [{ action: 'source.pull-request.create', target: { appId: 'requests', env: 'stage' } }],
}
const oauth: AuthContextAuthentication = {
	kind: 'oauth',
	clientId: 'https://managed.example.test/client.json',
	grantId: 'grant-1',
	scopes: ['builder'],
	downstream: [targetGrant],
}

function context(authentication: AuthContextAuthentication, can: (action: string, scope?: Scope) => boolean = () => true): AuthContext {
	return {
		ok: true,
		principal: { id: 'person-1', type: 'user', label: 'Reviewer' },
		authentication,
		can,
		scopedTo: () => [],
		audit: async () => {},
	}
}

test('user identity does not substitute for native session provenance', () => {
	expect(requireInteractiveSession(context(nativeSession))).toBe('person-1')
	const nonInteractive: AuthContextAuthentication[] = [oauth, { kind: 'legacy' }, { kind: 'credential', credentialId: 'key-1' }]
	for (const authentication of nonInteractive) {
		expect(() => requireInteractiveSession(context(authentication))).toThrow('interactive session')
	}
	expect(() => requireInteractiveSession({ ...context(nativeSession), principal: { id: 'machine', type: 'service', label: 'Machine' } })).toThrow()
	expect(() => requireMcpOAuth(context(nativeSession))).toThrow('OAuth')
	expect(requireMcpOAuth(context(oauth))).toBe('person-1')
})

test('creation checks organization permission without requiring global project read', () => {
	const caller = context(oauth, (action, scope) => action === 'project.create' && scope?.type === 'organization' && scope.value === 'acme')
	expect(requireCreationPermission(caller, 'acme')).toBe('person-1')
	expect(() => requireCreationPermission(caller, 'foreign')).toThrow()
})

test('declared binding scope uses project.create for selected grants and preserves global project wildcard authority', () => {
	const selected = testBinding()
	const foreign = testBinding('foreign-application')
	const entries: PermissionEntry[] = [{ action: 'project.create', scope: { type: 'binding', value: selected.id }, source: 'grant' }]
	const scoped = context(oauth, (action, scope) => permits(entries, action, scope))
	expect(builderSchema.scopes.some((scope) => scope.type === 'binding')).toBe(true)
	expect(builderSchema.actions.some(({ action }) => action === 'project.create')).toBe(true)
	expect(builderSchema.actions.map(({ action }) => action)).not.toContain('binding.select')
	expect(scoped.can('project.create')).toBe(false)
	expect(canCreateWithBinding(scoped, selected)).toBe(true)
	expect(canCreateWithBinding(scoped, foreign)).toBe(false)
	const globalEntries: PermissionEntry[] = [{ action: 'project.*', scope: null, source: 'grant' }]
	const global = context(oauth, (action, scope) => permits(globalEntries, action, scope))
	expect(global.can('project.create')).toBe(true)
	expect(canCreateWithBinding(global, selected)).toBe(true)
	expect(canCreateWithBinding(global, foreign)).toBe(true)
})

test('binding consent cannot combine unrelated app/environment or permission grants', () => {
	const caller = context(oauth)
	expect(requireDownstreamConsent(caller, targetGrant)).toBe('person-1')
	expect(() => requireDownstreamConsent(caller, { ...targetGrant, resource: 'https://other.example.test/api/rpc' })).toThrow('consent')
	expect(() =>
		requireDownstreamConsent(caller, {
			...targetGrant,
			targets: [{ action: 'source.pull-request.create', target: { appId: 'requests', env: 'prod' } }],
		})
	).toThrow('consent')
	expect(() => requireDownstreamConsent(context({ ...oauth, downstream: [] }), targetGrant)).toThrow('consent')
})

test('tool inputs cannot choose repository, host, target, approval evidence or internal execution paths', () => {
	const create = { bindingId: 'requests-stage', name: 'Requests', brief: 'A team form.', plan, idempotencyKey: 'create:1' }
	expect(createProjectInputSchema.parse(create).bindingId).toBe('requests-stage')
	for (
		const extra of [{ repoUrl: 'https://github.com/foreign/repo' }, { appId: 'foreign' }, { origin: 'https://foreign.test' }, {
			namespaceId: 'foreign',
		}]
	) {
		expect(createProjectInputSchema.safeParse({ ...create, ...extra }).success).toBe(false)
	}
	expect(createProjectInputSchema.safeParse({ ...create, bindingId: 'https://foreign.test' }).success).toBe(false)
	const operation = { projectId, revisionId, idempotencyKey: 'check:1' }
	expect(revisionOperationInputSchema.safeParse(operation).success).toBe(true)
	expect(revisionOperationInputSchema.safeParse({ ...operation, container: 'iam' }).success).toBe(false)
	expect(createPullRequestInputSchema.safeParse({ ...operation, title: 'Bounded change', body: '', decision: { outcome: 'allowed' } }).success).toBe(
		false,
	)
	expect(deployEnvironmentInputSchema.safeParse({ projectId, publicationId: revisionId, idempotencyKey: 'deploy:1', env: '../prod' }).success).toBe(
		false,
	)
})

test('source input rejects traversal, duplicate paths and compiler-owned files', () => {
	for (const path of ['../../iam.env', '.github/workflows/publish.yml', 'fabrika.config.ts', 'package.json']) {
		expect(readFilesInputSchema.safeParse({ projectId, revisionId, paths: [path] }).success).toBe(false)
	}
	expect(readFilesInputSchema.safeParse({ projectId, revisionId, paths: ['src/app.ts', 'src/app.ts'] }).success).toBe(false)
	expect(
		applyChangesInputSchema.safeParse({
			projectId,
			baseRevision: revisionId,
			changes: [{ path: 'src/app.ts', content: '' }, { path: 'src/app.ts', content: '' }],
			plan,
		}).success,
	).toBe(false)
	for (const content of ['a\u0000b', 'ě'.repeat(16_001)]) {
		expect(applyChangesInputSchema.safeParse({ projectId, baseRevision: revisionId, changes: [{ path: 'src/app.ts', content }], plan }).success).toBe(
			false,
		)
	}
})

test('feedback and Control approval have disjoint input contracts', () => {
	const feedback = { projectId, revisionId, decision: 'approve', note: 'Tried the form.' }
	expect(feedbackInputSchema.safeParse(feedback).success).toBe(true)
	expect(deliveryApprovalInputSchema.safeParse(feedback).success).toBe(false)
	expect(deliveryApprovalInputSchema.safeParse({ decisionId: 'decision-1', outcome: 'approved', reviewerId: 'someone-else' }).success).toBe(false)
	expect(feedbackInputSchema.safeParse({ ...feedback, policyRevision: 1 }).success).toBe(false)
})

const publicConfig = {
	environment: 'prod',
	organization: 'acme',
	builderOrigin: 'https://builder.example.test',
	iamIssuer: 'https://iam.example.test',
	controlOrigin: 'https://console.example.test',
}

test('literal public origins have local-only HTTP and distinct trusted/preview origins', () => {
	const config = publicConfigSchema.parse(publicConfig)
	expect(parsePreviewOrigin('https://p1.preview.example.test', config)).toBe('https://p1.preview.example.test')
	for (
		const origin of [
			'https://*.preview.example.test',
			'https://{projectId}.preview.test',
			config.builderOrigin,
			config.iamIssuer,
			config.controlOrigin,
			'http://p1.localhost:18080',
			'https://preview.test/path',
		]
	) {
		expect(() => parsePreviewOrigin(origin, config)).toThrow()
	}
	expect(publicConfigSchema.safeParse({ ...publicConfig, environment: 'local' }).success).toBe(false)
	expect(publicConfigSchema.safeParse({ ...publicConfig, builderOrigin: 'http://builder.localhost:18080' }).success).toBe(false)
	const local = publicConfigSchema.parse({
		...publicConfig,
		environment: 'local',
		builderOrigin: 'http://builder.localhost:18080',
		iamIssuer: 'http://iam.localhost:18080',
		controlOrigin: 'http://console.localhost:18080',
	})
	expect(parsePreviewOrigin('http://p1.localhost:18080', local)).toBe('http://p1.localhost:18080')
	expect(() => parsePreviewOrigin('https://public.example.test', local)).toThrow()
})

test('MCP and native UI gates have distinct authentication profiles without service-key fallback', () => {
	const gates = createBuilderGates('https://builder.example.test/mcp')
	expect(gates.rules.find((rule) => rule.path === '/mcp')).toEqual({
		path: '/mcp',
		kind: 'oauth',
		resource: 'https://builder.example.test/mcp',
		scopes: ['builder'],
	})
	expect(gates.rules.some((rule) => rule.kind === 'service')).toBe(false)
	expect(gates.rules.find((rule) => rule.path === '/api/*')?.kind).toBe('human')
	expect(() => createBuilderGates('https://builder.example.test/other')).toThrow()
	expect(() => createBuilderGates('https://builder.example.test/mcp?resource=other')).toThrow()
	expect(builderSchema.scopes.some((scope) => scope.type === 'organization')).toBe(true)
	expect(builderSchema.roles.developer.permissions).not.toContain('project.pull-request.merge')
	expect(builderSchema.roles.developer.permissions).not.toContain('project.deploy')
})
