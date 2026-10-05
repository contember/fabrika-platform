import {
	defaultDeliveryAutomationRules,
	type DeliveryMergeSubjectDto,
	type DeliveryPublicationIntentDto,
	deliveryPublicationIntentSha256,
	type DeliveryPullRequestSubjectDto,
	type DeliveryRegistrationIdentityDto,
	type DeliverySourceBindingDto,
	type DeliverySourceObservationDto,
	type DeliverySourceOperationIdentityDto,
	deliverySourceOperationRequestSha256,
	type DeliveryTrustedSourceBundleDto,
	deliveryTrustedSourceBundleSha256,
	evaluateDeliveryAutomation,
	resolveDeliveryPolicy,
} from '@fabrika/control-contract'
import { decodeZeropsSourceCredentialBundleV2, type SourceConnectionAdmin } from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { READ_ONLY_DELIVERY_COMPILATION, readOnlyDeliveryCompiler } from '../delivery-compilation'
import { createRuntime } from '../node/runtime'
import { zeropsDeliverySourceClient, zeropsSourceConnectionPort } from '../node/source-connection'
import type { SourceMergeMutationInput, SourcePublishRevisionInput, SourcePullRequestMutationInput } from '../source-connection-port'

const key = 'private-source-rpc-key-at-least-32-characters'
const processEnvironment = (origin: string): Record<string, string | undefined> => ({
	ENVIRONMENT: 'stage',
	FABRIKA_CONTROL_DATABASE_URL: 'postgres://user:password@127.0.0.1:1/control',
	FABRIKA_CONTROL_RUN_LOGS_BUCKET: 'run-logs',
	FABRIKA_CONTROL_RUN_LOGS_ACCESS_KEY_ID: 'access-key',
	FABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY: 'secret-key',
	FABRIKA_IAM_RPC_URL: 'http://iam:3000',
	FABRIKA_IAM_RPC_KEY: 'iam-private-key-at-least-32-characters',
	FABRIKA_ZEROPS_ACCESS_TOKEN: 'provider-token',
	FABRIKA_ZEROPS_SOURCE_URL: origin,
	FABRIKA_ZEROPS_SOURCE_RPC_KEY: key,
	FABRIKA_ZEROPS_CLIENT_ID: 'client',
	FABRIKA_ZEROPS_PROXY_BUILD_FROM_GIT: 'https://github.com/acme/platform',
	FABRIKA_ZEROPS_PROXY_IAM_URL: 'https://iam.test',
	FABRIKA_ZEROPS_PROXY_IAM_KEY: 'proxy-key',
	FABRIKA_DELIVERY_COMPILER_URL: 'http://builder:3000/private/compile',
	FABRIKA_DELIVERY_COMPILER_KEY: 'compiler-key-at-least-32-characters',
	FABRIKA_DELIVERY_COMPILER_SEMANTICS: READ_ONLY_DELIVERY_COMPILATION,
})

async function protocolFixture() {
	const now = Math.floor(Date.now() / 1000)
	const source: DeliverySourceBindingDto = {
		provider: 'zerops',
		connectionId: 'connection',
		installationId: 123,
		owner: 'acme',
		repository: 'app',
		ref: 'refs/heads/fabrika/revision',
		baseRef: 'refs/heads/main',
	}
	const registration: DeliveryRegistrationIdentityDto = { appId: 'app', env: 'stage', provider: 'zerops', sha256: 'a'.repeat(64) }
	const actor = { principalId: 'person', actorId: 'builder', delegationId: 'delegation' }
	const policy = resolveDeliveryPolicy({
		version: 1,
		revision: 1,
		organization: 'acme',
		updatedAt: now,
		updatedBy: 'admin',
		rules: { ...defaultDeliveryAutomationRules(), merge: { enabled: true, approvalRequired: false } },
	}, 'app')
	const base = 'b'.repeat(40)
	const head = 'c'.repeat(40)
	const bundleDraft: DeliveryTrustedSourceBundleDto = {
		version: 1,
		bundleId: 'publication',
		source,
		registration,
		modelPaths: ['src/app.ts'],
		compiledFiles: [{ path: 'package.json', content: '{"private":true}\n' }],
		sha256: '0'.repeat(64),
	}
	const trustedSourceBundle = { ...bundleDraft, sha256: await deliveryTrustedSourceBundleSha256(bundleDraft) }
	const commitIdentity = { name: 'Fabrika Delivery', email: 'delivery@fabrika.invalid', timestamp: now }
	const draft: DeliveryPublicationIntentDto = {
		publication: {
			publicationId: 'publication',
			revisionId: 'revision',
			source,
			registration,
			expectedBaseCommitSha: base,
			expectedHeadCommitSha: null,
			trustedConfigSha256: trustedSourceBundle.sha256,
			intentSha256: '0'.repeat(64),
		},
		modelFiles: [{ path: 'src/app.ts', content: 'export default 1\n' }],
		commit: { message: 'Exact revision', author: commitIdentity, committer: commitIdentity },
	}
	const intent = { ...draft, publication: { ...draft.publication, intentSha256: await deliveryPublicationIntentSha256(draft) } }
	const revision = { revisionId: 'revision', source, registration, baseCommitSha: base, commitSha: head }
	const publication = {
		operationId: 'publish',
		decisionId: 'publish-decision',
		publicationId: 'publication',
		actor,
		intentSha256: intent.publication.intentSha256,
		trustedConfigSha256: trustedSourceBundle.sha256,
		parentCommitSha: base,
		revision,
	}
	const publish: Omit<SourcePublishRevisionInput, 'signal'> = {
		operationId: 'publish',
		decisionId: 'publish-decision',
		publicationId: 'publication',
		sourceBinding: source,
		intent,
		trustedSourceBundle: { ...trustedSourceBundle, version: 1 },
		decision: evaluateDeliveryAutomation({
			decisionId: 'publish-decision',
			policy,
			subject: { kind: 'publish', publication: intent.publication },
			actor,
			now,
			expiresAt: now + 300,
		}),
	}
	const prSubject: DeliveryPullRequestSubjectDto = { kind: 'pull-request', revision, expectedCommitSha: head }
	const pr: Omit<SourcePullRequestMutationInput, 'signal'> = {
		operationId: 'pr',
		decisionId: 'pr-decision',
		sourceBinding: source,
		subject: { ...prSubject, kind: 'pull-request' },
		title: 'Revision',
		body: '',
		decision: evaluateDeliveryAutomation({
			decisionId: 'pr-decision',
			policy,
			subject: { ...prSubject, kind: 'pull-request' },
			actor,
			now,
			expiresAt: now + 300,
		}),
	}
	const prEvidence = { number: 1, headCommitSha: head, baseCommitSha: base, mergeCommitSha: null }
	const mergeSubject: DeliveryMergeSubjectDto = {
		kind: 'merge',
		revision,
		expectedCommitSha: head,
		pullRequest: prEvidence,
		checks: [],
		method: 'squash',
	}
	const merge: Omit<SourceMergeMutationInput, 'signal'> = {
		operationId: 'merge',
		decisionId: 'merge-decision',
		sourceBinding: source,
		subject: { ...mergeSubject, kind: 'merge', method: 'squash' },
		decision: evaluateDeliveryAutomation({
			decisionId: 'merge-decision',
			policy,
			subject: { ...mergeSubject, kind: 'merge', method: 'squash' },
			actor,
			now,
			expiresAt: now + 300,
		}),
	}
	const operation: DeliverySourceOperationIdentityDto = {
		operationId: 'publish',
		source,
		actor,
		requestSha256: await deliverySourceOperationRequestSha256(
			{
				kind: 'publish',
				request: { operationId: 'publish', decisionId: 'publish-decision', publicationId: 'publication' },
				intent,
			},
			source,
			actor,
		),
	}
	const observation: DeliverySourceObservationDto = {
		source,
		registration,
		observedAt: now,
		baseCommitSha: base,
		headCommitSha: head,
		requiredChecks: [],
		checks: [],
		pullRequest: prEvidence,
		protection: { baseCommitSha: base, headCommitSha: head, state: 'satisfied' },
	}
	return { source, registration, publish, publication, pr, prEvidence, merge, operation, actor, observation }
}

test('the Bun runtime sends all Delivery methods to the existing private Source endpoints with the operator RPC key', async () => {
	const f = await protocolFixture()
	const calls: { path: string; authorization: string | null; cookie: string | null; body: unknown }[] = []
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: async (request) => {
			const path = new URL(request.url).pathname
			const body: unknown = await request.json()
			calls.push({ path, authorization: request.headers.get('authorization'), cookie: request.headers.get('cookie'), body })
			if (path === '/v2/builder/publish') return Response.json(f.publication)
			if (path === '/v2/builder/pull-request') return Response.json({ operationId: 'pr', revisionId: 'revision', pullRequest: f.prEvidence })
			if (path === '/v2/builder/merge') {
				return Response.json({ operationId: 'merge', revisionId: 'revision', pullRequest: { ...f.prEvidence, mergeCommitSha: 'e'.repeat(40) } })
			}
			if (path === '/v2/builder/status') return Response.json({ ...f.operation, state: 'completed', operation: 'publish', result: f.publication })
			if (path === '/v2/builder/observe') return Response.json(f.observation)
			return new Response('unexpected path', { status: 404 })
		},
	})
	const runtime = createRuntime(processEnvironment(server.url.origin))
	try {
		expect(runtime.env.DELIVERY_SOURCE).toBe(runtime.sourceConnection)
		const { mutations, observations } = runtime.sourceConnection
		if (mutations === undefined || observations === undefined) throw new Error('runtime did not compose Delivery Source')
		const signal = new AbortController().signal
		expect(await mutations.publishRevision({ ...f.publish, trustedSourceBundle: { ...f.publish.trustedSourceBundle, version: 1 }, signal }))
			.toEqual(f.publication)
		expect((await mutations.createPullRequest({ ...f.pr, subject: { ...f.pr.subject, kind: 'pull-request' }, signal })).pullRequest).toEqual(
			f.prEvidence,
		)
		expect(
			(await mutations.mergePullRequest({ ...f.merge, subject: { ...f.merge.subject, kind: 'merge', method: 'squash' }, signal })).pullRequest
				.mergeCommitSha,
		)
			.toBe('e'.repeat(40))
		expect((await mutations.status({ operation: f.operation, actor: f.actor, signal })).state).toBe('completed')
		expect(await observations.observe({ sourceBinding: f.source, registration: f.registration, pullRequestNumber: 1, signal })).toEqual(f.observation)
		expect(calls.map((call) => call.path)).toEqual([
			'/v2/builder/publish',
			'/v2/builder/pull-request',
			'/v2/builder/merge',
			'/v2/builder/status',
			'/v2/builder/observe',
		])
		for (const call of calls) {
			expect(call.authorization).toBe(`Bearer ${key}`)
			expect(call.cookie).toBeNull()
			expect(JSON.stringify(call.body)).not.toContain('privateKeyPem')
			expect(JSON.stringify(call.body)).not.toContain(key)
		}
		const compiler = runtime.env.DELIVERY_SOURCE_COMPILER
		if (compiler === undefined) throw new Error('compiler missing')
		expect(readOnlyDeliveryCompiler(compiler)).toBe(true)
	} finally {
		await runtime.shutdown()
		await server.stop(true)
	}
})

test('configured default Node composition connects Git workspace discovery to private Source HTTP', async () => {
	const f = await protocolFixture()
	let received: unknown
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: async (request) => {
			expect(new URL(request.url).pathname).toBe('/v1/git-workspaces/binding')
			expect(request.headers.get('authorization')).toBe(`Bearer ${key}`)
			received = await request.json()
			return Response.json({
				bindingId: 'binding',
				repository: { owner: 'acme', name: 'app' },
				baseRef: 'refs/heads/main',
				baseSha: 'b'.repeat(40),
				appId: 'app',
				env: 'stage',
				previewOrigin: null,
			})
		},
	})
	const runtime = createRuntime({ ...processEnvironment(server.url.origin), FABRIKA_CONTROL_GIT_WORKSPACE_NAMESPACES: '["isolated-workspaces"]' })
	try {
		const port = runtime.sourceConnection.gitWorkspaces
		if (port === undefined) throw new Error('workspace Source was not composed')
		expect(runtime.env.FABRIKA_CONTROL_GIT_WORKSPACE_NAMESPACES).toBe('["isolated-workspaces"]')
		const input = { bindingId: 'binding', source: { ...f.source, ref: f.source.baseRef }, registration: f.registration, actor: f.actor }
		expect((await port.inspectBinding(input)).baseSha).toBe('b'.repeat(40))
		expect(received).toEqual(input)
	} finally {
		await runtime.shutdown()
		await server.stop(true)
	}
})

test('Delivery source configuration is required and malformed origins or keys cannot select a disabled fallback', () => {
	for (
		const source of [
			{},
			{ FABRIKA_ZEROPS_SOURCE_URL: 'http://source:3000' },
			{ FABRIKA_ZEROPS_SOURCE_RPC_KEY: key },
			{ FABRIKA_ZEROPS_SOURCE_URL: 'http://source:3000', FABRIKA_ZEROPS_SOURCE_RPC_KEY: 'short' },
			{ FABRIKA_ZEROPS_SOURCE_URL: 'http://user:password@source:3000', FABRIKA_ZEROPS_SOURCE_RPC_KEY: key },
			{ FABRIKA_ZEROPS_SOURCE_URL: 'http://source:3000/untrusted/path', FABRIKA_ZEROPS_SOURCE_RPC_KEY: key },
		]
	) expect(() => zeropsDeliverySourceClient(source)).toThrow()
})

test('adding the mutation transport leaves existing credential preparation read-only unless builder-write is explicit', async () => {
	const admin: SourceConnectionAdmin = {
		inspect: async () => ({ state: 'anonymous' }),
		activateV2: async () => {
			throw new Error('not called')
		},
		statusV2: async () => ({ state: 'anonymous' }),
		configureWebhook: async () => {
			throw new Error('not called')
		},
		verifyInstallations: async () => {
			throw new Error('not called')
		},
	}
	const port = zeropsSourceConnectionPort(admin, zeropsDeliverySourceClient(processEnvironment('http://source:3000')))
	const credential = { connectionId: 'connection', appId: '123', privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMAMCAQE=\n-----END PRIVATE KEY-----\n' }
	const read = decodeZeropsSourceCredentialBundleV2((await port.prepareCredential(credential)).bundle)
	expect(read.capability).toBeUndefined()
	const explicitWrite = { ...credential, capability: 'builder-write' }
	const write = decodeZeropsSourceCredentialBundleV2((await port.prepareCredential(explicitWrite)).bundle)
	expect(write.capability).toBe('builder-write')
})
