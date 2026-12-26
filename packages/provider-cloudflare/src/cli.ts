#!/usr/bin/env bun

import type { DeployStepResult } from '@fabrika/provider-contract'
import type { AppCli } from '@fabrika/provider-contract/app-cli'
import { parseCloudflareArgs } from './cli-args'
import { defaultCloudflareCollaborators } from './collaborators'
import { buildCloudflareCommand, deployCloudflareBundle, deployCloudflareConfig, fetchCheckToolsCommand } from './command'
import { changedNothing } from './plan'
import { parseNamePrefix } from './platform-names'
import type { CloudflareDeployResult } from './provider'
import { RUNNER_OUTCOME_FILE_ENV, type RunnerOutcomeFile } from './runner-protocol'

const USAGE = `Internal Cloudflare app executor

Usage:
  fabrika-cloudflare-executor build --fetch-tools [--access=<file>]
  fabrika-cloudflare-executor build --env=<env> --out=<dir> [--name-prefix=<prefix>] [--config=<path>] [--domain=<host>] [--access=<file>] [--values=<file>] [--dry-run]
  fabrika-cloudflare-executor deploy --env=<env> --bundle=<dir> [--name-prefix=<prefix>] [--managed-var=<name>] [--dry-run]
  fabrika-cloudflare-executor deploy --env=<env> [--name-prefix=<prefix>] [--config=<path>] [--managed-var=<name>] [--dry-run]

Options:
  --env=<env>            Target environment.
  --name-prefix=<prefix> The installation's resource-name prefix (such as \`stg-\`); every remote name is <prefix><env>-<name>.
  --config=<path>        App config path (default: ./fabrika.config.ts).
  --out=<dir>            build: where the bundle, assets, migrations and manifest are written.
  --bundle=<dir>         deploy: a build's output; nothing in it is imported or run.
  --domain=<host>        build: the environment's domain, which the config's resources read.
  --access=<file>        build: the access Control approved, as the runner wrote it.
  --values=<file>        build: the vars and public managed values the build may read.
  --fetch-tools          build: only fetch the tools the checks run (TypeScript, @fabrika/check).
  --managed-var=<name>   Platform-owned environment name; repeatable. Its value is read like a declared secret.
  --dry-run              Plan only; do not mutate remote resources.
  -h, --help             Show this help.

\`build\` runs the checkout's code and reads no credential. \`deploy --bundle\` runs none of it.
Credentials are read only from the environment. Declared secrets and vars are read from the file
FABRIKA_DEPLOY_VALUES_FILE names when it is set (a runner sets it), and from the environment otherwise;
\`deploy --bundle\` reads them only from that file, and runs without approved access only with --dry-run.
`

const die = (message: string): never => {
	throw new Error(message)
}

const formatDuration = (step: DeployStepResult): string => {
	if (step.startedAt === undefined || step.finishedAt === undefined) {
		return ''
	}
	return ` (${step.finishedAt - step.startedAt}ms)`
}

const ICON: Readonly<Record<DeployStepResult['status'], string>> = {
	succeeded: '✓',
	failed: '✗',
	skipped: '∅',
}

/**
 * The block the executor prints when a deploy ends: the steps on stdout, then what needs the operator (`notices`) on
 * stderr, which the console's run log marks, and last, where the eye lands when the run ends.
 */
export const deployResultBlock = (result: CloudflareDeployResult): { readonly stdout: readonly string[]; readonly stderr: readonly string[] } => {
	const stdout = [`\n${result.appId} → ${result.env}: ${result.status}`]
	for (const step of result.steps) {
		stdout.push(`  ${ICON[step.status]} ${step.id} — ${step.status}${formatDuration(step)}`)
		if (step.error !== undefined) stdout.push(`      ${step.error}`)
	}
	const notices = result.notices ?? []
	const stderr = notices.length === 0 ? [] : [`\nNeeds attention (${notices.length}):`, ...notices.map((notice) => `  ! ${notice}`)]
	return { stdout, stderr }
}

const printResult = (result: CloudflareDeployResult): void => {
	const block = deployResultBlock(result)
	for (const line of block.stdout) console.log(line)
	for (const line of block.stderr) console.error(line)
}

const requireSuccessful = (result: CloudflareDeployResult): void => {
	printResult(result)
	if (result.status === 'failed') {
		throw new Error('Cloudflare deployment failed')
	}
}

export const runCloudflareCli = async (argv: readonly string[]): Promise<void> => {
	const args = parseCloudflareArgs(argv)
	if (args.help || args.command === undefined) {
		console.log(USAGE)
		return
	}
	if (args.command === 'build' && args.fetchTools) {
		await fetchCheckToolsCommand(args.access === undefined ? {} : { accessFile: args.access })
		return
	}
	if (args.command === 'build') {
		const env = args.env ?? die(`Missing --env=<env>\n\n${USAGE}`)
		const outDir = args.out ?? die(`Missing --out=<dir>\n\n${USAGE}`)
		await buildCloudflareCommand({
			env,
			namePrefix: parseNamePrefix(args.namePrefix),
			configPath: args.config,
			outDir,
			...(args.domain === undefined ? {} : { domain: args.domain }),
			...(args.access === undefined ? {} : { accessFile: args.access }),
			...(args.values === undefined ? {} : { valuesFile: args.values }),
			dryRun: args.dryRun,
		})
		return
	}
	if (args.command !== 'deploy') {
		const command = args.subcommand === undefined ? args.command : `${args.command} ${args.subcommand}`
		die(`Unknown command: ${command}\n\n${USAGE}`)
	}
	const env = args.env ?? die(`Missing --env=<env>\n\n${USAGE}`)
	const namePrefix = parseNamePrefix(args.namePrefix)
	const stateNamespace = process.env['CLOUDFLARE_STATE_NAMESPACE']
	let result: CloudflareDeployResult
	try {
		result = args.bundle !== undefined
			? await deployCloudflareBundle({
				env,
				namePrefix,
				bundleDir: args.bundle,
				dryRun: args.dryRun,
				managedVarNames: args.managedVarNames,
				stateNamespace,
			})
			: await deployCloudflareConfig({
				env,
				namePrefix,
				configPath: args.config,
				dryRun: args.dryRun,
				managedVarNames: args.managedVarNames,
				stateNamespace,
			})
	} catch (error) {
		if (!args.dryRun) await reportOutcome(failedDeployOutcome('threw'))
		throw error
	}
	if (result.status === 'failed' && !args.dryRun) await reportOutcome(failedDeployOutcome(result))
	requireSuccessful(result)
}

/**
 * What a failed deploy reports to the runner, always, so a file the checkout's build left at the path never speaks for
 * it. `threw` is a deploy that failed before its first step: `runSteps` keeps every step's error in its result.
 */
export const failedDeployOutcome = (result: CloudflareDeployResult | 'threw'): RunnerOutcomeFile => ({
	untouched: result === 'threw' || changedNothing(result.steps),
})

/**
 * Tell the runner what a failed deploy left alone, so Control can end the maintenance it entered for the deploy. Only a
 * runner names the file; a failed write leaves the report absent, which Control reads as "may have changed something".
 */
const reportOutcome = async (outcome: RunnerOutcomeFile): Promise<void> => {
	if ((process.env[RUNNER_OUTCOME_FILE_ENV] ?? '') === '') return
	await defaultCloudflareCollaborators.writeOutcome(outcome).catch(() => {})
}

/**
 * What `fabrika app build` and `app deploy` run for an application on Cloudflare. A contract application's build is its
 * generated Worker entry, which the `fabrika` command writes; there is nothing else to build.
 */
export const appCli: AppCli = {
	provider: 'cloudflare',
	entryRuntime: 'cloudflare',
	build: async (_argv, { contract }) => {
		if (!contract) throw new Error('Cloudflare app tooling does not support `app build` for an application without fabrika.contract.ts')
	},
	deploy: (argv) => runCloudflareCli(['deploy', ...argv]),
}

if (import.meta.main) {
	await runCloudflareCli(process.argv.slice(2)).catch((error: unknown) => {
		console.error(`fabrika-cloudflare-executor: ${error instanceof Error ? error.message : 'unknown error'}`)
		// `process.exit` drops what a slow reader has not yet taken of the streamed build output; a handle left open still
		// cannot hold the process past the timer.
		process.exitCode = 1
		setTimeout(() => process.exit(1), 5_000).unref()
	})
}
