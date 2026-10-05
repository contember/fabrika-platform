import { deliveryModelRevisionSha256, type DeliverySourceFileDto } from '@fabrika/control-contract'
import { dataDefinitionSchema } from '@fabrika/data-contract'
import { canonicalJson } from '@fabrika/data-core'
import { expect, test } from 'bun:test'
import { HttpDeliverySourceCompiler } from '../node/delivery-compiler'

const plan = { summary: 'Application', decisions: ['Use a native runtime'], acceptance: ['Responds to requests'] }
const files: DeliverySourceFileDto[] = [{ path: 'src/app.ts', content: 'export default 1\n' }, {
	path: '.fabrika/intent/brief.md',
	content: 'Trusted brief\n',
}]

async function revisionDigest() {
	const bytes = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(JSON.stringify({ files: [...files].sort((a, b) => a.path.localeCompare(b.path)), plan })),
	)
	return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function fixture() {
	const digest = await revisionDigest()
	const input = {
		sourceBindingId: 'binding',
		source: { provider: 'cloudflare', installationId: 123, owner: 'acme', repository: 'app', ref: 'refs/heads/proposal', baseRef: 'refs/heads/main' },
		registration: { appId: 'app', env: 'stage', provider: 'cloudflare', sha256: 'a'.repeat(64) },
		revisionId: 'revision',
		revisionDigest: digest,
		modelFiles: [{ path: 'src/app.ts', content: 'export default 1\n' }],
		signal: new AbortController().signal,
	}
	const response = {
		revision: { id: 'revision', digest, files, plan },
		modelPaths: ['src/app.ts'],
		compiledFiles: [{ path: 'package.json', content: '{"private":true}\n' }],
	}
	return { input: { ...input, source: { ...input.source, provider: 'cloudflare' } }, response }
}

test('private compiler validates the full authoritative plan/files digest and exact model subset before returning source output', async () => {
	const { input, response } = await fixture()
	const compiler = new HttpDeliverySourceCompiler({
		endpoint: 'http://builder.internal/private/delivery/compile',
		key: 'k'.repeat(32),
		fetch: async (url, options) => {
			expect(url).toBe('http://builder.internal/private/delivery/compile')
			expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${'k'.repeat(32)}`)
			expect(options?.redirect).toBe('error')
			return Response.json(response)
		},
	})
	const output = await compiler.compile({ ...input, source: { ...input.source, provider: 'cloudflare' } })
	expect(output).toEqual({ modelPaths: response.modelPaths, compiledFiles: response.compiledFiles })
})

test('model-only hashes, altered authoritative plan or readonly files, and substituted model content are refused', async () => {
	const { input, response } = await fixture()
	for (
		const corrupted of [
			{ ...response, revision: { ...response.revision, digest: await deliveryModelRevisionSha256(input.modelFiles) } },
			{ ...response, revision: { ...response.revision, plan: { ...plan, summary: 'Changed plan' } } },
			{ ...response, revision: { ...response.revision, files: [files[0], { path: '.fabrika/intent/brief.md', content: 'Changed readonly file' }] } },
		]
	) {
		const compiler = new HttpDeliverySourceCompiler({
			endpoint: 'http://builder.internal/compile',
			key: 'k'.repeat(32),
			fetch: async () => Response.json(corrupted),
		})
		await expect(compiler.compile({ ...input, source: { ...input.source, provider: 'cloudflare' } })).rejects.toMatchObject({ httpStatus: 409 })
	}
	const compiler = new HttpDeliverySourceCompiler({
		endpoint: 'http://builder.internal/compile',
		key: 'k'.repeat(32),
		fetch: async () => Response.json(response),
	})
	await expect(
		compiler.compile({ ...input, source: { ...input.source, provider: 'cloudflare' }, modelFiles: [{ path: 'src/app.ts', content: 'substituted' }] }),
	)
		.rejects.toMatchObject({ httpStatus: 409 })
})

test('loopback compiler evidence includes the complete typed definition and its canonical hash independent of object key order', async () => {
	const definition = dataDefinitionSchema.parse({
		formatVersion: 1,
		schemaRevisionId: '00000000-0000-4000-8000-000000000001',
		kernelVersion: 1,
		entities: [],
		relations: [],
		actions: [],
		workflows: [],
	})
	const bytes = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(JSON.stringify({
			files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
			plan,
			definition: canonicalJson(definition),
		})),
	)
	const digest = [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
	const f = await fixture()
	let altered = false
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: () =>
			Response.json({
				...f.response,
				revision: {
					...f.response.revision,
					digest,
					definition: {
						workflows: [],
						actions: [],
						relations: [],
						entities: [],
						kernelVersion: 1,
						schemaRevisionId: altered ? '00000000-0000-4000-8000-000000000002' : definition.schemaRevisionId,
						formatVersion: 1,
					},
				},
			}),
	})
	try {
		const compiler = new HttpDeliverySourceCompiler({ endpoint: `${server.url.origin}/private/compile`, key: 'k'.repeat(32) })
		const input = { ...f.input, source: { ...f.input.source, provider: 'cloudflare' }, revisionDigest: digest } satisfies Parameters<
			typeof compiler.compile
		>[0]
		expect(await compiler.compile(input)).toEqual({ modelPaths: f.response.modelPaths, compiledFiles: f.response.compiledFiles })
		altered = true
		await expect(compiler.compile(input)).rejects.toMatchObject({ httpStatus: 409 })
	} finally {
		await server.stop(true)
	}
})
