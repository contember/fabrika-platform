// `fabrika platform install --provider=gcp` and `upgrade`: `apply.ts` with the operator's own sign-in, the release they
// checked out and one question before anything changes.
//
// - **A token and the cluster's address first**, so a sign-in that is missing stops the run before any check.
// - **One question**, once every check has passed: `--yes` answers it for a run nobody watches. It shows the choices, which
//   an upgrade's operator did not name, and says when an install would change an installation that is there.
//
// UNVERIFIED: the whole run against a project.

import { type CheckedOutRelease, type Confirmations, releaseArchive } from '@fabrika/installation-init'
import { kubernetesClient } from '@fabrika/kubernetes'
import type { GoogleTokenSource } from '@fabrika/platform-node/google-identity'
import { certificateManagerClient } from '../google/certificate-manager'
import { cloudBuildClient } from '../google/cloud-build'
import { cloudSqlClient } from '../google/cloud-sql'
import { cloudSqlAdminClient } from '../google/cloud-sql-admin'
import { gkeDnsEndpoint } from '../google/container'
import { secretManagerClient } from '../google/secret-manager'
import { storagePartWriter } from '../google/storage'
import { type GcpRegistration, registerGcpAppsAfterRun } from './admin'
import { applyGcpPlatform, type GcpPlatformApplyInput } from './apply'
import type { GcpCoordinates } from './coordinates'
import { buildGcpPlatformImages } from './images'
import { gcpClusterCredentials, gcpOperatorTokens } from './operator-access'
import type { GcpPlatformOptions } from './options'

export type GcpPlatformClients = Pick<
	GcpPlatformApplyInput,
	'kubernetes' | 'secrets' | 'databases' | 'databaseAdmin' | 'certificates' | 'images' | 'now' | 'sleep' | 'newRunId'
>

/** Everything `applyGcpPlatform` calls, over the operator's tokens. */
export async function gcpPlatformClients(
	coordinates: GcpCoordinates,
	release: CheckedOutRelease,
	tokens: GoogleTokenSource,
	log: (line: string) => void,
): Promise<GcpPlatformClients> {
	const google = { tokens }
	const { projectId, region, network, certificateMap, sourcesBucket } = coordinates
	const databases = cloudSqlClient(google, { projectId, network })
	const builds = cloudBuildClient(google, { projectId, region })
	return {
		kubernetes: kubernetesClient({ credentials: gcpClusterCredentials(await gkeDnsEndpoint(google, coordinates), tokens) }),
		secrets: secretManagerClient(google, projectId),
		databases,
		databaseAdmin: cloudSqlAdminClient(google, projectId),
		certificates: certificateManagerClient(google, { projectId, certificateMap }),
		images: (choices) =>
			buildGcpPlatformImages({
				coordinates,
				commitSha: release.commitSha,
				choices,
				archive: releaseArchive(release.directory),
				databases,
				builds,
				writer: (name) => storagePartWriter(google, sourcesBucket, name),
				log,
			}),
	}
}

export interface GcpPlatformRun {
	readonly options: GcpPlatformOptions
	readonly coordinates: GcpCoordinates
	readonly release: CheckedOutRelease
	readonly confirmations: Confirmations
	readonly log: (line: string) => void
	/** `gcpOperatorTokens` but in a test. */
	readonly tokens?: GoogleTokenSource
	/** `gcpPlatformClients` but in a test. */
	readonly clients?: typeof gcpPlatformClients
	/** `registerPlatformApp` but in a test. */
	readonly register?: GcpRegistration['register']
}

/** Installs or upgrades the platform. `false` when the operator said no: nothing was changed. */
export async function runGcpPlatform(run: GcpPlatformRun): Promise<boolean> {
	const { options: { operation, baseImage }, coordinates, release, log } = run
	const { projectId, region, cluster } = coordinates
	const tokens = run.tokens ?? gcpOperatorTokens()
	await tokens.token()
	const clients = await (run.clients ?? gcpPlatformClients)(coordinates, release, tokens, log)
	const applied = await applyGcpPlatform({
		...clients,
		coordinates,
		operation,
		baseImage,
		commitSha: release.commitSha,
		log,
		approve: ({ choices: { environment, hosts, mcp }, installed }) => {
			log(`gcp: ${operation.kind} in project ${projectId}, cluster ${cluster} in ${region}`)
			log(
				release.tag === undefined
					? `gcp: warning: the checkout is at ${release.commitSha}, which has no release's tag: is it the release you mean?`
					: `gcp: release ${release.tag} (${release.commitSha})`,
			)
			log(`gcp: hosts ${hosts.iam}, ${hosts.control}, ${hosts.operations}; environment ${environment}; MCP authoring ${mcp ? 'on' : 'off'}`)
			if (operation.kind === 'install' && installed) {
				log('gcp: warning: the installation has its credentials already: they stay, and its hosts, sign-in and mail become the ones named now')
			}
			return run.confirmations.confirm(
				operation.kind === 'install'
					? "Request the hosts' certificates, write the platform's credentials, build its images and deploy its database setup, services and proxy?"
					: 'Apply this release to the installation: its images, database setup, services and proxy?',
			)
		},
	})
	if (applied === null) {
		log('gcp: nothing was changed')
		return false
	}
	// IAM answers at its host only with a certificate, for which the operator of a first install has yet to add DNS.
	if (applied.some(({ state }) => state !== 'active')) {
		log("gcp: the console and IAM's vocabulary are not registered yet. Next, make the DNS records above; once the three hosts answer,")
		log('  `platform admin --provider=gcp` registers them and admits the first administrator')
		return true
	}
	// Once the services that read the two vocabularies serve: a release may have changed either.
	await registerGcpAppsAfterRun({
		coordinates,
		secrets: clients.secrets,
		log,
		...(run.register === undefined ? {} : { register: run.register }),
	})
	if (operation.kind === 'install') log('gcp: next, `platform admin --provider=gcp` admits the first administrator')
	return true
}
