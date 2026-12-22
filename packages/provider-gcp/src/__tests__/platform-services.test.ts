// The platform's services rendered from the installation model: no credential outside a Secret, who may reach whom, whose
// account each pod runs as, and that Control is given every variable its composition root asks for.

import { type ModelVariable, variableKey } from '@fabrika/installation-init'
import { applyObject, kubernetesClient } from '@fabrika/kubernetes'
import { fakeKubernetes } from '@fabrika/kubernetes/testing'
import { GoogleBlobStore, openBlobStore, parseGoogleStorageConnection, WORKLOAD_IDENTITY_CREDENTIALS } from '@fabrika/platform-node'
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { gcpClusterObjects } from '../installation/cluster'
import {
	GCP_PROVIDER_VARIABLES,
	GCP_PROXY_IAM_KEY,
	GCP_RENDERED_SERVICES,
	gcpPlatformModel,
	type GcpRenderedService,
	isGcpSecretVariable,
} from '../installation/platform-model'
import { gcpServiceObjects, type GcpServicesInput, type GcpServiceVariables } from '../installation/platform-services'
import { COORDINATES } from './helpers/coordinates'

const REPOSITORY = join(import.meta.dir, '../../../..')
const DIGEST = `sha256:${'a'.repeat(64)}`
/** What the renderer writes itself, beside the model's fixed variables and addresses. */
const WRITTEN = /^FABRIKA_GCP_(?!PROXY_IAM_|INSTALLATION_HOSTS$|DATABASE_KEY$)/

/** Every variable the model and the provider declare without a condition, but the ones the renderer writes. */
function variablesOf(service: GcpRenderedService): GcpServiceVariables {
	const given = [...gcpPlatformModel.services[service].environment, ...GCP_PROVIDER_VARIABLES[service]].filter((variable: ModelVariable) =>
		variable.kind !== 'fixed' && variable.kind !== 'address' && !('bucket' in variable) && !('when' in variable && variable.when !== undefined)
		&& !WRITTEN.test(variableKey(variable))
	)
	const valued = (variables: readonly ModelVariable[], what: string) =>
		new Map(variables.map((variable) => [variableKey(variable), `${what} ${variableKey(variable)}`]))
	return {
		values: valued(given.filter((variable) => !isGcpSecretVariable(variable)), 'the'),
		secrets: valued(given.filter(isGcpSecretVariable), 'hidden'),
		mail: new Map(),
	}
}

const input: GcpServicesInput = {
	coordinates: COORDINATES,
	servicesDigest: DIGEST,
	baseImage: `docker.io/oven/bun@sha256:${'b'.repeat(64)}`,
	commitSha: 'c'.repeat(40),
	variables: { iam: variablesOf('iam'), control: variablesOf('control'), operations: variablesOf('operations') },
}

/** `input` with some of one service's variables changed; `undefined` takes one out. */
function changed(
	service: GcpRenderedService,
	change: { readonly [kind in keyof GcpServiceVariables]?: Readonly<Record<string, string>> } & { readonly without?: string },
): GcpServicesInput {
	const merged = (base: ReadonlyMap<string, string>, more: Readonly<Record<string, string>> = {}) =>
		new Map([...base, ...Object.entries(more)].filter(([name]) => name !== change.without))
	const { values, secrets, mail } = input.variables[service]
	const variables = { values: merged(values, change.values), secrets: merged(secrets, change.secrets), mail: merged(mail, change.mail) }
	return { ...input, variables: { ...input.variables, [service]: variables } }
}

const podSchema = z.object({
	serviceAccountName: z.string(),
	automountServiceAccountToken: z.boolean(),
	containers: z.array(z.object({
		image: z.string(),
		command: z.array(z.string()),
		env: z.array(z.object({
			name: z.string(),
			value: z.string().optional(),
			valueFrom: z.object({ secretKeyRef: z.object({ name: z.string(), key: z.string() }) }).optional(),
		})),
	})).length(1),
})
const templateSchema = z.object({ metadata: z.object({ labels: z.record(z.string()) }), spec: podSchema })
const deploymentSchema = z.object({ spec: z.object({ template: templateSchema }) })
const cronJobSchema = z.object({
	spec: z.object({ schedule: z.string(), jobTemplate: z.object({ spec: z.object({ template: templateSchema }) }) }),
})
const policySchema = z.object({
	metadata: z.object({ name: z.string() }),
	spec: z.object({
		podSelector: z.object({ matchLabels: z.record(z.string()) }),
		ingress: z.array(z.object({ from: z.array(z.object({ podSelector: z.object({ matchLabels: z.record(z.string()) }) })), ports: z.unknown() })),
	}),
})

/** The rendered object of `kind` named `name`. */
function object(kind: string, name: string, from: GcpServicesInput = input): Readonly<Record<string, unknown>> {
	const found = gcpServiceObjects(from).find((candidate) => candidate.object['kind'] === kind && candidate.address.name === name)
	if (found === undefined) throw new Error(`no ${kind} ${name}`)
	return found.object
}
const serverPod = (service: GcpRenderedService, from?: GcpServicesInput) => deploymentSchema.parse(object('Deployment', service, from)).spec.template
const jobPod = (service: GcpRenderedService) => cronJobSchema.parse(object('CronJob', `${service}-job`)).spec.jobTemplate.spec.template
const environmentOf = (pod: z.infer<typeof templateSchema>) => pod.spec.containers[0]?.env ?? []

describe("the platform's services in the cluster", () => {
	test('are applied each with what its pods need first, and a second time change nothing', async () => {
		const cluster = fakeKubernetes()
		const client = kubernetesClient({ credentials: cluster.credentials, fetch: cluster.fetch })
		const apply = async () => {
			for (const { operation, address, object } of [...gcpClusterObjects(COORDINATES), ...gcpServiceObjects(input)]) {
				await applyObject(client, operation, address, object)
			}
		}
		await apply()
		const iam = gcpServiceObjects(input).filter(({ object }) => JSON.stringify(object['metadata']).includes('"fabrika/service":"iam"'))
		expect(iam.map(({ object, address }) => `${object['kind']} ${address.name}`)).toEqual([
			'ServiceAccount iam',
			expect.stringMatching(/^Secret iam-[0-9a-f]{16}$/),
			'NetworkPolicy iam-from-operations',
			'NetworkPolicy iam-from-control',
			'NetworkPolicy iam-from-proxy',
			'Service iam',
			'Deployment iam',
			'CronJob iam-job',
		])
		const stored = () => JSON.stringify(cluster.paths().map((path) => cluster.get(path)))
		const before = stored()
		await apply()
		expect(stored()).toBe(before)
	})

	test.each([...GCP_RENDERED_SERVICES])('%s migrates, then serves, and its maintenance runs with the same variables', (service) => {
		const { entry, jobs: [job] } = gcpPlatformModel.services[service]
		const [server] = serverPod(service).spec.containers
		expect(server?.image).toBe(`europe-west3-docker.pkg.dev/fabrika-prod/fabrika/platform/services@${DIGEST}`)
		expect(server?.command).toEqual(['sh', '-c', `bun ${entry?.migrate} && exec bun ${entry?.server}`])
		expect(jobPod(service).spec.containers[0]?.command).toEqual(['bun', job?.command ?? ''])
		expect(cronJobSchema.parse(object('CronJob', `${service}-job`)).spec.schedule).toBe(job?.schedule ?? '')
		expect(environmentOf(jobPod(service))).toEqual(environmentOf(serverPod(service)))
		for (const script of [entry?.migrate, entry?.server, job?.command]) expect(existsSync(join(REPOSITORY, script ?? ''))).toBe(true)
	})

	test('no credential is anywhere but in its own Secret', () => {
		for (const { object } of gcpServiceObjects(input)) {
			if (object['kind'] !== 'Secret') expect(JSON.stringify(object)).not.toContain('hidden')
		}
		for (const service of GCP_RENDERED_SERVICES) {
			const { secrets } = input.variables[service]
			const referred = environmentOf(serverPod(service)).flatMap(({ name, valueFrom }) =>
				valueFrom === undefined ? [] : [[name, valueFrom.secretKeyRef]]
			)
			const [name = ''] = referred.map(([, reference]) => typeof reference === 'string' ? '' : reference?.name ?? '')
			expect(referred).toEqual([...secrets.keys()].sort().map((key) => [key, { name, key }]))
			const { data, immutable } = z.object({ data: z.record(z.string()), immutable: z.literal(true) }).parse(object('Secret', name))
			expect(immutable).toBe(true)
			expect(data).toEqual(Object.fromEntries([...secrets].map(([key, value]) => [key, Buffer.from(value).toString('base64')])))
		}
	})

	test('a changed credential makes another Secret, which the pods then name, and another order does not', () => {
		const secretOf = (from: GcpServicesInput) =>
			environmentOf(serverPod('iam', from)).find(({ valueFrom }) => valueFrom !== undefined)?.valueFrom?.secretKeyRef.name
		const before = secretOf(input)
		expect(secretOf(changed('iam', { secrets: { FABRIKA_IAM_RPC_KEY: 'another' } }))).not.toBe(before)
		const { secrets } = input.variables.iam
		const reversed = { ...input, variables: { ...input.variables, iam: { ...input.variables.iam, secrets: new Map([...secrets].reverse()) } } }
		expect(secretOf(reversed)).toBe(before)
	})

	test('a service is reached by the services that call it, on its port, and by nobody else', () => {
		const admitted = gcpServiceObjects(input).filter(({ object }) => object['kind'] === 'NetworkPolicy').map(({ object }) => {
			const { spec: { podSelector, ingress } } = policySchema.parse(object)
			expect(podSelector.matchLabels['fabrika/component']).toBe('server')
			expect(ingress).toHaveLength(1)
			expect(ingress[0]?.ports).toEqual([{ protocol: 'TCP', port: 3000 }])
			return `${podSelector.matchLabels['fabrika/service']} from ${
				ingress[0]?.from.map((peer) => peer.podSelector.matchLabels['fabrika/service']).join()
			}`
		})
		expect(admitted.sort()).toEqual([
			'control from iam',
			'control from proxy',
			'iam from control',
			'iam from operations',
			'iam from proxy',
			'operations from control',
			'operations from proxy',
		])
		// The callers' selector covers their maintenance too, and a server's own never a maintenance pod.
		for (const service of GCP_RENDERED_SERVICES) {
			expect(serverPod(service).metadata.labels).toMatchObject({ 'fabrika/service': service, 'fabrika/component': 'server' })
			expect(jobPod(service).metadata.labels).toMatchObject({ 'fabrika/service': service, 'fabrika/component': 'job' })
		}
	})

	test("each service runs as its own account, and only Control's pods hold a Kubernetes token", () => {
		const coordinates = { ...COORDINATES, control: { namespace: 'platform', serviceAccount: 'deployer' } }
		const accounts = gcpServiceObjects({ ...input, coordinates }).flatMap(({ object }) => {
			if (object['kind'] === 'Deployment') return [deploymentSchema.parse(object).spec.template.spec]
			return object['kind'] === 'CronJob' ? [cronJobSchema.parse(object).spec.jobTemplate.spec.template.spec] : []
		})
		expect(accounts.map((pod) => [pod.serviceAccountName, pod.automountServiceAccountToken])).toEqual([
			['iam', false],
			['iam', false],
			['deployer', true],
			['deployer', true],
			['operations', false],
			['operations', false],
		])
	})

	test("Control is given every variable its composition root requires, and the installation's address of IAM", () => {
		const source = readFileSync(join(REPOSITORY, 'packages/control/src/gcp/provider.ts'), 'utf8')
		const required = [...source.matchAll(/(?:required|namespaced)\(source, '([A-Z_]+)'\)/g)].map((match) => match[1] ?? '')
		const own = required.filter((name) => name.startsWith('FABRIKA_GCP_'))
		expect(own.length).toBeGreaterThan(15)
		const given = environmentOf(serverPod('control'))
		expect(given.map(({ name }) => name)).toEqual(expect.arrayContaining(own))
		expect([...GCP_PROVIDER_VARIABLES.control].map(variableKey).sort()).toEqual([...new Set(own)].sort())
		expect(given).toContainEqual({ name: 'FABRIKA_IAM_RPC_URL', value: 'http://iam:3000' })
	})

	test('Control and Operations open a bucket each, their own, as their account, and IAM none', () => {
		const opened = (service: GcpRenderedService, prefix: string) => {
			const variables = Object.fromEntries(environmentOf(serverPod(service)).map(({ name, value }) => [name, value]))
			expect(openBlobStore(variables, prefix)).toBeInstanceOf(GoogleBlobStore)
			return parseGoogleStorageConnection(variables, prefix).bucket
		}
		expect(opened('control', 'FABRIKA_CONTROL_RUN_LOGS')).toBe('fabrika-prod-run-logs')
		expect(opened('operations', 'FABRIKA_OPERATIONS_BLOB')).toBe('fabrika-prod-operations')
		expect(JSON.stringify(object('Deployment', 'iam'))).not.toContain(WORKLOAD_IDENTITY_CREDENTIALS)
	})

	test('a variable that is missing, unknown, the renderer’s own or given the wrong way is refused by name, never by value', () => {
		const refusal = (service: GcpRenderedService, change: Parameters<typeof changed>[1]): string => {
			try {
				gcpServiceObjects(changed(service, change))
			} catch (error) {
				return error instanceof Error ? error.message : ''
			}
			throw new Error('not refused')
		}
		expect(refusal('iam', { without: 'FABRIKA_IAM_SIGNING_KEYS' })).toBe("gcp services: iam's FABRIKA_IAM_SIGNING_KEYS is not given")
		expect(refusal('operations', { values: { OTHER: 'private' } })).toBe('gcp services: operations reads no OTHER')
		expect(refusal('control', { values: { FABRIKA_GCP_CLUSTER: 'other' } })).toContain("is the renderer's own")
		expect(refusal('control', { without: GCP_PROXY_IAM_KEY, values: { [GCP_PROXY_IAM_KEY]: 'private' } })).toContain('is not given')
		expect(refusal('iam', { values: { FABRIKA_IAM_RPC_KEY: 'private' } })).toBe(
			"gcp services: iam's FABRIKA_IAM_RPC_KEY is a credential: it goes into the Secret",
		)
		expect(refusal('iam', { secrets: { ISSUER: 'private' } })).toContain('is a plain value')
		// Every variable of a bucket's, a key for it too.
		for (const name of ['FABRIKA_CONTROL_RUN_LOGS_BUCKET', 'FABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY']) {
			expect(refusal('control', { secrets: { [name]: 'private' } })).toBe(`gcp services: control's ${name} is the renderer's own`)
		}
		// The mail's variables have no name in the model, so they come apart, and each goes into the Secret.
		expect(refusal('iam', { values: { SMTP_HOST: 'private' } })).toBe('gcp services: iam reads no SMTP_HOST')
		expect(refusal('iam', { secrets: { SMTP_HOST: 'private' } })).toBe('gcp services: iam reads no SMTP_HOST')
		expect(refusal('iam', { mail: { ISSUER: 'private' } })).toBe("gcp services: iam's ISSUER is not the mail's")
		expect(refusal('operations', { mail: { SMTP_HOST: 'private' } })).toBe('gcp services: operations sends no mail, so it reads no SMTP_HOST')
		const sent = environmentOf(serverPod('iam', changed('iam', { mail: { SMTP_HOST: 'private' } }))).find(({ name }) => name === 'SMTP_HOST')
		expect(sent).toBeDefined()
		expect(JSON.stringify(sent)).not.toContain('private')
	})

	test('an image without a digest and a release without a full commit are refused', () => {
		expect(() => gcpServiceObjects({ ...input, servicesDigest: 'latest' })).toThrow("the services' digest")
		expect(() => gcpServiceObjects({ ...input, baseImage: 'docker.io/oven/bun:1' })).toThrow('the base image')
		expect(() => gcpServiceObjects({ ...input, commitSha: 'main' })).toThrow("the release's commit")
	})
})
