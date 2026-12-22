// `fabrika platform init --provider=aws` (the AWS idea's checklist, step 11, the commands' step): the operator's
// sidecar repository for an installation that already exists, and the deployer role its workflow takes. Run once
// with the operator's own credentials, after `install`; idempotent, so run again it refreshes the workflow and
// converges the role.
//
// The order, and that each step that leaves this machine is confirmed first, is `installation-init`'s (`runSidecarInit`):
//
// 1. **The account** the credentials belong to is the one named, and it holds an installation (its services' stack, its
//    record) and its ceilings (`ceilings.ts`), which the deployer's role names as its boundary.
// 2. **The sidecar repository** is created (private) or refreshed with the workflow, its README and `fabrika.ref`
//    (`sidecar.ts`, over `installation-init`'s scaffold).
// 3. **The role.** The repository's OIDC subject is customized to its owner's and its own numeric ids and the job's
//    context (`GITHUB_SUBJECT_CLAIMS`), then GitHub's provider and the deployer stack are applied (`deployer.ts`):
//    AWS gives the role to a job of that repository in the installation's GitHub Environment alone.
// 4. **The GitHub Environment**, named after the installation's environment, is written with four variables (the
//    account, the region, the role's ARN, the base image) and no secret: there is none. The deployment-branch policy is
//    set where the plan offers it, and a required reviewer is recommended with the command that adds one.
// 5. **The first run** is triggered if the operator agrees; with a reviewer, it waits for an approval.
//
// UNVERIFIED: GitHub's `actions/oidc/customization/sub` endpoint and the `sub` it then issues follow GitHub's
// documentation; the live check (step 13) settles both.

import {
	action,
	assertPinnedTag,
	CHECKOUT_FLAG,
	type CommandEnv,
	describeArgument,
	GITHUB_REPOSITORY,
	readFlag,
	requiredSetting,
	runSidecarInit,
	setting,
	SIDECAR_FILES,
	sidecarCheckoutDir,
	type SidecarInit,
	UNATTENDED_FLAG,
} from '@fabrika/installation-init'
import type { IamGithubIdentity } from '../aws/iam'
import type { SsmPlatformSecrets } from '../aws/ssm'
import type { StsClient } from '../aws/sts'
import type { EnsureStackInput } from '../stack'
import { AWS_CEILINGS_STACK } from './ceilings'
import { applyAwsDeployer, awsDeployerRoleArn } from './deployer'
import { AWS_BASE_IMAGE_FORM } from './options'
import { AWS_INSTALLATION_RECORD, parseAwsInstallationRecord } from './record'
import { AWS_ACCOUNT_ID_FORM, AWS_REGION_FORM } from './runtime'
import { AWS_SERVICES_STACK } from './services'
import { materializeAwsSidecar } from './sidecar'

/** What `init` takes from the operator. No credential: the operator's AWS ones come from the standard variables. */
export interface AwsInitOptions {
	readonly accountId: string
	readonly region: string
	/** The sidecar repository, `<owner>/<name>`. */
	readonly repo: string
	/** Its local checkout: `--checkout`, or `fabrika-aws-<name>` in the working directory. */
	readonly checkoutDir: string
	/** The published fabrika tag the sidecar pins in `fabrika.ref`. */
	readonly fabrikaRef: string
	/** The Bun image applications build from, by digest, which every upgrade the workflow runs names. */
	readonly baseImage: string
	readonly unattended: boolean
}

const FLAGS: readonly (readonly [string, string])[] = [
	['--account-id', 'FABRIKA_AWS_ACCOUNT_ID'],
	['--region', 'FABRIKA_AWS_REGION'],
	['--repo', 'FABRIKA_AWS_SIDECAR_REPO'],
	['--tag', 'FABRIKA_PLATFORM_TAG'],
	['--base-image', 'FABRIKA_AWS_BASE_IMAGE'],
]

/** `init`'s arguments: every value as `--flag=value` or from its variable, `--yes` bare, nothing else. */
export function parseAwsInitArgs(argv: readonly string[], env: CommandEnv, cwd: string = process.cwd()): AwsInitOptions {
	for (const arg of argv) {
		if (arg === UNATTENDED_FLAG) continue
		const name = arg.split('=')[0] ?? arg
		if (![...FLAGS.map(([flag]) => flag), CHECKOUT_FLAG].includes(name)) throw new Error(`${describeArgument(arg)} is not an argument of this command`)
		if (!arg.includes('=')) throw new Error(`${name} takes its value as ${name}=<value>`)
	}
	const [accountId, region, repo, tag, baseImage] = FLAGS.map(([flag, variable]) =>
		requiredSetting(setting(argv, env, flag, variable), flag, variable)
	)
	if (accountId === undefined || region === undefined || repo === undefined || tag === undefined || baseImage === undefined) {
		throw new Error('aws: the account, the region, the repository, the tag and the base image are required')
	}
	if (!AWS_ACCOUNT_ID_FORM.test(accountId)) throw new Error('--account-id is not an account id (12 digits)')
	if (!AWS_REGION_FORM.test(region)) throw new Error('--region is not a region name (eu-central-1)')
	if (!GITHUB_REPOSITORY.test(repo)) throw new Error('--repo is not <owner>/<name>')
	if (!AWS_BASE_IMAGE_FORM.test(baseImage)) throw new Error('--base-image is not an image by digest (<registry>/<name>@sha256:<64 hex>)')
	const name = repo.split('/')[1] ?? repo
	return {
		accountId,
		region,
		repo,
		checkoutDir: sidecarCheckoutDir(readFlag(argv, CHECKOUT_FLAG), `fabrika-aws-${name}`, cwd),
		fabrikaRef: assertPinnedTag(tag),
		baseImage,
		unattended: argv.includes(UNATTENDED_FLAG),
	}
}

export interface AwsInitRun
	extends Pick<EnsureStackInput, 'cloudFormation' | 'signal' | 'sleep' | 'log'>, Pick<SidecarInit, 'github' | 'confirmations' | 'action'>
{
	readonly options: AwsInitOptions
	readonly sts: Pick<StsClient, 'callerAccount'>
	readonly secrets: Pick<SsmPlatformSecrets, 'readSecret'>
	readonly iam: IamGithubIdentity
}

/** What `init` ended with: the role, the Environment, whether a run was started. `null` where the operator declined. */
export interface AwsInitResult {
	readonly roleArn: string
	readonly environment: string
	readonly triggered: boolean
}

/** Runs the whole of `init`; answers `null` when the operator declined a step, which stops every later one. */
export async function runAwsInit(input: AwsInitRun): Promise<AwsInitResult | null> {
	const { options, signal, log } = input
	const { accountId, region, repo, fabrikaRef, baseImage } = options
	const where = `account ${accountId}, ${region}`
	const caller = await input.sts.callerAccount(signal)
	if (caller !== accountId) {
		throw new Error(`aws: the credentials in the environment are account ${caller}'s, not account ${accountId}'s; export the named account's`)
	}
	if ((await input.cloudFormation.findStack(AWS_SERVICES_STACK, signal)) === null) {
		throw new Error(`aws: ${where} holds no installation; \`platform install\` makes one, and init then adds its sidecar`)
	}
	const record = await input.secrets.readSecret(AWS_INSTALLATION_RECORD, signal)
	if (record === null) throw new Error(`aws: ${where} holds no installation record at ${AWS_INSTALLATION_RECORD}; restore it before init`)
	const { environment } = parseAwsInstallationRecord(record)
	if ((await input.cloudFormation.findStack(AWS_CEILINGS_STACK, signal)) === null) {
		throw new Error(
			`aws: ${where} holds no ceilings stack (${AWS_CEILINGS_STACK}), which the deployer's role names as its boundary; `
				+ 'run `platform upgrade` once with your own credentials, then init',
		)
	}
	log(`aws: the sidecar ${repo} for the installation in ${where}, its GitHub Environment ${environment}, pinned to ${fabrikaRef}`)
	const roleArn = awsDeployerRoleArn(accountId)
	const result = await runSidecarInit({
		provider: 'aws',
		repo,
		checkoutDir: options.checkoutDir,
		fabrikaRef,
		environment,
		files: SIDECAR_FILES,
		materialize: (dir) => materializeAwsSidecar(dir, { repo, accountId, region, environment, roleArn, fabrikaRef }),
		trust: {
			question: `Customize ${repo}'s OIDC subject to its ids, and apply the deployer role it takes in the ${environment} Environment?`,
			declined: 'no role was made',
			async apply({ ownerId, repositoryId }) {
				const applied = await applyAwsDeployer({
					input: { accountId, repository: repo, repositoryOwnerId: ownerId, repositoryId, environment },
					iam: input.iam,
					cloudFormation: input.cloudFormation,
					signal,
					sleep: input.sleep,
					log,
				})
				if (applied !== roleArn) throw new Error(`aws: the deployer role is ${applied}, not the ${roleArn} the workflow names`)
				return {
					FABRIKA_AWS_ACCOUNT_ID: accountId,
					FABRIKA_AWS_REGION: region,
					FABRIKA_AWS_ROLE_ARN: roleArn,
					FABRIKA_AWS_BASE_IMAGE: baseImage,
				}
			},
		},
		reviewer: {
			before: [
				"The workflow's role is an administrator of the account inside the installation's ceiling. Add yourself as a required reviewer of the",
				`${environment} Environment, so no run takes the role before a person approves it:`,
			],
			after: [
				'Whoever can run the workflow there can still do what the platform stacks can; a role it makes may trust someone outside the',
				'account, who then gets the ceiling and no more. Keep this account for the installation alone.',
			],
		},
		github: input.github,
		confirmations: input.confirmations,
		action: input.action,
		log,
	})
	if (result === null) return null
	log('aws: from now on, bump fabrika.ref to a newer tag and push to upgrade; a release that changes the ceilings asks for your own run once')
	return { roleArn, environment, triggered: result.triggered }
}

/** A block the operator acts on, as the console prints it. */
export const consoleAction = (title: string, lines: readonly string[]): void => action(title, [...lines])
