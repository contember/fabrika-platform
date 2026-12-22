// The Blob Storage store against Azurite, Microsoft's emulator: what a fake written from the reference cannot tell. It
// proves nothing about a real account's roles or its managed identity: Azurite reads the token's claims and checks no
// signature.
//
// Azurite takes a bearer over https only, so it needs a certificate:
//   openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 30 -subj /CN=127.0.0.1 \
//     -addext subjectAltName=IP:127.0.0.1
//   docker run --rm -d -p 127.0.0.1:21000:10000 -v "$PWD:/certs:ro" mcr.microsoft.com/azure-storage/azurite:3.35.0 \
//     azurite-blob --blobHost 0.0.0.0 --blobPort 10000 --location /data --oauth basic --cert /certs/cert.pem \
//     --key /certs/key.pem --skipApiVersionCheck --disableTelemetry
//   FABRIKA_TEST_AZURITE_URL=https://127.0.0.1:21000/devstoreaccount1 FABRIKA_TEST_AZURITE_CA=<path>/cert.pem \
//     bun test packages/platform-node/src/__tests__/blob-azure.live.test.ts

import { beforeAll, describe, expect, test } from 'bun:test'
import { AZURE_BLOB_VERSION, AZURE_BLOCK_BYTES, AzureBlobStore, STORAGE_TOKEN_RESOURCE } from '../blob-azure'

const url = process.env['FABRIKA_TEST_AZURITE_URL']
const ca = process.env['FABRIKA_TEST_AZURITE_CA']
if (url === undefined || ca === undefined) {
	console.info('blob-azure.live.test.ts skipped: set FABRIKA_TEST_AZURITE_URL and FABRIKA_TEST_AZURITE_CA (how: the head of the file)')
}

const encoded = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * A token of the form Azurite's `--oauth basic` takes: the claims it reads, and a signature it does not check. It is
 * valid from an hour ago, because the clock of a container's virtual machine may be minutes behind the host's.
 */
function token(): string {
	const now = Math.floor(Date.now() / 1000)
	const tenant = '00000000-0000-4000-8000-000000000001'
	const claims = { aud: STORAGE_TOKEN_RESOURCE, iss: `https://sts.windows.net/${tenant}/`, iat: now - 3600, nbf: now - 3600, exp: now + 3600 }
	return `${encoded({ alg: 'RS256', typ: 'JWT' })}.${encoded(claims)}.${encoded({ signature: 'unchecked' })}`
}

/** Bytes that tell their own position, so a block out of order or cut wrong is seen. */
function pattern(size: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(size)
	for (let index = 0; index < size; index++) bytes[index] = (index * 31 + (index >> 12)) & 0xff
	return bytes
}

const streamOf = (bytes: Uint8Array<ArrayBuffer>, chunk: number): ReadableStream<Uint8Array> => {
	let offset = 0
	return new ReadableStream({
		pull(controller) {
			if (offset >= bytes.byteLength) controller.close()
			else controller.enqueue(bytes.slice(offset, offset += chunk))
		},
	})
}

describe.skipIf(url === undefined || ca === undefined)('AzureBlobStore against Azurite', () => {
	const container = `fabrika-${Date.now()}`
	const send = async (input: string, init: RequestInit): Promise<Response> => fetch(input, { ...init, tls: { ca: await Bun.file(ca ?? '').text() } })
	const open = (name: string): AzureBlobStore =>
		new AzureBlobStore({ endpoint: url ?? '', container: name, tokens: { token: () => Promise.resolve(token()) }, fetch: send, retryBackoffMs: 0 })
	const store = open(container)

	beforeAll(async () => {
		const headers = { authorization: `Bearer ${token()}`, 'x-ms-version': AZURE_BLOB_VERSION }
		const response = await send(`${url}/${container}?restype=container`, { method: 'PUT', headers, redirect: 'manual' })
		expect({ status: response.status, answer: await response.text() }).toEqual({ status: 201, answer: '' })
	})

	test('writes, overwrites, reads and deletes text', async () => {
		await store.put('runs/r 1/log#1.txt', 'první')
		await store.put('runs/r 1/log#1.txt', 'příliš žluťoučký')
		expect(await (await store.get('runs/r 1/log#1.txt'))?.text()).toBe('příliš žluťoučký')
		await store.delete('runs/r 1/log#1.txt')
		expect(await store.get('runs/r 1/log#1.txt')).toBeNull()
		await store.delete('runs/r 1/log#1.txt')
	})

	test('writes an empty object, as text and as a stream', async () => {
		await store.put('empty', '')
		expect(await (await store.get('empty'))?.text()).toBe('')
		await store.put('empty-stream', streamOf(new Uint8Array(), 1))
		expect(await (await store.get('empty-stream'))?.text()).toBe('')
	})

	test('writes a stream in one block and in several, each byte in its place', async () => {
		for (const size of [1000, AZURE_BLOCK_BYTES, AZURE_BLOCK_BYTES * 2 + 17]) {
			const bytes = pattern(size)
			await store.put('stream', streamOf(bytes, 1_000_003))
			const read = await new Response((await store.get('stream'))?.body).bytes()
			expect(read.byteLength).toBe(size)
			expect(Bun.hash(read)).toBe(Bun.hash(bytes))
		}
	})

	test('a stream that breaks leaves what was there', async () => {
		await store.put('kept', 'before')
		let pulls = 0
		const broken = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (++pulls > 2) controller.error(new Error('the source broke'))
				else controller.enqueue(new Uint8Array(AZURE_BLOCK_BYTES))
			},
		})
		await expect(store.put('kept', broken)).rejects.toThrow('the source broke')
		expect(await (await store.get('kept'))?.text()).toBe('before')
	})

	test("a file's object is written once, read with its type and version, and gone by version once replaced", async () => {
		const options = { contentType: 'image/png', maxBytes: AZURE_BLOCK_BYTES * 2 }
		for (const size of [1000, AZURE_BLOCK_BYTES + 17]) {
			const key = `files/${size}`
			const bytes = pattern(size)
			expect(await store.write(key, streamOf(bytes, 1_000_003), options)).toEqual({ size, contentType: 'image/png' })
			await expect(store.write(key, streamOf(new Uint8Array(3), 3), options)).rejects.toMatchObject({ name: 'ObjectExistsError' })
			await expect(store.write(key, streamOf(pattern(AZURE_BLOCK_BYTES + 1), 1_000_003), options)).rejects.toMatchObject({ name: 'ObjectExistsError' })
			const read = await store.read(key)
			expect(read).toMatchObject({ size, contentType: 'image/png' })
			expect(Bun.hash(await new Response(read?.body).bytes())).toBe(Bun.hash(bytes))
			const version = read?.version ?? ''
			await (await store.readVersion(key, version))?.body.cancel()
			await store.put(key, 'replaced')
			expect(await store.readVersion(key, version)).toBeNull()
		}
		await expect(store.write('files/large', streamOf(pattern(options.maxBytes + 1), 1_000_003), options)).rejects.toMatchObject({
			name: 'ObjectTooLargeError',
		})
		expect(await store.read('files/large')).toBeNull()
	})

	test('a missing container is an error, not a missing object', async () => {
		await expect(open('fabrika-absent').get('a')).rejects.toThrow('ContainerNotFound')
	})
})
