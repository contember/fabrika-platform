import { WorkerEntrypoint } from 'cloudflare:workers'
import { type CloudflareDeliveryBindings } from './cloudflare-delivery'
import { createCloudflareDeliverySource } from './cloudflare-delivery-source'
import { createControlRepositories } from './db'
import { READ_ONLY_DELIVERY_COMPILATION } from './delivery-compilation'
import { HttpDeliverySourceCompiler } from './node/delivery-compiler'
import { authenticateRevisionProvisioner, enrollPrivateControlRevision, type RevisionProvisioningEnv } from './revision-provisioning-transport'

export interface RevisionProvisioningWorkerBindings extends Omit<RevisionProvisioningEnv, 'REPOSITORIES'>, CloudflareDeliveryBindings {
	DB: D1Database
}

/** Bind only to the trusted preview provisioner; this entrypoint has no public fetch or model RPC. */
export class ControlRevisionProvisioning extends WorkerEntrypoint<RevisionProvisioningWorkerBindings> {
	async enrollRevision(caller: unknown, input: unknown) {
		await authenticateRevisionProvisioner(this.env, caller)
		const env: RevisionProvisioningEnv = { ...this.env, REPOSITORIES: createControlRepositories(this.env.DB) }
		if (env.DELIVERY_SOURCE_REVISION_ENROLLMENT === undefined) {
			env.DELIVERY_SOURCE_REVISION_ENROLLMENT = createCloudflareDeliverySource(this.env).revisionBindings
		}
		if (
			env.DELIVERY_SOURCE_COMPILER === undefined && this.env.DELIVERY_COMPILER !== undefined && this.env.FABRIKA_DELIVERY_COMPILER_KEY !== undefined
			&& this.env.FABRIKA_DELIVERY_COMPILER_SEMANTICS === READ_ONLY_DELIVERY_COMPILATION
		) {
			const compiler = this.env.DELIVERY_COMPILER
			env.DELIVERY_SOURCE_COMPILER = new HttpDeliverySourceCompiler({
				endpoint: 'https://trusted-compiler.internal/private/compile-publication',
				key: this.env.FABRIKA_DELIVERY_COMPILER_KEY,
				compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
				fetch: (url, init) => compiler.fetch(new Request(url, init)),
			})
		}
		return enrollPrivateControlRevision(env, caller, input)
	}
}

export default ControlRevisionProvisioning
