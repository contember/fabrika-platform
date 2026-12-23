// The renderers: each object as the API takes it, every pod under the restricted profile with no service account
// token, a NetworkPolicy that never selects everyone, a Secret that never changes, and a refusal that names the
// argument, never a value.

import { describe, expect, test } from 'bun:test'
import {
	allowAddressesPolicy,
	allowAddressPolicy,
	allowIngressPolicy,
	type ContainerInput,
	cronJobObject,
	denyIngressPolicy,
	type DeploymentInput,
	deploymentObject,
	httpRouteObject,
	jobObject,
	limitEgressPolicy,
	namespaceObject,
	type PodAccount,
	secretObject,
	serviceObject,
} from '..'

const image = `europe-west3-docker.pkg.dev/fabrika-prod/fabrika-apps/notes/prod@sha256:${'a'.repeat(64)}`
const probe = { path: '/healthz', periodSeconds: 5, failureThreshold: 3, timeoutSeconds: 3 }
const container: ContainerInput & { readonly port: number } = {
	name: 'server',
	image,
	command: ['bun', 'run', 'start'],
	env: [{ name: 'NODE_ENV', value: 'production' }, { name: 'API_KEY', secret: { name: 's5-notes-prod-1a2b3c4d', key: 'API_KEY' } }],
	cpu: '250m',
	memory: '512Mi',
	runAs: { uid: 1000, gid: 1000 },
	port: 3000,
	probes: { startup: { ...probe, failureThreshold: 24 }, readiness: probe, liveness: { ...probe, periodSeconds: 10 } },
}
const selector: Readonly<Record<string, string>> = { 'app.kubernetes.io/name': 'notes', 'app.kubernetes.io/instance': 'prod' }
const deployment = {
	namespace: 'ns-acme-prod',
	name: 'e5-notes-prod',
	selector,
	labels: { 'app.kubernetes.io/managed-by': 'fabrika' },
	podAnnotations: { 'fabrika/run': '11111111-2222-4333-8444-555555555555' },
	replicas: 1,
	progressDeadlineSeconds: 600,
	container,
}

/** The message `render` throws. */
function refusal(render: () => unknown): string {
	try {
		render()
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the input was not refused')
}

describe('a Deployment', () => {
	test('rolls with no pod down, keeps revisions for a revert, and selects its pods by labels that never change', () => {
		const rendered = deploymentObject(deployment)
		expect(rendered).toMatchObject({
			apiVersion: 'apps/v1',
			kind: 'Deployment',
			metadata: { name: 'e5-notes-prod', namespace: 'ns-acme-prod', labels: { ...deployment.labels, ...selector } },
			spec: {
				replicas: 1,
				revisionHistoryLimit: 10,
				progressDeadlineSeconds: 600,
				selector: { matchLabels: selector },
				strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
				template: { metadata: { labels: { ...deployment.labels, ...selector }, annotations: deployment.podAnnotations } },
			},
		})
	})

	test('runs its pod under the restricted profile, with no service account token and its probes on its port', () => {
		const pod = deploymentObject(deployment)['spec']
		expect(pod).toMatchObject({
			template: {
				spec: {
					automountServiceAccountToken: false,
					enableServiceLinks: false,
					restartPolicy: 'Always',
					securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
					containers: [{
						name: 'server',
						image,
						command: ['bun', 'run', 'start'],
						env: [
							{ name: 'NODE_ENV', value: 'production' },
							{ name: 'API_KEY', valueFrom: { secretKeyRef: { name: 's5-notes-prod-1a2b3c4d', key: 'API_KEY' } } },
						],
						resources: { requests: { cpu: '250m', memory: '512Mi' }, limits: { cpu: '250m', memory: '512Mi' } },
						ports: [{ name: 'http', containerPort: 3000, protocol: 'TCP' }],
						startupProbe: { httpGet: { path: '/healthz', port: 3000 }, failureThreshold: 24 },
						readinessProbe: { httpGet: { path: '/healthz', port: 3000 } },
						livenessProbe: { httpGet: { path: '/healthz', port: 3000 }, periodSeconds: 10 },
						securityContext: {
							runAsNonRoot: true,
							runAsUser: 1000,
							runAsGroup: 1000,
							allowPrivilegeEscalation: false,
							capabilities: { drop: ['ALL'] },
							seccompProfile: { type: 'RuntimeDefault' },
						},
					}],
				},
			},
		})
	})

	test('sends every dollar sign of a plain value and of the command as two, which Kubernetes reads as one', () => {
		const texts = ['a$$b', '$(API_KEY)', 'cost: 5$', 'no dollar']
		const sent = ['a$$$$b', '$$(API_KEY)', 'cost: 5$$', 'no dollar']
		const env = texts.map((value, index) => ({ name: `V${index}`, value }))
		expect(deploymentObject({ ...deployment, container: { ...container, command: texts, env } })).toMatchObject({
			spec: { template: { spec: { containers: [{ command: sent, env: sent.map((value, index) => ({ name: `V${index}`, value })) }] } } },
		})
		// A Secret's value is not rewritten, so it goes as it is.
		const secret = secretObject({ namespace: 'ns-acme-prod', name: 's5-notes', labels: {}, data: { KEY: 'a$$b' } })
		expect(secret).toMatchObject({ data: { KEY: Buffer.from('a$$b').toString('base64') } })
	})

	test('refuses what it would not run, naming the argument and never a value', () => {
		const secretValue = 'sk_live_must_not_be_quoted'
		const cases: readonly [Partial<DeploymentInput>, string][] = [
			[{ container: { ...container, image: image.replace(/@sha256:.*/, ':latest') } }, 'an image (by digest)'],
			[{ container: { ...container, runAs: { uid: 0, gid: 0 } } }, 'a non-root user'],
			[{ container: { ...container, cpu: '0.25' } }, 'a resource request'],
			[{ container: { ...container, command: [] } }, 'a command'],
			[{ container: { ...container, env: [{ name: 'A-B', value: secretValue }] } }, 'an environment variable name'],
			[{ container: { ...container, env: [{ name: 'A', value: secretValue }, { name: 'A', value: secretValue }] } }, 'an environment variable name'],
			[{ container: { ...container, env: [{ name: 'A', value: secretValue.repeat(4000) }] } }, 'an environment variable value'],
			[{ container: { ...container, probes: { startup: probe, readiness: { ...probe, path: '/../admin' }, liveness: probe } } }, 'a probe path'],
			[{ selector: {} }, "a Deployment's selector"],
			[{ selector: { app: 'a,b=c' } }, "a Deployment's selector"],
			[{ namespace: 'ns/other' }, 'a namespace name'],
			[{ replicas: 0 }, 'a replica count'],
			[{ progressDeadlineSeconds: 5 }, 'a progress deadline'],
			[{ drainSeconds: 0 }, 'a drain'],
		]
		for (const [change, what] of cases) {
			const message = refusal(() => deploymentObject({ ...deployment, ...change }))
			expect(message).toBe(`kubernetes objects: ${what} is not one Fabrika renders`)
			expect(message).not.toContain(secretValue)
		}
	})
})

describe('the network', () => {
	test('a block is closed to a namespace, and one address of it opened again on one port', () => {
		const at = { namespace: 'ns-acme-prod', name: 'limit' }
		expect(limitEgressPolicy({ ...at, except: '10.64.16.0/24' })).toMatchObject({
			spec: {
				podSelector: {},
				policyTypes: ['Egress'],
				egress: [{ to: [{ ipBlock: { cidr: '0.0.0.0/0', except: ['10.64.16.0/24'] } }, { namespaceSelector: {} }] }],
			},
		})
		expect(allowAddressPolicy({ ...at, address: '10.64.16.5', port: 5432 })).toMatchObject({
			spec: {
				podSelector: {},
				policyTypes: ['Egress'],
				egress: [{ to: [{ ipBlock: { cidr: '10.64.16.5/32' } }], ports: [{ protocol: 'TCP', port: 5432 }] }],
			},
		})
		for (const except of ['0.0.0.0/0', '10.64.16.0', 'example.com']) expect(() => limitEgressPolicy({ ...at, except })).toThrow('address blocks')
		for (const address of ['10.64.16.0/24', '::1', '']) expect(() => allowAddressPolicy({ ...at, address, port: 5432 })).toThrow('address')
	})

	test("a namespace's default-deny admits nothing, and an allowance admits one selector's pods on one port", () => {
		expect(denyIngressPolicy({ namespace: 'ns-acme-prod', name: 'deny-ingress' })).toEqual({
			apiVersion: 'networking.k8s.io/v1',
			kind: 'NetworkPolicy',
			metadata: { name: 'deny-ingress', namespace: 'ns-acme-prod' },
			spec: { podSelector: {}, policyTypes: ['Ingress'] },
		})
		const from = { 'fabrika/role': 'proxy' }
		const labels = { app: 'notes' }
		expect(allowIngressPolicy({ namespace: 'ns-acme-prod', name: 'e5-notes-prod', labels, to: selector, from, port: 3000 })).toMatchObject({
			metadata: { name: 'e5-notes-prod', labels },
			spec: {
				podSelector: { matchLabels: selector },
				policyTypes: ['Ingress'],
				ingress: [{ from: [{ podSelector: { matchLabels: from } }], ports: [{ protocol: 'TCP', port: 3000 }] }],
			},
		})
	})

	test('an allowance of address blocks names them and its ports, never everyone', () => {
		const input = { namespace: 'ns-acme-prod', name: 'proxy', labels: {}, to: { role: 'proxy' }, from: ['35.191.0.0/16'], ports: [8080, 8081] }
		expect(allowAddressesPolicy(input)['spec']).toEqual({
			podSelector: { matchLabels: { role: 'proxy' } },
			policyTypes: ['Ingress'],
			ingress: [{ from: [{ ipBlock: { cidr: '35.191.0.0/16' } }], ports: [{ protocol: 'TCP', port: 8080 }, { protocol: 'TCP', port: 8081 }] }],
		})
		for (const from of [[], ['0.0.0.0/0'], ['35.191.0.0'], ['300.1.1.0/24'], ['35.191.0.0/16', '::/0']]) {
			expect(refusal(() => allowAddressesPolicy({ ...input, from }))).toContain("a policy's address blocks")
		}
		expect(refusal(() => allowAddressesPolicy({ ...input, ports: [] }))).toContain("a policy's ports")
		expect(refusal(() => allowAddressesPolicy({ ...input, to: {} }))).toContain("a policy's selectors")
	})

	test('an allowance that selects everyone is refused', () => {
		const input = { namespace: 'ns-acme-prod', name: 'e5-notes-prod', labels: {}, to: selector, from: { 'fabrika/role': 'proxy' }, port: 3000 }
		expect(refusal(() => allowIngressPolicy({ ...input, from: {} }))).toContain("a policy's selectors")
		expect(refusal(() => allowIngressPolicy({ ...input, to: {} }))).toContain("a policy's selectors")
		expect(refusal(() => allowIngressPolicy({ ...input, port: 70_000 }))).toContain('a port')
	})

	test('a route sends one exact host of one listener to one Service, never a wildcard', () => {
		const input = {
			namespace: 'ns-acme-prod',
			name: 'host-1',
			labels: {},
			host: 'notes.example.com',
			gateway: { namespace: 'fabrika', name: 'public', listener: 'https' },
			service: { name: 'proxy', port: 8080 },
		}
		expect(httpRouteObject(input)['spec']).toEqual({
			parentRefs: [{ group: 'gateway.networking.k8s.io', kind: 'Gateway', namespace: 'fabrika', name: 'public', sectionName: 'https' }],
			hostnames: ['notes.example.com'],
			rules: [{
				matches: [{ path: { type: 'PathPrefix', value: '/' } }],
				backendRefs: [{ group: '', kind: 'Service', name: 'proxy', port: 8080, weight: 1 }],
			}],
		})
		for (const host of ['*.example.com', '', 'localhost', 'Notes.example.com', 'notes.example.com.']) {
			expect(() => httpRouteObject({ ...input, host })).toThrow("a route's host")
		}
	})

	test('a Service is internal to the cluster, in front of the selected pods', () => {
		const service = serviceObject({ namespace: 'ns-acme-prod', name: 'e5-notes-prod', labels: {}, selector, port: 80, targetPort: 3000 })
		expect(service['spec']).toEqual({ type: 'ClusterIP', selector, ports: [{ name: 'http', protocol: 'TCP', port: 80, targetPort: 3000 }] })
		expect(namespaceObject({ name: 'ns-acme-prod', labels: { 'app.kubernetes.io/managed-by': 'fabrika' } })).toEqual({
			apiVersion: 'v1',
			kind: 'Namespace',
			metadata: {
				name: 'ns-acme-prod',
				labels: { 'app.kubernetes.io/managed-by': 'fabrika', 'pod-security.kubernetes.io/enforce': 'restricted' },
			},
		})
	})
})

describe('a Job and a Secret', () => {
	test('a Job runs once, bounded, and is removed a day after it finished', () => {
		const { port: _port, probes: _probes, ...init } = container
		const job = jobObject({ namespace: 'ns-acme-prod', name: 'm5-notes-prod-11111111', labels: selector, activeDeadlineSeconds: 1800, container: init })
		expect(job).toMatchObject({
			apiVersion: 'batch/v1',
			kind: 'Job',
			spec: {
				backoffLimit: 0,
				activeDeadlineSeconds: 1800,
				ttlSecondsAfterFinished: 86_400,
				template: { metadata: { labels: selector }, spec: { restartPolicy: 'Never', automountServiceAccountToken: false } },
			},
		})
		expect(JSON.stringify(job)).not.toContain('Probe')
	})

	test('a CronJob runs once per start in UTC, bounded, never two at once', () => {
		const { port: _port, probes: _probes, ...once } = container
		const input = { namespace: 'fabrika', name: 'iam-job', labels: selector, schedule: '*/5 * * * *', activeDeadlineSeconds: 1800, container: once }
		expect(cronJobObject({ ...input, account: { name: 'iam' } })).toMatchObject({
			apiVersion: 'batch/v1',
			kind: 'CronJob',
			spec: {
				schedule: '*/5 * * * *',
				timeZone: 'Etc/UTC',
				concurrencyPolicy: 'Forbid',
				startingDeadlineSeconds: 120,
				jobTemplate: {
					spec: {
						backoffLimit: 0,
						activeDeadlineSeconds: 1800,
						template: {
							metadata: { labels: selector },
							spec: { restartPolicy: 'Never', serviceAccountName: 'iam', automountServiceAccountToken: false },
						},
					},
				},
			},
		})
		for (const schedule of ['@daily', '* * * *', '0 3 * * * *', 'TZ=UTC 0 3 * * *', '*/0 * * * *']) {
			expect(refusal(() => cronJobObject({ ...input, schedule }))).toContain('a schedule')
		}
		expect(refusal(() => cronJobObject({ ...input, name: 'j'.repeat(53) }))).toContain('a CronJob name')
		expect(refusal(() => cronJobObject({ ...input, activeDeadlineSeconds: 5 }))).toContain('deadline')
	})

	test('a pod gets the token of its service account only where it is asked for', () => {
		const pod = (account?: PodAccount) => deploymentObject({ ...deployment, ...(account === undefined ? {} : { account }) })['spec']
		expect(pod({ name: 'control', token: true })).toMatchObject({
			template: { spec: { serviceAccountName: 'control', automountServiceAccountToken: true } },
		})
		expect(pod({ name: 'iam' })).toMatchObject({ template: { spec: { serviceAccountName: 'iam', automountServiceAccountToken: false } } })
		expect(JSON.stringify(pod())).not.toContain('serviceAccountName')
		expect(refusal(() => pod({ name: 'Not A Name' }))).toContain("a pod's service account")
	})

	test('a Secret is immutable, its values base64 in data, and a refusal never quotes one', () => {
		const secret = secretObject({ namespace: 'ns-acme-prod', name: 's5-notes-prod-1a2b3c4d', labels: {}, data: { B: 'two', A: 'ůňí' } })
		expect(secret).toEqual({
			apiVersion: 'v1',
			kind: 'Secret',
			type: 'Opaque',
			immutable: true,
			metadata: { name: 's5-notes-prod-1a2b3c4d', namespace: 'ns-acme-prod', labels: {} },
			data: { A: Buffer.from('ůňí').toString('base64'), B: Buffer.from('two').toString('base64') },
		})
		const job = { name: 'm5-notes-prod-1a2b3c4d', uid: '0accec26-d6de-4757-8e74-d080f38eaaab' }
		expect(secretObject({ namespace: 'ns-acme-prod', name: 'p5-notes', labels: {}, data: {}, job })).toMatchObject({
			metadata: { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', ...job }] },
		})
		expect(refusal(() => secretObject({ namespace: 'ns-acme-prod', name: 'p5-notes', labels: {}, data: {}, job: { ...job, uid: '' } })))
			.toContain("a Secret's Job")
		const value = 'must-not-be-quoted'
		const message = refusal(() => secretObject({ namespace: 'ns-acme-prod', name: 's', labels: {}, data: { 'bad key': value } }))
		expect(message).toContain("a Secret's key")
		expect(message).not.toContain(value)
		expect(refusal(() => secretObject({ namespace: 'ns-acme-prod', name: 's', labels: {}, data: { A: 'x'.repeat(70_000) } }))).toContain(
			"a Secret's size",
		)
	})
})
