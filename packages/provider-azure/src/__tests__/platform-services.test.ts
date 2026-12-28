// The platform's services rendered from the installation model: the two templates' resources, that no credential is ever
// in them, and that the variables `installation-init` writes are exactly the ones the renderer takes.

import {
	deployedServiceEnvironment,
	type InstallationSecrets,
	installationServiceEnvironment,
	type ModelVariable,
	variableKey,
} from '@fabrika/installation-init'
import { openBlobStore } from '@fabrika/platform-node'
import { describe, expect, test } from 'bun:test'
import type { AzureCoordinates } from '../installation/coordinates'
import type { AzureGroupTemplate } from '../installation/group-template'
import { AZURE_DATABASE_CA_FILE, azureDatabaseUrl } from '../installation/platform-database'
import {
	AZURE_DATABASE_KEY,
	AZURE_PROVIDER_VARIABLES,
	AZURE_PROXY_IAM_KEY,
	AZURE_PROXY_IAM_URL,
	AZURE_RENDERED_SERVICES,
	azurePlatformModel,
	type AzureRenderedService,
	isAzureSecretVariable,
} from '../installation/platform-model'
import {
	AZURE_SECRET_VERSIONS_DIGEST,
	type AzureServicesInput,
	azureServicesTemplate,
	type AzureServiceVariables,
	azureSetupSecretVariables,
	azureSetupTemplate,
	templateLiteral,
} from '../installation/platform-services'
import { platformVaultName } from '../installation/platform-vaults'

const SUBSCRIPTION = '00000000-1111-4222-8333-444444444444'
const CLIENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const GROUP = `/subscriptions/${SUBSCRIPTION}/resourceGroups/fabrika-prod-platform/providers`
const identityId = (name: string) => `${GROUP}/Microsoft.ManagedIdentity/userAssignedIdentities/${name}`
const COORDINATES: AzureCoordinates = {
	subscriptionId: SUBSCRIPTION,
	resourceGroup: 'fabrika-prod',
	platformResourceGroup: 'fabrika-prod-platform',
	location: 'germanywestcentral',
	registry: 'fabrikaprod',
	virtualNetwork: 'fabrika',
	databaseServer: 'fabrikaprod-platform',
	storageAccount: 'fabrikaprod',
	filesAccount: 'fabrikaprodfiles',
	keyVaultPrefix: 'fabrikaprod',
	control: { clientId: CLIENT, identityId: identityId('control-of-ours') },
}
const DIGEST = `sha256:${'a'.repeat(64)}`
const BASE_IMAGE = `docker.io/oven/bun@sha256:${'b'.repeat(64)}`
const VERSION = 'c'.repeat(32)
const OTHER_VERSION = 'd'.repeat(32)
const IMAGE = `fabrikaprod.azurecr.io/fabrika/platform/services@${DIGEST}`

/** The three of the provider's variables that `writeAzureSecrets` settles; the template writes the others. */
const SETTLED: readonly string[] = [AZURE_PROXY_IAM_URL, AZURE_PROXY_IAM_KEY, AZURE_DATABASE_KEY]
const PROXY_IAM: Readonly<Record<AzureRenderedService, readonly ModelVariable[]>> = {
	iam: [],
	control: AZURE_PROVIDER_VARIABLES.control.filter((variable) => SETTLED.includes(variableKey(variable))),
	operations: [],
}

/** Every variable the model and the provider declare without a condition, but the ones the template writes. */
function variablesOf(service: AzureRenderedService): AzureServiceVariables {
	const given = [...azurePlatformModel.services[service].environment, ...PROXY_IAM[service]].filter((variable: ModelVariable) =>
		variable.kind !== 'fixed' && variable.kind !== 'address' && !('bucket' in variable) && !('when' in variable && variable.when !== undefined)
	)
	return {
		values: new Map(
			given.filter((variable) => !isAzureSecretVariable(variable)).map((variable) => [variableKey(variable), `the ${variableKey(variable)}`]),
		),
		secretVersions: new Map(given.filter(isAzureSecretVariable).map((variable) => [variableKey(variable), VERSION])),
	}
}

const COMMIT = 'c'.repeat(40)
const input: AzureServicesInput = {
	coordinates: COORDINATES,
	servicesDigest: DIGEST,
	baseImage: BASE_IMAGE,
	commitSha: COMMIT,
	variables: { iam: variablesOf('iam'), control: variablesOf('control'), operations: variablesOf('operations') },
}

/** `input` with one service's variables changed. */
const withVariables = (
	service: AzureRenderedService,
	changed: {
		readonly values?: Readonly<Record<string, string>>
		readonly secretVersions?: Readonly<Record<string, string>>
		readonly without?: string
	},
): AzureServicesInput => {
	const { values, secretVersions } = input.variables[service]
	const merged = (base: ReadonlyMap<string, string>, more: Readonly<Record<string, string>> = {}) =>
		new Map([...base, ...Object.entries(more)].filter(([name]) => name !== changed.without))
	return {
		...input,
		variables: {
			...input.variables,
			[service]: { values: merged(values, changed.values), secretVersions: merged(secretVersions, changed.secretVersions) },
		},
	}
}

interface Rendered {
	readonly type: string
	readonly name: string
	readonly dependsOn?: readonly string[]
	readonly identity: { readonly userAssignedIdentities: Readonly<Record<string, unknown>> }
	readonly properties: {
		readonly environmentId: string
		readonly configuration: {
			readonly ingress?: unknown
			readonly identitySettings: readonly { readonly identity: string; readonly lifecycle: string }[]
			readonly registries: readonly unknown[]
			readonly secrets: readonly { readonly name: string; readonly keyVaultUrl: string; readonly identity: string }[]
			readonly scheduleTriggerConfig?: { readonly cronExpression: string }
			readonly [key: string]: unknown
		}
		readonly template: {
			readonly revisionSuffix?: string
			readonly scale?: unknown
			readonly containers: readonly {
				readonly image: string
				readonly command: readonly string[]
				readonly env: readonly { readonly name: string; readonly value?: string; readonly secretRef?: string }[]
				readonly probes?: readonly { readonly type: string; readonly failureThreshold: number; readonly httpGet: unknown }[]
			}[]
		}
	}
}

function rendered(template: AzureGroupTemplate): readonly Rendered[] {
	const resources: readonly Rendered[] = JSON.parse(JSON.stringify(template)).resources
	return resources
}

function resource(template: AzureGroupTemplate, name: string): Rendered {
	const found = rendered(template).find((candidate) => candidate.name === name)
	if (found === undefined) throw new Error(`the template has no ${name}`)
	return found
}

/** The one container's variables, by name: a value, or `secret:` and the secret's name. */
function environmentOf(item: Rendered): Readonly<Record<string, string>> {
	return Object.fromEntries(
		(item.properties.template.containers[0]?.env ?? []).map(({ name, value, secretRef }) => [name, value ?? `secret:${secretRef}`]),
	)
}

describe("the setup's template", () => {
	const setup = { coordinates: COORDINATES, servicesDigest: DIGEST, secretVersions: new Map(azureSetupSecretVariables.map((name) => [name, VERSION])) }

	test("is one manual job, with the setup's identity, the passwords from its vault and the host in the clear", () => {
		const [job, ...others] = rendered(azureSetupTemplate(setup))
		expect(others).toEqual([])
		expect(job).toMatchObject({
			type: 'Microsoft.App/jobs',
			name: 'setup',
			identity: { userAssignedIdentities: { [identityId('fabrika-setup')]: {} } },
			properties: {
				environmentId: `${GROUP}/Microsoft.App/managedEnvironments/fabrika-platform`,
				configuration: {
					triggerType: 'Manual',
					replicaRetryLimit: 0,
					manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 },
					identitySettings: [{ identity: identityId('fabrika-setup'), lifecycle: 'None' }],
				},
				template: { containers: [{ image: IMAGE, command: ['bun', 'packages/provider-azure/src/installation/database-setup-main.ts'] }] },
			},
		})
		expect(job === undefined ? {} : environmentOf(job)).toEqual({
			FABRIKA_AZURE_DATABASE_HOST: 'fabrikaprod-platform.postgres.database.azure.com',
			FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD: 'secret:fabrika-azure-database-admin-password',
			FABRIKA_AZURE_DATABASE_IAM_PASSWORD: 'secret:fabrika-azure-database-iam-password',
			FABRIKA_AZURE_DATABASE_CONTROL_PASSWORD: 'secret:fabrika-azure-database-control-password',
			FABRIKA_AZURE_DATABASE_OPERATIONS_PASSWORD: 'secret:fabrika-azure-database-operations-password',
		})
		expect(job?.properties.configuration.secrets).toContainEqual({
			name: 'fabrika-azure-database-admin-password',
			keyVaultUrl: `https://fabrikaprod-setup.vault.azure.net/secrets/fabrika-azure-database-admin-password/${VERSION}`,
			identity: identityId('fabrika-setup'),
		})
	})

	test('refuses a missing password, one it does not read, and an image without a digest', () => {
		const [first = '', ...rest] = azureSetupSecretVariables
		expect(() => azureSetupTemplate({ ...setup, secretVersions: new Map(rest.map((name) => [name, VERSION])) })).toThrow(`${first} is not given`)
		expect(() => azureSetupTemplate({ ...setup, secretVersions: new Map([...setup.secretVersions, ['OTHER', VERSION]]) })).toThrow('reads no OTHER')
		expect(() => azureSetupTemplate({ ...setup, secretVersions: new Map([...setup.secretVersions, [first, 'latest']]) })).toThrow('no version')
		expect(() => azureSetupTemplate({ ...setup, servicesDigest: 'latest' })).toThrow('digest')
	})
})

describe("the services' template", () => {
	const template = azureServicesTemplate(input)

	test("is each service's app and its job, the proxy not among them", () => {
		expect(rendered(template).map(({ type, name }) => `${type} ${name}`)).toEqual([
			'Microsoft.App/containerApps iam',
			'Microsoft.App/jobs iam-job',
			'Microsoft.App/containerApps control',
			'Microsoft.App/jobs control-job',
			'Microsoft.App/containerApps operations',
			'Microsoft.App/jobs operations-job',
		])
	})

	test.each([...AZURE_RENDERED_SERVICES])('%s is reached inside the environment alone, on its own port, and migrates before it serves', (service) => {
		const app = resource(template, service)
		expect(app.properties.configuration.ingress).toEqual({ external: false, transport: 'tcp', targetPort: 3000, exposedPort: 3000 })
		expect(app.properties.configuration['activeRevisionsMode']).toBe('Single')
		const [server, ...others] = app.properties.template.containers
		expect(others).toEqual([])
		const { entry } = azurePlatformModel.services[service]
		expect(server).toMatchObject({ image: IMAGE, command: ['sh', '-c', `bun ${entry?.migrate} && exec bun ${entry?.server}`] })
		expect(server?.probes?.map((probe) => probe.type)).toEqual(['Startup', 'Readiness', 'Liveness'])
		for (const probe of server?.probes ?? []) {
			expect(probe.httpGet).toEqual({ path: '/healthz', port: 3000, scheme: 'HTTP' })
			// The most the template reference allows.
			expect(probe.failureThreshold).toBeLessThanOrEqual(10)
		}
		expect(app.properties.template.scale).toEqual({ minReplicas: 1, maxReplicas: 1 })
	})

	test.each([...AZURE_RENDERED_SERVICES])("%s's job runs on the model's schedule with the service's variables", (service) => {
		const job = resource(template, `${service}-job`)
		const [scheduled] = azurePlatformModel.services[service].jobs
		expect(job.properties.configuration).toMatchObject({
			triggerType: 'Schedule',
			replicaRetryLimit: 0,
			scheduleTriggerConfig: { cronExpression: scheduled?.schedule ?? '', parallelism: 1, replicaCompletionCount: 1 },
		})
		expect(job.properties.configuration.ingress).toBeUndefined()
		expect(job.properties.template.containers[0]?.command).toEqual(['bun', scheduled?.command ?? ''])
		expect(job.dependsOn).toEqual([`[resourceId('Microsoft.App/containerApps', '${service}')]`])
		const { [AZURE_SECRET_VERSIONS_DIGEST]: _, ...server } = environmentOf(resource(template, service))
		expect(environmentOf(job)).toEqual(server)
	})

	test('each service has its own identity and vault, and its code only an identity it asks tokens of', () => {
		const expected = {
			iam: { name: 'fabrika-iam', lifecycle: 'None' },
			// The one name an operator chooses.
			control: { name: 'control-of-ours', lifecycle: 'Main' },
			operations: { name: 'fabrika-operations', lifecycle: 'Main' },
		}
		for (const service of AZURE_RENDERED_SERVICES) {
			const id = identityId(expected[service].name)
			const vault = `https://${platformVaultName('fabrikaprod', service)}.vault.azure.net/secrets/`
			for (const name of [service, `${service}-job`]) {
				const { identity, properties: { configuration } } = resource(template, name)
				expect(Object.keys(identity.userAssignedIdentities)).toEqual([id])
				expect(configuration.identitySettings).toEqual([{ identity: id, lifecycle: expected[service].lifecycle }])
				expect(configuration.registries).toEqual([{ server: 'fabrikaprod.azurecr.io', identity: id }])
				expect(configuration.secrets.length).toBeGreaterThan(0)
				for (const secret of configuration.secrets) {
					expect(secret).toEqual({ name: secret.name, keyVaultUrl: `${vault}${secret.name}/${VERSION}`, identity: id })
				}
			}
		}
	})

	test("the services dial each other by name, and Control has the installation's coordinates", () => {
		expect(environmentOf(resource(template, 'iam'))).toMatchObject({ PORT: '3000', FABRIKA_CONTROL_URL: 'http://control:3000' })
		expect(environmentOf(resource(template, 'operations'))).toMatchObject({ FABRIKA_IAM_RPC_URL: 'http://iam:3000' })
		const control = environmentOf(resource(template, 'control'))
		expect(control).toMatchObject({
			FABRIKA_IAM_RPC_URL: 'http://iam:3000',
			FABRIKA_OPERATIONS_URL: 'http://operations:3000',
			FABRIKA_AZURE_CLIENT_ID: CLIENT,
			FABRIKA_AZURE_RESOURCE_GROUP: 'fabrika-prod',
			FABRIKA_AZURE_BASE_IMAGE: BASE_IMAGE,
			FABRIKA_AZURE_PROXY_REPOSITORY: 'https://github.com/contember/fabrika-platform',
			FABRIKA_AZURE_PROXY_COMMIT_SHA: COMMIT,
		})
		// What the provider declares is what the template writes.
		const written = Object.keys(control).filter((name) => name.startsWith('FABRIKA_AZURE_') && name !== AZURE_SECRET_VERSIONS_DIGEST)
		expect(written.sort()).toEqual(AZURE_PROVIDER_VARIABLES.control.map(variableKey).sort())
	})

	test.each([
		['control', 'FABRIKA_CONTROL_RUN_LOGS', 'run-logs', 'control-of-ours'],
		['operations', 'FABRIKA_OPERATIONS_BLOB', 'operations', 'fabrika-operations'],
	])("%s's object store is one the platform's reader opens", (service, prefix, bucket, identity) => {
		const variables = environmentOf(resource(template, service))
		expect(variables[`${prefix}_BUCKET`]).toBe(bucket)
		expect(variables[`${prefix}_CLIENT_ID`]).toBe(`[reference('${identityId(identity)}', '2024-11-30').clientId]`)
		// As the container sees them: the client id answered, beside the identity endpoint's own variables.
		const container = {
			...variables,
			[`${prefix}_CLIENT_ID`]: CLIENT,
			IDENTITY_ENDPOINT: 'http://localhost:42356/msi/token',
			IDENTITY_HEADER: 'header',
		}
		expect(openBlobStore(container, prefix)).toBeDefined()
	})

	test('a changed secret changes the template of its server, and one put back names no old revision', () => {
		const rotated = azureServicesTemplate(withVariables('iam', { secretVersions: { FABRIKA_IAM_RPC_KEY: OTHER_VERSION } }))
		const digestOf = (from: AzureGroupTemplate, service: string) => environmentOf(resource(from, service))[AZURE_SECRET_VERSIONS_DIGEST]
		expect(digestOf(template, 'iam')).toMatch(/^[0-9a-f]{64}$/)
		expect(digestOf(rotated, 'iam')).not.toBe(digestOf(template, 'iam'))
		expect(digestOf(rotated, 'control')).toBe(digestOf(template, 'control'))
		expect(resource(template, 'iam').properties.template.revisionSuffix).toBeUndefined()
		// The order the versions are given in is no change.
		const reversed = new Map([...input.variables.iam.secretVersions].reverse())
		const again = azureServicesTemplate({ ...input, variables: { ...input.variables, iam: { ...input.variables.iam, secretVersions: reversed } } })
		expect(again).toEqual(template)
	})

	test('refuses a credential as a value, naming the variable and never the value', () => {
		const cases: readonly (readonly [AzureRenderedService, string])[] = [
			['iam', 'FABRIKA_IAM_SIGNING_KEYS'],
			['iam', 'FABRIKA_IAM_DATABASE_URL'],
			['iam', 'OIDC_CLIENT_SECRET'],
			['iam', 'FABRIKA_IAM_PROXY_SECRET'],
			['control', 'FABRIKA_CONTROL_VAULT_KEY'],
			// The mail's: the model does not know which of them are credentials.
			['control', 'FABRIKA_EMAIL_SMTP_PASSWORD'],
		]
		for (const [service, name] of cases) {
			let message = ''
			try {
				azureServicesTemplate(withVariables(service, { values: { [name]: 'secret-not-to-leak' } }))
			} catch (error) {
				message = error instanceof Error ? error.message : ''
			}
			expect({ name, message }).toEqual({ name, message: expect.stringContaining('it goes through the vault') })
			expect(message).toContain(name)
			expect(message).not.toContain('secret-not-to-leak')
		}
	})

	test('refuses what is missing, what the template writes itself, what nothing reads, and what is no version or image', () => {
		const refused = (changed: AzureServicesInput) => expect(() => azureServicesTemplate(changed))
		refused(withVariables('iam', { without: 'ISSUER' })).toThrow("iam's ISSUER is not given")
		refused(withVariables('operations', { without: 'OPERATIONS_SYNC_KEY' })).toThrow("operations's OPERATIONS_SYNC_KEY is not given")
		refused(withVariables('control', { values: { PORT: '1' } })).toThrow("control's PORT is the template's own")
		refused(withVariables('control', { values: { FABRIKA_AZURE_REGISTRY: 'other' } })).toThrow("the template's own")
		refused(withVariables('control', { secretVersions: { FABRIKA_CONTROL_RUN_LOGS_BUCKET: VERSION } })).toThrow("the template's own")
		refused(withVariables('operations', { secretVersions: { FABRIKA_EMAIL_PROVIDER: VERSION } })).toThrow('operations reads no FABRIKA_EMAIL_PROVIDER')
		refused(withVariables('operations', { values: { FABRIKA_EMAIL_PROVIDER: 'x' } })).toThrow('operations reads no FABRIKA_EMAIL_PROVIDER')
		// The model's names for several variables, which are none themselves.
		for (const name of ['email', 'FABRIKA_CONTROL_RUN_LOGS']) {
			refused(withVariables('control', { values: { [name]: 'x' } })).toThrow(`control reads no ${name}`)
			refused(withVariables('control', { secretVersions: { [name]: VERSION } })).toThrow(`control reads no ${name}`)
		}
		refused(withVariables('iam', { without: 'ISSUER', secretVersions: { ENVIRONMENT: VERSION } })).toThrow('it is a plain value')
		refused(withVariables('iam', { secretVersions: { FABRIKA_IAM_RPC_KEY: 'latest' } })).toThrow('no version of a secret')
		refused({ ...input, baseImage: 'docker.io/oven/bun:latest' }).toThrow('base image')
		refused({ ...input, commitSha: 'main' }).toThrow('not a full commit id')
		refused({ ...input, servicesDigest: 'latest' }).toThrow('digest')
	})

	test("the mail's variables go through the vault of each service that sends", () => {
		const mail = azureServicesTemplate(withVariables('control', { secretVersions: { FABRIKA_EMAIL_PROVIDER: VERSION } }))
		expect(environmentOf(resource(mail, 'control'))['FABRIKA_EMAIL_PROVIDER']).toBe('secret:fabrika-email-provider')
	})

	test('a value in brackets reaches the service as it is, not as an expression', () => {
		expect(templateLiteral('[parameters()]')).toBe('[[parameters()]')
		expect(templateLiteral('[a] b')).toBe('[a] b')
		const bracketed = azureServicesTemplate(withVariables('iam', { values: { ENVIRONMENT: "[reference('x')]" } }))
		expect(environmentOf(resource(bracketed, 'iam'))['ENVIRONMENT']).toBe("[[reference('x')]")
	})
})

test('the variables an installation is given are the ones the renderer takes', () => {
	const secrets: InstallationSecrets = {
		signingKeys: 's1',
		rpcKey: 's2',
		proxyKey: 's3',
		provisioningKey: 's4',
		operationsSyncKey: 's5',
		vaultKey: 's6',
		dataKey: 's7',
	}
	const placement = {
		environment: 'production',
		scheme: 'https',
		hosts: { iam: 'iam.example.com', control: 'control.example.com', operations: 'operations.example.com' },
		iamUpstream: 'iam:3000',
	} as const
	const host = 'fabrikaprod-platform.postgres.database.azure.com'
	const store = { bucket: '', accessKeyId: '', secretAccessKey: '', endpoint: '' }
	const written = installationServiceEnvironment({
		...placement,
		secrets,
		data: {
			iamDatabase: azureDatabaseUrl(host, 'iam', 'Aa1'.repeat(14)),
			controlDatabase: azureDatabaseUrl(host, 'control', 'Aa1'.repeat(14)),
			operationsDatabase: azureDatabaseUrl(host, 'operations', 'Aa1'.repeat(14)),
			runLogs: store,
			operationsBlobs: store,
		},
		email: { kind: 'none' },
		authentication: {
			passwordEnabled: true,
			oidc: { issuer: 'https://idp.example.com', clientId: 'c', clientSecret: 's8', requiredClaims: '{"hd":"example.com"}' },
		},
	})
	const deployed = deployedServiceEnvironment({ ...placement, provisioningKey: secrets.provisioningKey, controlTableDigest: 'digest' })
	const split = (service: AzureRenderedService): AzureServiceVariables => {
		const declared = new Map(azurePlatformModel.services[service].environment.map((variable) => [variableKey(variable), variable]))
		const values = new Map<string, string>()
		const secretVersions = new Map<string, string>()
		for (const [name, value] of [...written[service], ...deployed[service]]) {
			const variable = declared.get(name)
			// A bucket's coordinates are the template's own.
			if (variable === undefined) expect(name).toMatch(/^FABRIKA_(CONTROL_RUN_LOGS|OPERATIONS_BLOB)_/)
			else if (isAzureSecretVariable(variable)) secretVersions.set(name, VERSION)
			else values.set(name, value)
		}
		if (service === 'control') {
			values.set(AZURE_PROXY_IAM_URL, `https://${placement.hosts.iam}`)
			secretVersions.set(AZURE_PROXY_IAM_KEY, VERSION)
			secretVersions.set(AZURE_DATABASE_KEY, VERSION)
		}
		return { values, secretVersions }
	}
	const template = JSON.stringify(
		azureServicesTemplate({ ...input, variables: { iam: split('iam'), control: split('control'), operations: split('operations') } }),
	)
	expect(template).toContain('https://iam.example.com')
	// Nor the database's URL, which would name the certificates' file.
	expect(template).not.toContain(AZURE_DATABASE_CA_FILE)
	expect(template).not.toContain('postgres://')
})
