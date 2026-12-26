// What a run writes into the platform's vaults and what it answers the templates: generated secrets made once and never
// replaced, the bring-up's choices kept across upgrades, and nothing written that did not change. The vaults are in memory.

import type { InstallationAuthentication, InstallationEmail } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import type { KeyVaultClient, VaultSecret } from '../azure/key-vault'
import type { AzureCoordinates } from '../installation/coordinates'
import { AZURE_PROXY_TASK } from '../installation/images'
import { azureProxyTemplate } from '../installation/platform-proxy'
import { type AzureSecretsInput, writeAzureSecrets } from '../installation/platform-secrets'
import { azureServicesTemplate, azureSetupTemplate } from '../installation/platform-services'
import { AZURE_RECORD_SECRET, encodeAzureRecord, parseAzureRecord, readAzureRecord } from '../installation/record'

const GROUP = '/subscriptions/00000000-1111-4222-8333-444444444444/resourceGroups/fabrika-prod-platform/providers'
const COORDINATES: AzureCoordinates = {
	subscriptionId: '00000000-1111-4222-8333-444444444444',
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
const DIGEST = `sha256:${'a'.repeat(64)}`
const HOSTS = { iam: 'id.apps.example.com', control: 'console.apps.example.com', operations: 'ops.apps.example.com' }
const CHOICES = { environment: 'production', hosts: HOSTS, mcp: false }
const ADMIN_PASSWORD = `Admin${'0'.repeat(40)}`
const AUTHENTICATION: InstallationAuthentication = {
	passwordEnabled: false,
	oidc: { issuer: 'https://login.example.com', clientId: 'fabrika', clientSecret: 'the-oidc-secret', requiredClaims: '{"hd":"example.com"}' },
	emailSignIn: { sessionDays: 30 },
}
const EMAIL: InstallationEmail = {
	kind: 'provider',
	variables: new Map([['FABRIKA_EMAIL_PROVIDER', 'resend'], ['FABRIKA_EMAIL_FROM', 'fabrika@example.com'], ['RESEND_API_KEY', 'the-mail-key']]),
	secretNames: new Set(['RESEND_API_KEY']),
}

/** Five vaults in memory; every write is counted and gives the secret a new version. */
function memoryVaults() {
	const secrets = new Map<string, VaultSecret>()
	const writes: string[] = []
	const write = (key: string, value: string): string => {
		writes.push(key)
		const version = writes.length.toString(16).padStart(32, '0')
		secrets.set(key, { value, version })
		return version
	}
	return {
		secrets,
		writes,
		write,
		value: (key: string) => secrets.get(key)?.value,
		vault: (name: string): KeyVaultClient => ({
			readSecret: (secret) => Promise.resolve(secrets.get(`${name}/${secret}`) ?? null),
			writeSecret: (secret, value) => Promise.resolve(write(`${name}/${secret}`, value)),
		}),
	}
}
type Vaults = ReturnType<typeof memoryVaults>

async function run(vaults: Vaults, more: Partial<AzureSecretsInput> = {}) {
	const lines: string[] = []
	const record = await readAzureRecord(vaults.vault('fabrikaprod-setup'))
	const log = (line: string) => void lines.push(line)
	const written = await writeAzureSecrets({ coordinates: COORDINATES, choices: CHOICES, record, vault: vaults.vault, log, ...more })
	return { written, lines }
}
const install = (vaults: Vaults, more: Partial<AzureSecretsInput> = {}) =>
	run(vaults, { bringUp: { authentication: AUTHENTICATION, email: EMAIL }, databaseAdminPassword: ADMIN_PASSWORD, ...more })

async function failure(call: Promise<unknown>): Promise<string> {
	try {
		await call
	} catch (error) {
		if (error instanceof Error) return error.message
		throw error
	}
	throw new Error('the call did not fail')
}

describe('an install', () => {
	test('writes what every template takes, each credential as a version of its own vault', async () => {
		const vaults = memoryVaults()
		const { written } = await install(vaults)
		const { iam, control, operations, proxy } = written.variables
		const templates = [
			azureSetupTemplate({ coordinates: COORDINATES, servicesDigest: DIGEST, secretVersions: written.setup }),
			azureServicesTemplate({
				coordinates: COORDINATES,
				servicesDigest: DIGEST,
				baseImage: `docker.io/oven/bun@${DIGEST}`,
				commitSha: 'c'.repeat(40),
				variables: { iam, control, operations },
			}),
			azureProxyTemplate({
				coordinates: COORDINATES,
				proxyDigest: DIGEST,
				hosts: HOSTS,
				certified: { iam: false, control: false, operations: false },
				variables: proxy,
			}),
		]
		const rendered = JSON.stringify(templates)
		for (const [key, { value, version }] of vaults.secrets) {
			const [vault, name] = key.split('/')
			if (name === AZURE_RECORD_SECRET) continue
			expect(rendered).toContain(`https://${vault}.vault.azure.net/secrets/${name}/${version}`)
			// The mail's sender and provider go through the vault too, and are no secrets.
			if (name?.startsWith('fabrika-email-') !== true) expect(rendered).not.toContain(value)
		}
	})

	test('gives a secret several services read to each of their vaults, and each service its own database URL', async () => {
		const vaults = memoryVaults()
		const { written } = await install(vaults)
		const rpcKey = vaults.value('fabrikaprod-iam/fabrika-iam-rpc-key')
		expect(rpcKey).toStartWith('px_')
		expect(vaults.value('fabrikaprod-control/fabrika-iam-rpc-key')).toBe(rpcKey)
		expect(vaults.value('fabrikaprod-ops/fabrika-iam-rpc-key')).toBe(rpcKey)
		expect(vaults.value('fabrikaprod-proxy/fabrika-iam-key')).toBe(vaults.value('fabrikaprod-iam/fabrika-iam-proxy-key'))
		// Control hands the same key to every namespace's proxy, which asks IAM at its public host.
		expect(vaults.value('fabrikaprod-control/fabrika-azure-proxy-iam-key')).toBe(vaults.value('fabrikaprod-iam/fabrika-iam-proxy-key'))
		expect(written.variables.control.values.get('FABRIKA_AZURE_PROXY_IAM_URL')).toBe(`https://${HOSTS.iam}`)
		const password = vaults.value('fabrikaprod-setup/fabrika-azure-database-iam-password') ?? ''
		expect(password).toMatch(/^[0-9a-f]{64}$/)
		expect(vaults.value('fabrikaprod-iam/fabrika-iam-database-url')).toContain(`:${password}@fabrikaprod-platform.postgres.database.azure.com:5432/`)
		expect(vaults.value('fabrikaprod-setup/fabrika-azure-database-admin-password')).toBe(ADMIN_PASSWORD)
	})

	test('derives the session owner the proxy image is built with', async () => {
		const { written } = await install(memoryVaults())
		const built = /FABRIKA_PROXY_SESSION_OWNER_JSON=(\{.*\})'/.exec(AZURE_PROXY_TASK)?.[1]?.replace('{{.Values.issuerHost}}', HOSTS.iam)
		expect(written.variables.proxy.values.get('FABRIKA_PROXY_SESSION_OWNER_JSON')).toBe(built)
	})

	test('writes the record last, without a credential', async () => {
		const vaults = memoryVaults()
		await install(vaults)
		expect(vaults.writes.at(-1)).toBe(`fabrikaprod-setup/${AZURE_RECORD_SECRET}`)
		const text = vaults.value(`fabrikaprod-setup/${AZURE_RECORD_SECRET}`) ?? ''
		expect(text).not.toContain('the-oidc-secret')
		expect(text).not.toContain('the-mail-key')
		const record = parseAzureRecord(text)
		expect(record).toMatchObject(CHOICES)
		expect(record.bringUp.iam.values).toEqual({
			FABRIKA_IAM_OIDC_ENABLED: 'true',
			FABRIKA_IAM_PASSWORD_ENABLED: 'false',
			FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'true',
			FABRIKA_IAM_EMAIL_SESSION_DAYS: '30',
			OIDC_ISSUER: 'https://login.example.com',
			OIDC_CLIENT_ID: 'fabrika',
			OIDC_REQUIRED_CLAIMS: '{"hd":"example.com"}',
		})
		expect(record.bringUp.control).toEqual({ values: {}, secrets: ['FABRIKA_EMAIL_PROVIDER', 'FABRIKA_EMAIL_FROM', 'RESEND_API_KEY'] })
	})

	test('that stopped part way keeps what it wrote and fills in the rest', async () => {
		const vaults = memoryVaults()
		const stopping: AzureSecretsInput['vault'] = (name) => ({
			...vaults.vault(name),
			writeSecret: (secret, value) => {
				if (vaults.writes.length === 7) return Promise.reject(new Error('stopped'))
				return Promise.resolve(vaults.write(`${name}/${secret}`, value))
			},
		})
		expect(await failure(install(vaults, { vault: stopping }))).toBe('stopped')
		const before = new Map(vaults.secrets)
		await install(vaults)
		for (const [key, secret] of before) expect(vaults.secrets.get(key)).toEqual(secret)
		expect(vaults.value('fabrikaprod-control/fabrika-iam-rpc-key')).toBe(vaults.value('fabrikaprod-iam/fabrika-iam-rpc-key'))
	})

	test("asks for the administrator's password when neither the operator nor the vault gives it, before the services' vaults are written", async () => {
		const vaults = memoryVaults()
		const message = await failure(run(vaults, { bringUp: { authentication: AUTHENTICATION, email: EMAIL } }))
		expect(message).toContain('FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD')
		expect(vaults.writes).toEqual([])
	})
})

describe('an upgrade', () => {
	test('of nothing new writes nothing and answers the same', async () => {
		const vaults = memoryVaults()
		const installed = await install(vaults)
		const writes = vaults.writes.length
		const upgraded = await run(vaults)
		expect(vaults.writes).toHaveLength(writes)
		expect(upgraded.lines).toEqual([])
		expect(upgraded.written.setup).toEqual(installed.written.setup)
		for (const service of ['iam', 'control', 'operations', 'proxy'] as const) {
			const [before, after] = [installed, upgraded].map(({ written }) => written.variables[service])
			expect(new Map([...(after?.values ?? [])].sort())).toEqual(new Map([...(before?.values ?? [])].sort()))
			expect(Object.fromEntries(after?.secretVersions ?? [])).toEqual(Object.fromEntries(before?.secretVersions ?? []))
		}
	})

	test('deploys a credential the operator wrote into the vault, and keeps a changed host in the record', async () => {
		const vaults = memoryVaults()
		await install(vaults)
		const version = vaults.write('fabrikaprod-iam/oidc-client-secret', 'another-oidc-secret')
		const hosts = { ...HOSTS, control: 'fabrika.apps.example.com' }
		const { written } = await run(vaults, { choices: { ...CHOICES, hosts } })
		expect(written.variables.iam.secretVersions.get('OIDC_CLIENT_SECRET')).toBe(version)
		expect(written.variables.control.values.get('FABRIKA_CONTROL_DOMAIN')).toBe('fabrika.apps.example.com')
		expect((await readAzureRecord(vaults.vault('fabrikaprod-setup')))?.hosts).toEqual(hosts)
	})

	test('hands IAM the claims a sign-in must carry that the operator wrote into the record', async () => {
		const vaults = memoryVaults()
		const { oidc } = AUTHENTICATION
		await install(vaults, {
			bringUp: {
				authentication: { passwordEnabled: false, oidc: { issuer: oidc.issuer, clientId: oidc.clientId, clientSecret: oidc.clientSecret } },
				email: EMAIL,
			},
		})
		const record = await readAzureRecord(vaults.vault('fabrikaprod-setup'))
		if (record === null) throw new Error('no record')
		expect(record.bringUp.iam.values).not.toHaveProperty('OIDC_REQUIRED_CLAIMS')
		const { iam } = record.bringUp
		const changed = { ...iam, values: { ...iam.values, OIDC_REQUIRED_CLAIMS: '{"hd":"example.org"}' } }
		const { written } = await run(vaults, { record: { ...record, bringUp: { ...record.bringUp, iam: changed } } })
		expect(written.variables.iam.values.get('OIDC_REQUIRED_CLAIMS')).toBe('{"hd":"example.org"}')
	})

	test("never makes a lost secret anew, IAM's data key included", async () => {
		const vaults = memoryVaults()
		await install(vaults)
		const key = 'fabrikaprod-iam/fabrika-iam-data-key'
		const held = vaults.value(key) ?? ''
		vaults.secrets.delete(key)
		expect(await failure(run(vaults))).toContain('dataKey is lost (fabrika-iam-data-key in the iam vault)')
		vaults.write(key, held)
		vaults.secrets.delete('fabrikaprod-control/fabrika-control-vault-key')
		const writes = vaults.writes.length
		expect(await failure(run(vaults))).toContain('vaultKey is lost (fabrika-control-vault-key in the control vault)')
		// Not even an install run again: the record says the secrets were all there once.
		expect(await failure(install(vaults))).toContain('vaultKey is lost')
		expect(vaults.writes).toHaveLength(writes)
	})

	test("Control's key of the namespaces' databases is made once, and a lost one stops a run", async () => {
		const vaults = memoryVaults()
		const { written } = await install(vaults)
		const key = 'fabrikaprod-control/fabrika-azure-database-key'
		const held = vaults.value(key)
		expect(held).toMatch(/^[0-9a-f]{64}$/)
		expect(written.variables.control.values.has('FABRIKA_AZURE_DATABASE_KEY')).toBe(false)
		await run(vaults)
		expect(vaults.value(key)).toBe(held)
		vaults.secrets.delete(key)
		expect(await failure(run(vaults))).toContain('the control vault has no fabrika-azure-database-key')
	})

	test('stops at two vaults that hold different ones, naming where and never a value', async () => {
		const vaults = memoryVaults()
		await install(vaults)
		vaults.write('fabrikaprod-ops/fabrika-iam-rpc-key', 'px_other')
		const message = await failure(run(vaults))
		expect(message).toContain('rpcKey is not the same everywhere')
		expect(message).toContain('fabrika-iam-rpc-key in the operations vault')
		expect(message).not.toContain('px_')
	})

	test("stops at a missing credential of the record's, and without a record", async () => {
		const vaults = memoryVaults()
		await install(vaults)
		vaults.secrets.delete('fabrikaprod-control/resend-api-key')
		expect(await failure(run(vaults))).toContain('the control vault has no resend-api-key')
		expect(await failure(run(memoryVaults()))).toContain(
			"fabrikaprod-setup has no installation-record. Where the platform was installed before, check the vaults' prefix",
		)
	})

	test('refuses a record that sets what is derived', async () => {
		const vaults = memoryVaults()
		await install(vaults)
		const record = await readAzureRecord(vaults.vault('fabrikaprod-setup'))
		if (record === null) throw new Error('no record')
		const { iam } = record.bringUp
		const writes = vaults.writes.length
		for (
			const changed of [{ ...iam, values: { ...iam.values, ISSUER: 'https://else.example.com' } }, { ...iam, secrets: ['FABRIKA_IAM_DATABASE_URL'] }]
		) {
			const message = await failure(run(vaults, { record: { ...record, bringUp: { ...record.bringUp, iam: changed } } }))
			expect(message).toContain('of the iam service, which is not one of its choices')
			expect(message).not.toContain('else.example.com')
		}
		expect(vaults.writes).toHaveLength(writes)
	})
})

test('a run stops before it writes a secret another one has made since it looked', async () => {
	const vaults = memoryVaults()
	let read = 0
	const racing: AzureSecretsInput['vault'] = (name) => ({
		...vaults.vault(name),
		readSecret: (secret) => {
			if (secret === 'fabrika-control-vault-key' && ++read === 2) vaults.write(`${name}/${secret}`, 'the other run')
			return Promise.resolve(vaults.secrets.get(`${name}/${secret}`) ?? null)
		},
	})
	expect(await failure(install(vaults, { vault: racing }))).toContain('another run wrote fabrika-control-vault-key into the control vault')
	expect(vaults.value('fabrikaprod-control/fabrika-control-vault-key')).toBe('the other run')
})

test("a run stops when another one wrote over its secret, and leaves the record to that one's end", async () => {
	const vaults = memoryVaults()
	const overwritten: AzureSecretsInput['vault'] = (name) => ({
		...vaults.vault(name),
		writeSecret: (secret, value) => {
			const version = vaults.write(`${name}/${secret}`, value)
			if (secret === 'fabrika-iam-signing-keys') vaults.write(`${name}/${secret}`, 'the other run')
			return Promise.resolve(version)
		},
	})
	expect(await failure(install(vaults, { vault: overwritten }))).toContain('another run wrote fabrika-iam-signing-keys into the iam vault')
	expect(await readAzureRecord(vaults.vault('fabrikaprod-setup'))).toBeNull()
})

test('no value is in a log line', async () => {
	const vaults = memoryVaults()
	const { lines } = await install(vaults)
	expect(lines).toHaveLength(vaults.writes.length)
	// The provider's name is in its key's variable too.
	for (const { value } of vaults.secrets.values()) if (value !== 'resend') expect(lines.join('\n')).not.toContain(value)
})

test('a record of another form is refused without quoting it', () => {
	const record = { ...CHOICES, bringUp: { iam: { values: {}, secrets: [] } } }
	const none = { values: {}, secrets: [] }
	const whole = { ...CHOICES, bringUp: { iam: none, control: none, operations: none, proxy: none } }
	const later = JSON.stringify({ version: 1, ...whole, choiceOfALaterRelease: 'quoted' })
	for (
		const text of ['not json', '{}', JSON.stringify({ version: 1, ...record }), JSON.stringify({ ...record, version: 2, environment: 'quoted' }), later]
	) {
		expect(() => parseAzureRecord(text)).toThrow('is not an installation record this release reads')
		expect(() => parseAzureRecord(text)).not.toThrow('quoted')
	}
	expect(parseAzureRecord(encodeAzureRecord(whole))).toEqual(whole)
})
