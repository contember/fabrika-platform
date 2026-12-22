// The Container Registry calls a build makes (the Azure idea's checklist, step 6), over the Resource Manager client
// (ADR-0096): where to upload the source, a run of ACR Tasks scheduled on it, the run's state, its cancel and where its
// log is. Every name, tag and argument is checked before anything is sent, and a state Azure may add later is an
// `invalid_answer`, never a guess.
//
// `scheduleRun` takes no idempotency token and no caller-chosen id, and a run does not echo what it was asked to build:
// until it has succeeded (its output images then carry the caller's tag) it cannot be told from the registry's other
// runs, and every environment builds in the one registry. So a run whose schedule's answer was lost is NOT looked for:
// the caller records its marker first (the run checkpoint's `buildToken`, ADR-0044), fails the deploy when the answer
// names no run, and never schedules a second time under one token. The lost run's image is tagged with that token and
// runs nowhere. `listRuns` is for reading the registry's recent runs, not for that recovery.
//
// A run reaches its own registry as its caller. The installation's registry is in the `AbacRepositoryPermissions` mode,
// in which a quick run has no data plane access to it by default (Microsoft's page on ABAC repository permissions,
// "Effect on Quick Tasks"): it is scheduled with `credentials.sourceRegistry.identity: '[caller]'`, so its pull and push
// run as Control's identity, which the installation's template lets write the applications' repositories alone
// (`installation/template.ts`, `REPOSITORY_WRITER_ROLE`). Only the run request names that identity, and only the
// preview API version `2025-03-01-preview` carries the field: the stable `2019-04-01` has `loginMode` alone. So
// `scheduleRun` is the one call at a preview version (ADR-0096); every other call stays at the stable one.
//
// UNVERIFIED: the paths, the API versions, the request and answer fields and the run states follow the Container
// Registry Tasks REST reference (`2019-04-01`, and the `2025-03-01-preview` specification for `scheduleRun`); none was
// checked against a subscription. Whether a `202` answer of `scheduleRun` carries the run is not stated there: one
// without a run id is read as an answer that named none. That `[caller]` is the managed identity whose token
// authorized the request, and that the run then pushes with that identity's repository roles, is how `az acr build
// --source-acr-auth-id [caller]` reads; the first live build settles it.

import { z } from 'zod'
import { armClient, type ArmClientOptions, armResourcePath, type ArmScope, isNotFound } from './arm'

/** The stable API version of the registry's tasks and runs. */
export const ACR_API_VERSION = '2019-04-01'
/**
 * The API version of `scheduleRun` alone: the first that lets a run name the identity it reaches its own registry as
 * (`SourceRegistryCredentials.identity`). A preview, against ADR-0096's rule, because no stable version carries it.
 */
export const ACR_RUN_API_VERSION = '2025-03-01-preview'
/** The run reaches the registry as the identity whose token scheduled it: Control's. */
export const ACR_CALLER_IDENTITY = '[caller]'
const NAMESPACE = 'Microsoft.ContainerRegistry'

/**
 * A registry's name: 5 to 50 letters and digits, lowercase as its login server spells it. The one form of the package:
 * the codecs read it from here.
 */
export const REGISTRY = /^[a-z0-9]{5,50}$/
/** A run's id, which the registry chooses. The codecs read this form too. */
export const RUN_ID = /^(?=.{1,64}$)[A-Za-z0-9](?:-?[A-Za-z0-9])*$/
/** A repository's name: lowercase words joined by `.`, `_`, `-` or `/`, at most 255. */
const REPOSITORY = /^(?=.{1,255}$)[a-z0-9]+(?:[._/-][a-z0-9]+)*$/
/** An image's tag. */
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
/** An image's digest. */
const DIGEST = /^sha256:[0-9a-f]{64}$/
/** The path the registry names for an uploaded source: segments of unreserved characters, none of them dots. */
const RELATIVE_PATH = /^(?=.{1,1024}$)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/
/** A `Dockerfile`'s path inside the source, of the same form. */
const DOCKERFILE_PATH = RELATIVE_PATH
/** A build argument's or a task value's name. */
const ARGUMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
/** The most a build argument's or a task value's text may hold. */
const MAX_ARGUMENT_BYTES = 8 * 1024
/** A task value may hold more: a rendered `Dockerfile`, encoded. */
const MAX_VALUE_BYTES = 64 * 1024
/** The run timeouts the registry takes, in seconds. */
export const ACR_MIN_TIMEOUT_SECONDS = 300
export const ACR_MAX_TIMEOUT_SECONDS = 28_800
/** The most runs one `listRuns` asks for. */
export const ACR_MAX_LISTED_RUNS = 100

/** A value handed to a run: a build argument, or a value a task's steps read. */
export interface AcrArgument {
	readonly name: string
	readonly value: string
	/**
	 * Kept out of the run's log, and no more than that. A build argument marked secret still lands in the image's
	 * history: a credential never travels as an argument of a `dockerBuild`, only as a task's value that a step hands
	 * to the build as a BuildKit secret.
	 */
	readonly secret: boolean
}

interface AcrRunCommon {
	/** The uploaded source, as `sourceUploadUrl` named it. */
	readonly sourcePath: string
	readonly timeoutSeconds: number
	/** The cores of the run's agent; the registry's default when absent. */
	readonly cpu?: number
}

/** One `docker build` of a `Dockerfile` in the source, pushed under `images` (`<repository>:<tag>`). */
export interface AcrDockerBuild extends AcrRunCommon {
	readonly kind: 'dockerBuild'
	readonly dockerfilePath: string
	readonly images: readonly { readonly repository: string; readonly tag: string }[]
	readonly arguments: readonly AcrArgument[]
	readonly noCache?: boolean
}

/** A multi-step task whose definition travels with the request: its YAML, and the values its steps read. */
export interface AcrEncodedTask extends AcrRunCommon {
	readonly kind: 'encodedTask'
	/** The task's YAML as text; the client encodes it. */
	readonly taskYaml: string
	readonly values: readonly AcrArgument[]
}

export type AcrRunRequest = AcrDockerBuild | AcrEncodedTask

/** Where a run stands: still moving, or one of its ends. */
export type AcrRunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'timedOut'

export interface AcrImage {
	readonly repository: string
	readonly tag: string
	readonly digest: string
}

export interface AcrRun {
	readonly runId: string
	readonly state: AcrRunState
	/** The images the run pushed, each with its tag and digest; empty until it succeeded. */
	readonly images: readonly AcrImage[]
}

export interface AcrClient {
	/**
	 * A location to upload one source archive to: `uploadUrl`, a signed blob URL (a credential: never logged or
	 * persisted), and `relativePath`, the name `scheduleRun` builds it under.
	 */
	sourceUploadUrl(signal?: AbortSignal): Promise<{ readonly uploadUrl: string; readonly relativePath: string }>
	/**
	 * Schedules a run. `null` when the registry accepted the request without naming a run: that run cannot be found
	 * again (the note at the head of this file), so the caller fails its deploy.
	 */
	scheduleRun(request: AcrRunRequest, signal?: AbortSignal): Promise<AcrRun | null>
	/** One run; `null` when the registry knows none of that id. */
	getRun(runId: string, signal?: AbortSignal): Promise<AcrRun | null>
	/**
	 * The registry's newest runs, at most `top` (1 to `ACR_MAX_LISTED_RUNS`), newest first as the registry lists them.
	 * A run the client cannot read (a state added later, an id of another form) is left out, never a failure of the
	 * whole listing. The runs are every environment's, and nothing in one says which deploy scheduled it.
	 */
	listRuns(top: number, signal?: AbortSignal): Promise<readonly AcrRun[]>
	/** Asks a run to stop. `false` when the registry knows none of that id: it needs no cancel. */
	cancelRun(runId: string, signal?: AbortSignal): Promise<boolean>
	/** A signed URL of the run's log blob (a credential, as the upload URL); `null` when the run is unknown. */
	runLogUrl(runId: string, signal?: AbortSignal): Promise<string | null>
}

/** The run states the reference lists. */
const STATUS = z.enum(['Queued', 'Started', 'Running', 'Succeeded', 'Failed', 'Error', 'Canceled', 'Timeout'])

const STATES: Readonly<Record<z.infer<typeof STATUS>, AcrRunState>> = {
	Queued: 'queued',
	Started: 'running',
	Running: 'running',
	Succeeded: 'succeeded',
	Failed: 'failed',
	Error: 'failed',
	Canceled: 'canceled',
	Timeout: 'timedOut',
}

const runSchema = z.object({
	properties: z.object({
		runId: z.string().regex(RUN_ID),
		status: STATUS,
		outputImages: z
			.array(z.object({ repository: z.string().optional(), tag: z.string().optional(), digest: z.string().optional() }))
			.max(64)
			.nullish(),
	}),
})

/** A run as the client answers it. An output image without a tag and digest of the expected form is not one a deploy can use. */
function runOf(resource: z.infer<typeof runSchema>): AcrRun {
	const images: AcrImage[] = []
	for (const { repository, tag, digest } of resource.properties.outputImages ?? []) {
		if (repository === undefined || tag === undefined || digest === undefined) continue
		if (REPOSITORY.test(repository) && TAG.test(tag) && DIGEST.test(digest)) images.push({ repository, tag, digest })
	}
	return { runId: resource.properties.runId, state: STATES[resource.properties.status], images }
}

/** A scheduled run, or an answer that named none. */
const scheduledSchema = z.union([runSchema, z.object({ properties: z.undefined().optional() })])

const uploadSchema = z.object({ uploadUrl: z.string().min(1).max(4096), relativePath: z.string().regex(RELATIVE_PATH) })
const logSchema = z.object({ logLink: z.string().min(1).max(4096) })
const listSchema = z.object({ value: z.array(z.unknown()).max(ACR_MAX_LISTED_RUNS) })
const anything = z.object({}).passthrough()

function checkArguments(kind: string, list: readonly AcrArgument[], maxBytes: number): void {
	if (list.length > 64) throw new Error(`ACR: more ${kind} than a run takes`)
	const names = new Set<string>()
	for (const argument of list) {
		if (!ARGUMENT_NAME.test(argument.name) || names.has(argument.name)) {
			throw new Error(`ACR: a name among the ${kind} is not one, or is there twice`)
		}
		if (new TextEncoder().encode(argument.value).byteLength > maxBytes) {
			throw new Error(`ACR: a value among the ${kind} is too long`)
		}
		names.add(argument.name)
	}
}

/** The request body of `scheduleRun` for `request`, every field checked. Linux on amd64: what Container Apps runs. */
function runRequestBody(request: AcrRunRequest): Readonly<Record<string, unknown>> {
	if (!RELATIVE_PATH.test(request.sourcePath)) throw new Error('ACR: the source path is not one the registry names')
	const timeout = request.timeoutSeconds
	if (!Number.isInteger(timeout) || timeout < ACR_MIN_TIMEOUT_SECONDS || timeout > ACR_MAX_TIMEOUT_SECONDS) {
		throw new Error('ACR: the timeout is not one the registry takes')
	}
	if (request.cpu !== undefined && (!Number.isInteger(request.cpu) || request.cpu < 1 || request.cpu > 8)) {
		throw new Error('ACR: the agent cores are not a count the registry takes')
	}
	const common = {
		sourceLocation: request.sourcePath,
		timeout,
		platform: { os: 'Linux', architecture: 'amd64' },
		...(request.cpu === undefined ? {} : { agentConfiguration: { cpu: request.cpu } }),
		credentials: { sourceRegistry: { identity: ACR_CALLER_IDENTITY } },
	}
	if (request.kind === 'dockerBuild') {
		if (!DOCKERFILE_PATH.test(request.dockerfilePath)) throw new Error('ACR: the Dockerfile path is not a path inside the source')
		if (request.images.length === 0 || request.images.length > 8) throw new Error('ACR: a build pushes one to eight images')
		for (const image of request.images) {
			if (!REPOSITORY.test(image.repository) || !TAG.test(image.tag)) throw new Error('ACR: an image is not a repository and a tag')
		}
		checkArguments('build arguments', request.arguments, MAX_ARGUMENT_BYTES)
		return {
			type: 'DockerBuildRequest',
			...common,
			dockerFilePath: request.dockerfilePath,
			imageNames: request.images.map((image) => `${image.repository}:${image.tag}`),
			isPushEnabled: true,
			noCache: request.noCache === true,
			arguments: request.arguments.map((argument) => ({ name: argument.name, value: argument.value, isSecret: argument.secret })),
		}
	}
	const yaml = new TextEncoder().encode(request.taskYaml)
	if (yaml.byteLength === 0 || yaml.byteLength > 64 * 1024) throw new Error('ACR: the task definition is empty or too long')
	checkArguments('task values', request.values, MAX_VALUE_BYTES)
	return {
		type: 'EncodedTaskRunRequest',
		...common,
		encodedTaskContent: Buffer.from(yaml).toString('base64'),
		values: request.values.map((value) => ({ name: value.name, value: value.value, isSecret: value.secret })),
	}
}

/** A client of `registry`'s tasks in `scope`. It builds its own Resource Manager client, so it reaches no other provider. */
export function acrClient(options: ArmClientOptions, scope: ArmScope, registry: string): AcrClient {
	if (!REGISTRY.test(registry)) throw new Error('ACR: the registry is not a name')
	const arm = armClient(options)
	const path = (...segments: string[]): string => armResourcePath(scope, NAMESPACE, ['registries', registry, ...segments])
	const runPath = (runId: string, ...segments: string[]): string => {
		if (!RUN_ID.test(runId)) throw new Error('ACR: the run id is not one the registry names')
		return path('runs', runId, ...segments)
	}
	return {
		async sourceUploadUrl(signal) {
			const request = { method: 'POST', path: path('listBuildSourceUploadUrl'), apiVersion: ACR_API_VERSION } as const
			const { value } = await arm.call('Registries.GetBuildSourceUploadUrl', request, uploadSchema, signal)
			return value
		},
		async scheduleRun(request, signal) {
			const body = runRequestBody(request)
			const sent = { method: 'POST', path: path('scheduleRun'), apiVersion: ACR_RUN_API_VERSION, body } as const
			const { value } = await arm.call('Registries.ScheduleRun', sent, scheduledSchema, signal)
			return value.properties === undefined ? null : runOf({ properties: value.properties })
		},
		async getRun(runId, signal) {
			const request = { method: 'GET', path: runPath(runId), apiVersion: ACR_API_VERSION } as const
			try {
				const { value } = await arm.call('Runs.Get', request, runSchema, signal)
				return runOf(value)
			} catch (error) {
				if (isNotFound(error)) return null
				throw error
			}
		},
		async listRuns(top, signal) {
			if (!Number.isInteger(top) || top < 1 || top > ACR_MAX_LISTED_RUNS) throw new Error('ACR: the number of runs to list is out of range')
			const request = { method: 'GET', path: path('runs'), apiVersion: ACR_API_VERSION, query: [['$top', String(top)]] } as const
			const { value } = await arm.call('Runs.List', request, listSchema, signal)
			return value.value.flatMap((entry) => {
				const run = runSchema.safeParse(entry)
				return run.success ? [runOf(run.data)] : []
			})
		},
		async cancelRun(runId, signal) {
			const request = { method: 'POST', path: runPath(runId, 'cancel'), apiVersion: ACR_API_VERSION } as const
			try {
				await arm.call('Runs.Cancel', request, anything, signal)
				return true
			} catch (error) {
				if (isNotFound(error)) return false
				throw error
			}
		},
		async runLogUrl(runId, signal) {
			const request = { method: 'POST', path: runPath(runId, 'listLogSasUrl'), apiVersion: ACR_API_VERSION } as const
			try {
				const { value } = await arm.call('Runs.GetLogSasUrl', request, logSchema, signal)
				return value.logLink
			} catch (error) {
				if (isNotFound(error)) return null
				throw error
			}
		},
	}
}
