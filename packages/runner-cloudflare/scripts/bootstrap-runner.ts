/**
 * Deploy the Cloudflare runner executor out of band.
 *
 * Required environment: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN.
 * Optional: FABRIKA_CONTROL_ENV (defaults to prod), FABRIKA_CLOUDFLARE_NAME_PREFIX, and FABRIKA_CLOUDFLARE_TRACE_SAMPLING
 * (unset deploys the runner with traces off, whatever the installation's workflow set).
 */

import { deployCloudflareConfig, NAME_PREFIX_ENV, parseNamePrefix, RUNNER_ROLLOUT_GRACE_S } from '@fabrika/provider-cloudflare'
import { installationDataJurisdiction } from '@fabrika/provider-cloudflare/installation'
import { resolve } from 'node:path'

const dryRun = process.argv.includes('--dry-run')

export function readRunnerEnvironment(source: Readonly<Record<string, string | undefined>>): string {
	return source['FABRIKA_CONTROL_ENV'] ?? 'prod'
}

const main = async (): Promise<void> => {
	const env = readRunnerEnvironment(process.env)
	const cwd = resolve(import.meta.dir, '..')
	console.log(`Deploying the runner → ${env}${dryRun ? ' (dry-run)' : ''} (idempotent — safe to re-run).`)
	console.log('  Building the account-owned container image from this checkout.')

	process.chdir(cwd)
	const dataJurisdiction = installationDataJurisdiction(process.env)
	const result = await deployCloudflareConfig({
		env,
		configPath: resolve(cwd, 'fabrika-runner.config.ts'),
		cwd,
		dryRun,
		// The installation's resource-name prefix, which its Control sends with every job too.
		namePrefix: parseNamePrefix(process.env[NAME_PREFIX_ENV]),
		// This IS the platform deploying itself; an application deploy through the runner never gets this.
		platformResources: 'allow',
		...(dataJurisdiction === undefined ? {} : { dataJurisdiction }),
		// A run in flight keeps its object's code until its container's rollout grace ends.
		codeUpdateDelay: RUNNER_ROLLOUT_GRACE_S,
	})
	console.log(`\n${result.appId} → ${result.env}: ${result.status}`)
	for (const step of result.steps) {
		console.log(`  ${step.status.padEnd(10)} ${step.id}${step.error === undefined ? '' : ` — ${step.error}`}`)
	}
	if (result.status === 'failed') {
		process.exit(1)
	}
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(`\n✗ ${error instanceof Error ? error.message : 'unknown error'}`)
		process.exit(1)
	})
}
