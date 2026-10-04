import type { SourceGitHubConnection } from './github-connection'
import { mintSourceBuilderRepositoryClient } from './github-connection'
import { createSourceBindingResolver } from './mutation-config'
import type { SourceBuilderBinding } from './mutation-config'
import { SourceMutations } from './mutation-kernel'
import type { SqlSourceMutationStore } from './mutation-store'

export interface ZeropsSourceMutationsOptions {
	readonly github: SourceGitHubConnection
	readonly store: SqlSourceMutationStore
	readonly bindings: readonly SourceBuilderBinding[]
	/** Epoch seconds, matching the Delivery contract. */
	readonly now?: () => number
}

/** The Zerops wrapper retains Source-owned connection activation, status, and token custody. */
export class ZeropsSourceMutations extends SourceMutations {
	constructor(options: ZeropsSourceMutationsOptions) {
		super({
			store: options.store,
			bindingResolver: createSourceBindingResolver({ provider: 'zerops', bindings: options.bindings }),
			repositoryClient: (binding, signal) => mintSourceBuilderRepositoryClient(options.github, binding, signal),
			...(options.now === undefined ? {} : { now: options.now }),
		})
	}
}
