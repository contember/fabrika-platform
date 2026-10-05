import {
	assertDeliveryPublicationIntent,
	deliveryPublicationIntentSha256,
	deliverySourceOperationRequestSha256,
	deliveryTrustedSourceBundleSha256,
	evaluateDeliveryAutomation,
	parseCreateDeliveryPublicationRequest,
	parseDeliverySourceBinding,
	parseDeliveryTrustedSourceBundle,
} from '@fabrika/control-contract'
import type {
	DeliveryDecisionDto,
	DeliveryMergeSubjectDto,
	DeliveryModelFileChangeDto,
	DeliveryPublicationIntentDto,
	DeliveryPullRequestSubjectDto,
	DeliveryTrustedSourceBundleDto,
	DeliveryZeropsSourceBindingDto,
	EffectiveDeliveryPolicyDto,
} from '@fabrika/control-contract'
import { GitHubRepositoryError } from '@fabrika/github-app'
import type { GitHubBuilderRepositoryClient, GitHubCreateCommitInput, GitHubPullRequest, GitHubRequiredCheck } from '@fabrika/github-app'
import { buildZeropsSourceCredentialActivateResponseV2, buildZeropsSourceCredentialStatusResponseV2 } from '@fabrika/provider-zerops'
import type { ZeropsSourceGitHubAppIdentityV1 } from '@fabrika/provider-zerops'
import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createBuilderRepositoryClient } from '../../../github-app/src/repository'
import { MAX_GIT_METADATA_RESPONSE_BYTES } from '../../../github-app/src/repository-validation'
import { GitHubConnection, type SourceGitHubConnection } from '../github-connection'
import { ZeropsSourceMutationClient } from '../mutation-client'
import type { SourceMergeRequest, SourcePublishRequest, SourcePullRequestRequest } from '../mutation-codecs'
import { mutationFilePath, parseSourcePublishRequest } from '../mutation-codecs'
import { parseSourceBuilderBindings, type SourceBuilderBinding } from '../mutation-config'
import { SqlSourceMutationStore } from '../mutation-store'
import type { SourceMutationRecord } from '../mutation-store'
import { ZeropsSourceMutations } from '../mutations'
import { ZeropsSourceService } from '../service'
import { SourceTestDatabase } from './mutation-database'

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const merged = 'c'.repeat(40)
const now = 1790899200
const source: DeliveryZeropsSourceBindingDto = {
	provider: 'zerops',
	connectionId: 'connection',
	installationId: 42,
	owner: 'example',
	repository: 'app',
	ref: 'refs/heads/builder',
	baseRef: 'refs/heads/main',
}
const registration = { appId: 'app', env: 'preview', provider: 'zerops', sha256: 'd'.repeat(64) }
const actor = { principalId: 'person', actorId: 'builder', delegationId: 'delegation' }
const binding: SourceBuilderBinding = {
	appId: 'app',
	env: 'preview',
	registrationSha256: registration.sha256,
	connectionId: source.connectionId,
	githubAppId: '123',
	credentialSha256: 'e'.repeat(64),
	installationId: 42,
	repositoryId: 100,
	owner: 'example',
	repository: 'app',
	ref: source.ref,
	baseRef: source.baseRef,
	allowedPaths: ['src/app.ts', 'zerops.yaml'],
	requiredChecks: [{ kind: 'check-run', name: 'test', appId: 11 }],
}
const policy: EffectiveDeliveryPolicyDto = {
	version: 1,
	appId: 'app',
	organization: 'example',
	revision: { platformRevision: 1, projectRevision: null },
	rules: { pullRequest: { enabled: true, approvalRequired: false }, merge: { enabled: true, approvalRequired: false }, deployments: {} },
}
const prSubject: DeliveryPullRequestSubjectDto = {
	kind: 'pull-request',
	expectedCommitSha: head,
	revision: { revisionId: 'revision', source, registration, baseCommitSha: base, commitSha: head },
}
function decision(subject: DeliveryDecisionDto['subject'], decisionId = 'decision'): DeliveryDecisionDto {
	return evaluateDeliveryAutomation({ decisionId, policy, subject, actor, now, expiresAt: now + 60 })
}
function prInput(operationId = 'pr-operation'): SourcePullRequestRequest {
	return {
		operationId,
		decisionId: 'decision',
		subject: prSubject,
		title: 'Update application',
		body: '',
		sourceBinding: source,
		decision: decision(prSubject),
	}
}
function mergeInput(): SourceMergeRequest {
	const subject: DeliveryMergeSubjectDto = {
		kind: 'merge',
		revision: prSubject.revision,
		expectedCommitSha: head,
		method: 'merge',
		pullRequest: { number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: null },
		checks: [],
	}
	return {
		operationId: 'merge-operation',
		decisionId: 'merge-decision',
		subject,
		sourceBinding: source,
		decision: decision(subject, 'merge-decision'),
	}
}
const databases: SourceTestDatabase[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.sqlite.close()
})

async function harness(
	options: {
		client?: GitHubBuilderRepositoryClient
		now?: () => number
		createStore?: (db: SourceTestDatabase) => SqlSourceMutationStore
		builderBinding?: SourceBuilderBinding
	} = {},
) {
	const builderBinding = options.builderBinding ?? binding
	const db = new SourceTestDatabase()
	databases.push(db)
	const makeStore = () => options.createStore?.(db) ?? new SqlSourceMutationStore(db)
	const store = makeStore()
	await store.initialize()
	let snapshotCalls = 0
	let clock = now
	let clientUnavailable = false
	let mintCalls = 0
	let prCalls = 0
	let mergeCalls = 0
	let lostPr = false
	let lostMerge = false
	let unknownMergeWithoutEffect = false
	let lostBranch = false
	let branchCalls = 0
	let observedPr: GitHubPullRequest | null = null
	let checks: readonly GitHubRequiredCheck[] = []
	let proposedHead: string | null = head
	const commits: GitHubCreateCommitInput[] = []
	const client: GitHubBuilderRepositoryClient = {
		readRef: async (branch) => branch === 'main' ? { branch, sha: base } : proposedHead === null ? null : { branch, sha: proposedHead },
		readCommit: async (sha) => ({ sha, treeSha: 'f'.repeat(40), parents: [base], message: 'Update' }),
		readCheckEvidence: async (sha) => ({ sha, checks: [], statuses: [] }),
		readPullRequest: async () => {
			if (observedPr === null) throw new Error('missing')
			return observedPr
		},
		createCommit: async (input) => {
			const guard = await input.mutationBoundary?.prepare()
			guard?.beforeDispatch()
			commits.push(input)
			return { sha: head, treeSha: 'f'.repeat(40), parents: [input.parentSha], message: input.message }
		},
		createBranch: async (input) => {
			const guard = await input.mutationBoundary?.prepare()
			guard?.beforeDispatch()
			branchCalls++
			proposedHead = input.commitSha
			if (lostBranch) throw new GitHubRepositoryError('outcome_unknown')
			return { branch: input.branch, sha: input.commitSha }
		},
		updateBranch: async (input) => {
			const guard = await input.mutationBoundary?.prepare()
			guard?.beforeDispatch()
			proposedHead = input.commitSha
			return { branch: input.branch, sha: input.commitSha }
		},
		reconcilePullRequest: async () => observedPr,
		createPullRequest: async (input) => {
			const guard = await input.mutationBoundary?.prepare()
			guard?.beforeDispatch()
			prCalls++
			observedPr = {
				number: 1,
				url: 'https://github.com/example/app/pull/1',
				state: 'open',
				draft: false,
				merged: false,
				mergeable: true,
				mergeableState: 'clean',
				mergeCommitSha: null,
				head: { branch: 'builder', sha: head },
				base: { branch: 'main', sha: base },
			}
			if (lostPr) throw new GitHubRepositoryError('outcome_unknown')
			return observedPr
		},
		mergePullRequest: async (input) => {
			const guard = await input.mutationBoundary?.prepare()
			guard?.beforeDispatch()
			mergeCalls++
			checks = input.requiredChecks
			if (observedPr === null) throw new Error('missing')
			if (!unknownMergeWithoutEffect) observedPr = { ...observedPr, state: 'closed', merged: true, mergeCommitSha: merged }
			if (lostMerge) throw new GitHubRepositoryError('outcome_unknown')
			return observedPr
		},
		reconcileMerge: async () => {
			if (observedPr === null) throw new Error('missing')
			return { outcome: observedPr.merged ? 'merged' : 'open', pullRequest: observedPr }
		},
	}
	const app: ZeropsSourceGitHubAppIdentityV1 = {
		id: 123,
		slug: 'builder',
		htmlUrl: 'https://github.com/apps/builder',
		public: false,
		owner: { login: 'example', type: 'Organization' },
		permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' },
		events: ['push'],
	}
	const active = buildZeropsSourceCredentialActivateResponseV2({
		connectionId: 'connection',
		credentialVersion: 2,
		credentialSha256: builderBinding.credentialSha256,
		githubApp: app,
	})
	const github: SourceGitHubConnection = {
		snapshotV2: () => {
			snapshotCalls++
			return {
				appId: '123',
				credentialSha256: builderBinding.credentialSha256,
				capability: 'builder-write',
				client: {
					getAuthenticatedApp: async () => ({
						...active.githubApp,
						permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' },
					}),
					resolveInstallationId: async () => 42,
					mintRepositoryToken: async () => ({ token: 'read', expiresAt: now * 1000 + 60_000 }),
					mintBuilderRepositoryClient: async (input) => {
						mintCalls++
						if (clientUnavailable) throw new Error('transient client setup failure')
						expect(input.repositoryId).toBe(100)
						expect(input.installationId).toBe(42)
						expect(input.owner).toBe('example')
						expect(input.repository).toBe('app')
						expect(input.allowedPaths).toEqual([...builderBinding.allowedPaths].sort())
						return options.client ?? client
					},
				},
			}
		},
		activateV2: async () => active,
		statusV2: async () => buildZeropsSourceCredentialStatusResponseV2({ ...active, state: 'active' }),
	}
	const createOwner = () => new ZeropsSourceMutations({ github, store: makeStore(), bindings: [builderBinding], now: options.now ?? (() => clock) })
	return {
		owner: createOwner(),
		createOwner,
		store,
		db,
		client,
		github,
		commits,
		counts: () => ({ snapshotCalls, mintCalls, prCalls, mergeCalls }),
		checks: () => checks,
		losePr: () => {
			lostPr = true
		},
		loseMerge: (withoutEffect = false) => {
			lostMerge = true
			unknownMergeWithoutEffect = withoutEffect
		},
		newBranch: () => {
			proposedHead = null
		},
		loseBranch: () => {
			lostBranch = true
		},
		branchCalls: () => branchCalls,
		advanceTime: (seconds: number) => {
			clock += seconds
		},
		failClientSetup: (fail: boolean) => {
			clientUnavailable = fail
		},
	}
}

test('mismatched provider/connection/installation/repository/application tuples are refused before selecting credentials', async () => {
	const h = await harness()
	const inputs = [
		{ ...prInput(), sourceBinding: { ...source, connectionId: 'other' } },
		{ ...prInput(), sourceBinding: { ...source, installationId: 43 } },
		{ ...prInput(), sourceBinding: { ...source, repository: 'other' } },
		{
			...prInput(),
			sourceBinding: parseDeliverySourceBinding({
				provider: 'cloudflare',
				installationId: 42,
				owner: 'example',
				repository: 'app',
				ref: source.ref,
				baseRef: source.baseRef,
			}),
		},
		{ ...prInput(), subject: { ...prSubject, revision: { ...prSubject.revision, registration: { ...registration, appId: 'foreign' } } } },
	]
	for (const input of inputs) await expect(h.owner.createPullRequest(input, new AbortController().signal)).rejects.toThrow()
	expect(h.counts().snapshotCalls).toBe(0)
	expect(h.counts().mintCalls).toBe(0)
})

test('private source mutation transport refuses missing Control key before reading decision authority', async () => {
	const h = await harness()
	const service = new ZeropsSourceService({ rpcKey: 'x'.repeat(32), mutations: h.owner })
	const response = await service.fetch(new Request('http://source/v2/builder/pull-request', { method: 'POST', body: JSON.stringify(prInput()) }))
	expect(response.status).toBe(401)
	expect(h.counts().snapshotCalls).toBe(0)
})

test('lost PR response reconciles the durable intent after source-owner replacement', async () => {
	const h = await harness()
	h.losePr()
	await expect(h.owner.createPullRequest(prInput(), new AbortController().signal)).rejects.toThrow('outcome-unknown')
	expect((await h.store.read('pr-operation'))?.state).toBe('unknown')
	const receipt = await h.createOwner().createPullRequest(prInput(), new AbortController().signal)
	expect(receipt.pullRequest.number).toBe(1)
	expect(h.counts().prCalls).toBe(1)
	await expect(h.owner.createPullRequest({ ...prInput(), title: 'Different request' }, new AbortController().signal)).rejects.toThrow('conflict')
})

test('lost merge response reconciles returned merge SHA and enforces admin-configured checks despite empty caller evidence', async () => {
	const h = await harness()
	await h.owner.createPullRequest(prInput(), new AbortController().signal)
	h.loseMerge()
	await expect(h.owner.mergePullRequest(mergeInput(), new AbortController().signal)).rejects.toThrow('outcome-unknown')
	const result = await h.createOwner().mergePullRequest(mergeInput(), new AbortController().signal)
	expect(result.pullRequest.mergeCommitSha).toBe(merged)
	expect(h.counts().mergeCalls).toBe(1)
	expect(h.checks()).toEqual(binding.requiredChecks)
})

test('an open PR after an indeterminate merge does not trigger a second merge request', async () => {
	const h = await harness()
	await h.owner.createPullRequest(prInput(), new AbortController().signal)
	h.loseMerge(true)
	await expect(h.owner.mergePullRequest(mergeInput(), new AbortController().signal)).rejects.toThrow('outcome-unknown')
	await expect(h.createOwner().mergePullRequest(mergeInput(), new AbortController().signal)).rejects.toThrow('outcome-unknown')
	expect(h.counts().mergeCalls).toBe(1)
})

export async function publication(timestamp = now): Promise<SourcePublishRequest> {
	let bundle: DeliveryTrustedSourceBundleDto = {
		version: 1,
		bundleId: 'bundle',
		source,
		registration,
		modelPaths: ['src/app.ts'],
		compiledFiles: [{ path: 'zerops.yaml', content: 'trusted descriptor' }],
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
		modelFiles: [{ path: 'src/app.ts', content: 'export const app = 1' }],
		commit: {
			message: 'Publish application',
			author: { name: 'Builder', email: 'builder@example.test', timestamp },
			committer: { name: 'Builder', email: 'builder@example.test', timestamp },
		},
	}
	intent = { ...intent, publication: { ...intent.publication, intentSha256: await deliveryPublicationIntentSha256(intent) } }
	return {
		operationId: 'publish-operation',
		decisionId: 'publish-decision',
		publicationId: 'publication',
		sourceBinding: source,
		decision: decision({ kind: 'publish', publication: intent.publication }, 'publish-decision'),
		intent,
		trustedSourceBundle: bundle,
	}
}

async function publicationWithFiles(
	modelFiles: readonly DeliveryModelFileChangeDto[],
	compiledContent = 'trusted descriptor',
): Promise<SourcePublishRequest> {
	const input = await publication()
	let bundle = {
		...input.trustedSourceBundle,
		modelPaths: modelFiles.map((file) => file.path),
		compiledFiles: [{ path: 'zerops.yaml', content: compiledContent }],
	}
	bundle = { ...bundle, sha256: await deliveryTrustedSourceBundleSha256(bundle) }
	let intent = { ...input.intent, modelFiles, publication: { ...input.intent.publication, trustedConfigSha256: bundle.sha256 } }
	intent = { ...intent, publication: { ...intent.publication, intentSha256: await deliveryPublicationIntentSha256(intent) } }
	return { ...input, intent, trustedSourceBundle: bundle, decision: decision({ kind: 'publish', publication: intent.publication }, input.decisionId) }
}

test('Source codec accepts 101 through 256 combined model and compiled changes with native deletions', async () => {
	for (const count of [101, 128, 255, 256]) {
		const input = await publicationWithFiles(
			Array.from({ length: count - 1 }, (_, index) => ({ path: `src/file-${index}.ts`, content: index === 0 ? null : 'x' })),
		)
		const parsed = parseSourcePublishRequest(input)
		expect(parsed.intent.modelFiles.length + parsed.trustedSourceBundle.compiledFiles.length).toBe(count)
		expect(parsed.intent.modelFiles.find((file) => file.path === 'src/file-0.ts')?.content).toBeNull()
		await assertDeliveryPublicationIntent(parsed.intent, parsed.trustedSourceBundle)
	}
})

test('Source combined file count rejects 257 actual changes before credentials or durable intent', async () => {
	const h = await harness()
	const input = await publicationWithFiles(Array.from({ length: 256 }, (_, index) => ({ path: `src/file-${index}.ts`, content: null })))
	expect(() => parseSourcePublishRequest(input)).toThrow('unsupported source file count')
	await expect(h.owner.publishRevision(input, new AbortController().signal)).rejects.toThrow('unsupported source file count')
	expect(await h.store.read(input.operationId)).toBeNull()
	expect(h.counts().snapshotCalls).toBe(0)
})

test('Source null presence is digest-bound and compiled files cannot delete', async () => {
	const input = await publicationWithFiles([{ path: 'src/app.ts', content: null }])
	const parsed = parseSourcePublishRequest(input)
	await assertDeliveryPublicationIntent(parsed.intent, parsed.trustedSourceBundle)
	const omitted = { ...parsed.intent, modelFiles: [] }
	const empty = { ...parsed.intent, modelFiles: [{ path: 'src/app.ts', content: '' }] }
	expect(await deliveryPublicationIntentSha256(omitted)).not.toBe(parsed.intent.publication.intentSha256)
	expect(await deliveryPublicationIntentSha256(empty)).not.toBe(parsed.intent.publication.intentSha256)
	await expect(assertDeliveryPublicationIntent(omitted, parsed.trustedSourceBundle)).rejects.toThrow('intent digest mismatch')
	await expect(assertDeliveryPublicationIntent(empty, parsed.trustedSourceBundle)).rejects.toThrow('intent digest mismatch')
	expect(() =>
		parseSourcePublishRequest({
			...input,
			trustedSourceBundle: { ...input.trustedSourceBundle, compiledFiles: [{ path: 'zerops.yaml', content: null }] },
		})
	).toThrow('compiled source cannot delete files')
})

test('Source deletions preserve combined ancestor, duplicate and protected-path validation', async () => {
	const input = await publication()
	for (const path of ['.github', '.GitHub/workflows', '.github/workflows/ci.yml', '.git/config', 'src/.Git/config']) {
		expect(() => parseSourcePublishRequest({ ...input, intent: { ...input.intent, modelFiles: [{ path, content: null }] } })).toThrow()
	}
	for (const path of ['zerops.yaml', 'zerops.yaml/nested']) {
		expect(() => parseSourcePublishRequest({ ...input, intent: { ...input.intent, modelFiles: [{ path, content: null }] } })).toThrow()
	}
	expect(() =>
		parseSourcePublishRequest({
			...input,
			intent: { ...input.intent, modelFiles: [{ path: 'src/app.ts', content: null }, { path: 'src/app.ts', content: '' }] },
		})
	).toThrow('duplicate source file path')
})

test('Source deletions consume no bytes but all nonnull files retain the exact shared aggregate budget', async () => {
	const files = [
		{ path: 'src/deleted.ts', content: null },
		...Array.from({ length: 4 }, (_, index) => ({ path: `src/file-${index}.ts`, content: 'x'.repeat(64 * 1024) })),
	]
	const input = await publicationWithFiles(files, '')
	const parsed = parseSourcePublishRequest(input)
	await assertDeliveryPublicationIntent(parsed.intent, parsed.trustedSourceBundle)
	expect(() =>
		parseSourcePublishRequest({
			...input,
			trustedSourceBundle: { ...input.trustedSourceBundle, compiledFiles: [{ path: 'zerops.yaml', content: 'x' }] },
		})
	).toThrow('unsupported source file bundle')
})

test('source publication persists immutable commit identity and creates the approved branch', async () => {
	const h = await harness()
	h.newBranch()
	const input = await publication()
	const receipt = await h.owner.publishRevision(input, new AbortController().signal)
	expect(receipt.revision.commitSha).toBe(head)
	expect(receipt.parentCommitSha).toBe(base)
	expect(h.commits[0]?.author).toEqual({ name: 'Builder', email: 'builder@example.test', date: '2026-10-02T00:00:00Z' })
	expect((await h.store.read('publish-operation'))?.intent).toContain('builder@example.test')
	expect(await h.createOwner().publishRevision(input, new AbortController().signal)).toEqual(receipt)
	expect(h.commits).toHaveLength(1)
})

test('publication refuses workflow writes and file allowlist bypasses before credentials', async () => {
	const h = await harness()
	const input = await publication()
	await expect(
		h.owner.publishRevision(
			{ ...input, intent: { ...input.intent, modelFiles: [{ path: '.github/workflows/ci.yaml', content: 'malicious' }] } },
			new AbortController().signal,
		),
	).rejects.toThrow('unsafe source path')
	for (const file of [{ path: 'package.json', content: 'malicious' }, { path: 'package.json', content: null }]) {
		let bundle = { ...input.trustedSourceBundle, modelPaths: [file.path] }
		bundle = { ...bundle, sha256: await deliveryTrustedSourceBundleSha256(bundle) }
		let intent = { ...input.intent, modelFiles: [file], publication: { ...input.intent.publication, trustedConfigSha256: bundle.sha256 } }
		intent = { ...intent, publication: { ...intent.publication, intentSha256: await deliveryPublicationIntentSha256(intent) } }
		const denied = {
			...input,
			intent,
			trustedSourceBundle: bundle,
			decision: decision({ kind: 'publish', publication: intent.publication }, 'publish-decision'),
		}
		await expect(h.owner.publishRevision(denied, new AbortController().signal)).rejects.toThrow()
	}
	expect(h.counts().snapshotCalls).toBe(0)
	expect(() => parseSourceBuilderBindings([{ ...binding, allowedPaths: ['.github/workflows/test.yaml'] }])).toThrow()
	expect(() => parseSourceBuilderBindings([{ ...binding, requiredChecks: undefined }])).toThrow()
})

test('legacy read credential cannot mint a builder repository client', async () => {
	const h = await harness()
	const connection = await GitHubConnection.create({
		createClient: async () => ({
			getAuthenticatedApp: async () => {
				throw new Error('must not select')
			},
			resolveInstallationId: async () => 42,
			mintRepositoryToken: async () => ({ token: 'read', expiresAt: now * 1000 + 60_000 }),
		}),
	})
	const owner = new ZeropsSourceMutations({ github: connection, store: h.store, bindings: [binding], now: () => now })
	await expect(owner.createPullRequest(prInput(), new AbortController().signal)).rejects.toThrow('forbidden')
	expect(h.counts().mintCalls).toBe(0)
})

test('private client matches the frozen Control port and status reconciles a lost PR receipt', async () => {
	const h = await harness()
	const rpcKey = 'x'.repeat(32)
	const service = new ZeropsSourceService({ rpcKey, mutations: h.owner })
	const client = new ZeropsSourceMutationClient({
		baseUrl: 'http://source',
		rpcKey,
		fetch: async (url, init) => service.fetch(new Request(url, init)),
	})
	h.losePr()
	const input = prInput()
	await expect(client.createPullRequest({ ...input, signal: new AbortController().signal })).rejects.toThrow('outcome-unknown')
	const { sourceBinding: _sourceBinding, decision: _decision, ...request } = input
	const identity = {
		operationId: input.operationId,
		source,
		actor,
		requestSha256: await deliverySourceOperationRequestSha256({ kind: 'pull-request', request }, source, actor),
	}
	const status = await client.status({ operation: identity, actor, signal: new AbortController().signal })
	expect(status.state).toBe('completed')
	if (status.state === 'completed' && status.operation === 'pull-request') expect(status.result.pullRequest.number).toBe(1)
	expect(h.counts().prCalls).toBe(1)
	await expect(client.status({ operation: { ...identity, requestSha256: 'f'.repeat(64) }, actor, signal: new AbortController().signal })).rejects
		.toThrow()
	await expect(client.status({ operation: identity, actor: { ...actor, actorId: 'other' }, signal: new AbortController().signal })).rejects.toThrow(
		'forbidden',
	)
})

test('lost branch response reconciles publication without recreating the commit or branch', async () => {
	const h = await harness()
	h.newBranch()
	h.loseBranch()
	const input = await publication()
	await expect(h.owner.publishRevision(input, new AbortController().signal)).rejects.toThrow('outcome-unknown')
	const receipt = await h.createOwner().publishRevision(input, new AbortController().signal)
	expect(receipt.revision.commitSha).toBe(head)
	expect(h.commits).toHaveLength(1)
	expect(h.branchCalls()).toBe(1)
})

test('private client bounds response bodies and propagates its operation AbortSignal', async () => {
	let seenSignal: AbortSignal | null | undefined
	const client = new ZeropsSourceMutationClient({
		baseUrl: 'http://source',
		rpcKey: 'x'.repeat(32),
		fetch: async (_url, init) => {
			seenSignal = init?.signal
			return new Response('x'.repeat(65 * 1024))
		},
	})
	await expect(client.createPullRequest({ ...prInput(), signal: new AbortController().signal })).rejects.toThrow('outcome-unknown')
	expect(seenSignal).toBeInstanceOf(AbortSignal)
	const controller = new AbortController()
	controller.abort()
	await expect(client.createPullRequest({ ...prInput(), signal: controller.signal })).rejects.toThrow()
})

test('an intervening owner dispatch between reserve and claim cannot cause a second indeterminate merge', async () => {
	const h = await harness()
	await h.owner.createPullRequest(prInput(), new AbortController().signal)
	const reserved = Promise.withResolvers<void>()
	const resume = Promise.withResolvers<void>()
	class PausingStore extends SqlSourceMutationStore {
		override async reserve(operationId: string, resource: string, intent: unknown): Promise<SourceMutationRecord> {
			const row = await super.reserve(operationId, resource, intent)
			reserved.resolve()
			await resume.promise
			return row
		}
	}
	const pausedOwner = new ZeropsSourceMutations({ github: h.github, store: new PausingStore(h.db), bindings: [binding], now: () => now })
	const first = pausedOwner.mergePullRequest(mergeInput(), new AbortController().signal).then(() => 'unexpected-success', (error: unknown) => error)
	await reserved.promise
	h.loseMerge(true)
	await expect(h.createOwner().mergePullRequest(mergeInput(), new AbortController().signal)).rejects.toThrow('outcome-unknown')
	resume.resolve()
	const failure = await first
	expect(failure).toBeInstanceOf(Error)
	expect(failure instanceof Error ? failure.message : '').toContain('outcome-unknown')
	expect(h.counts().mergeCalls).toBe(1)
	expect((await h.store.read('merge-operation'))?.state).toBe('unknown')
})

test('client setup failure before dispatch terminally releases repository exclusion', async () => {
	const h = await harness()
	h.failClientSetup(true)
	await expect(h.owner.createPullRequest(prInput(), new AbortController().signal)).rejects.toThrow('unavailable')
	expect((await h.store.read('pr-operation'))?.state).toBe('refused')
	expect((await h.store.read('pr-operation'))?.workerId).toBeNull()
	expect(h.counts().prCalls).toBe(0)
	h.advanceTime(61)
	h.failClientSetup(false)
	const replacement = prInput('replacement-operation')
	const result = await h.owner.createPullRequest({
		...replacement,
		decision: { ...replacement.decision, createdAt: now + 61, expiresAt: now + 121 },
	}, new AbortController().signal)
	expect(result.operationId).toBe('replacement-operation')
})

async function reservePrIntent(h: Awaited<ReturnType<typeof harness>>, input = prInput()) {
	const { sourceBinding: _source, decision: _decision, ...request } = input
	const identity = {
		operationId: input.operationId,
		source,
		actor,
		requestSha256: await deliverySourceOperationRequestSha256({ kind: 'pull-request', request }, source, actor),
	}
	await h.store.reserve(input.operationId, 'repository:100', { kind: 'pull-request', input, identity, binding })
	return identity
}

test('default Source status clock retains live seconds-based intent and safely expires only unowned pre-dispatch intent', async () => {
	const current = Math.floor(Date.now() / 1000)
	for (const expired of [false, true]) {
		const h = await harness()
		const initial = prInput()
		const input = {
			...initial,
			decision: evaluateDeliveryAutomation({
				decisionId: initial.decisionId,
				policy,
				subject: initial.subject,
				actor,
				now: expired ? current - 120 : current,
				expiresAt: expired ? current - 60 : current + 60,
			}),
		}
		const identity = await reservePrIntent(h, input)
		const owner = new ZeropsSourceMutations({ github: h.github, store: h.store, bindings: [binding] })
		const status = await owner.status({ operation: identity, actor }, new AbortController().signal)
		expect(status.state).toBe(expired ? 'failed' : 'pending')
		expect((await h.store.read(identity.operationId))?.state).toBe(expired ? 'refused' : 'intent')
		expect(h.counts().snapshotCalls).toBe(0)
	}
})

test('seconds-based decision expiry preserves owned and historical unknown admission fences', async () => {
	const h = await harness()
	const current = Math.floor(Date.now() / 1000)
	const initial = prInput()
	const input = {
		...initial,
		decision: evaluateDeliveryAutomation({
			decisionId: initial.decisionId,
			policy,
			subject: initial.subject,
			actor,
			now: current - 120,
			expiresAt: current - 60,
		}),
	}
	const identity = await reservePrIntent(h, input)
	await h.store.claim(identity.operationId, 'healthy-worker')
	await h.store.prepareDispatch(identity.operationId, 'healthy-worker')
	const owner = new ZeropsSourceMutations({ github: h.github, store: h.store, bindings: [binding] })
	expect((await owner.status({ operation: identity, actor }, new AbortController().signal)).state).toBe('pending')
	expect((await h.store.read(identity.operationId))?.workerId).toBe('healthy-worker')
	await h.store.release(identity.operationId, 'healthy-worker')
	expect((await owner.status({ operation: identity, actor }, new AbortController().signal)).state).toBe('indeterminate')
	expect((await h.store.read(identity.operationId))?.state).toBe('unknown')
	await expect(h.store.reserve('replacement', 'repository:100', {})).rejects.toThrow('busy')
	expect(h.counts().prCalls).toBe(0)
})

test('status expires an unowned pre-dispatch intent without credentials or mutations', async () => {
	const h = await harness()
	const identity = await reservePrIntent(h)
	h.advanceTime(61)
	h.failClientSetup(true)
	const status = await h.owner.status({ operation: identity, actor }, new AbortController().signal)
	expect(status.state).toBe('failed')
	expect((await h.store.read(identity.operationId))?.state).toBe('refused')
	expect(h.counts().snapshotCalls).toBe(0)
	await h.store.reserve('replacement', 'repository:100', { content: 'new operation' })
})

test('expired healthy worker stays fenced; externally confirmed recovery preserves no-dispatch proof', async () => {
	const h = await harness()
	const identity = await reservePrIntent(h)
	await h.store.claim(identity.operationId, 'old-worker')
	h.advanceTime(61)
	expect((await h.owner.status({ operation: identity, actor }, new AbortController().signal)).state).toBe('pending')
	expect((await h.store.read(identity.operationId))?.workerId).toBe('old-worker')
	await h.store.recoverStoppedWorker({
		operationId: identity.operationId,
		workerId: 'old-worker',
		confirmedStoppedWorkerId: 'old-worker',
		operatorId: 'operator',
		stopEvidenceId: 'container-stop',
	})
	expect((await h.owner.status({ operation: identity, actor }, new AbortController().signal)).state).toBe('failed')
	await expect(h.store.save(identity.operationId, 'old-worker', 'unknown', null)).rejects.toThrow('conflict')
	expect(h.counts().prCalls).toBe(0)
})

test('PR title/body byte limits and malformed UTF-8 fail at the private boundary without durable intent', async () => {
	const h = await harness()
	const service = new ZeropsSourceService({ rpcKey: 'x'.repeat(32), mutations: h.owner })
	const invalid = [{ title: '😀'.repeat(65), body: '' }, { title: 'Valid', body: 'é'.repeat(8193) }, { title: 'Valid', body: '\ud800' }, {
		title: '\udc00',
		body: '',
	}]
	for (const [index, text] of invalid.entries()) {
		const operationId = `invalid-text-${index}`
		const response = await service.fetch(
			new Request('http://source/v2/builder/pull-request', {
				method: 'POST',
				headers: { authorization: `Bearer ${'x'.repeat(32)}` },
				body: JSON.stringify({ ...prInput(operationId), ...text }),
			}),
		)
		expect(response.status).toBe(400)
		expect(await h.store.read(operationId)).toBeNull()
	}
	expect(h.counts().prCalls).toBe(0)
	expect(h.counts().snapshotCalls).toBe(0)
	await h.owner.createPullRequest({ ...prInput(), title: 'é'.repeat(128), body: 'é'.repeat(8192) }, new AbortController().signal)
	expect(h.counts().prCalls).toBe(1)
})

test('unsupported publication bytes, counts, Unicode, unbound deletion and metadata never reserve intent', async () => {
	const h = await harness()
	const input = await publication()
	const invalid: SourcePublishRequest[] = [
		{ ...input, intent: { ...input.intent, modelFiles: [{ path: 'src/app.ts', content: 'é'.repeat(32769) }] } },
		{ ...input, intent: { ...input.intent, modelFiles: [{ path: 'src/app.ts', content: '\ud800' }] } },
		{ ...input, intent: { ...input.intent, modelFiles: [{ path: 'src/app.ts', content: null }] } },
		{ ...input, intent: { ...input.intent, commit: { ...input.intent.commit, committer: { ...input.intent.commit.committer, name: 'Other' } } } },
		{
			...input,
			intent: {
				...input.intent,
				commit: {
					...input.intent.commit,
					author: { ...input.intent.commit.author, timestamp: now + 0.001 },
					committer: { ...input.intent.commit.committer, timestamp: now + 0.001 },
				},
			},
		},
		{ ...input, intent: { ...input.intent, modelFiles: Array.from({ length: 256 }, (_, index) => ({ path: `src/file${index}.ts`, content: 'x' })) } },
		{
			...input,
			intent: {
				...input.intent,
				modelFiles: Array.from({ length: 4 }, (_, index) => ({ path: `src/file${index}.ts`, content: 'x'.repeat(64 * 1024) })),
			},
			trustedSourceBundle: { ...input.trustedSourceBundle, compiledFiles: [{ path: 'zerops.yaml', content: 'x' }] },
		},
	]
	for (const candidate of invalid) {
		await expect(h.owner.publishRevision(candidate, new AbortController().signal)).rejects.toThrow()
		expect(await h.store.read(input.operationId)).toBeNull()
	}
	expect(h.counts().snapshotCalls).toBe(0)
	expect(h.commits).toHaveLength(0)
})

test('private source path policy matches public workflow-parent and ancestor-budget validation before any effects', async () => {
	const h = await harness()
	const input = await publication()
	for (const path of ['.github', '.GitHub', '.github/workflows', '.github/WORKFLOWS/ci.yaml']) {
		expect(() => mutationFilePath(path)).toThrow()
		expect(() => parseSourceBuilderBindings([{ ...binding, allowedPaths: [path] }])).toThrow()
		const publicInput = {
			operationId: 'publication-input',
			sourceBindingId: 'source',
			revisionId: 'revision',
			revisionDigest: 'd'.repeat(64),
			modelFiles: [{ path, content: 'x' }],
			commitMessage: 'Publish',
		}
		expect(() => parseCreateDeliveryPublicationRequest(publicInput)).toThrow()
		const candidate = { ...input, intent: { ...input.intent, modelFiles: [{ path, content: 'x' }] } }
		await expect(h.owner.publishRevision(candidate, new AbortController().signal)).rejects.toThrow()
		expect(await h.store.read(input.operationId)).toBeNull()
	}
	expect(() => parseSourceBuilderBindings([{ ...binding, allowedPaths: ['src', 'src/app.ts'] }])).toThrow()
	expect(() =>
		parseDeliveryTrustedSourceBundle({ ...input.trustedSourceBundle, modelPaths: ['src'], compiledFiles: [{ path: 'src/app.ts', content: 'trusted' }] })
	).toThrow()
	const modelFiles = Array.from({ length: 4 }, (_, index) => ({ path: `src/file${index}.ts`, content: 'x'.repeat(64 * 1024) }))
	let bundle = { ...input.trustedSourceBundle, modelPaths: modelFiles.map((file) => file.path) }
	bundle = { ...bundle, sha256: await deliveryTrustedSourceBundleSha256(bundle) }
	let intent = { ...input.intent, modelFiles, publication: { ...input.intent.publication, trustedConfigSha256: bundle.sha256 } }
	intent = { ...intent, publication: { ...intent.publication, intentSha256: await deliveryPublicationIntentSha256(intent) } }
	await expect(assertDeliveryPublicationIntent(intent, bundle)).rejects.toThrow('source too large')
	const budget = { ...input, intent, trustedSourceBundle: bundle }
	await expect(h.owner.publishRevision(budget, new AbortController().signal)).rejects.toThrow()
	expect(await h.store.read(input.operationId)).toBeNull()
	expect(h.counts().snapshotCalls).toBe(0)
})

type DispatchFault = 'success' | 'sync-throw' | 'reject' | 'lost' | 'lost-no-effect'

export async function dispatchHarness(
	kind: 'pr' | 'merge' | 'publish' = 'pr',
	commitTimestamp = now,
	publicationInput?: SourcePublishRequest,
	credentialSha256 = binding.credentialSha256,
) {
	let clock = now
	let tokenClock = now * 1000
	let prExists = kind === 'merge'
	let isMerged = false
	let branchExists = kind !== 'publish'
	let fault: DispatchFault = 'success'
	let onRead: (path: string, count: number) => void = () => {}
	let onPrepare: () => Promise<void> = async () => {}
	let onWrite: (path: string) => void = () => {}
	let onMetadataResponse: (path: string) => Response | undefined = () => undefined
	const reads = new Map<string, number>()
	const writes: string[] = []
	const commitBodies: unknown[] = []
	const treeBodies: unknown[] = []
	const metadataResponseBytes = new Map<string, number>()
	const metadataResponse = (path: string, body: unknown): Response => {
		const json = JSON.stringify(body)
		metadataResponseBytes.set(path, Buffer.byteLength(json))
		return onMetadataResponse(path) ?? new Response(json, { headers: { 'content-type': 'application/json' } })
	}
	const treeSha = 'f'.repeat(40)
	const files = publicationInput === undefined
		? [{ path: 'src/app.ts', content: 'export const app = 1' }, { path: 'zerops.yaml', content: 'trusted descriptor' }]
		: [...publicationInput.intent.modelFiles, ...publicationInput.trustedSourceBundle.compiledFiles]
	const builderBinding = publicationInput === undefined
		? binding
		: {
			...binding,
			credentialSha256,
			ref: publicationInput.sourceBinding.ref,
			baseRef: publicationInput.sourceBinding.baseRef,
			allowedPaths: files.map((file) => file.path).sort(),
		}
	const headBranch = builderBinding.ref.slice(11)
	let currentBase = base
	const blobs = files.flatMap((file) =>
		file.content === null ? [] : [{
			path: file.path,
			content: file.content,
			sha: createHash('sha1').update(`blob ${Buffer.byteLength(file.content)}\0`).update(file.content).digest('hex'),
		}]
	)
	const repo = { id: 100, name: 'app', full_name: 'example/app', owner: { login: 'example' } }
	const pr = () => ({
		number: 1,
		html_url: 'https://github.com/example/app/pull/1',
		state: isMerged ? 'closed' : 'open',
		draft: false,
		merged: isMerged,
		merged_at: isMerged ? new Date(now * 1000).toISOString() : null,
		merge_commit_sha: isMerged ? merged : null,
		head: { ref: headBranch, sha: head, repo },
		base: { ref: 'main', sha: base, repo },
	})
	const ref = (branch: string, sha: string) => ({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha } })
	const tree = () => ({
		sha: treeSha,
		truncated: false,
		tree: blobs.map((blob) => ({
			path: blob.path,
			mode: '100644',
			type: 'blob',
			sha: blob.sha,
			size: Buffer.byteLength(blob.content),
			url: `https://api.github.com/repos/example/app/git/blobs/${blob.sha}`,
		})),
	})
	const directories = new Map<string, string>([[treeSha, '']])
	for (const blob of blobs) {
		const parts = blob.path.split('/')
		for (let length = 1; length < parts.length; length++) {
			const directory = parts.slice(0, length).join('/')
			directories.set(createHash('sha1').update(directory).digest('hex'), directory)
		}
	}
	const directoryTree = (sha: string) => {
		const directory = directories.get(sha)
		if (directory === undefined) throw new Error('unexpected directory tree')
		const prefix = directory === '' ? '' : `${directory}/`
		return {
			sha,
			truncated: false,
			tree: [
				...[...directories].filter(([, path]) => path !== directory && path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
					.map(([sha, path]) => ({ path: path.slice(prefix.length), mode: '040000', type: 'tree', sha })),
				...tree().tree.filter(blob => blob.path.startsWith(prefix) && !blob.path.slice(prefix.length).includes('/'))
					.map(blob => ({ ...blob, path: blob.path.slice(prefix.length) })),
			],
		}
	}
	const author = { name: 'Builder', email: 'builder@example.test', date: new Date(commitTimestamp * 1000).toISOString().replace('.000Z', 'Z') }
	const commit = (sha: string) => ({
		sha,
		tree: { sha: treeSha },
		parents: [{ sha: base }],
		message: 'Publish application',
		author,
		committer: author,
	})
	const repositoryFetch: NonNullable<Parameters<typeof createBuilderRepositoryClient>[0]['fetch']> = (url, init) => {
		const path = decodeURIComponent(new URL(String(url)).pathname).replace('/repos/example/app', '')
		if (init?.method === 'GET') {
			const count = (reads.get(path) ?? 0) + 1
			reads.set(path, count)
			onRead(path, count)
			if (path === '/pulls') return Promise.resolve(Response.json(prExists ? [pr()] : []))
			if (path === '/pulls/1') return Promise.resolve(Response.json(pr()))
			if (path === '/git/ref/heads/main') return Promise.resolve(Response.json(ref('main', currentBase)))
			if (path === `/git/ref/heads/${headBranch}`) {
				return Promise.resolve(branchExists ? Response.json(ref(headBranch, head)) : new Response(null, { status: 404 }))
			}
			if (path.startsWith('/git/commits/')) return Promise.resolve(Response.json(commit(path.slice('/git/commits/'.length))))
			if (path.endsWith('/check-runs')) {
				return Promise.resolve(
					Response.json({ total_count: 1, check_runs: [{ head_sha: head, app: { id: 11 }, name: 'test', status: 'completed', conclusion: 'success' }] }),
				)
			}
			if (path.endsWith('/status')) return Promise.resolve(Response.json({ sha: head, total_count: 0, statuses: [] }))
			if (path.startsWith('/compare/')) {
				return Promise.resolve(
					metadataResponse(path, {
						base_commit: { sha: base },
						status: 'ahead',
						total_commits: 1,
						commits: [{ sha: head, commit: { tree: { sha: treeSha } } }],
						files: [
							...blobs.map((blob) => ({ filename: blob.path, status: 'modified', sha: blob.sha })),
							...files.filter((file) => file.content === null).map((file) => ({ filename: file.path, status: 'removed', sha: base })),
						],
					}),
				)
			}
			if (path.startsWith('/git/trees/')) {
				const recursive = new URL(String(url)).searchParams.get('recursive') === '1'
				return Promise.resolve(
					recursive
						? metadataResponse(`${path}?recursive=1`, tree())
						: metadataResponse(path, directoryTree(path.slice('/git/trees/'.length))),
				)
			}
			const blob = blobs.find((candidate) => path === `/git/blobs/${candidate.sha}`)
			if (blob !== undefined) {
				return Promise.resolve(
					Response.json({
						sha: blob.sha,
						size: Buffer.byteLength(blob.content),
						encoding: 'base64',
						content: Buffer.from(blob.content).toString('base64'),
					}),
				)
			}
			throw new Error('unexpected read')
		}
		writes.push(path)
		if (path === '/git/trees') {
			if (typeof init?.body !== 'string') throw new Error('missing tree request body')
			const body: unknown = JSON.parse(init.body)
			treeBodies.push(body)
		}
		if (path === '/git/commits') {
			if (typeof init?.body !== 'string') throw new Error('missing commit request body')
			const body: unknown = JSON.parse(init.body)
			commitBodies.push(body)
		}
		onWrite(path)
		if (fault === 'sync-throw') throw new Error('ghs_transport-secret')
		if (fault === 'reject') return Promise.reject(new Error('ghs_transport-secret'))
		if (fault === 'lost-no-effect') return Promise.reject(new Error('ghs_lost-secret'))
		let response: Response
		if (path === '/pulls') {
			prExists = true
			response = Response.json(pr())
		} else if (path === '/pulls/1/merge') {
			isMerged = true
			response = Response.json({ merged: true, sha: merged })
		} else if (path === '/git/trees') response = metadataResponse(path, tree())
		else if (path === '/git/commits') response = Response.json(commit(head))
		else if (path === '/git/refs') {
			branchExists = true
			response = Response.json(ref(headBranch, head))
		} else throw new Error('unexpected write')
		if (fault === 'lost') return Promise.reject(new Error('ghs_lost-secret'))
		return Promise.resolve(response)
	}
	const client = createBuilderRepositoryClient({
		owner: 'example',
		repository: 'app',
		repositoryId: 100,
		token: 'ghs_dispatch-secret',
		expiresAt: now * 1000 + 120_000,
		now: () => tokenClock,
		apiBaseUrl: 'https://api.github.com',
		timeoutMs: 1000,
		allowedPaths: builderBinding.allowedPaths,
		fetch: repositoryFetch,
	})
	class DispatchStore extends SqlSourceMutationStore {
		override async prepareDispatch(operationId: string, workerId: string): Promise<void> {
			await super.prepareDispatch(operationId, workerId)
			await onPrepare()
		}
	}
	const h = await harness({ client, now: () => clock, createStore: (db) => new DispatchStore(db), builderBinding })
	const signal = new AbortController()
	return {
		...h,
		builderBinding,
		repositoryClient: client,
		repositoryFetch,
		setMergedBase() {
			isMerged = true
			currentBase = merged
		},
		setCurrentBase(sha: string) {
			currentBase = sha
		},
		writes,
		commitBodies,
		treeBodies,
		metadataResponseBytes,
		reads,
		signal,
		expireDecision: () => {
			clock = now + 60
		},
		expireToken: () => {
			tokenClock = now * 1000 + 120_000
		},
		resetClock: () => {
			clock = now
			tokenClock = now * 1000
		},
		fault: (value: DispatchFault) => {
			fault = value
		},
		onRead: (hook: typeof onRead) => {
			onRead = hook
		},
		onPrepare: (hook: typeof onPrepare) => {
			onPrepare = hook
		},
		onWrite: (hook: typeof onWrite) => {
			onWrite = hook
		},
		onMetadataResponse: (hook: typeof onMetadataResponse) => {
			onMetadataResponse = hook
		},
	}
}

test('real inner PR preflight failure invokes zero mutations and terminally releases exclusion', async () => {
	const h = await dispatchHarness()
	h.onRead((path, count) => {
		if (path === '/pulls' && count === 2) throw new Error('ghs_inner-secret')
	})
	await expect(h.owner.createPullRequest(prInput(), h.signal.signal)).rejects.toThrow('refused')
	expect(h.writes).toEqual([])
	expect((await h.store.read('pr-operation'))?.state).toBe('refused')
	await h.store.reserve('replacement', 'repository:100', { content: 'replacement' })
})

test('seconds-based commit identity reaches the real GitHub commit POST as the exact UTC author and committer date', async () => {
	const timestamp = now + 1
	const h = await dispatchHarness('publish', timestamp)
	const input = await publication(timestamp)
	const receipt = await h.owner.publishRevision(input, h.signal.signal)
	expect(receipt.revision.commitSha).toBe(head)
	const author = { name: 'Builder', email: 'builder@example.test', date: '2026-10-02T00:00:01Z' }
	expect(h.commitBodies).toEqual([{ message: 'Publish application', tree: 'f'.repeat(40), parents: [base], author, committer: author }])
	expect(h.writes).toEqual(['/git/trees', '/git/commits', '/git/refs'])
	expect((await h.store.read(input.operationId))?.intent).toContain('"timestamp":1790899201')
	expect(await h.createOwner().publishRevision(input, h.signal.signal)).toEqual(receipt)
	expect(h.commitBodies).toHaveLength(1)
})

test('Source forwards an authorized null deletion into the literal guarded GitHub tree and binds the publication receipt', async () => {
	const input = await publicationWithFiles([{ path: 'src/app.ts', content: null }])
	const h = await dispatchHarness('publish', now, input)
	let prepares = 0
	h.onPrepare(async () => {
		prepares++
		expect((await h.store.read(input.operationId))?.state).toBe('unknown')
	})
	const receipt = await h.owner.publishRevision(input, h.signal.signal)
	expect(h.treeBodies).toEqual([{
		base_tree: 'f'.repeat(40),
		tree: [
			{ path: 'src/app.ts', mode: '100644', type: 'blob', sha: null },
			{ path: 'zerops.yaml', content: 'trusted descriptor', mode: '100644', type: 'blob' },
		],
	}])
	expect(h.commitBodies).toEqual([{
		message: 'Publish application',
		tree: 'f'.repeat(40),
		parents: [base],
		author: { name: 'Builder', email: 'builder@example.test', date: '2026-10-02T00:00:00Z' },
		committer: { name: 'Builder', email: 'builder@example.test', date: '2026-10-02T00:00:00Z' },
	}])
	expect(h.writes).toEqual(['/git/trees', '/git/commits', '/git/refs'])
	expect(prepares).toBe(3)
	expect(receipt).toMatchObject({
		actor,
		intentSha256: input.intent.publication.intentSha256,
		trustedConfigSha256: input.trustedSourceBundle.sha256,
		parentCommitSha: base,
		revision: { source, registration, revisionId: 'revision', commitSha: head, baseCommitSha: base },
	})
	expect(receipt.intentSha256).not.toBe(await deliveryPublicationIntentSha256({ ...input.intent, modelFiles: [] }))
	expect((await h.store.read(input.operationId))?.intent).toContain('"content":null')
	expect(await h.createOwner().publishRevision(input, h.signal.signal)).toEqual(receipt)
	expect(h.writes).toHaveLength(3)
})

test('Source publishes 101 and 256 combined changes through a constrained full allowlist and real GitHub validation', async () => {
	for (const count of [101, 256]) {
		const input = await publicationWithFiles(
			Array.from({ length: count - 1 }, (_, index) => ({ path: `src/file-${index}.ts`, content: index === 0 ? null : 'x' })),
		)
		const allowedPaths = [...input.intent.modelFiles, ...input.trustedSourceBundle.compiledFiles].map((file) => file.path)
		expect(parseSourceBuilderBindings([{ ...binding, allowedPaths }])[0]?.allowedPaths).toHaveLength(count)
		const h = await dispatchHarness('publish', now, input)
		const receipt = await h.owner.publishRevision(input, h.signal.signal)
		expect(receipt.intentSha256).toBe(input.intent.publication.intentSha256)
		expect(h.counts().mintCalls).toBe(1)
		expect(h.writes).toEqual(['/git/trees', '/git/commits', '/git/refs'])
		expect((await h.store.read(input.operationId))?.state).toBe('complete')
	}
})

test('256 long-path changes publish complete receipts through native directory tree and compare JSON larger than 64 KiB', async () => {
	for (const pathLength of [236, 500]) {
		const prefix = `src/${'a'.repeat(pathLength - 11)}`
		const input = await publicationWithFiles(
			Array.from({ length: 255 }, (_, index) => ({ path: `${prefix}${String(index).padStart(4, '0')}.ts`, content: index === 0 ? null : 'x' })),
			'xx',
		)
		const h = await dispatchHarness('publish', now, input)
		let prepares = 0
		h.onPrepare(async () => {
			prepares++
		})
		h.onWrite(() => expect(prepares).toBe(h.writes.length))
		const receipt = await h.owner.publishRevision(input, h.signal.signal)
		expect(receipt).toMatchObject({ actor, parentCommitSha: base, intentSha256: input.intent.publication.intentSha256, revision: { commitSha: head } })
		const sourceDirectorySha = createHash('sha1').update('src').digest('hex')
		for (const path of ['/git/trees', `/git/trees/${sourceDirectorySha}`, `/compare/${base}...${head}`]) {
			const bytes = h.metadataResponseBytes.get(path)
			expect(bytes).toBeGreaterThan(64 * 1024)
			expect(bytes).toBeLessThan(MAX_GIT_METADATA_RESPONSE_BYTES)
		}
		expect(prepares).toBe(3)
		expect(h.writes).toEqual(['/git/trees', '/git/commits', '/git/refs'])
		expect((await h.store.read(input.operationId))?.state).toBe('complete')
		expect((await h.store.read(input.operationId))?.workerId).toBeNull()
		expect(await h.createOwner().publishRevision(input, h.signal.signal)).toEqual(receipt)
		expect(h.writes).toHaveLength(3)
		await h.store.reserve('next-publication', 'repository:100', { content: 'replacement' })
	}
})

for (const endpoint of ['create-tree', 'directory-tree', 'compare']) {
	test(`${endpoint} metadata stream above 1 MiB is cancelled despite a false Content-Length and retains unknown publication custody`, async () => {
		const input = await publicationWithFiles([{ path: 'src/app.ts', content: null }])
		const h = await dispatchHarness('publish', now, input)
		let cancelled = false
		h.onMetadataResponse((path) => {
			const target = endpoint === 'create-tree'
				? path === '/git/trees'
				: endpoint === 'directory-tree'
				? path.startsWith('/git/trees/')
				: path.startsWith('/compare/')
			if (!target) return undefined
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(MAX_GIT_METADATA_RESPONSE_BYTES).fill(32))
						controller.enqueue(new Uint8Array([32]))
					},
					cancel() {
						cancelled = true
					},
				}),
				{ headers: { 'content-length': '1' } },
			)
		})
		await expect(h.owner.publishRevision(input, h.signal.signal)).rejects.toThrow('outcome-unknown')
		expect(cancelled).toBe(true)
		const expectedWrites = endpoint === 'compare' ? ['/git/trees', '/git/commits'] : ['/git/trees']
		expect(h.writes).toEqual(expectedWrites)
		expect((await h.store.read(input.operationId))?.state).toBe('unknown')
		h.onMetadataResponse(() => undefined)
		await expect(h.createOwner().publishRevision(input, h.signal.signal)).rejects.toThrow('outcome-unknown')
		await expect(h.store.reserve('replacement', 'repository:100', {})).rejects.toThrow('busy')
		expect(h.writes).toEqual(expectedWrites)
	})
}

test('257 trusted allowed paths and 257 combined changes fail before Source credentials, intent or GitHub effects', async () => {
	const h = await dispatchHarness('publish')
	const allowedPaths = Array.from({ length: 257 }, (_, index) => `src/file-${index}.ts`)
	expect(() => new ZeropsSourceMutations({ github: h.github, store: h.store, bindings: [{ ...binding, allowedPaths }], now: () => now }))
		.toThrow('invalid source path policy')
	const input = await publicationWithFiles(Array.from({ length: 256 }, (_, index) => ({ path: `src/file-${index}.ts`, content: null })))
	await expect(h.owner.publishRevision(input, h.signal.signal)).rejects.toThrow('unsupported source file count')
	expect(h.counts().snapshotCalls).toBe(0)
	expect(h.counts().mintCalls).toBe(0)
	expect(await h.store.read(input.operationId)).toBeNull()
	expect(h.reads.size).toBe(0)
	expect(h.writes).toEqual([])
})

for (const phase of ['before-tree', 'after-tree', 'after-commit']) {
	test(`deletion publication decision expiry ${phase} blocks the next GitHub write and preserves historical outcome fences`, async () => {
		const input = await publicationWithFiles([{ path: 'src/app.ts', content: null }])
		const h = await dispatchHarness('publish', now, input)
		if (phase === 'before-tree') {
			h.onPrepare(async () => h.expireDecision())
		} else {
			h.onWrite((path) => {
				if (path === (phase === 'after-tree' ? '/git/trees' : '/git/commits')) h.expireDecision()
			})
		}
		await expect(h.owner.publishRevision(input, h.signal.signal)).rejects.toThrow(phase === 'before-tree' ? 'forbidden' : 'outcome-unknown')
		const expectedWrites = phase === 'before-tree' ? [] : phase === 'after-tree' ? ['/git/trees'] : ['/git/trees', '/git/commits']
		expect(h.writes).toEqual(expectedWrites)
		expect((await h.store.read(input.operationId))?.state).toBe(phase === 'before-tree' ? 'refused' : 'unknown')
		if (phase !== 'before-tree') {
			h.resetClock()
			h.onWrite(() => {})
			await expect(h.createOwner().publishRevision(input, h.signal.signal)).rejects.toThrow('outcome-unknown')
			const identity = {
				operationId: input.operationId,
				source,
				actor,
				requestSha256: await deliverySourceOperationRequestSha256(
					{
						kind: 'publish',
						request: { operationId: input.operationId, decisionId: input.decisionId, publicationId: input.publicationId },
						intent: input.intent,
					},
					source,
					actor,
				),
			}
			expect((await h.createOwner().status({ operation: identity, actor }, h.signal.signal)).state).toBe('indeterminate')
			expect((await h.store.read(input.operationId))?.state).toBe('unknown')
			await expect(h.store.reserve('replacement', 'repository:100', {})).rejects.toThrow('busy')
			expect(h.writes).toEqual(expectedWrites)
		}
	})
}

for (const kind of ['pr', 'merge']) {
	if (kind !== 'pr' && kind !== 'merge') continue
	test(`decision expiry during real inner ${kind} reads prevents mutation fetch`, async () => {
		const h = await dispatchHarness(kind)
		h.onRead((path, count) => {
			if (kind === 'pr' ? path === '/git/ref/heads/main' && count === 2 : path.endsWith('/status')) h.expireDecision()
		})
		const request = kind === 'pr' ? h.owner.createPullRequest(prInput(), h.signal.signal) : h.owner.mergePullRequest(mergeInput(), h.signal.signal)
		await expect(request).rejects.toThrow('forbidden')
		expect(h.writes).toEqual([])
		expect((await h.store.read(kind === 'pr' ? 'pr-operation' : 'merge-operation'))?.state).toBe('refused')
	})
}

for (const trigger of ['decision', 'signal', 'token']) {
	test(`${trigger} changes during awaited persistence: fresh attempt closes unknown safely without fetch`, async () => {
		const h = await dispatchHarness()
		let persisted = false
		h.onPrepare(async () => {
			persisted = (await h.store.read('pr-operation'))?.state === 'unknown'
			if (trigger === 'decision') h.expireDecision()
			if (trigger === 'signal') h.signal.abort(new Error('ghs_abort-secret'))
			if (trigger === 'token') h.expireToken()
		})
		await expect(h.owner.createPullRequest(prInput(), h.signal.signal)).rejects.toThrow(
			trigger === 'decision' ? 'forbidden' : trigger === 'signal' ? 'unavailable' : 'refused',
		)
		expect(persisted).toBe(true)
		expect(h.writes).toEqual([])
		expect((await h.store.read('pr-operation'))?.state).toBe('refused')
		await h.store.reserve('replacement', 'repository:100', { content: 'replacement' })
	})
}

for (const fault of ['sync-throw', 'reject', 'lost-no-effect']) {
	if (fault !== 'sync-throw' && fault !== 'reject' && fault !== 'lost-no-effect') continue
	test(`first real mutation fetch ${fault} stays unknown, sanitized and never repeats an absent PR`, async () => {
		const h = await dispatchHarness()
		h.fault(fault)
		await expect(h.owner.createPullRequest(prInput(), h.signal.signal)).rejects.toThrow('source mutation outcome-unknown')
		expect((await h.store.read('pr-operation'))?.state).toBe('unknown')
		h.fault('success')
		await expect(h.createOwner().createPullRequest(prInput(), h.signal.signal)).rejects.toThrow('outcome-unknown')
		expect(h.writes).toEqual(['/pulls'])
	})
}

for (const kind of ['pr', 'merge']) {
	if (kind !== 'pr' && kind !== 'merge') continue
	test(`lost real ${kind} response reconciles by GET with exactly one mutation`, async () => {
		const h = await dispatchHarness(kind)
		h.fault('lost')
		const run = () =>
			kind === 'pr' ? h.createOwner().createPullRequest(prInput(), h.signal.signal) : h.createOwner().mergePullRequest(mergeInput(), h.signal.signal)
		await expect(run()).rejects.toThrow('outcome-unknown')
		h.fault('success')
		expect((await run()).pullRequest.number).toBe(1)
		expect(h.writes).toEqual([kind === 'pr' ? '/pulls' : '/pulls/1/merge'])
	})
}

test('an open PR after a lost real merge never triggers another PUT', async () => {
	const h = await dispatchHarness('merge')
	h.fault('lost-no-effect')
	await expect(h.owner.mergePullRequest(mergeInput(), h.signal.signal)).rejects.toThrow('outcome-unknown')
	h.fault('success')
	await expect(h.createOwner().mergePullRequest(mergeInput(), h.signal.signal)).rejects.toThrow('outcome-unknown')
	expect(h.writes).toEqual(['/pulls/1/merge'])
})

for (const phase of ['tree-expiry', 'tree-read-failure', 'commit-expiry']) {
	test(`publication ${phase} preserves unknown after earlier writes and cannot recreate a historical commit`, async () => {
		const h = await dispatchHarness('publish')
		const input = await publication()
		if (phase === 'tree-expiry') {
			h.onWrite((path) => {
				if (path === '/git/trees') h.expireDecision()
			})
		}
		if (phase === 'tree-read-failure') {
			h.onRead((path) => {
				if (path.startsWith('/git/trees/')) throw new Error('ghs_tree-secret')
			})
		}
		if (phase === 'commit-expiry') {
			h.onWrite((path) => {
				if (path === '/git/commits') h.expireDecision()
			})
		}
		await expect(h.owner.publishRevision(input, h.signal.signal)).rejects.toThrow('outcome-unknown')
		expect((await h.store.read('publish-operation'))?.state).toBe('unknown')
		expect(h.writes).toEqual(phase === 'commit-expiry' ? ['/git/trees', '/git/commits'] : ['/git/trees'])
		h.resetClock()
		h.onRead(() => {})
		await expect(h.createOwner().publishRevision(input, h.signal.signal)).rejects.toThrow('outcome-unknown')
		expect(h.writes).toEqual(phase === 'commit-expiry' ? ['/git/trees', '/git/commits'] : ['/git/trees'])
	})
}

test('historical unknown read failure never falsely releases exclusion', async () => {
	const h = await dispatchHarness()
	h.fault('lost-no-effect')
	await expect(h.owner.createPullRequest(prInput(), h.signal.signal)).rejects.toThrow('outcome-unknown')
	h.onRead(() => {
		throw new Error('ghs_read-secret')
	})
	await expect(h.createOwner().createPullRequest(prInput(), h.signal.signal)).rejects.toThrow('outcome-unknown')
	expect((await h.store.read('pr-operation'))?.state).toBe('unknown')
	await expect(h.store.reserve('replacement', 'repository:100', {})).rejects.toThrow('busy')
	expect(h.writes).toHaveLength(1)
})

test('lost ownership CAS prevents real fetch and stale owner cannot terminally close', async () => {
	const h = await dispatchHarness()
	h.onRead((path, count) => {
		if (path === '/git/ref/heads/main' && count === 2) {
			h.db.sqlite.exec(`UPDATE source_mutation_intents SET worker_id = 'replacement-worker', state = 'unknown' WHERE operation_id = 'pr-operation'`)
		}
	})
	await expect(h.owner.createPullRequest(prInput(), h.signal.signal)).rejects.toThrow('outcome-unknown')
	expect(h.writes).toEqual([])
	expect((await h.store.read('pr-operation'))?.state).toBe('unknown')
	expect((await h.store.read('pr-operation'))?.workerId).toBe('replacement-worker')
})

test('ambiguous persistence acknowledgement conservatively retains unknown with zero fetch', async () => {
	const h = await dispatchHarness()
	h.onPrepare(async () => {
		throw new Error('postgres://secret:password@example')
	})
	await expect(h.owner.createPullRequest(prInput(), h.signal.signal)).rejects.toThrow('source mutation outcome-unknown')
	expect(h.writes).toEqual([])
	expect((await h.store.read('pr-operation'))?.state).toBe('unknown')
	await expect(h.store.reserve('replacement', 'repository:100', {})).rejects.toThrow('busy')
})
