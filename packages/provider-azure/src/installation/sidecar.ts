// What the operator's sidecar repository for an Azure installation contains (ADR-0025): a workflow that signs in as the
// deployer (`deployer.ts`) and runs `fabrika platform upgrade --provider=azure` at a pinned tag, its README, a
// `.gitignore`, `fabrika.ref`, and the foundation's coordinates. Which of them the CLI rewrites is `installation-init`'s
// (`sidecar.ts` there).
//
// - **No secret.** The deployer's ids, the subscription and the base image are variables of the GitHub Environment; the
//   sign-in is GitHub's OIDC token, for one run.
// - **The coordinates are a file here**, written by every `init`: names and ids of the foundation, which an upgrade reads
//   and only another deployment of the foundation changes. They are written from what was read, so nothing else that
//   the operator's file of outputs held goes into the repository.

import { materializeSidecar, renderSidecarTemplate, SIDECAR_FILES } from '@fabrika/installation-init'
import { resolve } from 'node:path'
import { AZURE_COORDINATES_OUTPUT, AZURE_COORDINATES_VERSION, type AzureCoordinates } from './coordinates'

const TEMPLATES = resolve(import.meta.dir, 'templates')
export const AZURE_COORDINATES_FILE = 'coordinates.json'
export const AZURE_SIDECAR_FILES: readonly string[] = [...SIDECAR_FILES, AZURE_COORDINATES_FILE]

export interface AzureSidecarValues {
	/** `<owner>/<name>` of the sidecar repository. */
	readonly repo: string
	readonly coordinates: AzureCoordinates
	/** The GitHub Environment the workflow runs in: the installation's environment name. */
	readonly environment: string
	/** The published fabrika tag to pin, written only when `fabrika.ref` does not exist yet. */
	readonly fabrikaRef: string
}

const files = ({ repo, coordinates, environment, fabrikaRef }: AzureSidecarValues) => ({
	templates: TEMPLATES,
	placeholders: {
		REPO: repo,
		SUBSCRIPTION_ID: coordinates.subscriptionId,
		PLATFORM_RESOURCE_GROUP: coordinates.platformResourceGroup,
		ENVIRONMENT: environment,
	},
	fabrikaRef,
})

/** The coordinates as a deployment's outputs print them, which `readAzureCoordinates` reads. */
export function azureCoordinatesFile(coordinates: AzureCoordinates): string {
	const value = { provider: 'azure', version: AZURE_COORDINATES_VERSION, payload: coordinates }
	return `${JSON.stringify({ [AZURE_COORDINATES_OUTPUT]: { type: 'Object', value } }, null, '\t')}\n`
}

/** The generated workflow for one installation. */
export const renderAzureSidecarWorkflow = (values: AzureSidecarValues): Promise<string> => renderSidecarTemplate(files(values), 'platform.yml')

/** Writes the sidecar's files into `dir`: the CLI's always, `fabrika.ref` only when absent. */
export async function materializeAzureSidecar(dir: string, values: AzureSidecarValues): Promise<void> {
	await materializeSidecar(dir, files(values))
	await Bun.write(resolve(dir, AZURE_COORDINATES_FILE), azureCoordinatesFile(values.coordinates))
}
