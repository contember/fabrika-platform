import { Worker } from 'oblaka-iac'
import type { CloudflareAppConfig } from './authoring'

export type CloudflareStepKind =
	| 'build'
	| 'check'
	| 'provision-resources'
	| 'provision-database'
	| 'migrate'
	| 'deploy-worker'
	| 'retire-database-role'
	| 'reconcile-schema'

/** The steps that change neither data nor any Worker: the build and the checks run locally, and provisioning only adds resources. */
const UNTOUCHING_STEPS: ReadonlySet<string> = new Set(['build', 'check', 'provision-resources'])

/** Whether a deploy that ran these steps changed nothing that runs: only untouching steps ran, by their ids. */
export const changedNothing = (steps: readonly { readonly id: string; readonly status: 'succeeded' | 'failed' | 'skipped' }[]): boolean =>
	steps.every((step) => step.status === 'skipped' || UNTOUCHING_STEPS.has(step.id))

export interface CloudflareStep {
	readonly id: string
	readonly kind: CloudflareStepKind
	readonly description: string
}

export interface MigratableDatabase {
	readonly binding: string
	readonly name: string
}

const migratableDatabaseName = (value: unknown): string | null => {
	if (typeof value !== 'object' || value === null || !('options' in value)) {
		return null
	}
	const { options } = value
	if (typeof options !== 'object' || options === null) {
		return null
	}
	if (!('migrationsDir' in options) || typeof options.migrationsDir !== 'string' || options.migrationsDir === '') {
		return null
	}
	return 'name' in options && typeof options.name === 'string' ? options.name : null
}

export const findMigratableDatabases = (worker: Worker): MigratableDatabase[] => {
	const databases: MigratableDatabase[] = []
	const visit = (current: Worker, prefix: string): void => {
		for (const [binding, value] of Object.entries(current.options.bindings ?? {})) {
			const qualifiedBinding = prefix === '' ? binding : `${prefix}.${binding}`
			const name = migratableDatabaseName(value)
			if (name !== null) {
				databases.push({ binding: qualifiedBinding, name })
			}
			if (value instanceof Worker) {
				visit(value, qualifiedBinding)
			}
		}
	}
	visit(worker, '')
	return databases
}

const ENTRY_BUILD = '`fabrika app build --provider=cloudflare`'

/**
 * `checks`: an application deploy Control approved, which the check step checks before any resource is touched; null for
 * a local or a platform deploy. With `regeneratesEntry` the release pins the generated entry, which that step regenerates
 * after the tests. `provisionsDatabase`: the environment runs on Postgres through Hyperdrive, so `provision-database`
 * migrates it and writes its Hyperdrive config after the resources are provisioned and before any Worker deploys, and
 * `retire-database-role` then ends the login of the runtime slot an earlier deploy moved the config from, once the
 * database records that the config has held the new slot long enough; it never fails the run.
 */
export const buildPlan = (
	config: CloudflareAppConfig,
	worker: Worker,
	checks: { readonly regeneratesEntry: boolean } | null,
	provisionsDatabase = false,
): readonly CloudflareStep[] => {
	const steps: CloudflareStep[] = []

	const build = config.pipeline?.build
	if (build !== undefined) {
		steps.push({ id: 'build', kind: 'build', description: `Build the Worker (\`${build}\`)` })
	}

	if (checks !== null) {
		steps.push({
			id: 'check',
			kind: 'check',
			description: checks.regeneratesEntry
				? `Check the application: its tests, then a frozen install, its entry (${ENTRY_BUILD}), \`tsc\`, \`fabrika-check\` and its schema`
				: 'Check the application: its tests, then `fabrika-check`',
		})
	}

	steps.push({ id: 'provision-resources', kind: 'provision-resources', description: 'Provision Cloudflare resources via oblaka' })

	if (provisionsDatabase) {
		steps.push({
			id: 'provision-database',
			kind: 'provision-database',
			description: "Migrate the Postgres database with the bundle's migrations and write its Hyperdrive config",
		})
		// Here, not after `deploy-worker`: it acts on what an earlier deploy moved, so a Worker deploy that fails does not
		// hold it back, and it never fails the run, so it holds nothing back either.
		steps.push({
			id: 'retire-database-role',
			kind: 'retire-database-role',
			description: 'End the login of the runtime role the Hyperdrive config left in an earlier deploy (a warning, never a failure)',
		})
	}

	for (const database of findMigratableDatabases(worker)) {
		steps.push({
			id: `migrate:${database.binding}`,
			kind: 'migrate',
			description: `Apply D1 migrations for \`${database.binding}\` (${database.name})`,
		})
	}

	// `pipeline.secrets` ride in this upload: a `wrangler secret put` after it would deploy without its code update delay.
	steps.push({ id: 'deploy-worker', kind: 'deploy-worker', description: 'Deploy the Worker (`wrangler deploy`)' })

	if (config.schema !== undefined) {
		steps.push({ id: 'reconcile-schema', kind: 'reconcile-schema', description: 'Report the authz schema for the control plane to reconcile into IAM' })
	}

	return steps
}
