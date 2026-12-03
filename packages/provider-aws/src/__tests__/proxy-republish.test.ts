// A namespace proxy's republish over one fake of every call it makes: started and left unsettled; followed to its
// image and the service set; a recorded image set at once; and the reconcile that carries on work in flight, settling
// it or failing retryably when the wait runs out.

import { contractDigest, proxySecretVariable } from '@fabrika/auth-core'
import type {
	ProviderApprovedAccess,
	ProviderDeploymentNamespace,
	ProviderNamespaceCapabilities,
	ProviderNamespaceMember,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import type { Certificate } from '../aws/acm'
import type { CodeBuildBuild } from '../aws/codebuild'
import type { EcsDeployment, EcsService, EcsServiceDeploymentStatus } from '../aws/ecs'
import type { ListenerRule } from '../aws/elb'
import type { S3PartWriter } from '../aws/s3'
import { AwsError } from '../aws/transport'
import { awsAppArtifactCodec, type AwsAppTarget, type AwsNamespaceTarget, awsNamespaceTargetCodec } from '../codecs'
import { awsNamespaceStack, awsNamespaceTargetEnvelope } from '../namespace'
import { awsProxyManifestFile, sha256Hex } from '../proxy-attempt'
import { AWS_PROXY_PENDING, type AwsProxyRepublishContext, republishAwsProxy, withAwsProxyRepublish } from '../proxy-republish'
import { AWS_PROXY_ROLLOUT_FAILED, followAwsProxyRollout } from '../proxy-service'

const installation: AwsAppTarget = {
	accountId: '123456789012',
	region: 'eu-central-1',
	cluster: 'fabrika-apps',
	sourcesBucket: 'fabrika-sources-123456789012',
}
const PROXY_SOURCE = { repository: { owner: 'contember', name: 'fabrika-platform' }, commitSha: '0123456789abcdef0123456789abcdef01234567' }
const TOKEN = '0f1e2d3c-4b5a-4968-8776-655443322110'
const BUILD_ID = `fabrika_ns_shared_prod:${TOKEN}`
const DIGEST = `sha256:${'b'.repeat(64)}`
const STACK_ID = 'arn:aws:cloudformation:eu-central-1:123456789012:stack/fabrika-ns-6-shared-prod/0f1e2d3c'
const HOSTS_STACK = 'fabrika-nh-6-shared-prod'
const HOSTS_STACK_ID = 'arn:aws:cloudformation:eu-central-1:123456789012:stack/fabrika-nh-6-shared-prod/1f1e2d3c'
const TARGET_GROUP = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/fabri-Proxy-1A2B3C4D/0123456789abcdef'
const PINNED: AwsNamespaceTarget = {
	accountId: '123456789012',
	region: 'eu-central-1',
	stackName: 'fabrika-ns-6-shared-prod',
	sizing: 'cheap',
	proxyRepository: 'contember/fabrika-platform',
	proxyCommitSha: PROXY_SOURCE.commitSha,
}
const namespaceOf = (target: AwsNamespaceTarget): ProviderDeploymentNamespace => ({
	id: 'shared',
	env: 'prod',
	target: awsNamespaceTargetEnvelope(target),
})

const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {} }
const access: ProviderApprovedAccess = { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.1' }
const MEMBERS: readonly ProviderNamespaceMember[] = [{
	appId: 'notes',
	env: 'prod',
	domain: 'notes.example.com',
	artifact: { provider: 'aws', version: 1, payload: awsAppArtifactCodec.encode({ contractDigest: contractDigest(contract), healthPath: '/healthz' }) },
	access,
	proxySecret: 'notes-proxy-secret',
}]
const MANIFEST = await sha256Hex(awsProxyManifestFile('shared', MEMBERS))

const service: EcsService = {
	name: 'ns_shared_prod_proxy',
	arn: 'arn:aws:ecs:eu-central-1:123456789012:service/fabrika-apps/ns_shared_prod_proxy',
	status: 'active',
	taskDefinitionArn: 'arn:aws:ecs:eu-central-1:123456789012:task-definition/ns_shared_prod_proxy:1',
	deployments: [],
	currentDeploymentArn: null,
	network: null,
	events: [],
}
const NETWORK = { vpcId: 'vpc-0123456789abcdef0', subnets: ['subnet-0123456789abcdef0'], publicIp: true }
const LISTENER = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/fabrika/0123456789abcdef/fedcba9876543210'
const BALANCER = {
	securityGroupId: 'sg-0123456789abcdef1',
	vpcCidr: '10.0.0.0/16',
	listenerArn: LISTENER,
	installationHosts: ['console.example.com'],
	balancerSubnetCidrs: ['10.0.240.0/24', '10.0.241.0/24'],
}
/** What the proxy's image trusts forwarding headers from: the balancer's own subnets, never the VPC's whole range. */
const TRUSTED = '10.0.240.0/24,10.0.241.0/24'
const DEPLOYMENT_ARN = 'arn:aws:ecs:eu-central-1:123456789012:service-deployment/fabrika-apps/ns_shared_prod_proxy/deployment1'
const REVISION = 'arn:aws:ecs:eu-central-1:123456789012:service-revision/fabrika-apps/ns_shared_prod_proxy/revision1'
const OLDER_REVISION = 'arn:aws:ecs:eu-central-1:123456789012:service-revision/fabrika-apps/ns_shared_prod_proxy/revision0'

/** One of the service's deployments, of the service's revision unless another is named. */
const deploymentRow = (
	status: EcsDeployment['status'],
	rolloutState: EcsDeployment['rolloutState'],
	taskDefinitionArn: string = service.taskDefinitionArn,
): EcsDeployment => ({ id: `ecs-svc/${status}`, status, taskDefinitionArn, rolloutState, runningCount: 1, desiredCount: 1, failedTasks: 0 })

/** One fake of every call: the build answers `pending` for its first `pendingReads` reads, then succeeded. */
class Fake {
	readonly calls: string[] = []
	pendingReads = 0
	created = false
	rollouts: (EcsServiceDeploymentStatus | 'unseen')[] = []
	current: EcsServiceDeploymentStatus | 'unseen' = 'successful'
	parameters: string[] = []
	deleteFails = false
	sleeps = 0
	clock = 0
	/** ACM's certificates by ARN, and each request's host and token, apart from `calls`. */
	readonly certificates = new Map<string, Certificate>()
	readonly requests: { readonly host: string; readonly token: string }[] = []
	/** The listener's rules, and the namespace stack's template as last sent. */
	rules: readonly ListenerRule[] = []
	template: string | null = null
	/** CloudFormation refuses the hosts stack's create or update (a quota, a priority taken). */
	hostsRefused = false
	/** Whether a balancer forwards to the namespace's target group. */
	attached = true
	/** The deployment a create or an update answers with (none by default), and how many reads still name the one before it. */
	answeredDeployment: string | null = null
	staleReads = 0
	/** ECS names no current service deployment; the service lists its deployments, the primary one and these older ones. */
	unnamed = false
	olderDeployments: EcsDeployment[] = []
	readonly context: AwsProxyRepublishContext = {
		installation,
		proxySource: PROXY_SOURCE,
		network: NETWORK,
		balancer: BALANCER,
		runtime: {
			iam: { issuer: 'https://iam.example.com', key: 'proxy-iam-key' },
			clients: {
				acm: {
					// A token repeated answers the certificate it requested, as ACM does within its hour.
					requestCertificate: async ({ host, token }) => {
						const index = this.requests.findIndex((request) => request.token === token)
						const number = index === -1 ? this.requests.length + 1 : index + 1
						if (index === -1) this.requests.push({ host, token })
						const arn = `arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
						if (index === -1) this.certificates.set(arn, { arn, host, status: 'PENDING_VALIDATION', validation: null, inUseBy: [] })
						return arn
					},
					describeCertificate: async (arn) => this.certificates.get(arn) ?? null,
				},
				elb: {
					describeRules: async () => this.rules,
					targetGroupAttached: async () => this.attached,
				},
				codeBuild: {
					startBuild: async (start) => {
						this.calls.push('startBuild')
						return { id: `${start.project}:${start.token}`, status: 'in_progress', phase: 'QUEUED', log: null }
					},
					findBuild: async () => null,
					getBuild: async (id): Promise<CodeBuildBuild> => {
						this.calls.push('getBuild')
						const pending = this.pendingReads > 0
						this.pendingReads -= 1
						return { id, status: pending ? 'in_progress' : 'succeeded', phase: null, log: null }
					},
				},
				ecr: {
					findImage: async () => {
						this.calls.push('findImage')
						return { digest: DIGEST, tags: [`run-${TOKEN}`], pushedAt: new Date() }
					},
				},
				ecs: {
					registerTaskDefinition: async (definition) => {
						this.calls.push('registerTaskDefinition')
						return { arn: 'arn:aws:ecs:eu-central-1:123456789012:task-definition/ns_shared_prod_proxy:1', family: definition.family, revision: 1 }
					},
					createService: async () => {
						this.calls.push('createService')
						this.created = true
						return { ...service, currentDeploymentArn: this.answeredDeployment }
					},
					updateService: async () => {
						this.calls.push('updateService')
						return { ...service, currentDeploymentArn: this.answeredDeployment }
					},
					// None until created; then a current deployment in the state `rollouts` says, read by read. `unseen` is
					// ECS lagging the update: the current deployment is still the older revision's, and successful. A stale read
					// names the deployment before the answered one.
					describeService: async () => {
						if (!this.created) return null
						this.current = this.rollouts.shift() ?? 'successful'
						const stale = this.staleReads > 0
						if (stale) this.staleReads -= 1
						// ECS names no current deployment: the service's own deployments say how the rollout stands.
						if (this.unnamed) {
							const rolloutState = this.current === 'successful' ? 'completed' : this.current === 'rollback_in_progress' ? 'failed' : 'in_progress'
							return { ...service, currentDeploymentArn: null, deployments: [deploymentRow('primary', rolloutState), ...this.olderDeployments] }
						}
						return { ...service, currentDeploymentArn: stale ? DEPLOYMENT_ARN : (this.answeredDeployment ?? DEPLOYMENT_ARN) }
					},
					describeServiceDeployment: async (arn) => ({
						arn,
						serviceArn: service.arn,
						status: this.current === 'unseen' ? 'successful' : this.current,
						statusReason: null,
						targetRevisionArn: this.current === 'unseen' ? OLDER_REVISION : REVISION,
					}),
					describeServiceRevision: async (arn) => ({
						arn,
						taskDefinitionArn: arn === OLDER_REVISION
							? 'arn:aws:ecs:eu-central-1:123456789012:task-definition/ns_shared_prod_proxy:0'
							: service.taskDefinitionArn,
					}),
				},
				ssm: {
					putSecret: async () => 1,
					deleteSecret: async (name) => {
						this.calls.push(`deleteSecret ${name}`)
						if (this.deleteFails) throw new AwsError('DeleteParameter', 'ThrottlingException', 400, null, true)
						return true
					},
					listNames: async () => this.parameters,
				},
				s3PartWriter: (): S3PartWriter => ({ partBytes: 8 * 1024 * 1024, writePart: async () => {}, complete: async () => {}, abort: async () => {} }),
				// The namespace's stack serves the template it was last sent; before any, the one of no host rules.
				// The namespace's stack serves; its hosts stack exists once created, and serves the template it was last sent.
				cloudFormation: {
					findStack: async (name) =>
						name === HOSTS_STACK
							? this.template === null ? null : { stackId: HOSTS_STACK_ID, status: 'CREATE_COMPLETE' }
							: { stackId: STACK_ID, status: 'CREATE_COMPLETE' },
					getTemplate: async (name) =>
						name === HOSTS_STACK
							? this.template ?? ''
							: JSON.stringify(awsNamespaceStack({ id: 'shared', env: 'prod' }, installation, NETWORK, BALANCER, 30).template),
					createStack: async ({ name, templateBody }) => {
						if (name !== HOSTS_STACK) throw new Error('the namespace stack exists')
						if (this.hostsRefused) throw new AwsError('CreateStack', 'ValidationError', 400, null, false)
						this.calls.push(`createStack ${name}`)
						this.template = templateBody
						return HOSTS_STACK_ID
					},
					updateStack: async ({ name, templateBody }) => {
						if (this.hostsRefused) throw new AwsError('UpdateStack', 'ValidationError', 400, null, false)
						this.calls.push(`updateStack ${name}`)
						if (name === HOSTS_STACK) this.template = templateBody
						return name === HOSTS_STACK ? HOSTS_STACK_ID : STACK_ID
					},
					describeStack: async (stackId) => {
						const outputs: Readonly<Record<string, string>> = stackId === HOSTS_STACK_ID ? {} : {
							ProxySecurityGroupId: 'sg-0123456789abcdef7',
							ServiceConnectNamespaceArn: 'arn:aws:servicediscovery:eu-central-1:123456789012:namespace/ns-abcdefghij123456',
							ProxyTargetGroupArn: TARGET_GROUP,
						}
						return { stackId, status: 'CREATE_COMPLETE', outputs }
					},
				},
			},
			credentials: () => ({ current: () => Promise.resolve({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', sessionToken: 'session' }) }),
			source: {
				upload: async (upload) => {
					this.calls.push('upload')
					return { commitSha: upload.commitSha, dataFileSha256: await sha256Hex(upload.dataFile.contents) }
				},
			},
			sleep: async (ms) => {
				this.sleeps += 1
				this.clock += ms
			},
			now: () => this.clock,
			pollIntervalMs: 10_000,
			waitMs: 30_000,
		},
	}
	readonly events = { checkpoint: async () => {}, boundary: async () => {} }
	readonly signal = new AbortController().signal
}

const decoded = (namespace: ProviderDeploymentNamespace): AwsNamespaceTarget => awsNamespaceTargetCodec.decode(namespace.target.payload)

describe('republishAwsProxy', () => {
	test("'started' starts the build of the members' manifest and answers unsettled", async () => {
		const fake = new Fake()
		const result = await republishAwsProxy(fake.context, {
			namespace: namespaceOf(PINNED),
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'started',
		})
		expect(result.settled).toBe(false)
		expect(fake.calls).toEqual(['upload', 'startBuild'])
		expect(decoded(result.namespace)).toMatchObject({
			proxyBuildManifestSha256: MANIFEST,
			proxyBuildId: expect.stringContaining('fabrika_ns_shared_prod:'),
		})
	})

	test("'active' follows the build, polling, to its image and sets the service", async () => {
		const fake = new Fake()
		fake.pendingReads = 2
		const result = await republishAwsProxy(fake.context, {
			namespace: namespaceOf(PINNED),
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'active',
		})
		expect(result.settled).toBe(true)
		// The build's own URL parameter goes once it ended, before the service is set.
		expect(fake.calls.map((call) => call.replace(/builds\/[0-9a-f-]{36}\//, 'builds/<token>/'))).toEqual([
			'upload',
			'startBuild',
			'getBuild',
			'getBuild',
			'getBuild',
			'findImage',
			'deleteSecret /fabrika/namespaces/shared/prod/builds/<token>/source-url',
			'registerTaskDefinition',
			'createService',
		])
		expect(fake.sleeps).toBe(2)
		expect(decoded(result.namespace)).toMatchObject({ proxyImageDigest: DIGEST, proxyImageManifestSha256: MANIFEST, proxyServiceUpdated: true })
		expect(decoded(result.namespace).proxyBuildToken).toBeUndefined()
	})

	test('an image of the current manifest is set at once, with no build', async () => {
		const fake = new Fake()
		const built = namespaceOf({ ...PINNED, proxyImageDigest: DIGEST, proxyImageManifestSha256: MANIFEST, proxyImageTrustedProxies: TRUSTED })
		const result = await republishAwsProxy(fake.context, {
			namespace: built,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'started',
		})
		expect(result.settled).toBe(true)
		expect(fake.calls).toEqual(['registerTaskDefinition', 'createService'])
	})

	test("an image of other trusted ranges, or of none, is built again with the balancer's subnets, and is not set meanwhile", async () => {
		const image = { ...PINNED, proxyImageDigest: DIGEST, proxyImageManifestSha256: MANIFEST }
		for (const older of [{ ...image, proxyImageTrustedProxies: '10.0.0.0/16' }, image]) {
			const fake = new Fake()
			const result = await republishAwsProxy(fake.context, {
				namespace: namespaceOf(older),
				members: MEMBERS,
				events: fake.events,
				signal: fake.signal,
				wait: 'started',
			})
			expect(result.settled).toBe(false)
			expect(fake.calls).toEqual(['upload', 'startBuild'])
			expect(decoded(result.namespace)).toMatchObject({ proxyBuildManifestSha256: MANIFEST, proxyBuildTrustedProxies: TRUSTED })
		}
	})

	test('an attempt of other trusted ranges is not followed: one of the current ranges replaces it', async () => {
		const fake = new Fake()
		const result = await republishAwsProxy(fake.context, {
			namespace: namespaceOf({
				...PINNED,
				proxyBuildToken: TOKEN,
				proxyBuildManifestSha256: MANIFEST,
				proxyBuildTrustedProxies: '10.0.0.0/16',
				proxyBuildId: BUILD_ID,
			}),
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'started',
		})
		expect(result.settled).toBe(false)
		expect(fake.calls).not.toContain('getBuild')
		expect(fake.calls).toContain('startBuild')
		expect(decoded(result.namespace).proxyBuildToken).not.toBe(TOKEN)
		expect(decoded(result.namespace).proxyBuildTrustedProxies).toBe(TRUSTED)
	})

	test("a build still running when 'active' runs out of time answers unsettled", async () => {
		const fake = new Fake()
		fake.pendingReads = 100
		const result = await republishAwsProxy(fake.context, {
			namespace: namespaceOf(PINNED),
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'active',
		})
		expect(result.settled).toBe(false)
		expect(fake.calls).not.toContain('findImage')
	})
})

describe("the proxy service's rollout", () => {
	const built = namespaceOf({ ...PINNED, proxyImageDigest: DIGEST, proxyImageManifestSha256: MANIFEST, proxyImageTrustedProxies: TRUSTED })
	const ENV = '/fabrika/namespaces/shared/prod/env'

	test('settles once the deployment of the revision completed, and only then deletes the secrets it no longer names', async () => {
		const fake = new Fake()
		fake.rollouts = ['in_progress']
		// A member that left: its secret is still there, beside the key and the current member's.
		fake.parameters = [`${ENV}/FABRIKA_IAM_KEY`, `${ENV}/${proxySecretVariable('notes@prod')}`, `${ENV}/${proxySecretVariable('gone@prod')}`]
		const result = await republishAwsProxy(fake.context, {
			namespace: built,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'active',
		})
		expect(result.settled).toBe(true)
		expect(fake.sleeps).toBe(1)
		expect(fake.calls.filter((call) => call.startsWith('deleteSecret'))).toEqual([`deleteSecret ${ENV}/${proxySecretVariable('gone@prod')}`])
		expect(decoded(result.namespace)).toMatchObject({ proxyServiceUpdated: true, proxyServiceRolledOut: true })
	})

	test("a rollout still in progress leaves 'started' unsettled, with no secret deleted", async () => {
		const fake = new Fake()
		fake.rollouts = ['in_progress']
		fake.parameters = [`${ENV}/${proxySecretVariable('gone@prod')}`]
		const result = await republishAwsProxy(fake.context, {
			namespace: built,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'started',
		})
		expect(result.settled).toBe(false)
		expect(fake.calls.some((call) => call.startsWith('deleteSecret'))).toBe(false)
		expect(decoded(result.namespace).proxyServiceRolledOut).toBeUndefined()
	})

	test('a rollout the circuit breaker rolled back fails with a stable code, not retryable, and deletes nothing', async () => {
		const fake = new Fake()
		fake.rollouts = ['in_progress', 'rollback_in_progress']
		fake.parameters = [`${ENV}/${proxySecretVariable('gone@prod')}`]
		const failure = await republishAwsProxy(fake.context, {
			namespace: built,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'active',
		})
			.catch((error: unknown) => error)
		expect(failure).toMatchObject({ code: AWS_PROXY_ROLLOUT_FAILED, retryable: false })
		expect(fake.calls.some((call) => call.startsWith('deleteSecret'))).toBe(false)
	})

	test("a read that still shows the older revision's deployment is pending, not a rollback, and deletes nothing yet", async () => {
		const fake = new Fake()
		fake.rollouts = ['unseen', 'unseen']
		fake.parameters = [`${ENV}/${proxySecretVariable('gone@prod')}`]
		const started = await republishAwsProxy(fake.context, {
			namespace: built,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'started',
		})
		expect(started.settled).toBe(false)
		expect(fake.calls.some((call) => call.startsWith('deleteSecret'))).toBe(false)
		// The next read still lags, the one after shows the revision's deployment successful.
		const active = await republishAwsProxy(fake.context, {
			namespace: started.namespace,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'active',
		})
		expect(active.settled).toBe(true)
		expect(fake.calls.filter((call) => call.startsWith('deleteSecret'))).toEqual([`deleteSecret ${ENV}/${proxySecretVariable('gone@prod')}`])
	})

	test("a balancer added on the same revision is followed by the update's own deployment, not the older successful one", async () => {
		const fake = new Fake()
		// Created before any rule forwards to the target group, and rolled out so.
		fake.attached = false
		fake.answeredDeployment = DEPLOYMENT_ARN
		const first = await republishAwsProxy(fake.context, {
			namespace: built,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'active',
		})
		expect(decoded(first.namespace)).toMatchObject({
			proxyServiceUnbalanced: true,
			proxyServiceRolledOut: true,
			proxyServiceDeploymentArn: DEPLOYMENT_ARN,
		})

		// A rule now forwards there: the same revision is updated with the balancer, and ECS answers a new deployment, while
		// the service's next read still names the older one, successful, of the same revision.
		const NEWER = 'arn:aws:ecs:eu-central-1:123456789012:service-deployment/fabrika-apps/ns_shared_prod_proxy/deployment2'
		fake.attached = true
		fake.answeredDeployment = NEWER
		// Both reads of the pass lag: the service's before the update, and the rollout's after it.
		fake.staleReads = 2
		const started = await republishAwsProxy(fake.context, {
			namespace: first.namespace,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'started',
		})
		expect(fake.calls.filter((call) => call === 'updateService')).toHaveLength(1)
		expect(started.settled).toBe(false)
		const pending = decoded(started.namespace)
		expect(pending.proxyServiceRolledOut).toBeUndefined()
		expect(pending.proxyServiceUnbalanced).toBeUndefined()
		expect(pending.proxyServiceDeploymentArn).toBe(NEWER)

		// The read that names the update's deployment settles it.
		const active = await republishAwsProxy(fake.context, {
			namespace: started.namespace,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'active',
		})
		expect(active.settled).toBe(true)
		expect(fake.calls.filter((call) => call === 'updateService')).toHaveLength(1)
	})

	test("with no current service deployment named, the service's primary deployment of the revision gives the verdict", async () => {
		// A live namespace (2026-12-03): `CreateService` answered no current service deployment, and the service named none
		// once its only deployment completed, so a reconcile polled until its wait ran out.
		const settled = new Fake()
		settled.unnamed = true
		settled.rollouts = ['in_progress']
		const result = await republishAwsProxy(settled.context, {
			namespace: built,
			members: MEMBERS,
			events: settled.events,
			signal: settled.signal,
			wait: 'active',
		})
		expect(result.settled).toBe(true)
		expect(settled.sleeps).toBe(1)
		expect(decoded(result.namespace)).toMatchObject({ proxyServiceRolledOut: true })

		// An older deployment still running, or a primary one of another revision, is not settled yet.
		for (const older of [deploymentRow('active', 'completed'), deploymentRow('draining', null)]) {
			const replacing = new Fake()
			replacing.unnamed = true
			replacing.olderDeployments = [older]
			const pending = await republishAwsProxy(replacing.context, {
				namespace: built,
				members: MEMBERS,
				events: replacing.events,
				signal: replacing.signal,
				wait: 'started',
			})
			expect(pending.settled, older.status).toBe(false)
		}

		// Failed by the circuit breaker: the stable code, not retryable.
		const failed = new Fake()
		failed.unnamed = true
		failed.rollouts = ['rollback_in_progress']
		const failure = await republishAwsProxy(failed.context, {
			namespace: built,
			members: MEMBERS,
			events: failed.events,
			signal: failed.signal,
			wait: 'active',
		})
			.catch((error: unknown) => error)
		expect(failure).toMatchObject({ code: AWS_PROXY_ROLLOUT_FAILED, retryable: false })
	})

	test('a service that is gone drops the update, and the next read of the same wait creates it again', async () => {
		const fake = new Fake()
		const set = await republishAwsProxy(fake.context, { namespace: built, members: MEMBERS, events: fake.events, signal: fake.signal, wait: 'started' })
		const { proxyServiceRolledOut: _rolled, ...unrolled } = decoded(set.namespace)
		// Deleted out of band after its update was recorded.
		const gone = new Fake()
		const started = await republishAwsProxy(gone.context, {
			namespace: namespaceOf(unrolled),
			members: MEMBERS,
			events: gone.events,
			signal: gone.signal,
			wait: 'started',
		})
		expect(started.settled).toBe(false)
		expect(decoded(started.namespace).proxyServiceUpdated).toBeUndefined()
		const active = await republishAwsProxy(gone.context, {
			namespace: started.namespace,
			members: MEMBERS,
			events: gone.events,
			signal: gone.signal,
			wait: 'active',
		})
		expect(active.settled).toBe(true)
		expect(gone.calls).toContain('createService')
	})

	test('a failed delete fails the pass retryably and records no rollout, so the next pass deletes again', async () => {
		const fake = new Fake()
		fake.deleteFails = true
		fake.parameters = [`${ENV}/${proxySecretVariable('gone@prod')}`]
		const failure = await republishAwsProxy(fake.context, {
			namespace: built,
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'active',
		})
			.catch((error: unknown) => error)
		expect(failure).toMatchObject({ retryable: true })
	})

	test('members other than the ones the revision was set for delete nothing', async () => {
		const fake = new Fake()
		const set = await republishAwsProxy(fake.context, { namespace: built, members: MEMBERS, events: fake.events, signal: fake.signal, wait: 'started' })
		const { proxyServiceRolledOut: _rolled, ...unrolled } = decoded(set.namespace)
		const follower = new Fake()
		follower.created = true
		follower.parameters = [`${ENV}/${proxySecretVariable('notes@prod')}`]
		const failure = await followAwsProxyRollout({
			namespace: namespaceOf(unrolled),
			members: [],
			installation,
			proxySource: PROXY_SOURCE,
			iam: follower.context.runtime.iam,
			clients: follower.context.runtime.clients,
			events: follower.events,
			signal: follower.signal,
		})
			.catch((error: unknown) => error)
		expect(failure).toMatchObject({ retryable: false })
		expect(follower.calls.some((call) => call.startsWith('deleteSecret'))).toBe(false)
	})
})

describe("the hosts on the installation's listener", () => {
	const built = namespaceOf({ ...PINNED, proxyImageDigest: DIGEST, proxyImageManifestSha256: MANIFEST, proxyImageTrustedProxies: TRUSTED })
	/** The hosts stack's rules as `<host>@<priority>`, from the template it was last sent. */
	const served = (template: string | null): readonly string[] => {
		const parsed: unknown = JSON.parse(template === null || template === '' ? '{}' : template)
		const resources = typeof parsed === 'object' && parsed !== null && 'Resources' in parsed ? parsed.Resources : {}
		return Object.values(typeof resources === 'object' && resources !== null ? resources : {}).flatMap((resource: unknown) => {
			const text = JSON.stringify(resource)
			if (!text.includes('AWS::ElasticLoadBalancingV2::ListenerRule')) return []
			const host = /"Values":\["([^"]+)"\]/.exec(text)?.[1]
			const priority = /"Priority":(\d+)/.exec(text)?.[1]
			return [`${host}@${priority}`]
		})
	}
	const run = (fake: Fake, namespace: ProviderDeploymentNamespace, members: readonly ProviderNamespaceMember[]) =>
		republishAwsProxy(fake.context, { namespace, members, events: fake.events, signal: fake.signal, wait: 'started' })
	const otherRule = (priority: number, host: string, targetGroups: readonly string[]): ListenerRule => ({
		arn: `${LISTENER.replace(':listener/', ':listener-rule/')}/${String(priority).padStart(16, '0')}`,
		priority,
		hosts: [host],
		targetGroups,
	})
	const THEIRS = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/fabri-Proxy-5E6F7A8B/fedcba9876543210'

	test('an issued certificate puts its host on the listener through the hosts stack; the host leaving takes it off', async () => {
		const fake = new Fake()
		const pending = await run(fake, built, MEMBERS)
		// Pending: nothing on the listener, and no hosts stack created for nothing.
		expect(fake.calls.filter((call) => call.includes(HOSTS_STACK))).toEqual([])
		const [certificate] = decoded(pending.namespace).proxyCertificates ?? []
		const arn = certificate?.arn ?? ''
		fake.certificates.set(arn, { arn, host: 'notes.example.com', status: 'ISSUED', validation: null, inUseBy: [] })

		const issued = await run(fake, pending.namespace, MEMBERS)
		const priority = decoded(issued.namespace).proxyCertificates?.[0]?.priority
		expect(priority).toMatch(/^[1-9]\d{0,4}$/)
		expect(fake.calls).toContain(`createStack ${HOSTS_STACK}`)
		expect(served(fake.template)).toEqual([`notes.example.com@${priority}`])
		expect(fake.template).toContain(TARGET_GROUP)
		expect(decoded(issued.namespace).proxyHostsFailure).toBeUndefined()

		// The host leaves: its rule and listener certificate leave the hosts stack, its entry is marked for the operator.
		const leaving = await run(fake, issued.namespace, [])
		expect(served(fake.template)).toEqual([])
		expect(decoded(leaving.namespace).proxyCertificates?.map((entry) => [entry.host, entry.priority, entry.departed])).toEqual([
			['notes.example.com', undefined, true],
		])
		// The operator deleted it: the next pass forgets it. Nothing here ever deletes one.
		fake.certificates.delete(arn)
		const gone = await republishAwsProxy(fake.context, {
			namespace: leaving.namespace,
			members: [],
			events: fake.events,
			signal: fake.signal,
			wait: 'started',
		})
		expect(decoded(gone.namespace).proxyCertificates).toBeUndefined()
	})

	test("a host's recorded priority another rule took is chosen anew before the stack is rendered", async () => {
		const fake = new Fake()
		const arn = 'arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-4000-8000-000000000009'
		fake.certificates.set(arn, { arn, host: 'notes.example.com', status: 'ISSUED', validation: null, inUseBy: [] })
		const recorded = namespaceOf({
			...PINNED,
			proxyImageDigest: DIGEST,
			proxyImageManifestSha256: MANIFEST,
			proxyImageTrustedProxies: TRUSTED,
			proxyCertificates: [{ host: 'notes.example.com', arn, status: 'ISSUED', priority: '7' }],
		})
		fake.rules = [otherRule(7, 'other.example.com', [THEIRS])]
		const moved = await run(fake, recorded, MEMBERS)
		const priority = decoded(moved.namespace).proxyCertificates?.[0]?.priority
		expect(priority).not.toBe('7')
		expect(served(fake.template)).toEqual([`notes.example.com@${priority}`])
	})

	const issuedFor = (fake: Fake, host: string): ProviderDeploymentNamespace => {
		const arn = 'arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-4000-8000-000000000009'
		fake.certificates.set(arn, { arn, host, status: 'ISSUED', validation: null, inUseBy: [] })
		return namespaceOf({
			...PINNED,
			proxyImageDigest: DIGEST,
			proxyImageManifestSha256: MANIFEST,
			proxyImageTrustedProxies: TRUSTED,
			proxyCertificates: [{ host, arn, status: 'ISSUED' }],
		})
	}

	test('a host another namespace already routes is not taken over: it is marked a conflict, and the rest of the pass runs', async () => {
		const fake = new Fake()
		// Another namespace routed notes.example.com first, to its own target group.
		fake.rules = [otherRule(3, 'notes.example.com', [THEIRS])]
		const result = await run(fake, issuedFor(fake, 'notes.example.com'), MEMBERS)
		expect(served(fake.template)).toEqual([])
		expect(decoded(result.namespace).proxyCertificates?.[0]).toMatchObject({ host: 'notes.example.com', listenerConflict: true })
		expect(decoded(result.namespace).proxyCertificates?.[0]?.priority).toBeUndefined()
		// The proxy's service is still set: the conflict holds back the host alone.
		expect(decoded(result.namespace).proxyServiceUpdated).toBe(true)
		// Once the other rule is gone, the next pass serves it and clears the mark.
		fake.rules = []
		const freed = await run(fake, result.namespace, MEMBERS)
		expect(decoded(freed.namespace).proxyCertificates?.[0]?.listenerConflict).toBeUndefined()
		expect(served(fake.template)).toHaveLength(1)
	})

	test("a wildcard rule, or one of the installation's own hosts, is a conflict too", async () => {
		const wildcard = new Fake()
		wildcard.rules = [otherRule(4, '*.example.com', [THEIRS])]
		const caught = await run(wildcard, issuedFor(wildcard, 'notes.example.com'), MEMBERS)
		expect(decoded(caught.namespace).proxyCertificates?.[0]?.listenerConflict).toBe(true)
		const reserved = new Fake()
		const onConsoleHost: readonly ProviderNamespaceMember[] = MEMBERS.map((member) => ({ ...member, domain: 'console.example.com' }))
		const held = await run(reserved, issuedFor(reserved, 'console.example.com'), onConsoleHost)
		expect(decoded(held.namespace).proxyCertificates?.[0]?.listenerConflict).toBe(true)
		expect(served(reserved.template)).toEqual([])
	})

	test('a hosts stack CloudFormation refuses is recorded and shown, never a failed pass; the next pass applies it', async () => {
		const fake = new Fake()
		fake.hostsRefused = true
		const refused = await run(fake, issuedFor(fake, 'notes.example.com'), MEMBERS)
		expect(decoded(refused.namespace).proxyHostsFailure).toBe('failed')
		// The proxy's build and rollout went on as ever.
		expect(decoded(refused.namespace).proxyServiceUpdated).toBe(true)
		fake.hostsRefused = false
		const applied = await run(fake, refused.namespace, MEMBERS)
		expect(decoded(applied.namespace).proxyHostsFailure).toBeUndefined()
		expect(served(fake.template)).toHaveLength(1)
	})

	test('a listener whose default action forwards to this namespace serves none of its hosts, and says so', async () => {
		const fake = new Fake()
		fake.rules = [{ arn: `${LISTENER.replace(':listener/', ':listener-rule/')}/default`, priority: 'default', hosts: [], targetGroups: [TARGET_GROUP] }]
		const result = await run(fake, issuedFor(fake, 'notes.example.com'), MEMBERS)
		expect(decoded(result.namespace).proxyHostsFailure).toBe('defaultForwards')
		expect(served(fake.template)).toEqual([])
	})
})

describe('withAwsProxyRepublish', () => {
	const base = (seen: string[]): ProviderNamespaceCapabilities => ({
		normalize: (namespace) => namespace,
		namespaceResourceClaims: () => [],
		registrationResourceClaims: () => [],
		provision: async (input) => {
			seen.push('provision')
			return input.namespace
		},
		reconcile: async (input) => {
			seen.push('reconcile')
			return input.namespace
		},
	})
	const mutation = (namespace: ProviderDeploymentNamespace, fake: Fake) => ({ namespace, members: MEMBERS, signal: fake.signal, events: fake.events })

	test('provision stays the stack alone, and a reconcile of a namespace with no member and no proxy calls nothing of it', async () => {
		const fake = new Fake()
		const seen: string[] = []
		const capabilities = withAwsProxyRepublish(base(seen), fake.context)
		await capabilities.provision(mutation(namespaceOf(PINNED), fake))
		await capabilities.reconcile({ ...mutation(namespaceOf(PINNED), fake), members: [] })
		expect(seen).toEqual(['provision', 'reconcile'])
		expect(fake.calls).toEqual([])
		expect(capabilities.republish).toBeDefined()
	})

	test('a reconcile publishes a member change Control queued it for: an image of an older manifest is built again', async () => {
		// The change a busy namespace could not publish (`NamespaceProxyBusyError`): the service runs an older manifest's image.
		const fake = new Fake()
		const older = namespaceOf({
			...PINNED,
			proxyImageDigest: `sha256:${'d'.repeat(64)}`,
			proxyImageManifestSha256: 'e'.repeat(64),
			proxyServiceTaskDefinitionArn: 'arn:aws:ecs:eu-central-1:123456789012:task-definition/ns_shared_prod_proxy:1',
			proxyServiceFingerprint: 'f'.repeat(64),
			proxyServiceUpdated: true,
		})
		const reconciled = await withAwsProxyRepublish(base([]), fake.context).reconcile(mutation(older, fake))
		expect(fake.calls.map((call) => call.replace(/builds\/[0-9a-f-]{36}\//, 'builds/<token>/'))).toEqual([
			'upload',
			'startBuild',
			'getBuild',
			'findImage',
			'deleteSecret /fabrika/namespaces/shared/prod/builds/<token>/source-url',
			'registerTaskDefinition',
			'createService',
		])
		expect(decoded(reconciled)).toMatchObject({ proxyImageDigest: DIGEST, proxyImageManifestSha256: MANIFEST, proxyServiceUpdated: true })

		// The last member's removal converges too: a recorded image and no member builds the proxy of none.
		const emptied = new Fake()
		await withAwsProxyRepublish(base([]), emptied.context).reconcile({ ...mutation(older, emptied), members: [] })
		expect(emptied.calls).toContain('startBuild')
	})

	test('a reconcile of a converged namespace reads the stack and makes no proxy call', async () => {
		const fake = new Fake()
		const set = await republishAwsProxy(fake.context, {
			namespace: namespaceOf({ ...PINNED, proxyImageDigest: DIGEST, proxyImageManifestSha256: MANIFEST, proxyImageTrustedProxies: TRUSTED }),
			members: MEMBERS,
			events: fake.events,
			signal: fake.signal,
			wait: 'started',
		})
		const again = new Fake()
		expect(await withAwsProxyRepublish(base([]), again.context).reconcile(mutation(set.namespace, again))).toEqual(set.namespace)
		expect(again.calls).toEqual([])
	})

	test('a reconcile carries on a build in flight: to the service when it ends, or a retryable failure when it does not', async () => {
		const inFlight = namespaceOf({ ...PINNED, proxyBuildToken: TOKEN, proxyBuildManifestSha256: MANIFEST, proxyBuildId: BUILD_ID })
		const settles = new Fake()
		const reconciled = await withAwsProxyRepublish(base([]), settles.context).reconcile(mutation(inFlight, settles))
		expect(decoded(reconciled)).toMatchObject({ proxyImageDigest: DIGEST, proxyServiceUpdated: true })

		const stays = new Fake()
		stays.pendingReads = 100
		await expect(withAwsProxyRepublish(base([]), stays.context).reconcile(mutation(inFlight, stays))).rejects.toMatchObject({
			code: AWS_PROXY_PENDING,
			retryable: true,
		})
	})

	test("republish answers Control's result, settled only once the service is set", async () => {
		const fake = new Fake()
		const capabilities = withAwsProxyRepublish(base([]), fake.context)
		const result = await capabilities.republish?.({ ...mutation(namespaceOf(PINNED), fake), wait: 'started' })
		expect(result?.settled).toBe(false)
	})
})
