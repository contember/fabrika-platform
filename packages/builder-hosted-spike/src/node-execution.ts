import type { SqlDatabase } from '@fabrika/platform'
import type { PostgresMigrationPlan } from '@fabrika/platform-node'
import type { ExecutionProvider, ProviderEnvelope } from '@fabrika/provider-contract'
import { createDockerExecutionProvider, dockerExecutionPostgresMigrationPlan } from '@fabrika/provider-execution-docker'
import {
	createSwarmVmExecutionProvider,
	SwarmClient,
	type SwarmClientOptions,
	swarmVmExecutionMigrationPlan,
} from '@fabrika/provider-execution-swarmvm'
import type { NodeExecutionConfiguration } from './node-execution-config'

export interface NodeExecution {
	readonly provider: NodeExecutionConfiguration['provider']
	readonly installationId: string
	readonly runtime: ExecutionProvider
	readonly target: ProviderEnvelope
	readonly migrationPlan: Readonly<PostgresMigrationPlan>
}

export interface NodeExecutionOptions {
	readonly database: SqlDatabase
	readonly configuration: NodeExecutionConfiguration
	readonly swarmFetch?: SwarmClientOptions['fetch']
}

function freezeExecution(execution: NodeExecution): NodeExecution {
	Object.freeze(execution.runtime)
	Object.freeze(execution.target.payload)
	Object.freeze(execution.target)
	for (const bundle of execution.migrationPlan.bundles) {
		for (const migration of bundle.migrations) Object.freeze(migration)
		Object.freeze(bundle.migrations)
		Object.freeze(bundle)
	}
	Object.freeze(execution.migrationPlan.bundles)
	Object.freeze(execution.migrationPlan)
	return Object.freeze(execution)
}

export async function createNodeExecution(options: NodeExecutionOptions): Promise<NodeExecution> {
	try {
		const { configuration, database } = options
		if (configuration.provider === 'docker-execution') {
			const provider = createDockerExecutionProvider({ database, config: configuration.config })
			return freezeExecution({
				provider: provider.id,
				installationId: configuration.config.installationId,
				runtime: provider.runtime,
				target: provider.encodeTarget({ operatorPresetReference: configuration.config.operatorPresetReference }),
				migrationPlan: dockerExecutionPostgresMigrationPlan(),
			})
		}
		const config = configuration.config
		const client = new SwarmClient({
			baseOrigin: config.apiOrigin,
			apiToken: config.apiToken,
			fetch: options.swarmFetch ?? ((url, init) => fetch(url, init)),
			deadlineMs: 600000,
			maxBodyBytes: 65536,
			maxLineBytes: 65536,
		})
		const provider = await createSwarmVmExecutionProvider({ database, config, client })
		return freezeExecution({
			provider: provider.id,
			installationId: config.installationId,
			runtime: provider.runtime,
			target: provider.encodeTarget({ poolBindingReference: config.poolBindingReference }),
			migrationPlan: swarmVmExecutionMigrationPlan(),
		})
	} catch {
		throw new Error('Node execution startup failed')
	}
}
