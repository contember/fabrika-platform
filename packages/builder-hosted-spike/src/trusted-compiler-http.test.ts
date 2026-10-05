import { expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { DELIVERY_COMPILER_MAX_REQUEST_BYTES, parseCreateDeliveryPublicationRequest } from '../../control-contract/src/index'
import { HttpDeliverySourceCompiler } from '../../control/src/node/delivery-compiler'
import { revisionDigest } from './persistence/contracts'
import { createTrustedCompilerHttp, TRUSTED_COMPILER_PATH } from './trusted-compiler-http'
import { trustedCompilerFixture, trustedIntegrationFixture } from './trusted-compiler.test'

const key = 'private-compiler-key-32-bytes-minimum'

function request(value: unknown, authorization = `Bearer ${key}`): Request {
	return new Request(`https://builder.internal${TRUSTED_COMPILER_PATH}`, {
		method: 'POST',
		headers: { authorization, 'content-type': 'application/json' },
		body: JSON.stringify(value),
	})
}

test('private compiler authenticates the exact Control request shape and returns full revision evidence', async () => {
	const h = await trustedCompilerFixture()
	try {
		const http = createTrustedCompilerHttp({ compiler: h.compiler, key })
		const { signal: _signal, ...input } = h.input
		const denied = await http.fetch(request(input, 'Bearer invalid'))
		expect(denied.status).toBe(403)
		const result = await http.fetch(request(input))
		expect(result.status).toBe(200)
		expect(z.unknown().parse(await result.json())).toEqual(await h.compiler.compileEvidence(h.input))
		expect(result.headers.get('cache-control')).toBe('no-store')
		for (const headers of [result.headers, denied.headers]) expect([...headers.values()].join(' ')).not.toContain(key)
	} finally {
		h.sqlite.close()
	}
})

test('caller actor, placement, credentials and files outside the allowlist are rejected at the HTTP boundary', async () => {
	const h = await trustedCompilerFixture()
	try {
		const http = createTrustedCompilerHttp({ compiler: h.compiler, key })
		const { signal: _signal, ...input } = h.input
		for (
			const extra of [{ actorId: 'forged' }, { projectId: h.project.id }, { operatorPolicy: {} }, { iamKey: key }, { integrations: [] }, {
				integrationSecrets: { FABRIKA_INTEGRATION_NOTIFY: key },
			}, {
				deployment: { provider: 'zerops' },
			}]
		) {
			expect((await http.fetch(request({ ...input, ...extra }))).status).toBe(400)
		}
		expect((await http.fetch(request({ ...input, modelFiles: [{ path: '.github/workflows/release.yml', content: '' }] }))).status).toBe(400)
		expect(
			(await http.fetch(
				new Request(`https://builder.internal${TRUSTED_COMPILER_PATH}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: '{invalid',
				}),
			)).status,
		).toBe(400)
	} finally {
		h.sqlite.close()
	}
})

test('integration publication wire carries only operator metadata and deterministic secret names', async () => {
	const h = await trustedIntegrationFixture()
	try {
		const http = createTrustedCompilerHttp({ compiler: h.compiler, key })
		const { signal: _signal, ...input } = h.input
		const first = await http.fetch(request(input))
		expect(first.status).toBe(200)
		const body = await first.text()
		expect(body).toContain('FABRIKA_INTEGRATION_NOTIFY')
		expect(body).not.toContain(key)
		const second = await http.fetch(request(input))
		expect(second.status).toBe(200)
		expect(await second.text()).toBe(body)
	} finally {
		h.sqlite.close()
	}
})

test('actual streamed UTF-8 bytes are capped at the private budget without trusting Content-Length', async () => {
	const h = await trustedCompilerFixture()
	try {
		const http = createTrustedCompilerHttp({ compiler: h.compiler, key })
		const bytes = new TextEncoder().encode('😀'.repeat(DELIVERY_COMPILER_MAX_REQUEST_BYTES / 4 + 1))
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes)
				controller.close()
			},
		})
		const response = await http.fetch(
			new Request(`https://builder.internal${TRUSTED_COMPILER_PATH}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
				body,
			}),
		)
		expect(response.status).toBe(413)
		expect(await response.text()).toBe('{"code":"too_large"}')
	} finally {
		h.sqlite.close()
	}
})

test('an accepted 64 KiB publication compiles through the actual private transport with trusted metadata overhead', async () => {
	const h = await trustedCompilerFixture()
	try {
		const files = h.revision.files.map(file => ({ ...file, content: '' }))
		const publication = {
			operationId: h.project.id,
			sourceBindingId: h.input.sourceBindingId,
			revisionId: h.input.revisionId,
			revisionDigest: h.input.revisionDigest,
			modelFiles: files,
			commitMessage: 'Publish',
		}
		let remaining = 65_520 - new TextEncoder().encode(JSON.stringify(publication)).byteLength
		for (const file of files) {
			const length = Math.min(remaining, 32_000)
			file.content = 'a'.repeat(length)
			remaining -= length
		}
		expect(remaining).toBe(0)
		publication.revisionDigest = revisionDigest(files, h.revision.plan, h.definition)
		h.sqlite.run('UPDATE builder_revisions SET document = ? WHERE id = ?', [
			JSON.stringify({ ...h.revision, files, digest: publication.revisionDigest }),
			h.revision.id,
		])
		expect((await h.store.revision(h.revision.id)).digest).toBe(publication.revisionDigest)
		expect(parseCreateDeliveryPublicationRequest(publication).modelFiles).toEqual(files)
		expect(new TextEncoder().encode(JSON.stringify(publication)).byteLength).toBe(65_520)
		const { signal: _signal, ...input } = h.input
		const privateRequest = { ...input, revisionDigest: publication.revisionDigest, modelFiles: files }
		expect(new TextEncoder().encode(JSON.stringify(privateRequest)).byteLength).toBeGreaterThan(65_536)
		const compile = spyOn(h.compiler, 'compileEvidence')
		try {
			const result = await createTrustedCompilerHttp({ compiler: h.compiler, key }).fetch(request(privateRequest))
			expect(result.status).toBe(200)
			expect(compile).toHaveBeenCalledTimes(1)
			const http = createTrustedCompilerHttp({ compiler: h.compiler, key })
			const client = new HttpDeliverySourceCompiler({
				endpoint: `https://builder.internal${TRUSTED_COMPILER_PATH}`,
				key,
				fetch: async (input, init) => http.fetch(new Request(input, init)),
			})
			const compiled = await client.compile({ ...privateRequest, signal: h.input.signal })
			expect(compiled.modelPaths).toEqual(h.revision.files.map(file => file.path).sort())
			expect(compiled.compiledFiles.length).toBeGreaterThan(0)
		} finally {
			compile.mockRestore()
		}
	} finally {
		h.sqlite.close()
	}
})

test('private composition and fault handling do not expose exceptions or secret values', async () => {
	expect((await createTrustedCompilerHttp().fetch(request({}))).status).toBe(503)
	const h = await trustedCompilerFixture()
	try {
		expect(() => createTrustedCompilerHttp({ compiler: h.compiler, key: 'short' })).toThrow('configuration')
		const failure = spyOn(h.compiler, 'compileEvidence').mockRejectedValue(new Error(`Database URL contains ${key}`, { cause: key }))
		try {
			const { signal: _signal, ...input } = h.input
			const result = await createTrustedCompilerHttp({ compiler: h.compiler, key }).fetch(request(input))
			expect(result.status).toBe(503)
			expect(await result.text()).toBe('{"code":"unavailable"}')
		} finally {
			failure.mockRestore()
		}
	} finally {
		h.sqlite.close()
	}
})

test('request cancellation interrupts a stalled body read and does not begin compilation', async () => {
	const h = await trustedCompilerFixture()
	try {
		const compile = spyOn(h.compiler, 'compileEvidence')
		const controller = new AbortController()
		const body = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise(() => {})
			},
		})
		const result = createTrustedCompilerHttp({ compiler: h.compiler, key }).fetch(
			new Request(`https://builder.internal${TRUSTED_COMPILER_PATH}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
				signal: controller.signal,
				body,
			}),
		)
		controller.abort()
		expect((await result).status).toBe(503)
		expect(compile).not.toHaveBeenCalled()
		compile.mockRestore()
	} finally {
		h.sqlite.close()
	}
})
