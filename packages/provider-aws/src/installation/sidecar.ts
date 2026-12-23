// What the operator's sidecar repository for an AWS installation contains (ADR-0025): a workflow that takes the
// deployer role (`deployer.ts`) and runs `fabrika platform upgrade --provider=aws` at a pinned tag, its README, a
// `.gitignore`, and `fabrika.ref`. Which of them the CLI rewrites is `installation-init`'s (`sidecar.ts` there).
//
// **No secret.** The workflow reads the role's ARN, the account, the region and the base image from the GitHub
// Environment's variables; the credentials are the role's, taken through GitHub's OIDC provider for one run.

import { materializeSidecar, renderSidecarTemplate } from '@fabrika/installation-init'
import { resolve } from 'node:path'

const TEMPLATES = resolve(import.meta.dir, 'templates')

/** What a sidecar is rendered for. */
export interface AwsSidecarValues {
	/** `<owner>/<name>` of the sidecar repository. */
	readonly repo: string
	readonly accountId: string
	readonly region: string
	/** The GitHub Environment the workflow runs in: the installation's environment name. */
	readonly environment: string
	/** The deployer role the workflow takes, named in its comment (the Environment's variable is what it reads). */
	readonly roleArn: string
	/** The published fabrika tag to pin, written only when `fabrika.ref` does not exist yet. */
	readonly fabrikaRef: string
}

const files = (values: AwsSidecarValues) => ({
	templates: TEMPLATES,
	placeholders: {
		REPO: values.repo,
		ACCOUNT_ID: values.accountId,
		REGION: values.region,
		ENVIRONMENT: values.environment,
		ROLE_ARN: values.roleArn,
	},
	fabrikaRef: values.fabrikaRef,
})

/** The generated workflow for one installation. */
export const renderAwsSidecarWorkflow = (values: AwsSidecarValues): Promise<string> => renderSidecarTemplate(files(values), 'platform.yml')

/** Writes the sidecar's files into `dir`: the CLI's three always, `fabrika.ref` only when absent. */
export const materializeAwsSidecar = (dir: string, values: AwsSidecarValues): Promise<void> => materializeSidecar(dir, files(values))
