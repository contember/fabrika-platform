// The AWS candidate of a deploy run: the checkpoint it parses, the build it stops, the service deployment it reads the
// verdict from (also when the update's answer was lost), and the shared contract's cancel and recovery over it.

import { cancelRun, type JsonValue, type ProviderEnvironment, reconcileRun, type RunObservation } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import type { CodeBuildBuild } from '../aws/codebuild'
import type { EcsService, EcsServiceDeployment, EcsServiceRevision } from '../aws/ecs'
import { AWS_RUN_DEADLINE_MS, awsRunAttempt, parseAwsCheckpoint } from '../run-attempt'

const TOKEN = '0f1e2d3c-4b5a-4968-8776-655443322110'
const BUILD_ID = 'fabrika-apps-build:5b0c9a8e-7d6f-4e3d-9c2b-1a0f9e8d7c6b'
const TASK_DEFINITION = 'arn:aws:ecs:eu-central-1:123456789012:task-definition/notes-prod:42'
const DEPLOYMENT = 'arn:aws:ecs:eu-central-1:123456789012:service-deployment/fabrika-apps/notes-prod/r2ZTbPmlNM0uqVbg2nTT4'
const REVISION = 'arn:aws:ecs:eu-central-1:123456789012:service-revision/fabrika-apps/notes-prod/4980306466373577095'
const SERVICE_ARN = 'arn:aws:ecs:eu-central-1:123456789012:service/fabrika-apps/notes-prod'
const address = { cluster: 'fabrika-apps', service: 'notes-prod' }

const started = { buildToken: TOKEN }
const built = { buildToken: TOKEN, buildId: BUILD_ID }
const registered = { ...built, taskDefinitionArn: TASK_DEFINITION }
const requested = { ...registered, serviceUpdateRequested: true }
const answered = { ...requested, deploymentArn: DEPLOYMENT }

/** A fake of the reads and stops the attempt makes, recording each call. */
class FakeAws {
	readonly calls: string[] = []
	found: CodeBuildBuild | null = null
	service: EcsService | null = null
	deployment: EcsServiceDeployment | null = null
	revision: EcsServiceRevision | null = { arn: REVISION, taskDefinitionArn: TASK_DEFINITION }
	failure: Error | null = null

	readonly attempt = awsRunAttempt({
		buildProject: 'fabrika-apps-build',
		service: address,
		codeBuild: {
			findBuild: async (project, token) => {
				this.calls.push(`findBuild ${project} ${token}`)
				return this.found
			},
			stopBuild: async (id) => {
				this.calls.push(`stopBuild ${id}`)
				return null
			},
		},
		ecs: {
			describeService: async () => {
				this.calls.push('describeService')
				if (this.failure !== null) throw this.failure
				return this.service
			},
			describeServiceDeployment: async (arn) => {
				this.calls.push(`describeServiceDeployment ${arn}`)
				if (this.failure !== null) throw this.failure
				return this.deployment
			},
			describeServiceRevision: async (arn) => {
				this.calls.push(`describeServiceRevision ${arn}`)
				return this.revision
			},
			// The service's deployments, newest first: by default the one it names as current, if any. A listing, so not
			// among the calls.
			listServiceDeployments: async () => {
				if (this.failure !== null) throw this.failure
				const current = this.service?.currentDeploymentArn ?? null
				return this.listed ?? (current === null ? [] : [current])
			},
		},
	})
	/** The service's deployments as ECS lists them, when they differ from the one it names. */
	listed: string[] | null = null
}

const deployment = (status: EcsServiceDeployment['status'], statusReason: string | null = null): EcsServiceDeployment => ({
	arn: DEPLOYMENT,
	serviceArn: SERVICE_ARN,
	status,
	statusReason,
	targetRevisionArn: REVISION,
})

const service = (currentDeploymentArn: string | null): EcsService => ({
	name: 'notes-prod',
	arn: SERVICE_ARN,
	status: 'active',
	taskDefinitionArn: TASK_DEFINITION,
	deployments: [],
	currentDeploymentArn,
	network: null,
	events: [],
})

const signal = new AbortController().signal

describe('parseAwsCheckpoint', () => {
	test('reads each checkpoint a run records, in order', () => {
		for (const checkpoint of [started, built, registered, requested, answered]) expect(parseAwsCheckpoint(checkpoint)).toEqual(checkpoint)
		// A create is marked beside its submission, with or without the deployment its answer named.
		for (const marked of [{ ...requested, serviceCreateRequested: true }, { ...answered, serviceCreateRequested: true }]) {
			expect(parseAwsCheckpoint(marked)).toMatchObject(marked)
		}
	})

	test('refuses a checkpoint no run could have recorded', () => {
		const states: readonly (JsonValue | undefined)[] = [
			undefined,
			{},
			{ buildId: BUILD_ID },
			{ ...started, extra: 'x' },
			{ ...started, taskDefinitionArn: TASK_DEFINITION },
			{ ...built, serviceUpdateRequested: true },
			{ ...registered, deploymentArn: DEPLOYMENT },
			// A create is marked only beside the submission it is.
			{ ...registered, serviceCreateRequested: true },
			{ ...started, buildToken: 'not-a-token' },
		]
		for (const state of states) expect(parseAwsCheckpoint(state)).toBeNull()
	})
})

describe('awsRunAttempt', () => {
	test('names the token as the external id and the service update as the submission', () => {
		const { attempt } = new FakeAws()
		const checkpoint = parseAwsCheckpoint(answered)
		if (checkpoint === null) throw new Error('the checkpoint should parse')
		expect(attempt.externalId(checkpoint)).toBe(TOKEN)
		expect(attempt.submitted(checkpoint)).toBe(true)
		expect(attempt.encode(checkpoint)).toEqual(answered)
		expect(attempt.parse(attempt.encode(checkpoint))).toEqual(checkpoint)
		expect(attempt.deadlineMs).toBe(AWS_RUN_DEADLINE_MS)
		const before = parseAwsCheckpoint(registered)
		if (before === null) throw new Error('the checkpoint should parse')
		expect(attempt.submitted(before)).toBe(false)
	})

	test("a discard also deletes the run's source URL parameter, which a crash left behind", async () => {
		const deleted: string[] = []
		const attempt = awsRunAttempt({
			buildProject: 'fabrika-apps-build',
			service: address,
			codeBuild: { findBuild: async () => null, stopBuild: async () => null },
			ecs: {
				describeService: async () => null,
				describeServiceDeployment: async () => null,
				describeServiceRevision: async () => null,
				listServiceDeployments: async () => [],
			},
			sourceUrl: {
				ssm: {
					deleteSecret: async (name) => {
						deleted.push(name)
						return false
					},
				},
				parameter: (buildToken) => `/fabrika/main/builds/${buildToken}/source-url`,
			},
		})
		await attempt.discard({ ...built }, signal)
		expect(deleted).toEqual([`/fabrika/main/builds/${TOKEN}/source-url`])
	})

	test('discards an unsubmitted run by stopping its build, found by the token when its id was lost', async () => {
		const known = new FakeAws()
		await known.attempt.discard({ ...built }, signal)
		expect(known.calls).toEqual([`stopBuild ${BUILD_ID}`])

		const lost = new FakeAws()
		lost.found = { id: BUILD_ID, status: 'in_progress', phase: 'BUILD', log: null }
		await lost.attempt.discard({ ...started }, signal)
		expect(lost.calls).toEqual([`findBuild fabrika-apps-build ${TOKEN}`, `stopBuild ${BUILD_ID}`])

		// A start that never landed left nothing to stop.
		const never = new FakeAws()
		await never.attempt.discard({ ...started }, signal)
		expect(never.calls).toEqual([`findBuild fabrika-apps-build ${TOKEN}`])
	})

	test('reads the verdict from the recorded service deployment', async () => {
		const cases: readonly [EcsServiceDeployment['status'], RunObservation][] = [
			['successful', { state: 'active' }],
			['pending', { state: 'pending', status: 'pending' }],
			['in_progress', { state: 'pending', status: 'in_progress' }],
			// A rollback in progress has failed the candidate, but the run settles once the service is back.
			['rollback_in_progress', { state: 'pending', status: 'rollback_in_progress' }],
			['rollback_successful', { state: 'failed', reason: `aws: service deployment ${DEPLOYMENT} is rollback_successful: tasks failed to start` }],
			['rollback_failed', { state: 'failed', reason: `aws: service deployment ${DEPLOYMENT} is rollback_failed: tasks failed to start` }],
			['stopped', { state: 'failed', reason: `aws: service deployment ${DEPLOYMENT} is stopped: tasks failed to start` }],
		]
		for (const [status, observed] of cases) {
			const aws = new FakeAws()
			aws.deployment = deployment(status, 'tasks failed to start')
			expect(await aws.attempt.observe({ ...answered, serviceUpdateRequested: true }, signal)).toEqual(observed)
			expect(aws.calls).toEqual([`describeServiceDeployment ${DEPLOYMENT}`])
		}
		const long = new FakeAws()
		long.deployment = deployment('stopped', 'x'.repeat(1000))
		const failed = await long.attempt.observe({ ...answered, serviceUpdateRequested: true }, signal)
		// The reason is cut at 300 characters.
		expect(failed.state === 'failed' && failed.reason.endsWith(`is stopped: ${'x'.repeat(300)}`)).toBe(true)
	})

	test('a lost update answer is read through the service, and counts only when the deployment deploys this revision', async () => {
		const ours = new FakeAws()
		ours.service = service(DEPLOYMENT)
		ours.deployment = deployment('successful')
		expect(await ours.attempt.observe({ ...requested, serviceUpdateRequested: true }, signal)).toEqual({ state: 'active' })
		expect(ours.calls).toEqual(['describeService', `describeServiceDeployment ${DEPLOYMENT}`, `describeServiceRevision ${REVISION}`])

		// ECS does not show this run's deployment (yet): the lost update may still land, so the run waits for the deadline.
		const unconfirmed: RunObservation = { state: 'pending', status: 'update_unconfirmed' }
		const other = new FakeAws()
		other.service = service(DEPLOYMENT)
		other.deployment = deployment('successful')
		other.revision = { arn: REVISION, taskDefinitionArn: TASK_DEFINITION.replace(':42', ':41') }
		expect(await other.attempt.observe({ ...requested, serviceUpdateRequested: true }, signal)).toEqual(unconfirmed)
		const none = new FakeAws()
		none.service = service(null)
		expect(await none.attempt.observe({ ...requested, serviceUpdateRequested: true }, signal)).toEqual(unconfirmed)
		const noDeployment = new FakeAws()
		noDeployment.service = service(DEPLOYMENT)
		expect(await noDeployment.attempt.observe({ ...requested, serviceUpdateRequested: true }, signal)).toEqual(unconfirmed)
		const noTarget = new FakeAws()
		noTarget.service = service(DEPLOYMENT)
		noTarget.deployment = { ...deployment('in_progress'), targetRevisionArn: null }
		expect(await noTarget.attempt.observe({ ...requested, serviceUpdateRequested: true }, signal)).toEqual(unconfirmed)
		const noRevision = new FakeAws()
		noRevision.service = service(DEPLOYMENT)
		noRevision.deployment = deployment('in_progress')
		noRevision.revision = null
		expect(await noRevision.attempt.observe({ ...requested, serviceUpdateRequested: true }, signal)).toEqual(unconfirmed)
		// A recorded deployment ECS answers MISSING may be a read that lags the update: it waits too.
		const lagging = new FakeAws()
		expect(await lagging.attempt.observe({ ...answered, serviceUpdateRequested: true }, signal)).toEqual(unconfirmed)

		// Only a service ECS answers MISSING is gone.
		const gone = new FakeAws()
		expect(await gone.attempt.observe({ ...requested, serviceUpdateRequested: true }, signal)).toEqual({ state: 'absent' })
		// After the run's own create, MISSING is a create that does not show yet, or may still land: it waits.
		const creating = new FakeAws()
		expect(await creating.attempt.observe({ ...requested, serviceUpdateRequested: true, serviceCreateRequested: true }, signal)).toEqual(unconfirmed)
	})

	test('a deployment the service no longer names is found among its deployments by the run revision, and its own status is the verdict', async () => {
		// A first create answered no deployment, and the service names none once it completed.
		const created = parseAwsCheckpoint({ ...requested, serviceCreateRequested: true })
		if (created === null) throw new Error('the checkpoint should parse')
		const completed = new FakeAws()
		completed.service = service(null)
		completed.listed = [DEPLOYMENT]
		completed.deployment = deployment('successful')
		expect(await completed.attempt.observe(created, signal)).toEqual({ state: 'active' })
		expect(completed.calls).toEqual(['describeService', `describeServiceDeployment ${DEPLOYMENT}`, `describeServiceRevision ${REVISION}`])

		// A rollback leaves the service on the older revision; the run's own deployment still says it failed.
		const rolledBack = new FakeAws()
		rolledBack.service = service(null)
		rolledBack.listed = [DEPLOYMENT]
		rolledBack.deployment = deployment('rollback_successful', 'tasks failed to start')
		expect(await rolledBack.attempt.observe(created, signal)).toEqual({
			state: 'failed',
			reason: `aws: service deployment ${DEPLOYMENT} is rollback_successful: tasks failed to start`,
		})

		// An older deployment of another revision is never this run's.
		const older = new FakeAws()
		older.service = service(null)
		older.listed = [DEPLOYMENT]
		older.deployment = deployment('successful')
		older.revision = { arn: REVISION, taskDefinitionArn: TASK_DEFINITION.replace(':42', ':41') }
		expect(await older.attempt.observe(created, signal)).toEqual({ state: 'pending', status: 'update_unconfirmed' })
	})

	test('a failed read or an answer about another service is unobservable, never a verdict', async () => {
		const failing = new FakeAws()
		failing.failure = new Error('throttled')
		expect(await failing.attempt.observe({ ...answered, serviceUpdateRequested: true }, signal)).toMatchObject({ state: 'unobservable' })
		const elsewhere = new FakeAws()
		elsewhere.deployment = { ...deployment('successful'), serviceArn: 'arn:aws:ecs:eu-central-1:123456789012:service/fabrika-apps/other' }
		expect(await elsewhere.attempt.observe({ ...answered, serviceUpdateRequested: true }, signal)).toMatchObject({ state: 'unobservable' })
	})

	test('stops a build before the update, and never a service deployment after it', async () => {
		const before = new FakeAws()
		await before.attempt.stop({ ...built }, signal)
		expect(before.calls).toEqual([`stopBuild ${BUILD_ID}`])
		const after = new FakeAws()
		await after.attempt.stop({ ...answered, serviceUpdateRequested: true }, signal)
		expect(after.calls).toEqual([])
	})
})

describe('the shared deploy run over the AWS candidate', () => {
	const environment: ProviderEnvironment = {
		appId: 'notes',
		env: 'prod',
		target: { provider: 'aws', version: 1, payload: {} },
		artifact: { provider: 'aws', version: 1, payload: {} },
	}
	const reference = (providerState: JsonValue, startedAtMs = Date.now()) => ({
		runId: 'run-1',
		externalId: TOKEN,
		environment,
		providerState,
		startedAtMs,
		signal,
	})

	test('a lost update answer whose deployment ECS does not show stays pending until the deadline, then fails', async () => {
		const aws = new FakeAws()
		aws.service = service(DEPLOYMENT)
		aws.deployment = deployment('successful')
		aws.revision = { arn: REVISION, taskDefinitionArn: TASK_DEFINITION.replace(':42', ':41') }
		expect(await cancelRun(aws.attempt, reference(requested))).toEqual({ state: 'pending' })
		expect(await reconcileRun(aws.attempt, reference(requested))).toEqual({ state: 'running' })
		const past = Date.now() - AWS_RUN_DEADLINE_MS - 1000
		expect(await cancelRun(aws.attempt, reference(requested, past))).toEqual({ state: 'settled', outcome: 'failed' })
		expect(await reconcileRun(aws.attempt, reference(requested, past))).toEqual({ state: 'failed' })
		// Nothing stops a rollout: no build call, no update.
		expect(aws.calls.some((call) => call.startsWith('stopBuild') || call.startsWith('findBuild'))).toBe(false)
	})

	test('a cancel before the update stops the build and fails the run', async () => {
		const aws = new FakeAws()
		expect(await cancelRun(aws.attempt, reference(built))).toEqual({ state: 'settled', outcome: 'failed' })
		expect(aws.calls).toEqual([`stopBuild ${BUILD_ID}`])
	})

	test('a recovery after the update polls the service deployment and never updates again', async () => {
		const aws = new FakeAws()
		aws.deployment = deployment('in_progress')
		expect(await reconcileRun(aws.attempt, reference(answered))).toEqual({ state: 'running' })
		aws.deployment = deployment('successful')
		expect(await reconcileRun(aws.attempt, reference(answered))).toEqual({ state: 'succeeded' })
		aws.deployment = deployment('rollback_successful')
		expect(await reconcileRun(aws.attempt, reference(answered))).toEqual({ state: 'failed' })
		expect(aws.calls.every((call) => call.startsWith('describeServiceDeployment'))).toBe(true)
	})

	test('a recovery before the update stops the build and fails the run', async () => {
		const aws = new FakeAws()
		const logs: string[] = []
		expect(await reconcileRun(aws.attempt, { ...reference(registered), log: async (line) => void logs.push(line) })).toEqual({ state: 'failed' })
		expect(aws.calls).toEqual([`stopBuild ${BUILD_ID}`])
		expect(logs).toEqual([
			`deploy interrupted: Control stopped before it updated the service; stopped the work of task definition ${TASK_DEFINITION}; run the deploy again`,
		])
	})
})
