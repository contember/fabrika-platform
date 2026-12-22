// The secrets of one of the platform's key vaults (`installation/platform-vaults.ts`), as the operator's command reads
// and writes them with the operator's own token for `VAULT_TOKEN_RESOURCE`. Control has no part in it: an application's
// secrets are its container app's own.
//
// A write makes a new version and answers its id, which a container app names (`installation/platform-services.ts`). So
// the same value written twice is two versions, and the second would restart a service for nothing: a caller that means
// to keep a value reads first. A secret's value is in one request's or one answer's body and never in an error.
//
// A deleted secret reads as never written too, while the vault still keeps it (`softDeleteRetentionInDays`). Writing its
// name is refused with HTTP 409 until it is recovered, so nothing replaces it, and the error says how to recover it.
//
// UNVERIFIED, from Microsoft's REST reference and never called: the paths, the answer's `id`, and that a secret that
// was never written answers `SecretNotFound` with HTTP 404: the reference lists no error codes. Another code fails the
// read, so a wrong guess here stops a first install and never replaces a secret.

import { z } from 'zod'
import { type ArmClientOptions, AzureError, azureJsonClient } from './arm'

export const KEY_VAULT_DATA_API_VERSION = '2025-07-01'
/** The resource the vaults' tokens are issued for. */
export const VAULT_TOKEN_RESOURCE = 'https://vault.azure.net'
/** The most a secret's value holds, in bytes. */
export const MAX_VAULT_SECRET_BYTES = 25 * 1024

/** A vault's name: 3 to 24 letters, digits and single hyphens, a letter first. */
const VAULT = /^(?=.{3,24}$)[a-z](?:-?[a-z0-9])*$/
/** A secret's name, as `azureSecretName` writes it. */
const SECRET = /^[a-z0-9](?:[a-z0-9-]{0,125}[a-z0-9])?$/
const SECRET_PATH = /^\/secrets\/[a-z0-9](?:[a-z0-9-]{0,125}[a-z0-9])?$/
const VERSION = /^[0-9a-f]{32}$/

export interface VaultSecret {
	readonly value: string
	readonly version: string
}

export interface KeyVaultClient {
	/** The secret's latest version, or `null` when the vault has none of that name. */
	readSecret(name: string, signal?: AbortSignal): Promise<VaultSecret | null>
	/** Writes `value` as the secret's new version and answers that version. An empty value is refused. */
	writeSecret(name: string, value: string, signal?: AbortSignal): Promise<string>
}

const writtenSchema = z.object({ id: z.string() })
const readSchema = writtenSchema.extend({ value: z.string() })

/** The secrets of `vault`; `options.tokens` answers tokens for `VAULT_TOKEN_RESOURCE`. */
export function keyVaultClient(options: Omit<ArmClientOptions, 'origin' | 'allowInsecureOrigin'>, vault: string): KeyVaultClient {
	if (!VAULT.test(vault)) throw new Error('Key Vault: the vault is not a name')
	const origin = `https://${vault}.vault.azure.net`
	const client = azureJsonClient({ ...options, origin }, (path) => SECRET_PATH.test(path))
	const pathOf = (name: string): string => {
		if (!SECRET.test(name)) throw new Error("Key Vault: the secret's name is not one")
		return `/secrets/${name}`
	}
	/** The version `id` ends with, of this very secret: an answer about another one is none. */
	const versionOf = (operation: string, name: string, id: string): string => {
		const prefix = `${origin}/secrets/${name}/`
		const version = id.startsWith(prefix) ? id.slice(prefix.length) : ''
		if (!VERSION.test(version)) throw new AzureError(operation, 'invalid_answer', 200, null, false, 'id')
		return version
	}
	return {
		async readSecret(name, signal) {
			const path = pathOf(name)
			try {
				const { value } = await client.call('KeyVault.GetSecret', { method: 'GET', path, apiVersion: KEY_VAULT_DATA_API_VERSION }, readSchema, signal)
				return { value: value.value, version: versionOf('KeyVault.GetSecret', name, value.id) }
			} catch (error) {
				// By its code: any other 404 would read as "never written", and a new secret would replace the installation's.
				if (error instanceof AzureError && error.status === 404 && error.code === 'SecretNotFound') return null
				throw error
			}
		},
		async writeSecret(name, value, signal) {
			const path = pathOf(name)
			if (value === '' || Buffer.byteLength(value) > MAX_VAULT_SECRET_BYTES) throw new Error(`Key Vault: ${name}'s value is empty or too large`)
			const request = { method: 'PUT', path, apiVersion: KEY_VAULT_DATA_API_VERSION, body: { value } } as const
			try {
				const answer = await client.call('KeyVault.SetSecret', request, writtenSchema, signal)
				return versionOf('KeyVault.SetSecret', name, answer.value.id)
			} catch (error) {
				if (!(error instanceof AzureError) || error.status !== 409) throw error
				const recovery = `a deleted secret may hold the name: az keyvault secret recover --vault-name ${vault} --name ${name}`
				throw new AzureError(error.operation, error.code, error.status, error.requestId, error.retryable, recovery)
			}
		},
	}
}
