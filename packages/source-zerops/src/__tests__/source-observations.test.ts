import { assertDeliverySourceMergeObservation, evaluateDeliveryAutomation, parseDeliverySourceObservation } from '@fabrika/control-contract'
import type {
	DeliveryCheckEvidenceDto,
	DeliveryPullRequestSubjectDto,
	DeliveryRegistrationIdentityDto,
	DeliveryZeropsSourceBindingDto,
	EffectiveDeliveryPolicyDto,
} from '@fabrika/control-contract'
import type { GitHubBuilderRepositoryRequest } from '@fabrika/github-app'
import {
	buildZeropsSourceCredentialBundleV2,
	buildZeropsSourceCredentialStatusResponseV2,
	serializeZeropsSourceCredentialBundleV2,
	sha256ZeropsSourceCredentialBundleV2,
	zeropsSourceCredentialEnvV2,
} from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { createBuilderRepositoryClient } from '../../../github-app/src/repository'
import { createSourceRuntime } from '../config'
import type { SourceGitHubConnection } from '../github-connection'
import { ZeropsSourceMutationClient } from '../mutation-client'
import { SOURCE_OBSERVATION_MAX_BYTES, SOURCE_OBSERVE_PATH } from '../mutation-codecs'
import type { SourceBuilderBinding } from '../mutation-config'
import { parseSourceBuilderBindings } from '../mutation-config'
import { SqlSourceMutationStore } from '../mutation-store'
import { ZeropsSourceMutations } from '../mutations'
import { ZeropsSourceObservations } from '../observations'
import { ZeropsSourceService } from '../service'
import { SourceTestDatabase } from './mutation-database'

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const now = 1791072000
const rpcKey = 'k'.repeat(32)
const source: DeliveryZeropsSourceBindingDto = {
	provider: 'zerops',
	connectionId: 'connection',
	installationId: 42,
	owner: 'example',
	repository: 'app',
	ref: 'refs/heads/builder',
	baseRef: 'refs/heads/main',
}
const registration: DeliveryRegistrationIdentityDto = { appId: 'app', env: 'preview', provider: 'zerops', sha256: 'd'.repeat(64) }
const binding: SourceBuilderBinding = {
	appId: 'app',
	env: 'preview',
	registrationSha256: registration.sha256,
	connectionId: 'connection',
	githubAppId: '123',
	credentialSha256: 'e'.repeat(64),
	installationId: 42,
	repositoryId: 100,
	owner: 'example',
	repository: 'app',
	ref: source.ref,
	baseRef: source.baseRef,
	allowedPaths: ['src/app.ts', 'zerops.yaml'],
	requiredChecks: [{ kind: 'check-run', name: 'test', appId: 11 }, { kind: 'status', context: 'lint' }],
}
const repo = { id: 100, name: 'app', full_name: 'example/app', owner: { login: 'example' } }
function pr(overrides: Readonly<Record<string, unknown>> = {}) {
	return {
		number: 1,
		html_url: 'https://github.com/example/app/pull/1',
		state: 'open',
		draft: false,
		merged: false,
		merged_at: null,
		merge_commit_sha: null,
		mergeable: true,
		mergeable_state: 'clean',
		head: { ref: 'builder', sha: head, repo },
		base: { ref: 'main', sha: base, repo },
		...overrides,
	}
}
function ref(branch: string, sha: string) {
	return { ref: `refs/heads/${branch}`, object: { type: 'commit', sha } }
}
function commit(sha: string) {
	return { sha, tree: { sha: 'f'.repeat(40) }, parents: [], message: 'Immutable application', author: { email: 'private@example.test' } }
}
function check(conclusion: string | null = 'success', appId = 11, status = 'completed', name = 'test') {
	return { name, app: { id: appId }, head_sha: head, status, conclusion }
}

function harness(
	options: {
		bindings?: readonly SourceBuilderBinding[]
		capability?: 'builder-write' | 'source-read'
		credentialSha256?: string
		timeoutMs?: number
		useDefaultClock?: boolean
	} = {},
) {
	const calls: { path: string; method: string; signal: AbortSignal | null | undefined }[] = []
	const requests: GitHubBuilderRepositoryRequest[] = []
	let selected = 0
	let clock = now
	const replies = new Map<string, unknown>([
		['/git/ref/heads/main', ref('main', base)],
		['/git/ref/heads/builder', ref('builder', head)],
		[`/git/commits/${base}`, commit(base)],
		[`/git/commits/${head}`, commit(head)],
		['/pulls/1', pr()],
		['/pulls', [pr()]],
		[`/commits/${head}/check-runs`, { total_count: 1, check_runs: [check()] }],
		[`/commits/${head}/status`, { sha: head, total_count: 1, statuses: [{ context: 'lint', state: 'success' }] }],
	])
	let hook: (path: string, count: number) => Response | Promise<Response> | undefined = () => undefined
	const client = createBuilderRepositoryClient({
		owner: 'example',
		repository: 'app',
		repositoryId: 100,
		token: 'ghs_custody-secret',
		expiresAt: now * 1000 + 120_000,
		now: () => now * 1000,
		apiBaseUrl: 'https://api.github.com',
		timeoutMs: 1000,
		allowedPaths: binding.allowedPaths,
		fetch: async (url, init) => {
			const path = new URL(String(url)).pathname.replace('/repos/example/app', '')
			calls.push({ path, method: init?.method ?? 'GET', signal: init?.signal })
			const replaced = hook(path, calls.filter((entry) => entry.path === path).length)
			if (replaced !== undefined) return await replaced
			if (!replies.has(path)) throw new Error('ghs_unexpected-private-url')
			return Response.json(replies.get(path))
		},
	})
	const status = buildZeropsSourceCredentialStatusResponseV2({
		state: 'active',
		connectionId: 'connection',
		credentialVersion: 2,
		credentialSha256: options.credentialSha256 ?? binding.credentialSha256,
		githubApp: {
			id: 123,
			slug: 'builder',
			htmlUrl: 'https://github.com/apps/builder',
			public: false,
			owner: { login: 'example', type: 'Organization' },
			permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' },
			events: ['push'],
		},
	})
	const github: SourceGitHubConnection = {
		snapshotV2: (connectionId) => {
			selected++
			expect(connectionId).toBe('connection')
			return {
				appId: '123',
				credentialSha256: binding.credentialSha256,
				...(options.capability === 'source-read' ? {} : { capability: 'builder-write' }),
				client: {
					getAuthenticatedApp: async () => {
						throw new Error('unused')
					},
					resolveInstallationId: async () => 42,
					mintRepositoryToken: async () => {
						throw new Error('must never select fallback read token')
					},
					mintBuilderRepositoryClient: async (input) => {
						requests.push(input)
						return client
					},
				},
			}
		},
		activateV2: async () => {
			throw new Error('unused')
		},
		statusV2: async () => status,
	}
	const observations = new ZeropsSourceObservations({
		github,
		bindings: options.bindings ?? [binding],
		...(options.useDefaultClock === true ? {} : { now: () => clock }),
	})
	const service = new ZeropsSourceService({
		rpcKey,
		observations,
		...(options.timeoutMs === undefined ? {} : { credentialTimeoutMs: options.timeoutMs }),
	})
	const transport: RequestInit[] = []
	const privateClient = new ZeropsSourceMutationClient({
		baseUrl: 'http://source',
		rpcKey,
		fetch: async (url, init) => {
			if (init !== undefined) transport.push(init)
			return service.fetch(new Request(url, init))
		},
	})
	return {
		client: privateClient,
		service,
		observations,
		github,
		calls,
		requests,
		transport,
		selected: () => selected,
		replace: (path: string, body: unknown) => {
			replies.set(path, body)
		},
		hook: (value: typeof hook) => {
			hook = value
		},
		advanceTime: () => {
			clock += 61
		},
	}
}
const request = { sourceBinding: source, registration, pullRequestNumber: 1 }

test('authenticated private observe returns fresh commit-bound evidence using repository GETs only', async () => {
	const h = harness()
	const observation = await h.client.observe({ ...request, signal: new AbortController().signal })
	expect(observation.source).toEqual(source)
	expect(observation.registration).toEqual(registration)
	expect(observation.observedAt).toBe(now)
	expect(observation.headCommitSha).toBe(head)
	expect(observation.baseCommitSha).toBe(base)
	expect(observation.requiredChecks).toEqual(binding.requiredChecks)
	expect(observation.checks.map((entry) => entry.identity)).toContainEqual({ kind: 'check-run', name: 'test', appId: 11 })
	expect(observation.checks.map((entry) => entry.identity)).toContainEqual({ kind: 'status', context: 'lint' })
	expect(observation.protection.state).toBe('satisfied')
	expect(() => assertDeliverySourceMergeObservation(observation)).not.toThrow()
	expect(h.calls.every((entry) => entry.method === 'GET')).toBe(true)
	expect(h.calls.filter((entry) => entry.path.startsWith('/git/commits/'))).toHaveLength(2)
	expect(h.requests).toHaveLength(1)
	expect(h.requests[0]?.repositoryId).toBe(100)
	expect(h.requests[0]?.installationId).toBe(42)
	expect(h.transport[0]?.redirect).toBe('manual')
	expect(JSON.stringify(observation)).not.toContain('ghs_')
	expect(JSON.stringify(observation)).not.toContain('private@example.test')
	h.advanceTime()
	expect((await h.client.observe({ ...request, signal: new AbortController().signal })).observedAt).toBe(now + 61)
})

test('Control evaluator decisions from a fresh Source observation cross the private Source seam in epoch seconds', async () => {
	const h = harness({ useDefaultClock: true })
	const before = Math.floor(Date.now() / 1000)
	const signal = new AbortController().signal
	const observation = await h.client.observe({ ...request, signal })
	const controlNow = Math.floor(Date.now() / 1000)
	expect(observation.observedAt).toBeGreaterThanOrEqual(before)
	expect(observation.observedAt).toBeLessThanOrEqual(controlNow)
	expect(controlNow - observation.observedAt).toBeLessThanOrEqual(60)
	if (observation.headCommitSha === null) throw new Error('missing observed head')
	const subject: DeliveryPullRequestSubjectDto = {
		kind: 'pull-request',
		expectedCommitSha: observation.headCommitSha,
		revision: {
			revisionId: 'revision',
			source: observation.source,
			registration: observation.registration,
			baseCommitSha: observation.baseCommitSha,
			commitSha: observation.headCommitSha,
		},
	}
	const policy: EffectiveDeliveryPolicyDto = {
		version: 1,
		appId: registration.appId,
		organization: 'example',
		revision: { platformRevision: 1, projectRevision: null },
		rules: { pullRequest: { enabled: true, approvalRequired: false }, merge: { enabled: true, approvalRequired: false }, deployments: {} },
	}
	const actor = { principalId: 'person', actorId: 'builder', delegationId: 'delegation' }
	const decision = evaluateDeliveryAutomation({ decisionId: 'seam-decision', policy, subject, actor, now: controlNow, expiresAt: controlNow + 60 })
	expect(decision.outcome).toBe('allowed')
	expect(decision.createdAt).toBe(controlNow)
	const db = new SourceTestDatabase()
	const store = new SqlSourceMutationStore(db)
	await store.initialize()
	try {
		const mutations = new ZeropsSourceMutations({ github: h.github, store, bindings: [binding] })
		const service = new ZeropsSourceService({ rpcKey, observations: h.observations, mutations })
		const client = new ZeropsSourceMutationClient({
			baseUrl: 'http://source',
			rpcKey,
			fetch: async (url, init) => service.fetch(new Request(url, init)),
		})
		const input = {
			operationId: 'seam-operation',
			decisionId: decision.decisionId,
			sourceBinding: observation.source,
			subject,
			decision,
			title: 'Observed application',
			body: '',
			signal,
		}
		for (
			const { operationId, issuedAt, expiresAt } of [
				{ operationId: 'future-operation', issuedAt: controlNow + 120, expiresAt: controlNow + 180 },
				{ operationId: 'expired-operation', issuedAt: controlNow - 120, expiresAt: controlNow - 60 },
			]
		) {
			const invalid = evaluateDeliveryAutomation({ decisionId: decision.decisionId, policy, subject, actor, now: issuedAt, expiresAt })
			await expect(client.createPullRequest({ ...input, operationId, decision: invalid })).rejects.toThrow('forbidden')
			expect(await store.read(operationId)).toBeNull()
		}
		const receipt = await client.createPullRequest(input)
		expect(receipt.pullRequest.headCommitSha).toBe(observation.headCommitSha)
		expect((await store.read(input.operationId))?.state).toBe('complete')
		expect(h.calls.every((call) => call.method === 'GET')).toBe(true)
	} finally {
		db.sqlite.close()
	}
})

test('observe authenticates before reading its body or selecting credentials', async () => {
	const h = harness()
	let reads = 0
	const body = new ReadableStream<Uint8Array>({
		pull() {
			reads++
		},
	}, { highWaterMark: 0 })
	const response = await h.service.fetch(new Request(`http://source${SOURCE_OBSERVE_PATH}`, { method: 'POST', body }))
	expect(response.status).toBe(401)
	expect(reads).toBe(0)
	expect(h.selected()).toBe(0)
	const get = await h.service.fetch(new Request(`http://source${SOURCE_OBSERVE_PATH}`, { headers: { authorization: `Bearer ${rpcKey}` } }))
	expect(get.status).toBe(405)
})

test('source/registration/branch spoofing is refused before credential selection', async () => {
	const h = harness()
	const inputs = [
		{ ...request, sourceBinding: { ...source, connectionId: 'other' } },
		{ ...request, sourceBinding: { ...source, installationId: 43 } },
		{ ...request, sourceBinding: { ...source, owner: 'other' } },
		{ ...request, sourceBinding: { ...source, repository: 'other' } },
		{ ...request, sourceBinding: { ...source, ref: 'refs/heads/other' } },
		{ ...request, sourceBinding: { ...source, baseRef: 'refs/heads/other' } },
		{ ...request, registration: { ...registration, appId: 'other' } },
		{ ...request, registration: { ...registration, env: 'prod' } },
		{ ...request, registration: { ...registration, sha256: 'f'.repeat(64) } },
		{ ...request, registration: { ...registration, provider: 'cloudflare' } },
	]
	for (const input of inputs) {
		const response = await h.service.fetch(
			new Request(`http://source${SOURCE_OBSERVE_PATH}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${rpcKey}` },
				body: JSON.stringify(input),
			}),
		)
		expect(response.status).toBe(403)
	}
	expect(h.selected()).toBe(0)
	expect(h.calls).toHaveLength(0)
})

test('observation input cannot supply credentials, path policy, required checks, or decision authority', async () => {
	const h = harness()
	for (
		const extra of [{ repositoryId: 200 }, { requiredChecks: [] }, { allowedPaths: ['.github'] }, { token: 'ghs_secret' }, {
			decision: { outcome: 'allowed' },
		}]
	) {
		const response = await h.service.fetch(
			new Request(`http://source${SOURCE_OBSERVE_PATH}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${rpcKey}` },
				body: JSON.stringify({ ...request, ...extra }),
			}),
		)
		expect(response.status).toBe(400)
	}
	expect(h.selected()).toBe(0)
})

test('source-read default and credential-version digest mismatch have no fallback token or repository reads', async () => {
	for (const options of [{ capability: 'source-read' }, { credentialSha256: 'f'.repeat(64) }]) {
		const h = options.capability === 'source-read' ? harness({ capability: 'source-read' }) : harness({ credentialSha256: options.credentialSha256 })
		await expect(h.client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('forbidden')
		expect(h.requests).toHaveLength(0)
		expect(h.calls).toHaveLength(0)
	}
})

test('PR number, repository, branch and commit identity cannot be substituted by a GitHub response', async () => {
	for (
		const body of [
			pr({ number: 2, html_url: 'https://github.com/example/app/pull/2' }),
			pr({ head: { ref: 'other', sha: head, repo } }),
			pr({ base: { ref: 'other', sha: base, repo } }),
			pr({ head: { ref: 'builder', sha: 'c'.repeat(40), repo } }),
			pr({ base: { ref: 'main', sha: 'c'.repeat(40), repo } }),
			pr({ head: { ref: 'builder', sha: head, repo: { ...repo, id: 200 } } }),
		]
	) {
		const h = harness()
		h.replace('/pulls/1', body)
		await expect(h.client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow()
		expect(h.calls.every((entry) => entry.method === 'GET')).toBe(true)
	}
	const h = harness()
	h.replace(`/git/commits/${head}`, commit('c'.repeat(40)))
	await expect(h.client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('unavailable')
})

test('a same-name check from another GitHub App cannot satisfy configured check identity', async () => {
	const h = harness()
	h.replace(`/commits/${head}/check-runs`, { total_count: 1, check_runs: [check('success', 999)] })
	const observation = await h.client.observe({ ...request, signal: new AbortController().signal })
	expect(observation.checks.find((entry) => entry.name === 'test')?.identity).toEqual({ kind: 'check-run', name: 'test', appId: 999 })
	expect(observation.protection.state).toBe('blocked')
	expect(() => assertDeliverySourceMergeObservation(observation)).toThrow()
})

test('check conclusions are normalized without inventing success', async () => {
	const conclusions = [
		'success',
		'failure',
		'cancelled',
		'skipped',
		'neutral',
		'timed_out',
		'action_required',
		'stale',
		'startup_failure',
	]
	const h = harness()
	h.replace(`/commits/${head}/check-runs`, {
		total_count: conclusions.length + 1,
		check_runs: [...conclusions.map((value, index) => check(value, 11, 'completed', `check-${index}`)), check(null, 11, 'in_progress', 'pending')],
	})
	h.replace(`/commits/${head}/status`, { sha: head, total_count: 1, statuses: [{ context: 'lint', state: 'error' }] })
	const observation = await h.client.observe({ ...request, signal: new AbortController().signal })
	const expectedConclusions: readonly DeliveryCheckEvidenceDto['conclusion'][] = [
		'success',
		'failure',
		'cancelled',
		'skipped',
		'neutral',
		'timed-out',
		'action-required',
		'failure',
		'failure',
	]
	for (const [index, expected] of expectedConclusions.entries()) {
		expect(observation.checks.find((entry) => entry.name === `check-${index}`)?.conclusion).toBe(expected)
	}
	expect(observation.checks.find((entry) => entry.name === 'pending')?.conclusion).toBe('pending')
	expect(observation.checks.find((entry) => entry.name === 'lint')?.conclusion).toBe('failure')
	h.replace(`/commits/${head}/check-runs`, { total_count: 1, check_runs: [check('future-state')] })
	await expect(h.client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('unavailable')
})

test('unknown protection fails closed and blocked GitHub states remain blocked', async () => {
	for (const state of ['unknown', 'has_hooks', 'future-state', 'dirty', 'blocked', 'behind', 'unstable', 'draft']) {
		const h = harness()
		h.replace('/pulls/1', pr({ mergeable_state: state }))
		const observation = await h.client.observe({ ...request, signal: new AbortController().signal })
		expect(observation.protection.state).toBe(['unknown', 'has_hooks', 'future-state'].includes(state) ? 'unknown' : 'blocked')
		expect(() => assertDeliverySourceMergeObservation(observation)).toThrow()
	}
	const h = harness()
	h.replace('/pulls/1', pr({ mergeable: null }))
	expect((await h.client.observe({ ...request, signal: new AbortController().signal })).protection.state).toBe('unknown')
})

test('no PR or missing builder head gives unknown protection; missing base is refused', async () => {
	const h = harness()
	h.hook((path) => path === '/git/ref/heads/builder' ? new Response(null, { status: 404 }) : undefined)
	const observation = await h.client.observe({ sourceBinding: source, registration, signal: new AbortController().signal })
	expect(observation.headCommitSha).toBeNull()
	expect(observation.checks).toEqual([])
	expect(observation.protection.state).toBe('unknown')
	const missingBase = harness()
	missingBase.hook((path) => path === '/git/ref/heads/main' ? new Response(null, { status: 404 }) : undefined)
	await expect(missingBase.client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('refused')
	const noPr = harness()
	expect((await noPr.client.observe({ sourceBinding: source, registration, signal: new AbortController().signal })).protection.state).toBe('unknown')
})

test('configured required checks must be explicit; an explicit empty set still requires clean mergeability', async () => {
	const { requiredChecks: _required, ...unconfigured } = binding
	expect(() => parseSourceBuilderBindings([unconfigured])).toThrow()
	const h = harness({ bindings: [{ ...binding, requiredChecks: [] }] })
	expect((await h.client.observe({ ...request, signal: new AbortController().signal })).requiredChecks).toEqual([])
	h.replace('/pulls/1', pr({ mergeable: null }))
	expect((await h.client.observe({ ...request, signal: new AbortController().signal })).protection.state).toBe('unknown')
})

test('source runtime composes observation from trusted bindings and leaves a claimed unknown mutation fenced', async () => {
	const h = harness()
	const db = new SourceTestDatabase()
	const encoded = serializeZeropsSourceCredentialBundleV2(buildZeropsSourceCredentialBundleV2({
		connectionId: 'connection',
		githubAppId: '123',
		privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMAMCAQE=\n-----END PRIVATE KEY-----\n',
		capability: 'builder-write',
	}))
	const snapshot = h.github.snapshotV2('connection')
	if (snapshot === undefined) throw new Error('missing test client')
	const runtime = await createSourceRuntime({
		env: { FABRIKA_SOURCE_RPC_KEY: rpcKey, [await zeropsSourceCredentialEnvV2('connection')]: encoded },
		builderBindings: [{ ...binding, credentialSha256: await sha256ZeropsSourceCredentialBundleV2(encoded) }],
		mutationDatabase: db,
		createGitHubClient: async (input) => {
			expect(input.capability).toBe('builder-write')
			return {
				...snapshot.client,
				getAuthenticatedApp: async () => ({
					id: 123,
					slug: 'builder',
					htmlUrl: 'https://github.com/apps/builder',
					public: false,
					owner: { login: 'example', type: 'Organization' },
					permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' },
					events: ['push'],
				}),
			}
		},
	})
	try {
		const store = new SqlSourceMutationStore(db)
		await store.reserve('ambiguous-merge', 'repository:100', { immutable: 'intent' })
		await store.claim('ambiguous-merge', 'healthy-worker')
		await store.prepareDispatch('ambiguous-merge', 'healthy-worker')
		const before = await store.read('ambiguous-merge')
		const response = await runtime.service.fetch(
			new Request(`http://source${SOURCE_OBSERVE_PATH}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${rpcKey}` },
				body: JSON.stringify(request),
			}),
		)
		expect(response.status).toBe(200)
		expect(await store.read('ambiguous-merge')).toEqual(before)
		expect(h.calls.every((entry) => entry.method === 'GET')).toBe(true)
	} finally {
		await runtime.close()
		db.sqlite.close()
	}
})

test('ref drift during observation is refused rather than returning mixed evidence', async () => {
	const h = harness()
	h.hook((path, count) => path === '/git/ref/heads/builder' && count === 2 ? Response.json(ref('builder', 'c'.repeat(40))) : undefined)
	await expect(h.client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('conflict')
})

test('merged observations retain historical PR evidence and read the advanced target and merge commit separately', async () => {
	const h = harness()
	const merge = 'c'.repeat(40)
	h.replace('/git/ref/heads/main', ref('main', merge))
	h.replace(`/git/commits/${merge}`, commit(merge))
	h.replace('/pulls/1', pr({ state: 'closed', merged: true, merged_at: new Date(now * 1000).toISOString(), merge_commit_sha: merge }))
	const observation = await h.client.observe({ ...request, signal: new AbortController().signal })
	expect(observation.baseCommitSha).toBe(base)
	expect(observation.currentBaseCommitSha).toBe(merge)
	expect(observation.headCommitSha).toBe(head)
	expect(observation.pullRequest).toEqual({ number: 1, baseCommitSha: base, headCommitSha: head, mergeCommitSha: merge })
	expect(observation.protection).toEqual({ baseCommitSha: base, headCommitSha: head, state: 'blocked' })
	expect(h.calls.some(call => call.path === `/git/commits/${base}`)).toBe(true)
	expect(h.calls.some(call => call.path === `/git/commits/${merge}`)).toBe(true)
	expect(h.calls.filter(call => call.path === '/git/ref/heads/main')).toHaveLength(2)
	expect(h.calls.every(call => call.method === 'GET')).toBe(true)
	expect(() => assertDeliverySourceMergeObservation(observation)).toThrow()

	const moved = 'e'.repeat(40)
	h.replace('/git/ref/heads/main', ref('main', moved))
	h.replace(`/git/commits/${moved}`, commit(moved))
	const changed = await h.client.observe({ ...request, signal: new AbortController().signal })
	expect(changed.currentBaseCommitSha).toBe(moved)
	expect(changed.pullRequest).toEqual(observation.pullRequest)
})

test('merged observations refuse ref drift and substituted historical or merge commit objects', async () => {
	const merge = 'c'.repeat(40)
	for (const change of ['target-ref', 'head-ref', 'historical-commit', 'merge-commit']) {
		const h = harness()
		h.replace('/git/ref/heads/main', ref('main', merge))
		h.replace(`/git/commits/${merge}`, commit(merge))
		h.replace('/pulls/1', pr({ state: 'closed', merged: true, merged_at: new Date(now * 1000).toISOString(), merge_commit_sha: merge }))
		if (change === 'historical-commit') h.replace(`/git/commits/${base}`, commit('e'.repeat(40)))
		if (change === 'merge-commit') h.replace(`/git/commits/${merge}`, commit('e'.repeat(40)))
		if (change === 'target-ref' || change === 'head-ref') {
			const branch = change === 'target-ref' ? 'main' : 'builder'
			h.hook((path, count) => path === `/git/ref/heads/${branch}` && count === 2 ? Response.json(ref(branch, 'e'.repeat(40))) : undefined)
		}
		await expect(h.client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow()
		expect(h.calls.every(call => call.method === 'GET')).toBe(true)
	}
})

test('excess combined check evidence is refused rather than truncated', async () => {
	const h = harness()
	h.replace(`/commits/${head}/check-runs`, {
		total_count: 100,
		check_runs: Array.from({ length: 100 }, (_, index) => check('success', 11, 'completed', `check-${index}`)),
	})
	await expect(h.client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('refused')
})

test('observation responses accept more than 64 KiB but enforce the 256 KiB streaming bound', async () => {
	const h = harness()
	const observation = await h.client.observe({ ...request, signal: new AbortController().signal })
	const value = {
		...observation,
		checks: Array.from(
			{ length: 100 },
			(_, index) => ({
				checkId: `${index}-${'i'.repeat(120)}`,
				name: 'n'.repeat(200),
				identity: { kind: 'status', context: 'n'.repeat(200) },
				commitSha: head,
				conclusion: 'success',
			}),
		),
	}
	const body = JSON.stringify(value)
	expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(64 * 1024)
	const client = new ZeropsSourceMutationClient({ baseUrl: 'http://source', rpcKey, fetch: async () => new Response(body) })
	expect((await client.observe({ ...request, signal: new AbortController().signal })).checks).toHaveLength(100)
	let cancelled = false
	const oversized = new ZeropsSourceMutationClient({
		baseUrl: 'http://source',
		rpcKey,
		fetch: async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(SOURCE_OBSERVATION_MAX_BYTES + 1))
					},
					cancel() {
						cancelled = true
					},
				}),
			),
	})
	await expect(oversized.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('unavailable')
	expect(cancelled).toBe(true)
	const wrongBinding = new ZeropsSourceMutationClient({
		baseUrl: 'http://source',
		rpcKey,
		fetch: async () => Response.json({ ...observation, registration: { ...registration, sha256: 'f'.repeat(64) } }),
	})
	await expect(wrongBinding.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('unavailable')
	const malformed = new ZeropsSourceMutationClient({ baseUrl: 'http://source', rpcKey, fetch: async () => new Response(new Uint8Array([0xff])) })
	await expect(malformed.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('unavailable')
	expect(parseDeliverySourceObservation(value).checks).toHaveLength(100)
})

test('private observation does not follow redirects or expose their target', async () => {
	let calls = 0
	const client = new ZeropsSourceMutationClient({
		baseUrl: 'http://source',
		rpcKey,
		fetch: async (_url, init) => {
			calls++
			expect(init?.redirect).toBe('manual')
			return new Response('secret-location', { status: 302, headers: { location: 'https://attacker.test/?token=ghs_secret' } })
		},
	})
	await expect(client.observe({ ...request, signal: new AbortController().signal })).rejects.toThrow('source mutation unavailable')
	expect(calls).toBe(1)
})

test('observation request bodies use the 64 KiB private read limit', async () => {
	const h = harness()
	const response = await h.service.fetch(
		new Request(`http://source${SOURCE_OBSERVE_PATH}`, {
			method: 'POST',
			headers: { authorization: `Bearer ${rpcKey}` },
			body: JSON.stringify({ ...request, padding: 'x'.repeat(64 * 1024) }),
		}),
	)
	expect(response.status).toBe(413)
	expect(h.selected()).toBe(0)
})

test('cancellation and the source deadline bound even a read transport that ignores its signal', async () => {
	const h = harness({ timeoutMs: 10 })
	h.hook(() => new Promise<Response>(() => {}))
	const response = await h.service.fetch(
		new Request(`http://source${SOURCE_OBSERVE_PATH}`, {
			method: 'POST',
			headers: { authorization: `Bearer ${rpcKey}` },
			body: JSON.stringify(request),
		}),
	)
	expect(response.status).toBe(503)
	expect(h.calls[0]?.signal?.aborted).toBe(true)
	const caller = new AbortController()
	const client = new ZeropsSourceMutationClient({ baseUrl: 'http://source', rpcKey, fetch: async () => new Promise<Response>(() => {}) })
	const pending = client.observe({ ...request, signal: caller.signal })
	caller.abort(new Error('ghs_abort-secret'))
	await expect(pending).rejects.toThrow('source mutation unavailable')
})
