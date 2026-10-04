import { describe, expect, test } from 'bun:test'
import {
	assertDeliveryDecision,
	assertDeliverySourceMergeObservation,
	assertDeliverySourceMutationResult,
	assertDeliverySourceObservation,
	assertProjectDeliveryRestrictions,
	defaultDeliveryAutomationRules,
	evaluateDeliveryAutomation,
	parseCreateDeliveryPullRequestRequest,
	parseDeliveryApproval,
	parseDeliveryAutomationSubject,
	parseDeliveryCheckEvidence,
	parseDeliveryDecision,
	parseDeliverySourceObservation,
	parseMergeDeliveryPullRequestRequest,
	parsePlatformDeliveryPolicy,
	parseRecordDeliveryApprovalRequest,
	parseSetPlatformDeliveryPolicyRequest,
	parseSetProjectDeliveryPolicyRequest,
	parseStartGitHubSourceConnectionRequest,
	parseTriggerDeployRequest,
	resolveDeliveryPolicy,
	sameDeliverySubject,
} from '../index'
import type {
	DeliveryApprovalDto,
	DeliveryAutomationSubjectDto,
	DeliveryDecisionDto,
	DeliveryDelegatedActorDto,
	DeliveryDeploySubjectDto,
	DeliveryMergeSubjectDto,
	DeliveryPullRequestSubjectDto,
	DeliverySourceObservationDto,
	PlatformDeliveryPolicyDto,
	ProjectDeliveryPolicyDto,
} from '../index'

const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const MERGED = 'c'.repeat(40)
const actor: DeliveryDelegatedActorDto = { principalId: 'owner', actorId: 'builder', delegationId: 'iam-delegation' }
const platform: PlatformDeliveryPolicyDto = {
	version: 1,
	revision: 1,
	organization: 'example',
	rules: defaultDeliveryAutomationRules(),
	updatedAt: 10,
	updatedBy: 'admin',
}
const pr: DeliveryPullRequestSubjectDto = {
	kind: 'pull-request',
	revision: {
		revisionId: 'revision-1',
		source: {
			provider: 'zerops',
			connectionId: 'source-1',
			installationId: 7,
			owner: 'example',
			repository: 'app',
			ref: 'refs/heads/builder/revision-1',
			baseRef: 'refs/heads/main',
		},
		registration: { appId: 'app', env: 'stage', provider: 'zerops', sha256: 'd'.repeat(64) },
		baseCommitSha: BASE,
		commitSha: HEAD,
	},
	expectedCommitSha: HEAD,
}
const merge: DeliveryMergeSubjectDto = {
	kind: 'merge',
	revision: pr.revision,
	expectedCommitSha: HEAD,
	pullRequest: { number: 42, headCommitSha: HEAD, baseCommitSha: BASE, mergeCommitSha: null },
	checks: [{ checkId: 'ci-1', name: 'CI', identity: { kind: 'check-run', name: 'CI', appId: 7 }, commitSha: HEAD, conclusion: 'success' }],
	method: 'squash',
}
const deploy: DeliveryDeploySubjectDto = {
	kind: 'deploy',
	revision: pr.revision,
	expectedCommitSha: MERGED,
	trigger: 'manual',
	ref: 'refs/heads/main',
	pullRequest: { ...merge.pullRequest, mergeCommitSha: MERGED },
}
const enabledPlatform: PlatformDeliveryPolicyDto = {
	...platform,
	rules: {
		pullRequest: { enabled: true, approvalRequired: false },
		merge: { enabled: true, approvalRequired: true },
		deployments: {
			stage: { enabled: true, approvalRequired: false },
			prod: { enabled: true, approvalRequired: true },
		},
	},
}
const policy = resolveDeliveryPolicy(enabledPlatform, 'app')
const approval: DeliveryApprovalDto = {
	version: 1,
	approvalId: 'approval-1',
	decisionId: 'decision-1',
	policy: policy.revision,
	subject: merge,
	actor,
	reviewerPrincipalId: 'reviewer',
	outcome: 'approved',
	createdAt: 20,
	expiresAt: 200,
}

describe('Delivery policy ceiling', () => {
	test('default permits PRs without mandatory human approval and denies merge and deploy', () => {
		const effective = resolveDeliveryPolicy(platform, 'app')
		const cases: [DeliveryAutomationSubjectDto, DeliveryDecisionDto['outcome']][] = [[pr, 'allowed'], [merge, 'denied'], [deploy, 'denied']]
		for (const [subject, expected] of cases) {
			const decision = evaluateDeliveryAutomation({ decisionId: 'decision-1', policy: effective, subject, actor, now: 30, expiresAt: 100 })
			expect(decision.outcome).toBe(expected)
		}
	})

	test('PR, merge, and environments remain independently configurable', () => {
		const disabledPr = resolveDeliveryPolicy({
			...enabledPlatform,
			rules: { ...enabledPlatform.rules, pullRequest: { enabled: false, approvalRequired: true } },
		}, 'app')
		expect(evaluateDeliveryAutomation({ decisionId: 'decision-1', policy: disabledPr, subject: pr, actor, now: 30, expiresAt: 100 }).outcome).toBe(
			'denied',
		)
		expect(evaluateDeliveryAutomation({ decisionId: 'decision-1', policy: disabledPr, subject: merge, actor, now: 30, expiresAt: 100 }).outcome).toBe(
			'approval-required',
		)
		expect(evaluateDeliveryAutomation({ decisionId: 'decision-1', policy: disabledPr, subject: deploy, actor, now: 30, expiresAt: 100 }).outcome).toBe(
			'allowed',
		)
		const prod = { ...deploy, revision: { ...deploy.revision, registration: { ...deploy.revision.registration, env: 'prod' } } }
		expect(evaluateDeliveryAutomation({ decisionId: 'decision-1', policy: disabledPr, subject: prod, actor, now: 30, expiresAt: 100 }).outcome).toBe(
			'approval-required',
		)
	})

	test('project restrictions cannot expand a ceiling, but a later platform tightening stays valid', () => {
		const project: ProjectDeliveryPolicyDto = {
			version: 1,
			revision: 2,
			appId: 'app',
			restrictions: { pullRequest: { enabled: true, approvalRequired: true }, deployments: { stage: { enabled: false, approvalRequired: false } } },
			updatedAt: 20,
			updatedBy: 'project-admin',
		}
		assertProjectDeliveryRestrictions(enabledPlatform, project.restrictions)
		const effective = resolveDeliveryPolicy(enabledPlatform, 'app', project)
		expect(effective.rules.pullRequest).toEqual({ enabled: true, approvalRequired: true })
		expect(effective.rules.merge).toEqual(enabledPlatform.rules.merge)
		const stage = 'stage'
		expect(effective.rules.deployments[stage]?.enabled).toBe(false)
		expect(effective.revision).toEqual({ platformRevision: 1, projectRevision: 2 })
		expect(() => assertProjectDeliveryRestrictions(platform, { merge: { enabled: true, approvalRequired: false }, deployments: {} })).toThrow('ceiling')
		expect(() => assertProjectDeliveryRestrictions(enabledPlatform, { merge: { enabled: true, approvalRequired: false }, deployments: {} })).toThrow(
			'approval requirements',
		)
		expect(
			resolveDeliveryPolicy({ ...platform, rules: { ...platform.rules, pullRequest: { enabled: false, approvalRequired: false } } }, 'app', project)
				.rules.pullRequest.enabled,
		).toBe(false)
		expect(() => resolveDeliveryPolicy(platform, 'other-app', project)).toThrow('app mismatch')
	})

	test.each(['manual', 'webhook', 'poll'])('all %s deployment triggers require environment permission', (trigger) => {
		if (trigger !== 'manual' && trigger !== 'webhook' && trigger !== 'poll') throw new Error('invalid test trigger')
		const subject: DeliveryDeploySubjectDto = { ...deploy, trigger }
		expect(
			evaluateDeliveryAutomation({ decisionId: 'decision-1', policy: resolveDeliveryPolicy(platform, 'app'), subject, actor, now: 30, expiresAt: 100 })
				.outcome,
		).toBe('denied')
	})

	test.each(['missing', 'constructor', 'toString'])('unknown environment %s fails closed including inherited object properties', (env) => {
		const subject = { ...deploy, revision: { ...deploy.revision, registration: { ...deploy.revision.registration, env } } }
		expect(evaluateDeliveryAutomation({ decisionId: 'decision-1', policy, subject, actor, now: 30, expiresAt: 100 }).outcome).toBe('denied')
	})
})

describe('Delivery evidence', () => {
	test('approval is optional until policy requires it and expires with its decision', () => {
		const input = { decisionId: 'decision-1', policy, subject: merge, actor, now: 30, expiresAt: 300 }
		expect(evaluateDeliveryAutomation(input).outcome).toBe('approval-required')
		const decision = evaluateDeliveryAutomation({ ...input, approval })
		expect(decision).toMatchObject({ outcome: 'allowed', reason: 'approval-approved', approvalId: 'approval-1', expiresAt: 200 })
		expect(parseDeliveryDecision(decision)).toEqual(decision)
		assertDeliveryDecision({ decision, policy, subject: merge, actor, now: 31 })
		expect(() => assertDeliveryDecision({ decision, policy, subject: merge, actor, now: 200 })).toThrow('expired')
		expect(() => assertDeliveryDecision({ decision, policy, subject: merge, actor, now: Number.NaN })).toThrow('evidence time')
		expect(evaluateDeliveryAutomation({ ...input, approval: { ...approval, outcome: 'rejected' } }).outcome).toBe('denied')
	})

	test('review cannot carry over to a different policy, decision, actor, check set or registration', () => {
		const staleApprovals: DeliveryApprovalDto[] = [
			{ ...approval, policy: { ...approval.policy, platformRevision: 2 } },
			{ ...approval, policy: { ...approval.policy, projectRevision: 2 } },
			{ ...approval, decisionId: 'another-decision' },
			{ ...approval, actor: { ...actor, delegationId: 'other-delegation' } },
			{ ...approval, expiresAt: 30 },
			{ ...approval, subject: { ...merge, checks: [] } },
			{ ...approval, subject: { ...merge, method: 'merge' } },
			{ ...approval, subject: { ...merge, revision: { ...merge.revision, registration: { ...merge.revision.registration, sha256: 'e'.repeat(64) } } } },
		]
		for (const stale of staleApprovals) {
			expect(evaluateDeliveryAutomation({ decisionId: 'decision-1', policy, subject: merge, actor, approval: stale, now: 30, expiresAt: 100 }).outcome)
				.toBe(
					'approval-required',
				)
		}
	})

	test('effect revalidation catches changed source binding, registration, actor and policy', () => {
		const decision = evaluateDeliveryAutomation({ decisionId: 'decision-1', policy, subject: pr, actor, now: 30, expiresAt: 100 })
		const input = { decision, policy, subject: pr, actor, now: 31 }
		const changedSubjects: DeliveryPullRequestSubjectDto[] = [
			{ ...pr, revision: { ...pr.revision, source: { ...pr.revision.source, installationId: 8 } } },
			{ ...pr, revision: { ...pr.revision, source: { ...pr.revision.source, baseRef: 'refs/heads/release' } } },
			{
				...pr,
				revision: {
					...pr.revision,
					source: {
						provider: 'cloudflare',
						installationId: 7,
						owner: 'example',
						repository: 'app',
						ref: 'refs/heads/builder/revision-1',
						baseRef: 'refs/heads/main',
					},
					registration: { ...pr.revision.registration, provider: 'cloudflare' },
				},
			},
			{ ...pr, revision: { ...pr.revision, registration: { ...pr.revision.registration, sha256: 'e'.repeat(64) } } },
		]
		for (const subject of changedSubjects) expect(() => assertDeliveryDecision({ ...input, subject })).toThrow('subject changed')
		expect(() => assertDeliveryDecision({ ...input, actor: { ...actor, principalId: 'another-person' } })).toThrow('actor changed')
		expect(() => assertDeliveryDecision({ ...input, policy: { ...policy, revision: { ...policy.revision, platformRevision: 2 } } })).toThrow(
			'policy changed',
		)
		expect(() => assertDeliveryDecision({ ...input, policy: { ...policy, organization: 'another-org' } })).toThrow('organization mismatch')
	})

	test('exact commit chain refuses moved heads, bases, checks and unmerged deployment', () => {
		for (
			const value of [
				{ ...pr, expectedCommitSha: BASE },
				{ ...merge, pullRequest: { ...merge.pullRequest, headCommitSha: BASE } },
				{ ...merge, pullRequest: { ...merge.pullRequest, baseCommitSha: HEAD } },
				{ ...merge, checks: [{ ...merge.checks[0], commitSha: BASE }] },
				{ ...deploy, expectedCommitSha: HEAD },
				{ ...deploy, pullRequest: merge.pullRequest },
			]
		) expect(() => parseDeliveryAutomationSubject(value)).toThrow()
		expect(parseDeliveryAutomationSubject(deploy)).toEqual(deploy)
		expect(() => parseDeliveryAutomationSubject({ ...deploy, expectedCommitSha: HEAD, pullRequest: null })).toThrow()
	})

	test('canonical check evidence does not depend on provider response ordering', () => {
		const checks = [
			{ checkId: '2', name: 'build', identity: { kind: 'check-run', name: 'build', appId: 7 }, commitSha: HEAD, conclusion: 'success' },
			{ checkId: '1', name: 'lint', identity: { kind: 'status', context: 'lint' }, commitSha: HEAD, conclusion: 'success' },
		]
		const left = parseDeliveryAutomationSubject({ ...merge, checks })
		const right = parseDeliveryAutomationSubject({ ...merge, checks: [...checks].reverse() })
		expect(sameDeliverySubject(left, right)).toBe(true)
		expect(() => parseDeliveryAutomationSubject({ ...merge, checks: [checks[0], checks[0]] })).toThrow('duplicate')
	})
})

describe('trusted source observations', () => {
	const observation: DeliverySourceObservationDto = {
		source: pr.revision.source,
		registration: pr.revision.registration,
		observedAt: 100,
		baseCommitSha: BASE,
		headCommitSha: HEAD,
		requiredChecks: [{ kind: 'check-run', name: 'CI', appId: 7 }],
		checks: merge.checks,
		pullRequest: merge.pullRequest,
		protection: { baseCommitSha: BASE, headCommitSha: HEAD, state: 'satisfied' },
	}

	test('merged observations preserve historical PR evidence and require a distinct current target-ref witness', () => {
		const mergeCommitSha = 'c'.repeat(40)
		const merged = { ...observation, pullRequest: { ...merge.pullRequest, mergeCommitSha } }
		expect(() => parseDeliverySourceObservation(merged)).toThrow('current target commit')
		const current = parseDeliverySourceObservation({ ...merged, currentBaseCommitSha: mergeCommitSha })
		expect(current.baseCommitSha).toBe(BASE)
		expect(current.currentBaseCommitSha).toBe(mergeCommitSha)
		expect(current.pullRequest?.baseCommitSha).toBe(BASE)
		expect(current.protection.baseCommitSha).toBe(BASE)
		expect(parseDeliverySourceObservation({ ...merged, currentBaseCommitSha: 'd'.repeat(40) }).currentBaseCommitSha).toBe('d'.repeat(40))
		expect(() => parseDeliverySourceObservation({ ...merged, currentBaseCommitSha: 'not-a-commit' })).toThrow()
		expect(() => parseDeliverySourceObservation({ ...observation, currentBaseCommitSha: mergeCommitSha })).toThrow('target commit mismatch')
		expect(parseDeliverySourceObservation({ ...observation, currentBaseCommitSha: BASE }).currentBaseCommitSha).toBe(BASE)
	})

	test('binding checks refuse another source, registration, PR, or inconsistent commit snapshot', () => {
		expect(assertDeliverySourceObservation(pr.revision.source, pr.revision.registration, observation, 42)).toEqual(observation)
		for (
			const value of [
				{ ...observation, source: { ...observation.source, installationId: 8 } },
				{ ...observation, registration: { ...observation.registration, sha256: 'e'.repeat(64) } },
				{ ...observation, pullRequest: { ...merge.pullRequest, number: 43 } },
				{ ...observation, checks: [{ ...merge.checks[0], commitSha: BASE }] },
				{ ...observation, protection: { ...observation.protection, headCommitSha: BASE } },
				{ ...observation, pullRequest: { ...merge.pullRequest, baseCommitSha: HEAD } },
				{ ...observation, actor },
			]
		) expect(() => assertDeliverySourceObservation(pr.revision.source, pr.revision.registration, value, 42)).toThrow()
		expect(
			parseDeliverySourceObservation({
				...observation,
				headCommitSha: null,
				checks: [],
				pullRequest: null,
				protection: { ...observation.protection, headCommitSha: null, state: 'unknown' },
			}).headCommitSha,
		).toBeNull()
	})

	test('check-run name cannot substitute for App identity or a status context', () => {
		assertDeliverySourceMergeObservation(observation)
		expect(() =>
			assertDeliverySourceMergeObservation({
				...observation,
				checks: [{ checkId: 'wrong-app', name: 'CI', identity: { kind: 'check-run', name: 'CI', appId: 8 }, commitSha: HEAD, conclusion: 'success' }],
			})
		).toThrow('required check')
		expect(() =>
			assertDeliverySourceMergeObservation({
				...observation,
				checks: [{ checkId: 'status', name: 'CI', identity: { kind: 'status', context: 'CI' }, commitSha: HEAD, conclusion: 'success' }],
			})
		).toThrow('required check')
		expect(() => parseDeliveryCheckEvidence({ checkId: 'legacy', name: 'CI', commitSha: HEAD, conclusion: 'success' })).toThrow()
		expect(() =>
			parseDeliveryCheckEvidence({
				checkId: 'mismatch',
				name: 'CI',
				identity: { kind: 'check-run', name: 'other', appId: 7 },
				commitSha: HEAD,
				conclusion: 'success',
			})
		).toThrow('name identity mismatch')
	})

	test('merge readiness fails closed for unknown protection, absent checks, and non-success conclusions', () => {
		for (const state of ['blocked', 'unknown']) {
			expect(() =>
				assertDeliverySourceMergeObservation(parseDeliverySourceObservation({ ...observation, protection: { ...observation.protection, state } }))
			)
				.toThrow('protection')
		}
		expect(() => assertDeliverySourceMergeObservation({ ...observation, checks: [] })).toThrow('required check')
		for (const conclusion of ['pending', 'failure', 'cancelled', 'skipped', 'neutral', 'timed-out', 'action-required']) {
			expect(() =>
				assertDeliverySourceMergeObservation(parseDeliverySourceObservation({ ...observation, checks: [{ ...merge.checks[0], conclusion }] }))
			)
				.toThrow('required check')
		}
		const status: DeliverySourceObservationDto = {
			...observation,
			requiredChecks: [{ kind: 'status', context: 'lint' }],
			checks: [{ checkId: 'lint', name: 'lint', identity: { kind: 'status', context: 'lint' }, commitSha: HEAD, conclusion: 'success' }],
		}
		assertDeliverySourceMergeObservation(status)
		expect(() => parseDeliverySourceObservation({ ...status, requiredChecks: [...status.requiredChecks, ...status.requiredChecks] })).toThrow(
			'duplicate',
		)
	})
})

describe('source credential capability opt-in', () => {
	const request = { organization: 'Example', appName: 'Application', visibility: 'private', repositories: [{ owner: 'Example', name: 'App' }] }
	test('omission defaults to source-read, builder-write requires an explicit capability', () => {
		expect(parseStartGitHubSourceConnectionRequest(request)).toMatchObject({ capability: 'source-read', organization: 'example' })
		expect(parseStartGitHubSourceConnectionRequest({ ...request, capability: 'builder-write' }).capability).toBe('builder-write')
		expect(parseStartGitHubSourceConnectionRequest({ ...request, repositories: [] }).repositories).toEqual([])
		for (const extra of [{ capability: 'admin' }, { permissions: { contents: 'write' } }, { actor }]) {
			expect(() => parseStartGitHubSourceConnectionRequest({ ...request, ...extra })).toThrow()
		}
	})
})

describe('Delivery boundary parsers', () => {
	test('policy edits cannot set server revisions or admin attribution', () => {
		expect(parseSetPlatformDeliveryPolicyRequest({ expectedRevision: null, organization: 'Example', rules: platform.rules }).organization).toBe(
			'example',
		)
		expect(() => parseSetPlatformDeliveryPolicyRequest({ expectedRevision: 1, organization: 'example', rules: platform.rules, updatedBy: 'admin' }))
			.toThrow()
		expect(() =>
			parseSetProjectDeliveryPolicyRequest({ appId: 'app', expectedRevision: 0, expectedPlatformRevision: 1, restrictions: { deployments: {} } })
		)
			.toThrow()
		expect(() => parsePlatformDeliveryPolicy({ ...platform, version: 2 })).toThrow('version')
		expect(() => parsePlatformDeliveryPolicy({ ...platform, rules: { ...platform.rules, merge: { enabled: 'yes', approvalRequired: false } } }))
			.toThrow()
		expect(() =>
			parsePlatformDeliveryPolicy({
				...platform,
				rules: { ...platform.rules, deployments: JSON.parse('{"__proto__":{"enabled":true,"approvalRequired":false}}') },
			})
		)
			.toThrow()
	})

	test('review records bind the delegated actor and reject supplied reviewer attribution', () => {
		expect(parseDeliveryApproval(approval)).toEqual(approval)
		expect(parseRecordDeliveryApprovalRequest({ decisionId: 'decision-1', outcome: 'approved' })).toEqual({
			decisionId: 'decision-1',
			outcome: 'approved',
		})
		expect(() => parseRecordDeliveryApprovalRequest({ decisionId: 'decision-1', outcome: 'approved', reviewerPrincipalId: 'admin' })).toThrow()
		expect(() =>
			parseDeliveryDecision({
				...evaluateDeliveryAutomation({ decisionId: 'decision-1', policy, subject: pr, actor, now: 30, expiresAt: 100 }),
				reason: 'approval-approved',
			})
		)
			.toThrow('inconsistent')
	})

	test('source mutation requests carry operation identity, never credentials', () => {
		const request = { operationId: 'operation-1', decisionId: 'decision-1', subject: pr, title: 'Update app', body: 'Details\nCI passed.' }
		expect(parseCreateDeliveryPullRequestRequest(request)).toEqual(request)
		expect(() => parseCreateDeliveryPullRequestRequest({ ...request, token: 'secret' })).toThrow()
		expect(() => parseCreateDeliveryPullRequestRequest({ ...request, subject: merge })).toThrow('subject required')
		const mergeRequest = { operationId: 'operation-2', decisionId: 'decision-2', subject: merge }
		expect(parseMergeDeliveryPullRequestRequest(mergeRequest)).toEqual(mergeRequest)
		expect(() => parseMergeDeliveryPullRequestRequest({ ...mergeRequest, subject: { ...merge, method: 'unknown' } })).toThrow('merge method')
	})

	test('private mutation receipts bind the operation and immutable PR chain', () => {
		const request = { operationId: 'operation-2', decisionId: 'decision-2', subject: merge }
		const result = {
			operationId: 'operation-2',
			revisionId: pr.revision.revisionId,
			pullRequest: { ...merge.pullRequest, mergeCommitSha: MERGED },
		}
		expect(assertDeliverySourceMutationResult(request, result)).toEqual(result)
		expect(() => assertDeliverySourceMutationResult(request, { ...result, operationId: 'another-operation' })).toThrow('identity mismatch')
		expect(() => assertDeliverySourceMutationResult(request, { ...result, pullRequest: { ...merge.pullRequest, headCommitSha: BASE } })).toThrow(
			'commit mismatch',
		)
		expect(() => assertDeliverySourceMutationResult(request, { ...result, pullRequest: merge.pullRequest })).toThrow('merge receipt mismatch')
	})

	test.each(['refs/heads/*', 'refs/heads/.hidden', 'refs/heads/main.lock', 'refs/heads/a//b'])(
		'ref %s is not an immutable review coordinate',
		(ref) => {
			expect(() => parseDeliveryAutomationSubject({ ...pr, revision: { ...pr.revision, source: { ...pr.revision.source, ref } } })).toThrow()
		},
	)

	test('deploy request remains backward compatible while carrying immutable commit and decision references', () => {
		expect(parseTriggerDeployRequest({ appId: 'app', env: 'prod', ref: 'main' })).toEqual({ appId: 'app', env: 'prod', ref: 'main' })
		expect(parseTriggerDeployRequest({ appId: 'app', env: 'prod', expectedCommitSha: MERGED, decisionId: 'decision-1' })).toMatchObject({
			expectedCommitSha: MERGED,
		})
		expect(() => parseTriggerDeployRequest({ appId: 'app', env: 'prod', expectedCommitSha: 'main' })).toThrow()
	})
})
