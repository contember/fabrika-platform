// The Container Apps client: each call's path and body as the REST reference gives them, the states it reads, and what
// it refuses before anything is sent. No secret's value reaches an error.

import { describe, expect, test } from 'bun:test'
import { armResourcePath } from '../azure/arm'
import {
	type AppHost,
	CONTAINER_APPS_API_VERSION,
	type ContainerAppsClient,
	containerAppsClient,
	type ContainerAppSpec,
	type ContainerSpec,
	type JobSpec,
} from '../azure/container-apps'
import { armAnswer, armError, FAKE_SCOPE, fakeArm, type FakeArmCall, type FakeArmHandler } from './helpers/fake-arm'

const APP = armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['containerApps', 'notes-prod'])
const JOB = armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['jobs', 'notes-prod-migrate'])
const ENVIRONMENT_ID = armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['managedEnvironments', 'ns-acme-prod'])
const IDENTITY_ID = armResourcePath(FAKE_SCOPE, 'Microsoft.ManagedIdentity', ['userAssignedIdentities', 'fabrika-apps'])
const IMAGE = `fabrikaprod.azurecr.io/apps/notes-prod@sha256:${'a'.repeat(64)}`
const SECRET_VALUE = 'postgres://app:secret-not-to-leak@db/notes'

const server: ContainerSpec = {
	name: 'server',
	image: IMAGE,
	command: ['sh', 'fabrika/start.generated.sh'],
	env: [
		{ name: 'PORT', value: '3000' },
		{ name: 'DATABASE_URL', secret: 'database-url' },
	],
	cpu: 0.5,
	probes: [{ type: 'readiness', path: '/healthz', port: 3000, periodSeconds: 5, failureThreshold: 10, timeoutSeconds: 3 }],
}
const workload = {
	location: 'germanywestcentral',
	managedEnvironment: 'ns-acme-prod',
	identity: 'fabrika-apps',
	registryServer: 'fabrikaprod.azurecr.io',
	secrets: [{ name: 'database-url', value: SECRET_VALUE }],
	containers: [server],
}
const app: ContainerAppSpec = {
	...workload,
	revisionSuffix: 'r111111112222',
	ingress: { external: false, targetPort: 3000 },
	minReplicas: 1,
	maxReplicas: 1,
}
const migrate: ContainerSpec = { ...server, name: 'migrate', command: ['sh', 'fabrika/migrate.generated.sh'], probes: [] }
const job: JobSpec = { ...workload, containers: [migrate], timeoutSeconds: 900 }

function client(handlers: Readonly<Record<string, FakeArmHandler>>): { readonly apps: ContainerAppsClient; readonly calls: FakeArmCall[] } {
	const { options, calls } = fakeArm(CONTAINER_APPS_API_VERSION, handlers)
	return { apps: containerAppsClient(options, FAKE_SCOPE), calls }
}

/** The message a rejected call fails with. */
async function refusal(call: Promise<unknown>): Promise<string> {
	try {
		await call
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the call did not fail')
}

function execution(name: string, status: string, image = IMAGE): Readonly<Record<string, unknown>> {
	const properties = { status, startTime: '2026-12-09T08:00:00Z', template: { containers: [{ image, name: 'migrate' }] } }
	return { id: `${JOB}/executions/${name}`, name, properties }
}

describe('the Container Apps client: a container app', () => {
	test('puts an app in single revision mode, by digest, with internal ingress, its identity and its secrets', async () => {
		const { apps, calls } = client({
			[`PUT ${APP}`]: () => armAnswer(201, { properties: { provisioningState: 'InProgress', latestRevisionName: 'notes-prod--r111111112222' } }),
		})
		expect(await apps.putContainerApp('notes-prod', app)).toEqual({ provisioningState: 'inProgress', latestRevisionName: 'notes-prod--r111111112222' })
		expect(calls).toHaveLength(1)
		expect(calls[0]).toMatchObject({ method: 'PUT', path: APP, apiVersion: CONTAINER_APPS_API_VERSION })
		expect(calls[0]?.body).toEqual({
			location: 'germanywestcentral',
			identity: { type: 'UserAssigned', userAssignedIdentities: { [IDENTITY_ID]: {} } },
			properties: {
				environmentId: ENVIRONMENT_ID,
				workloadProfileName: 'Consumption',
				configuration: {
					activeRevisionsMode: 'Single',
					ingress: { external: false, targetPort: 3000, exposedPort: 3000, transport: 'tcp' },
					registries: [{ server: 'fabrikaprod.azurecr.io', identity: IDENTITY_ID }],
					// The pull identity is kept from the containers: the application's code can ask for no token of it.
					identitySettings: [{ identity: IDENTITY_ID, lifecycle: 'None' }],
					secrets: [{ name: 'database-url', value: SECRET_VALUE }],
				},
				template: {
					revisionSuffix: 'r111111112222',
					containers: [
						{
							name: 'server',
							image: IMAGE,
							command: ['sh', 'fabrika/start.generated.sh'],
							env: [
								{ name: 'PORT', value: '3000' },
								{ name: 'DATABASE_URL', secretRef: 'database-url' },
							],
							resources: { cpu: 0.5, memory: '1Gi' },
							probes: [
								{
									type: 'Readiness',
									httpGet: { path: '/healthz', port: 3000, scheme: 'HTTP' },
									periodSeconds: 5,
									failureThreshold: 10,
									timeoutSeconds: 3,
								},
							],
						},
					],
					scale: { minReplicas: 1, maxReplicas: 1 },
				},
			},
		})
	})

	test("gives an app its own identity beside the pull identity, which stays out of the containers' reach", async () => {
		const { apps, calls } = client({ [`PUT ${APP}`]: () => armAnswer(200, { properties: { provisioningState: 'Succeeded' } }) })
		await apps.putContainerApp('notes-prod', { ...app, applicationIdentity: 'fabrika-files' })
		const own = armResourcePath(FAKE_SCOPE, 'Microsoft.ManagedIdentity', ['userAssignedIdentities', 'fabrika-files'])
		expect(calls[0]?.body).toMatchObject({
			identity: { type: 'UserAssigned', userAssignedIdentities: { [IDENTITY_ID]: {}, [own]: {} } },
			properties: {
				configuration: {
					registries: [{ identity: IDENTITY_ID }],
					identitySettings: [{ identity: IDENTITY_ID, lifecycle: 'None' }, { identity: own, lifecycle: 'Main' }],
				},
			},
		})
		// The two are never one: the application could then pull as the platform does.
		expect(await refusal(apps.putContainerApp('notes-prod', { ...app, applicationIdentity: app.identity }))).toContain('is pulled with')
		expect(calls).toHaveLength(1)
	})

	test('refuses a spec of another form before anything is sent, never quoting a secret', async () => {
		const { apps, calls } = client({})
		const withServer = (changed: Partial<ContainerSpec>): ContainerAppSpec => ({ ...app, containers: [{ ...server, ...changed }] })
		const probe = { type: 'startup', path: '/healthz', port: 3000, periodSeconds: 5, failureThreshold: 3, timeoutSeconds: 1 } as const
		const specs: readonly (readonly [ContainerAppSpec, string])[] = [
			[{ ...app, revisionSuffix: 'R1' }, 'revision suffix'],
			[{ ...app, ingress: { external: false, targetPort: 0 } }, 'target port'],
			[{ ...app, minReplicas: 2, maxReplicas: 1 }, 'replica counts'],
			[{ ...app, location: 'West Europe' }, 'location'],
			[{ ...app, managedEnvironment: 'a/b' }, 'environment'],
			[{ ...app, identity: '../other' }, 'identity'],
			[{ ...app, registryServer: 'docker.io' }, 'registry'],
			[{ ...app, secrets: [{ name: 'Database_URL', value: SECRET_VALUE }] }, "secret's name"],
			[{ ...app, secrets: [...app.secrets, ...app.secrets] }, "secret's name"],
			[{ ...app, secrets: [{ name: 'database-url', value: '' }] }, "secret's value"],
			[{ ...app, containers: [] }, 'one to four containers'],
			[withServer({ name: 'Server' }), "container's name"],
			// A tag alone can be moved; only a digest names what was built.
			[withServer({ image: 'fabrikaprod.azurecr.io/apps/notes-prod:latest' }), 'by digest'],
			[withServer({ image: `docker.io/library/bun@sha256:${'a'.repeat(64)}` }), 'by digest'],
			[withServer({ cpu: 0.3 }), 'size'],
			[withServer({ env: [{ name: 'A', value: '1' }, { name: 'A', value: '2' }] }), "variable's name"],
			[withServer({ env: [{ name: 'A B', value: '1' }] }), "variable's name"],
			[withServer({ env: [{ name: 'KEY', secret: 'not-held' }] }), 'names a secret'],
			[withServer({ probes: [{ ...probe, path: 'healthz' }] }), 'probe'],
			[withServer({ probes: [{ ...probe, periodSeconds: 0 }] }), 'timing'],
			[withServer({ probes: [{ ...probe, failureThreshold: 11 }] }), 'timing'],
		]
		for (const [spec, part] of specs) {
			const message = await refusal(apps.putContainerApp('notes-prod', spec))
			expect(message).toContain(part)
			expect(message).not.toContain('secret-not-to-leak')
		}
		expect(await refusal(apps.putContainerApp('Notes_Prod', app))).toContain('container app')
		expect(calls).toHaveLength(0)
	})

	test('reads an app, its revisions named, and answers null for one that is not there', async () => {
		const properties = { provisioningState: 'Succeeded', latestRevisionName: 'notes-prod--r2', latestReadyRevisionName: 'notes-prod--0wlqy09' }
		const { apps } = client({
			[`GET ${APP}`]: () => ({ properties }),
			[`GET ${APP.replace('notes-prod', 'gone')}`]: () => armError('ResourceNotFound', 404),
		})
		expect(await apps.getContainerApp('notes-prod')).toEqual({
			provisioningState: 'succeeded',
			latestRevisionName: 'notes-prod--r2',
			// Azure's own suffix, of a revision nobody named.
			latestReadyRevisionName: 'notes-prod--0wlqy09',
		})
		expect(await apps.getContainerApp('gone')).toBeNull()
	})

	test("reads the hosts an app serves with a certificate, by the certificate's name", async () => {
		const customDomains = [
			{ name: 'Notes.example.com', bindingType: 'SniEnabled', certificateId: '/subscriptions/x/managedCertificates/Notes-1' },
			{ name: 'new.example.com', bindingType: 'Disabled' },
			{ name: 'bare.example.com' },
			{ name: 'auto.example.com', bindingType: 'Auto' },
			{ name: 'off.example.com', bindingType: 'Disabled', certificateId: '/subscriptions/x/managedCertificates/off' },
		]
		const properties = { provisioningState: 'Succeeded', configuration: { ingress: { customDomains } } }
		const { apps } = client({ [`GET ${APP}`]: () => ({ properties }) })
		const read = await apps.getContainerApp('notes-prod')
		expect(read?.boundHosts).toEqual([
			{ host: 'notes.example.com', certificate: 'notes-1' },
			{ host: 'auto.example.com', certificate: '' },
		])
		// Every host, each as the next PUT repeats it.
		expect(read?.hosts).toEqual([
			{ host: 'notes.example.com', certificateId: '/subscriptions/x/managedCertificates/Notes-1' },
			{ host: 'new.example.com' },
			{ host: 'bare.example.com' },
			{ host: 'auto.example.com', auto: true },
			// A certificate a host is not bound with is not its own.
			{ host: 'off.example.com' },
		])
	})

	test("puts an external app's hosts whole, each unbound or with its certificate", async () => {
		const { apps, calls } = client({ [`PUT ${APP}`]: () => ({ properties: { provisioningState: 'InProgress' } }) })
		const certificateId = `${ENVIRONMENT_ID}/managedCertificates/h-0123456789ab`
		const withHosts = (hosts: readonly AppHost[], external = true): ContainerAppSpec => ({ ...app, ingress: { external, targetPort: 3000, hosts } })
		await apps.putContainerApp(
			'notes-prod',
			withHosts([{ host: 'new.example.com' }, { host: 'notes.example.com', certificateId }, { host: 'auto.example.com', auto: true }]),
		)
		expect(calls[0]?.body).toMatchObject({
			properties: {
				configuration: {
					ingress: {
						customDomains: [
							{ name: 'new.example.com', bindingType: 'Disabled' },
							{ name: 'notes.example.com', bindingType: 'SniEnabled', certificateId },
							{ name: 'auto.example.com', bindingType: 'Auto' },
						],
					},
				},
			},
		})
		const refused: readonly (readonly [ContainerAppSpec, string])[] = [
			[withHosts([{ host: 'new.example.com' }], false), 'no custom host'],
			[withHosts([{ host: 'New.example.com' }]), 'not one'],
			[withHosts([{ host: 'a.example.com' }, { host: 'a.example.com' }]), 'twice'],
			[withHosts([{ host: 'a.example.com', certificateId: '/subscriptions/x/other' }]), 'certificate'],
		]
		for (const [spec, part] of refused) expect(await refusal(apps.putContainerApp('notes-prod', spec))).toContain(part)
		expect(calls).toHaveLength(1)
	})

	test('reads one revision by its suffix', async () => {
		const revision = `${APP}/revisions/notes-prod--r111111112222`
		const properties = { provisioningState: 'Provisioned', runningState: 'Running', healthState: 'Healthy', active: true, trafficWeight: 100 }
		const failed = { ...properties, provisioningState: 'Failed', healthState: 'Unhealthy', active: false, trafficWeight: null }
		const { apps } = client({
			[`GET ${revision}`]: () => ({ properties }),
			[`GET ${APP}/revisions/notes-prod--r2`]: () => ({ properties: failed }),
			[`GET ${APP}/revisions/notes-prod--r3`]: () => armError('ResourceNotFound', 404),
			[`GET ${APP}/revisions/notes-prod--r4`]: () => ({ properties: { ...properties, runningState: 'RunningAtMaxScale' } }),
			[`GET ${APP}/revisions/notes-prod--r6`]: () => ({ properties: { provisioningState: 'Provisioned', active: true, trafficWeight: 100 } }),
			[`GET ${APP}/revisions/notes-prod--r5`]: () => ({ properties: { ...properties, runningState: 'not a word' } }),
		})
		expect(await apps.getRevision('notes-prod', 'r111111112222')).toEqual({
			provisioningState: 'provisioned',
			runningState: 'running',
			healthState: 'healthy',
			active: true,
			trafficWeight: 100,
		})
		const second = await apps.getRevision('notes-prod', 'r2')
		expect(second).toMatchObject({ provisioningState: 'failed', healthState: 'unhealthy', active: false, trafficWeight: 0 })
		expect(await apps.getRevision('notes-prod', 'r3')).toBeNull()
		// A running state the reference does not list is passed on as the word it is; one that is no word is no answer.
		expect(await apps.getRevision('notes-prod', 'r4')).toMatchObject({ runningState: 'runningatmaxscale' })
		expect(await apps.getRevision('notes-prod', 'r6')).toMatchObject({ runningState: 'unreported', healthState: 'none' })
		const message = await refusal(apps.getRevision('notes-prod', 'r5'))
		expect(message).toContain('invalid_answer')
		expect(message).toContain('properties.runningState')
		expect(await refusal(apps.getRevision('notes-prod', 'a--b'))).toContain('revision suffix')
	})
})

describe('the Container Apps client: a migration job', () => {
	test('puts a manual job that runs once, with no retry', async () => {
		const { apps, calls } = client({ [`PUT ${JOB}`]: () => armAnswer(201, { properties: { provisioningState: 'InProgress' } }) })
		expect(await apps.putJob('notes-prod-migrate', job)).toEqual({ provisioningState: 'inProgress' })
		expect(calls[0]?.body).toMatchObject({
			location: 'germanywestcentral',
			identity: { type: 'UserAssigned', userAssignedIdentities: { [IDENTITY_ID]: {} } },
			properties: {
				environmentId: ENVIRONMENT_ID,
				configuration: {
					triggerType: 'Manual',
					replicaTimeout: 900,
					replicaRetryLimit: 0,
					manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 },
					registries: [{ server: 'fabrikaprod.azurecr.io', identity: IDENTITY_ID }],
					// The pull identity is kept from the containers: the application's code can ask for no token of it.
					identitySettings: [{ identity: IDENTITY_ID, lifecycle: 'None' }],
					secrets: [{ name: 'database-url', value: SECRET_VALUE }],
				},
				template: { containers: [{ name: 'migrate', image: IMAGE, command: migrate.command, resources: { cpu: 0.5, memory: '1Gi' } }] },
			},
		})
		expect(await refusal(apps.putJob('notes-prod-migrate', { ...job, timeoutSeconds: 5 }))).toContain('timeout')
		expect(calls).toHaveLength(1)
	})

	test('reads a job, and starts an execution of it without a body', async () => {
		const { apps, calls } = client({
			[`GET ${JOB}`]: () => ({ properties: { provisioningState: 'Succeeded' } }),
			[`GET ${JOB.replace('notes-prod-migrate', 'gone')}`]: () => armError('ResourceNotFound', 404),
			[`POST ${JOB}/start`]: () => ({ id: `${JOB}/executions/notes-prod-migrate-x7k2p9q`, name: 'notes-prod-migrate-x7k2p9q' }),
		})
		expect(await apps.getJob('notes-prod-migrate')).toEqual({ provisioningState: 'succeeded' })
		expect(await apps.getJob('gone')).toBeNull()
		expect(await apps.startJob('notes-prod-migrate')).toBe('notes-prod-migrate-x7k2p9q')
		expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `${JOB}/start`, body: undefined })
	})

	test("starts an execution under another command, the job's secrets still named", async () => {
		const { apps, calls } = client({ [`POST ${JOB}/start`]: () => ({ name: 'notes-prod-migrate-y8m3q0r' }) })
		const check: ContainerSpec = { ...migrate, command: ['sh', 'fabrika/schema-check.generated.sh'] }
		expect(await apps.startJob('notes-prod-migrate', { containers: [check], secrets: ['database-url'] })).toBe('notes-prod-migrate-y8m3q0r')
		expect(calls[0]?.body).toEqual({
			containers: [
				{
					name: 'migrate',
					image: IMAGE,
					command: ['sh', 'fabrika/schema-check.generated.sh'],
					env: [
						{ name: 'PORT', value: '3000' },
						{ name: 'DATABASE_URL', secretRef: 'database-url' },
					],
					resources: { cpu: 0.5, memory: '1Gi' },
				},
			],
		})
		// A variable may not name a secret the job does not hold.
		expect(await refusal(apps.startJob('notes-prod-migrate', { containers: [check], secrets: [] }))).toContain('names a secret')
		expect(calls).toHaveLength(1)
	})

	test('an accepted start that names no execution answers null: the caller finds it by its image', async () => {
		const started = execution('notes-prod-migrate-new1234', 'Running')
		const { apps } = client({
			[`POST ${JOB}/start`]: () => armAnswer(202),
			[`GET ${JOB}/executions`]: () => ({ value: [started, execution('notes-prod-migrate-old1234', 'Succeeded', 'other')] }),
		})
		expect(await apps.startJob('notes-prod-migrate')).toBeNull()
		expect(await apps.listJobExecutions('notes-prod-migrate')).toEqual([
			{ name: 'notes-prod-migrate-new1234', state: 'running', images: [IMAGE] },
			{ name: 'notes-prod-migrate-old1234', state: 'succeeded', images: ['other'] },
		])
	})

	test("reads one execution's state, and stops one", async () => {
		const one = `${JOB}/executions/notes-prod-migrate-x7k2p9q`
		const { apps } = client({
			[`GET ${one}`]: () => execution('notes-prod-migrate-x7k2p9q', 'Failed'),
			[`GET ${JOB}/executions/notes-prod-migrate-gone123`]: () => armError('ResourceNotFound', 404),
			[`GET ${JOB}/executions/notes-prod-migrate-odd1234`]: () => execution('notes-prod-migrate-odd1234', 'Paused'),
			[`POST ${one}/stop`]: () => armAnswer(202),
			[`POST ${JOB}/executions/notes-prod-migrate-gone123/stop`]: () => armError('ResourceNotFound', 404),
		})
		expect(await apps.getJobExecution('notes-prod-migrate', 'notes-prod-migrate-x7k2p9q')).toMatchObject({ state: 'failed' })
		expect(await apps.getJobExecution('notes-prod-migrate', 'notes-prod-migrate-gone123')).toBeNull()
		expect(await refusal(apps.getJobExecution('notes-prod-migrate', 'notes-prod-migrate-odd1234'))).toContain('properties.status')
		expect(await apps.stopJobExecution('notes-prod-migrate', 'notes-prod-migrate-x7k2p9q')).toBe(true)
		expect(await apps.stopJobExecution('notes-prod-migrate', 'notes-prod-migrate-gone123')).toBe(false)
		expect(await refusal(apps.getJobExecution('notes-prod-migrate', 'a/b'))).toContain('execution')
	})

	test('a failure that is not "not there" is thrown as it is, without the secret the body held', async () => {
		const { apps } = client({ [`PUT ${JOB}`]: () => armError('InvalidParameterValueInContainerTemplate', 400) })
		const message = await refusal(apps.putJob('notes-prod-migrate', job))
		expect(message).toBe('Azure Jobs.CreateOrUpdate failed: InvalidParameterValueInContainerTemplate (HTTP 400), request fake-request-0001')
		expect(message).not.toContain('secret-not-to-leak')
	})
})
