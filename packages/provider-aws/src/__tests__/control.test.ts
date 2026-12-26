// The AWS `ControlProvider` over fakes of its AWS calls and of Control's source: a deploy derives every resource of the
// environment from its application id and environment, writes the secrets as the run's own version of the environment's
// secret and names each by key and that version in the task, uploads the run's commit in parts, moves the secret's
// current version by compare-and-swap, lets go of what no revision reads (an earlier release's parameters included),
// never lets a value reach a log, and refuses before any call (and before publication) what this version does not
// deploy. A cancel goes to the shared run.

import { contractDigest } from '@fabrika/auth-core'
import type {
	JsonValue,
	ProviderApprovedAccess,
	ProviderDeployInput,
	ProviderDeploymentNamespace,
	ProviderEnvironment,
	ProviderRunEvents,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import type { EcsNetwork, EcsService, EcsServiceConnect, EcsServiceConnectClient } from '../aws/ecs'
import { AwsError } from '../aws/transport'
import { awsAppArtifactCodec, type AwsAppTarget, awsAppTargetCodec, awsNamespaceTargetCodec } from '../codecs'
import {
	type AwsControlClients,
	type AwsControlProviderOptions,
	awsEnvironmentResources,
	type AwsSourcePort,
	awsSourceRepository,
	awsTaskValues,
	createAwsControlProvider,
} from '../control'
import { awsEnvironmentStack } from '../environment-stack'

const COMMIT = 'c'.repeat(40)
const TOKEN = '0f1e2d3c-4b5a-4968-8776-655443322110'
const BUILD_ID = `fabrika-build:${TOKEN}`
const REVISION = 'arn:aws:ecs:eu-central-1:123456789012:task-definition/notes_prod:42'
const DEPLOYMENT = 'arn:aws:ecs:eu-central-1:123456789012:service-deployment/fabrika-apps/notes_prod/r2ZTbPmlNM0uqVbg2nTT4'
const SERVICE_ARN = 'arn:aws:ecs:eu-central-1:123456789012:service/fabrika-apps/notes_prod'
const BASE_IMAGE = `oven/bun:1.4.4-alpine@sha256:${'b'.repeat(64)}`
/** Control's run ids (UUIDv7): the oldest first; `RUN` is the deploy's own. */
const OLDEST = '01900000-0000-7000-8000-000000000001'
const OLDER = '01900000-0000-7000-8000-000000000002'
const PREVIOUS = '01900000-0000-7000-8000-000000000003'
const RUN = '01900000-0000-7000-8000-000000000009'
/** A run after the deploy's own, which a concurrent deploy may be. */
const LATER = '01900000-0000-7000-8000-00000000000a'
const ENV_PATH = '/fabrika/apps/notes/prod/env'
/** The environment's secret, and its first version, which `ensureSecret` created holding `{}`: no run's. */
const SECRET_ARN = 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:fabrika/apps/notes/prod-AbC123'
const INITIAL = 'initial-0f1e2d3c-4b5a-4968-8776-655443322110'
const label = (runId: string): string => `fabrika-run-${runId}`

const target: AwsAppTarget = {
	accountId: '123456789012',
	region: 'eu-central-1',
	cluster: 'fabrika-apps',
	sourcesBucket: 'fabrika-sources-123456789012',
}
const network = { vpcId: 'vpc-0123456789abcdef0', subnets: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1'], publicIp: true }
/** The security group the environment's stack names as its output. */
const SECURITY_GROUP = 'sg-0123456789abcdef9'
/** The installation's proxy source: every namespace's pin names its repository. */
const PROXY_SOURCE = { repository: { owner: 'contember', name: 'fabrika-platform' }, commitSha: '0123456789abcdef0123456789abcdef01234567' }
/** The namespace the environment is placed in, and what its stack names. */
const PROXY_GROUP = 'sg-0123456789abcdef7'
const SERVICE_CONNECT = 'arn:aws:servicediscovery:eu-central-1:123456789012:namespace/ns-abcdefghij123456'
const namespacePinnedTo = (proxyCommitSha: string): ProviderDeploymentNamespace => ({
	id: 'shared',
	env: 'prod',
	target: {
		provider: 'aws',
		version: 1,
		payload: awsNamespaceTargetCodec.encode({
			accountId: '123456789012',
			region: 'eu-central-1',
			stackName: 'fabrika-ns-6-shared-prod',
			sizing: 'cheap',
			proxyRepository: 'contember/fabrika-platform',
			proxyCommitSha,
		}),
	},
})
const NAMESPACE = namespacePinnedTo(PROXY_SOURCE.commitSha)
/** The notes contract without what this version refuses: a database, jobs, file collections. */
const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {} }
const access: ProviderApprovedAccess = { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.1' }

const environmentOf = (change: Partial<ProviderEnvironment> = {}): ProviderEnvironment => ({
	appId: 'notes',
	env: 'prod',
	target: { provider: 'aws', version: 1, payload: awsAppTargetCodec.encode(target) },
	artifact: { provider: 'aws', version: 1, payload: awsAppArtifactCodec.encode({ contractDigest: contractDigest(contract), healthPath: '/healthz' }) },
	access,
	namespace: NAMESPACE,
	...change,
})

class Recorder implements ProviderRunEvents {
	readonly lines: string[] = []
	log(line: string): void {
		this.lines.push(line)
	}
	async externalId(): Promise<void> {}
	async checkpoint(): Promise<void> {}
	async boundary(): Promise<void> {}
}

/**
 * Fakes of every call, each recorded; the parameters an earlier release left in Parameter Store, three earlier runs'
 * and one of another form; and the environment's secret, its first version current.
 */
class Fake {
	readonly calls: string[] = []
	readonly networks: EcsNetwork[] = []
	readonly connects: (EcsServiceConnect | EcsServiceConnectClient)[] = []
	readonly parameters = new Map<string, string>([
		[`${ENV_PATH}/${OLDEST}.API_TOKEN`, 'oldest'],
		[`${ENV_PATH}/${OLDER}.API_TOKEN`, 'older'],
		[`${ENV_PATH}/${PREVIOUS}.API_TOKEN`, 'previous'],
		[`${ENV_PATH}/LEGACY`, 'not a run parameter'],
	])
	readonly registered: { family: string; environment: Readonly<Record<string, string>>; secrets: Readonly<Record<string, string>> }[] = []
	readonly uploads: string[] = []
	/** The environment stack's read refused: the deploy fails before anything of the run exists. */
	stackRefused = false
	/** The namespace has no stack yet. */
	namespaceAbsent = false
	expiresAt: number | undefined = undefined
	buildStatus: 'succeeded' | 'failed' = 'succeeded'
	rolloutStatus: 'successful' | 'rollback_successful' = 'successful'
	/** A parameter whose write fails, by the secret's name. */
	failPut: string | null = null
	/** The secret's versions, each with its labels and its JSON text. */
	readonly versions = new Map<string, { labels: Set<string>; text: string }>([[INITIAL, { labels: new Set(['AWSCURRENT']), text: '{}' }]])
	/** The secret does not exist yet: `ensureSecret` creates it. */
	secretAbsent = false
	/** The run's version write fails. */
	failVersion = false
	/** How many moves of `AWSCURRENT` another deploy wins: each moves it onto `racer`'s version just before this one's. */
	racedMoves = 0
	/** Which version a concurrent deploy moves `AWSCURRENT` onto when it wins a race. */
	racer: string = INITIAL

	/** The versions that carry `label`. */
	holders(label: string): string[] {
		return [...this.versions].filter(([, version]) => version.labels.has(label)).map(([id]) => id)
	}

	readonly source: AwsSourcePort = {
		resolve: async (input) => {
			this.calls.push(`resolve ${input.repository.owner}/${input.repository.name} ${input.requestedRef}`)
			return { commitSha: COMMIT }
		},
		upload: async (input) => {
			this.uploads.push(`${input.repository.owner}/${input.repository.name}@${input.commitSha} ${input.archive.kind}`)
			await input.parts.complete({ last: new Uint8Array([1]), parts: 1, bytes: 1 }, input.signal)
			return { commitSha: input.commitSha }
		},
	}

	private service(): EcsService {
		return {
			name: 'notes_prod',
			arn: SERVICE_ARN,
			status: 'active',
			taskDefinitionArn: REVISION,
			deployments: [],
			currentDeploymentArn: DEPLOYMENT,
			network: { subnets: ['subnet-0123456789abcdef0'], securityGroups: ['sg-0123456789abcdef0'], publicIp: false },
			events: [],
		}
	}

	readonly clients = (_target: AwsAppTarget): AwsControlClients => ({
		// No deploy asks for a certificate: a namespace's republish does (`proxy-republish.test.ts`).
		acm: {
			requestCertificate: async () => {
				throw new Error('no certificate is requested here')
			},
			describeCertificate: async () => null,
		},
		elb: { describeRules: async () => [], targetGroupAttached: async () => true },
		ecr: {
			ensureRepository: async (name) => {
				this.calls.push(`ensureRepository ${name}`)
				return { name, uri: `123456789012.dkr.ecr.eu-central-1.amazonaws.com/${name}`, arn: `arn:aws:ecr:eu-central-1:123456789012:repository/${name}` }
			},
			keepNewestImages: async () => {},
			findImage: async () => ({ digest: `sha256:${'a'.repeat(64)}`, tags: [`run-${TOKEN}`], pushedAt: new Date() }),
		},
		codeBuild: {
			startBuild: async (start) => {
				this.calls.push('startBuild')
				this.calls.push(`project ${start.project}`)
				return { id: BUILD_ID, status: 'in_progress', phase: 'QUEUED', log: null }
			},
			findBuild: async (project, token) => {
				this.calls.push(`findBuild ${project} ${token}`)
				return null
			},
			getBuild: async (id) => ({ id, status: this.buildStatus, phase: 'COMPLETED', log: null }),
			stopBuild: async (id) => {
				this.calls.push(`stopBuild ${id}`)
				return null
			},
		},
		ecs: {
			registerTaskDefinition: async (definition) => {
				const server = definition.containers[0]
				this.registered.push({ family: definition.family, environment: server?.environment ?? {}, secrets: server?.secrets ?? {} })
				return { arn: REVISION, family: definition.family, revision: 42 }
			},
			createService: async (create) => {
				this.calls.push(`createService ${create.cluster}/${create.service}`)
				return { ...this.service(), taskDefinitionArn: create.taskDefinitionArn }
			},
			updateService: async (address, taskDefinitionArn, network, serviceConnect) => {
				this.calls.push(`updateService ${address.cluster}/${address.service}`)
				this.networks.push(network)
				this.connects.push(serviceConnect)
				return { ...this.service(), taskDefinitionArn }
			},
			describeService: async () => this.service(),
			describeServiceDeployment: async (arn) => ({
				arn,
				serviceArn: SERVICE_ARN,
				status: this.rolloutStatus,
				statusReason: null,
				targetRevisionArn: null,
			}),
			describeServiceRevision: async () => null,
			listServiceDeployments: async () => [],
			runTask: async () => {
				throw new Error('no init task without a database')
			},
			describeTask: async () => null,
		},
		logs: { readForward: async () => null },
		ssm: {
			putSecret: async (name, value) => {
				if (this.failPut !== null && name.endsWith(`.${this.failPut}`)) throw new Error('the write failed')
				this.calls.push(`putSecret ${name}`)
				this.parameters.set(name, value)
				return 1
			},
			deleteSecret: async (name) => {
				this.calls.push(`deleteSecret ${name}`)
				return this.parameters.delete(name)
			},
			listNames: async (path) => [...this.parameters.keys()].filter((name) => name.startsWith(`${path}/`)).sort(),
		},
		secretsManager: {
			findSecret: async ({ name }) => {
				this.calls.push(`findSecret ${name}`)
				return this.secretAbsent ? null : SECRET_ARN
			},
			ensureSecret: async ({ name }) => {
				this.calls.push(`ensureSecret ${name}`)
				this.secretAbsent = false
				return SECRET_ARN
			},
			putVersion: async ({ secretArn, versionId, label: stage, values }) => {
				if (secretArn !== SECRET_ARN) throw new Error('another secret')
				if (this.failVersion) throw new AwsError('PutSecretValue', 'InternalServiceError', 500, null, true)
				// Secrets Manager's bound: 20 labels across a secret's versions, the new one's included.
				const labels = [...this.versions.values()].reduce((count, version) => count + version.labels.size, 0)
				if (labels + 1 > 20) throw new AwsError('PutSecretValue', 'LimitExceededException', 400, null, false)
				this.calls.push(`putVersion ${versionId} ${stage}`)
				// A repeat under an existing id with the same text does nothing at all, its labels included (as AWS documents).
				if (this.versions.get(versionId)?.text === JSON.stringify(values)) return
				for (const version of this.versions.values()) version.labels.delete(stage)
				this.versions.set(versionId, { labels: new Set([stage]), text: JSON.stringify(values) })
			},
			labelledVersions: async () =>
				[...this.versions]
					.filter(([, version]) => version.labels.size > 0)
					.map(([versionId, version]) => ({ versionId, labels: [...version.labels].sort() })),
			moveLabel: async ({ label: stage, to, from }) => {
				this.calls.push(`moveLabel ${stage} ${from ?? '-'} ${to ?? '-'}`)
				if (stage === 'AWSCURRENT' && this.racedMoves > 0) {
					// Another deploy moves it first, onto another version than the one this move names, so this move is refused.
					this.racedMoves--
					for (const version of this.versions.values()) version.labels.delete('AWSCURRENT')
					this.versions.get(this.racer === from ? INITIAL : this.racer)?.labels.add('AWSCURRENT')
				}
				const holder = this.holders(stage)[0] ?? null
				if (holder !== from) throw new AwsError('UpdateSecretVersionStage', 'InvalidParameterException', 400, null, false)
				if (from !== null) this.versions.get(from)?.labels.delete(stage)
				if (to !== null) this.versions.get(to)?.labels.add(stage)
			},
		},
		s3PartWriter: () => ({ partBytes: 8 * 1024 * 1024, writePart: async () => {}, complete: async () => {}, abort: async () => {} }),
		// The environment's stack exists and holds the rendered template: the deploy reads it and changes nothing.
		cloudFormation: {
			findStack: async (name) => {
				this.calls.push(`findStack ${name}`)
				if (this.stackRefused && name.startsWith('fabrika-app-')) throw new AwsError('ListStacks', 'AccessDenied', 403, null, false)
				if (this.namespaceAbsent && name.startsWith('fabrika-ns-')) return null
				return { stackId: `arn:aws:cloudformation:eu-central-1:123456789012:stack/${name}/0f1e2d3c`, status: 'CREATE_COMPLETE' }
			},
			// One answer for both stacks: the environment's outputs and the namespace's.
			describeStack: async (stackId) => ({
				stackId,
				status: 'CREATE_COMPLETE',
				outputs: {
					SecurityGroupId: SECURITY_GROUP,
					ProxySecurityGroupId: PROXY_GROUP,
					ServiceConnectNamespaceArn: SERVICE_CONNECT,
					ProxyTargetGroupArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/fabri-Proxy-1A2B3C4D/0123456789abcdef',
				},
			}),
			getTemplate: async () => JSON.stringify(awsEnvironmentStack('notes', 'prod', target, network, { securityGroupId: PROXY_GROUP }, 30).template),
			createStack: async () => {
				throw new Error('the stack exists')
			},
			updateStack: async () => {
				throw new Error('the stack is current')
			},
		},
	})

	provider() {
		return createAwsControlProvider(this.options())
	}

	options(): AwsControlProviderOptions {
		return {
			credentials: {
				current: async () => ({
					accessKeyId: 'AKIDEXAMPLE',
					secretAccessKey: 'secret',
					...(this.expiresAt === undefined ? {} : { expiresAt: this.expiresAt }),
				}),
			},
			baseImage: BASE_IMAGE,
			installation: target,
			network,
			balancer: {
				securityGroupId: 'sg-0123456789abcdef1',
				vpcCidr: '10.0.0.0/16',
				listenerArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/fabrika/0123456789abcdef/fedcba9876543210',
				installationHosts: ['console.example.com'],
				balancerSubnetCidrs: ['10.0.240.0/24', '10.0.241.0/24'],
			},
			logRetentionDays: 30,
			proxySource: PROXY_SOURCE,
			proxyIam: { issuer: 'https://iam.example.com', key: 'proxy-iam-key' },
			source: this.source,
			clients: this.clients,
			sleep: async () => {},
		}
	}

	envParameters(): string[] {
		return [...this.parameters.keys()].filter((name) => name.startsWith(`${ENV_PATH}/`)).sort()
	}
}

const deployInput = (change: Partial<ProviderDeployInput> = {}): ProviderDeployInput => ({
	runId: RUN,
	app: { id: 'notes', source: { repoUrl: 'https://github.com/Example/Notes.git', ref: COMMIT } },
	environment: environmentOf(),
	secrets: { API_TOKEN: 'token-value' },
	vars: { GREETING: 'hello' },
	managedEnvironment: {
		FABRIKA_APP_ID: { value: 'notes', credential: false },
		FABRIKA_IAM_RPC_KEY: { value: 'rpc-key', credential: true },
		FABRIKA_RELEASE: { value: null, credential: false },
	},
	dryRun: false,
	signal: new AbortController().signal,
	events: new Recorder(),
	...change,
})

describe('the AWS control provider', () => {
	test("a deploy writes the run's whole set as its own version, names each value by key and version, and keeps the rollback's", async () => {
		const fake = new Fake()
		const events = new Recorder()
		const outcome = await fake.provider().deploy(deployInput({ events }))
		expect({ outcome, log: outcome.state === 'succeeded' ? [] : events.lines }).toEqual({
			outcome: { state: 'succeeded', artifactState: 'not_applicable' },
			log: [],
		})
		// One version, the run's own, holding every secret and managed credential; written before the build starts.
		expect(fake.calls.filter((call) => call.startsWith('putVersion'))).toEqual([`putVersion ${RUN} ${label(RUN)}`])
		expect(fake.versions.get(RUN)?.text).toBe(JSON.stringify({ API_TOKEN: 'token-value', FABRIKA_IAM_RPC_KEY: 'rpc-key' }))
		expect(fake.calls.indexOf('ensureSecret fabrika/apps/notes/prod')).toBeLessThan(fake.calls.indexOf(`putVersion ${RUN} ${label(RUN)}`))
		expect(fake.calls.indexOf(`putVersion ${RUN} ${label(RUN)}`)).toBeLessThan(fake.calls.indexOf('startBuild'))
		// The task names each value of exactly that version, so another run's write changes nothing it reads.
		expect(fake.registered).toEqual([{
			family: 'notes_prod',
			// The approved contract's digest, which the application refuses to boot without.
			environment: { FABRIKA_APP_ID: 'notes', GREETING: 'hello', FABRIKA_CONTRACT_DIGEST: access.contractDigest },
			secrets: { API_TOKEN: `${SECRET_ARN}:API_TOKEN::${RUN}`, FABRIKA_IAM_RPC_KEY: `${SECRET_ARN}:FABRIKA_IAM_RPC_KEY::${RUN}` },
		}])
		// After the rollout: the secret's current version is the run's, moved from the version that held it.
		expect(fake.holders('AWSCURRENT')).toEqual([RUN])
		expect(fake.calls).toContain(`moveLabel AWSCURRENT ${INITIAL} ${RUN}`)
		expect(fake.calls.indexOf(`moveLabel AWSCURRENT ${INITIAL} ${RUN}`)).toBeGreaterThan(fake.calls.indexOf('updateService fabrika-apps/notes_prod'))
		// An earlier release's parameters count with the secret's runs: the two newest earlier runs' stay (a rollback's revision
		// reads them), the oldest goes, and a name of another form is left alone.
		expect(fake.envParameters()).toEqual([`${ENV_PATH}/${OLDER}.API_TOKEN`, `${ENV_PATH}/${PREVIOUS}.API_TOKEN`, `${ENV_PATH}/LEGACY`])
		expect(fake.uploads).toEqual([`example/notes@${COMMIT} application`])
		expect(fake.calls).toContain('ensureRepository fabrika/apps/notes/prod')
		// The environment's own build project, never one another environment shares.
		expect(fake.calls).toContain('project fabrika_notes_prod')
		// Its namespace's stack, then its own, are checked before anything of the run is written.
		expect(fake.calls.slice(0, 2)).toEqual(['findStack fabrika-ns-6-shared-prod', 'findStack fabrika-app-5-notes-prod'])
		// No value reaches a call record, a log line or a registered task.
		const seen = JSON.stringify([fake.calls, events.lines, fake.registered])
		for (const value of ['token-value', 'rpc-key']) expect(seen).not.toContain(value)
	})

	test("the secret's runs and an earlier release's parameters are pruned as one: the newest two earlier runs of either stay", async () => {
		const fake = new Fake()
		// Two runs already wrote the secret; the parameters are older still.
		const OLDER_SECRET = '01900000-0000-7000-8000-000000000004'
		const NEWER_SECRET = '01900000-0000-7000-8000-000000000005'
		for (const run of [OLDER_SECRET, NEWER_SECRET]) fake.versions.set(run, { labels: new Set([label(run)]), text: '{}' })
		expect((await fake.provider().deploy(deployInput())).state).toBe('succeeded')
		expect(fake.holders(label(NEWER_SECRET))).toEqual([NEWER_SECRET])
		expect(fake.holders(label(OLDER_SECRET))).toEqual([OLDER_SECRET])
		expect(fake.holders(label(RUN))).toEqual([RUN])
		// Every parameter of a run is gone; the name of another form stays.
		expect(fake.envParameters()).toEqual([`${ENV_PATH}/LEGACY`])
		// With a third secret run newer than both, the oldest secret run's label goes.
		const NEWEST_SECRET = '01900000-0000-7000-8000-000000000006'
		const third = new Fake()
		for (const run of [OLDER_SECRET, NEWER_SECRET, NEWEST_SECRET]) third.versions.set(run, { labels: new Set([label(run)]), text: '{}' })
		expect((await third.provider().deploy(deployInput())).state).toBe('succeeded')
		expect(third.holders(label(OLDER_SECRET))).toEqual([])
		expect(third.holders(label(NEWER_SECRET))).toEqual([NEWER_SECRET])
		expect(third.calls).toContain(`moveLabel ${label(OLDER_SECRET)} ${OLDER_SECRET} -`)
	})

	test('the current version moves by compare-and-swap: a concurrent move is read again, a newer run keeps it', async () => {
		// Another deploy moves it first, onto an older run's version: the move is refused, read again, and made.
		const raced = new Fake()
		raced.versions.set(PREVIOUS, { labels: new Set([label(PREVIOUS)]), text: '{}' })
		raced.racedMoves = 1
		raced.racer = PREVIOUS
		expect((await raced.provider().deploy(deployInput())).state).toBe('succeeded')
		expect(raced.calls.filter((call) => call.startsWith('moveLabel AWSCURRENT'))).toEqual([
			`moveLabel AWSCURRENT ${INITIAL} ${RUN}`,
			`moveLabel AWSCURRENT ${PREVIOUS} ${RUN}`,
		])
		expect(raced.holders('AWSCURRENT')).toEqual([RUN])
		// A later run's version holds it: this run's success leaves it there.
		const newer = new Fake()
		newer.versions.set(LATER, { labels: new Set([label(LATER), 'AWSCURRENT']), text: '{}' })
		newer.versions.get(INITIAL)?.labels.delete('AWSCURRENT')
		expect((await newer.provider().deploy(deployInput())).state).toBe('succeeded')
		expect(newer.holders('AWSCURRENT')).toEqual([LATER])
		expect(newer.calls.filter((call) => call.startsWith('moveLabel AWSCURRENT'))).toEqual([])
		// Moves that keep losing give up with a warning: the run has succeeded, and no task reads by the label.
		const lost = new Fake()
		lost.versions.set(PREVIOUS, { labels: new Set([label(PREVIOUS)]), text: '{}' })
		lost.racedMoves = 5
		lost.racer = PREVIOUS
		const events = new Recorder()
		expect((await lost.provider().deploy(deployInput({ events }))).state).toBe('succeeded')
		expect(events.lines.join('\n')).toContain("the secret's current version stays an earlier run's")
	})

	test('a first deploy creates the secret before it writes the version', async () => {
		const fake = new Fake()
		fake.secretAbsent = true
		expect((await fake.provider().deploy(deployInput())).state).toBe('succeeded')
		expect(fake.calls.filter((call) => call.startsWith('ensureSecret') || call.startsWith('putVersion'))).toEqual([
			'ensureSecret fabrika/apps/notes/prod',
			`putVersion ${RUN} ${label(RUN)}`,
		])
	})

	test('a run that fails before the update lets go of its own version and leaves every earlier one', async () => {
		const fake = new Fake()
		fake.buildStatus = 'failed'
		expect((await fake.provider().deploy(deployInput())).state).toBe('failed')
		expect(fake.calls).not.toContain('updateService fabrika-apps/notes_prod')
		expect(fake.holders(label(RUN))).toEqual([])
		expect(fake.holders('AWSCURRENT')).toEqual([INITIAL])
		expect(fake.envParameters()).toEqual([
			`${ENV_PATH}/${OLDEST}.API_TOKEN`,
			`${ENV_PATH}/${OLDER}.API_TOKEN`,
			`${ENV_PATH}/${PREVIOUS}.API_TOKEN`,
			`${ENV_PATH}/LEGACY`,
		])
	})

	test("the environment's group admits its namespace proxy's, read from the namespace's stack before its own", async () => {
		const fake = new Fake()
		expect((await fake.provider().deploy(deployInput())).state).toBe('succeeded')
		expect(fake.calls.slice(0, 2)).toEqual(['findStack fabrika-ns-6-shared-prod', 'findStack fabrika-app-5-notes-prod'])
	})

	test('a namespace without its stack, another one, or none at all is refused before anything of the run', async () => {
		const absent = new Fake()
		absent.namespaceAbsent = true
		await expect(absent.provider().deploy(deployInput())).rejects.toThrow('the namespace shared has no stack yet; reconcile the namespace')
		expect(absent.calls).toEqual(['findStack fabrika-ns-6-shared-prod'])
		expect(absent.envParameters().filter((name) => name.includes(RUN))).toEqual([])

		const foreign = new Fake()
		const elsewhere: ProviderDeploymentNamespace = {
			...NAMESPACE,
			target: {
				provider: 'aws',
				version: 1,
				payload: awsNamespaceTargetCodec.encode({
					accountId: '999999999999',
					region: 'eu-central-1',
					stackName: 'fabrika-ns-6-shared-prod',
					sizing: 'cheap',
					proxyRepository: 'contember/fabrika-platform',
					proxyCommitSha: PROXY_SOURCE.commitSha,
				}),
			},
		}
		const input = deployInput()
		await expect(foreign.provider().deploy({ ...input, environment: { ...input.environment, namespace: elsewhere } })).rejects.toThrow(
			'another account or region',
		)
		const { namespace: _none, ...placed } = input.environment
		await expect(foreign.provider().deploy({ ...input, environment: placed })).rejects.toThrow('placed in no namespace')
		expect(foreign.calls).toEqual([])
	})

	test('a stack that fails fails the deploy before any parameter, upload or build', async () => {
		const fake = new Fake()
		fake.stackRefused = true
		await expect(fake.provider().deploy(deployInput())).rejects.toMatchObject({ code: 'AccessDenied' })
		expect(fake.calls).toEqual(['findStack fabrika-ns-6-shared-prod', 'findStack fabrika-app-5-notes-prod'])
		expect(fake.uploads).toEqual([])
		expect(fake.envParameters().filter((name) => name.includes(RUN))).toEqual([])
	})

	test("the service runs in the installation's subnets and the environment stack's security group, and no network is refused late", async () => {
		const fake = new Fake()
		expect((await fake.provider().deploy(deployInput())).state).toBe('succeeded')
		expect(fake.networks).toEqual([{ subnets: network.subnets, securityGroups: [SECURITY_GROUP], publicIp: true }])
		// Published in its namespace's Service Connect namespace under its derived discovery name, for the proxy.
		expect(fake.connects).toEqual([{ namespaceArn: SERVICE_CONNECT, discoveryName: 'e5-notes-prod', port: 3000 }])
		// A network of another form fails the composition, before any environment is deployed.
		const broken = new Fake()
		expect(() => createAwsControlProvider({ ...broken.options(), network: { ...network, subnets: [] } })).toThrow('aws: the installation network')
		expect(() => createAwsControlProvider({ ...broken.options(), network: { ...network, vpcId: 'vpc-X' } })).toThrow('aws: the installation network')
		// The installation's log retention, which every environment's and namespace's stack is rendered with.
		expect(() => createAwsControlProvider({ ...broken.options(), logRetentionDays: 31 })).toThrow(
			'aws: the log retention is not one CloudWatch Logs takes',
		)
	})

	test("the installation's proxy source is checked at composition, and a namespace pinned to another repository is refused", async () => {
		const options = new Fake().options()
		expect(() => createAwsControlProvider({ ...options, proxySource: { ...PROXY_SOURCE, commitSha: 'main' } })).toThrow('not a full commit')
		// The proxies' IAM: an absolute http(s) URL without credentials, and a key; the key is never quoted.
		expect(() => createAwsControlProvider({ ...options, proxyIam: { issuer: 'iam.example.com', key: 'k' } })).toThrow('not an absolute URL')
		expect(() => createAwsControlProvider({ ...options, proxyIam: { issuer: 'https://user:pass@iam.example.com', key: 'k' } })).toThrow(
			'without credentials',
		)
		// Plain http would carry the key unencrypted across the network: only to a loopback host.
		expect(() => createAwsControlProvider({ ...options, proxyIam: { issuer: 'http://iam.example.com', key: 'k' } })).toThrow('not loopback')
		expect(createAwsControlProvider({ ...options, proxyIam: { issuer: 'http://127.0.0.1:18080', key: 'k' } }).namespaces).toBeDefined()
		expect(() => createAwsControlProvider({ ...options, proxyIam: { issuer: 'https://iam.example.com', key: ' ' } })).toThrow(
			"the proxies' IAM key is empty",
		)
		// The namespaces republish their proxy.
		expect(createAwsControlProvider(options).namespaces?.republish).toBeDefined()
		expect(() => createAwsControlProvider({ ...options, proxySource: { ...PROXY_SOURCE, repository: { owner: 'Contember', name: 'x' } } })).toThrow(
			'proxy repository',
		)
		const fake = new Fake()
		const foreign: ProviderDeploymentNamespace = {
			...NAMESPACE,
			target: {
				provider: 'aws',
				version: 1,
				payload: awsNamespaceTargetCodec.encode({
					accountId: '123456789012',
					region: 'eu-central-1',
					stackName: 'fabrika-ns-6-shared-prod',
					sizing: 'cheap',
					proxyRepository: 'someone/fabrika-platform',
					proxyCommitSha: PROXY_SOURCE.commitSha,
				}),
			},
		}
		const input = deployInput()
		await expect(fake.provider().deploy({ ...input, environment: { ...input.environment, namespace: foreign } })).rejects.toThrow(
			"pinned to another repository than this installation's platform repository",
		)
	})

	test('a run whose version write fails stops before the build, its error naming no value', async () => {
		const fake = new Fake()
		fake.failVersion = true
		const events = new Recorder()
		const thrown = await fake.provider().deploy(deployInput({ events })).then(() => null, (error: unknown) => error)
		expect(thrown).toMatchObject({ code: 'InternalServiceError' })
		expect(fake.calls).not.toContain('startBuild')
		expect(fake.holders(label(RUN))).toEqual([])
		const seen = JSON.stringify([thrown instanceof Error ? thrown.message : '', events.lines, fake.calls])
		for (const value of ['token-value', 'rpc-key']) expect(seen).not.toContain(value)
	})

	test('a run that failed after asking for the update keeps its version: the update may still land', async () => {
		const fake = new Fake()
		fake.rolloutStatus = 'rollback_successful'
		expect((await fake.provider().deploy(deployInput())).state).toBe('failed')
		expect(fake.calls).toContain('updateService fabrika-apps/notes_prod')
		expect(fake.holders(label(RUN))).toEqual([RUN])
		// Not current: it never served.
		expect(fake.holders('AWSCURRENT')).toEqual([INITIAL])
		expect(fake.calls.filter((call) => call.startsWith('moveLabel') || call.startsWith(`deleteSecret ${ENV_PATH}/`))).toEqual([])
	})

	test("runs that fail after asking for the update never fill the secret's 20 labels: each next run trims them", async () => {
		const fake = new Fake()
		fake.rolloutStatus = 'rollback_successful'
		const provider = fake.provider()
		// Thirty failures in a row, as an application that never passes its health check would make.
		const runs = Array.from({ length: 30 }, (_, index) => `01900000-0000-7000-8000-${String(100 + index).padStart(12, '0')}`)
		for (const runId of runs) expect((await provider.deploy(deployInput({ runId }))).state).toBe('failed')
		expect(fake.calls.filter((call) => call.startsWith('putVersion'))).toHaveLength(30)
		const labels = [...fake.versions.values()].reduce((count, version) => count + version.labels.size, 0)
		// The current version's label, and the last run's with the two runs before it (each one's update may still land).
		expect(labels).toBe(4)
		expect(fake.holders('AWSCURRENT')).toEqual([INITIAL])
		for (const runId of runs.slice(-3)) expect(fake.holders(label(runId))).toEqual([runId])
		// The live revision's version keeps its label however many runs fail after it.
		const live = new Fake()
		live.rolloutStatus = 'rollback_successful'
		live.versions.set(PREVIOUS, { labels: new Set([label(PREVIOUS), 'AWSCURRENT']), text: '{}' })
		live.versions.get(INITIAL)?.labels.delete('AWSCURRENT')
		for (const runId of runs.slice(0, 10)) await live.provider().deploy(deployInput({ runId }))
		expect(live.holders(label(PREVIOUS))).toEqual([PREVIOUS])
		expect(live.holders('AWSCURRENT')).toEqual([PREVIOUS])
	})

	test('a run found succeeded by a reconcile finishes as a success does: its version current, the earlier ones let go', async () => {
		const fake = new Fake()
		fake.versions.set(RUN, { labels: new Set([label(RUN)]), text: '{}' })
		for (const run of [OLDEST, OLDER, PREVIOUS]) fake.versions.set(run, { labels: new Set([label(run)]), text: '{}' })
		const providerState: JsonValue = {
			buildToken: TOKEN,
			buildId: BUILD_ID,
			taskDefinitionArn: REVISION,
			serviceUpdateRequested: true,
			deploymentArn: DEPLOYMENT,
		}
		const outcome = await fake.provider().reconcile?.({
			runId: RUN,
			externalId: TOKEN,
			environment: environmentOf(),
			providerState,
			startedAtMs: Date.now(),
			signal: new AbortController().signal,
		})
		expect(outcome).toMatchObject({ state: 'succeeded' })
		expect(fake.holders('AWSCURRENT')).toEqual([RUN])
		expect(fake.holders(label(OLDEST))).toEqual([])
		expect(fake.holders(label(PREVIOUS))).toEqual([PREVIOUS])
		// Found, never created.
		expect(fake.calls).toContain('findSecret fabrika/apps/notes/prod')
		expect(fake.calls).not.toContain('ensureSecret fabrika/apps/notes/prod')
	})

	test("the run's version written again keeps the run's label: a repeat with the same values puts it back", async () => {
		const fake = new Fake()
		// A first attempt of the run wrote its version, and a prune took its label.
		fake.versions.set(RUN, { labels: new Set(), text: JSON.stringify({ API_TOKEN: 'token-value', FABRIKA_IAM_RPC_KEY: 'rpc-key' }) })
		expect((await fake.provider().deploy(deployInput())).state).toBe('succeeded')
		expect(fake.calls).toContain(`moveLabel ${label(RUN)} - ${RUN}`)
		expect(fake.holders(label(RUN))).toEqual([RUN])
	})

	test("the installation's coordinates replace a registrant's, and a stored target that differs is refused", async () => {
		const provider = new Fake().provider()
		const submitted = environmentOf({
			target: { provider: 'aws', version: 1, payload: awsAppTargetCodec.encode({ ...target, accountId: '999999999999', cluster: 'other' }) },
		})
		const normalized = provider.normalizeRegistration?.({ app: deployInput().app, environment: submitted })
		expect(normalized?.environment.target).toEqual(environmentOf().target)
		for (const field of ['accountId', 'region', 'cluster', 'sourcesBucket']) {
			const other = { ...target, [field]: field === 'accountId' ? '999999999999' : field === 'region' ? 'us-east-1' : 'other-name' }
			const fake = new Fake()
			const stored = environmentOf({ target: { provider: 'aws', version: 1, payload: awsAppTargetCodec.encode(other) } })
			await expect(fake.provider().deploy(deployInput({ environment: stored }))).rejects.toThrow(`another ${field}`)
			expect(fake.calls).toEqual([])
		}
	})

	test("a registered artifact is stored as this release encodes it: the sent manifest's version dropped, a malformed one refused", () => {
		const provider = new Fake().provider()
		const sent = { manifestVersion: 1, contractDigest: contractDigest(contract), healthPath: '/healthz' }
		const normalized = provider.normalizeRegistration?.({
			app: deployInput().app,
			environment: environmentOf({ artifact: { provider: 'aws', version: 1, payload: sent } }),
		})
		expect(normalized?.environment.artifact).toEqual({
			provider: 'aws',
			version: 1,
			payload: { contractDigest: contractDigest(contract), healthPath: '/healthz' },
		})
		// Refused at registration, not at the first deploy; the message names the field, never its value.
		for (
			const [payload, field] of [[{ ...sent, healthPath: 'healthz' }, 'healthPath'], [
				{ ...sent, contractDigest: 'sha256:short' },
				'contractDigest',
			]] as const
		) {
			expect(() =>
				provider.normalizeRegistration?.({ app: deployInput().app, environment: environmentOf({ artifact: { provider: 'aws', version: 1, payload } }) })
			)
				.toThrow(`(${field})`)
		}
	})

	test('a dry run writes no secret and calls nothing, the secret included', async () => {
		const fake = new Fake()
		expect((await fake.provider().deploy(deployInput({ dryRun: true }))).state).toBe('succeeded')
		expect(fake.calls).toEqual([])
		expect(fake.uploads).toEqual([])
	})

	test("an environment's resources come from its application id and environment, never from the registration", () => {
		expect(awsEnvironmentResources('notes', 'prod', '123456789012')).toEqual({
			service: 'notes_prod',
			repository: 'fabrika/apps/notes/prod',
			parameterPath: '/fabrika/apps/notes/prod',
			secretName: 'fabrika/apps/notes/prod',
			logGroup: '/fabrika/apps/notes/prod',
			taskRoleArn: 'arn:aws:iam::123456789012:role/fabrika/apps/notes_prod_task',
			executionRoleArn: 'arn:aws:iam::123456789012:role/fabrika/apps/notes_prod_execution',
			buildProject: 'fabrika_notes_prod',
			buildRoleArn: 'arn:aws:iam::123456789012:role/fabrika/apps/notes_prod_build',
			buildLogGroup: '/fabrika/apps/notes/prod/build',
			stackName: 'fabrika-app-5-notes-prod',
			discoveryName: 'e5-notes-prod',
		})
		// A hyphen moved between the id and the name derives other names, because `_` and `/` join them.
		const a = awsEnvironmentResources('a-b', 'c', '123456789012')
		const b = awsEnvironmentResources('a', 'b-c', '123456789012')
		const keys: readonly (keyof typeof a)[] = [
			'service',
			'repository',
			'parameterPath',
			'secretName',
			'logGroup',
			'taskRoleArn',
			'executionRoleArn',
			'buildProject',
			'buildRoleArn',
			'buildLogGroup',
			'stackName',
			'discoveryName',
		]
		for (const key of keys) {
			expect(a[key]).not.toBe(b[key])
		}
		expect(() => awsEnvironmentResources('notes', 'prod_x', '123456789012')).toThrow('not one this provider names')
		expect(() => awsEnvironmentResources('notes/x', 'prod', '123456789012')).toThrow('not one this provider names')
		// A hyphen at either end would end the discovery name with one, which no DNS label does: refused where names are derived.
		expect(() => awsEnvironmentResources('notes', 'prod-', '123456789012')).toThrow('not one this provider names')
		expect(() => awsEnvironmentResources('-notes', 'prod', '123456789012')).toThrow('not one this provider names')
		expect(awsEnvironmentResources('n', 'p', '123456789012').discoveryName).toBe('e1-n-p')
		expect(() => awsEnvironmentResources('n'.repeat(30), 'p'.repeat(30), '123456789012')).toThrow('too long')
	})

	test('what this version does not deploy is refused before any call', async () => {
		const refusals: readonly { readonly input: ProviderDeployInput; readonly message: string }[] = [
			{ input: deployInput({ environment: environmentOf({ access: undefined }) }), message: 'no approved contract' },
			{ input: deployInput({ environment: environmentOf({ access: { ...access, contract: notesArtifact } }) }), message: 'database' },
			{ input: deployInput({ environment: environmentOf({ kind: 'dev' }) }), message: 'dev environment' },
			{ input: deployInput({ environment: environmentOf({ appId: 'other' }) }), message: 'another application' },
			{ input: deployInput({ environment: environmentOf({ env: 'prod_x' }) }), message: 'not one this provider names' },
			{ input: deployInput({ runId: 'run-1' }), message: 'run id' },
			{ input: deployInput({ vars: { FABRIKA_APP_ID: 'other' } }), message: 'the platform manages' },
			{ input: deployInput({ vars: { API_TOKEN: 'plain' } }), message: 'both a variable and a secret' },
			{ input: deployInput({ app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes', ref: 'main' } } }), message: 'exact commit' },
			{ input: deployInput({ app: { id: 'notes', source: { repoUrl: 'https://gitlab.com/example/notes', ref: COMMIT } } }), message: 'GitHub' },
		]
		for (const { input, message } of refusals) {
			const fake = new Fake()
			await expect(fake.provider().deploy(input)).rejects.toThrow(message)
			expect(fake.calls).toEqual([])
		}
	})

	test('a contract this version does not deploy is refused before Control publishes it', () => {
		const provider = new Fake().provider()
		const validate = provider.validateAccess ?? fail
		expect(() => validate({ environment: environmentOf(), access })).not.toThrow()
		expect(() => validate({ environment: environmentOf(), access: { ...access, contract: notesArtifact } })).toThrow('not deployed on AWS yet')
		expect(() => validate({ environment: environmentOf({ env: 'prod_x' }), access })).toThrow('not one this provider names')
	})

	test("a procedure that needs a live session is refused before Control publishes it while the namespace's proxy is of an older source", () => {
		const validate = new Fake().provider().validateAccess ?? fail
		const [first, ...rest] = contract.endpoints
		if (first === undefined) throw new Error('the fixture declares no endpoint')
		const live: ProviderApprovedAccess = { ...access, contract: { ...contract, endpoints: [{ ...first, session: 'live' }, ...rest] } }
		const [current, older] = [NAMESPACE, namespacePinnedTo('e'.repeat(40))]
		expect(() => validate({ environment: environmentOf({ namespace: current }), access: live })).not.toThrow()
		expect(() => validate({ environment: environmentOf({ namespace: older }), access })).not.toThrow()
		expect(() => validate({ environment: environmentOf({ namespace: older }), access: live })).toThrow('re-pins no namespace yet')
	})

	test('credentials that expire before the source URL fail the run before the build starts', async () => {
		const fake = new Fake()
		fake.expiresAt = Date.now() + 10 * 60 * 1000
		const events = new Recorder()
		expect((await fake.provider().deploy(deployInput({ events }))).state).toBe('failed')
		expect(fake.calls).not.toContain('startBuild')
		expect(events.lines.join('\n')).toContain('expire before the build')
	})

	test('a source resolves through the repository the app names, and a different commit than recorded is refused', async () => {
		const fake = new Fake()
		const provider = fake.provider()
		const input = { runId: RUN, app: deployInput().app, environment: environmentOf(), signal: new AbortController().signal }
		expect(await provider.resolveSource?.({ ...input, app: { id: 'notes', source: { repoUrl: 'github.com/example/notes', ref: 'main' } } }))
			.toEqual({ commitSha: COMMIT })
		expect(fake.calls).toEqual(['resolve example/notes main'])
		await expect(provider.resolveSource?.({ ...input, expectedCommitSha: 'd'.repeat(40) })).rejects.toThrow('another commit')
	})

	test("a cancel of an unsubmitted run stops its build, deletes its source URL's parameter and lets go of its version", async () => {
		const fake = new Fake()
		fake.versions.set(RUN, { labels: new Set([label(RUN)]), text: '{}' })
		fake.parameters.set(`${ENV_PATH}/${RUN}.API_TOKEN`, 'left by an earlier release')
		const providerState: JsonValue = { buildToken: TOKEN, buildId: BUILD_ID }
		const outcome = await fake.provider().cancel?.({
			runId: RUN,
			externalId: TOKEN,
			environment: environmentOf(),
			providerState,
			startedAtMs: Date.now(),
			signal: new AbortController().signal,
		})
		expect(outcome).toEqual({ state: 'settled', outcome: 'failed' })
		expect(fake.calls).toContain(`stopBuild ${BUILD_ID}`)
		expect(fake.calls).toContain(`deleteSecret /fabrika/apps/notes/prod/builds/${TOKEN}/source-url`)
		// The discard also lets go of the run's own version, which a crash left labelled, finding the secret without
		// creating it, and of a parameter of the run's.
		expect(fake.calls).toContain('findSecret fabrika/apps/notes/prod')
		expect(fake.calls).not.toContain('ensureSecret fabrika/apps/notes/prod')
		expect(fake.holders(label(RUN))).toEqual([])
		expect(fake.calls).toContain(`deleteSecret ${ENV_PATH}/${RUN}.API_TOKEN`)
	})

	test("a cancel of a run whose start answer was lost looks for its build in the environment's own project", async () => {
		const fake = new Fake()
		const providerState: JsonValue = { buildToken: TOKEN }
		const outcome = await fake.provider().cancel?.({
			runId: RUN,
			externalId: TOKEN,
			environment: environmentOf(),
			providerState,
			startedAtMs: Date.now(),
			signal: new AbortController().signal,
		})
		expect(outcome).toEqual({ state: 'settled', outcome: 'failed' })
		expect(fake.calls).toContain(`findBuild fabrika_notes_prod ${TOKEN}`)
	})

	test('the task values split managed credentials from public ones, skip a removed one and carry the approved digest', () => {
		expect(awsTaskValues(deployInput(), access.contractDigest)).toEqual({
			plain: { GREETING: 'hello', FABRIKA_APP_ID: 'notes', FABRIKA_CONTRACT_DIGEST: access.contractDigest },
			secret: { API_TOKEN: 'token-value', FABRIKA_IAM_RPC_KEY: 'rpc-key' },
		})
	})

	test('an application cannot set the contract digest itself', () => {
		expect(() => awsTaskValues(deployInput({ vars: { FABRIKA_CONTRACT_DIGEST: access.contractDigest } }), access.contractDigest)).toThrow(
			'is a variable the platform manages',
		)
	})

	test('a repository URL is read in its one GitHub form', () => {
		expect(awsSourceRepository('https://github.com/Example/Notes.git')).toEqual({ owner: 'example', name: 'notes' })
		for (
			const url of [
				'http://github.com/a/b',
				'https://github.com/a',
				'https://github.com/a/b/c',
				'https://user@github.com/a/b',
				'https://github.com/a/b?x=1',
			]
		) {
			expect(() => awsSourceRepository(url)).toThrow('HTTPS GitHub')
		}
	})
})

function fail(): never {
	throw new Error('the provider has no validateAccess')
}
