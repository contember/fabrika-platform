// The platform's proxy on Azure: the one public app, its hosts before and after their certificates, that no credential is
// in its template, and that its manifest dials the services where their template puts them.

import { deployedServiceEnvironment, installationServiceEnvironment, type PlatformHosts } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import type { AzureCoordinates } from '../installation/coordinates'
import type { AzureGroupTemplate } from '../installation/group-template'
import {
	azurePlatformManifest,
	azureProxyCertificateName,
	azureProxyCertificatesTemplate,
	type AzureProxyInput,
	azureProxyTemplate,
} from '../installation/platform-proxy'

const SUBSCRIPTION = '00000000-1111-4222-8333-444444444444'
const GROUP = `/subscriptions/${SUBSCRIPTION}/resourceGroups/fabrika-prod-platform/providers`
const IDENTITY = `${GROUP}/Microsoft.ManagedIdentity/userAssignedIdentities/fabrika-proxy`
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
	control: {
		clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
		identityId: `${GROUP}/Microsoft.ManagedIdentity/userAssignedIdentities/fabrika-control`,
	},
}
const HOSTS: PlatformHosts = { iam: 'iam.example.com', control: 'control.example.com', operations: 'operations.example.com' }
const DIGEST = `sha256:${'a'.repeat(64)}`
const VERSION = 'c'.repeat(32)
const SECRET_VARIABLES = ['FABRIKA_IAM_KEY', 'FABRIKA_INSTALLATION_PROXY_SECRET_IAM']

/** The proxy's variables as `installation-init` writes them, the credentials as versions. */
function proxyVariables(): AzureProxyInput['variables'] {
	const placement = { environment: 'production', scheme: 'https', hosts: HOSTS, iamUpstream: 'iam:3000' } as const
	const store = { bucket: '', accessKeyId: '', secretAccessKey: '', endpoint: '' }
	const secrets = { signingKeys: 's1', rpcKey: 's2', proxyKey: 's3', provisioningKey: 's4', operationsSyncKey: 's5', vaultKey: 's6', dataKey: 's7' }
	const written = installationServiceEnvironment({
		...placement,
		secrets,
		data: { iamDatabase: '', controlDatabase: '', operationsDatabase: '', runLogs: store, operationsBlobs: store },
		email: { kind: 'none' },
		authentication: { passwordEnabled: true },
	})
	const deployed = deployedServiceEnvironment({ ...placement, provisioningKey: secrets.provisioningKey, controlTableDigest: 'digest' })
	const all = new Map([...written.proxy, ...deployed.proxy])
	return {
		values: new Map([...all].filter(([name]) => !SECRET_VARIABLES.includes(name))),
		secretVersions: new Map([...all.keys()].filter((name) => SECRET_VARIABLES.includes(name)).map((name) => [name, VERSION])),
	}
}

const variables = proxyVariables()
const input: AzureProxyInput = {
	coordinates: COORDINATES,
	proxyDigest: DIGEST,
	hosts: HOSTS,
	certified: { iam: false, control: false, operations: false },
	variables,
}

interface Rendered {
	readonly type: string
	readonly name: string
	readonly location: string
	readonly identity?: unknown
	readonly properties: {
		readonly configuration?: { readonly ingress: { readonly customDomains: readonly unknown[] }; readonly [key: string]: unknown }
		readonly template?: { readonly containers: readonly Readonly<Record<string, unknown>>[]; readonly scale: unknown }
		readonly [key: string]: unknown
	}
}

function rendered(template: AzureGroupTemplate): readonly Rendered[] {
	const resources: readonly Rendered[] = JSON.parse(JSON.stringify(template)).resources
	return resources
}

describe("the proxy's template", () => {
	test('is one app with external HTTP ingress on the public listener, its health asked on the other', () => {
		const [app, ...others] = rendered(azureProxyTemplate(input))
		expect(others).toEqual([])
		expect(app).toMatchObject({
			type: 'Microsoft.App/containerApps',
			name: 'proxy',
			identity: { userAssignedIdentities: { [IDENTITY]: {} } },
			properties: {
				configuration: {
					activeRevisionsMode: 'Single',
					ingress: { external: true, transport: 'http', targetPort: 8080, allowInsecure: false },
					identitySettings: [{ identity: IDENTITY, lifecycle: 'None' }],
				},
				template: { scale: { minReplicas: 1, maxReplicas: 1 } },
			},
		})
		const [server, ...more] = app?.properties.template?.containers ?? []
		expect(more).toEqual([])
		expect(server).toMatchObject({
			image: `fabrikaprod.azurecr.io/fabrika/platform/proxy@${DIGEST}`,
			probes: ['Startup', 'Readiness', 'Liveness'].map((type) => ({ type, httpGet: { path: '/healthz', port: 8081 } })),
		})
		// The image starts itself.
		expect(server).not.toHaveProperty('command')
	})

	test("has the variables an installation is given, the two credentials from the proxy's own vault", () => {
		const [app] = rendered(azureProxyTemplate(input))
		const secret = (name: string) => ({
			name,
			keyVaultUrl: `https://fabrikaprod-proxy.vault.azure.net/secrets/${name}/${VERSION}`,
			identity: IDENTITY,
		})
		expect(app?.properties.configuration?.['secrets']).toEqual([secret('fabrika-iam-key'), secret('fabrika-installation-proxy-secret-iam')])
		expect(app?.properties.template?.containers[0]?.['env']).toEqual([
			{ name: 'ENVIRONMENT', value: 'production' },
			{ name: 'FABRIKA_IAM_ISSUER', value: 'https://iam.example.com' },
			{ name: 'FABRIKA_PROXY_SESSION_OWNER_JSON', value: '{"issuer":"https://iam.example.com","upstream":"iam:3000"}' },
			{ name: 'FABRIKA_AZURE_SECRET_VERSIONS', value: expect.stringMatching(/^[0-9a-f]{64}$/) },
			{ name: 'FABRIKA_IAM_KEY', secretRef: 'fabrika-iam-key' },
			{ name: 'FABRIKA_INSTALLATION_PROXY_SECRET_IAM', secretRef: 'fabrika-installation-proxy-secret-iam' },
		])
	})

	test('has every host, and binds only the ones whose certificate exists', () => {
		const domains = (certified: AzureProxyInput['certified']) =>
			rendered(azureProxyTemplate({ ...input, certified }))[0]?.properties.configuration?.ingress.customDomains
		expect(domains(input.certified)).toEqual([
			{ name: 'iam.example.com', bindingType: 'Disabled' },
			{ name: 'control.example.com', bindingType: 'Disabled' },
			{ name: 'operations.example.com', bindingType: 'Disabled' },
		])
		const certificate = azureProxyCertificateName('control', HOSTS.control)
		expect(domains({ iam: false, control: true, operations: false })).toEqual([
			{ name: 'iam.example.com', bindingType: 'Disabled' },
			{
				name: 'control.example.com',
				bindingType: 'SniEnabled',
				certificateId: `${GROUP}/Microsoft.App/managedEnvironments/fabrika-platform/managedCertificates/${certificate}`,
			},
			{ name: 'operations.example.com', bindingType: 'Disabled' },
		])
	})

	test('refuses a variable the image fixes, a credential as a value, another issuer, two equal hosts, and no digest', () => {
		const withValue = (name: string, value: string): AzureProxyInput => ({
			...input,
			variables: { ...variables, values: new Map([...variables.values, [name, value]]) },
		})
		const refused = (changed: AzureProxyInput) => expect(() => azureProxyTemplate(changed))
		for (const name of ['FABRIKA_PROXY_MANIFEST', 'FABRIKA_PROXY_PORT', 'FABRIKA_PROXY_TRUSTED_PROXIES']) {
			refused(withValue(name, 'x')).toThrow(`proxy reads no ${name}`)
			refused({ ...input, variables: { ...variables, secretVersions: new Map([...variables.secretVersions, [name, VERSION]]) } })
				.toThrow(`proxy reads no ${name}`)
		}
		refused(withValue('FABRIKA_IAM_KEY', 'secret-not-to-leak')).toThrow('it goes through the vault')
		refused(withValue('FABRIKA_IAM_ISSUER', 'https://other.example.com')).toThrow("FABRIKA_IAM_ISSUER is not IAM's host")
		refused({ ...input, variables: { ...variables, secretVersions: new Map() } }).toThrow('is not given')
		refused({ ...input, hosts: { ...HOSTS, operations: HOSTS.control } }).toThrow('the same')
		refused({ ...input, hosts: { ...HOSTS, control: 'example.com' } }).toThrow('public host')
		refused({ ...input, proxyDigest: 'latest' }).toThrow('digest')
	})
})

test("the certificates' template is one managed certificate a host, named as the proxy's template binds it", () => {
	const certificates = rendered(azureProxyCertificatesTemplate(input))
	expect(certificates.map(({ type, name, location, properties }) => ({ type, name, location, properties }))).toEqual(
		([['iam', HOSTS.iam], ['control', HOSTS.control], ['operations', HOSTS.operations]] as const).map(([service, host]) => ({
			type: 'Microsoft.App/managedEnvironments/managedCertificates',
			name: `fabrika-platform/${azureProxyCertificateName(service, host)}`,
			location: 'germanywestcentral',
			properties: { subjectName: host, domainControlValidation: 'CNAME' },
		})),
	)
	expect(azureProxyCertificateName('iam', 'other.example.com')).not.toBe(azureProxyCertificateName('iam', HOSTS.iam))
})

test("the manifest has each app on its own host, dialled at its app's name and port, OAuth under IAM", () => {
	const manifest = azurePlatformManifest(HOSTS, { mcp: false })
	const { apps }: { readonly apps: readonly { readonly hosts: unknown; readonly scheme: unknown; readonly upstream: unknown }[] } = JSON.parse(
		manifest.json,
	)
	expect(apps.map((app) => [app.hosts, app.scheme, app.upstream])).toEqual([
		[['iam.example.com'], 'https', 'iam:3000'],
		[['control.example.com'], 'https', 'control:3000'],
		[['operations.example.com'], 'https', 'operations:3000'],
	])
	expect(manifest.deployed.oauthConfig?.hosts).toEqual(['iam.example.com', 'control.example.com', 'operations.example.com'])
	expect(azurePlatformManifest({ ...HOSTS, control: 'console.example.com' }, { mcp: false }).sha256).not.toBe(manifest.sha256)
	expect(() => azurePlatformManifest({ ...HOSTS, iam: 'IAM.example.com' }, { mcp: false })).toThrow('public host')
})
