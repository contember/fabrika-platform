import type { SourceGitHubConnection } from './github-connection'
import { mintSourceBuilderRepositoryClient } from './github-connection'
import { createSourceBindingResolver } from './mutation-config'
import type { SourceBuilderBinding } from './mutation-config'
import { SourceObservations } from './observation-kernel'

export interface ZeropsSourceObservationsOptions {
	readonly github: SourceGitHubConnection
	readonly bindings: readonly SourceBuilderBinding[]
	/** Epoch seconds, matching the Delivery contract. */
	readonly now?: () => number
}

export class ZeropsSourceObservations extends SourceObservations {
	constructor(options: ZeropsSourceObservationsOptions) {
		super({
			bindingResolver: createSourceBindingResolver({ provider: 'zerops', bindings: options.bindings }),
			repositoryClient: (binding, signal) => mintSourceBuilderRepositoryClient(options.github, binding, signal),
			...(options.now === undefined ? {} : { now: options.now }),
		})
	}
}
