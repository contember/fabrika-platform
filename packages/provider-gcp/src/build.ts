// The build of one deploy (the Google Cloud idea's checklist, step 7): a Cloud Build build over the archive Control
// uploaded (`google/storage.ts`), pinned by its generation, which builds the `Dockerfile` that `containerImage` rendered
// from the contract's recipe and pushes the image under a tag of this run. The deploy then reads the image's digest from
// the build's results by that name, never from its log.
//
// The script is one constant: every value of a run travels as a variable of the build, so nothing a run carries is ever
// spliced into a shell line. The source-map bearer, when the recipe uploads maps, is a Secret Manager version the build
// names and Google reads at its start; it reaches the image build as a BuildKit secret (`SOURCE_MAP_UPLOAD_SECRET`),
// never as a build argument or a layer.
//
// Cloud Build unpacks the archive into `/workspace`, which holds the commit's tree at its root (Control's rewrite drops
// GitHub's one top-level directory). The `Dockerfile` sits outside it, beside an ignore file of its own that ignores
// nothing (`<Dockerfile>.dockerignore`, which BuildKit reads before the context's), so the application's own
// `.dockerignore` filters nothing.
//
// The image build runs the application's code (its install scripts), which must not reach the build's own identity: the
// one build account reads every application's archive and pushes every image. `docker build` therefore never gets
// `--network=cloudbuild`, the network Google documents as the one that serves the account's tokens. That is not yet
// shown to be enough: Google's published local builder (`cloud-build-local`, `metadata/metadata.go`) redirects every
// connection to `169.254.169.254:80` to its token server, whatever network it comes from, and the hosted service may do
// the same. NO application is deployed through this build before the live check in `docs/ideas/gcp-provider.md`
// ("Before the first deploy") has passed.
//
// UNVERIFIED: that `gcr.io/cloud-builders/docker` carries bash, `base64` and a Docker with BuildKit's
// `--secret id=…,env=…`, that `$$` is a dollar sign before a brace too, that a build outside the `cloudbuild` network
// reaches no token, and that a secret variable reaches bash's script follow Google's documentation; none was checked
// against a project. Until they are, a deploy passes no bearer (as the AWS and Azure deploys do).

import { SOURCE_MAP_UPLOAD_SECRET } from '@fabrika/app/build'
import type { GcpAppTarget } from './codecs'
import { type CloudBuild, type CloudBuildClient, type CloudBuildRequest, isUncertainCreate } from './google/cloud-build'
import { IMAGE_DIGEST } from './google/forms'
import { GoogleError, isThrottled, MAX_RETRY_WAIT_MS } from './google/rest'
import type { StoredObject } from './google/storage'

/** The variables the script reads. */
export const BUILD_VARIABLES = {
	dockerfile: 'FABRIKA_DOCKERFILE',
	image: 'FABRIKA_IMAGE',
	sourceMapKey: 'FABRIKA_SOURCE_MAP_UPLOAD_KEY',
} satisfies Readonly<Record<string, string>>

/** Google's own image with Docker's client, which its workers hold already. The base images are the recipe's, pinned there. */
export const GCP_BUILDER = 'gcr.io/cloud-builders/docker'

/** The script of every application build. */
export const GCP_BUILD_SCRIPT = [
	'set -euo pipefail',
	`printf '%s' "$${BUILD_VARIABLES.dockerfile}" | base64 --decode > /tmp/fabrika-Dockerfile`,
	// One comment line, so the file cannot read as absent and the context's own ignore file never applies.
	"printf '%s\\n' '# The platform builds the whole archive, so nothing is ignored.' > /tmp/fabrika-Dockerfile.dockerignore",
	// The secret flag only when the bearer is set: unquoted, the expansion is two words or none.
	`docker build --platform linux/amd64 --file /tmp/fabrika-Dockerfile \${${BUILD_VARIABLES.sourceMapKey}:+--secret id=${SOURCE_MAP_UPLOAD_SECRET},env=${BUILD_VARIABLES.sourceMapKey}} --tag "$${BUILD_VARIABLES.image}" /workspace`,
].join('\n')

/** How long one build may run, and how long it may wait before it starts. */
export const GCP_BUILD_TIMEOUT_SECONDS = 60 * 60
export const GCP_BUILD_QUEUE_SECONDS = 15 * 60
/** The largest rendered `Dockerfile` a build takes, before its base64. */
export const MAX_DOCKERFILE_BYTES = 32 * 1024

const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** An image's name inside the repository: lowercase words joined by `.`, `_`, `__` or hyphens, in segments. */
const IMAGE_NAME = /^(?=.{1,128}$)[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/

/** The tag of a run's build and of the image it pushes: its build token, so both can be found whatever happened to an answer. */
export function gcpBuildTag(buildToken: string): string {
	if (!TOKEN.test(buildToken)) refuse('the build token')
	return `run-${buildToken}`
}

/** The image `imageName` in the installation's repository, without a tag or digest. */
export function gcpImageRepository(target: Pick<GcpAppTarget, 'projectId' | 'region' | 'repository'>, imageName: string): string {
	if (!IMAGE_NAME.test(imageName)) refuse('the image name')
	return `${target.region}-docker.pkg.dev/${target.projectId}/${target.repository}/${imageName}`
}

export interface GcpBuildInput {
	readonly target: Pick<GcpAppTarget, 'projectId' | 'region' | 'repository'>
	/** The run's build token (`GcpRunCheckpoint.buildToken`), recorded before the create. */
	readonly buildToken: string
	/** The uploaded archive, as `storagePartWriter(…).stored()` names it. */
	readonly source: StoredObject
	/** The `Dockerfile` `containerImage` rendered. */
	readonly dockerfile: string
	/** The application environment's own image name. */
	readonly imageName: string
	/** The installation's build account: it reads the source, writes the log and pushes images, nothing more. */
	readonly serviceAccount: string
	readonly logsBucket: string
	/** The Secret Manager version of the source-map bearer, when the recipe uploads maps. */
	readonly sourceMapKeyVersion: string | null
}

/** Refuses an input this module cannot create a build with, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`Google Cloud build: ${what} is not one this provider builds with`)
}

/** The build of one application, as `cloudBuildClient(…).createBuild` takes it. */
export function gcpBuildRequest(input: GcpBuildInput): CloudBuildRequest {
	const dockerfile = new TextEncoder().encode(input.dockerfile)
	if (dockerfile.byteLength === 0 || dockerfile.byteLength > MAX_DOCKERFILE_BYTES) refuse('the Dockerfile')
	const tag = gcpBuildTag(input.buildToken)
	const image = `${gcpImageRepository(input.target, input.imageName)}:${tag}`
	return {
		tag,
		source: input.source,
		builder: GCP_BUILDER,
		script: GCP_BUILD_SCRIPT,
		variables: { DOCKER_BUILDKIT: '1', [BUILD_VARIABLES.dockerfile]: dockerfile.toBase64(), [BUILD_VARIABLES.image]: image },
		secrets: input.sourceMapKeyVersion === null ? {} : { [BUILD_VARIABLES.sourceMapKey]: input.sourceMapKeyVersion },
		image,
		serviceAccount: input.serviceAccount,
		logsBucket: input.logsBucket,
		timeoutSeconds: GCP_BUILD_TIMEOUT_SECONDS,
		queueSeconds: GCP_BUILD_QUEUE_SECONDS,
	}
}

/**
 * The script of an image of the platform's own code: the recipe `dockerfile` of the archived commit, with `dataFile`
 * beside the commit at the archive's root. Docker reads a build argument without a value from the environment.
 */
export function gcpRecipeScript(dockerfile: string, dataFile: string, buildArguments: readonly string[]): string {
	const named = buildArguments.map((name) => `--build-arg ${name} `).join('')
	return [
		'set -euo pipefail',
		// A commit from before the recipe, or an archive without its data file, fails here by name.
		...[dataFile, dockerfile].map((path) => `test -f /workspace/${path} || { echo 'the archive holds no ${path}' >&2; exit 1; }`),
		`docker build --platform linux/amd64 ${named}--file /workspace/${dockerfile} --tag "$${BUILD_VARIABLES.image}" /workspace`,
	].join('\n')
}

/** The build of such an image, `variables` holding the script's build arguments. */
export function gcpRecipeBuildRequest(
	input: Pick<GcpBuildInput, 'target' | 'buildToken' | 'source' | 'imageName' | 'serviceAccount' | 'logsBucket'>,
	script: string,
	variables: Readonly<Record<string, string>>,
): CloudBuildRequest {
	const tag = gcpBuildTag(input.buildToken)
	const image = `${gcpImageRepository(input.target, input.imageName)}:${tag}`
	return {
		tag,
		source: input.source,
		builder: GCP_BUILDER,
		script,
		variables: { DOCKER_BUILDKIT: '1', [BUILD_VARIABLES.image]: image, ...variables },
		secrets: {},
		image,
		serviceAccount: input.serviceAccount,
		logsBucket: input.logsBucket,
		timeoutSeconds: GCP_BUILD_TIMEOUT_SECONDS,
		queueSeconds: GCP_BUILD_QUEUE_SECONDS,
	}
}

/** The digest `build` pushed the image of `request` under. */
export function gcpBuiltDigest(request: Pick<CloudBuildRequest, 'image' | 'tag'>, build: CloudBuild): string {
	const pushed = build.images.find((image) => image.name === request.image)
	if (pushed === undefined || !IMAGE_DIGEST.test(pushed.digest)) {
		throw new Error(`Google Cloud build: build ${build.id} pushed no image tagged ${request.tag}`)
	}
	return pushed.digest
}

/** The image `build` pushed for `request`, by digest: what the migration and the Deployment run. */
export function gcpBuiltImage(request: Pick<CloudBuildRequest, 'image' | 'tag'>, build: CloudBuild): string {
	return `${request.image.slice(0, -(request.tag.length + 1))}@${gcpBuiltDigest(request, build)}`
}

/** How often a create refused for rate is sent in all, and how often a build whose create's answer was lost is looked for. */
export const GCP_CREATE_ATTEMPTS = 4
export const GCP_FIND_ATTEMPTS = 5
/** The wait before the first repeat, doubled for each further one; a create waits longer when Google's refusal asks for it. */
const REPEAT_BACKOFF_MS = 1000

/**
 * Creates the build once. A create refused for rate was not processed and is sent again. One that may have taken effect
 * is never repeated: its build is looked for by its tag, and when none shows, the create's own error is thrown. The build
 * may still exist then: its image runs nowhere, and a run given up looks for it again to cancel it.
 */
export async function startGcpBuild(
	client: Pick<CloudBuildClient, 'createBuild' | 'findBuilds'>,
	request: CloudBuildRequest,
	sleep: (ms: number, signal: AbortSignal) => Promise<void>,
	signal: AbortSignal,
): Promise<CloudBuild> {
	for (let sent = 1;; sent += 1) {
		try {
			return await client.createBuild(request, signal)
		} catch (error) {
			if (signal.aborted) throw error
			if (isUncertainCreate(error)) return await lostBuild(client, request.tag, error, sleep, signal)
			if (!isThrottled(error) || sent >= GCP_CREATE_ATTEMPTS) throw error
			const asked = Math.min((error instanceof GoogleError ? error.retryAfterMs : undefined) ?? 0, MAX_RETRY_WAIT_MS)
			await sleep(Math.max(asked, REPEAT_BACKOFF_MS * 2 ** (sent - 1)), signal)
		}
	}
}

/** The build tagged `tag`, or `lost`, the error its create ended with. */
async function lostBuild(
	client: Pick<CloudBuildClient, 'findBuilds'>,
	tag: string,
	lost: unknown,
	sleep: (ms: number, signal: AbortSignal) => Promise<void>,
	signal: AbortSignal,
): Promise<CloudBuild> {
	for (let looked = 1; looked <= GCP_FIND_ATTEMPTS; looked += 1) {
		// A listing may lag the create, so the first look waits too.
		await sleep(REPEAT_BACKOFF_MS * 2 ** (looked - 1), signal)
		try {
			const [build] = await client.findBuilds(tag, signal)
			if (build !== undefined) return build
		} catch {
			// A failed look says nothing about the build; the next one asks again.
			if (signal.aborted) throw lost
		}
	}
	throw lost
}
