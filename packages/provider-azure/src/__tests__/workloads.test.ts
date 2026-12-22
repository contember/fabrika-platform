import { describe, expect, test } from 'bun:test'
import { azureEnvironmentResources, azureImageReference, azureRevisionSuffix } from '../resources'
import { azureSecretName, type AzureWorkloadInput, azureWorkloads, INIT_TIMEOUT_SECONDS } from '../workloads'

const resources = azureEnvironmentResources('notes', 'prod')
const IMAGE = azureImageReference('fabrikaprod', resources.repository, `sha256:${'ab'.repeat(32)}`)
const MIGRATE = ['bun', 'fabrika/migrate.generated.ts']
const CHECK = ['sh', 'fabrika/schema-check.generated.sh']
const START = ['bun', 'fabrika/server.generated.ts']
const OWNER_URL = 'postgres://owner:owner-password@db.internal/notes'
const RUNTIME_URL = 'postgres://runtime:runtime-password@db.internal/notes'

const input = (over: Partial<AzureWorkloadInput> = {}): AzureWorkloadInput => ({
	resources,
	location: 'germanywestcentral',
	managedEnvironment: 'fabrika-prod',
	registry: 'fabrikaprod',
	image: IMAGE,
	rendered: { init: [MIGRATE, CHECK], start: START },
	healthPath: '/__fabrika/health',
	environment: { FABRIKA_APP_ID: 'notes', LOG_LEVEL: 'info' },
	secrets: { FABRIKA_APP_RUNTIME_DATABASE_URL: RUNTIME_URL, apiKey: 'key-value' },
	initSecrets: { FABRIKA_APP_DATABASE_URL: OWNER_URL },
	filesIdentity: null,
	cpu: 0.5,
	revisionSuffix: azureRevisionSuffix('019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'),
	minReplicas: 1,
	maxReplicas: 2,
	...over,
})

const refusal = (over: Partial<AzureWorkloadInput>): string => {
	try {
		azureWorkloads(input(over))
	} catch (error) {
		return error instanceof Error ? error.message : 'not an error'
	}
	return 'rendered'
}

describe('the app', () => {
	test('runs the server alone, internal, with its secrets named and its probes on the health endpoint', () => {
		const { app } = azureWorkloads(input())
		expect(app).toEqual({
			location: 'germanywestcentral',
			managedEnvironment: 'fabrika-prod',
			identity: 'fabrika-app-5-notes-prod',
			registryServer: 'fabrikaprod.azurecr.io',
			secrets: [
				{ name: 'fabrika-app-runtime-database-url', value: RUNTIME_URL },
				{ name: '0x6170694b6579', value: 'key-value' },
			],
			containers: [
				{
					name: 'server',
					image: IMAGE,
					command: START,
					env: [
						{ name: 'FABRIKA_APP_ID', value: 'notes' },
						{ name: 'LOG_LEVEL', value: 'info' },
						{ name: 'FABRIKA_APP_RUNTIME_DATABASE_URL', secret: 'fabrika-app-runtime-database-url' },
						{ name: 'apiKey', secret: '0x6170694b6579' },
					],
					cpu: 0.5,
					probes: [
						{ type: 'startup', path: '/__fabrika/health', port: 3000, periodSeconds: 12, failureThreshold: 10, timeoutSeconds: 3 },
						{ type: 'readiness', path: '/__fabrika/health', port: 3000, periodSeconds: 5, failureThreshold: 3, timeoutSeconds: 3 },
						{ type: 'liveness', path: '/__fabrika/health', port: 3000, periodSeconds: 10, failureThreshold: 3, timeoutSeconds: 5 },
					],
				},
			],
			revisionSuffix: 'r019b0d2e7c4a7f3e9a615d2',
			ingress: { external: false, targetPort: 3000 },
			minReplicas: 1,
			maxReplicas: 2,
		})
	})

	test('never holds the provisioning credential', () => {
		const { app } = azureWorkloads(input())
		expect(JSON.stringify(app)).not.toContain('owner-password')
		expect(refusal({ secrets: { FABRIKA_APP_DATABASE_URL: OWNER_URL } })).toContain("the server's secret FABRIKA_APP_DATABASE_URL")
	})
})

describe('the job', () => {
	test("is given no variable and no secret of the server's: one alone could run code beside the administrator's credential", () => {
		const { app, init } = azureWorkloads(input({ environment: { BUN_OPTIONS: '--eval=plain' }, secrets: { BUN_CONFIG_PRELOAD: './secret.ts' } }))
		expect(app.containers[0]?.env.map(({ name }) => name)).toEqual(['BUN_OPTIONS', 'BUN_CONFIG_PRELOAD'])
		for (const { containers } of [...(init === null ? [] : [init.job]), ...(init?.executions ?? [])]) {
			expect(containers.map(({ env }) => env)).toEqual([[{ name: 'FABRIKA_APP_DATABASE_URL', secret: 'fabrika-app-database-url' }]])
		}
		expect(JSON.stringify(init)).not.toContain('BUN_')
	})

	test("is never given the identity of the application's files, which its app alone runs as", () => {
		const { app, init } = azureWorkloads(input({ filesIdentity: 'fabrika-files-notes' }))
		expect([app.identity, app.applicationIdentity]).toEqual(['fabrika-app-5-notes-prod', 'fabrika-files-notes'])
		expect(init?.job.identity).toBe('fabrika-app-5-notes-prod')
		expect(JSON.stringify(init)).not.toContain('fabrika-files')
		expect(azureWorkloads(input()).app).not.toHaveProperty('applicationIdentity')
	})

	test('holds the init secrets and runs each init command as one execution, in order', () => {
		const { init } = azureWorkloads(input())
		const env = [{ name: 'FABRIKA_APP_DATABASE_URL', secret: 'fabrika-app-database-url' }]
		expect(init?.job).toEqual({
			location: 'germanywestcentral',
			managedEnvironment: 'fabrika-prod',
			identity: 'fabrika-app-5-notes-prod',
			registryServer: 'fabrikaprod.azurecr.io',
			secrets: [{ name: 'fabrika-app-database-url', value: OWNER_URL }],
			containers: [{ name: 'init', image: IMAGE, command: MIGRATE, env, cpu: 0.5 }],
			timeoutSeconds: INIT_TIMEOUT_SECONDS,
		})
		expect(init?.executions).toEqual([
			{ containers: [{ name: 'init', image: IMAGE, command: MIGRATE, env, cpu: 0.5 }], secrets: ['fabrika-app-database-url'] },
			{ containers: [{ name: 'init', image: IMAGE, command: CHECK, env, cpu: 0.5 }], secrets: ['fabrika-app-database-url'] },
		])
		// An execution names the secret and never carries its value.
		expect(JSON.stringify(init?.executions)).not.toContain('owner-password')
		// The server's secrets stay the app's.
		expect(JSON.stringify(init)).not.toContain('runtime-password')
	})

	test('is absent without an init command, and init secrets without one are refused', () => {
		expect(azureWorkloads(input({ rendered: { init: [], start: START }, initSecrets: {} })).init).toBeNull()
		expect(refusal({ rendered: { init: [], start: START } })).toContain('init secrets without an init command')
	})
})

describe('what is refused', () => {
	test('names the argument, never a value', () => {
		expect(refusal({ healthPath: 'health' })).toContain('the health path')
		expect(refusal({ rendered: { init: [MIGRATE], start: [] } })).toContain('the image commands')
		expect(refusal({ rendered: { init: [[]], start: START } })).toContain('the image commands')
		expect(refusal({ environment: { PORT: '8080' } })).toContain('the variable PORT')
		expect(refusal({ secrets: { PORT: '8080' } })).toContain('the variable PORT')
		expect(refusal({ environment: { LOG_LEVEL: 'info' }, secrets: { LOG_LEVEL: 'secret-level' } })).toBe(
			'Azure workloads: the variable LOG_LEVEL (plain and secret) is not one this provider renders',
		)
		expect(refusal({ secrets: { 'not a name': 'secret-value' } })).toBe('Azure workloads: a secret variable name is not one this provider renders')
	})

	test('a framework credential among the plain values', () => {
		expect(refusal({ environment: { FABRIKA_APP_RUNTIME_DATABASE_URL: RUNTIME_URL } })).toBe(
			'Azure workloads: the plain variable FABRIKA_APP_RUNTIME_DATABASE_URL (a credential) is not one this provider renders',
		)
	})
})

describe("a secret's name", () => {
	test('reads as its variable where the form allows, and no two variables share one', () => {
		expect(azureSecretName('DATABASE_URL')).toBe('database-url')
		expect(azureSecretName('S3_KEY_2')).toBe('s3-key-2')
		// What lowercase would merge is kept apart.
		expect(azureSecretName('database_url')).toBe('0x64617461626173655f75726c')
		expect(azureSecretName('A__B')).toBe('0x415f5f42')
		expect(azureSecretName('_A')).toBe('0x5f41')
	})

	test('is refused past what a secret can hold', () => {
		expect(() => azureSecretName('A'.repeat(63))).not.toThrow()
		expect(() => azureSecretName('A'.repeat(64))).toThrow('too long for a secret')
		expect(() => azureSecretName('a'.repeat(31))).toThrow('too long for a secret')
	})
})
