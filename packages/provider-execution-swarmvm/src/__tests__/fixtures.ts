import type { ExecutionAttempt, ExecutionInput } from '@fabrika/provider-contract'
import type { Container } from '../schemas'

// Literal minimal Container from the specification's required-field list, independent of the parser.
export const containerFixture = {
	id: 'container-one',
	name: 'runtime-one',
	number: 1,
	hostname: 'runtime-one',
	status: 'ACTIVE',
	serviceId: 'service-one',
	serviceName: 'runtime',
	serviceHostname: 'runtime',
	stackId: 'stack-one',
	stackName: 'runtime',
	stackNumber: 1,
	instanceId: 'instance-one',
	instanceNumber: 1,
	ipv4: '10.0.0.2',
	ipv6: '<nil>',
	appVersionId: 'version-one',
	current: true,
	lockState: 'reserved',
	dirty: false,
} satisfies Container

export const attemptFixture: ExecutionAttempt = {
	installationId: 'installation-one',
	operationId: 'operation-one',
	attemptId: 'attempt-one',
	projectId: 'project-one',
	revisionId: 'revision-one',
	revisionDigest: 'revision-digest',
	holder: 'holder-one',
	fence: 1,
}

export const inputFixture = {
	kind: 'check',
	recipe: {
		format: 1,
		image: 'offline-image',
		command: 'check',
		network: 'none',
		uidContract: 'non-root',
		memory: '128m',
		cpus: '1',
		pids: 32,
	},
	recipeDigest: 'recipe-digest',
	files: [{ path: 'main.ts', content: 'export {}' }],
	timeoutMs: 1000,
} satisfies ExecutionInput

export async function leaseKey(): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', new Uint8Array(32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}
