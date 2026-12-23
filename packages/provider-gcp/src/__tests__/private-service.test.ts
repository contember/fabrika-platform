// An application's private service (ADR-0097): what its objects say, what is refused, and that no policy of the namespace
// opens it.

import type { ServiceArtifact } from '@fabrika/auth-core'
import { allowAddressPolicy, limitEgressPolicy } from '@fabrika/kubernetes'
import { describe, expect, test } from 'bun:test'
import { EXCEPT_PRIVATE_SERVICES, gcpPrivateService, gcpServiceOrigins, privateServiceRefusal } from '../private-service'
import { gcpEnvironmentResources } from '../resources'

const NAMESPACE = 'ns-acme-prod'
const DIGEST = `sha256:${'c'.repeat(64)}`
const solver: ServiceArtifact = { image: `docker.io/acme/solver@${DIGEST}`, port: 8080, vcpu: null, memoryMib: null, maxInstances: 2, egress: [] }
const of = (service: Partial<ServiceArtifact> = {}) => ({ services: { solver: { ...solver, ...service } } })
const resources = gcpEnvironmentResources('notes', 'prod')

describe('a private service', () => {
	test('admits its own application on its port, reaches nothing and holds nothing', () => {
		const objects = gcpPrivateService(of({ vcpu: 1.5, memoryMib: 4096 }), NAMESPACE, resources)
		const pods = { 'fabrika/app': 'notes', 'fabrika/environment': 'prod', 'fabrika/component': 'service' }
		expect(objects?.policy).toMatchObject({
			metadata: { name: 'v5-notes-prod', namespace: NAMESPACE },
			spec: {
				podSelector: { matchLabels: pods },
				policyTypes: ['Ingress', 'Egress'],
				ingress: [{ from: [{ podSelector: { matchLabels: resources.selector } }] }],
			},
		})
		expect(JSON.stringify(objects?.policy)).not.toContain('"egress"')
		expect(objects?.service).toMatchObject({ metadata: { name: 'v5-notes-prod' }, spec: { selector: pods } })
		expect(objects?.deployment).toMatchObject({
			spec: {
				replicas: 2,
				strategy: { rollingUpdate: { maxUnavailable: 0, maxSurge: 2 } },
				template: {
					metadata: { labels: pods },
					spec: {
						automountServiceAccountToken: false,
						containers: [{
							image: solver.image,
							env: [],
							resources: { requests: { cpu: '1500m', memory: '4096Mi' } },
							readinessProbe: { tcpSocket: { port: 8080 } },
							securityContext: { runAsNonRoot: true },
						}],
					},
				},
			},
		})
		expect(gcpServiceOrigins(of(), resources)).toEqual({ FABRIKA_SERVICE_ORIGINS: '{"solver":"http://v5-notes-prod"}' })
	})

	test('keeps its address when the image moves to another port, so the version that serves still reaches the old pods', () => {
		const [before, after] = [8080, 9090].map((port) => gcpPrivateService(of({ port }), NAMESPACE, resources))
		// Each pod answers on the port its own container names `http`.
		expect(before?.service).toMatchObject({ spec: { ports: [{ port: 80, targetPort: 'http' }] } })
		expect(before?.deployment).toMatchObject({ spec: { template: { spec: { containers: [{ ports: [{ name: 'http', containerPort: 8080 }] }] } } } })
		expect(after?.deployment).toMatchObject({ spec: { template: { spec: { containers: [{ ports: [{ name: 'http', containerPort: 9090 }] }] } } } })
		expect([after?.service, after?.policy]).toEqual([before?.service, before?.policy])
		expect(gcpServiceOrigins(of({ port: 9090 }), resources)).toEqual(gcpServiceOrigins(of(), resources))
	})

	test('is left out by the policies that open the namespace', () => {
		const at = { namespace: NAMESPACE, name: 'open', exceptPods: EXCEPT_PRIVATE_SERVICES }
		const others = { spec: { podSelector: { matchExpressions: [{ key: 'fabrika/component', operator: 'NotIn', values: ['service'] }] } } }
		expect(limitEgressPolicy({ ...at, except: '10.64.16.0/24' })).toMatchObject(others)
		expect(allowAddressPolicy({ ...at, address: '10.64.16.5', port: 5432 })).toMatchObject(others)
	})

	test('is refused with egress, from a registry the nodes cannot read, and beside a second one', () => {
		expect(privateServiceRefusal({})).toBeNull()
		expect(gcpServiceOrigins({}, resources)).toEqual({})
		expect(privateServiceRefusal(of({ image: `europe-west3-docker.pkg.dev/acme/images/solver@${DIGEST}` }))).toBeNull()
		expect(privateServiceRefusal(of({ egress: ['https://api.example.com'] }))).toContain('declares egress')
		expect(privateServiceRefusal(of({ image: `123456789012.dkr.ecr.eu-central-1.amazonaws.com/solver@${DIGEST}` }))).toContain('Amazon ECR')
		expect(privateServiceRefusal({ services: { solver, other: solver } })).toContain('one private service')
	})
})
