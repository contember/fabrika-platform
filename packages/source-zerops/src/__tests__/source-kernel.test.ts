import {
	deliveryPublicationIntentSha256,
	deliverySourceOperationRequestSha256,
	deliveryTrustedSourceBundleSha256,
	evaluateDeliveryAutomation,
} from '@fabrika/control-contract'
import type {
	DeliveryCloudflareSourceBindingDto,
	DeliveryDecisionDto,
	DeliveryModelFileChangeDto,
	DeliveryPublicationIntentDto,
	DeliveryRegistrationIdentityDto,
	DeliveryTrustedSourceBundleDto,
	EffectiveDeliveryPolicyDto,
} from '@fabrika/control-contract'
import type { GitHubBuilderRepositoryRequest } from '@fabrika/github-app'
import {
	createSourceBindingResolver,
	createSourceRepositoryClientFactory,
	parseSourcePublishRequest,
	SourceMutations,
	SourceObservations,
} from '@fabrika/source-zerops/kernel'
import type { SourceBuilderBinding, SourcePublishRequest, SourcePullRequestRequest, SourceRepositoryConnection } from '@fabrika/source-zerops/kernel'
import { SOURCE_MUTATION_MIGRATIONS, sourceMutationDigest, SqlSourceMutationStore } from '@fabrika/source-zerops/mutation-store'
import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createBuilderRepositoryClient } from '../../../github-app/src/repository'
import { mutationObject, mutationText } from '../mutation-codecs'
import { SourceTestDatabase } from './mutation-database'

const base = 'a'.repeat(40), head = 'b'.repeat(40), treeSha = 'f'.repeat(40), mergeSha = 'c'.repeat(40)
const now = 1791072000
const signal = new AbortController().signal
const source: DeliveryCloudflareSourceBindingDto = {
	provider: 'cloudflare',
	installationId: 42,
	owner: 'example',
	repository: 'app',
	ref: 'refs/heads/builder',
	baseRef: 'refs/heads/main',
}
const registration: DeliveryRegistrationIdentityDto = { appId: 'app', env: 'preview', provider: 'cloudflare', sha256: 'd'.repeat(64) }
const actor = { principalId: 'person', actorId: 'builder', delegationId: 'delegation' }
const binding: SourceBuilderBinding = {
	appId: 'app',
	env: 'preview',
	registrationSha256: registration.sha256,
	connectionId: 'cf-owned-connection',
	githubAppId: '123',
	credentialSha256: 'e'.repeat(64),
	installationId: 42,
	repositoryId: 100,
	owner: source.owner,
	repository: source.repository,
	ref: source.ref,
	baseRef: source.baseRef,
	allowedPaths: ['src/app.ts', 'src/obsolete.ts', 'wrangler.jsonc'],
	requiredChecks: [{ kind: 'check-run', name: 'test', appId: 11 }],
}
const policy: EffectiveDeliveryPolicyDto = {
	version: 1,
	appId: 'app',
	organization: 'example',
	revision: { platformRevision: 1, projectRevision: null },
	rules: { pullRequest: { enabled: true, approvalRequired: false }, merge: { enabled: true, approvalRequired: false }, deployments: {} },
}
function decision(subject: DeliveryDecisionDto['subject'], decisionId = 'decision'): DeliveryDecisionDto {
	return evaluateDeliveryAutomation({ decisionId, policy, subject, actor, now, expiresAt: now + 60 })
}
function prInput(): SourcePullRequestRequest {
	const subject = {
		kind: 'pull-request',
		expectedCommitSha: head,
		revision: { revisionId: 'revision', source, registration, baseCommitSha: base, commitSha: head },
	} satisfies SourcePullRequestRequest['subject']
	return { operationId: 'operation', decisionId: 'decision', subject, sourceBinding: source, title: 'Update', body: '', decision: decision(subject) }
}
async function prIdentity(input: SourcePullRequestRequest) {
	return {
		operationId: input.operationId,
		source,
		actor,
		requestSha256: await deliverySourceOperationRequestSha256(
			{
				kind: 'pull-request',
				request: {
					operationId: input.operationId,
					decisionId: input.decisionId,
					subject: input.subject,
					title: input.title,
					body: input.body,
				},
			},
			source,
			actor,
		),
	}
}
async function publication(
	modelFiles: readonly DeliveryModelFileChangeDto[] = [{ path: 'src/app.ts', content: 'export const app = 1' }, {
		path: 'src/obsolete.ts',
		content: null,
	}],
): Promise<SourcePublishRequest> {
	let bundle: DeliveryTrustedSourceBundleDto = {
		version: 1,
		bundleId: 'bundle',
		source,
		registration,
		modelPaths: modelFiles.map((file) => file.path),
		compiledFiles: [{ path: 'wrangler.jsonc', content: '{"name":"app"}' }],
		sha256: '0'.repeat(64),
	}
	bundle = { ...bundle, sha256: await deliveryTrustedSourceBundleSha256(bundle) }
	let intent: DeliveryPublicationIntentDto = {
		publication: {
			publicationId: 'publication',
			revisionId: 'revision',
			source,
			registration,
			expectedBaseCommitSha: base,
			expectedHeadCommitSha: null,
			trustedConfigSha256: bundle.sha256,
			intentSha256: '0'.repeat(64),
		},
		modelFiles,
		commit: {
			message: 'Publish',
			author: { name: 'Builder', email: 'builder@example.test', timestamp: now },
			committer: { name: 'Builder', email: 'builder@example.test', timestamp: now },
		},
	}
	intent = { ...intent, publication: { ...intent.publication, intentSha256: await deliveryPublicationIntentSha256(intent) } }
	return {
		operationId: 'publication-operation',
		decisionId: 'publish-decision',
		publicationId: 'publication',
		sourceBinding: source,
		intent,
		trustedSourceBundle: bundle,
		decision: decision({ kind: 'publish', publication: intent.publication }, 'publish-decision'),
	}
}

const databases: SourceTestDatabase[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.sqlite.close()
})

async function harness(options: {
	publication?: SourcePublishRequest
	connection?: Partial<SourceRepositoryConnection>
	store?: (db: SourceTestDatabase) => SqlSourceMutationStore
} = {}) {
	const db = new SourceTestDatabase()
	databases.push(db)
	for (const migration of SOURCE_MUTATION_MIGRATIONS) {
		for (const sql of migration.statements) await db.prepare(sql).run()
	}
	const store = options.store?.(db) ?? new SqlSourceMutationStore(db)
	const configuredBinding = options.publication === undefined ? binding : {
		...binding,
		allowedPaths: [...options.publication.intent.modelFiles, ...options.publication.trustedSourceBundle.compiledFiles].map((file) => file.path),
	}
	let clock = now, tokenClock = now * 1000, lost = false, syncThrow = false, noEffect = false, observedPr = false, merged = false
	let builderHead: string | null = options.publication === undefined ? head : null
	let selected = 0
	const requests: GitHubBuilderRepositoryRequest[] = []
	const calls: { method: string; url: string; body: unknown }[] = []
	const repo = { id: 100, name: 'app', full_name: 'example/app', owner: { login: 'example' } }
	const pr = () => ({
		number: 1,
		html_url: 'https://github.com/example/app/pull/1',
		state: merged ? 'closed' : 'open',
		merged,
		merged_at: merged ? '2026-10-04T00:00:00Z' : null,
		merge_commit_sha: merged ? mergeSha : null,
		draft: false,
		mergeable: true,
		mergeable_state: 'clean',
		head: { ref: 'builder', sha: head, repo },
		base: { ref: 'main', sha: base, repo },
	})
	const ref = (branch: string, sha: string) => ({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha } })
	const blobs = new Map<string, string>()
	const blob = (path: string, content: string) => {
		const size = new TextEncoder().encode(content).length
		const sha = createHash('sha1').update(`blob ${size}\0${content}`).digest('hex')
		blobs.set(sha, content)
		return { path, sha, size, mode: '100644', type: 'blob' }
	}
	let tree = [blob('src/app.ts', 'export const app = 1')]
	const removedPaths: string[] = []
	let commitBody: Record<string, unknown> = {}
	let readHook: (path: string) => void = () => {}
	const repositoryClient = createSourceRepositoryClientFactory({
		resolveConnection: async (resolved, cancellation) => {
			selected++
			expect(resolved.connectionId).toBe('cf-owned-connection')
			expect(resolved.githubAppId).toBe('123')
			return {
				state: 'active',
				connectionId: resolved.connectionId,
				githubAppId: resolved.githubAppId,
				credentialSha256: resolved.credentialSha256,
				capability: 'builder-write',
				permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' },
				mintBuilderRepositoryClient: async (request) => {
					expect(request.signal).toBe(cancellation)
					requests.push(request)
					return createBuilderRepositoryClient({
						...request,
						token: 'cf-owned-installation-token',
						expiresAt: now * 1000 + 120_000,
						apiBaseUrl: 'https://api.github.com',
						timeoutMs: 1000,
						now: () => tokenClock,
						fetch: (url, init) => {
							const parsed = new URL(String(url)), method = init?.method ?? 'GET'
							expect(parsed.origin).toBe('https://api.github.com')
							const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null
							calls.push({ method, url: String(url), body })
							const path = parsed.pathname.replace('/repos/example/app', '')
							if (method === 'GET') {
								readHook(path)
								if (path === '/git/ref/heads/main') return Promise.resolve(Response.json(ref('main', base)))
								if (path === '/git/ref/heads/builder') {
									return Promise.resolve(builderHead === null ? new Response('', { status: 404 }) : Response.json(ref('builder', builderHead)))
								}
								if (path.startsWith('/git/commits/')) {
									return Promise.resolve(
										Response.json({
											...commitBody,
											sha: path.endsWith(base) ? base : head,
											tree: { sha: treeSha },
											parents: [{ sha: base }],
											message: 'Publish',
										}),
									)
								}
								if (path.startsWith('/git/trees/')) {
									const requestedSha = path.slice('/git/trees/'.length)
									const directories = new Map<string, string>([[treeSha, '']])
									for (const entry of tree) {
										const parts = entry.path.split('/')
										for (let length = 1; length < parts.length; length++) {
											const directory = parts.slice(0, length).join('/')
											directories.set(createHash('sha1').update(directory).digest('hex'), directory)
										}
									}
									const directory = directories.get(requestedSha)
									if (directory === undefined) throw new Error('missing test directory')
									const prefix = directory === '' ? '' : `${directory}/`
									return Promise.resolve(Response.json({
										sha: requestedSha,
										truncated: false,
										tree: [
											...[...directories].filter(([, name]) => name !== directory && name.startsWith(prefix) && !name.slice(prefix.length).includes('/'))
												.map(([sha, name]) => ({ path: name.slice(prefix.length), sha, type: 'tree', mode: '040000' })),
											...tree.filter(entry => entry.path.startsWith(prefix) && !entry.path.slice(prefix.length).includes('/'))
												.map(entry => ({ ...entry, path: entry.path.slice(prefix.length) })),
										],
									}))
								}
								if (path === '/pulls') return Promise.resolve(Response.json(observedPr ? [pr()] : []))
								if (path === '/pulls/1') return Promise.resolve(Response.json(pr()))
								if (path.endsWith('/check-runs')) {
									return Promise.resolve(
										Response.json({
											total_count: 1,
											check_runs: [{ name: 'test', app: { id: 11 }, head_sha: head, status: 'completed', conclusion: 'success' }],
										}),
									)
								}
								if (path.endsWith('/status')) return Promise.resolve(Response.json({ sha: head, total_count: 0, statuses: [] }))
								if (path.startsWith('/compare/')) {
									return Promise.resolve(Response.json({
										base_commit: { sha: base },
										status: 'ahead',
										total_commits: 1,
										commits: [{ sha: head, commit: { tree: { sha: treeSha } } }],
										files: [
											...tree.map((entry) => ({ filename: entry.path, sha: entry.sha, status: 'modified' })),
											...removedPaths.map((filename) => ({ filename, sha: base, status: 'removed' })),
										],
									}))
								}
								if (path.startsWith('/git/blobs/')) {
									const sha = path.slice('/git/blobs/'.length), content = blobs.get(sha)
									if (content === undefined) throw new Error('missing test blob')
									return Promise.resolve(
										Response.json({
											sha,
											size: new TextEncoder().encode(content).length,
											encoding: 'base64',
											content: Buffer.from(content).toString('base64'),
										}),
									)
								}
							} else {
								if (syncThrow) throw new Error('private-cf-secret-synchronous-fetch')
								if (path === '/pulls') {
									observedPr = !noEffect
									return lost ? Promise.reject(new Error('private-cf-secret-lost-response')) : Promise.resolve(Response.json(pr()))
								}
								if (path === '/pulls/1/merge') {
									merged = true
									return Promise.resolve(Response.json({ merged: true, sha: mergeSha }))
								}
								if (path === '/git/trees') {
									const data = mutationObject(body, ['base_tree', 'tree']), changes = data['tree']
									if (!Array.isArray(changes)) throw new Error('invalid test tree')
									tree = changes.flatMap((raw: unknown) => {
										const entry = mutationObject(
											raw,
											typeof raw === 'object' && raw !== null && Reflect.has(raw, 'sha')
												? ['path', 'mode', 'type', 'sha']
												: ['path', 'mode', 'type', 'content'],
										)
										if (entry['sha'] === null) {
											removedPaths.push(mutationText(entry['path'], 500))
											return []
										}
										const content = mutationText(entry['content'], 64 * 1024, true)
										return [blob(mutationText(entry['path'], 500), content)]
									})
									return Promise.resolve(Response.json({ sha: treeSha, truncated: false, tree }))
								}
								if (path === '/git/commits') {
									commitBody = mutationObject(body, ['message', 'tree', 'parents', 'author', 'committer'])
									return Promise.resolve(Response.json({ ...commitBody, sha: head, tree: { sha: treeSha }, parents: [{ sha: base }] }))
								}
								if (path === '/git/refs') {
									builderHead = head
									return Promise.resolve(Response.json(ref('builder', head)))
								}
							}
							throw new Error('unexpected native GitHub request')
						},
					})
				},
				...options.connection,
			}
		},
	})
	const bindingResolver = createSourceBindingResolver({ provider: 'cloudflare', bindings: [configuredBinding] })
	const createKernel = () => new SourceMutations({ bindingResolver, repositoryClient, store, now: () => clock })
	return {
		db,
		store,
		calls,
		requests,
		bindingResolver,
		repositoryClient,
		kernel: createKernel(),
		createKernel,
		observations: new SourceObservations({ bindingResolver, repositoryClient, now: () => clock }),
		selected: () => selected,
		clock: (value: number) => {
			clock = value
		},
		tokenClock: (value: number) => {
			tokenClock = value
		},
		lose: (withoutEffect = false) => {
			lost = true
			noEffect = withoutEffect
		},
		syncThrow: () => {
			syncThrow = true
		},
		readHook: (hook: typeof readHook) => {
			readHook = hook
		},
		exposePr: () => {
			observedPr = true
		},
	}
}

test('native CF composition publishes, observes, creates PR and merges through the shared kernel with zero Zerops traffic', async () => {
	const input = await publication(), h = await harness({ publication: input })
	const published = await h.kernel.publishRevision(input, signal)
	expect(published.revision.source).toEqual(source)
	expect(published.revision.commitSha).toBe(head)
	const treeRequest = h.calls.find((call) => call.url.endsWith('/git/trees') && call.method === 'POST')
	expect(treeRequest?.body).toEqual({
		base_tree: treeSha,
		tree: [
			{ path: 'src/app.ts', mode: '100644', type: 'blob', content: 'export const app = 1' },
			{ path: 'src/obsolete.ts', mode: '100644', type: 'blob', sha: null },
			{ path: 'wrangler.jsonc', mode: '100644', type: 'blob', content: '{"name":"app"}' },
		],
	})
	const receipt = await h.kernel.createPullRequest(prInput(), signal)
	const observation = await h.observations.observe({ sourceBinding: source, registration, pullRequestNumber: 1 }, signal)
	expect(observation.protection.state).toBe('satisfied')
	expect(observation.requiredChecks).toEqual(binding.requiredChecks)
	const subject = {
		kind: 'merge',
		revision: prInput().subject.revision,
		expectedCommitSha: head,
		method: 'merge',
		pullRequest: receipt.pullRequest,
		checks: [],
	} satisfies DeliveryDecisionDto['subject']
	expect(
		(await h.kernel.mergePullRequest({
			operationId: 'merge-operation',
			decisionId: 'merge-decision',
			sourceBinding: source,
			subject,
			decision: decision(subject, 'merge-decision'),
		}, signal)).pullRequest.mergeCommitSha,
	).toBe(mergeSha)
	expect(
		h.requests.every((request) =>
			request.installationId === 42 && request.repositoryId === 100 && request.owner === 'example' && request.repository === 'app'
		),
	).toBe(true)
	expect(h.calls.every((call) => new URL(call.url).origin === 'https://api.github.com')).toBe(true)
	expect(JSON.stringify([published, observation, receipt])).not.toContain('cf-owned-installation-token')
})

test('native CF identity mismatches are refused before connection or secret selection', async () => {
	const h = await harness(), input = prInput()
	for (
		const changed of [{ ...source, installationId: 43 }, { ...source, owner: 'other' }, { ...source, repository: 'other' }, {
			...source,
			ref: 'refs/heads/other',
		}, { ...source, baseRef: 'refs/heads/other' }]
	) {
		await expect(h.kernel.createPullRequest({ ...input, sourceBinding: changed }, signal)).rejects.toThrow('forbidden')
		await expect(h.observations.observe({ sourceBinding: changed, registration }, signal)).rejects.toThrow('forbidden')
	}
	for (
		const changed of [{ ...registration, appId: 'other' }, { ...registration, env: 'prod' }, { ...registration, sha256: '0'.repeat(64) }, {
			...registration,
			provider: 'zerops',
		}]
	) {
		await expect(h.observations.observe({ sourceBinding: source, registration: changed }, signal)).rejects.toThrow('forbidden')
	}
	const zerops = { ...source, provider: 'zerops', connectionId: 'request-selected' } satisfies SourcePullRequestRequest['sourceBinding']
	await expect(h.kernel.createPullRequest({ ...input, sourceBinding: zerops }, signal)).rejects.toThrow('forbidden')
	await expect(h.observations.observe({ sourceBinding: zerops, registration: { ...registration, provider: 'zerops' } }, signal)).rejects.toThrow(
		'forbidden',
	)
	expect(h.selected()).toBe(0)
	expect(h.calls).toEqual([])
	expect(await h.store.read('operation')).toBeNull()
})

test('native CF factory refuses unopted, read-only, inactive, or identity-drifted custody before minting', async () => {
	const invalid: Partial<SourceRepositoryConnection>[] = [
		{ capability: undefined },
		{ capability: 'source-read' },
		{ state: 'inactive' },
		{ connectionId: 'other' },
		{ githubAppId: '124' },
		{ credentialSha256: '0'.repeat(64) },
		{ permissions: { contents: 'read' } },
		{ mintBuilderRepositoryClient: undefined },
	]
	for (const connection of invalid) {
		const h = await harness({ connection })
		await expect(h.kernel.createPullRequest(prInput(), signal)).rejects.toThrow('forbidden')
		await expect(h.observations.observe({ sourceBinding: source, registration }, signal)).rejects.toThrow('forbidden')
		expect(h.requests).toEqual([])
		expect(h.calls).toEqual([])
		expect((await h.store.read('operation'))?.state).toBe('refused')
	}
})

test('native CF admitted lost response reconciles by GET through a replacement kernel without a second write', async () => {
	const h = await harness()
	h.lose()
	await expect(h.kernel.createPullRequest(prInput(), signal)).rejects.toThrow('outcome-unknown')
	expect((await h.store.read('operation'))?.state).toBe('unknown')
	const result = await h.createKernel().createPullRequest(prInput(), signal)
	expect(result.pullRequest.number).toBe(1)
	expect(h.calls.filter((call) => call.method !== 'GET')).toHaveLength(1)
	expect((await h.store.read('operation'))?.state).toBe('complete')
})

test('native CF historical unknown never reopens admission after decision expiry or a negative GET', async () => {
	for (const mode of ['lost-no-effect', 'sync-throw']) {
		const h = await harness()
		if (mode === 'sync-throw') h.syncThrow()
		else h.lose(true)
		await expect(h.kernel.createPullRequest(prInput(), signal)).rejects.toThrow('outcome-unknown')
		await expect(h.createKernel().createPullRequest(prInput(), signal)).rejects.toThrow('outcome-unknown')
		h.clock(now + 61)
		await expect(h.createKernel().createPullRequest(prInput(), signal)).rejects.toThrow('forbidden')
		const input = prInput(), operation = await prIdentity(input)
		expect((await h.createKernel().status({ operation, actor }, signal)).state).toBe('indeterminate')
		await expect(h.store.reserve('other-operation', 'repository:100', { changed: true })).rejects.toThrow('busy')
		expect((await h.store.read('operation'))?.state).toBe('unknown')
		expect(h.calls.filter((call) => call.method !== 'GET')).toHaveLength(1)
	}
})

test('native CF synchronous send guard rechecks decision freshness after the durable dispatch fence', async () => {
	let clock = now
	class ExpiringStore extends SqlSourceMutationStore {
		override async prepareDispatch(operationId: string, workerId: string): Promise<void> {
			await super.prepareDispatch(operationId, workerId)
			clock = now + 61
		}
	}
	const h = await harness({ store: (db) => new ExpiringStore(db) })
	const kernel = new SourceMutations({ bindingResolver: h.bindingResolver, repositoryClient: h.repositoryClient, store: h.store, now: () => clock })
	await expect(kernel.createPullRequest(prInput(), signal)).rejects.toThrow('forbidden')
	expect(h.calls.filter((call) => call.method !== 'GET')).toEqual([])
	expect((await h.store.read('operation'))?.state).toBe('refused')
})

test('native CF stale worker cannot dispatch or complete after ownership CAS is lost', async () => {
	class LostOwnerStore extends SqlSourceMutationStore {
		override async prepareDispatch(operationId: string, workerId: string): Promise<void> {
			await this.release(operationId, workerId)
			await this.claim(operationId, 'replacement-worker')
			await super.prepareDispatch(operationId, workerId)
		}
	}
	const h = await harness({ store: (db) => new LostOwnerStore(db) })
	await expect(h.kernel.createPullRequest(prInput(), signal)).rejects.toThrow('outcome-unknown')
	expect(h.calls.filter((call) => call.method !== 'GET')).toEqual([])
	expect((await h.store.read('operation'))?.workerId).toBe('replacement-worker')
	await expect(h.store.save('operation', 'stale-worker', 'complete', null, {})).rejects.toThrow('conflict')
})

test('native CF binding drift during preparation is refused by the synchronous send guard', async () => {
	let current = binding
	class DriftingStore extends SqlSourceMutationStore {
		override async prepareDispatch(operationId: string, workerId: string): Promise<void> {
			await super.prepareDispatch(operationId, workerId)
			current = { ...binding, githubAppId: '124' }
		}
	}
	const h = await harness({ store: (db) => new DriftingStore(db) })
	const kernel = new SourceMutations({
		store: h.store,
		repositoryClient: h.repositoryClient,
		now: () => now,
		bindingResolver: { provider: 'cloudflare', resolve: () => current },
	})
	await expect(kernel.createPullRequest(prInput(), signal)).rejects.toThrow('forbidden')
	expect(h.calls.filter((call) => call.method !== 'GET')).toEqual([])
	expect((await h.store.read('operation'))?.state).toBe('refused')
})

test('native CF stopped-worker recovery audits exact identity and preserves permanent unknown admission', async () => {
	const h = await harness()
	h.lose(true)
	await expect(h.kernel.createPullRequest(prInput(), signal)).rejects.toThrow('outcome-unknown')
	await h.store.claim('operation', 'dead-worker')
	const recovery = {
		operationId: 'operation',
		workerId: 'dead-worker',
		confirmedStoppedWorkerId: 'dead-worker',
		operatorId: 'cf-operator',
		stopEvidenceId: 'worker-termination-proof',
	}
	await expect(h.store.recoverStoppedWorker({ ...recovery, confirmedStoppedWorkerId: 'wrong-worker' })).rejects.toThrow('forbidden')
	const receipt = await h.store.recoverStoppedWorker(recovery)
	expect(receipt.state).toBe('unknown')
	expect((await h.store.read('operation'))?.workerId).toBeNull()
	await expect(h.store.save('operation', 'dead-worker', 'complete', null, {})).rejects.toThrow('conflict')
	await expect(h.createKernel().createPullRequest(prInput(), signal)).rejects.toThrow('outcome-unknown')
	expect(h.calls.filter((call) => call.method !== 'GET')).toHaveLength(1)
	expect(
		await h.db.prepare('SELECT stopped_worker_id, operator_id, stop_evidence_id, prior_state FROM source_mutation_worker_recoveries WHERE audit_id = ?')
			.bind(receipt.auditId).first<unknown>(),
	).toEqual({ stopped_worker_id: 'dead-worker', operator_id: 'cf-operator', stop_evidence_id: 'worker-termination-proof', prior_state: 'unknown' })
})

test('native CF publication keeps the exact 256-change and null-deletion contract through real GitHub validation', async () => {
	const input = await publication(
		Array.from({ length: 255 }, (_, index) => ({ path: `src/file-${index}.ts`, content: index === 0 ? null : `content ${index}` })),
	)
	const h = await harness({ publication: input })
	expect((await h.kernel.publishRevision(input, signal)).intentSha256).toBe(input.intent.publication.intentSha256)
	expect((await h.store.read(input.operationId))?.state).toBe('complete')
	expect(h.calls.filter((call) => call.method === 'POST')).toHaveLength(3)
	const post = h.calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/trees'))
	const tree = mutationObject(post?.body, ['base_tree', 'tree'])['tree']
	expect(Array.isArray(tree) ? tree.length : 0).toBe(256)
})

test('native CF invalid publication counts, byte budgets and metadata fail before durable intent or secret custody', async () => {
	const h = await harness()
	const normal = await publication()
	const tooMany = await publication(Array.from({ length: 256 }, (_, index) => ({ path: `src/file-${index}.ts`, content: null })))
	const tooLarge = {
		...normal,
		intent: {
			...normal.intent,
			modelFiles: Array.from({ length: 5 }, (_, index) => ({ path: `src/file-${index}.ts`, content: 'x'.repeat(64 * 1024) })),
		},
	}
	for (
		const input of [
			tooMany,
			tooLarge,
			{ ...normal, intent: { ...normal.intent, commit: { ...normal.intent.commit, author: { ...normal.intent.commit.author, timestamp: now + 0.5 } } } },
			{ ...normal, intent: { ...normal.intent, modelFiles: [{ path: 'src/app.ts', content: 'x'.repeat(64 * 1024 + 1) }] } },
			{ ...normal, intent: { ...normal.intent, commit: { ...normal.intent.commit, committer: { ...normal.intent.commit.committer, name: 'Other' } } } },
		]
	) await expect(h.kernel.publishRevision(input, signal)).rejects.toThrow()
	expect(() =>
		parseSourcePublishRequest({
			...normal,
			trustedSourceBundle: { ...normal.trustedSourceBundle, compiledFiles: [{ path: 'wrangler.jsonc', content: null }] },
		})
	).toThrow()
	expect(h.selected()).toBe(0)
	expect(await h.store.read('publication-operation')).toBeNull()
})

test('native CF actor and decision freshness remain exact admission requirements', async () => {
	const h = await harness(), input = prInput()
	for (
		const changed of [{ ...input.decision, createdAt: now + 1 }, { ...input.decision, expiresAt: now }, {
			...input.decision,
			subject: { ...input.subject, expectedCommitSha: base },
		}, { ...input.decision, decisionId: 'other' }]
	) {
		await expect(h.kernel.createPullRequest({ ...input, decision: changed }, signal)).rejects.toThrow()
	}
	await h.kernel.createPullRequest(input, signal)
	const operation = await prIdentity(input)
	await expect(h.kernel.status({ operation, actor: { ...actor, delegationId: 'other' } }, signal)).rejects.toThrow('forbidden')
	expect((await h.kernel.status({ operation, actor }, signal)).state).toBe('completed')
})

test('portable store migrations are explicit, preserve synchronous digest identity, and never run from kernel construction', async () => {
	const db = new SourceTestDatabase()
	databases.push(db)
	const store = new SqlSourceMutationStore(db)
	new SourceMutations({
		store,
		bindingResolver: createSourceBindingResolver({ provider: 'cloudflare', bindings: [binding] }),
		repositoryClient: async () => {
			throw new Error('unused')
		},
	})
	expect(await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<unknown>()).toEqual({ results: [] })
	expect(SOURCE_MUTATION_MIGRATIONS.map(({ bundle, filename }) => ({ bundle, filename }))).toEqual([
		{ bundle: 'source-mutations', filename: '0001_source_mutation_ledger.sql' },
	])
	for (const migration of SOURCE_MUTATION_MIGRATIONS) for (const sql of migration.statements) await db.prepare(sql).run()
	await store.reserve('operation', 'repository:100', { immutable: 'payload', deleted: null })
	expect((await store.read('operation'))?.requestDigest).toBe(createHash('sha256').update('{"immutable":"payload","deleted":null}').digest('hex'))
	const row = await store.read('operation')
	if (row === null) throw new Error('missing portable ledger row')
	expect(sourceMutationDigest({ immutable: 'payload', deleted: null })).toBe(row.requestDigest)
})

test('portable entrypoints bundle without Source runtime, Zerops custody, process globals or node filesystem', async () => {
	const built = await Bun.build({
		entrypoints: [`${import.meta.dir}/../kernel.ts`, `${import.meta.dir}/../mutation-store.ts`],
		target: 'browser',
		external: ['node:crypto'],
	})
	expect(built.success).toBe(true)
	for (const output of built.outputs) {
		const text = await output.text()
		expect(text).not.toMatch(
			/@fabrika\/platform-node|node:fs|Bun\.|process\.(?:env|cwd)|snapshotV2|mintSourceBuilderRepositoryClient|ZeropsSourceService/,
		)
	}
})
