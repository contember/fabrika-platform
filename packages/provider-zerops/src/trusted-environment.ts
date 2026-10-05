import { API_KEY_PREFIX } from '@fabrika/auth-core'

function environmentObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('zerops: invalid trusted environment fields')
	const entries = Object.entries(value)
	if (entries.length !== keys.length || entries.some(([key]) => !keys.includes(key))) throw new Error('zerops: invalid trusted environment fields')
	return Object.fromEntries(entries)
}

export interface ZeropsTrustedRuntimeEnvironment {
	readonly FABRIKA_DATABASE_URL: string
	readonly FABRIKA_CURSOR_KEY: string
	readonly FABRIKA_IAM_RPC_KEY: string
	readonly FABRIKA_DATA_IAM_KEY: string
}

export interface ZeropsFullTrustedRuntimeEnvironment extends ZeropsTrustedRuntimeEnvironment {
	readonly FABRIKA_CANDIDATE_PROBE_KEY: string
	readonly FABRIKA_DATA_INSPECTION_KEY: string
	readonly FABRIKA_PROBE_SOURCE_KEY: string
}

export type ZeropsTrustedEnvironmentContract =
	| { readonly formatVersion: 1; readonly mode: 'bootstrap' | 'full'; readonly requiredSecrets: readonly string[] }
	| { readonly formatVersion: 2; readonly mode: 'full'; readonly requiredSecrets: readonly string[] }

export interface ZeropsTrustedEnvironment {
	readonly contract: ZeropsTrustedEnvironmentContract
	readonly credentials: Readonly<Record<string, string>>
}

export function parseZeropsTrustedEnvironmentContract(value: unknown): ZeropsTrustedEnvironmentContract {
	const { formatVersion, mode, requiredSecrets: secrets } = environmentObject(value, ['formatVersion', 'mode', 'requiredSecrets'])
	if (
		(formatVersion !== 1 && formatVersion !== 2) || (mode !== 'bootstrap' && mode !== 'full') || (formatVersion === 2 && mode !== 'full')
		|| !Array.isArray(secrets) || secrets.length < 4 || secrets.length > 2055
	) {
		throw new Error('zerops: invalid trusted runtime secret contract')
	}
	const required = ['FABRIKA_DATABASE_URL', 'FABRIKA_CURSOR_KEY', 'FABRIKA_IAM_RPC_KEY', 'FABRIKA_DATA_IAM_KEY']
	if (mode === 'full') required.push('FABRIKA_CANDIDATE_PROBE_KEY')
	if (formatVersion === 2) required.push('FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY')
	const requiredSecrets = secrets.map((name: unknown) => {
		if (typeof name !== 'string' || (!required.includes(name) && !/^FABRIKA_INTEGRATION_[A-Z][A-Z0-9_]{0,95}$/.test(name))) {
			throw new Error('zerops: undeclared trusted runtime secret')
		}
		return name
	})
	if (new Set(requiredSecrets).size !== requiredSecrets.length || required.some(name => !requiredSecrets.includes(name))) {
		throw new Error('zerops: incomplete trusted runtime secret contract')
	}
	return formatVersion === 2 ? { formatVersion, mode: 'full', requiredSecrets } : { formatVersion, mode, requiredSecrets }
}

export function zeropsTrustedEnvironmentContract(
	mode: ZeropsTrustedEnvironmentContract['mode'],
	integrationSecretNames: readonly string[],
): ZeropsTrustedEnvironmentContract {
	return parseZeropsTrustedEnvironmentContract({
		formatVersion: mode === 'full' ? 2 : 1,
		mode,
		requiredSecrets: [
			'FABRIKA_DATABASE_URL',
			'FABRIKA_CURSOR_KEY',
			'FABRIKA_IAM_RPC_KEY',
			'FABRIKA_DATA_IAM_KEY',
			...(mode === 'full'
				? ['FABRIKA_CANDIDATE_PROBE_KEY', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY']
				: []),
			...integrationSecretNames,
		],
	})
}

export function parseZeropsTrustedEnvironment(value: unknown): ZeropsTrustedEnvironment {
	const { contract: rawContract, credentials: rawCredentials } = environmentObject(value, ['contract', 'credentials'])
	const contract = parseZeropsTrustedEnvironmentContract(rawContract)
	const raw = environmentObject(rawCredentials, contract.requiredSecrets)
	const credentials: Record<string, string> = {}
	for (const name of contract.requiredSecrets) {
		const value = raw[name]
		const authorityKey = ['FABRIKA_CANDIDATE_PROBE_KEY', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY'].includes(name)
		if (typeof value !== 'string' || value.length < 1 || value.length > 65_536) throw new Error('zerops: invalid trusted runtime credential')
		const bytes = new TextEncoder().encode(value).byteLength
		const issuedSourceKey = name === 'FABRIKA_PROBE_SOURCE_KEY' && value.startsWith(API_KEY_PREFIX)
			&& /^[A-Za-z0-9_-]{27}$/.test(value.slice(API_KEY_PREFIX.length))
		if (
			bytes > 65_536 || (contract.formatVersion === 2 && authorityKey && ((!issuedSourceKey && bytes < 32) || bytes > 4096))
			|| (contract.formatVersion === 1 && name === 'FABRIKA_CANDIDATE_PROBE_KEY' && (value.length < 32 || value.length > 4096))
		) throw new Error('zerops: invalid trusted runtime credential')
		credentials[name] = value
	}
	if (contract.formatVersion === 2) {
		const keys = ['FABRIKA_CANDIDATE_PROBE_KEY', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY']
		const otherKeys = ['FABRIKA_IAM_RPC_KEY', 'FABRIKA_DATA_IAM_KEY']
		if (
			new Set(keys.map(name => credentials[name])).size !== keys.length
			|| keys.some(name => otherKeys.some(other => credentials[name] === credentials[other]))
		) throw new Error('zerops: trusted runtime authority keys must be distinct')
	}
	return { contract, credentials }
}
