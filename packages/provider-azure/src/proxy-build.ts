// The build of a namespace proxy's image on Azure: a run of the installation's registry over the archive Control
// uploads, which builds the proxy by the pinned commit's own recipe and pushes it to the namespace's repository under a
// tag of the attempt.
//
// - **The archive is the namespace's pinned proxy commit and one file beside it**, the manifest `proxy-manifest.ts`
//   compiles, at `proxy.manifest.json` (ADR-0045), so a running proxy never reads a manifest newer than its image. The
//   recipe reads it there and fails without it.
// - **The recipe is the commit's**, never one this provider renders: a namespace keeps its pinned proxy source through a
//   Control upgrade, and only the commit knows how its own proxy is built.
// - **For `linux/amd64`**, the one platform the proxy's binary is compiled for and the one Container Apps runs.
// - **No session owner and no trusted range.** IAM's login route is the platform proxy's alone. Which address Azure's
//   ingress calls a container from is not documented, so no forwarding header is trusted
//   (`installation/platform-proxy.ts`), and a visitor's address reaches no application.
// - **One constant task**, as an application's build is (`build.ts`): the image's name is its only value.
//
// The archive's upload and the run's start are `proxy-attempt.ts`'s, the proxy's container app `proxy-app.ts`'s.
//
// UNVERIFIED, as every task of this provider: that the archive's root is the steps' working directory, and that a
// `build` step hands `--file` and `--platform` to Docker. The builds pull their base images from Docker Hub without a
// login, which Docker Hub limits.

import type { AcrEncodedTask } from './azure/acr'
import { AZURE_BUILD_CPU, AZURE_BUILD_TIMEOUT_SECONDS, azureImageTag, BUILD_VALUES } from './build'
import { azureNamespaceResources } from './resources'

/** The recipe of every proxy's image, a path of the commit the archive is of. */
export const AZURE_PROXY_DOCKERFILE = 'packages/proxy/Dockerfile'
/** The manifest's name at the root of a proxy's archive, where the recipe reads it. */
export const AZURE_PROXY_MANIFEST_FILE = 'proxy.manifest.json'

const IMAGE = `$Registry/{{.Values.${BUILD_VALUES.image}}}`

/** The task of every namespace proxy's build. */
export const AZURE_NAMESPACE_PROXY_TASK = [
	'version: v1.1.0',
	// Without it the registry stops every step after ten minutes, whatever the run's own limit is.
	`stepTimeout: ${AZURE_BUILD_TIMEOUT_SECONDS}`,
	'steps:',
	`  - build: --platform linux/amd64 --file ${AZURE_PROXY_DOCKERFILE} --tag ${IMAGE} .`,
	'    env:',
	'      - DOCKER_BUILDKIT=1',
	'  - push:',
	`      - '${IMAGE}'`,
	'',
].join('\n')

export interface AzureNamespaceProxyBuildInput {
	/** The namespace whose repository the image goes to; the repository is derived, never given. */
	readonly namespace: { readonly id: string; readonly env: string }
	/** The attempt's build token, recorded before the schedule, so the attempt's image can be found again by its tag. */
	readonly buildToken: string
	/** The uploaded archive, as `acrClient(…).sourceUploadUrl` named it. */
	readonly sourcePath: string
}

/** The run of one namespace proxy's build, as `acrClient(…).scheduleRun` takes it. */
export function azureNamespaceProxyBuildRun(input: AzureNamespaceProxyBuildInput): AcrEncodedTask {
	const { proxyRepository } = azureNamespaceResources(input.namespace.id, input.namespace.env)
	return {
		kind: 'encodedTask',
		sourcePath: input.sourcePath,
		timeoutSeconds: AZURE_BUILD_TIMEOUT_SECONDS,
		cpu: AZURE_BUILD_CPU,
		taskYaml: AZURE_NAMESPACE_PROXY_TASK,
		values: [{ name: BUILD_VALUES.image, value: `${proxyRepository}:${azureImageTag(input.buildToken)}`, secret: false }],
	}
}
