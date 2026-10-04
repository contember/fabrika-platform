import { describe, expect, test } from 'bun:test'
import type { DeliverySourceCompilerPort, SourceObservationPort } from '../../../control/src/source-connection-port'
import {
	assertDeliveryPublicationDecision,
	assertDeliveryPublicationIntent,
	assertDeliveryPublishedRevision,
	assertDeliverySourceDecisionBinding,
	assertDeliverySourceOperationStatus,
	defaultDeliveryAutomationRules,
	deliveryModelRevisionSha256,
	deliveryPublicationIntentSha256,
	deliverySourceOperationRequestSha256,
	deliveryTrustedSourceBundleSha256,
	evaluateDeliveryAutomation,
	parseCreateDeliveryPublicationRequest,
	parseDeliveryAutomationSubject,
	parseDeliveryPublication,
	parseDeliveryPublicationIntent,
	parseDeliverySourceBinding,
	parseDeliverySourceOperationStatus,
	parseDeliveryTrustedSourceBundle,
	parsePublishDeliveryRevisionRequest,
	resolveDeliveryPolicy,
} from '../index'
import type {
	DeliveryCloudflareSourceBindingDto,
	DeliveryDelegatedActorDto,
	DeliveryModelFileChangeDto,
	DeliveryPublicationIntentDto,
	DeliveryPublishedRevisionDto,
	DeliveryPullRequestSubjectDto,
	DeliverySourceOperationIdentityDto,
	DeliverySourceOperationStatusDto,
	DeliveryTrustedSourceBundleDto,
	DeliveryZeropsSourceBindingDto,
	PlatformDeliveryPolicyDto,
} from '../index'

const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const MERGED = 'c'.repeat(40)
const actor: DeliveryDelegatedActorDto = { principalId: 'owner', actorId: 'builder', delegationId: 'iam-delegation' }
const source: DeliveryZeropsSourceBindingDto = {
	provider: 'zerops',
	connectionId: 'source-1',
	installationId: 7,
	owner: 'example',
	repository: 'app',
	ref: 'refs/heads/builder/revision-1',
	baseRef: 'refs/heads/main',
}
const registration = { appId: 'app', env: 'stage', provider: 'zerops', sha256: 'd'.repeat(64) }
const platform: PlatformDeliveryPolicyDto = {
	version: 1,
	revision: 1,
	organization: 'example',
	rules: defaultDeliveryAutomationRules(),
	updatedAt: 10,
	updatedBy: 'admin',
}

async function publicationFixture() {
	const bundleInput: DeliveryTrustedSourceBundleDto = {
		version: 1,
		bundleId: 'bundle-1',
		source,
		registration,
		modelPaths: ['src/app.ts'],
		compiledFiles: [{ path: 'fabrika.config.ts', content: 'export default trustedConfig' }],
		sha256: '0'.repeat(64),
	}
	const bundle = { ...bundleInput, sha256: await deliveryTrustedSourceBundleSha256(bundleInput) }
	const input: DeliveryPublicationIntentDto = {
		publication: {
			publicationId: 'publication-1',
			revisionId: 'revision-1',
			source,
			registration,
			expectedBaseCommitSha: BASE,
			expectedHeadCommitSha: null,
			trustedConfigSha256: bundle.sha256,
			intentSha256: '0'.repeat(64),
		},
		modelFiles: [{ path: 'src/app.ts', content: 'export const app = 1' }],
		commit: {
			message: 'Update app',
			author: { name: 'Builder', email: 'builder@example.test', timestamp: 100 },
			committer: { name: 'Delivery', email: 'delivery@example.test', timestamp: 100 },
		},
	}
	const intent = { ...input, publication: { ...input.publication, intentSha256: await deliveryPublicationIntentSha256(input) } }
	const request = { operationId: 'operation-1', decisionId: 'decision-publish', publicationId: 'publication-1' }
	const receipt: DeliveryPublishedRevisionDto = {
		...request,
		actor,
		intentSha256: intent.publication.intentSha256,
		trustedConfigSha256: bundle.sha256,
		parentCommitSha: BASE,
		revision: { revisionId: 'revision-1', source, registration, baseCommitSha: BASE, commitSha: HEAD },
	}
	return { intent, bundle, request, receipt }
}

describe('hosted publication and merge chain', () => {
	test('PR-only permits bounded publication before a commit exists, followed by an exact PR decision', async () => {
		const { intent, bundle, request, receipt } = await publicationFixture()
		const subject = parseDeliveryAutomationSubject({ kind: 'publish', publication: intent.publication })
		const policy = resolveDeliveryPolicy(platform, 'app')
		const decision = evaluateDeliveryAutomation({ decisionId: request.decisionId, policy, subject, actor, now: 30, expiresAt: 100 })
		expect(decision.outcome).toBe('allowed')
		expect(Object.hasOwn(subject, 'expectedCommitSha')).toBe(false)
		assertDeliverySourceDecisionBinding(source, decision, request.decisionId)
		assertDeliveryPublicationDecision(request, intent, source, decision)
		expect(() =>
			assertDeliveryPublicationDecision(
				request,
				{
					...intent,
					publication: { ...intent.publication, intentSha256: 'e'.repeat(64) },
				},
				source,
				decision,
			)
		).toThrow('intent mismatch')
		await assertDeliveryPublicationIntent(intent, bundle)
		const published = assertDeliveryPublishedRevision(request, intent, actor, receipt)
		const pr: DeliveryPullRequestSubjectDto = { kind: 'pull-request', revision: published.revision, expectedCommitSha: published.revision.commitSha }
		expect(evaluateDeliveryAutomation({ decisionId: 'decision-pr', policy, subject: pr, actor, now: 31, expiresAt: 100 }).outcome).toBe('allowed')
		expect(policy.rules.merge.enabled).toBe(false)
		expect(parsePublishDeliveryRevisionRequest(request)).toEqual(request)
		expect(() => parsePublishDeliveryRevisionRequest({ ...request, allowedPaths: ['fabrika.config.ts'] })).toThrow()
	})

	test('enabled environment never allows a hosted unmerged head; independent human merge can deploy', async () => {
		const { receipt } = await publicationFixture()
		const policy = resolveDeliveryPolicy({
			...platform,
			rules: { ...platform.rules, deployments: { stage: { enabled: true, approvalRequired: false } } },
		}, 'app')
		const unmerged = {
			kind: 'deploy',
			revision: receipt.revision,
			expectedCommitSha: HEAD,
			trigger: 'manual',
			ref: 'refs/heads/main',
			pullRequest: null,
		}
		expect(() => parseDeliveryAutomationSubject(unmerged)).toThrow()
		expect(() =>
			evaluateDeliveryAutomation({
				decisionId: 'decision-deploy',
				policy,
				subject: parseDeliveryAutomationSubject(unmerged),
				actor,
				now: 31,
				expiresAt: 100,
			})
		)
			.toThrow()
		const subject = parseDeliveryAutomationSubject({
			...unmerged,
			expectedCommitSha: MERGED,
			pullRequest: { number: 42, baseCommitSha: BASE, headCommitSha: HEAD, mergeCommitSha: MERGED },
		})
		expect(policy.rules.merge.enabled).toBe(false)
		expect(evaluateDeliveryAutomation({ decisionId: 'decision-deploy', policy, subject, actor, now: 31, expiresAt: 100 }).outcome).toBe('allowed')
	})

	test('Cloudflare installation-only identity roundtrips without a synthetic connection row', async () => {
		const cf: DeliveryCloudflareSourceBindingDto = {
			provider: 'cloudflare',
			installationId: 7,
			owner: 'example',
			repository: 'app',
			ref: source.ref,
			baseRef: source.baseRef,
		}
		expect(parseDeliverySourceBinding(cf)).toEqual(cf)
		expect(Object.hasOwn(parseDeliverySourceBinding(cf), 'connectionId')).toBe(false)
		expect(() => parseDeliverySourceBinding({ ...cf, connectionId: 'invented' })).toThrow()
		expect(() => parseDeliverySourceBinding({ ...cf, provider: 'zerops' })).toThrow()
		const { intent } = await publicationFixture()
		const publication = { ...intent.publication, source: cf, registration: { ...registration, provider: 'cloudflare' } }
		expect(parseDeliveryAutomationSubject({ kind: 'publish', publication })).toEqual({ kind: 'publish', publication })
		expect(() => parseDeliveryAutomationSubject({ kind: 'publish', publication: { ...publication, registration } })).toThrow('provider mismatch')
	})
})

describe('publication integrity and custody recovery', () => {
	test('digests bind exact files, stable metadata and trusted compiled configuration', async () => {
		const { intent, bundle } = await publicationFixture()
		await assertDeliveryPublicationIntent(intent, bundle)
		await expect(assertDeliveryPublicationIntent({ ...intent, modelFiles: [{ path: 'src/app.ts', content: 'changed' }] }, bundle)).rejects.toThrow(
			'intent digest',
		)
		await expect(
			assertDeliveryPublicationIntent({ ...intent, commit: { ...intent.commit, committer: { ...intent.commit.committer, timestamp: 101 } } }, bundle),
		)
			.rejects.toThrow('intent digest')
		await expect(assertDeliveryPublicationIntent(intent, { ...bundle, compiledFiles: [{ path: 'fabrika.config.ts', content: 'tampered' }] })).rejects
			.toThrow('config digest')
		const deniedInput = { ...intent, modelFiles: [{ path: 'package.json', content: 'untrusted' }] }
		const denied = { ...deniedInput, publication: { ...deniedInput.publication, intentSha256: await deliveryPublicationIntentSha256(deniedInput) } }
		await expect(assertDeliveryPublicationIntent(denied, bundle)).rejects.toThrow('not authorized')
		expect(() => parseDeliveryTrustedSourceBundle({ ...bundle, modelPaths: ['fabrika.config.ts'] })).toThrow('overlaps')
		expect(() => parseDeliveryPublicationIntent({ ...intent, modelFiles: [{ path: '../config.ts', content: 'bad' }] })).toThrow('unsafe')
		expect(() => parseDeliveryPublicationIntent({ ...intent, modelFiles: [{ path: '.git/config', content: 'bad' }] })).toThrow('unsafe')
	})

	test('publication receipt matches digest, source, operation, actor, registration and expected parent', async () => {
		const { intent, request, receipt } = await publicationFixture()
		expect(assertDeliveryPublishedRevision(request, intent, actor, receipt)).toEqual(receipt)
		for (
			const value of [
				{ ...receipt, operationId: 'another-operation' },
				{ ...receipt, actor: { ...actor, delegationId: 'another-delegation' } },
				{ ...receipt, intentSha256: 'e'.repeat(64) },
				{ ...receipt, trustedConfigSha256: 'e'.repeat(64) },
				{ ...receipt, revision: { ...receipt.revision, source: { ...source, installationId: 8 } } },
				{ ...receipt, revision: { ...receipt.revision, registration: { ...registration, sha256: 'e'.repeat(64) } } },
				{ ...receipt, parentCommitSha: HEAD },
			]
		) expect(() => assertDeliveryPublishedRevision(request, intent, actor, value)).toThrow()
	})

	test('response-loss recovery returns the original bound receipt and refuses retargeted status', async () => {
		const { intent, request, receipt } = await publicationFixture()
		const operation = { kind: 'publish', request, intent }
		const requestSha256 = await deliverySourceOperationRequestSha256({ kind: 'publish', request, intent }, source, actor)
		const identity: DeliverySourceOperationIdentityDto = { operationId: request.operationId, source, actor, requestSha256 }
		const completed: DeliverySourceOperationStatusDto = { ...identity, state: 'completed', operation: 'publish', result: receipt }
		expect(assertDeliverySourceOperationStatus(identity, completed)).toEqual(completed)
		expect(parseDeliverySourceOperationStatus({ ...identity, state: 'indeterminate' })).toEqual({ ...identity, state: 'indeterminate' })
		expect(() =>
			parseDeliverySourceOperationStatus({
				...identity,
				state: 'completed',
				operation: 'merge',
				result: {
					operationId: request.operationId,
					revisionId: receipt.revision.revisionId,
					pullRequest: { number: 42, baseCommitSha: BASE, headCommitSha: HEAD, mergeCommitSha: null },
				},
			})
		).toThrow('merge state mismatch')
		for (
			const value of [
				{ ...completed, operationId: 'different' },
				{ ...completed, requestSha256: 'e'.repeat(64) },
				{ ...completed, source: { ...source, installationId: 8 } },
			]
		) expect(() => assertDeliverySourceOperationStatus(identity, value)).toThrow()
		expect(
			await deliverySourceOperationRequestSha256({ kind: 'publish', request: { ...operation.request, operationId: 'other' }, intent }, source, actor),
		)
			.not.toBe(requestSha256)
	})
})

describe('publication creation ingress', () => {
	const request = {
		operationId: 'create-1',
		sourceBindingId: 'registered-source',
		revisionId: 'revision-1',
		revisionDigest: 'f'.repeat(64),
		modelFiles: [{ path: 'src/app.ts', content: 'export const app = 1' }],
		commitMessage: 'Update application',
	}

	test('only model changes and asserted revision identity enter public creation', () => {
		expect(parseCreateDeliveryPublicationRequest(request)).toEqual(request)
		for (
			const extra of [
				{ source },
				{ registration },
				{ actor },
				{ reviewerPrincipalId: 'admin' },
				{ compiledFiles: [] },
				{ modelPaths: ['fabrika.config.ts'] },
				{ trustedSourceBundle: {} },
				{ commit: { author: actor } },
				{ checks: [] },
				{ protection: { state: 'satisfied' } },
			]
		) expect(() => parseCreateDeliveryPublicationRequest({ ...request, ...extra })).toThrow()
		expect(() => parseCreateDeliveryPublicationRequest({ ...request, modelFiles: [{ path: 'src/app.ts', content: '', mode: 'executable' }] })).toThrow()
		for (const revisionDigest of ['', 'f'.repeat(63), 'F'.repeat(64), 'g'.repeat(64)]) {
			expect(() => parseCreateDeliveryPublicationRequest({ ...request, revisionDigest })).toThrow()
		}
	})

	test('model digest binds canonical input without replacing the plan-and-files revision identity', async () => {
		const modelFiles = [{ path: 'z.ts', content: null }, { path: 'a.ts', content: '😀' }]
		const parsed = parseCreateDeliveryPublicationRequest({ ...request, modelFiles })
		const digest = await deliveryModelRevisionSha256(modelFiles)
		expect(await deliveryModelRevisionSha256([...modelFiles].reverse())).toBe(digest)
		expect(await deliveryModelRevisionSha256([{ path: 'a.ts', content: '😀' }])).not.toBe(digest)
		expect(parsed.revisionDigest).toBe(request.revisionDigest)
		expect(parsed.revisionDigest).not.toBe(digest)
		const { intent } = await publicationFixture()
		expect(parseDeliveryPublication({ operationId: request.operationId, revisionDigest: request.revisionDigest, publication: intent.publication }))
			.toEqual({ operationId: request.operationId, revisionDigest: request.revisionDigest, publication: intent.publication })
		expect(() =>
			parseDeliveryPublication({ operationId: request.operationId, revisionDigest: request.revisionDigest, publication: intent.publication, actor })
		)
			.toThrow()
	})

	test('compiler and observation ports carry resolved identities without credential or actor input', async () => {
		const input = parseCreateDeliveryPublicationRequest(request)
		const signal = new AbortController().signal
		let compiledRevision: string | undefined
		const compiler: DeliverySourceCompilerPort = {
			compile: async (resolved) => {
				compiledRevision = resolved.revisionDigest
				expect(resolved.source).toEqual(source)
				expect(resolved.registration).toEqual(registration)
				expect(resolved.signal).toBe(signal)
				return { modelPaths: ['src/app.ts'], compiledFiles: [{ path: 'fabrika.config.ts', content: 'trusted' }] }
			},
		}
		const compiled = await compiler.compile({
			sourceBindingId: input.sourceBindingId,
			source,
			registration,
			revisionId: input.revisionId,
			revisionDigest: input.revisionDigest,
			modelFiles: input.modelFiles,
			signal,
		})
		expect(compiledRevision).toBe(request.revisionDigest)
		expect(compiled.modelPaths).toEqual(['src/app.ts'])
		const observations: SourceObservationPort = {
			observe: async (resolved) => ({
				source: resolved.sourceBinding,
				registration: resolved.registration,
				observedAt: 100,
				baseCommitSha: BASE,
				headCommitSha: null,
				checks: [],
				requiredChecks: [],
				pullRequest: null,
				protection: { baseCommitSha: BASE, headCommitSha: null, state: 'unknown' },
			}),
		}
		expect((await observations.observe({ sourceBinding: source, registration, signal })).protection.state).toBe('unknown')
	})
})

describe('publication path and UTF-8 budgets', () => {
	test.each(['.github', '.GitHub', '.github/workflows', '.GitHub/Workflows/ci.yml'])(
		'protected workflow parent or path %s cannot be written, deleted, allowlisted or compiled',
		async (path) => {
			const { intent, bundle } = await publicationFixture()
			for (const content of ['replacement', null]) {
				const modelFiles = [{ path, content }]
				expect(() =>
					parseCreateDeliveryPublicationRequest({
						operationId: 'create-1',
						sourceBindingId: 'registered-source',
						revisionId: intent.publication.revisionId,
						revisionDigest: 'f'.repeat(64),
						modelFiles,
						commitMessage: 'Update application',
					})
				).toThrow('unsafe source path')
				expect(() => parseDeliveryPublicationIntent({ ...intent, modelFiles })).toThrow('unsafe source path')
			}
			expect(() => parseDeliveryTrustedSourceBundle({ ...bundle, modelPaths: [path] })).toThrow('unsafe source path')
			expect(() => parseDeliveryTrustedSourceBundle({ ...bundle, compiledFiles: [{ path, content: 'replacement' }] })).toThrow('unsafe source path')
		},
	)

	test('non-workflow files under .github remain valid for model changes, allowlists and compiled output', async () => {
		const { intent, bundle } = await publicationFixture()
		const path = '.github/README.md'
		for (const content of ['Repository notes', null]) {
			const modelFiles = [{ path, content }]
			expect(
				parseCreateDeliveryPublicationRequest({
					operationId: 'create-1',
					sourceBindingId: 'registered-source',
					revisionId: intent.publication.revisionId,
					revisionDigest: 'f'.repeat(64),
					modelFiles,
					commitMessage: 'Update repository notes',
				}).modelFiles,
			).toEqual(modelFiles)
			expect(parseDeliveryPublicationIntent({ ...intent, modelFiles }).modelFiles).toEqual(modelFiles)
		}
		expect(parseDeliveryTrustedSourceBundle({ ...bundle, modelPaths: [path] }).modelPaths).toEqual([path])
		const compiledFiles = [{ path, content: 'Trusted repository notes' }]
		expect(parseDeliveryTrustedSourceBundle({ ...bundle, compiledFiles }).compiledFiles).toEqual(compiledFiles)
	})

	test('rejects file ancestors including deletions, compiler allowlist collisions and workflow paths', async () => {
		const { intent, bundle } = await publicationFixture()
		for (const content of ['', null]) {
			expect(() => parseDeliveryPublicationIntent({ ...intent, modelFiles: [{ path: 'src', content }, { path: 'src/app.ts', content: '' }] }))
				.toThrow('ancestor')
		}
		expect(() =>
			parseDeliveryPublicationIntent({
				...intent,
				modelFiles: [{ path: 'src', content: '' }, { path: 'src-else.ts', content: '' }, { path: 'src/a.ts', content: '' }],
			})
		)
			.toThrow('ancestor')
		for (const modelPaths of [['fabrika.config.ts/nested.ts'], ['src', 'src/app.ts']]) {
			expect(() => parseDeliveryTrustedSourceBundle({ ...bundle, modelPaths })).toThrow()
		}
		expect(() => parseDeliveryTrustedSourceBundle({ ...bundle, modelPaths: ['src'], compiledFiles: [{ path: 'src/trusted.ts', content: '' }] }))
			.toThrow('overlaps')
		expect(() =>
			parseDeliveryTrustedSourceBundle({ ...bundle, compiledFiles: [{ path: 'config', content: '' }, { path: 'config/app.ts', content: '' }] })
		)
			.toThrow('ancestor')
		for (const path of ['.github/workflows', '.github/workflows/ci.yml', '.GitHub/Workflows/ci.yml', 'src/.GIT/config', 'src/../config', '/app.ts']) {
			expect(() => parseDeliveryPublicationIntent({ ...intent, modelFiles: [{ path, content: null }] })).toThrow()
			expect(() => parseDeliveryTrustedSourceBundle({ ...bundle, modelPaths: [path] })).toThrow()
		}
	})

	test('UTF-8 per-file byte limit is inclusive and invalid Unicode or NUL cannot be encoded lossy', async () => {
		const { intent } = await publicationFixture()
		const atLimit = '😀'.repeat(16384)
		expect(parseDeliveryPublicationIntent({ ...intent, modelFiles: [{ path: 'src/app.ts', content: atLimit }] }).modelFiles[0]?.content).toBe(atLimit)
		expect(() => parseDeliveryPublicationIntent({ ...intent, modelFiles: [{ path: 'src/app.ts', content: `${atLimit}a` }] })).toThrow('file too large')
		for (const content of ['\ud800', '\udc00', 'valid\u0000invalid', '\u0001']) {
			expect(() => parseDeliveryPublicationIntent({ ...intent, modelFiles: [{ path: 'src/app.ts', content }] })).toThrow()
		}
		expect(() => parseDeliveryPublicationIntent({ ...intent, commit: { ...intent.commit, message: '\ud800' } })).toThrow('UTF-8')
		expect(() => parseDeliveryPublicationIntent({ ...intent, commit: { ...intent.commit, message: '😀'.repeat(1025) } })).toThrow('commit message')
	})

	test('combined model and trusted output allow exactly 256 KiB and count deletion entries', async () => {
		const fixture = await publicationFixture()
		async function boundPublication(modelFiles: readonly DeliveryModelFileChangeDto[], compiledContent: string) {
			const bundleInput = {
				...fixture.bundle,
				modelPaths: modelFiles.map((file) => file.path),
				compiledFiles: [{ path: 'fabrika.config.ts', content: compiledContent }],
			}
			const bundle = { ...bundleInput, sha256: await deliveryTrustedSourceBundleSha256(bundleInput) }
			const input = { ...fixture.intent, modelFiles, publication: { ...fixture.intent.publication, trustedConfigSha256: bundle.sha256 } }
			const intent = { ...input, publication: { ...input.publication, intentSha256: await deliveryPublicationIntentSha256(input) } }
			return { bundle, intent }
		}
		const fullFile = 'a'.repeat(65536)
		const models = [1, 2, 3].map((index) => ({ path: `src/file-${index}.ts`, content: fullFile }))
		const exact = await boundPublication(models, fullFile)
		await assertDeliveryPublicationIntent(exact.intent, exact.bundle)
		const excessive = await boundPublication([...models, { path: 'src/extra.ts', content: 'a' }], fullFile)
		await expect(assertDeliveryPublicationIntent(excessive.intent, excessive.bundle)).rejects.toThrow('source too large')
		const deletes = Array.from({ length: 255 }, (_, index) => ({ path: `src/delete-${index}.ts`, content: null }))
		const maxCount = await boundPublication(deletes, '')
		await assertDeliveryPublicationIntent(maxCount.intent, maxCount.bundle)
		const tooMany = await boundPublication([...deletes, { path: 'src/extra.ts', content: null }], '')
		await expect(assertDeliveryPublicationIntent(tooMany.intent, tooMany.bundle)).rejects.toThrow('too many publication files')
	})
})
