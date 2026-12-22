// The build of one deploy (the Azure idea's checklist, step 6): a run of the installation's registry over the archive
// Control uploaded (`azure/blob-upload.ts`), which builds the `Dockerfile` that `containerImage` rendered from the
// contract's recipe and pushes the image to the environment's repository under a tag of this run. The deploy then
// reads the image's digest from the run's output images by that tag, never from the run's log.
//
// The run is a multi-step task, not the registry's one-step Docker build: that build takes arguments only, and an
// argument lands in the image's history, where the source-map bearer must never be. A task's build step takes
// `docker build`'s own flags, so the bearer reaches the build as a BuildKit secret (`SOURCE_MAP_UPLOAD_SECRET`).
//
// The task's YAML is one of two constants (with the secret and without). The registry renders a task's values into the
// YAML as text before it reads it, so every value is held to a form that cannot leave its quotes: the image's
// repository and tag, the `Dockerfile` in base64, and a bearer of URL-safe characters only (another is refused, never
// escaped).
//
// The `Dockerfile` is written into the source's root beside an ignore file of its own
// (`<Dockerfile>.dockerignore`, which BuildKit reads before the context's), which ignores exactly those two files: the
// application's own `.dockerignore` filters nothing and the image holds neither.
//
// UNVERIFIED, all from Microsoft's documentation of ACR Tasks and none checked against a registry: that a task's
// steps share the source as their working directory; that the `bash` alias image carries `base64`; that a `build`
// step passes `--secret` and `--file` through and honours `DOCKER_BUILDKIT=1` from its `env`; that a secret value is
// kept out of the run's log when a step's `env` holds it; that a `cmd` step leaves `$FABRIKA_DOCKERFILE` to its shell;
// and the `{{.Values.…}}` and `$Registry` forms. The bearer has two more places to be looked for on the first live
// run: what a `GET` of the run shows of its values, and what the registry keeps of the task's content. Until all three
// are seen, a deploy passes no bearer (as the AWS deploy does), and its form (`BEARER`) is to be checked against the
// key Control mints before one is passed. The first step removes the two generated names before it writes them, so
// a link a repository commits under either does not redirect the write.

import { SOURCE_MAP_UPLOAD_SECRET } from '@fabrika/app/build'
import type { AcrEncodedTask } from './azure/acr'

/** The values the task reads. */
export const BUILD_VALUES = {
	dockerfile: 'dockerfile',
	image: 'image',
	sourceMapKey: 'sourceMapKey',
} satisfies Readonly<Record<string, string>>

/** The `Dockerfile` and its ignore file in the source's root, under names no repository holds by accident. */
export const BUILD_DOCKERFILE = 'fabrika.generated.Dockerfile'
const BUILD_IGNORE = `${BUILD_DOCKERFILE}.dockerignore`
/** The variable the build step hands the bearer to BuildKit in. */
const SOURCE_MAP_KEY_VARIABLE = 'FABRIKA_SOURCE_MAP_UPLOAD_KEY'

/** How long one build may run, and the cores of its agent. */
export const AZURE_BUILD_TIMEOUT_SECONDS = 60 * 60
export const AZURE_BUILD_CPU = 2
/** The largest rendered `Dockerfile` a build takes, before its base64. */
export const MAX_DOCKERFILE_BYTES = 32 * 1024

const REPOSITORY = /^(?=.{1,255}$)[a-z0-9]+(?:[._/-][a-z0-9]+)*$/
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** A bearer the YAML's quotes and the step's `NAME=value` hold as it is: URL-safe characters only. */
const BEARER = /^[A-Za-z0-9._~-]{16,512}$/

function taskYaml(withSecret: boolean): string {
	const image = `$Registry/{{.Values.${BUILD_VALUES.image}}}`
	const secret = withSecret ? `--secret id=${SOURCE_MAP_UPLOAD_SECRET},env=${SOURCE_MAP_KEY_VARIABLE} ` : ''
	return [
		'version: v1.1.0',
		// Without it the registry stops every step after ten minutes, whatever the run's own limit is.
		`stepTimeout: ${AZURE_BUILD_TIMEOUT_SECONDS}`,
		'steps:',
		// The ignore file first (the two names, so it cannot read as absent), then the Dockerfile from its base64.
		`  - cmd: bash -c 'rm -rf -- ${BUILD_DOCKERFILE} ${BUILD_IGNORE} && printf "%s\\n" "${BUILD_DOCKERFILE}" "${BUILD_IGNORE}" > ${BUILD_IGNORE} && printf "%s" "$FABRIKA_DOCKERFILE" | base64 -d > ${BUILD_DOCKERFILE}'`,
		'    env:',
		`      - 'FABRIKA_DOCKERFILE={{.Values.${BUILD_VALUES.dockerfile}}}'`,
		`  - build: ${secret}--file ${BUILD_DOCKERFILE} --tag ${image} .`,
		'    env:',
		'      - DOCKER_BUILDKIT=1',
		...(withSecret ? [`      - '${SOURCE_MAP_KEY_VARIABLE}={{.Values.${BUILD_VALUES.sourceMapKey}}}'`] : []),
		'  - push:',
		`      - '${image}'`,
		'',
	].join('\n')
}

/** The task of every application build, without and with the source-map bearer. */
export const AZURE_BUILD_TASK = taskYaml(false)
export const AZURE_BUILD_TASK_WITH_SECRET = taskYaml(true)

/** The image tag of a run: its build token, so a repeated deploy step names the same image. A run whose schedule's answer was lost is not looked for. */
export function azureImageTag(buildToken: string): string {
	if (!TOKEN.test(buildToken)) throw new Error('Azure build: the build token is not a UUID')
	return `run-${buildToken}`
}

export interface AzureBuildInput {
	/** The run's build token (`AzureRunCheckpoint.buildToken`), recorded before the schedule. */
	readonly buildToken: string
	/** The uploaded archive, as `acrClient(…).sourceUploadUrl` named it. */
	readonly sourcePath: string
	/** The `Dockerfile` `containerImage` rendered. */
	readonly dockerfile: string
	/** The environment's repository (`AzureEnvironmentResources.repository`). */
	readonly repository: string
	/** The source-map bearer, when the recipe uploads maps. A credential: it travels as a secret value of the run. */
	readonly sourceMapKey: string | null
}

/** Refuses an input this module cannot schedule a build with, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`Azure build: ${what} is not one this provider builds with`)
}

/** The run of one application build, as `acrClient(…).scheduleRun` takes it. */
export function azureBuildRun(input: AzureBuildInput): AcrEncodedTask {
	if (!REPOSITORY.test(input.repository)) refuse('the repository')
	const dockerfile = new TextEncoder().encode(input.dockerfile)
	if (dockerfile.byteLength === 0 || dockerfile.byteLength > MAX_DOCKERFILE_BYTES) refuse('the Dockerfile')
	if (input.sourceMapKey !== null && !BEARER.test(input.sourceMapKey)) refuse('the source-map key')
	const values = [
		{ name: BUILD_VALUES.dockerfile, value: Buffer.from(dockerfile).toString('base64'), secret: false },
		{ name: BUILD_VALUES.image, value: `${input.repository}:${azureImageTag(input.buildToken)}`, secret: false },
	]
	const secrets = input.sourceMapKey === null ? [] : [{ name: BUILD_VALUES.sourceMapKey, value: input.sourceMapKey, secret: true }]
	return {
		kind: 'encodedTask',
		sourcePath: input.sourcePath,
		timeoutSeconds: AZURE_BUILD_TIMEOUT_SECONDS,
		cpu: AZURE_BUILD_CPU,
		taskYaml: input.sourceMapKey === null ? AZURE_BUILD_TASK : AZURE_BUILD_TASK_WITH_SECRET,
		values: [...values, ...secrets],
	}
}
