// The names of an environment's objects and the objects of one deploy: who reads which secret, who reaches what, and what
// is refused.

import { applyObject, kubernetesClient } from '@fabrika/kubernetes'
import { fakeKubernetes } from '@fabrika/kubernetes/testing'
import { describe, expect, test } from 'bun:test'
import { GCP_APP_ID_MAX } from '../authoring'
import { gcpImageRepository } from '../build'
import { gcpEnvironmentResources, gcpRunResources } from '../resources'
import { commandInOrder, type GcpWorkloadInput, gcpWorkloads } from '../workloads'

const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
const OWNER_URL = 'postgres://owner:owner-password@db.internal/notes'
const RUNTIME_URL = 'postgres://runtime:runtime-password@db.internal/notes'
const MIGRATE = ['sh', '/app/fabrika/migrate.generated.sh']
const CHECK = ['sh', '/app/fabrika/schema-check.generated.sh']

const resources = gcpEnvironmentResources('notes', 'prod')
const run = gcpRunResources('notes', 'prod', TOKEN)
const input = (over: Partial<GcpWorkloadInput> = {}): GcpWorkloadInput => ({
	namespace: 'fabrika-main',
	resources,
	run,
	image: `europe-west3-docker.pkg.dev/fabrika-prod/fabrika/${resources.image}@sha256:${'ab'.repeat(32)}`,
	rendered: { init: [MIGRATE, CHECK], start: ['bun', 'server.js'] },
	healthPath: '/__fabrika/health',
	environment: { LOG_LEVEL: 'info', FABRIKA_APP_ID: 'notes' },
	secrets: { FABRIKA_APP_RUNTIME_DATABASE_URL: RUNTIME_URL, apiKey: 'key-value' },
	migrationSecrets: { FABRIKA_APP_DATABASE_URL: OWNER_URL },
	cpu: '250m',
	memory: '512Mi',
	replicas: 1,
	ownAccount: false,
	...over,
})

describe('the names', () => {
	test("are the environment's own, and a hyphen moves none of them to another", () => {
		expect(resources).toMatchObject({ deployment: 'e5-notes-prod', service: 'e5-notes-prod', image: 'apps/notes/prod' })
		expect(gcpEnvironmentResources('notes-eu', 'prod').deployment).not.toBe(gcpEnvironmentResources('notes', 'eu-prod').deployment)
		expect(run).toMatchObject({
			serverSecret: 's5-notes-prod-8e4b1f07',
			migrationJob: 'm5-notes-prod-8e4b1f07',
			migrationSecret: 'p5-notes-prod-8e4b1f07',
		})
	})

	test('of the longest id and environment fill a DNS label exactly; longer ones are refused, never shortened', () => {
		const id = 'a'.repeat(GCP_APP_ID_MAX)
		expect(gcpRunResources(id, 'e'.repeat(13), TOKEN).migrationJob).toHaveLength(63)
		expect(() => gcpEnvironmentResources(id, 'e'.repeat(14))).toThrow('the environment name')
		expect(() => gcpEnvironmentResources(`${id}a`, 'prod')).toThrow('the application id')
		for (const wrong of ['Notes', 'notes-', '-notes', 'a/b', '']) {
			expect(() => gcpEnvironmentResources(wrong, 'prod')).toThrow('the application id')
			expect(() => gcpEnvironmentResources('notes', wrong)).toThrow('the environment name')
		}
		// A version 1 token ends in its machine's id, the same for every run.
		for (const token of ['run-1', '019b0d2e-7c4a-1f3e-9a61-5d2c8e4b1f07']) {
			expect(() => gcpRunResources('notes', 'prod', token)).toThrow('the run token')
		}
	})

	test('of every id the contract takes name an image too', () => {
		const target = { projectId: 'fabrika-prod', region: 'europe-west3', repository: 'fabrika' }
		expect(gcpImageRepository(target, gcpEnvironmentResources('a--b', 'prod').image)).toEndWith('/fabrika/apps/a--b/prod')
	})
})

describe('the objects of a deploy', () => {
	const workloads = gcpWorkloads(input())
	const text = (value: unknown): string => JSON.stringify(value)
	const encoded = (value: string): string => Buffer.from(value).toString('base64')

	test('the server runs the image on its port, with its secrets by name', () => {
		expect(workloads.deployment).toMatchObject({
			metadata: { name: 'e5-notes-prod', namespace: 'fabrika-main' },
			spec: {
				replicas: 1,
				selector: { matchLabels: { 'fabrika/app': 'notes', 'fabrika/environment': 'prod', 'fabrika/component': 'server' } },
				template: {
					metadata: { annotations: { 'fabrika/run': TOKEN } },
					spec: {
						// It serves on for a moment, then has the time the adapter's own shutdown takes.
						terminationGracePeriodSeconds: 35,
						containers: [{
							name: 'server',
							lifecycle: { preStop: { sleep: { seconds: 5 } } },
							command: ['bun', 'server.js'],
							ports: [{ containerPort: 3000 }],
							readinessProbe: { httpGet: { path: '/__fabrika/health', port: 3000 } },
							env: [
								{ name: 'FABRIKA_APP_ID', value: 'notes' },
								{ name: 'LOG_LEVEL', value: 'info' },
								{
									name: 'FABRIKA_APP_RUNTIME_DATABASE_URL',
									valueFrom: { secretKeyRef: { name: run.serverSecret, key: 'FABRIKA_APP_RUNTIME_DATABASE_URL' } },
								},
								{ name: 'apiKey', valueFrom: { secretKeyRef: { name: run.serverSecret, key: 'apiKey' } } },
							],
						}],
					},
				},
			},
		})
	})

	test('a secret value is in its own Secret only, and the provisioning credential in no object of the server', () => {
		const { migration, serverSecret, ...rest } = workloads
		expect(serverSecret).toMatchObject({ immutable: true, metadata: { name: run.serverSecret, labels: { 'fabrika/run': TOKEN } } })
		expect(text(serverSecret)).toContain(encoded(RUNTIME_URL))
		const migrationSecret = migration?.secret?.('0accec26-d6de-4757-8e74-d080f38eaaab')
		expect(text(migrationSecret)).toContain(encoded(OWNER_URL))
		// It belongs to the Job, so the cluster deletes it with the Job whatever became of the run.
		expect(migrationSecret).toMatchObject({
			metadata: { name: run.migrationSecret, ownerReferences: [{ kind: 'Job', name: run.migrationJob, uid: '0accec26-d6de-4757-8e74-d080f38eaaab' }] },
		})
		for (const object of [migration?.job, rest]) {
			for (const value of [OWNER_URL, RUNTIME_URL, 'key-value']) {
				expect(text(object)).not.toContain(value)
				expect(text(object)).not.toContain(encoded(value))
			}
		}
		expect(text([serverSecret, rest])).not.toContain('"FABRIKA_APP_DATABASE_URL"')
		expect(text([migration?.job, migrationSecret])).not.toContain('FABRIKA_APP_RUNTIME_DATABASE_URL')
	})

	test("the migration gets its own Secret and none of the application's variables, which could run code beside it", () => {
		const { migration, deployment } = gcpWorkloads(input({ environment: { BUN_OPTIONS: '--eval=1', LD_PRELOAD: '/tmp/x.so' } }))
		expect(migration?.job).toMatchObject({
			spec: {
				template: {
					spec: {
						containers: [{
							env: [{
								name: 'FABRIKA_APP_DATABASE_URL',
								valueFrom: { secretKeyRef: { name: run.migrationSecret, key: 'FABRIKA_APP_DATABASE_URL' } },
							}],
						}],
					},
				},
			},
		})
		expect(text(migration?.job)).not.toContain('BUN_OPTIONS')
		expect(text(deployment)).toContain('BUN_OPTIONS')
	})

	test("under the namespace's default-deny, only its proxy reaches the server and nothing reaches the migration", () => {
		expect(workloads.ingressPolicy).toMatchObject({
			metadata: { labels: resources.labels },
			spec: {
				podSelector: { matchLabels: resources.selector },
				ingress: [{ from: [{ podSelector: { matchLabels: { 'fabrika/component': 'proxy' } } }], ports: [{ port: 3000 }] }],
			},
		})
		expect(workloads.service).toMatchObject({ spec: { type: 'ClusterIP', selector: resources.selector, ports: [{ port: 3000, targetPort: 3000 }] } })
		// The Job's pods carry another component, so neither selector takes them, and the default-deny is all they have.
		expect(workloads.migration?.job).toMatchObject({ spec: { template: { metadata: { labels: { 'fabrika/component': 'migration' } } } } })
	})

	test('the init commands run once, in order, in one Job', () => {
		expect(workloads.migration?.job).toMatchObject({
			metadata: { name: run.migrationJob, labels: { 'fabrika/run': TOKEN } },
			spec: {
				backoffLimit: 0,
				template: { spec: { containers: [{ command: ['sh', '-c', `'sh' '${MIGRATE[1]}' && 'sh' '${CHECK[1]}'`] }] } },
			},
		})
	})

	test('applied again from the same values in another order change nothing', async () => {
		const fake = fakeKubernetes(['fabrika-main'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const reversed = (values: Readonly<Record<string, string>>) => Object.fromEntries(Object.entries(values).reverse())
		const { environment, secrets } = input()
		const again = gcpWorkloads(input({ environment: reversed(environment), secrets: reversed(secrets) }))
		const addresses = {
			ingressPolicy: {
				group: 'networking.k8s.io',
				version: 'v1',
				resource: 'networkpolicies',
				namespace: 'fabrika-main',
				name: resources.ingressPolicy,
			},
			service: { group: '', version: 'v1', resource: 'services', namespace: 'fabrika-main', name: resources.service },
			deployment: { group: 'apps', version: 'v1', resource: 'deployments', namespace: 'fabrika-main', name: resources.deployment },
		} as const
		for (const kind of ['ingressPolicy', 'service', 'deployment'] as const) {
			const first = await applyObject(client, 'Objects.Apply', addresses[kind], workloads[kind])
			expect(await applyObject(client, 'Objects.Apply', addresses[kind], again[kind])).toEqual(first)
		}
	})

	test('an application without a database or secrets has no migration and no Secret', () => {
		const plain = gcpWorkloads(input({ rendered: { init: [], start: ['bun', 'server.js'] }, secrets: {}, migrationSecrets: {} }))
		expect(plain).toMatchObject({ migration: null, serverSecret: null })
	})

	test('refuses what would leak a credential or move the server, naming the argument only', () => {
		const wrong: readonly (readonly [Partial<GcpWorkloadInput>, string])[] = [
			[{ environment: { PORT: '80' } }, 'the variable PORT'],
			[{ secrets: { PORT: '80' } }, 'the variable PORT'],
			[{ secrets: { FABRIKA_APP_DATABASE_URL: OWNER_URL } }, "the server's secret FABRIKA_APP_DATABASE_URL"],
			[{ environment: { FABRIKA_APP_RUNTIME_DATABASE_URL: RUNTIME_URL } }, 'the plain variable FABRIKA_APP_RUNTIME_DATABASE_URL'],
			[{ environment: { apiKey: 'key-value' } }, 'the variable apiKey (plain and secret)'],
			[{ rendered: { init: [], start: ['bun'] } }, 'migration secrets without an init command'],
			[{ rendered: { init: [[]], start: ['bun'] } }, 'the image commands'],
			[{ healthPath: '/../admin' }, 'the health path'],
		]
		for (const [over, what] of wrong) {
			let message = 'rendered'
			try {
				gcpWorkloads(input(over))
			} catch (error) {
				message = error instanceof Error ? error.message : 'not an error'
			}
			expect(message).toContain(what)
			for (const value of [OWNER_URL, RUNTIME_URL, 'key-value']) expect(message).not.toContain(value)
		}
	})
})

describe('commands in order', () => {
	const run = async (commands: readonly (readonly string[])[]): Promise<{ readonly status: number; readonly output: string }> => {
		const child = Bun.spawn([...commandInOrder(commands)], { stdout: 'pipe', stderr: 'ignore' })
		return { output: await new Response(child.stdout).text(), status: await child.exited }
	}

	test('reach the shell word by word, and the first failure ends them with its status', async () => {
		const word = `a 'b' "$HOME" \`id\` \\ && c`
		expect(await run([['printf', '%s\n', word], ['printf', '%s\n', 'second']])).toEqual({ status: 0, output: `${word}\nsecond\n` })
		expect(await run([['sh', '-c', 'exit 3'], ['echo', 'never']])).toEqual({ status: 3, output: '' })
		expect(commandInOrder([['bun', 'x']])).toEqual(['bun', 'x'])
	})
})
