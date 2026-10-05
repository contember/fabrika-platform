import { deliveryModelRevisionSha256, deliveryPublicationIntentSha256, deliveryTrustedSourceBundleSha256 } from '@fabrika/control-contract'
import type { DeliveryDeploySubjectDto } from '@fabrika/control-contract'
import { GitHubAppClient } from '@fabrika/github-app'
import { serializeZeropsSourceCredentialBundleV2, sha256ZeropsSourceCredentialBundleV2, zeropsSourceCredentialEnvV2 } from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { GitHubConnection, mintSourceBuilderRepositoryClient } from '../github-connection'
import { GitHubMetadataClient } from '../github-metadata'
import type { GitHubMetadataFetch } from '../github-metadata'
import type { SourcePublishRequest } from '../mutation-codecs'
import { createSourcePublishedArtifactKernel, createSourcePublishedArtifactPort, createSourcePublishedRepositoryFiles } from '../published-artifact'
import { attachSourcePublishedArtifacts, HttpSourcePublishedArtifactClient } from '../published-artifact-transport'
import { SOURCE_REVISION_BINDING_MIGRATIONS, sourceRevisionCompilerArtifacts, SqlSourceRevisionBindings } from '../revision-binding'
import { dispatchHarness, publication } from './source-mutations.test'

async function fixture(native = false) {
	const original = await publication(), revisionId = '019a042c-1122-7000-8000-000000000008'
	const source = { ...original.sourceBinding, ref: `refs/heads/fabrika/${revisionId}` }
	let bundle = { ...original.trustedSourceBundle, bundleId: revisionId, source }
	bundle = { ...bundle, sha256: await deliveryTrustedSourceBundleSha256(bundle) }
	let intent = { ...original.intent, publication: { ...original.intent.publication, revisionId, source, trustedConfigSha256: bundle.sha256 } }
	intent = { ...intent, publication: { ...intent.publication, intentSha256: await deliveryPublicationIntentSha256(intent) } }
	const input: SourcePublishRequest = {
		...original,
		sourceBinding: source,
		intent,
		trustedSourceBundle: bundle,
		decision: { ...original.decision, subject: { kind: 'publish', publication: intent.publication } },
	}
	const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
	const credentialBundle = serializeZeropsSourceCredentialBundleV2({
		version: 2,
		connectionId: 'connection',
		githubAppId: '123',
		capability: 'builder-write',
		privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
	})
	const h = await dispatchHarness('publish', intent.commit.author.timestamp, input, await sha256ZeropsSourceCredentialBundleV2(credentialBundle))
	const receipt = await h.owner.publishRevision(input, h.signal.signal)
	for (const migration of SOURCE_REVISION_BINDING_MIGRATIONS) for (const sql of migration.statements) await h.db.prepare(sql).run()
	let enabled = true
	const revisions = new SqlSourceRevisionBindings({
		db: h.db,
		provider: 'zerops',
		ceilings: () =>
			enabled ? [{ sourceBindingId: 'source-binding', provider: 'zerops', binding: { ...h.builderBinding, ref: 'refs/heads/fabrika/template' } }] : [],
	})
	await revisions.enrollRevision({
		sourceBindingId: 'source-binding',
		revisionId,
		revisionDigest: 'd'.repeat(64),
		source,
		registration: input.intent.publication.registration,
		modelDigest: await deliveryModelRevisionSha256(input.intent.modelFiles),
		...sourceRevisionCompilerArtifacts(bundle),
	})
	h.setMergedBase()
	const subject: DeliveryDeploySubjectDto = {
		kind: 'deploy',
		revision: receipt.revision,
		expectedCommitSha: 'c'.repeat(40),
		trigger: 'manual',
		ref: 'refs/heads/main',
		pullRequest: { number: 1, baseCommitSha: 'a'.repeat(40), headCommitSha: 'b'.repeat(40), mergeCommitSha: 'c'.repeat(40) },
	}
	const request = { publicationOperationId: input.operationId, sourceBindingId: 'source-binding', revisionId, subject }
	let drift = false, changeBase = false, reads = 0
	const permissions = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
	const github = await GitHubConnection.create({
		credentialSlotsV2: [{ name: await zeropsSourceCredentialEnvV2('connection'), credentialBundle }],
		createClient: input =>
			GitHubAppClient.create({
				...input,
				fetch: async (url, init) => {
					const parsed = new URL(String(url))
					expect(parsed.origin).toBe('https://api.github.com')
					if (parsed.pathname === '/app' || parsed.pathname === '/apps/source') {
						return Response.json({
							id: 123,
							slug: 'source',
							html_url: 'https://github.com/apps/source',
							public: false,
							owner: { login: 'example', type: 'Organization' },
							permissions,
							events: ['push'],
						})
					}
					if (parsed.pathname === '/repos/example/app/installation') {
						return Response.json({
							id: 42,
							app_id: 123,
							permissions,
							target_type: 'Organization',
							account: { login: 'example', type: 'Organization' },
							repository_selection: 'selected',
						})
					}
					if (parsed.pathname === '/app/installations/42/access_tokens') {
						expect(init?.method).toBe('POST')
						expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
						const readOnly = init?.body === JSON.stringify({ repositories: ['app'], permissions: { contents: 'read' } })
						if (!readOnly) expect(init?.body).toBe(JSON.stringify({ repository_ids: [100], permissions }))
						return Response.json({
							token: readOnly ? 'real-read-token' : 'real-builder-token',
							expires_at: new Date(Date.now() + 3600_000).toISOString(),
							permissions: readOnly ? { contents: 'read' } : permissions,
							repositories: [{ id: 100, name: 'app', full_name: 'example/app', owner: { login: 'example' } }],
						})
					}
					expect(init?.method).toBe('GET')
					expect(new Headers(init?.headers).get('authorization')).toBe('Bearer real-builder-token')
					return h.repositoryFetch(url, init)
				},
			}),
	})
	const fileFetch: GitHubMetadataFetch = async (url, init) => {
		const parsed = new URL(String(url))
		expect(parsed.origin).toBe('https://api.github.com')
		expect(parsed.searchParams.get('ref')).toBe(subject.expectedCommitSha)
		expect(new Headers(init?.headers).get('authorization')).toBe('Bearer real-read-token')
		expect(init?.method ?? 'GET').toBe('GET')
		const path = decodeURIComponent(parsed.pathname.split('/contents/')[1] ?? '')
		const expected = [...input.intent.modelFiles, ...bundle.compiledFiles].find(file => file.path === path)
		if (!expected) throw new Error('Caller selected an unenrolled path')
		reads++
		if (changeBase) h.setCurrentBase('f'.repeat(40))
		return new Response(drift ? 'changed merged bytes' : expected.content)
	}
	const port = native
		? createSourcePublishedArtifactPort({ store: h.store, database: h.db, revisions, github, metadata: new GitHubMetadataClient({ fetch: fileFetch }) })
		: createSourcePublishedArtifactKernel({
			store: h.store,
			database: h.db,
			revisions,
			repositoryClient: (binding, signal) => mintSourceBuilderRepositoryClient(github, binding, signal),
			repositoryFiles: createSourcePublishedRepositoryFiles({
				resolveGitHubClient: async () => {
					const snapshot = github.snapshotV2('connection')
					if (!snapshot) throw new Error('Fixture private credential unavailable')
					return snapshot.client
				},
				fetch: fileFetch,
			}),
		})
	const key = 'published-read-key-'.repeat(3)
	const service = attachSourcePublishedArtifacts({ fetch: async () => new Response(null, { status: 404 }) }, {
		port,
		readKey: key,
		otherPrivateKeys: ['other-source-key-'.repeat(3)],
	})
	const client = new HttpSourcePublishedArtifactClient({
		baseUrl: 'http://source',
		readKey: key,
		fetch: (input, init) => service.fetch(new Request(input, init)),
	})
	return {
		h,
		client,
		request,
		files: [...input.intent.modelFiles, ...bundle.compiledFiles],
		counts: () => ({ reads, writes: h.writes.length }),
		driftFiles() {
			drift = true
		},
		driftBase() {
			changeBase = true
		},
		disable() {
			enabled = false
		},
	}
}

for (const native of [false, true]) {
	test(`published custody ${native ? 'native' : 'portable'} reader uses real App custody and completed Source publication at the observed merged commit`, async () => {
		const h = await fixture(native), before = h.counts().writes
		const receipt = await h.client.readPublishedArtifact(h.request, h.h.signal.signal)
		expect(receipt.commitSha).toBe(h.request.subject.expectedCommitSha)
		expect(receipt.files).toEqual(h.files)
		expect(receipt.observation.currentBaseCommitSha).toBe(receipt.commitSha)
		expect(h.counts()).toEqual({ reads: 2, writes: before })
	})
}

test('published custody reader refuses changed merged files, a concurrent base change and removed live enrollment ceilings', async () => {
	for (const fault of ['files', 'base', 'ceiling']) {
		const h = await fixture(), before = h.counts().writes
		if (fault === 'files') h.driftFiles()
		if (fault === 'base') h.driftBase()
		if (fault === 'ceiling') h.disable()
		await expect(h.client.readPublishedArtifact(h.request, h.h.signal.signal)).rejects.toThrow()
		expect(h.counts().writes).toBe(before)
	}
})

test('published custody reader cannot select caller paths, a foreign revision or an unpublished proposal commit', async () => {
	const h = await fixture()
	const untrusted = { ...h.request, paths: ['private.ts'] }
	await expect(h.client.readPublishedArtifact(untrusted, h.h.signal.signal)).rejects.toThrow()
	await expect(h.client.readPublishedArtifact({ ...h.request, revisionId: 'foreign' }, h.h.signal.signal)).rejects.toThrow()
	await expect(
		h.client.readPublishedArtifact({ ...h.request, subject: { ...h.request.subject, expectedCommitSha: 'b'.repeat(40) } }, h.h.signal.signal),
	).rejects.toThrow()
	expect(h.counts().reads).toBe(0)
})
