// The platform's two images on Azure, built in the installation's own registry from the release's commit, each by the
// release's own recipe. The services' (`packages/provider-azure/platform.Dockerfile`) is IAM's, Control's with the
// console, Operations' and the database setup's job's, each starting it with its own command. The proxy's
// (`packages/proxy/Dockerfile`) starts itself and carries the installation's manifest (`platform-proxy.ts`), so other
// hosts are another image.
//
// - **The source is the operator's.** The operator's command archives the release's commit from its own checkout and
//   uploads it to the registry (`acrClient(…).sourceUploadUrl`), so the build fetches no source and Control has no
//   part in it. The run reaches the registry as its caller, the operator, who needs the repository writer role on
//   `fabrika/platform/`: Control's identity is refused there (`template.ts`).
// - **A tag of its own for every run**: the commit and the run's build token. The registry's tags can be overwritten,
//   so a commit alone would not say which run pushed the image. A service names the image by the digest the run
//   answered for that tag, never by the tag.
// - **A task of one constant YAML**, as an application's build is (`build.ts`): the values the registry renders into it
//   are the image's name and, for the proxy, IAM's host, each held to a form that cannot leave its quotes. BuildKit
//   reads the services' recipe's own ignore file, without which the root's would leave the console's sources out.
// - **The proxy's archive is the commit with one file beside it**, the manifest as `proxy.manifest.json` at its root: the
//   recipe's own contract. IAM's route, the session's owner, is a build argument Docker takes from the step's
//   environment (`--build-arg NAME`). A build that never receives it fails (`requireIamSessionOwner` in the proxy's
//   `caddy.ts`), and so does one whose manifest has another host for IAM. No trusted range is given (`platform-proxy.ts`).
//
// UNVERIFIED, from Microsoft's documentation of ACR Tasks and never run against a registry: that the archive's root is
// the steps' working directory, that a `build` step hands `--file` to BuildKit so that it finds
// `<Dockerfile>.dockerignore`, and that a build argument without a value reaches the build from the step's `env`. The
// builds pull their base images from Docker Hub without a login, which Docker Hub limits.

import type { AcrEncodedTask } from '../azure/acr'
import { PLATFORM_REPOSITORY_PREFIX } from './template'

/** The services' repository, which every platform identity reads and Control cannot write. */
export const AZURE_SERVICES_REPOSITORY = `${PLATFORM_REPOSITORY_PREFIX}services`
/** The services' recipe in the commit; `<recipe>.dockerignore` beside it decides the context. */
export const AZURE_SERVICES_DOCKERFILE = 'packages/provider-azure/platform.Dockerfile'
/** The proxy's repository, read and closed as the services' is, and its recipe. */
export const AZURE_PROXY_REPOSITORY = `${PLATFORM_REPOSITORY_PREFIX}proxy`
export const AZURE_PROXY_DOCKERFILE = 'packages/proxy/Dockerfile'
/** The manifest's name at the root of the proxy's archive, where the recipe reads it. */
export const AZURE_PROXY_MANIFEST_FILE = 'proxy.manifest.json'
/** How long either build may run, and the cores of its agent. */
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

/** The task of every proxy's build. */
export const AZURE_PROXY_TASK = [
	'version: v1.1.0',
	`stepTimeout: ${AZURE_SERVICES_BUILD_TIMEOUT_SECONDS}`,
	'steps:',
	`  - build: --platform linux/amd64 --build-arg FABRIKA_PROXY_SESSION_OWNER_JSON --file ${AZURE_PROXY_DOCKERFILE} --tag ${IMAGE} .`,
	'    env:',
	'      - DOCKER_BUILDKIT=1',
	// `platformProxySessionOwner`, as `installation-init` writes it to the proxy's own variable.
	`      - 'FABRIKA_PROXY_SESSION_OWNER_JSON={"issuer":"https://{{.Values.issuerHost}}","upstream":"iam:3000"}'`,
	'  - push:',
	`      - '${IMAGE}'`,
	'',
].join('\n')

/** A public host below the apex of its zone: at least three labels, lowercase, without a port or a trailing dot. */
const PUBLIC_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/

/** `host`, or an error. */
export function checkedPublicHost(host: string): string {
	if (!PUBLIC_HOST.test(host)) throw new Error('azure: a public host is a lowercase name of at least three labels, without a port')
	return host
}

const COMMIT = /^[0-9a-f]{40}$/
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface AzureServicesBuildInput {
	/** The release's full commit id, of which the uploaded archive is. */
	readonly commitSha: string
	/** This run's own token, a lowercase UUID. */
	readonly buildToken: string
	/** The uploaded archive, as `acrClient(…).sourceUploadUrl` named it. */
	readonly sourcePath: string
}

/** The tag of the image one run pushes, in either repository. */
export function azurePlatformImageTag(commitSha: string, buildToken: string): string {
	if (!COMMIT.test(commitSha)) throw new Error("azure: the platform's commit is not a full commit id")
	if (!TOKEN.test(buildToken)) throw new Error("azure: the image's build token is not a UUID")
	return `${commitSha}-${buildToken}`
}

export interface AzureProxyBuildInput extends AzureServicesBuildInput {
	/** IAM's public host, the same as in the manifest the archive carries. */
	readonly issuerHost: string
}

const buildRun = (input: AzureServicesBuildInput, repository: string, taskYaml: string): AcrEncodedTask => ({
	kind: 'encodedTask',
	sourcePath: input.sourcePath,
	timeoutSeconds: AZURE_SERVICES_BUILD_TIMEOUT_SECONDS,
	cpu: AZURE_SERVICES_BUILD_CPU,
	taskYaml,
	values: [{ name: 'image', value: `${repository}:${azurePlatformImageTag(input.commitSha, input.buildToken)}`, secret: false }],
})

/** The run that builds the services' image, as `acrClient(…).scheduleRun` takes it. */
export const azureServicesBuildRun = (input: AzureServicesBuildInput): AcrEncodedTask =>
	buildRun(input, AZURE_SERVICES_REPOSITORY, AZURE_SERVICES_TASK)

/** The run that builds the proxy's image, from an archive that carries `AZURE_PROXY_MANIFEST_FILE`. */
export function azureProxyBuildRun(input: AzureProxyBuildInput): AcrEncodedTask {
	const run = buildRun(input, AZURE_PROXY_REPOSITORY, AZURE_PROXY_TASK)
	return { ...run, values: [...run.values, { name: 'issuerHost', value: checkedPublicHost(input.issuerHost), secret: false }] }
}
