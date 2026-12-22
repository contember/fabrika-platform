// `fabrika platform init --provider=gcp`: the operator's sidecar repository for an installation that already exists, let in
// as the deployer. Run with the operator's own sign-in after `install`; run again it refreshes the workflow and who is let
// in.
//
// The order, and that each step that leaves this machine is confirmed first, is `installation-init`'s (`runSidecarInit`):
// the repository, who may sign in as the deployer, the GitHub Environment's variables, and the first run. Before any of
// them the operator is signed in and the installation's credentials are there, whose choices name the Environment.
//
// The deployer's account, its rights and the pool are the OpenTofu module's. Only who may use the account is decided here,
// because GitHub's ids of a repository exist once it does. One repository is let in: another one before it no longer is.
//
// UNVERIFIED: the whole run against a project and GitHub.

import {
	assertPinnedTag,
	checkedOutTag,
	CHECKOUT_FLAG,
	type CommandEnv,
	GITHUB_REPOSITORY,
	githubJobSubject,
	readFlag,
	runSidecarInit,
	sidecarCheckoutDir,
	type SidecarInit,
	UNATTENDED_FLAG,
} from '@fabrika/installation-init'
import type { GoogleTokenSource } from '@fabrika/platform-node/google-identity'
import { admitIdentity, identityPrincipal } from '../google/iam'
import { type SecretManagerClient, secretManagerClient } from '../google/secret-manager'
import type { GcpCoordinates } from './coordinates'
import { gcpOperatorTokens, toldTokens } from './operator-access'
import { checkGcpArguments, GCP_BASE_IMAGE_OPTION, GCP_COORDINATES_OPTION, requiredGcpBaseImage, requiredGcpOption } from './options'
import { readGcpCredentials } from './platform-credentials'
import { GCP_SIDECAR_FILES, materializeGcpSidecar } from './sidecar'

const REPO = ['--repo', 'FABRIKA_GCP_SIDECAR_REPO'] as const
const TAG = ['--tag', 'FABRIKA_PLATFORM_TAG'] as const
/** The pool's one provider, as the module names it. */
const PROVIDER = 'github'

export interface GcpInitOptions {
	/** The file that holds the module's outputs (`readGcpCoordinates`). */
	readonly coordinatesFile: string
	/** The sidecar repository, `<owner>/<name>`. */
	readonly repo: string
	/** Its local checkout: `--checkout`, or `fabrika-gcp-<name>` in the working directory. */
	readonly checkoutDir: string
	/** The published fabrika tag the sidecar pins in `fabrika.ref`. */
	readonly fabrikaRef: string
	/** The Bun image applications build from, by digest, which every upgrade the workflow runs names. */
	readonly baseImage: string
	readonly unattended: boolean
}

/** `init`'s arguments: every value as `--flag=value` or from its variable, `--yes` bare, nothing else. */
export function parseGcpInitArgs(argv: readonly string[], env: CommandEnv, cwd: string = process.cwd()): GcpInitOptions {
	checkGcpArguments(argv, [GCP_COORDINATES_OPTION[0], GCP_BASE_IMAGE_OPTION[0], REPO[0], TAG[0], CHECKOUT_FLAG])
	const repo = requiredGcpOption(argv, env, REPO)
	if (!GITHUB_REPOSITORY.test(repo)) throw new Error(`${REPO[0]} is not <owner>/<name>`)
	return {
		coordinatesFile: requiredGcpOption(argv, env, GCP_COORDINATES_OPTION),
		repo,
		checkoutDir: sidecarCheckoutDir(readFlag(argv, CHECKOUT_FLAG), `fabrika-gcp-${repo.split('/')[1] ?? repo}`, cwd),
		fabrikaRef: assertPinnedTag(requiredGcpOption(argv, env, TAG)),
		baseImage: requiredGcpBaseImage(argv, env),
		unattended: argv.includes(UNATTENDED_FLAG),
	}
}

export interface GcpInitRun extends Pick<SidecarInit, 'github' | 'confirmations' | 'action' | 'log'> {
	readonly options: GcpInitOptions
	readonly coordinates: GcpCoordinates
	/** `gcpOperatorTokens` but in a test. */
	readonly tokens?: GoogleTokenSource
	/** Secret Manager over the operator's tokens but in a test. */
	readonly secrets?: SecretManagerClient
	/** Lets `principal` alone use the deployer's account, and answers whom it let in before: `admitIdentity` but in a test. */
	readonly admit?: (principal: string) => Promise<readonly string[]>
	/** `checkedOutTag` of this checkout but in a test. */
	readonly checkedOutTag?: () => Promise<string | undefined>
}

/** Makes or refreshes the sidecar. `null` when the operator declined a step, which stops every later one. */
export async function runGcpInit(run: GcpInitRun): Promise<{ readonly triggered: boolean } | null> {
	const { options: { repo, fabrikaRef, baseImage, checkoutDir }, coordinates, log } = run
	const { projectId, credentialsSecret, deployer } = coordinates
	const source = run.tokens ?? gcpOperatorTokens()
	await source.token()
	const google = { tokens: toldTokens(source, log) }
	const { choices: { environment } } = await readGcpCredentials({
		secrets: run.secrets ?? secretManagerClient(google, projectId),
		secret: credentialsSecret,
	})
	const admit = run.admit ?? ((principal: string) => admitIdentity(google, { projectId, account: deployer.serviceAccount, principal }))
	log(`gcp: the sidecar ${repo} for the installation in project ${projectId}`)
	log(`gcp: its GitHub Environment is ${environment}, and it pins ${fabrikaRef}`)
	// Said and not refused: the operator may pin another release on purpose, and a mistyped older one is rolled back to.
	const tag = await (run.checkedOutTag ?? checkedOutTag)()
	if (tag !== fabrikaRef) {
		log(`gcp: WARNING: this checkout is at ${tag ?? 'no release tag'}, not ${fabrikaRef}: the first run brings the installation to ${fabrikaRef}`)
	}
	const result = await runSidecarInit({
		provider: 'gcp',
		repo,
		checkoutDir,
		fabrikaRef,
		environment,
		files: GCP_SIDECAR_FILES,
		materialize: (dir) => materializeGcpSidecar(dir, { repo, coordinates, environment, fabrikaRef }),
		trust: {
			question:
				`Customize ${repo}'s OIDC subject to its ids, and let its ${environment} Environment, and nobody else, sign in as ${deployer.serviceAccount}?`,
			declined: 'nobody was let in',
			async apply(ids) {
				const before = await admit(identityPrincipal(deployer.identityPool, githubJobSubject(ids, environment)))
				for (const principal of before) log(`gcp: ${principal} may no longer sign in as the deployer`)
				log(`gcp: the deployer lets in ${repo}'s workflow in its ${environment} Environment alone`)
				return {
					FABRIKA_GCP_IDENTITY_PROVIDER: `${deployer.identityPool}/providers/${PROVIDER}`,
					FABRIKA_GCP_DEPLOYER: deployer.serviceAccount,
					FABRIKA_GCP_BASE_IMAGE: baseImage,
				}
			},
		},
		reviewer: {
			before: [
				"The workflow administers the platform's cluster, so whoever runs it can act as any of the platform's services. Add yourself as a",
				`required reviewer of the ${environment} Environment, so no run signs in before a person approves it:`,
			],
			after: [
				'Google may need some minutes to let the workflow in. If the first run is refused at its sign-in or right after it',
				'(`PERMISSION_DENIED`), wait and run the workflow again.',
			],
		},
		github: run.github,
		confirmations: run.confirmations,
		action: run.action,
		log,
	})
	if (result !== null) log('gcp: from now on, bump fabrika.ref to a newer tag and push to upgrade')
	return result
}
