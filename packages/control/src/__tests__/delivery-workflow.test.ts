import type { AuthContext } from '@fabrika/auth'
import {
	defaultDeliveryAutomationRules,
	type DeliveryApprovalDto,
	type DeliveryAutomationRulesDto,
	type DeliveryDeploySubjectDto,
	type DeliveryPublishedRevisionDto,
	type DeliveryPullRequestEvidenceDto,
	type DeliveryRevisionDto,
	deliverySourceOperationRequestSha256,
	type DeliverySourceOperationStatusDto,
	evaluateDeliveryAutomation,
	parseCreateDeliveryPublicationRequest,
	resolveDeliveryPolicy,
} from '@fabrika/control-contract'
import type { GitHubAppFetch } from '@fabrika/github-app'
import type { SqlDatabase } from '@fabrika/platform'
import type { SourceBuilderBinding } from '@fabrika/source-zerops/kernel'
import { describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { z } from 'zod'
import {
	createDeliveryPublication,
	createDeliveryPullRequest,
	decideDeliveryAutomation,
	type DeliveryWorkflowContext,
	getDeliverySourceOperation,
	mergeDeliveryPullRequest,
	publishDeliveryRevision,
	recordDeliveryApproval,
	revalidateDecision,
} from '../api/delivery-workflow'
import { toAppDto } from '../api/registry/apps'
import { listRunsUseCase, triggerDeployUseCase } from '../api/runs'
import {
	CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS,
	cloudflareSourceCredentialSha256,
	createCloudflareDeliverySource,
} from '../cloudflare-delivery-source'
import { createControlRepositories, DeliveryOperationConflict } from '../db'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { enrollTrustedHostedDeliveryBinding } from '../hosted-delivery-binding'
import { reconcileProviderRuns } from '../provider-reconcile'
import { makeFakeLock } from './helpers/lock'
import { pollPublicRepos } from '../repo-poll'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { type SourceConnectionPort, unavailableSourceConnection } from '../source-connection-port'
import { handleWebhook } from '../webhook'
import { createHarness } from './helpers/harness'
import { allowAllAuth } from './helpers/iam'
import { createPostgres, hasPostgres } from './helpers/postgres'

const bindingId = '019c7654-1234-7123-8123-123456789012'
const digest = 'd'.repeat(64)
const base = 'b'.repeat(40)
const head = 'a'.repeat(40)
const merged = 'c'.repeat(40)
const input = {
	operationId: 'create',
	sourceBindingId: bindingId,
	revisionId: 'revision',
	revisionDigest: digest,
	modelFiles: [{ path: 'src/app.ts', content: 'export default 1\n' }],
	commitMessage: 'Publish revision',
}

async function setup(rules: DeliveryAutomationRulesDto = defaultDeliveryAutomationRules(), database?: SqlDatabase) {
	let clock = Math.floor(Date.now() / 1000)
	const harness = createHarness(() => clock)
	const repositories = database === undefined ? harness.repositories : createControlRepositories(database, { now: () => clock })
	const auth: AuthContext = {
		...allowAllAuth(),
		authentication: {
			kind: 'delegation',
			delegationId: 'delegation',
			sourceApp: 'builder',
			source: { kind: 'credential', credentialId: 'server-key-reference' },
			targets: [
				{ action: 'delivery.decide', target: { appId: 'app', env: 'stage' } },
				{ action: 'source.pull-request.create', target: { appId: 'app', env: 'stage' } },
				{ action: 'source.pull-request.merge', target: { appId: 'app', env: 'stage' } },
				{ action: 'deploy.trigger', target: { appId: 'app', env: 'stage' } },
			],
		},
	}
	await repositories.registry.createApp({
		id: 'app',
		repoUrl: 'github.com/acme/app',
		githubInstallationId: 123,
		ownerPrincipalId: 'mem-admin',
	})
	await repositories.registry.upsertAppEnv({
		appId: 'app',
		env: 'stage',
		provider: 'cloudflare',
		namespaceId: null,
		providerTargetJson: JSON.stringify({ provider: 'cloudflare', version: 1, payload: {} }),
		providerArtifactJson: JSON.stringify({ provider: 'cloudflare', version: 1, payload: {} }),
	})
	const app = await repositories.registry.getApp('app')
	if (app === null) throw new Error('missing fixture app')
	await repositories.builderConnections.create(
		{
			version: 1,
			attemptId: bindingId,
			provider: 'cloudflare',
			app: toAppDto(app),
			environment: { env: 'stage', namespaceId: null, domain: null, publicOrigin: null, triggerRef: null },
		},
		'selection',
		'mem-admin',
	)
	await repositories.delivery.setPlatform({ version: 1, revision: 1, organization: 'acme', rules, updatedAt: clock, updatedBy: 'admin' }, null)
	await enrollTrustedHostedDeliveryBinding(repositories, {
		bindingId: 'hosted-app-stage',
		registration: await deliveryRegistrationIdentity(repositories, 'app', 'stage'),
		source: {
			provider: 'cloudflare',
			installationId: 123,
			owner: 'acme',
			repository: 'app',
			ref: 'refs/heads/fabrika/revision',
			baseRef: 'refs/heads/main',
		},
	})
	let branchHead: string | null = null
	let branchBase = base
	let pr: DeliveryPullRequestEvidenceDto | null = null
	let protection: 'satisfied' | 'blocked' | 'unknown' = 'satisfied'
	let published: DeliveryPublishedRevisionDto | null = null
	let compilerCalls = 0
	let publishCalls = 0
	let mergeCalls = 0
	let prCalls = 0
	let losePublicationResponse = false
	const operations = new Map<string, DeliverySourceOperationStatusDto>()
	const source: SourceConnectionPort = {
		...unavailableSourceConnection('cloudflare'),
		observations: {
			observe: async (request: Parameters<NonNullable<DeliveryWorkflowContext['source']['observations']>['observe']>[0]) => ({
				source: request.sourceBinding,
				registration: request.registration,
				observedAt: clock,
				baseCommitSha: pr?.mergeCommitSha ? pr.baseCommitSha : branchBase,
				...(pr?.mergeCommitSha ? { currentBaseCommitSha: branchBase } : {}),
				headCommitSha: branchHead,
				requiredChecks: [{ kind: 'check-run', name: 'ci', appId: 42 }],
				checks: branchHead === null
					? []
					: [{ checkId: 'ci-1', name: 'ci', identity: { kind: 'check-run', name: 'ci', appId: 42 }, commitSha: branchHead, conclusion: 'success' }],
				pullRequest: pr,
				protection: { baseCommitSha: pr?.mergeCommitSha ? pr.baseCommitSha : branchBase, headCommitSha: branchHead, state: protection },
			}),
		},
		mutations: {
			publishRevision: async (request: Parameters<NonNullable<DeliveryWorkflowContext['source']['mutations']>['publishRevision']>[0]) => {
				publishCalls++
				branchHead = head
				const revision: DeliveryRevisionDto = {
					revisionId: request.intent.publication.revisionId,
					source: request.sourceBinding,
					registration: request.intent.publication.registration,
					baseCommitSha: base,
					commitSha: head,
				}
				published = {
					operationId: request.operationId,
					decisionId: request.decisionId,
					publicationId: request.publicationId,
					actor: request.decision.actor,
					intentSha256: request.intent.publication.intentSha256,
					trustedConfigSha256: request.intent.publication.trustedConfigSha256,
					parentCommitSha: base,
					revision,
				}
				operations.set(request.operationId, {
					operationId: request.operationId,
					source: request.sourceBinding,
					actor: request.decision.actor,
					requestSha256: await deliverySourceOperationRequestSha256(
						{
							kind: 'publish',
							request: { operationId: request.operationId, decisionId: request.decisionId, publicationId: request.publicationId },
							intent: request.intent,
						},
						request.sourceBinding,
						request.decision.actor,
					),
					state: 'completed',
					operation: 'publish',
					result: published,
				})
				if (losePublicationResponse) throw new Error('response lost')
				return published
			},
			createPullRequest: async (request: Parameters<NonNullable<DeliveryWorkflowContext['source']['mutations']>['createPullRequest']>[0]) => {
				prCalls++
				pr = { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: null }
				return { operationId: request.operationId, revisionId: request.subject.revision.revisionId, pullRequest: pr }
			},
			mergePullRequest: async (request: Parameters<NonNullable<DeliveryWorkflowContext['source']['mutations']>['mergePullRequest']>[0]) => {
				mergeCalls++
				pr = { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: merged }
				branchBase = merged
				return { operationId: request.operationId, revisionId: request.subject.revision.revisionId, pullRequest: pr }
			},
			status: async (request: Parameters<NonNullable<DeliveryWorkflowContext['source']['mutations']>['status']>[0]) =>
				operations.get(request.operation.operationId) ?? { ...request.operation, state: 'not-found' },
		},
	}
	const c: DeliveryWorkflowContext = {
		repositories,
		auth,
		source,
		now: () => clock,
		signal: new AbortController().signal,
		compiler: {
			compile: async (request) => {
				compilerCalls++
				if (request.revisionDigest !== digest) throw new Error('authoritative revision mismatch')
				return { modelPaths: ['src/app.ts'], compiledFiles: [{ path: 'package.json', content: '{"private":true}\n' }] }
			},
		},
	}
	return {
		c,
		harness,
		counts: () => ({ compilerCalls, publishCalls, prCalls, mergeCalls }),
		revision: () => published?.revision,
		advance: () => {
			clock += 301
		},
		moveHead: () => {
			branchHead = 'e'.repeat(40)
		},
		moveBase: () => {
			branchBase = 'f'.repeat(40)
		},
		unknownProtection: () => {
			protection = 'unknown'
		},
		loseResponse: () => {
			losePublicationResponse = true
		},
		mergeHuman: () => {
			pr = { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: merged }
			branchBase = merged
		},
	}
}

async function publication(fixture: Awaited<ReturnType<typeof setup>>) {
	const publication = await createDeliveryPublication(fixture.c, input)
	const decision = await decideDeliveryAutomation(fixture.c, { kind: 'publish', publication: publication.publication })
	return {
		publication,
		decision,
		request: { operationId: 'publish', decisionId: decision.decisionId, publicationId: publication.publication.publicationId },
	}
}

async function pullRequest(fixture: Awaited<ReturnType<typeof setup>>) {
	const pub = await publication(fixture)
	const receipt = await publishDeliveryRevision(fixture.c, pub.request)
	const subject = { kind: 'pull-request', revision: receipt.revision, expectedCommitSha: receipt.revision.commitSha }
	const decision = await decideDeliveryAutomation(fixture.c, { ...subject, kind: 'pull-request' })
	await createDeliveryPullRequest(fixture.c, {
		operationId: 'pr',
		decisionId: decision.decisionId,
		subject: { ...subject, kind: 'pull-request' },
		title: 'Revision',
		body: '',
	})
	return receipt.revision
}

async function githubHttpSource(fixture: Awaited<ReturnType<typeof setup>>, mutationDatabase: SqlDatabase) {
	for (const migration of CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS) {
		for (const sql of migration.statements) await mutationDatabase.prepare(sql).run()
	}
	const privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
	const registration = await deliveryRegistrationIdentity(fixture.c.repositories, 'app', 'stage')
	const binding: SourceBuilderBinding = {
		appId: 'app',
		env: 'stage',
		registrationSha256: registration.sha256,
		connectionId: 'cloudflare',
		githubAppId: '123',
		credentialSha256: await cloudflareSourceCredentialSha256('123', privateKeyPem),
		installationId: 123,
		repositoryId: 100,
		owner: 'acme',
		repository: 'app',
		ref: 'refs/heads/fabrika/revision',
		baseRef: 'refs/heads/main',
		allowedPaths: ['src/app.ts', 'package.json'],
		requiredChecks: [{ kind: 'check-run', name: 'ci', appId: 42 }],
	}
	const repository = { id: 100, name: 'app', full_name: 'acme/app', owner: { login: 'acme' } }
	const permissions = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
	const treeSha = '1'.repeat(40)
	const commitPerson = z.object({ name: z.string(), email: z.string(), date: z.string() })
	const commitBody = z.object({ message: z.string(), parents: z.array(z.string()), author: commitPerson, committer: commitPerson })
	let publishedCommit: z.infer<typeof commitBody> | null = null
	let currentBase = base
	let currentHead: string | null = null
	let historicalBase = base
	let mergeCommit: string | null = null
	let prCreated = false
	const blobs = new Map<string, string>()
	let tree: Array<{ path: string; sha: string; mode: '100644'; type: 'blob'; size: number }> = []
	const calls: Array<{ path: string; method: string }> = []
	const gitRef = (branch: string, sha: string) => ({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha } })
	const commit = (sha: string) => ({
		...(sha === head && publishedCommit !== null ? publishedCommit : { message: 'Repository commit' }),
		sha,
		tree: { sha: treeSha },
		parents: sha === head && publishedCommit !== null ? publishedCommit.parents.map(parent => ({ sha: parent })) : [],
	})
	const pullRequest = () => ({
		number: 1,
		html_url: 'https://github.com/acme/app/pull/1',
		state: mergeCommit === null ? 'open' : 'closed',
		draft: false,
		merged: mergeCommit !== null,
		merged_at: mergeCommit === null ? null : new Date().toISOString(),
		merge_commit_sha: mergeCommit,
		mergeable: true,
		mergeable_state: 'clean',
		head: { ref: 'fabrika/revision', sha: head, repo: repository },
		base: { ref: 'main', sha: historicalBase, repo: repository },
	})
	const transport: GitHubAppFetch = async (url, init) => {
		const parsed = new URL(String(url))
		expect(parsed.origin).toBe('https://api.github.com')
		const method = init?.method ?? 'GET'
		calls.push({ path: parsed.pathname, method })
		if (parsed.pathname === '/app' || parsed.pathname === '/apps/source') {
			return Response.json({
				id: 123,
				slug: 'source',
				html_url: 'https://github.com/apps/source',
				owner: { login: 'acme', type: 'Organization' },
				permissions,
				events: ['push'],
			})
		}
		if (parsed.pathname === '/repos/acme/app/installation') {
			return Response.json({
				id: 123,
				app_id: 123,
				account: { login: 'acme', type: 'Organization' },
				target_type: 'Organization',
				repository_selection: 'selected',
				permissions,
			})
		}
		if (parsed.pathname === '/app/installations/123/access_tokens') {
			expect(JSON.parse(String(init?.body))).toEqual({ repository_ids: [100], permissions })
			return Response.json({
				token: 'private-write-token',
				expires_at: new Date(Date.now() + 3600_000).toISOString(),
				permissions,
				repositories: [repository],
			})
		}
		expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-write-token')
		const path = decodeURIComponent(parsed.pathname.replace('/repos/acme/app', ''))
		if (method === 'GET') {
			if (path === '/git/ref/heads/main') return Response.json(gitRef('main', currentBase))
			if (path === '/git/ref/heads/fabrika/revision') {
				return currentHead === null ? new Response(null, { status: 404 }) : Response.json(gitRef('fabrika/revision', currentHead))
			}
			if (path.startsWith('/git/commits/')) return Response.json(commit(path.slice('/git/commits/'.length)))
			if (path.startsWith('/git/trees/')) {
				return githubTreeResponse(treeSha, tree, path.slice('/git/trees/'.length), parsed.searchParams.has('recursive'))
			}
			if (path === '/pulls') return Response.json(prCreated ? [pullRequest()] : [])
			if (path === '/pulls/1') return Response.json(pullRequest())
			if (path.endsWith('/check-runs')) {
				return Response.json({
					total_count: 1,
					check_runs: [{ name: 'ci', app: { id: 42 }, head_sha: head, status: 'completed', conclusion: 'success' }],
				})
			}
			if (path.endsWith('/status')) return Response.json({ sha: head, total_count: 0, statuses: [] })
			if (path.startsWith('/compare/')) {
				return Response.json({
					base_commit: { sha: base },
					status: 'ahead',
					total_commits: 1,
					commits: [{ sha: head, commit: { tree: { sha: treeSha } } }],
					files: tree.map(file => ({ filename: file.path, sha: file.sha, status: 'added' })),
				})
			}
			if (path.startsWith('/git/blobs/')) {
				const sha = path.slice('/git/blobs/'.length)
				const content = blobs.get(sha)
				if (content === undefined) throw new Error('unknown fixture blob')
				return Response.json({ sha, size: Buffer.byteLength(content), encoding: 'base64', content: Buffer.from(content).toString('base64') })
			}
		} else {
			const body: unknown = JSON.parse(String(init?.body))
			if (path === '/git/trees') {
				const data = z.object({ tree: z.array(z.object({ path: z.string(), content: z.string(), mode: z.literal('100644'), type: z.literal('blob') })) })
					.parse(body)
				tree = data.tree.map(file => {
					const sha = createHash('sha1').update(`blob ${Buffer.byteLength(file.content)}\0${file.content}`).digest('hex')
					blobs.set(sha, file.content)
					return { path: file.path, sha, mode: file.mode, type: file.type, size: Buffer.byteLength(file.content) }
				})
				return Response.json({ sha: treeSha, truncated: false })
			}
			if (path === '/git/commits') {
				publishedCommit = commitBody.parse(body)
				return Response.json(commit(head))
			}
			if (path === '/git/refs') {
				expect(body).toEqual({ ref: binding.ref, sha: head })
				currentHead = head
				return Response.json(gitRef('fabrika/revision', head))
			}
			if (path === '/pulls') {
				prCreated = true
				return Response.json(pullRequest())
			}
			if (path === '/pulls/1/merge') {
				expect(body).toEqual({ sha: head, merge_method: 'squash' })
				mergeCommit = merged
				currentBase = merged
				return Response.json({ merged: true, sha: merged })
			}
		}
		throw new Error(`unexpected mock GitHub request ${method} ${path}`)
	}
	const source = createCloudflareDeliverySource({
		GITHUB_APP_ID: '123',
		GITHUB_APP_PRIVATE_KEY: privateKeyPem,
		FABRIKA_SOURCE_CAPABILITY: 'builder-write',
		FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([binding]),
		SOURCE_MUTATION_DB: mutationDatabase,
	}, transport)
	return {
		source,
		calls,
		currentBase: () => currentBase,
		changeEvidence: (value: { target?: string; historicalBase?: string; mergeCommit?: string; head?: string }) => {
			currentBase = value.target ?? merged
			historicalBase = value.historicalBase ?? base
			mergeCommit = value.mergeCommit ?? merged
			currentHead = value.head ?? head
		},
	}
}

describe('Delivery workflow with production SQLite repositories', () => {
	test('PR-only publishes exact immutable intent, retries unchanged metadata, and denies merge/deploy independently', async () => {
		const fixture = await setup()
		const revision = await pullRequest(fixture)
		const retry = await createDeliveryPublication(fixture.c, input)
		const original = await fixture.c.repositories.delivery.workflow.findPublishedPublication(revision)
		if (original === null) throw new Error('missing fixture publication')
		expect(retry.publication).toEqual(original.intent.publication)
		expect(fixture.counts()).toEqual({ compilerCalls: 1, publishCalls: 1, prCalls: 1, mergeCalls: 0 })
		const subject = {
			kind: 'merge',
			revision,
			expectedCommitSha: head,
			pullRequest: { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: null },
			checks: [{ checkId: 'ci-1', name: 'ci', identity: { kind: 'check-run', name: 'ci', appId: 42 }, commitSha: head, conclusion: 'success' }],
			method: 'squash',
		}
		const decision = await decideDeliveryAutomation(fixture.c, {
			...subject,
			kind: 'merge',
			method: 'squash',
			checks: [{
				...subject.checks[0],
				checkId: 'ci-1',
				name: 'ci',
				identity: { kind: 'check-run', name: 'ci', appId: 42 },
				commitSha: head,
				conclusion: 'success',
			}],
		})
		expect(decision.outcome).toBe('denied')
		if (decision.subject.kind !== 'merge') throw new Error('wrong fixture decision')
		await expect(mergeDeliveryPullRequest(fixture.c, { operationId: 'merge', decisionId: decision.decisionId, subject: decision.subject })).rejects
			.toThrow()
		fixture.mergeHuman()
		const deploy = await decideDeliveryAutomation(fixture.c, {
			kind: 'deploy',
			revision,
			expectedCommitSha: merged,
			ref: 'refs/heads/main',
			trigger: 'manual',
			pullRequest: { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: merged },
		})
		expect(deploy.outcome).toBe('denied')
		expect(fixture.counts().mergeCalls).toBe(0)
	})

	test('lost publication response recovers original custody receipt without a second effect or compiler call', async () => {
		const fixture = await setup()
		const pub = await publication(fixture)
		fixture.loseResponse()
		await expect(publishDeliveryRevision(fixture.c, pub.request)).rejects.toMatchObject({ httpStatus: 503 })
		fixture.advance()
		const status = await getDeliverySourceOperation(fixture.c, pub.request.operationId)
		expect(status.state).toBe('completed')
		const receipt = await publishDeliveryRevision(fixture.c, pub.request)
		expect(receipt.revision.commitSha).toBe(head)
		expect(fixture.counts()).toEqual({ compilerCalls: 1, publishCalls: 1, prCalls: 0, mergeCalls: 0 })
	})

	test('approval persists the original subject and policy fence, then allows exactly that publication', async () => {
		const rules = { ...defaultDeliveryAutomationRules(), pullRequest: { enabled: true, approvalRequired: true } }
		const fixture = await setup(rules)
		const pub = await publication(fixture)
		expect(pub.decision.outcome).toBe('approval-required')
		await expect(publishDeliveryRevision(fixture.c, pub.request)).rejects.toThrow()
		const reviewer = { ...fixture.c, auth: allowAllAuth() }
		const approval = await recordDeliveryApproval(reviewer, { decisionId: pub.decision.decisionId, outcome: 'approved' })
		expect(approval.subject).toEqual(pub.decision.subject)
		const receipt = await publishDeliveryRevision(fixture.c, pub.request)
		expect(receipt.revision.commitSha).toBe(head)
	})

	test('policy change invalidates pending approval and does not leave an approval row', async () => {
		const fixture = await setup({ ...defaultDeliveryAutomationRules(), pullRequest: { enabled: true, approvalRequired: true } })
		const pub = await publication(fixture)
		const policy = await fixture.c.repositories.delivery.getPlatform()
		if (policy === null) throw new Error('missing fixture policy')
		await fixture.c.repositories.delivery.setPlatform({ ...policy, revision: 2 }, 1)
		await expect(recordDeliveryApproval({ ...fixture.c, auth: allowAllAuth() }, { decisionId: pub.decision.decisionId, outcome: 'approved' }))
			.rejects.toMatchObject({ httpStatus: 409 })
		expect(await fixture.c.repositories.delivery.getApproval(pub.decision.decisionId)).toBeNull()
	})

	test('SQL approval fences reject stale platform, project, revoked and replaced decisions without partial writes', async () => {
		for (const change of ['platform', 'project', 'revocation', 'decision']) {
			const fixture = await setup({ ...defaultDeliveryAutomationRules(), pullRequest: { enabled: true, approvalRequired: true } })
			const { decision } = await publication(fixture)
			const repository = fixture.c.repositories.delivery
			const platform = await repository.getPlatform()
			if (platform === null) throw new Error('missing fixture policy')
			const approval: DeliveryApprovalDto = {
				version: 1,
				approvalId: `approval-${change}`,
				decisionId: decision.decisionId,
				policy: decision.policy,
				subject: decision.subject,
				actor: decision.actor,
				reviewerPrincipalId: 'reviewer',
				outcome: 'approved',
				createdAt: decision.createdAt,
				expiresAt: decision.expiresAt,
			}
			const replacement = evaluateDeliveryAutomation({
				decisionId: decision.decisionId,
				policy: resolveDeliveryPolicy(platform, 'app'),
				subject: decision.subject,
				actor: decision.actor,
				approval,
				now: decision.createdAt,
				expiresAt: decision.expiresAt,
			})
			if (change === 'platform') await repository.setPlatform({ ...platform, revision: 2 }, 1)
			if (change === 'project') {
				await repository.setProject(
					{
						version: 1,
						appId: 'app',
						revision: 1,
						restrictions: { pullRequest: { enabled: false, approvalRequired: true }, deployments: {} },
						updatedAt: decision.createdAt,
						updatedBy: 'reviewer',
					},
					null,
					1,
				)
			}
			if (change === 'revocation') await repository.revokeDecision(decision.decisionId)
			if (change === 'decision') await repository.replaceDecision(decision, { ...decision, expiresAt: decision.expiresAt - 1 })
			const before = await repository.getDecision(decision.decisionId)
			await expect(repository.approveDecision(decision, approval, replacement)).rejects.toBeInstanceOf(DeliveryOperationConflict)
			expect(await repository.getApproval(decision.decisionId)).toBeNull()
			expect(await repository.getDecision(decision.decisionId)).toEqual(before)
			expect(fixture.harness.sqlite.query('SELECT * FROM delivery_transaction_assertions').all()).toEqual([])
		}
	})

	test('OAuth run listing requires the exact resource and paired app/environment even with broad flat read permissions', async () => {
		const fixture = await setup()
		const resource = 'https://control.test/api/automation/rpc'
		const auth: AuthContext = {
			...allowAllAuth(),
			authentication: {
				kind: 'oauth',
				clientId: 'https://builder.test/oauth/client',
				grantId: 'grant',
				scopes: ['delivery-write'],
				downstream: [{
					app: 'vozka',
					resource,
					permissions: [{ action: 'deploy.read', scope: { type: 'app', value: 'app' } }],
					targets: [{ action: 'deploy.read', target: { appId: 'app', env: 'stage' } }],
				}],
			},
		}
		await fixture.c.repositories.runs.createRun({ id: 'visible', appId: 'app', env: 'stage', ref: 'refs/heads/main', trigger: 'manual' })
		const c = {
			repositories: fixture.c.repositories,
			auth,
			resource,
			queue: { send: () => Promise.resolve() },
			logs: { get: () => Promise.resolve(null) },
			cancel: () => Promise.resolve(),
		}
		expect((await listRunsUseCase(c, { appId: 'app', env: 'stage' })).items.map((run) => run.id)).toEqual(['visible'])
		for (const input of [{}, { appId: 'app' }, { env: 'stage' }, { appId: 'app', env: 'prod' }, { appId: 'other', env: 'stage' }]) {
			await expect(listRunsUseCase(c, input)).rejects.toMatchObject({ httpStatus: 403 })
		}
		await expect(listRunsUseCase({ ...c, resource: `${resource}/other` }, { appId: 'app', env: 'stage' })).rejects.toMatchObject({ httpStatus: 403 })
	})

	test('moved base/head, expired decision and changed registration prevent publication effects', async () => {
		for (const change of ['head', 'base', 'expiry', 'registration']) {
			const fixture = await setup()
			const pub = await publication(fixture)
			if (change === 'head') fixture.moveHead()
			if (change === 'base') fixture.moveBase()
			if (change === 'expiry') fixture.advance()
			if (change === 'registration') await fixture.c.repositories.registry.updateApp('app', { buildCmd: 'changed' })
			await expect(publishDeliveryRevision(fixture.c, pub.request)).rejects.toMatchObject({ httpStatus: 409 })
			expect(fixture.counts().publishCalls).toBe(0)
		}
	})

	test('unknown branch protection denies automatic merge despite successful checks', async () => {
		const fixture = await setup({ ...defaultDeliveryAutomationRules(), merge: { enabled: true, approvalRequired: false } })
		const revision = await pullRequest(fixture)
		fixture.unknownProtection()
		await expect(
			decideDeliveryAutomation(fixture.c, {
				kind: 'merge',
				revision,
				expectedCommitSha: head,
				pullRequest: { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: null },
				method: 'merge',
				checks: [{ checkId: 'ci-1', name: 'ci', identity: { kind: 'check-run', name: 'ci', appId: 42 }, commitSha: head, conclusion: 'success' }],
			}),
		)
			.rejects.toMatchObject({ httpStatus: 409 })
		expect(fixture.counts().mergeCalls).toBe(0)
	})

	test('changed input and forged actors cannot reuse publication or operation identity', async () => {
		const fixture = await setup()
		const pub = await publication(fixture)
		await expect(createDeliveryPublication(fixture.c, { ...input, commitMessage: 'Changed message' })).rejects.toMatchObject({ httpStatus: 409 })
		const actor = { ...fixture.c.auth, principal: { id: 'attacker', label: 'attacker', type: 'user' } }
		await expect(createDeliveryPublication({ ...fixture.c, auth: { ...actor, principal: { ...actor.principal, type: 'user' } } }, input))
			.rejects.toMatchObject({ httpStatus: 404 })
		expect(() => parseCreateDeliveryPublicationRequest({ ...input, actor: { principalId: 'admin' }, force: true })).toThrow()
		await revalidateDecision(fixture.c, pub.decision)
	})

	test('missing compiler and source observations return explicit 503 before effects', async () => {
		const fixture = await setup()
		const { compiler: _compiler, ...withoutCompiler } = fixture.c
		await expect(createDeliveryPublication(withoutCompiler, input)).rejects.toMatchObject({ httpStatus: 503 })
		await expect(createDeliveryPublication({ ...fixture.c, source: unavailableSourceConnection('cloudflare') }, input))
			.rejects.toMatchObject({ httpStatus: 503 })
		expect(fixture.counts().publishCalls).toBe(0)
	})

	test('approved merge and deployment use the observed merge commit and recheck live authority before provider effects', async () => {
		const fixture = await setup({
			...defaultDeliveryAutomationRules(),
			merge: { enabled: true, approvalRequired: false },
			deployments: { stage: { enabled: true, approvalRequired: false } },
		})
		const revision = await pullRequest(fixture)
		const mergeDecision = await decideDeliveryAutomation(fixture.c, {
			kind: 'merge',
			revision,
			expectedCommitSha: head,
			pullRequest: { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: null },
			method: 'squash',
			checks: [{ checkId: 'ci-1', name: 'ci', identity: { kind: 'check-run', name: 'ci', appId: 42 }, commitSha: head, conclusion: 'success' }],
		})
		if (mergeDecision.subject.kind !== 'merge') throw new Error('wrong fixture merge subject')
		const receipt = await mergeDeliveryPullRequest(fixture.c, {
			operationId: 'merge',
			decisionId: mergeDecision.decisionId,
			subject: mergeDecision.subject,
		})
		expect(receipt.pullRequest.mergeCommitSha).toBe(merged)
		const decision = await decideDeliveryAutomation(fixture.c, {
			kind: 'deploy',
			revision,
			expectedCommitSha: merged,
			ref: 'refs/heads/main',
			trigger: 'manual',
			pullRequest: { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: merged },
		})
		let deployments = 0
		let checks = 0
		const authorizeDelivery = async (value: typeof decision) => {
			checks++
			await revalidateDecision(fixture.c, value)
		}
		const run = await triggerDeployUseCase({
			repositories: fixture.c.repositories,
			auth: fixture.c.auth,
			queue: { send: () => Promise.resolve() },
			logs: { get: () => Promise.resolve(null) },
			cancel: () => Promise.resolve(),
			authorizeDelivery,
		}, { appId: 'app', env: 'stage', decisionId: decision.decisionId, expectedCommitSha: merged })
		const deps: RunDeps = {
			repositories: fixture.c.repositories,
			authorizeDelivery,
			provider: {
				id: 'cloudflare',
				normalizeRegistration: (registration) => registration,
				deploy: async (request) => {
					deployments++
					expect(request.app.source.ref).toBe(merged)
					return { state: 'succeeded' }
				},
			},
			secrets: { resolveSecret: () => Promise.reject(new Error('no fixture secrets')) },
			lock: { acquire: () => Promise.resolve(true), renew: () => Promise.resolve(true), release: () => Promise.resolve() },
			logs: { put: () => Promise.resolve() },
		}
		expect((await executeDeploy(deps, { runId: run.id })).status).toBe('succeeded')
		expect(deployments).toBe(1)
		expect(checks).toBeGreaterThanOrEqual(3)
		const next = await triggerDeployUseCase({
			repositories: fixture.c.repositories,
			auth: fixture.c.auth,
			queue: { send: () => Promise.resolve() },
			logs: { get: () => Promise.resolve(null) },
			cancel: () => Promise.resolve(),
			authorizeDelivery,
		}, { appId: 'app', env: 'stage', decisionId: decision.decisionId })
		deps.authorizeDelivery = (value) => revalidateDecision({ ...fixture.c, auth: { ...fixture.c.auth, can: () => false } }, value)
		expect((await executeDeploy(deps, { runId: next.id })).status).toBe('failed')
		expect(deployments).toBe(1)
	})

	test('hosted manual, webhook and poll triggers fail closed without original merge decisions even when an administrator enables deployment', async () => {
		for (const { enabled, pending } of [{ enabled: false, pending: false }, { enabled: true, pending: false }, { enabled: false, pending: true }]) {
			const fixture = await setup({ ...defaultDeliveryAutomationRules(), deployments: { stage: { enabled, approvalRequired: false } } })
			if (pending) {
				await expect(createDeliveryPublication({
					...fixture.c,
					compiler: {
						compile: async () => {
							throw new Error('interrupted')
						},
					},
				}, input))
					.rejects.toMatchObject({ httpStatus: 503 })
			}
			fixture.harness.sqlite.run("UPDATE app_envs SET trigger_ref = 'refs/heads/main' WHERE app_id = 'app'")
			let enqueued = 0
			const queue = {
				send: async () => {
					enqueued++
				},
			}
			await expect(
				triggerDeployUseCase({
					repositories: fixture.c.repositories,
					auth: allowAllAuth(),
					queue,
					logs: { get: () => Promise.resolve(null) },
					cancel: () => Promise.resolve(),
				}, { appId: 'app', env: 'stage', expectedCommitSha: head }),
			)
				.rejects.toMatchObject({ httpStatus: 403 })
			const webhook = await handleWebhook(new Request('https://control.test/webhooks/github', { method: 'POST' }), {
				repositories: fixture.c.repositories,
				queue,
				binding: { kind: 'installation-only' },
				repoSource: {
					verifyWebhook: async () => ({ repoUrl: 'github.com/acme/app', ref: 'refs/heads/main', commitSha: head, installationId: 123 }),
					resolveInstallationId: async () => 123,
				},
				authorizeDelivery: async () => {},
			})
			expect(webhook.status).toBe(204)
			await fixture.c.repositories.registry.updateApp('app', { githubInstallationId: null })
			const poll = await pollPublicRepos({
				repositories: fixture.c.repositories,
				queue,
				now: () => Math.floor(Date.now() / 1000),
				fetch: async () => new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${head}</id></entry></feed>`),
				authorizeDelivery: async () => {},
			})
			expect(poll.triggered).toBe(0)
			expect(poll.skipped).toBe(1)
			expect(enqueued).toBe(0)
			expect(await fixture.c.repositories.runs.listRuns({ limit: 10 })).toEqual([])
		}
	})

	test('explicit hosted bindings guard queued and resumed deployments before any publication and during pending compilation', async () => {
		for (const pending of [false, true]) {
			const f = await setup()
			if (pending) {
				await expect(createDeliveryPublication({
					...f.c,
					compiler: {
						compile: async () => {
							throw new Error('unavailable')
						},
					},
				}, input))
					.rejects.toMatchObject({ httpStatus: 503 })
			}
			let effects = 0
			const provider = {
				id: 'cloudflare',
				normalizeRegistration: (value: Parameters<RunDeps['provider']['normalizeRegistration']>[0]) => value,
				deploy: async () => {
					effects++
					return { state: 'succeeded' } satisfies { state: 'succeeded' }
				},
				reconcile: async () => {
					effects++
					return { state: 'succeeded' } satisfies { state: 'succeeded' }
				},
			}
			const run = await f.c.repositories.runs.createRun({
				id: 'queued',
				appId: 'app',
				env: 'stage',
				ref: 'refs/heads/main',
				trigger: 'webhook',
				commitSha: head,
			})
			const deps: RunDeps = {
				repositories: f.c.repositories,
				provider,
				secrets: { resolveSecret: async () => '' },
				lock: { acquire: async () => true, renew: async () => true, release: async () => {} },
				logs: { put: async () => {} },
			}
			expect((await executeDeploy(deps, { runId: run.id })).status).toBe('failed')
			await f.c.repositories.runs.createRun({ id: 'resumed', appId: 'app', env: 'stage', ref: 'refs/heads/main', trigger: 'webhook', commitSha: head })
			await f.c.repositories.runs.markRunStarted('resumed', 'resumed.log')
			await f.c.repositories.runs.setRunExternalId('resumed', 'provider-operation')
			await reconcileProviderRuns({ repositories: f.c.repositories, provider, lock: makeFakeLock(f.c.repositories) })
			expect(effects).toBe(0)
		}
	})

	test('registration changes during Source observation refuse publication before dispatch', async () => {
		const f = await setup()
		const pub = await publication(f)
		const observations = f.c.source.observations
		if (observations === undefined) throw new Error('fixture observations missing')
		const c = {
			...f.c,
			source: {
				...f.c.source,
				observations: {
					observe: async (request: Parameters<typeof observations.observe>[0]) => {
						const result = await observations.observe(request)
						await f.c.repositories.registry.updateApp('app', { buildCmd: 'moved-during-observe' })
						return result
					},
				},
			},
		}
		await expect(publishDeliveryRevision(c, pub.request)).rejects.toMatchObject({ httpStatus: 409 })
		expect(f.counts().publishCalls).toBe(0)
	})

	test('the Source dispatch SQL claim refuses registry changes after all external observations', async () => {
		const f = await setup()
		const pub = await publication(f)
		const workflow = f.c.repositories.delivery.workflow
		const claim = workflow.claimOperation.bind(workflow)
		workflow.claimOperation = async (...args) => {
			await f.c.repositories.registry.updateApp('app', { buildCmd: 'changed-at-dispatch-claim' })
			return claim(...args)
		}
		await expect(publishDeliveryRevision(f.c, pub.request)).rejects.toMatchObject({ httpStatus: 409 })
		expect(f.counts().publishCalls).toBe(0)
		expect((await workflow.getOperation(pub.request.operationId))?.dispatched).toBe(false)
	})

	test('PR hydration selects the exact published receipt when an earlier compilation has the same revision', async () => {
		const f = await setup()
		await createDeliveryPublication(f.c, input)
		const second = await createDeliveryPublication(f.c, { ...input, operationId: 'second-compilation' })
		const decision = await decideDeliveryAutomation(f.c, { kind: 'publish', publication: second.publication })
		const receipt = await publishDeliveryRevision(f.c, {
			operationId: 'second-publish',
			decisionId: decision.decisionId,
			publicationId: second.publication.publicationId,
		})
		const pr = await decideDeliveryAutomation(f.c, { kind: 'pull-request', revision: receipt.revision, expectedCommitSha: head })
		if (pr.subject.kind !== 'pull-request') throw new Error('wrong PR subject')
		await createDeliveryPullRequest(f.c, { operationId: 'second-pr', decisionId: pr.decisionId, subject: pr.subject, title: 'Exact receipt', body: '' })
		expect(f.counts().prCalls).toBe(1)
	})

	test('final authorizer and lease mutations refuse deploy and resumed effects', async () => {
		for (const boundary of ['authorizer', 'lease', 'resumed']) {
			for (const change of ['revocation', 'registration']) {
				const f = await setup({ ...defaultDeliveryAutomationRules(), deployments: { stage: { enabled: true, approvalRequired: false } } })
				const revision = await pullRequest(f)
				f.mergeHuman()
				const decision = await decideDeliveryAutomation(f.c, {
					kind: 'deploy',
					revision,
					expectedCommitSha: merged,
					ref: 'refs/heads/main',
					trigger: 'manual',
					pullRequest: { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: merged },
				})
				const run = await triggerDeployUseCase({
					repositories: f.c.repositories,
					auth: f.c.auth,
					queue: { send: async () => {} },
					logs: { get: async () => null },
					cancel: async () => {},
					authorizeDelivery: async () => {},
				}, { appId: 'app', env: 'stage', decisionId: decision.decisionId })
				let checks = 0
				let effects = 0
				const mutate = async () => {
					if (change === 'revocation') await f.c.repositories.delivery.revokeDecision(decision.decisionId)
					else await f.c.repositories.registry.updateApp('app', { buildCmd: 'changed-at-final-fence' })
				}
				const authorizeDelivery = async () => {
					checks++
					if (boundary === 'resumed' || (boundary === 'authorizer' && checks === 2)) await mutate()
				}
				const provider = {
					id: 'cloudflare',
					normalizeRegistration: (value: Parameters<RunDeps['provider']['normalizeRegistration']>[0]) => value,
					deploy: async () => {
						effects++
						return { state: 'succeeded' } satisfies { state: 'succeeded' }
					},
					reconcile: async () => {
						effects++
						return { state: 'succeeded' } satisfies { state: 'succeeded' }
					},
				}
				if (boundary === 'resumed') {
					await f.c.repositories.runs.markRunStarted(run.id, `${run.id}.log`)
					await f.c.repositories.runs.setRunExternalId(run.id, 'external')
					await reconcileProviderRuns({ repositories: f.c.repositories, provider, authorizeDelivery, lock: makeFakeLock(f.c.repositories) })
				} else {
					const deps: RunDeps = {
						repositories: f.c.repositories,
						provider,
						authorizeDelivery,
						secrets: { resolveSecret: async () => '' },
						logs: { put: async () => {} },
						lock: {
							acquire: async () => true,
							release: async () => {},
							renew: async () => {
								if (boundary === 'lease') await mutate()
								return true
							},
						},
					}
					expect((await executeDeploy(deps, { runId: run.id })).status).toBe('failed')
				}
				expect(effects).toBe(0)
			}
		}
	})
})

for (const backend of ['SQLite', 'PostgreSQL']) {
	test.skipIf(backend === 'PostgreSQL' && !hasPostgres)(
		`${backend}: GitHub HTTP publication, PR and squash merge advance main before exact queued deployment`,
		async () => {
			const postgres = backend === 'PostgreSQL' ? await createPostgres('delivery_merged_target') : undefined
			const fixture = await setup({
				...defaultDeliveryAutomationRules(),
				merge: { enabled: true, approvalRequired: false },
				deployments: { stage: { enabled: true, approvalRequired: false } },
			}, postgres?.db)
			const custody = createHarness()
			try {
				const github = await githubHttpSource(fixture, custody.d1)
				const c = { ...fixture.c, source: github.source, now: () => Math.floor(Date.now() / 1000) }
				const revision = await pullRequest({ ...fixture, c })
				const observations = github.source.observations
				if (observations === undefined) throw new Error('missing native observations')
				const observed = await observations.observe({
					sourceBinding: revision.source,
					registration: revision.registration,
					pullRequestNumber: 1,
					signal: c.signal,
				})
				if (observed.pullRequest === null) throw new Error('missing observed PR')
				const mergeDecision = await decideDeliveryAutomation(c, {
					kind: 'merge',
					revision,
					expectedCommitSha: head,
					pullRequest: observed.pullRequest,
					checks: observed.checks,
					method: 'squash',
				})
				if (mergeDecision.subject.kind !== 'merge') throw new Error('wrong merge subject')
				const receipt = await mergeDeliveryPullRequest(c, { operationId: 'merge', decisionId: mergeDecision.decisionId, subject: mergeDecision.subject })
				expect(receipt.pullRequest).toEqual({ number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: merged })
				expect(github.currentBase()).toBe(merged)
				const mergedObservation = await observations.observe({
					sourceBinding: revision.source,
					registration: revision.registration,
					pullRequestNumber: 1,
					signal: c.signal,
				})
				expect(mergedObservation.baseCommitSha).toBe(base)
				expect(mergedObservation.currentBaseCommitSha).toBe(merged)
				const subject: DeliveryDeploySubjectDto = {
					kind: 'deploy',
					revision,
					expectedCommitSha: merged,
					ref: revision.source.baseRef,
					trigger: 'manual',
					pullRequest: { ...receipt.pullRequest, mergeCommitSha: merged },
				}
				const decision = await decideDeliveryAutomation(c, subject)
				expect(decision.outcome).toBe('allowed')
				const queued: Array<{ runId: string }> = []
				const authorizeDelivery = (value: typeof decision) => revalidateDecision(c, value)
				const runs = {
					repositories: c.repositories,
					auth: c.auth,
					queue: {
						send: async (message: { runId: string }) => {
							queued.push(message)
						},
					},
					logs: { get: async () => null },
					cancel: async () => {},
					authorizeDelivery,
				}
				const run = await triggerDeployUseCase(runs, { appId: 'app', env: 'stage', decisionId: decision.decisionId, expectedCommitSha: merged })
				let deployments = 0
				const deps: RunDeps = {
					repositories: c.repositories,
					authorizeDelivery,
					provider: {
						id: 'cloudflare',
						normalizeRegistration: value => value,
						deploy: async request => {
							deployments++
							expect(request.app.source.ref).toBe(merged)
							return { state: 'succeeded' }
						},
					},
					secrets: {
						resolveSecret: async () => {
							throw new Error('no fixture secrets')
						},
					},
					lock: { acquire: async () => true, renew: async () => true, release: async () => {} },
					logs: { put: async () => {} },
				}
				expect(queued).toEqual([{ runId: run.id }])
				const message = queued.shift()
				if (message === undefined) throw new Error('missing queued deploy message')
				expect((await executeDeploy(deps, message)).status).toBe('succeeded')
				expect(deployments).toBe(1)
				const mutations = github.calls.filter(call => call.method !== 'GET' && !call.path.endsWith('/access_tokens'))
				for (
					const { evidence, status } of [
						{ evidence: { target: 'e'.repeat(40) }, status: 409 },
						{ evidence: { historicalBase: 'e'.repeat(40) }, status: 409 },
						{ evidence: { mergeCommit: 'e'.repeat(40) }, status: 409 },
						{ evidence: { head: 'e'.repeat(40) }, status: 503 },
					]
				) {
					github.changeEvidence(evidence)
					await expect(decideDeliveryAutomation(c, subject)).rejects.toMatchObject({ httpStatus: status })
					await expect(revalidateDecision(c, decision)).rejects.toMatchObject({ httpStatus: status })
				}
				github.changeEvidence({})
				await expect(decideDeliveryAutomation(c, { ...subject, ref: revision.source.ref })).rejects.toMatchObject({ httpStatus: 409 })
				await expect(decideDeliveryAutomation(c, {
					...subject,
					expectedCommitSha: 'e'.repeat(40),
					pullRequest: { ...subject.pullRequest, mergeCommitSha: 'e'.repeat(40) },
				})).rejects.toMatchObject({ httpStatus: 409 })
				const stale = await triggerDeployUseCase(runs, { appId: 'app', env: 'stage', decisionId: decision.decisionId })
				github.changeEvidence({ target: 'e'.repeat(40) })
				expect((await executeDeploy(deps, { runId: stale.id })).status).toBe('failed')
				expect(deployments).toBe(1)
				expect(github.calls.filter(call => call.method !== 'GET' && !call.path.endsWith('/access_tokens'))).toEqual(mutations)
			} finally {
				custody.sqlite.close()
				fixture.harness.sqlite.close()
				await postgres?.close()
			}
		},
	)
}
import { githubTreeResponse } from './helpers/github-tree'
