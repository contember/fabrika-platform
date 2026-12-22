// The platform's services' image on Azure: built in the installation's own registry from the release's commit, by the
// release's own recipe (`packages/provider-azure/platform.Dockerfile`). IAM, Control with the console, Operations and
// the database setup's job each start it with their own command. The proxy's image is not built yet.
//
// - **The source is the operator's.** The operator's command archives the release's commit from its own checkout and
//   uploads it to the registry (`acrClient(…).sourceUploadUrl`), so the build fetches no source and Control has no
//   part in it. The run reaches the registry as its caller, the operator, who needs the repository writer role on
//   `fabrika/platform/`: Control's identity is refused there (`template.ts`).
// - **A tag of its own for every run**: the commit and the run's build token. The registry's tags can be overwritten,
//   so a commit alone would not say which run pushed the image. A service names the image by the digest the run
//   answered for that tag, never by the tag.
// - **A task of one constant YAML**, as an application's build is (`build.ts`): the one value the registry renders into
//   it is the image's name, held to a form that cannot leave its quotes. BuildKit reads the recipe's own ignore file,
//   without which the root's would leave the console's sources out.
//
// UNVERIFIED, from Microsoft's documentation of ACR Tasks and never run against a registry: that the archive's root is
// the steps' working directory, and that a `build` step hands `--file` to BuildKit so that it finds
// `<Dockerfile>.dockerignore`. The build pulls its base image from Docker Hub without a login, which Docker Hub limits.

import type { AcrEncodedTask } from '../azure/acr'
import { PLATFORM_REPOSITORY_PREFIX } from './template'

/** The services' repository, which every platform identity reads and Control cannot write. */
export const AZURE_SERVICES_REPOSITORY = `${PLATFORM_REPOSITORY_PREFIX}services`
/** The services' recipe in the commit; `<recipe>.dockerignore` beside it decides the context. */
export const AZURE_SERVICES_DOCKERFILE = 'packages/provider-azure/platform.Dockerfile'
/** How long the build may run, and the cores of its agent. */
export const AZURE_SERVICES_BUILD_TIMEOUT_SECONDS = 30 * 60
export const AZURE_SERVICES_BUILD_CPU = 2

const IMAGE = '$Registry/{{.Values.image}}'

/** The task of every services' build. A step's own limit is ten minutes unless the task says otherwise. */
export const AZURE_SERVICES_TASK = [
	'version: v1.1.0',
	`stepTimeout: ${AZURE_SERVICES_BUILD_TIMEOUT_SECONDS}`,
	'steps:',
	`  - build: --file ${AZURE_SERVICES_DOCKERFILE} --tag ${IMAGE} .`,
	'    env:',
	'      - DOCKER_BUILDKIT=1',
	'  - push:',
	`      - '${IMAGE}'`,
	'',
].join('\n')

const COMMIT = /^[0-9a-f]{40}$/
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface AzureServicesBuildInput {
	/** The release's full commit id: the commit the uploaded archive is of. */
	readonly commitSha: string
	/** This run's own token, a lowercase UUID. */
	readonly buildToken: string
	/** The uploaded archive, as `acrClient(…).sourceUploadUrl` named it. */
	readonly sourcePath: string
}

/** The tag of the image one run pushes. */
export function azureServicesImageTag(commitSha: string, buildToken: string): string {
	if (!COMMIT.test(commitSha)) throw new Error("azure: the platform's commit is not a full commit id")
	if (!TOKEN.test(buildToken)) throw new Error("azure: the services' build token is not a UUID")
	return `${commitSha}-${buildToken}`
}

/** The run that builds the services' image, as `acrClient(…).scheduleRun` takes it. */
export function azureServicesBuildRun(input: AzureServicesBuildInput): AcrEncodedTask {
	return {
		kind: 'encodedTask',
		sourcePath: input.sourcePath,
		timeoutSeconds: AZURE_SERVICES_BUILD_TIMEOUT_SECONDS,
		cpu: AZURE_SERVICES_BUILD_CPU,
		taskYaml: AZURE_SERVICES_TASK,
		values: [{ name: 'image', value: `${AZURE_SERVICES_REPOSITORY}:${azureServicesImageTag(input.commitSha, input.buildToken)}`, secret: false }],
	}
}
