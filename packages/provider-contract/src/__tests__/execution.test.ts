import { describe, expect, test } from 'bun:test'
import {
	createExecutionProvider,
	type ExecutionAccess,
	type ExecutionArtifact,
	type ExecutionAttempt,
	ExecutionContractError,
	type ExecutionFailure,
	type ExecutionHandle,
	type ExecutionInput,
	type ExecutionInventoryScope,
	type ExecutionObservation,
	type ExecutionProvider,
	type ExecutionProviderDefinition,
	type JsonValue,
	type ProviderCodec,
} from '..'

interface HarborTarget {
	region: string
}

interface HarborHandle {
	custody: string
}

const stringProperty = (value: JsonValue, property: string): string => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error('expected an object')
	}
	const result = value[property]
	if (typeof result !== 'string') {
		throw new Error('expected a string')
	}
	return result
}

const attempt: ExecutionAttempt = {
	installationId: 'installation-1',
	operationId: 'operation-1',
	attemptId: 'attempt-1',
	projectId: 'project-1',
	revisionId: 'revision-1',
	revisionDigest: 'revision-digest',
	holder: 'holder-1',
	fence: 4,
}

const artifact: ExecutionArtifact = {
	digest: 'artifact-digest',
	revisionDigest: attempt.revisionDigest,
	recipeDigest: 'recipe-digest',
	executionProvider: 'harbor',
	format: 'harbor.custom-image.v8',
	bytes: 3,
}

const observation: ExecutionObservation = {
	state: 'succeeded',
	health: 'healthy',
	artifact,
	failure: null,
}

const content = new Uint8Array([1, 2, 3])
const signal = new AbortController().signal
const access: ExecutionAccess = {
	signal,
	assertCurrent: async () => {
		throw new Error('the adapter owns orchestration admission')
	},
}
const request = new Request('https://preview.example.test/path')
const response = new Response('preview')
const checkInput: ExecutionInput = {
	kind: 'check',
	recipe: {
		format: 5,
		image: 'harbor.example.test/check@sha256:fixed',
		command: 'check',
		network: 'none',
		uidContract: 'non-root',
		memory: '128m',
		cpus: '0.5',
		pids: 32,
	},
	recipeDigest: artifact.recipeDigest,
	files: [{ path: 'src/index.ts', content: 'export const value = 1' }],
	timeoutMs: 1_000,
}

const fixture = (overrides: Partial<ExecutionProviderDefinition<'harbor', HarborTarget, HarborHandle>> = {}) => {
	const effects: string[] = []
	const targetDecodes: JsonValue[] = []
	const handleDecodes: JsonValue[] = []
	const preparations: { attempt: ExecutionAttempt; target: HarborTarget }[] = []
	const dispatches: { input: ExecutionInput; access: ExecutionAccess }[] = []
	const accesses: ExecutionAccess[] = []
	const signals: AbortSignal[] = []
	const requests: Request[] = []
	const scopes: ExecutionInventoryScope[] = []
	const module = createExecutionProvider({
		id: 'harbor',
		target: {
			version: 3,
			encode: (target: HarborTarget) => ({ region: target.region }),
			decode: (payload: JsonValue) => {
				targetDecodes.push(payload)
				return { region: stringProperty(payload, 'region') }
			},
		},
		handle: {
			version: 7,
			encode: (handle: HarborHandle) => ({ custody: handle.custody }),
			decode: (payload: JsonValue) => {
				handleDecodes.push(payload)
				return { custody: stringProperty(payload, 'custody') }
			},
		},
		prepare: async (input) => {
			effects.push('prepare')
			preparations.push(input)
			return { custody: 'custody-1' }
		},
		dispatch: async (handle, input, currentAccess) => {
			effects.push(`dispatch:${handle.custody}`)
			dispatches.push({ input, access: currentAccess })
		},
		inspect: async (handle, currentSignal) => {
			effects.push(`inspect:${handle.custody}`)
			signals.push(currentSignal)
			return observation
		},
		readArtifact: async (handle, currentSignal) => {
			effects.push(`readArtifact:${handle.custody}`)
			signals.push(currentSignal)
			return content
		},
		renew: async (handle, currentAccess) => {
			effects.push(`renew:${handle.custody}`)
			accesses.push(currentAccess)
			return 'not-required'
		},
		stop: async (handle, currentAccess) => {
			effects.push(`stop:${handle.custody}`)
			accesses.push(currentAccess)
			return 'unknown'
		},
		forward: async (handle, currentRequest, currentSignal) => {
			effects.push(`forward:${handle.custody}`)
			requests.push(currentRequest)
			signals.push(currentSignal)
			return response
		},
		inventory: async (scope, currentSignal) => {
			effects.push('inventory')
			scopes.push(scope)
			signals.push(currentSignal)
			return { items: [{ handle: { custody: 'custody-1' }, attempt, observation }], next: 'cursor-2' }
		},
		...overrides,
	})
	return { module, effects, targetDecodes, handleDecodes, preparations, dispatches, accesses, signals, requests, scopes }
}

const handleCalls = (runtime: ExecutionProvider) => [
	{ name: 'dispatch', invoke: async (handle: ExecutionHandle) => await runtime.dispatch(handle, checkInput, access) },
	{
		name: 'inspect',
		invoke: async (handle: ExecutionHandle) => {
			await runtime.inspect(handle, signal)
		},
	},
	{
		name: 'readArtifact',
		invoke: async (handle: ExecutionHandle) => {
			await runtime.readArtifact(handle, signal)
		},
	},
	{
		name: 'renew',
		invoke: async (handle: ExecutionHandle) => {
			await runtime.renew(handle, access)
		},
	},
	{
		name: 'stop',
		invoke: async (handle: ExecutionHandle) => {
			await runtime.stop(handle, access)
		},
	},
	{
		name: 'forward',
		invoke: async (handle: ExecutionHandle) => {
			await runtime.forward(handle, request, signal)
		},
	},
]

const expectRefusal = async (pending: Promise<void>, category: ExecutionFailure['category']): Promise<ExecutionContractError> => {
	try {
		await pending
	} catch (error) {
		expect(error).toBeInstanceOf(ExecutionContractError)
		if (!(error instanceof ExecutionContractError)) {
			throw error
		}
		expect(error.category).toBe(category)
		expect(error.message).toBe('Execution contract rejected the operation')
		expect(error.cause).toBeUndefined()
		return error
	}
	throw new Error('expected a contract refusal')
}

describe('createExecutionProvider', () => {
	test('supports a third provider and open artifact formats without a registry', async () => {
		const setup = fixture()
		const target = setup.module.encodeTarget({ region: 'eu-west' })
		const handle = await setup.module.runtime.prepare({ attempt, target })
		const previewInput: ExecutionInput = {
			kind: 'preview',
			artifact,
			content,
			placement: { provider: 'independent-placement', version: 12, payload: { network: 'isolated' } },
			dataAllocationId: 'revision-data-1',
		}
		await setup.module.runtime.dispatch(handle, checkInput, access)
		await setup.module.runtime.dispatch(handle, previewInput, access)
		expect(await setup.module.runtime.inspect(handle, signal)).toBe(observation)
		expect(await setup.module.runtime.readArtifact(handle, signal)).toBe(content)
		expect(await setup.module.runtime.renew(handle, access)).toBe('not-required')
		expect(await setup.module.runtime.stop(handle, access)).toBe('unknown')
		expect(await setup.module.runtime.forward(handle, request, signal)).toBe(response)

		expect(setup.module.id).toBe('harbor')
		expect(setup.module.runtime.id).toBe('harbor')
		expect(target).toEqual({ provider: 'harbor', version: 3, payload: { region: 'eu-west' } })
		expect(handle).toEqual({ provider: 'harbor', version: 7, payload: { custody: 'custody-1' } })
		expect(setup.preparations).toEqual([{ attempt, target: { region: 'eu-west' } }])
		expect(setup.preparations[0]?.attempt).toBe(attempt)
		expect(setup.dispatches[0]?.input).toBe(checkInput)
		expect(setup.dispatches[1]?.input).toBe(previewInput)
		expect(setup.dispatches.map((entry) => entry.access)).toEqual([access, access])
		expect(setup.accesses).toEqual([access, access])
		expect(setup.signals).toEqual([signal, signal, signal])
		expect(setup.requests).toEqual([request])
		expect(setup.effects).toEqual([
			'prepare',
			'dispatch:custody-1',
			'dispatch:custody-1',
			'inspect:custody-1',
			'readArtifact:custody-1',
			'renew:custody-1',
			'stop:custody-1',
			'forward:custody-1',
		])
	})

	test('inventory preserves ownership scope and pagination and produces reusable opaque handles', async () => {
		const setup = fixture()
		const scope: ExecutionInventoryScope = { installationId: attempt.installationId, after: 'cursor-1', limit: 2 }
		const inventory = await setup.module.runtime.inventory(scope, signal)
		expect(setup.scopes[0]).toBe(scope)
		expect(setup.signals[0]).toBe(signal)
		expect(inventory).toEqual({
			items: [{ handle: { provider: 'harbor', version: 7, payload: { custody: 'custody-1' } }, attempt, observation }],
			next: 'cursor-2',
		})
		const item = inventory.items[0]
		if (item === undefined) {
			throw new Error('expected an inventory item')
		}
		expect(item.attempt).toBe(attempt)
		expect(item.observation).toBe(observation)
		expect(await setup.module.runtime.inspect(item.handle, signal)).toBe(observation)
	})

	const refusals: { name: string; handle: ExecutionHandle; category: ExecutionFailure['category']; decoded: boolean }[] = [
		{ name: 'provider', handle: { provider: 'secret-provider', version: 7, payload: null }, category: 'incompatible', decoded: false },
		{ name: 'version', handle: { provider: 'harbor', version: 6, payload: null }, category: 'incompatible', decoded: false },
		{ name: 'payload', handle: { provider: 'harbor', version: 7, payload: { custody: 17 } }, category: 'invalid-input', decoded: true },
	]

	for (const refusal of refusals) {
		for (const method of handleCalls(fixture().module.runtime)) {
			test(`${method.name} refuses a ${refusal.name} mismatch before adapter effects`, async () => {
				const setup = fixture()
				const call = handleCalls(setup.module.runtime).find((entry) => entry.name === method.name)
				if (call === undefined) {
					throw new Error('expected a handle method')
				}
				await expectRefusal(call.invoke(refusal.handle), refusal.category)
				expect(setup.effects).toEqual([])
				expect(setup.handleDecodes).toEqual(refusal.decoded ? [refusal.handle.payload] : [])
			})
		}
	}

	test('prepare refuses target provider, version, and payload mismatches before adapter effects', async () => {
		const targets = [
			{ target: { provider: 'secret-provider', version: 3, payload: null }, category: 'incompatible', decoded: false },
			{ target: { provider: 'harbor', version: 2, payload: null }, category: 'incompatible', decoded: false },
			{ target: { provider: 'harbor', version: 3, payload: null }, category: 'invalid-input', decoded: true },
		] satisfies { target: ExecutionHandle; category: ExecutionFailure['category']; decoded: boolean }[]
		for (const refusal of targets) {
			const setup = fixture()
			await expectRefusal(
				(async () => {
					await setup.module.runtime.prepare({ attempt, target: refusal.target })
				})(),
				refusal.category,
			)
			expect(setup.effects).toEqual([])
			expect(setup.targetDecodes).toEqual(refusal.decoded ? [null] : [])
		}
	})

	test('sanitizes secret-bearing codec errors for both targets and handles', async () => {
		const secret = 'https://token-secret@upstream.example.test/private'
		const targetCodec: ProviderCodec<HarborTarget> = {
			version: 3,
			encode: (target) => ({ region: target.region }),
			decode: () => {
				throw new Error(secret)
			},
		}
		const handleCodec: ProviderCodec<HarborHandle> = {
			version: 7,
			encode: (handle) => ({ custody: handle.custody }),
			decode: () => {
				throw secret
			},
		}
		const setup = fixture({ target: targetCodec, handle: handleCodec })
		const errors = [
			await expectRefusal(
				(async () => {
					await setup.module.runtime.prepare({ attempt, target: setup.module.encodeTarget({ region: secret }) })
				})(),
				'invalid-input',
			),
		]
		for (const call of handleCalls(setup.module.runtime)) {
			errors.push(await expectRefusal(call.invoke({ provider: 'harbor', version: 7, payload: secret }), 'invalid-input'))
		}
		for (const error of errors) {
			expect(String(error)).not.toContain(secret)
			expect(JSON.stringify(error)).not.toContain(secret)
		}
		expect(setup.effects).toEqual([])
	})

	test('preserves only the category of contaminated target and handle contract errors', async () => {
		const secret = 'https://token-secret@upstream.example.test/private'
		const refusal = new ExecutionContractError('ownership-mismatch')
		refusal.message = secret
		refusal.name = secret
		refusal.stack = secret
		refusal.cause = { credentials: secret }
		Object.assign(refusal, { credentials: secret })
		const setup = fixture({
			target: {
				version: 3,
				encode: (target) => ({ region: target.region }),
				decode: () => {
					throw refusal
				},
			},
			handle: {
				version: 7,
				encode: (handle) => ({ custody: handle.custody }),
				decode: () => {
					throw refusal
				},
			},
		})
		const errors = [
			await expectRefusal(
				(async () => {
					await setup.module.runtime.prepare({ attempt, target: setup.module.encodeTarget({ region: 'eu-west' }) })
				})(),
				'ownership-mismatch',
			),
		]
		for (const call of handleCalls(setup.module.runtime)) {
			errors.push(await expectRefusal(call.invoke({ provider: 'harbor', version: 7, payload: null }), 'ownership-mismatch'))
		}
		for (const error of errors) {
			expect(error).not.toBe(refusal)
			expect(error.name).toBe('ExecutionContractError')
			expect(error.stack).not.toContain(secret)
			expect(error).not.toHaveProperty('credentials')
			expect(String(error)).not.toContain(secret)
			expect(JSON.stringify(error)).not.toContain(secret)
		}
		expect(setup.effects).toEqual([])
	})

	test.each(['unrecognized', 'throwing-accessor'])('sanitizes a %s contract-error category', async (mode) => {
		const secret = 'category-secret'
		const refusal = new ExecutionContractError('ownership-mismatch')
		if (mode === 'unrecognized') {
			Object.defineProperty(refusal, 'category', { value: secret })
		} else {
			Object.defineProperty(refusal, 'category', {
				get: () => {
					throw new Error(secret)
				},
			})
		}
		const setup = fixture({
			target: {
				version: 3,
				encode: (target) => ({ region: target.region }),
				decode: () => {
					throw refusal
				},
			},
			handle: {
				version: 7,
				encode: (handle) => ({ custody: handle.custody }),
				decode: () => {
					throw refusal
				},
			},
		})
		const errors = [
			await expectRefusal(
				(async () => {
					await setup.module.runtime.prepare({ attempt, target: setup.module.encodeTarget({ region: 'eu-west' }) })
				})(),
				'invalid-input',
			),
		]
		for (const call of handleCalls(setup.module.runtime)) {
			errors.push(await expectRefusal(call.invoke({ provider: 'harbor', version: 7, payload: null }), 'invalid-input'))
		}
		for (const error of errors) {
			expect(error).not.toBe(refusal)
			expect(String(error)).not.toContain(secret)
			expect(JSON.stringify(error)).not.toContain(secret)
		}
		expect(setup.effects).toEqual([])
	})
})
