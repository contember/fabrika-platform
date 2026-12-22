// The pod's credentials: the server's origin from Kubernetes' two variables, the token read again at every request
// (the kubelet rotates it), the CA kept once read; a value of another form is refused and never quoted.

import { describe, expect, test } from 'bun:test'
import { apiServerOrigin, inClusterCredentials, SERVICE_ACCOUNT_CA_PATH, SERVICE_ACCOUNT_TOKEN_PATH } from '..'

const CA = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUZmFrZQ==\n-----END CERTIFICATE-----\n'
const environment = { KUBERNETES_SERVICE_HOST: '34.118.224.1', KUBERNETES_SERVICE_PORT: '443' }

/** Files the credentials read, and how often each was read. */
function files(contents: Record<string, string | null>): {
	readonly readFile: (path: string, max: number) => Promise<string | null>
	readonly reads: Record<string, number>
} {
	const reads: Record<string, number> = {}
	return {
		reads,
		readFile: (path) => {
			reads[path] = (reads[path] ?? 0) + 1
			return Promise.resolve(contents[path] ?? null)
		},
	}
}

/** The message `promise` rejects with. */
async function rejection(promise: Promise<unknown>): Promise<string> {
	try {
		await promise
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the promise did not reject')
}

describe("the API server's origin", () => {
	test('is https on the host and port Kubernetes names, an IPv6 address in brackets', () => {
		expect(apiServerOrigin('34.118.224.1', '443')).toBe('https://34.118.224.1:443')
		expect(apiServerOrigin('2600:1900:4000::1', '443')).toBe('https://[2600:1900:4000::1]:443')
		expect(apiServerOrigin('kubernetes.default.svc', '6443')).toBe('https://kubernetes.default.svc:6443')
	})

	test('refuses a host or port that would change the URL', () => {
		for (
			const [host, port] of [
				['', '443'],
				['10.0.0.1', ''],
				['10.0.0.1', '0'],
				['10.0.0.1', '70000'],
				['300.0.0.1', '443'],
				[
					'evil.example@10.0.0.1',
					'443',
				],
				['10.0.0.1/x', '443'],
				['10.0.0.1:80', '443'],
				['Host', '443'],
				['10.0.0.1', '443/x'],
			] as const
		) {
			expect(apiServerOrigin(host, port)).toBeNull()
		}
	})

	test('is read from the environment at each call, and its absence is an error naming the variables only', () => {
		const variables: Record<string, string | undefined> = { ...environment }
		const credentials = inClusterCredentials({ environment: variables })
		expect(credentials.origin()).toBe('https://34.118.224.1:443')
		variables['KUBERNETES_SERVICE_HOST'] = '34.118.224.9'
		expect(credentials.origin()).toBe('https://34.118.224.9:443')
		variables['KUBERNETES_SERVICE_HOST'] = undefined
		expect(() => credentials.origin()).toThrow('KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT name no API server')
	})
})

describe('the token and the CA', () => {
	test('the token is read again at every request, the CA once', async () => {
		const contents: Record<string, string | null> = {
			[SERVICE_ACCOUNT_TOKEN_PATH]: 'eyJhbGciOiJSUzI1NiJ9.first.signature\n',
			[SERVICE_ACCOUNT_CA_PATH]: CA,
		}
		const { readFile, reads } = files(contents)
		const credentials = inClusterCredentials({ environment, readFile })
		expect(await credentials.token()).toBe('eyJhbGciOiJSUzI1NiJ9.first.signature')
		contents[SERVICE_ACCOUNT_TOKEN_PATH] = 'eyJhbGciOiJSUzI1NiJ9.rotated.signature'
		expect(await credentials.token()).toBe('eyJhbGciOiJSUzI1NiJ9.rotated.signature')
		expect(await credentials.ca()).toBe(CA)
		expect(await credentials.ca()).toBe(CA)
		expect(reads).toEqual({ [SERVICE_ACCOUNT_TOKEN_PATH]: 2, [SERVICE_ACCOUNT_CA_PATH]: 1 })
	})

	test('a token or CA of another form is refused without quoting it, and a failed CA read is tried again', async () => {
		const secret = 'not a token, but a secret line'
		const contents: Record<string, string | null> = { [SERVICE_ACCOUNT_TOKEN_PATH]: secret, [SERVICE_ACCOUNT_CA_PATH]: 'not a certificate' }
		const credentials = inClusterCredentials({ environment, ...files(contents) })
		const message = await rejection(credentials.token())
		expect(message).toBe('the service account token could not be read')
		expect(message).not.toContain(secret)
		expect(await rejection(credentials.ca())).toBe("the API server's CA could not be read")
		contents[SERVICE_ACCOUNT_CA_PATH] = CA
		expect(await credentials.ca()).toBe(CA)
	})

	test('an absent or empty file is no token', async () => {
		for (const token of [null, '', '\n']) {
			const credentials = inClusterCredentials({ environment, ...files({ [SERVICE_ACCOUNT_TOKEN_PATH]: token }) })
			expect(await rejection(credentials.token())).toBe('the service account token could not be read')
		}
	})
})
