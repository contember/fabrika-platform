// What each platform service reads on Azure, settled and written before the services are deployed: the credentials into
// the vault of the service that reads them, and everything else as the plain values its template carries. The names and
// values are `installation-init`'s, as on every cloud; the kinds are the installation model's (ADR-0092).
//
// - **A generated secret is made once and never replaced.** One that several services read is in each one's vault, so a
//   run takes it from any of them, fills in the vaults that lack it, and stops when two hold different ones. Once the
//   installation has its record (`record.ts`), one that no vault holds was lost: a run stops instead of making another,
//   because a new vault key would hide that every application's stored secret is unreadable. The model lets an upgrade
//   add IAM's data key, for installations older than the key; none on Azure is, so a missing one is a lost one here
//   too. A release that adds a generated secret has to say here how an older installation gets it.
// - **The database's passwords.** The administrator's is the one the operator gave the foundation's deployment, so an
//   install is told it and a later run reads it. One given again replaces the vault's before anything has tried it; the
//   secret's older version still holds the one before. A service's is made here, anew if it is lost, and the setup's
//   job sets it on each run.
// - **What the bring-up chose** is written when it is given and otherwise taken from the record, a credential from the
//   version its vault holds now. Every variable of the mail goes through the vault: which are credentials, only the
//   mail's provider knows.
// - **Derived values** are written whenever they differ: a service's database URL, and the secret IAM knows the proxy by.
// - **A value is written only when it differs.** Each write is a new version, and a new version restarts its service.
// - **Two runs at once** can each write their own secret, because Key Vault has no conditional write. Each run's
//   templates name the versions that run settled, so the services never mix the two. A run reads a secret it found
//   missing once more right before it writes, and every one it wrote once more at the end, and stops where another run
//   wrote it. What is left is the moment between that read and the write: do not run two installs at once.
//
// No value reaches a log or an error: both name the vault's reader and the variable.

import {
	deployedServiceEnvironment,
	generateInstallationSecrets,
	type HttpsPlatformManifest,
	type InstallationAuthentication,
	type InstallationEmail,
	type InstallationSecrets,
	installationServiceEnvironment,
	PLATFORM_SERVICE_PORT,
	PLATFORM_SERVICES,
	platformOrigin,
	type PlatformService,
	variableKey,
} from '@fabrika/installation-init'
import { checkDatabasePassword, PLATFORM_DATABASE_SERVICES, type PlatformDatabaseService } from '@fabrika/platform-node/database-setup'
import { randomBytes } from 'node:crypto'
import type { KeyVaultClient, VaultSecret } from '../azure/key-vault'
import { checkAzureDatabaseKey } from '../namespace-database'
import { azureSecretName } from '../workloads'
import type { AzureCoordinates } from './coordinates'
import { AZURE_DATABASE_SETUP_VARIABLES, azureDatabaseSetupPasswordVariable } from './database-setup-main'
import { azureDatabaseHost, azureDatabaseUrl } from './platform-database'
import {
	AZURE_DATABASE_KEY,
	AZURE_PROVIDER_VARIABLES,
	AZURE_PROXY_IAM_KEY,
	AZURE_PROXY_IAM_URL,
	azurePlatformModel,
	isAzureSecretVariable,
} from './platform-model'
import { azurePlatformManifest } from './platform-proxy'
import type { AzureServiceVariables } from './platform-services'
import type { PlatformIdentity } from './platform-storage'
import { platformVaultName } from './platform-vaults'
import { AZURE_RECORD_SECRET, type AzureBringUpVariables, type AzureInstallationRecord, encodeAzureRecord } from './record'

export interface AzureSecretsInput {
	readonly coordinates: Pick<AzureCoordinates, 'databaseServer' | 'keyVaultPrefix'>
	/** Where the installation answers and what it is called: this run's, which the record then holds. */
	readonly choices: Pick<AzureInstallationRecord, 'environment' | 'hosts' | 'mcp'>
	/** The record as this run found it (`readAzureRecord`); `null` on an install that has not written one yet. */
	readonly record: AzureInstallationRecord | null
	/** How people sign in and the outbound mail: an install's, which has no record to take them from. */
	readonly bringUp?: { readonly authentication: InstallationAuthentication; readonly email: InstallationEmail }
	/** The database administrator's password, as the foundation was deployed with it; left out, the vault's is used. */
	readonly databaseAdminPassword?: string
	/** The secrets of the vault of that name (`keyVaultClient`). */
	readonly vault: (name: string) => KeyVaultClient
	readonly log: (line: string) => void
	readonly signal?: AbortSignal
	/** What a fresh installation is given; a test's own. */
	readonly newSecrets?: () => InstallationSecrets
	readonly newPassword?: () => string
}

export interface AzureSecretsWritten {
	/** The setup's passwords, each with its version (`azureSetupTemplate`). */
	readonly setup: ReadonlyMap<string, string>
	/** What `azureServicesTemplate` and `azureProxyTemplate` render each service with. */
	readonly variables: Readonly<Record<PlatformService, AzureServiceVariables>>
	/** The manifest the proxy's image is built with, which the services' values were derived from. */
	readonly manifest: HttpsPlatformManifest
}

type SecretField = keyof InstallationSecrets

/** 64 hexadecimal digits: letters and digits alone, so it stands in a URL as it is. */
const newDatabasePassword = (): string => randomBytes(32).toString('hex')

/** Each generated secret with every service and variable that reads it. */
const GENERATED: ReadonlyMap<SecretField, readonly (readonly [PlatformService, string])[]> = (() => {
	const readers = new Map<SecretField, (readonly [PlatformService, string])[]>()
	for (const service of PLATFORM_SERVICES) {
		for (const variable of [...azurePlatformModel.services[service].environment, ...AZURE_PROVIDER_VARIABLES[service]]) {
			if (variable.kind !== 'generated') continue
			if (variable.secret === undefined) throw new Error(`azure: ${service}'s generated ${variable.name} has no secret to carry`)
			readers.set(variable.secret, [...(readers.get(variable.secret) ?? []), [service, variable.name]])
		}
	}
	return readers
})()

/** The vaults of one run: every secret is read once, and written only when it differs from what was read. */
function runVaults(input: AzureSecretsInput) {
	const { signal } = input
	const clients = new Map<PlatformIdentity, KeyVaultClient>()
	const held = new Map<string, VaultSecret | null>()
	const written: { readonly identity: PlatformIdentity; readonly name: string; readonly version: string }[] = []
	const client = (identity: PlatformIdentity): KeyVaultClient => {
		const known = clients.get(identity) ?? input.vault(platformVaultName(input.coordinates.keyVaultPrefix, identity))
		clients.set(identity, known)
		return known
	}
	const read = async (identity: PlatformIdentity, name: string): Promise<VaultSecret | null> => {
		const key = `${identity}/${name}`
		const known = held.get(key)
		if (known !== undefined) return known
		const secret = await client(identity).readSecret(name, signal)
		held.set(key, secret)
		return secret
	}
	const overwritten = (identity: PlatformIdentity, name: string): Error =>
		new Error(`azure: another run wrote ${name} into the ${identity} vault at the same time; run again once no other run does`)
	return {
		read,
		/** The version that holds `value`: the one the vault has, or a new one. */
		async put(identity: PlatformIdentity, name: string, value: string): Promise<string> {
			const current = await read(identity, name)
			if (current?.value === value) return current.version
			if (current === null && (await client(identity).readSecret(name, signal)) !== null) throw overwritten(identity, name)
			const version = await client(identity).writeSecret(name, value, signal)
			held.set(`${identity}/${name}`, { value, version })
			written.push({ identity, name, version })
			input.log(`azure: wrote ${name} into the ${identity} vault`)
			return version
		},
		/** Stops when a secret this run wrote has another run's version over it. */
		async checkWritten(): Promise<void> {
			for (const { identity, name, version } of written) {
				if ((await client(identity).readSecret(name, signal))?.version !== version) throw overwritten(identity, name)
			}
		},
	}
}
type RunVaults = ReturnType<typeof runVaults>

/** The generated secrets: each the value its readers' vaults hold, or a new one where that is allowed. */
async function settledSecrets(input: AzureSecretsInput, vaults: RunVaults): Promise<InstallationSecrets> {
	const settled: Record<SecretField, string> = { ...(input.newSecrets ?? generateInstallationSecrets)() }
	for (const [field, readers] of GENERATED) {
		const where = readers.map(([service, variable]) => `${azureSecretName(variable)} in the ${service} vault`).join(', ')
		const values = new Set<string>()
		for (const [service, variable] of readers) {
			const secret = await vaults.read(service, azureSecretName(variable))
			if (secret !== null) values.add(secret.value)
		}
		const [value, ...others] = values
		if (others.length > 0) {
			throw new Error(`azure: the installation's ${field} is not the same everywhere (${where}): make them one before a run goes on`)
		}
		if (value !== undefined) settled[field] = value
		else if (input.record !== null) {
			throw new Error(`azure: the installation's ${field} is lost (${where}): recover it, because a run never makes a new one`)
		}
	}
	return settled
}

/**
 * The database administrator's password: the one given, or else the setup's vault's, in the form a password has. A run
 * calls it before it asks anything, and again when it writes the vaults.
 */
export async function azureAdminPassword(given: string | undefined, readSetup: (name: string) => Promise<VaultSecret | null>): Promise<string> {
	const variable = AZURE_DATABASE_SETUP_VARIABLES.adminPassword
	const name = azureSecretName(variable)
	const password = given ?? (await readSetup(name))?.value
	if (password === undefined) {
		throw new Error(
			`azure: the setup's vault has no ${name}, the password the foundation was deployed with: \`install\` takes it from ${variable}, and an upgrade needs it written into that vault`,
		)
	}
	return checkDatabasePassword('azure', password, "the administrator's")
}

/** The setup's passwords, and each service's own for its database URL. */
async function settledPasswords(input: AzureSecretsInput, vaults: RunVaults) {
	const setup = new Map<string, string>()
	const readSetup = (name: string): Promise<VaultSecret | null> => vaults.read('setup', name)
	const put = async (variable: string, password: string): Promise<string> => {
		setup.set(variable, await vaults.put('setup', azureSecretName(variable), password))
		return password
	}
	await put(AZURE_DATABASE_SETUP_VARIABLES.adminPassword, await azureAdminPassword(input.databaseAdminPassword, readSetup))
	const host = azureDatabaseHost(input.coordinates.databaseServer)
	const urls: Record<PlatformDatabaseService, string> = { iam: '', control: '', operations: '' }
	for (const service of PLATFORM_DATABASE_SERVICES) {
		const variable = azureDatabaseSetupPasswordVariable(service)
		const password = (await readSetup(azureSecretName(variable)))?.value ?? (input.newPassword ?? newDatabasePassword)()
		urls[service] = azureDatabaseUrl(host, service, await put(variable, checkDatabasePassword('azure', password, `${service}'s`)))
	}
	return { setup, urls }
}

/**
 * What Control derives the passwords of the namespaces' database servers from: Control's vault's, or a new one before the
 * installation has its record. A new one later would lock every application out of its data, so a lost one stops the run.
 */
async function settledDatabaseKey(input: AzureSecretsInput, vaults: RunVaults): Promise<string> {
	const name = azureSecretName(AZURE_DATABASE_KEY)
	const held = await vaults.read('control', name)
	if (held !== null) return checkAzureDatabaseKey(held.value)
	if (input.record !== null) throw new Error(`azure: the control vault has no ${name}: recover it, because a run never makes a new one`)
	return randomBytes(32).toString('hex')
}

/** Every variable `installation-init` gives a service, by name; the bring-up's own only when this run was given them. */
function givenEnvironment(
	input: AzureSecretsInput,
	secrets: InstallationSecrets,
	urls: Readonly<Record<PlatformDatabaseService, string>>,
	databaseKey: string,
	manifest: HttpsPlatformManifest,
): Readonly<Record<PlatformService, ReadonlyMap<string, string>>> {
	const { environment, hosts } = input.choices
	const placement = { environment, scheme: 'https', hosts, iamUpstream: `iam:${PLATFORM_SERVICE_PORT}` } as const
	// The template writes a bucket's coordinates itself (`platform-services.ts`).
	const bucket = { bucket: '', accessKeyId: '', secretAccessKey: '', endpoint: '' }
	const installed = installationServiceEnvironment({
		...placement,
		secrets,
		data: {
			iamDatabase: urls.iam,
			controlDatabase: urls.control,
			operationsDatabase: urls.operations,
			runLogs: bucket,
			operationsBlobs: bucket,
		},
		email: input.bringUp?.email ?? { kind: 'none' },
		authentication: input.bringUp?.authentication ?? { passwordEnabled: true },
	})
	const deployed = deployedServiceEnvironment({ ...placement, ...manifest.deployed, provisioningKey: secrets.provisioningKey })
	const both = (service: PlatformService) => new Map([...installed[service], ...deployed[service]])
	// A namespace's proxy runs in another environment than IAM, so it asks IAM at its public host.
	const control = new Map([
		...both('control'),
		[AZURE_PROXY_IAM_URL, platformOrigin('https', hosts.iam)],
		[AZURE_PROXY_IAM_KEY, secrets.proxyKey],
		[AZURE_DATABASE_KEY, databaseKey],
	])
	return { iam: both('iam'), control, operations: both('operations'), proxy: both('proxy') }
}

/** One service's variables, its credentials written into its vault, and what of them the record keeps. */
async function settledVariables(
	input: AzureSecretsInput,
	vaults: RunVaults,
	service: PlatformService,
	environment: ReadonlyMap<string, string>,
): Promise<{ readonly variables: AzureServiceVariables; readonly bringUp: AzureBringUpVariables }> {
	const model = azurePlatformModel.services[service].environment
	const declared = new Map([...model, ...AZURE_PROVIDER_VARIABLES[service]].map((variable) => [variableKey(variable), variable]))
	const buckets = model.flatMap((variable) => ('bucket' in variable ? [`${variable.prefix}_`] : []))
	const values = new Map<string, string>()
	const secretVersions = new Map<string, string>()
	const chosen: { readonly values: Record<string, string>; readonly secrets: string[] } = { values: {}, secrets: [] }
	for (const [name, value] of environment) {
		if (buckets.some((prefix) => name.startsWith(prefix))) continue
		// One the model does not name is the mail's: `checkedVariables` refuses it on a service that sends none.
		const variable = declared.get(name)
		const bringUp = variable === undefined || variable.kind === 'bring-up'
		if (bringUp && input.bringUp === undefined) continue
		if (variable === undefined || isAzureSecretVariable(variable)) {
			secretVersions.set(name, await vaults.put(service, azureSecretName(name), value))
			if (bringUp) chosen.secrets.push(name)
		} else {
			values.set(name, value)
			if (bringUp) chosen.values[name] = value
		}
	}
	if (input.bringUp !== undefined || input.record === null) return { variables: { values, secretVersions }, bringUp: chosen }
	const kept = input.record.bringUp[service]
	// The record is edited by hand, so it may name only what the bring-up chooses: a derived value is never its to set.
	const refuse = (name: string): never => {
		throw new Error(`azure: the installation's record sets ${name} of the ${service} service, which is not one of its choices: take it out`)
	}
	for (const [name, value] of Object.entries(kept.values)) {
		const variable = declared.get(name)
		if (variable?.kind !== 'bring-up' || isAzureSecretVariable(variable)) refuse(name)
		values.set(name, value)
	}
	for (const name of kept.secrets) {
		// One the model does not name is the mail's.
		if ((declared.get(name)?.kind ?? 'bring-up') !== 'bring-up') refuse(name)
		const secret = await vaults.read(service, azureSecretName(name))
		if (secret === null) {
			throw new Error(`azure: the ${service} vault has no ${azureSecretName(name)}, which the installation's record names: recover it or write it again`)
		}
		secretVersions.set(name, secret.version)
	}
	return { variables: { values, secretVersions }, bringUp: kept }
}

/** Why an upgrade stops without a record. An install over a running installation's data would make its keys anew. */
export const azureNoRecord = (keyVaultPrefix: string): string =>
	`azure: ${
		platformVaultName(keyVaultPrefix, 'setup')
	} has no ${AZURE_RECORD_SECRET}. Where the platform was installed before, check the vaults' prefix and recover that secret; run \`install\` only where no install has finished`

/** Settles every variable of the platform's services, writes the vaults and then the record, and answers what the templates take. */
export async function writeAzureSecrets(input: AzureSecretsInput): Promise<AzureSecretsWritten> {
	if (input.record === null && input.bringUp === undefined) {
		throw new Error(azureNoRecord(input.coordinates.keyVaultPrefix))
	}
	// The manifest first: it refuses hosts of another form before anything is written.
	const manifest = azurePlatformManifest(input.choices.hosts, { mcp: input.choices.mcp })
	const vaults = runVaults(input)
	const secrets = await settledSecrets(input, vaults)
	const { setup, urls } = await settledPasswords(input, vaults)
	const environment = givenEnvironment(input, secrets, urls, await settledDatabaseKey(input, vaults), manifest)
	const settle = (service: PlatformService) => settledVariables(input, vaults, service, environment[service])
	const iam = await settle('iam')
	const control = await settle('control')
	const operations = await settle('operations')
	const proxy = await settle('proxy')
	await vaults.checkWritten()
	const { iam: iamHost, control: controlHost, operations: operationsHost } = input.choices.hosts
	const record: AzureInstallationRecord = {
		environment: input.choices.environment,
		hosts: { iam: iamHost, control: controlHost, operations: operationsHost },
		mcp: input.choices.mcp,
		bringUp: { iam: iam.bringUp, control: control.bringUp, operations: operations.bringUp, proxy: proxy.bringUp },
	}
	await vaults.put('setup', AZURE_RECORD_SECRET, encodeAzureRecord(record))
	return {
		setup,
		variables: { iam: iam.variables, control: control.variables, operations: operations.variables, proxy: proxy.variables },
		manifest,
	}
}
