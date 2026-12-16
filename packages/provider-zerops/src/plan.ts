import { type FabrikaManifest, manifestServiceHostnames } from './manifest'

export type ZeropsStepKind =
	| 'apply-import'
	| 'verify-exposure'
	| 'backup-database'
	| 'write-service-env'
	| 'raise-start-memory'
	| 'size-database'
	| 'bootstrap-database'
	| 'reserve-version'
	| 'upload-source'
	| 'trigger-build'
	| 'await-version'

export interface ZeropsStep {
	readonly id: string
	readonly kind: ZeropsStepKind
	readonly description: string
}

/** Resolve the one declared service that receives this repository's code. */
export const resolveDeployHostname = (manifest: FabrikaManifest): string => {
	const { deployService } = manifest.target
	const serviceHostnames = manifestServiceHostnames(manifest)
	if (!serviceHostnames.includes(deployService)) {
		throw new Error(`zerops: \`deployService: ${deployService}\` names no declared service (have: ${serviceHostnames.join(', ') || 'none'})`)
	}
	return deployService
}

/**
 * Build the provider-owned deploy order without touching the platform. `backup` adds the backup of the application's
 * database, which a deploy takes when its migrations may change stored data: before anything but the verified import changes, and
 * before a version is reserved, so a backup that does not finish leaves nothing to clean up. `ownedBootstrap` adds the
 * bootstrap of a database the application owns (ADR-0098 rule 8): after `write-service-env` created the login passwords,
 * and before a version is reserved, whose init command migrates with them.
 */
export const buildZeropsPlan = (
	manifest: FabrikaManifest,
	options: { readonly backup?: boolean; readonly ownedBootstrap?: boolean } = {},
): readonly ZeropsStep[] => {
	const serviceHostnames = manifestServiceHostnames(manifest)
	const steps: ZeropsStep[] = []

	steps.push({
		id: 'apply-import',
		kind: 'apply-import',
		description: `Apply the Zerops import for ${serviceHostnames.length} service(s): ${serviceHostnames.join(', ')}`,
	})
	steps.push({
		id: 'verify-exposure',
		kind: 'verify-exposure',
		description: 'Read back that no service has subdomain access and every bucket is one the platform created private',
	})
	if (options.backup === true) {
		steps.push({
			id: 'backup-database',
			kind: 'backup-database',
			description: "Back up the application's database before migrations that may change stored data, and wait until the backup is stored",
		})
	}
	steps.push({ id: 'write-service-env', kind: 'write-service-env', description: 'Write the managed service variables' })
	steps.push({
		id: 'raise-start-memory',
		kind: 'raise-start-memory',
		description: "Raise the deploy service's minimum RAM to what its init commands need, and pin a dev environment to one container",
	})
	steps.push({
		id: 'size-database',
		kind: 'size-database',
		description: "Size each process's database connections to the database's limit, raising its minimum RAM where it is too low",
	})
	if (options.ownedBootstrap === true) {
		steps.push({
			id: 'bootstrap-database',
			kind: 'bootstrap-database',
			description: "Run the application's database bootstrap on a throwaway service with the PostgreSQL superuser, then delete the service",
		})
	}
	steps.push({ id: 'reserve-version', kind: 'reserve-version', description: 'Reserve a Zerops app version' })
	steps.push({ id: 'upload-source', kind: 'upload-source', description: 'Upload the resolved repository snapshot' })
	steps.push({ id: 'trigger-build', kind: 'trigger-build', description: 'Trigger the Zerops build+deploy pipeline' })
	steps.push({ id: 'await-version', kind: 'await-version', description: 'Await the Zerops pipeline and relay its build log' })

	return steps
}
