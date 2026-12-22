// What the operator's sidecar repository for a Google Cloud installation contains (ADR-0025): a workflow that signs in as
// the deployer (`tofu/installation/deployer.tf`) and runs `fabrika platform upgrade --provider=gcp` at a pinned tag, its
// README, a `.gitignore`, `fabrika.ref`, and the installation's coordinates. Which of them the CLI rewrites is
// `installation-init`'s (`sidecar.ts` there).
//
// - **No secret.** The deployer, the pool's provider and the base image are variables of the GitHub Environment; the
//   sign-in is GitHub's OIDC token, for one run.
// - **The coordinates are a file here**, written by every `init` from what was read, so nothing else that the operator's
//   file of outputs held goes into the repository.

import { materializeSidecar, renderSidecarTemplate, SIDECAR_FILES } from '@fabrika/installation-init'
import { resolve } from 'node:path'
import { GCP_COORDINATES_OUTPUT, GCP_COORDINATES_VERSION, type GcpCoordinates } from './coordinates'

const TEMPLATES = resolve(import.meta.dir, 'templates')
const COORDINATES_FILE = 'coordinates.json'
export const GCP_SIDECAR_FILES: readonly string[] = [...SIDECAR_FILES, COORDINATES_FILE]

export interface GcpSidecarValues {
	/** `<owner>/<name>` of the sidecar repository. */
	readonly repo: string
	readonly coordinates: GcpCoordinates
	/** The GitHub Environment the workflow runs in: the installation's environment name. */
	readonly environment: string
	/** The published fabrika tag to pin, written only when `fabrika.ref` does not exist yet. */
	readonly fabrikaRef: string
}

const files = ({ repo, coordinates, environment, fabrikaRef }: GcpSidecarValues) => ({
	templates: TEMPLATES,
	placeholders: { REPO: repo, PROJECT_ID: coordinates.projectId, ENVIRONMENT: environment },
	fabrikaRef,
})

/** The coordinates as `tofu output -json` prints them, which `readGcpCoordinates` reads. */
export function gcpCoordinatesFile(coordinates: GcpCoordinates): string {
	const value = { provider: 'gcp', version: GCP_COORDINATES_VERSION, payload: coordinates }
	return `${JSON.stringify({ [GCP_COORDINATES_OUTPUT]: { sensitive: false, value } }, null, '\t')}\n`
}

/** The generated workflow for one installation. */
export const renderGcpSidecarWorkflow = (values: GcpSidecarValues): Promise<string> => renderSidecarTemplate(files(values), 'platform.yml')

/** Writes the sidecar's files into `dir`: the CLI's always, `fabrika.ref` only when absent. */
export async function materializeGcpSidecar(dir: string, values: GcpSidecarValues): Promise<void> {
	await materializeSidecar(dir, files(values))
	await Bun.write(resolve(dir, COORDINATES_FILE), gcpCoordinatesFile(values.coordinates))
}
