import {
	buildZeropsSourceCredentialBundleV2,
	decodeZeropsSourceCredentialBundleV2,
	serializeZeropsSourceCredentialBundleV2,
	ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX,
	zeropsSourceCredentialEnvV2,
} from '@fabrika/provider-zerops'
import { generateKeyPairSync } from 'node:crypto'

const LOCAL_KEYED_GITHUB_CONNECTION_ALPHA = 'local-keyed-alpha'
const LOCAL_KEYED_GITHUB_CONNECTION_BETA = 'local-keyed-beta'
export const LOCAL_KEYED_GITHUB_CONNECTION_IDS = [LOCAL_KEYED_GITHUB_CONNECTION_ALPHA, LOCAL_KEYED_GITHUB_CONNECTION_BETA]

export interface LocalSourceConnectionFixture {
	readonly connectionId: string
	readonly githubAppId: string
	readonly owner: string
	readonly installationId: number
}

export const LOCAL_SOURCE_CONNECTIONS: readonly LocalSourceConnectionFixture[] = [
	{ connectionId: LOCAL_KEYED_GITHUB_CONNECTION_ALPHA, githubAppId: '1002', owner: 'local-alpha', installationId: 10_002 },
	{ connectionId: LOCAL_KEYED_GITHUB_CONNECTION_BETA, githubAppId: '1003', owner: 'local-beta', installationId: 10_003 },
]

export interface LocalSourceCredentialEnvironment extends Record<string, string> {
	FABRIKA_SOURCE_RPC_KEY: string
}

/** A fresh RSA key in the PKCS8 PEM form a GitHub App credential bundle carries. */
export const generateGitHubAppPrivateKeyPem = (): string =>
	generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()

/**
 * Two independent keyed snapshots, each with its OWN App key, so local routing has to select the exact
 * connection: a token minted through the wrong one is signed by a key its App does not hold.
 */
export async function localSourceCredentialFixture(
	rpcKey: string,
	privateKeyPemFor: (connectionId: string) => string = generateGitHubAppPrivateKeyPem,
): Promise<LocalSourceCredentialEnvironment> {
	const env: LocalSourceCredentialEnvironment = { FABRIKA_SOURCE_RPC_KEY: rpcKey }
	for (const connection of LOCAL_SOURCE_CONNECTIONS) {
		const connectionId = connection.connectionId
		env[await zeropsSourceCredentialEnvV2(connectionId)] = serializeZeropsSourceCredentialBundleV2(buildZeropsSourceCredentialBundleV2({
			connectionId,
			githubAppId: connection.githubAppId,
			privateKeyPem: privateKeyPemFor(connectionId),
		}))
	}
	return env
}

/** True for a fixture written before each connection got its own App key: two bundles carry one key. */
export function fixtureSharesAppKey(sourceEnv: Readonly<Record<string, string>>): boolean {
	const keys = Object.entries(sourceEnv)
		.filter(([name]) => name.startsWith(ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX))
		.map(([, value]) => decodeZeropsSourceCredentialBundleV2(value).privateKeyPem)
	return new Set(keys).size !== keys.length
}
