// The build of a namespace proxy's image: a Cloud Build build over the namespace's pinned platform commit with the proxy
// manifest beside it at `proxy.manifest.json` (ADR-0045), which Control uploads as one archive. Pure. The AWS provider's
// `proxy-build.ts` is its model.
//
// - The recipe is the commit's own (`packages/proxy/Dockerfile`), never one this provider renders: a namespace keeps its
//   pin through a Control upgrade, and only the commit knows how its proxy is built. Its ignore files apply as they are.
// - The script is one constant; every value travels as a variable of the build, as in an application's (`build.ts`).
// - The code it runs is the platform's, not an application's, but it is no more trusted with the build account's token:
//   this build never gets `--network=cloudbuild` either.
// - The image is taken by the digest in the build's results, so an image somebody else pushes under its tag runs nowhere.
//
// UNVERIFIED: that the builder's Docker has BuildKit, and that a build of the platform's whole workspace ends within its
// hour on this machine type; no project was used.

import { isIPv4 } from 'node:net'
import {
	BUILD_VARIABLES,
	GCP_BUILD_QUEUE_SECONDS,
	GCP_BUILD_TIMEOUT_SECONDS,
	GCP_BUILDER,
	type GcpBuildInput,
	gcpBuildTag,
	gcpImageRepository,
} from './build'
import type { CloudBuildRequest } from './google/cloud-build'
import { GCP_BALANCER_RANGES } from './proxy'

/** The recipe of the proxy's image, a path of the pinned commit. */
export const GCP_PROXY_DOCKERFILE = 'packages/proxy/Dockerfile'
/** The archive's one data file, at a path the commit does not hold. */
export const GCP_PROXY_MANIFEST_PATH = 'proxy.manifest.json'
/** The recipe's build argument for the ranges Caddy trusts; Docker reads one without a value from the environment. */
const TRUSTED_PROXIES = 'FABRIKA_PROXY_TRUSTED_PROXIES'
/** Blocks joined by commas: nothing a shell or the recipe would read as more. */
const RANGES = /^[0-9./]+(?:,[0-9./]+)*$/

/** The script of every proxy build. */
export const GCP_PROXY_BUILD_SCRIPT = [
	'set -euo pipefail',
	// A commit from before the recipe, or an archive without its data file, fails here by name.
	...[GCP_PROXY_MANIFEST_PATH, GCP_PROXY_DOCKERFILE].map((path) =>
		`test -f /workspace/${path} || { echo 'the archive holds no ${path}' >&2; exit 1; }`
	),
	`docker build --platform linux/amd64 --build-arg ${TRUSTED_PROXIES} --file /workspace/${GCP_PROXY_DOCKERFILE} --tag "$${BUILD_VARIABLES.image}" /workspace`,
].join('\n')

/**
 * What the proxy trusts `X-Forwarded-For` from: the balancer's own ranges, and `balancerAddress`, the address of its
 * forwarding rule, which the balancer appends after the client's. Without that one, every client would be that address.
 */
export function gcpTrustedProxies(balancerAddress: string): string {
	if (!isIPv4(balancerAddress)) throw new Error("gcp: the balancer's address is not an IPv4 address")
	return [...GCP_BALANCER_RANGES, `${balancerAddress}/32`].join(',')
}

export interface GcpProxyBuildInput extends Pick<GcpBuildInput, 'target' | 'buildToken' | 'source' | 'imageName' | 'serviceAccount' | 'logsBucket'> {
	/** `gcpTrustedProxies`. */
	readonly trustedProxies: string
}

/** The build of one namespace's proxy, as `cloudBuildClient(…).createBuild` takes it. */
export function gcpProxyBuildRequest(input: GcpProxyBuildInput): CloudBuildRequest {
	if (!RANGES.test(input.trustedProxies)) throw new Error("gcp: the proxy's trusted ranges are not address blocks")
	const tag = gcpBuildTag(input.buildToken)
	const image = `${gcpImageRepository(input.target, input.imageName)}:${tag}`
	return {
		tag,
		source: input.source,
		builder: GCP_BUILDER,
		script: GCP_PROXY_BUILD_SCRIPT,
		variables: { DOCKER_BUILDKIT: '1', [BUILD_VARIABLES.image]: image, [TRUSTED_PROXIES]: input.trustedProxies },
		secrets: {},
		image,
		serviceAccount: input.serviceAccount,
		logsBucket: input.logsBucket,
		timeoutSeconds: GCP_BUILD_TIMEOUT_SECONDS,
		queueSeconds: GCP_BUILD_QUEUE_SECONDS,
	}
}
