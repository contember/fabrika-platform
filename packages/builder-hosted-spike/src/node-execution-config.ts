import type { ProviderEnvelope } from '@fabrika/provider-contract'
import { type DockerExecutionConfig, dockerExecutionConfigSchema, dockerExecutionTargetSchema } from '@fabrika/provider-execution-docker'
import { SWARM_VM_PROVIDER_ID, type SwarmVmConfig, swarmVmConfigSchema, swarmVmTargetSchema } from '@fabrika/provider-execution-swarmvm'
import { z } from 'zod'
import { CHECK_RECIPE, providerEnvelopeSchema, RECIPE_DIGEST } from './persistence/contracts'

export type NodeExecutionConfiguration =
	| { readonly provider: 'docker-execution'; readonly config: Readonly<DockerExecutionConfig> }
	| { readonly provider: 'swarmvm-execution'; readonly config: Readonly<SwarmVmConfig> }

export interface NodeExecutionStartupScope {
	readonly installationId: string
	readonly targets: readonly ProviderEnvelope[]
}

const selectionSchema = z.strictObject({
	provider: z.enum(['docker-execution', SWARM_VM_PROVIDER_ID]).default('docker-execution'),
	config: z.unknown(),
})
const scopeSchema = z.strictObject({
	installationId: z.uuid(),
	targets: z.array(providerEnvelopeSchema).max(100),
})
const dockerStartupSchema = dockerExecutionConfigSchema.extend({ recipe: z.json() })
const swarmStartupSchema = swarmVmConfigSchema.extend({ recipe: z.json() })

function assertRecipe(config: { readonly recipe: unknown; readonly recipeDigest: string }): void {
	// Validate the original JSON identity before the provider schema normalizes recipe field order.
	if (config.recipeDigest !== RECIPE_DIGEST || JSON.stringify(config.recipe) !== JSON.stringify(CHECK_RECIPE)) throw new Error('Invalid recipe')
}

export function parseNodeExecutionConfiguration(value: unknown, startupScope: NodeExecutionStartupScope): NodeExecutionConfiguration {
	try {
		const selection = selectionSchema.parse(value)
		const scope = scopeSchema.parse(startupScope)
		if (selection.provider === 'docker-execution') {
			const snapshot = dockerStartupSchema.parse(selection.config)
			assertRecipe(snapshot)
			const config = dockerExecutionConfigSchema.parse(snapshot)
			if (config.installationId !== scope.installationId) throw new Error('Invalid installation')
			for (const target of scope.targets) {
				if (target.provider !== selection.provider || target.version !== 1) throw new Error('Invalid target')
				if (dockerExecutionTargetSchema.parse(target.payload).operatorPresetReference !== config.operatorPresetReference) {
					throw new Error('Invalid target')
				}
			}
			Object.freeze(config.recipe)
			return Object.freeze({ provider: selection.provider, config: Object.freeze(config) })
		}
		const snapshot = swarmStartupSchema.parse(selection.config)
		assertRecipe(snapshot)
		const config = swarmVmConfigSchema.parse(snapshot)
		if (config.installationId !== scope.installationId) throw new Error('Invalid installation')
		for (const target of scope.targets) {
			if (target.provider !== selection.provider || target.version !== 1) throw new Error('Invalid target')
			if (swarmVmTargetSchema.parse(target.payload).poolBindingReference !== config.poolBindingReference) throw new Error('Invalid target')
		}
		Object.freeze(config.recipe)
		return Object.freeze({ provider: selection.provider, config: Object.freeze(config) })
	} catch {
		throw new Error('Node execution startup configuration is invalid')
	}
}
