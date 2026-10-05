import type { ProviderEnvelope } from '@fabrika/provider-contract'
import { expect, test } from 'bun:test'
import { providerConfig } from '../../provider-execution-swarmvm/broker/fixtures'
import { parseNodeExecutionConfiguration } from './node-execution-config'
import { CHECK_RECIPE, RECIPE_DIGEST } from './persistence/contracts'

const target: ProviderEnvelope = {
	provider: 'swarmvm-execution',
	version: 1,
	payload: { poolBindingReference: providerConfig.poolBindingReference },
}
const scope = { installationId: providerConfig.installationId, targets: [target] }
const selection = () => ({
	provider: 'swarmvm-execution',
	config: { ...providerConfig, encryptionKey: new Uint8Array(providerConfig.encryptionKey), recipe: { ...CHECK_RECIPE }, recipeDigest: RECIPE_DIGEST },
})

function invalid(value: unknown, startupScope = scope): void {
	try {
		parseNodeExecutionConfiguration(value, startupScope)
	} catch (error) {
		expect(error).toBeInstanceOf(Error)
		if (!(error instanceof Error)) throw new Error('Expected a sanitized startup error')
		expect(error.message).toBe('Node execution startup configuration is invalid')
		expect(error.cause).toBeUndefined()
		expect(error.stack).not.toContain(providerConfig.apiToken)
		expect(JSON.stringify(error)).not.toContain('PRIVATE_')
		return
	}
	throw new Error('Expected startup rejection')
}

test('explicit Swarm startup needs no Docker fields and owns a frozen configuration snapshot', () => {
	const raw = selection()
	const parsed = parseNodeExecutionConfiguration(raw, scope)
	expect(parsed.provider).toBe('swarmvm-execution')
	if (parsed.provider !== 'swarmvm-execution') throw new Error('Wrong branch')
	expect(Object.isFrozen(parsed)).toBe(true)
	expect(Object.isFrozen(parsed.config)).toBe(true)
	expect(Object.isFrozen(parsed.config.recipe)).toBe(true)
	expect('dockerHost' in parsed.config).toBe(false)
	expect(parsed.config.recipeDigest).toBe(RECIPE_DIGEST)
	expect(JSON.stringify(parsed.config.recipe)).toBe(JSON.stringify(CHECK_RECIPE))
	raw.config.recipe.image = 'changed'
	raw.config.apiToken = 'changed'
	raw.config.encryptionKey.fill(17)
	expect(parsed.config.recipe.image).toBe(CHECK_RECIPE.image)
	expect(parsed.config.apiToken).toBe(providerConfig.apiToken)
	expect(parsed.config.encryptionKey).toEqual(new Uint8Array(32))
})

test('startup rejects foreign installation, any foreign binding target, provider version, and target credentials', () => {
	invalid(selection(), { ...scope, installationId: crypto.randomUUID() })
	const changedTargets: ProviderEnvelope[] = [
		{ ...target, provider: 'docker-execution' },
		{ ...target, version: 2 },
		{ ...target, payload: { poolBindingReference: crypto.randomUUID() } },
		{ ...target, payload: { poolBindingReference: providerConfig.poolBindingReference, apiToken: providerConfig.apiToken } },
		{ ...target, payload: { poolBindingReference: providerConfig.poolBindingReference, encryptionKey: 'PRIVATE_KEY' } },
	]
	for (const changed of changedTargets) invalid(selection(), { ...scope, targets: [target, changed] })
})

test('startup validates approved recipe bytes and all private Swarm operator coordinates without diagnostic leaks', () => {
	const { format, ...fields } = CHECK_RECIPE
	for (
		const patch of [
			{ installationId: 'invalid' },
			{ poolBindingReference: 'invalid' },
			{ recipeDigest: 'a'.repeat(64) },
			{ recipe: { ...CHECK_RECIPE, network: 'host' } },
			{ recipe: { ...CHECK_RECIPE, image: CHECK_RECIPE.image.replace('5acc', 'aacc') } },
			{ recipe: { format, ...fields } },
			{ brokerPath: '/workspace/source/broker' },
			{ brokerSha256: 'PRIVATE_INVALID_HASH' },
			{ brokerProtocol: 2 },
			{ apiOrigin: 'https://private-api.test/path' },
			{ apiOrigin: 'https://user:PRIVATE_PASSWORD@private-api.test' },
			{ apiToken: '' },
			{ apiToken: 'PRIVATE_TOKEN\n' },
			{ encryptionKey: new Uint8Array(31) },
			{ encryptionKey: 'PRIVATE_KEY' },
			{ dockerHost: 'unix:///var/run/docker.sock' },
		]
	) invalid({ ...selection(), config: { ...selection().config, ...patch } })
	invalid({ ...selection(), provider: 'arbitrary-runtime' })
	invalid({ ...selection(), provider: undefined })
	invalid({ ...selection(), apiToken: providerConfig.apiToken })
})

test('the default selection parses the existing local Docker configuration and target contract', () => {
	const operatorPresetReference = crypto.randomUUID()
	const parsed = parseNodeExecutionConfiguration({
		config: {
			installationId: scope.installationId,
			operatorPresetReference,
			dataRoot: '/workspace/checks',
			hostDataRoot: '/host/checks',
			dockerHost: 'unix:///var/run/docker.sock',
			uid: 1000,
			gid: 1000,
			recipe: CHECK_RECIPE,
			recipeDigest: RECIPE_DIGEST,
		},
	}, { installationId: scope.installationId, targets: [{ provider: 'docker-execution', version: 1, payload: { operatorPresetReference } }] })
	expect(parsed.provider).toBe('docker-execution')
	if (parsed.provider !== 'docker-execution') throw new Error('Wrong branch')
	expect(parsed.config.operatorPresetReference).toBe(operatorPresetReference)
	expect(parsed.config.path).toBe('/usr/bin:/bin')
})
