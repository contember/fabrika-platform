import {
	type DeliveryCloudflareSourceBindingDto,
	type DeliveryDecisionDto,
	deliveryModelRevisionSha256,
	type DeliveryPublicationIntentDto,
	deliveryPublicationIntentSha256,
	type DeliveryRegistrationIdentityDto,
	deliverySourceOperationRequestSha256,
	type DeliveryTrustedSourceBundleDto,
	deliveryTrustedSourceBundleSha256,
	type EffectiveDeliveryPolicyDto,
	evaluateDeliveryAutomation,
} from '@fabrika/control-contract'
import type { GitHubAppFetch } from '@fabrika/github-app'
import type { SqlStatement } from '@fabrika/platform'
import type { SourceBuilderBinding } from '@fabrika/source-zerops/kernel'
import { sourceRevisionCompilerArtifacts } from '@fabrika/source-zerops/revision-binding'
import { afterEach, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { z } from 'zod'
import {
	CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS,
	CLOUDFLARE_SOURCE_REVISION_BINDING_MIGRATIONS,
	type CloudflareSourceBindings,
	cloudflareSourceCredentialSha256,
	createCloudflareDeliverySource,
} from '../cloudflare-delivery-source'
import { GitHubAppRepoSource } from '../repo-source'
import type { SourcePublishRevisionInput, SourcePullRequestMutationInput } from '../source-connection-port'
import { createHarness, type Harness } from './helpers/harness'

const privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
const base = 'a'.repeat(40), head = 'b'.repeat(40), treeSha = 'c'.repeat(40), mergeSha = 'd'.repeat(40)
const actor = { principalId: 'person', actorId: 'builder', delegationId: 'delegation' }
const source: DeliveryCloudflareSourceBindingDto = {
	provider: 'cloudflare',
	installationId: 42,
	owner: 'example',
	repository: 'app',
	ref: 'refs/heads/builder',
	baseRef: 'refs/heads/main',
}
const registration: DeliveryRegistrationIdentityDto = { appId: 'app', env: 'preview', provider: 'cloudflare', sha256: 'e'.repeat(64) }
const models = [
	{ path: 'src/app.ts', content: 'export const app = 1\n' },
	{ path: 'src/server.ts', content: 'export const server = 1\n' },
	{ path: 'src/app.test.ts', content: 'export const test = 1\n' },
	{ path: '.fabrika/intent/brief.md', content: 'Application\n' },
]
const compiled = [{ path: 'fabrika.config.ts', content: 'export default {}\n' }]
const databases: Harness[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.sqlite.close()
})

function decision(subject: DeliveryDecisionDto['subject'], decisionId: string) {
	const now = Math.floor(Date.now() / 1000)
	const policy: EffectiveDeliveryPolicyDto = {
		version: 1,
		appId: 'app',
		organization: 'example',
		revision: { platformRevision: 1, projectRevision: null },
		rules: { pullRequest: { enabled: true, approvalRequired: false }, merge: { enabled: true, approvalRequired: false }, deployments: {} },
	}
	return evaluateDeliveryAutomation({ decisionId, policy, subject, actor, now, expiresAt: now + 300 })
}

async function publishInput(
	modelFiles = models,
	publicationSource = source,
	revisionId = 'revision',
	compiledFiles = compiled,
): Promise<SourcePublishRevisionInput> {
	const draftBundle: DeliveryTrustedSourceBundleDto = {
		version: 1,
		bundleId: revisionId,
		source: publicationSource,
		registration,
		modelPaths: modelFiles.map(file => file.path),
		compiledFiles,
		sha256: '0'.repeat(64),
	}
	const bundle = { ...draftBundle, sha256: await deliveryTrustedSourceBundleSha256(draftBundle) }
	const person = { name: 'Fabrika Delivery', email: 'delivery@fabrika.invalid', timestamp: Math.floor(Date.now() / 1000) }
	const draft: DeliveryPublicationIntentDto = {
		publication: {
			publicationId: 'publication',
			revisionId,
			source: publicationSource,
			registration,
			expectedBaseCommitSha: base,
			expectedHeadCommitSha: null,
			trustedConfigSha256: bundle.sha256,
			intentSha256: '0'.repeat(64),
		},
		modelFiles,
		commit: { message: 'Publish immutable revision', author: person, committer: person },
	}
	const intent = { ...draft, publication: { ...draft.publication, intentSha256: await deliveryPublicationIntentSha256(draft) } }
	return {
		operationId: 'publish',
		decisionId: 'publish-decision',
		publicationId: 'publication',
		sourceBinding: publicationSource,
		intent,
		trustedSourceBundle: bundle,
		decision: decision({ kind: 'publish', publication: intent.publication }, 'publish-decision'),
		signal: new AbortController().signal,
	}
}

function pullRequestInput(): SourcePullRequestMutationInput {
	const subject = {
		kind: 'pull-request',
		expectedCommitSha: head,
		revision: { revisionId: 'revision', source, registration, baseCommitSha: base, commitSha: head },
	} satisfies SourcePullRequestMutationInput['subject']
	return {
		operationId: 'pr',
		decisionId: 'pr-decision',
		sourceBinding: source,
		subject,
		title: 'Revision',
		body: '',
		decision: decision(subject, 'pr-decision'),
		signal: new AbortController().signal,
	}
}

async function fixture(
	{ write = true, initialHead = head, migrate = true, bindingRef = source.ref, branch = 'builder', enroll = false, migrateRevisions = true }: {
		write?: boolean
		initialHead?: string | null
		migrate?: boolean
		bindingRef?: string
		branch?: string
		enroll?: boolean
		migrateRevisions?: boolean
	} = {},
) {
	const h = createHarness()
	databases.push(h)
	if (migrate) { for (const migration of CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS) for (const sql of migration.statements) await h.d1.prepare(sql).run() }
	if (enroll && migrateRevisions) {
		for (const migration of CLOUDFLARE_SOURCE_REVISION_BINDING_MIGRATIONS) for (const sql of migration.statements) await h.d1.prepare(sql).run()
	}
	const credentialSha256 = await cloudflareSourceCredentialSha256('123', privateKeyPem)
	const binding: SourceBuilderBinding = {
		appId: registration.appId,
		env: registration.env,
		registrationSha256: registration.sha256,
		connectionId: 'cloudflare',
		githubAppId: '123',
		credentialSha256,
		installationId: 42,
		repositoryId: 100,
		owner: source.owner,
		repository: source.repository,
		ref: bindingRef,
		baseRef: source.baseRef,
		allowedPaths: [...models, ...compiled].map(file => file.path),
		requiredChecks: [{ kind: 'check-run', name: 'test', appId: 11 }],
	}
	const bindings = {
		GITHUB_APP_ID: '123',
		GITHUB_APP_PRIVATE_KEY: privateKeyPem,
		...(enroll ? { FABRIKA_SOURCE_REVISION_BINDINGS: JSON.stringify([{ sourceBindingId: 'operator-source', appId: 'app', env: 'preview' }]) } : {}),
		...(write
			? { FABRIKA_SOURCE_CAPABILITY: 'builder-write', FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([binding]), SOURCE_MUTATION_DB: h.d1 }
			: {}),
	}
	const permissions = write ? { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' } : { contents: 'read' }
	const repository = { id: 100, name: 'app', full_name: 'example/app', owner: { login: 'example' } }
	const app = {
		id: 123,
		slug: 'source',
		html_url: 'https://github.com/apps/source',
		owner: { login: 'example', type: 'Organization' },
		permissions,
		events: ['push'],
	}
	const installation = {
		id: 42,
		app_id: 123,
		account: { login: 'example', type: 'Organization' },
		target_type: 'Organization',
		repository_selection: 'selected',
		permissions,
	}
	let currentHead: string | null = initialHead, prCreated = false, merged = false, losePrResponse = false, checkSuccess = true, foreignToken = false
	let commitBody: Record<string, unknown> = { message: 'Publish immutable revision' }
	const calls: Array<{ path: string; method: string; body: unknown }> = []
	const blobs = new Map<string, string>()
	let tree: Array<{ path: string; sha: string; mode: string; type: string; size: number }> = []
	const ref = (branch: string, sha: string) => ({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha } })
	const pr = () => ({
		number: 1,
		html_url: 'https://github.com/example/app/pull/1',
		state: merged ? 'closed' : 'open',
		draft: false,
		merged,
		merged_at: merged ? new Date().toISOString() : null,
		merge_commit_sha: merged ? mergeSha : null,
		mergeable: true,
		mergeable_state: 'clean',
		head: { ref: 'builder', sha: head, repo: repository },
		base: { ref: 'main', sha: base, repo: repository },
	})
	const commit = (sha: string) => ({ ...commitBody, sha, tree: { sha: treeSha }, parents: [{ sha: base }] })
	const transport: GitHubAppFetch = async (input, init) => {
		const url = new URL(String(input))
		expect(url.origin).toBe('https://api.github.com')
		const method = init?.method ?? 'GET'
		const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null
		const path = url.pathname
		calls.push({ path, method, body })
		if (path === '/app' || path === '/apps/source') return Response.json(app)
		if (path === '/repos/example/app/installation' || path === '/orgs/example/installation') return Response.json(installation)
		if (path === '/app/installations/42/access_tokens') {
			const read = z.object({ permissions: z.object({ contents: z.string() }) }).parse(body).permissions.contents === 'read'
			return Response.json({
				token: read ? 'private-read-token' : 'private-write-token',
				expires_at: new Date(Date.now() + 3600_000).toISOString(),
				permissions: read ? { contents: 'read' } : permissions,
				repositories: [{ ...repository, id: foreignToken ? 999 : repository.id }],
			})
		}
		if (path === '/app/hook/config' && method === 'PATCH') {
			const webhook = z.object({ url: z.string(), content_type: z.string(), insecure_ssl: z.string() }).parse(body)
			return Response.json(webhook)
		}
		expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-write-token')
		const route = path.replace('/repos/example/app', '')
		if (method === 'GET') {
			if (route === '/git/ref/heads/main') return Response.json(ref('main', base))
			if (route === `/git/ref/heads/${encodeURIComponent(branch)}`) {
				return currentHead === null
					? new Response('', { status: 404 })
					: Response.json(ref(branch, currentHead))
			}
			if (route.startsWith('/git/commits/')) return Response.json(commit(route.slice('/git/commits/'.length)))
			if (route.startsWith('/git/trees/')) return githubTreeResponse(treeSha, tree, route.slice('/git/trees/'.length), url.searchParams.has('recursive'))
			if (route === '/pulls') return Response.json(prCreated ? [pr()] : [])
			if (route === '/pulls/1') return Response.json(pr())
			if (route.endsWith('/check-runs')) {
				return Response.json({
					total_count: 1,
					check_runs: [{ name: 'test', app: { id: 11 }, head_sha: head, status: 'completed', conclusion: checkSuccess ? 'success' : 'failure' }],
				})
			}
			if (route.endsWith('/status')) return Response.json({ sha: head, total_count: 0, statuses: [] })
			if (route.startsWith('/compare/')) {
				return Response.json({
					base_commit: { sha: base },
					status: 'ahead',
					total_commits: 1,
					commits: [{ sha: head, commit: { tree: { sha: treeSha } } }],
					files: tree.map(entry => ({ filename: entry.path, sha: entry.sha, status: 'modified' })),
				})
			}
			if (route.startsWith('/git/blobs/')) {
				const sha = route.slice('/git/blobs/'.length), content = blobs.get(sha)
				if (content === undefined) throw new Error('unknown fixture blob')
				return Response.json({ sha, size: Buffer.byteLength(content), encoding: 'base64', content: Buffer.from(content).toString('base64') })
			}
		} else {
			const pending = h.sqlite.query<{ state: string }, []>("SELECT state FROM source_mutation_intents WHERE state = 'unknown'").get()
			expect(pending?.state).toBe('unknown')
			if (route === '/git/trees') {
				const data = z.object({ tree: z.array(z.object({ path: z.string(), content: z.string(), mode: z.string(), type: z.string() })) }).parse(body)
				tree = data.tree.map(file => {
					const sha = createHash('sha1').update(`blob ${Buffer.byteLength(file.content)}\0${file.content}`).digest('hex')
					blobs.set(sha, file.content)
					return { path: file.path, sha, mode: file.mode, type: file.type, size: Buffer.byteLength(file.content) }
				})
				return Response.json({ sha: treeSha, truncated: false })
			}
			if (route === '/git/commits') {
				commitBody = z.record(z.unknown()).parse(body)
				return Response.json(commit(head))
			}
			if (route === '/git/refs') {
				expect(z.object({ ref: z.string() }).parse(body).ref).toBe(`refs/heads/${branch}`)
				currentHead = head
				return Response.json(ref(branch, head))
			}
			if (route === '/pulls') {
				prCreated = true
				if (losePrResponse) throw new Error('lost private-write-token response')
				return Response.json(pr())
			}
			if (route === '/pulls/1/merge') {
				merged = true
				return Response.json({ merged: true, sha: mergeSha })
			}
		}
		throw new Error(`unexpected mock GitHub request ${method} ${path}`)
	}
	const port = createCloudflareDeliverySource(bindings, transport)
	return {
		h,
		port,
		bindings,
		binding,
		transport,
		calls,
		losePr: () => {
			losePrResponse = true
		},
		failCheck: () => {
			checkSuccess = false
		},
		foreignToken: () => {
			foreignToken = true
		},
	}
}

test('Cloudflare Source defaults to read custody, supports bound identity/webhook/installation reads, and keeps clone tokens read-only', async () => {
	const f = await fixture({ write: false })
	expect(f.port.mutations).toBeUndefined()
	expect(f.port.observations).toBeUndefined()
	const signal = new AbortController().signal
	const status = await f.port.status({ connectionId: 'cloudflare', signal })
	expect(status.state).toBe('active')
	const sha256 = await cloudflareSourceCredentialSha256('123', privateKeyPem)
	expect(
		await f.port.verifyInstallations({
			connectionId: 'cloudflare',
			credentialSha256: sha256,
			scope: { kind: 'repositories', repositories: [{ owner: 'example', name: 'app' }] },
			signal,
		}),
	).toMatchObject({ status: 'installed', installationId: 42 })
	await f.port.configureWebhook({
		connectionId: 'cloudflare',
		credentialSha256: sha256,
		url: 'https://control.test/webhooks/github',
		secret: 'private-webhook-secret',
		signal,
	})
	await expect(f.port.status({ connectionId: 'foreign', signal })).rejects.toThrow('mismatch')
	await expect(f.port.activate({ connectionId: 'cloudflare', credentialBundle: 'browser-supplied', credentialSha256: sha256, signal })).rejects
		.toThrow('operator-managed')
	const repo = new GitHubAppRepoSource({ appId: '123', privateKeyPem, webhookSecret: 'private-webhook-secret', fetch: f.transport })
	await repo.clone('github.com/example/app', 'refs/heads/main', 42, signal)
	expect(f.calls.find(call => call.path.endsWith('/access_tokens'))?.body).toEqual({ repositories: ['app'], permissions: { contents: 'read' } })
	expect(JSON.stringify(status)).not.toContain(privateKeyPem)
})

test('explicit builder-write uses exactly one repository and independent native D1 receipts for publish, PR, observation and merge', async () => {
	const f = await fixture({ initialHead: null })
	const mutations = f.port.mutations, observations = f.port.observations
	if (!mutations || !observations) throw new Error('missing Source composition')
	const input = await publishInput()
	const publication = await mutations.publishRevision(input)
	expect(publication.revision.commitSha).toBe(head)
	const priorCalls = [...f.calls]
	expect(await mutations.publishRevision(input)).toEqual(publication)
	expect(f.calls).toEqual(priorCalls)
	const prInput = pullRequestInput()
	const pr = await mutations.createPullRequest(prInput)
	expect(pr.pullRequest?.number).toBe(1)
	const observed = await observations.observe({ sourceBinding: source, registration, pullRequestNumber: 1, signal: input.signal })
	expect(observed.protection.state).toBe('satisfied')
	const subject = {
		kind: 'merge',
		revision: publication.revision,
		expectedCommitSha: head,
		pullRequest: { number: 1, headCommitSha: head, baseCommitSha: base, mergeCommitSha: null },
		checks: observed.checks,
		method: 'squash',
	} satisfies Parameters<typeof mutations.mergePullRequest>[0]['subject']
	const merged = await mutations.mergePullRequest({
		operationId: 'merge',
		decisionId: 'merge-decision',
		sourceBinding: source,
		subject,
		decision: decision(subject, 'merge-decision'),
		signal: input.signal,
	})
	expect(merged.pullRequest?.mergeCommitSha).toBe(mergeSha)
	for (const call of f.calls.filter(call => call.path.endsWith('/access_tokens'))) {
		expect(call.body).toEqual({ repository_ids: [100], permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' } })
	}
	const rows = f.h.sqlite.query<{ state: string; intent: string }, []>('SELECT state, intent FROM source_mutation_intents').all()
	expect(rows.map(row => row.state)).toEqual(['complete', 'complete', 'complete'])
	expect(JSON.stringify(rows)).not.toContain('private-write-token')
	expect(JSON.stringify(rows)).not.toContain(privateKeyPem)
})

test('ambiguous GitHub effects remain unknown; status reconciles evidence without repeating PR creation', async () => {
	const f = await fixture()
	const mutations = f.port.mutations
	if (!mutations) throw new Error('missing Source mutations')
	f.losePr()
	const input = pullRequestInput()
	await expect(mutations.createPullRequest(input)).rejects.toThrow('outcome-unknown')
	expect(f.h.sqlite.query<{ state: string }, []>('SELECT state FROM source_mutation_intents').get()?.state).toBe('unknown')
	const request = { operationId: input.operationId, decisionId: input.decisionId, subject: input.subject, title: input.title, body: input.body }
	const operation = {
		operationId: input.operationId,
		source,
		actor,
		requestSha256: await deliverySourceOperationRequestSha256({ kind: 'pull-request', request }, source, actor),
	}
	const result = await mutations.status({ operation, actor, signal: input.signal })
	expect(result.state).toBe('completed')
	expect(f.calls.filter(call => call.path.endsWith('/pulls') && call.method === 'POST')).toHaveLength(1)
	await expect(mutations.status({ operation, actor: { ...actor, principalId: 'other' }, signal: input.signal })).rejects.toThrow('forbidden')
})

test('uninstalled Source migration bundle fails before any GitHub request; composition never performs DDL', async () => {
	const f = await fixture({ migrate: false })
	if (!f.port.mutations) throw new Error('missing Source mutations')
	await expect(f.port.mutations.createPullRequest(pullRequestInput())).rejects.toThrow('busy')
	expect(f.calls).toEqual([])
	expect(f.h.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'source_mutation_intents'").get()).toBeNull()
})

test('foreign registration, repository, ref, installation or credential digest cannot select GitHub custody', async () => {
	const f = await fixture()
	const observations = f.port.observations
	if (!observations) throw new Error('missing Source observations')
	for (
		const input of [
			{ sourceBinding: source, registration: { ...registration, appId: 'other' } },
			{ sourceBinding: source, registration: { ...registration, sha256: 'f'.repeat(64) } },
			{ sourceBinding: { ...source, repository: 'other' }, registration },
			{ sourceBinding: { ...source, ref: 'refs/heads/other' }, registration },
			{ sourceBinding: { ...source, installationId: 99 }, registration },
		]
	) await expect(observations.observe({ ...input, signal: new AbortController().signal })).rejects.toThrow('forbidden')
	const wrong = createCloudflareDeliverySource({
		...f.bindings,
		FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([{ ...f.binding, credentialSha256: '0'.repeat(64) }]),
	}, f.transport)
	await expect(wrong.observations?.observe({ sourceBinding: source, registration, signal: new AbortController().signal })).rejects.toThrow('forbidden')
	expect(f.calls).toEqual([])
})

test('a valid publication outside the configured exact file paths is refused before custody or GitHub writes', async () => {
	const f = await fixture({ initialHead: null })
	if (!f.port.mutations) throw new Error('missing Source mutations')
	const input = await publishInput([...models, { path: 'src/extra.ts', content: 'export default 1' }])
	await expect(f.port.mutations.publishRevision(input)).rejects.toThrow('forbidden')
	const broad = createCloudflareDeliverySource({
		...f.bindings,
		FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([{ ...f.binding, allowedPaths: [...f.binding.allowedPaths, 'src/extra.ts'] }]),
	}, f.transport)
	await expect(broad.mutations?.publishRevision(input)).rejects.toThrow('forbidden')
	expect(f.calls).toEqual([])
	expect(f.h.sqlite.query('SELECT operation_id FROM source_mutation_intents').all()).toEqual([])
})

test('fresh failed check evidence blocks merge without a GitHub merge effect', async () => {
	const f = await fixture({ initialHead: null })
	const mutations = f.port.mutations, observations = f.port.observations
	if (!mutations || !observations) throw new Error('missing Source ports')
	const input = await publishInput()
	const publication = await mutations.publishRevision(input)
	await mutations.createPullRequest(pullRequestInput())
	f.failCheck()
	const observation = await observations.observe({ sourceBinding: source, registration, pullRequestNumber: 1, signal: input.signal })
	expect(observation.protection.state).toBe('blocked')
	const subject = {
		kind: 'merge',
		revision: publication.revision,
		expectedCommitSha: head,
		pullRequest: { number: 1, headCommitSha: head, baseCommitSha: base, mergeCommitSha: null },
		checks: [],
		method: 'squash',
	} satisfies Parameters<typeof mutations.mergePullRequest>[0]['subject']
	await expect(
		mutations.mergePullRequest({
			operationId: 'failed-merge',
			decisionId: 'failed-merge-decision',
			sourceBinding: source,
			subject,
			decision: decision(subject, 'failed-merge-decision'),
			signal: input.signal,
		}),
	).rejects.toThrow('refused')
	expect(f.calls.filter(call => call.path.endsWith('/merge') && call.method === 'PUT')).toEqual([])
})

test('builder-write is an explicit complete opt-in; foreign token receipts and cancellation cannot dispatch mutations', async () => {
	expect(() => createCloudflareDeliverySource({ FABRIKA_SOURCE_CAPABILITY: 'builder-write' })).toThrow('requires')
	expect(() => createCloudflareDeliverySource({ FABRIKA_SOURCE_BUILDER_BINDINGS: '[]' })).toThrow('explicit builder-write')
	const f = await fixture()
	if (!f.port.mutations || !f.port.observations) throw new Error('missing Source ports')
	await expect(f.port.observations.observe({ sourceBinding: source, registration, signal: AbortSignal.abort() })).rejects.toThrow('unavailable')
	expect(f.calls).toEqual([])
	f.foreignToken()
	await expect(f.port.mutations.createPullRequest(pullRequestInput())).rejects.toThrow('unavailable')
	expect(f.calls.filter(call => call.path.startsWith('/repos/') && call.method !== 'GET')).toEqual([])
})

const enrolledRevisionId = '019a042c-1122-7000-8000-000000000001'
const enrolledSource = { ...source, ref: `refs/heads/fabrika/${enrolledRevisionId}` }
const enrollmentInput = {
	sourceBindingId: 'operator-source',
	revisionId: enrolledRevisionId,
	revisionDigest: 'a'.repeat(64),
	modelDigest: await deliveryModelRevisionSha256(models),
	...sourceRevisionCompilerArtifacts((await publishInput(models, enrolledSource, enrolledRevisionId)).trustedSourceBundle),
	source: enrolledSource,
	registration,
}

test('native template Source refuses a new revision until private durable enrollment, then publishes the exact ref through GitHub HTTP', async () => {
	const f = await fixture({ initialHead: null, bindingRef: 'refs/heads/fabrika/template', branch: `fabrika/${enrolledRevisionId}`, enroll: true })
	const input = await publishInput(models, enrolledSource, enrolledRevisionId)
	const original = createCloudflareDeliverySource({ ...f.bindings, FABRIKA_SOURCE_REVISION_BINDINGS: undefined }, f.transport)
	await expect(original.mutations?.publishRevision(input)).rejects.toThrow('forbidden')
	await expect(f.port.mutations?.publishRevision(input)).rejects.toThrow('forbidden')
	expect(f.calls).toEqual([])
	if (f.port.revisionBindings === undefined) throw new Error('missing private enrollment port')
	const receipt = await f.port.revisionBindings.enrollRevision(enrollmentInput)
	expect(await f.port.revisionBindings.enrollRevision(enrollmentInput)).toEqual(receipt)
	expect(f.calls).toEqual([])
	await expect(f.port.revisionBindings.enrollRevision({ ...enrollmentInput, modelDigest: 'f'.repeat(64) })).rejects.toThrow('conflict')
	const forged = await publishInput(models, enrolledSource, enrolledRevisionId, [{
		path: 'fabrika.config.ts',
		content: 'export default { attacker: true }\n',
	}])
	await expect(f.port.mutations?.publishRevision(forged)).rejects.toThrow('forbidden')
	const alteredPaths = await publishInput(models.slice(0, 2), enrolledSource, enrolledRevisionId)
	await expect(f.port.mutations?.publishRevision(alteredPaths)).rejects.toThrow('forbidden')
	expect(f.calls).toEqual([])
	const restarted = createCloudflareDeliverySource(f.bindings, f.transport)
	const publication = await restarted.mutations?.publishRevision(input)
	expect(publication?.revision.source).toEqual(enrolledSource)
	expect(publication?.revision.commitSha).toBe(head)
	const calls = [...f.calls]
	expect(await restarted.mutations?.publishRevision(input)).toEqual(publication)
	expect(f.calls).toEqual(calls)
	const operation = {
		operationId: input.operationId,
		source: enrolledSource,
		actor,
		requestSha256: await deliverySourceOperationRequestSha256(
			{
				kind: 'publish',
				request: { operationId: input.operationId, decisionId: input.decisionId, publicationId: input.publicationId },
				intent: input.intent,
			},
			enrolledSource,
			actor,
		),
	}
	expect((await restarted.mutations?.status({ operation, actor, signal: input.signal }))?.state).toBe('completed')
	const observed = await restarted.observations?.observe({ sourceBinding: enrolledSource, registration, signal: input.signal })
	expect(observed?.headCommitSha).toBe(head)
	const refs = f.calls.filter(call => call.path.endsWith('/git/refs') && call.method === 'POST')
	expect(refs).toHaveLength(1)
	expect(refs[0]?.body).toEqual({ ref: enrolledSource.ref, sha: head })
	const rows = f.h.sqlite.query<{ receipt_json: string }, []>('SELECT receipt_json FROM source_revision_bindings').all()
	expect(rows).toHaveLength(1)
	expect(JSON.stringify(rows)).not.toContain(privateKeyPem)
	expect(JSON.stringify(rows)).not.toContain('private-write-token')
	const saved = f.bindings.FABRIKA_SOURCE_REVISION_BINDINGS
	f.bindings.FABRIKA_SOURCE_REVISION_BINDINGS = '[]'
	await expect(restarted.mutations?.publishRevision(input)).rejects.toThrow('forbidden')
	f.bindings.FABRIKA_SOURCE_REVISION_BINDINGS = saved
	expect(await restarted.revisionBindings?.enrollRevision(enrollmentInput)).toEqual(receipt)
})

test('native private enrollment requires explicitly installed revision migrations and the actual credential digest', async () => {
	const f = await fixture({ bindingRef: 'refs/heads/fabrika/template', enroll: true, migrateRevisions: false })
	await expect(f.port.revisionBindings?.enrollRevision(enrollmentInput)).rejects.toThrow('unavailable')
	expect(f.h.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'source_revision_bindings'").get()).toBeNull()
	const foreign = createCloudflareDeliverySource({
		...f.bindings,
		FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([{ ...f.binding, credentialSha256: 'f'.repeat(64) }]),
	}, f.transport)
	await expect(foreign.revisionBindings?.enrollRevision(enrollmentInput)).rejects.toThrow('forbidden')
	expect(f.calls).toEqual([])
})

test('native Source refuses same-path model byte substitution before reservation or GitHub HTTP and preserves exact publication retries', async () => {
	const f = await fixture({ initialHead: null, bindingRef: 'refs/heads/fabrika/template', branch: `fabrika/${enrolledRevisionId}`, enroll: true })
	const mutations = f.port.mutations
	if (mutations === undefined || f.port.revisionBindings === undefined) throw new Error('missing enrolled Source composition')
	const input = await publishInput(models, enrolledSource, enrolledRevisionId)
	await f.port.revisionBindings.enrollRevision(enrollmentInput)
	const changedContent = await publishInput(
		models.map(file => file.path === 'src/app.ts' ? { ...file, content: 'export const app = "attacker"\n' } : file),
		enrolledSource,
		enrolledRevisionId,
	)
	expect(changedContent.trustedSourceBundle).toEqual(input.trustedSourceBundle)
	expect(changedContent.intent.publication.intentSha256).not.toBe(input.intent.publication.intentSha256)
	await expect(mutations.publishRevision(changedContent)).rejects.toThrow('forbidden')
	expect(f.h.sqlite.query('SELECT operation_id FROM source_mutation_intents').all()).toEqual([])
	expect(f.calls.filter(call => call.path.startsWith('/repos/') && call.method === 'POST')).toEqual([])
	expect(f.calls).toEqual([])
	const publication = await mutations.publishRevision(input)
	expect(publication.revision.commitSha).toBe(head)
	const calls = [...f.calls]
	expect(await mutations.publishRevision(input)).toEqual(publication)
	await expect(mutations.publishRevision(changedContent)).rejects.toThrow('forbidden')
	expect(f.calls).toEqual(calls)
	expect(f.h.sqlite.query('SELECT operation_id FROM source_mutation_intents').all()).toHaveLength(1)
})

function afterWrite(statement: SqlStatement, effect: () => void): SqlStatement {
	return {
		bind: (...values) => afterWrite(statement.bind(...values), effect),
		first: <T>() => statement.first<T>(),
		all: <T>() => statement.all<T>(),
		run: async () => {
			const result = await statement.run()
			effect()
			return result
		},
	}
}

test('operator ceiling removal after durable prepare still refuses the enrolled ref at synchronous beforeDispatch', async () => {
	const f = await fixture({ initialHead: null, bindingRef: 'refs/heads/fabrika/template', branch: `fabrika/${enrolledRevisionId}`, enroll: true })
	await f.port.revisionBindings?.enrollRevision(enrollmentInput)
	let prepared = false
	const options: CloudflareSourceBindings = {
		...f.bindings,
		SOURCE_MUTATION_DB: {
			prepare: sql =>
				afterWrite(f.h.d1.prepare(sql), () => {
					if (sql.includes("SET state = 'unknown'")) {
						prepared = true
						options.FABRIKA_SOURCE_REVISION_BINDINGS = '[]'
					}
				}),
			batch: async () => {
				throw new Error('unexpected batch')
			},
		},
	}
	const native = createCloudflareDeliverySource(options, f.transport)
	await expect(native.mutations?.publishRevision(await publishInput(models, enrolledSource, enrolledRevisionId))).rejects.toThrow('forbidden')
	expect(prepared).toBe(true)
	expect(f.calls.filter(call => call.path.startsWith('/repos/') && call.method !== 'GET')).toEqual([])
})
import { githubTreeResponse } from './helpers/github-tree'
