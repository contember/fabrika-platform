// Object stores that are not stand-ins, each where its variables name one: FABRIKA_TEST_S3_* (how:
// `platform-node/src/__tests__/helpers/s3.ts`) and FABRIKA_TEST_AZURITE_* (the head of `blob-azure.live.test.ts` there).
// Closing one deletes what the test wrote.

import type { FileObjectStore } from '@fabrika/platform'
import { AzureBlobStore, S3BlobStore, STORAGE_TOKEN_RESOURCE } from '@fabrika/platform-node'

interface RealStore {
	readonly store: FileObjectStore
	close(): Promise<void>
}

const variable = (name: string): string => process.env[name] ?? ''

async function s3(): Promise<RealStore> {
	const bucket = S3BlobStore.connect({
		bucket: variable('FABRIKA_TEST_S3_BUCKET'),
		accessKeyId: variable('FABRIKA_TEST_S3_ACCESS_KEY_ID'),
		secretAccessKey: variable('FABRIKA_TEST_S3_SECRET_ACCESS_KEY'),
		endpoint: variable('FABRIKA_TEST_S3_ENDPOINT'),
		region: process.env['FABRIKA_TEST_S3_REGION'] ?? 'us-east-1',
		virtualHostedStyle: false,
	})
	const written = new Set<string>()
	return {
		store: {
			write: (key, body, options) => {
				written.add(key)
				return bucket.write(key, body, options)
			},
			read: (key, signal) => bucket.read(key, signal),
			readVersion: (key, version, signal) => bucket.readVersion(key, version, signal),
			readRange: (key, version, range, signal) => bucket.readRange(key, version, range, signal),
			delete: (key) => bucket.delete(key),
		},
		close: async () => {
			for (const key of written) await bucket.delete(key)
		},
	}
}

/** Azurite takes a token it can read and does not check; valid from an hour ago, for a container whose clock is behind. */
async function azurite(): Promise<RealStore> {
	const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
	const now = Math.floor(Date.now() / 1000)
	const tenant = '00000000-0000-4000-8000-000000000001'
	const claims = { aud: STORAGE_TOKEN_RESOURCE, iss: `https://sts.windows.net/${tenant}/`, iat: now - 3600, nbf: now - 3600, exp: now + 3600 }
	const token = `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.${part({ signature: 'unchecked' })}`
	const ca = await Bun.file(variable('FABRIKA_TEST_AZURITE_CA')).text()
	const send = async (input: string, init: RequestInit): Promise<Response> => await fetch(input, { ...init, tls: { ca } })
	const endpoint = variable('FABRIKA_TEST_AZURITE_URL')
	const container = `ranges-${crypto.randomUUID()}`
	const ofContainer = async (method: 'PUT' | 'DELETE', expected: number): Promise<void> => {
		const { status } = await send(`${endpoint}/${container}?restype=container`, {
			method,
			headers: { authorization: `Bearer ${token}`, 'x-ms-version': '2023-11-03' },
			redirect: 'manual',
		})
		if (status !== expected) throw new Error(`Azurite answered ${status} to the ${method} of a container`)
	}
	await ofContainer('PUT', 201)
	return {
		store: new AzureBlobStore({ endpoint, container, tokens: { token: async () => token }, fetch: send, retryBackoffMs: 0 }),
		close: () => ofContainer('DELETE', 202),
	}
}

export const REAL_STORES: readonly { readonly label: string; readonly open: () => Promise<RealStore> }[] = [
	...(variable('FABRIKA_TEST_S3_BUCKET') === '' ? [] : [{ label: 'S3, a real bucket', open: s3 }]),
	...(variable('FABRIKA_TEST_AZURITE_URL') === '' ? [] : [{ label: 'Blob Storage, Azurite', open: azurite }]),
]
