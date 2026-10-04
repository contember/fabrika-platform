import { expect, test } from 'bun:test'
import { approvedRecipe, checkInput, providerConfig } from '../../broker/fixtures'
import {
	beginRequest,
	brokerCommand,
	checkSchema,
	decodeChunk,
	hash,
	parse,
	sourceChunks,
	swarmVmConfigSchema,
	TRANSPORT_BYTES,
	validateReceipt,
} from '../broker-protocol'
import { decodeBase64 } from '../encoding'

test('UTF-8 source above the transport limit reconstructs from bounded, independently hashed chunks', () => {
	const input = checkInput()
	input.files[0] = { path: 'src/app.ts', content: '// č\n'.repeat(24000) }
	const check = parse(checkSchema, input)
	const begin = beginRequest(crypto.randomUUID(), 'a'.repeat(64), check)
	const chunks = sourceChunks(begin, check)
	let reconstructed = ''
	for (const request of chunks) {
		expect(request.action).toBe('putchunk')
		if (request.action !== 'putchunk') throw new Error('Expected chunk')
		const command = brokerCommand(providerConfig.brokerPath, request)
		expect(new TextEncoder().encode(JSON.stringify({ command, timeoutSeconds: 600 })).length).toBeLessThan(TRANSPORT_BYTES)
		const bytes = decodeChunk(request.data)
		expect(hash(bytes)).toBe(request.chunkDigest)
		if (request.fileIndex === 0) reconstructed += new TextDecoder().decode(bytes)
	}
	expect(reconstructed).toBe(input.files[0]?.content)
	expect(chunks.length).toBeGreaterThan(10)
})

test('known paths, total byte limit, duplicate paths, lone surrogates, and canonical base64 fail closed', () => {
	const input = checkInput()
	for (const content of ['\ud800', '\0', 'a'.repeat(256001)]) {
		expect(checkSchema.safeParse({ ...input, files: [{ path: 'src/app.ts', content }, ...input.files.slice(1)] }).success).toBe(false)
	}
	for (const path of ['../app.ts', '/src/app.ts', 'src/other.ts', 'src\\app.ts']) {
		expect(checkSchema.safeParse({ ...input, files: [{ path, content: '' }, ...input.files.slice(1)] }).success).toBe(false)
	}
	expect(checkSchema.safeParse({ ...input, files: [input.files[1], ...input.files.slice(1)] }).success).toBe(false)
	expect(() => decodeChunk('AB==')).toThrow()
	expect(() => decodeChunk('AA==\n')).toThrow()
})

test('attestation is bound to each exact fragment, broker binary, image, and immutable input', () => {
	const config = parse(swarmVmConfigSchema, providerConfig)
	const request = beginRequest(crypto.randomUUID(), 'a'.repeat(64), checkInput())
	const literal = {
		jobId: request.jobId,
		sourceId: request.sourceId,
		inputHash: request.inputHash,
		sourceDigest: request.sourceDigest,
		recipeDigest: request.recipeDigest,
		protocol: 1,
		action: 'begin',
		requestDigest: hash(JSON.stringify(request)),
		brokerSha256: providerConfig.brokerSha256,
		image: approvedRecipe.image,
		uid: 2023,
		platformCredentialsAbsent: true,
		state: 'ready',
		workloadClosed: true,
		exitCode: null,
		artifact: null,
		data: null,
		offset: null,
	}
	expect(validateReceipt(literal, request, config).state).toBe('ready')
	for (
		const mutation of [
			{ brokerSha256: 'c'.repeat(64) },
			{ image: approvedRecipe.image.replace('e105', 'a105') },
			{ uid: 0 },
			{ platformCredentialsAbsent: false },
			{ requestDigest: 'c'.repeat(64) },
			{ inputHash: 'c'.repeat(64) },
			{ sourceDigest: 'c'.repeat(64) },
			{ workloadClosed: false },
			{ exitCode: 0 },
			{ data: 'AA==' },
			{ sourceId: crypto.randomUUID() },
			{ action: 'run' },
			{ rawLog: 'private-token' },
		]
	) expect(() => validateReceipt({ ...literal, ...mutation }, request, config)).toThrow()
	const command = brokerCommand(providerConfig.brokerPath, request)
	expect(command[0]).toBe('/opt/fabrika/swarmvm-broker')
	const payload = command[1]
	if (!payload) throw new Error('Missing payload')
	expect(JSON.parse(new TextDecoder().decode(decodeBase64(payload)))).toEqual(request)
})
