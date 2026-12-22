// The Cloud Build calls a deploy makes (the Google Cloud idea's checklist, step 5): create a one-step build of an archive
// in Cloud Storage, read it, find it by its tag, cancel it, and read its log. Nothing here activates anything: a build
// pushes an image that runs nowhere until a deploy names it by digest, so a build may always be cancelled or left to
// finish.
//
// `builds.create` takes no idempotency token and no caller-chosen id. The build therefore carries a tag of the caller's,
// recorded before the call (the run checkpoint's `buildToken`, ADR-0044), and `findBuilds` finds it by that tag after a
// lost answer. A create that may have taken effect is never sent twice (`isUncertainCreate`).
//
// The digest of the pushed image is read from the build's own results, so a deploy needs no call to Artifact Registry.
//
// The log is an object of the installation's bucket, `log-<build id>.txt`, which Cloud Build adds to while the build
// runs. It is read by byte ranges with the bearer. No URL of an answer (`logUrl`) is followed. The log holds whatever the
// applications' install scripts print, for all applications together, so the bucket is the installation's to close: the
// build account writes it, Control's account reads it, nobody else by default, public access is prevented, and a lifecycle
// rule deletes a log after 30 days (Control keeps the run's own log).
//
// UNVERIFIED: the request and answer fields, the operation's metadata, the filter's form in the REST API and how soon a
// new build shows in it, how a cancel of a finished build is answered, the log object's name, its growth while the build
// runs and the answers to a range follow Google's published references and its own command line tool's behaviour; none
// was checked against a project.

import { z } from 'zod'
import { ARTIFACT_REPOSITORY, BUCKET, BUILD_ID, IMAGE_DIGEST, PROJECT_ID, REGION, SECRET_VERSION, SERVICE_ACCOUNT } from './forms'
import { googleAnswer, googleClient, type GoogleClientOptions, GoogleError, isNotFound, isObjectName, isThrottled } from './rest'
import type { StoredObject } from './storage'

/** A build's tag. */
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
/** An environment variable's name. */
const VARIABLE = /^[A-Z][A-Z0-9_]{0,127}$/
/** An image to push: `<region>-docker.pkg.dev/<project>/<repository>/<name>:<tag>`. */
const IMAGE =
	/^([a-z0-9-]{1,40})-docker\.pkg\.dev\/([a-z0-9-]{1,30})\/([a-z0-9-]{1,63})\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
/** The image a step runs in: a repository path with an optional tag or digest. */
const BUILDER = /^[a-z0-9][a-z0-9./_-]{0,254}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/
const GENERATION = /^[1-9]\d{0,18}$/
/** What a failed build names as its cause: `USER_BUILD_STEP`, `PUSH_FAILED`. */
const FAILURE_TYPE = /^[A-Z][A-Z0-9_]{0,62}$/
/** The most characters one argument and one variable's value may hold. */
const MAX_SCRIPT_LENGTH = 10_000
const MAX_VARIABLE_LENGTH = 65_536
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60
/** How many pages `findBuilds` reads: a filtered listing may answer an empty page with more to come. */
export const FIND_BUILD_PAGES = 10
/** The most one read of a build's log asks for. */
export const BUILD_LOG_PAGE_BYTES = 256 * 1024

/** Where the builds run: the installation's project and region. */
export interface CloudBuildScope {
	readonly projectId: string
	readonly region: string
}

/** One build: a bash script run once over the unpacked source, and one image pushed after it. */
export interface CloudBuildRequest {
	/** The caller's tag, recorded before the call: how the build is found again. */
	readonly tag: string
	/** The source archive, one version of it; Cloud Build unpacks it into `/workspace`. */
	readonly source: StoredObject
	/** The image the script runs in. It needs bash and Docker's client. */
	readonly builder: string
	/** The script as bash reads it; the client escapes it from Cloud Build's own substitutions. */
	readonly script: string
	/** Plain variables of the script: whoever reads the build reads them, so never a secret. */
	readonly variables: Readonly<Record<string, string>>
	/** Variables read from Secret Manager when the build starts: each one's secret version. The build records names only. */
	readonly secrets: Readonly<Record<string, string>>
	/** The image the script leaves in the Docker daemon, pushed under this name. */
	readonly image: string
	/** The account the build runs as. */
	readonly serviceAccount: string
	/** The bucket of the build's log: closed to everybody but the build account and Control's (the head of this file). */
	readonly logsBucket: string
	readonly timeoutSeconds: number
	/** How long the build may wait before it starts; past that it ends as `expired`. */
	readonly queueSeconds: number
}

/** Where a build stands: still moving, or one of its ends. */
export type CloudBuildState = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'timedOut' | 'expired'

export interface CloudBuild {
	readonly id: string
	readonly state: CloudBuildState
	/** What a failed build names as its cause, a name only; `null` when it names none. */
	readonly failure: string | null
	/** The images the build pushed, as they were named to it; empty until it succeeded. */
	readonly images: readonly { readonly name: string; readonly digest: string }[]
}

/** The next whole lines of a build's log. */
export interface BuildLogPage {
	readonly lines: readonly string[]
	/** The byte the next read starts from. */
	readonly cursor: number
	/** The log holds nothing more for now. */
	readonly atEnd: boolean
}

export interface CloudBuildClient {
	/** Creates a build. After an error for which `isUncertainCreate` holds, look for it by its tag; never create it again. */
	createBuild(request: CloudBuildRequest, signal?: AbortSignal): Promise<CloudBuild>
	/** The builds that carry `tag`. An empty answer is no proof that a create just sent did not take effect. */
	findBuilds(tag: string, signal?: AbortSignal): Promise<readonly CloudBuild[]>
	/** The build `id`; `null` when Cloud Build knows none. */
	getBuild(id: string, signal?: AbortSignal): Promise<CloudBuild | null>
	/**
	 * Cancels the build `id`; `null` when Cloud Build knows none. A refused cancel is checked: a build that has ended is
	 * answered as it is, and the refusal is thrown while it still runs.
	 */
	cancelBuild(id: string, signal?: AbortSignal): Promise<CloudBuild | null>
	/**
	 * The lines of the log of the build `id` from the byte `cursor` on; `null` while there is no log. A line without its
	 * end is held back until it has one, unless the build has `ended` and it is the last.
	 */
	readLog(logsBucket: string, id: string, cursor: number, ended: boolean, signal?: AbortSignal): Promise<BuildLogPage | null>
}

/** Whether a create that failed with `error` may have made a build. A refusal, for rate included, did not. */
export function isUncertainCreate(error: unknown): boolean {
	if (!(error instanceof GoogleError) || isThrottled(error)) return false
	return UNCERTAIN_CODES.has(error.code) || error.status === 408 || error.status >= 500
}

const UNCERTAIN_CODES: ReadonlySet<string> = new Set(['timeout', 'unreachable', 'aborted', 'invalid_answer', 'answer_too_large'])

const STATES = {
	PENDING: 'queued',
	QUEUED: 'queued',
	WORKING: 'running',
	SUCCESS: 'succeeded',
	FAILURE: 'failed',
	INTERNAL_ERROR: 'failed',
	TIMEOUT: 'timedOut',
	CANCELLED: 'canceled',
	EXPIRED: 'expired',
} as const satisfies Readonly<Record<string, CloudBuildState>>

const buildSchema = z.object({
	id: z.string().regex(BUILD_ID),
	// A status Google adds later, or an unknown one, is an `invalid_answer`, never a guess.
	status: z.enum(['PENDING', 'QUEUED', 'WORKING', 'SUCCESS', 'FAILURE', 'INTERNAL_ERROR', 'TIMEOUT', 'CANCELLED', 'EXPIRED']),
	tags: z.array(z.string()).optional(),
	failureInfo: z.object({ type: z.string().optional() }).optional(),
	results: z.object({ images: z.array(z.object({ name: z.string().optional(), digest: z.string().optional() })).optional() }).optional(),
})
const operationSchema = z.object({ metadata: z.object({ build: buildSchema }) })
const listSchema = z.object({ builds: z.array(buildSchema).optional(), nextPageToken: z.string().max(2048).optional() })

/** The build as the client answers it. An image without a name and a digest of its form is not one a deploy can use. */
function buildOf(raw: z.infer<typeof buildSchema>): CloudBuild {
	const failure = raw.failureInfo?.type
	return {
		id: raw.id,
		state: STATES[raw.status],
		failure: failure !== undefined && FAILURE_TYPE.test(failure) ? failure : null,
		images: (raw.results?.images ?? []).flatMap(({ name, digest }) =>
			name !== undefined && digest !== undefined && IMAGE_DIGEST.test(digest) ? [{ name, digest }] : []
		),
	}
}

function hasEnded(build: CloudBuild): boolean {
	return build.state !== 'queued' && build.state !== 'running'
}

/** Refuses a value of another form before anything is sent, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`Cloud Build: ${what} is not one this provider sends`)
}

function checkSeconds(seconds: number, what: string): void {
	if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) refuse(what)
}

/** The body of `builds.create` in `scope`, every field checked. */
function buildBody(scope: CloudBuildScope, request: CloudBuildRequest): Readonly<Record<string, unknown>> {
	const { source, variables, secrets } = request
	if (!TAG.test(request.tag)) refuse('the tag')
	if (!BUCKET.test(source.bucket) || !isObjectName(source.name) || !GENERATION.test(source.generation)) refuse('the source')
	if (!BUILDER.test(request.builder)) refuse('the builder')
	// Google replaces `$NAME` in an argument itself; `$$` is a dollar sign.
	const script = request.script.replaceAll('$', () => '$$')
	if (script === '' || script.length > MAX_SCRIPT_LENGTH) refuse('the script')
	const names = [...Object.keys(variables), ...Object.keys(secrets)]
	if (names.length > 100 || new Set(names).size !== names.length || !names.every((name) => VARIABLE.test(name))) refuse('a variable name')
	const env = Object.entries(variables).map(([name, value]) => {
		// Refused, not escaped: Google replaces `$NAME` in a variable too, and no value of this provider's holds one.
		if (value.length > MAX_VARIABLE_LENGTH || value.includes('$') || value.includes('\0')) refuse('a variable')
		return `${name}=${value}`
	})
	if (!Object.values(secrets).every((version) => SECRET_VERSION.test(version))) refuse('a secret version')
	const [, region, projectId, repository] = IMAGE.exec(request.image) ?? []
	if (region !== scope.region || projectId !== scope.projectId || repository === undefined || !ARTIFACT_REPOSITORY.test(repository)) {
		refuse('the image')
	}
	if (!SERVICE_ACCOUNT.test(request.serviceAccount) || !request.serviceAccount.endsWith(`@${scope.projectId}.iam.gserviceaccount.com`)) {
		refuse('the service account')
	}
	if (!BUCKET.test(request.logsBucket)) refuse('the log bucket')
	checkSeconds(request.timeoutSeconds, 'the timeout')
	checkSeconds(request.queueSeconds, 'the queue timeout')
	const secretNames = Object.keys(secrets)
	return {
		source: { storageSource: { bucket: source.bucket, object: source.name, generation: source.generation } },
		steps: [{
			name: request.builder,
			entrypoint: 'bash',
			args: ['-c', script],
			env,
			...(secretNames.length === 0 ? {} : { secretEnv: secretNames }),
		}],
		...(secretNames.length === 0
			? {}
			: { availableSecrets: { secretManager: Object.entries(secrets).map(([name, version]) => ({ versionName: version, env: name })) } }),
		images: [request.image],
		tags: [request.tag],
		serviceAccount: `projects/${scope.projectId}/serviceAccounts/${request.serviceAccount}`,
		logsBucket: `gs://${request.logsBucket}`,
		timeout: `${request.timeoutSeconds}s`,
		queueTtl: `${request.queueSeconds}s`,
		// A build under an account of the installation's own must write its log to a bucket of its own.
		options: { logging: 'GCS_ONLY', logStreamingOption: 'STREAM_ON', machineType: 'E2_STANDARD_2' },
	}
}

/** What a range answer says it holds: `bytes <first>-<last>/<total or *>`. */
const CONTENT_RANGE = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15}|\*)$/
const NEWLINE = 0x0a

/** Cloud Build in `scope`. */
export function cloudBuildClient(options: GoogleClientOptions, scope: CloudBuildScope): CloudBuildClient {
	if (!PROJECT_ID.test(scope.projectId)) refuse('the project')
	if (!REGION.test(scope.region)) refuse('the region')
	const google = googleClient(options)
	const path = ['projects', scope.projectId, 'locations', scope.region, 'builds']
	const project = ['projectId', scope.projectId] as const
	const buildPath = (id: string): readonly string[] => (BUILD_ID.test(id) ? [...path, id] : refuse('the build id'))

	const getBuild = async (id: string, signal?: AbortSignal): Promise<CloudBuild | null> => {
		const operation = 'CloudBuild.GetBuild'
		const request = { method: 'GET', service: 'cloudBuild', path: buildPath(id), query: [project, ['id', id]] } as const
		try {
			const build = await google.call(operation, request, buildSchema, signal)
			if (build.id !== id) throw new GoogleError(operation, 'invalid_answer', 200, false, 'id')
			return buildOf(build)
		} catch (error) {
			if (isNotFound(error)) return null
			throw error
		}
	}

	return {
		async createBuild(request, signal) {
			const body = buildBody(scope, request)
			const sent = { method: 'POST', service: 'cloudBuild', path, query: [project], body } as const
			const operation = await google.call('CloudBuild.CreateBuild', sent, operationSchema, signal)
			return buildOf(operation.metadata.build)
		},

		async findBuilds(tag, signal) {
			if (!TAG.test(tag)) refuse('the tag')
			const operation = 'CloudBuild.ListBuilds'
			const found: CloudBuild[] = []
			let pageToken: string | undefined
			for (let page = 0; page < FIND_BUILD_PAGES; page += 1) {
				const query = [
					project,
					['filter', `tags="${tag}"`],
					['pageSize', '10'],
					...(pageToken === undefined ? [] : [['pageToken', pageToken] as const]),
				] as const
				const answer = await google.call(operation, { method: 'GET', service: 'cloudBuild', path, query }, listSchema, signal)
				// The tag is checked here too: a filter read another way must not hand over another run's build.
				for (const build of answer.builds ?? []) if (build.tags?.includes(tag) === true) found.push(buildOf(build))
				pageToken = answer.nextPageToken === '' ? undefined : answer.nextPageToken
				if (pageToken === undefined) return found
			}
			// Part of a listing would read as "no such build".
			throw new GoogleError(operation, 'invalid_answer', 200, false, 'too many pages')
		},

		getBuild,

		async cancelBuild(id, signal) {
			const request = {
				method: 'POST',
				service: 'cloudBuild',
				path: buildPath(id),
				customMethod: 'cancel',
				body: { projectId: scope.projectId, id },
			} as const
			try {
				return buildOf(await google.call('CloudBuild.CancelBuild', request, buildSchema, signal))
			} catch (error) {
				if (isNotFound(error)) return null
				if (!(error instanceof GoogleError) || (error.status !== 400 && error.status !== 409)) throw error
				// The reference does not say how a finished build refuses a cancel, so the build says it.
				const build = await getBuild(id, signal)
				if (build === null || hasEnded(build)) return build
				throw error
			}
		},

		async readLog(logsBucket, id, cursor, ended, signal) {
			if (!BUCKET.test(logsBucket)) refuse('the log bucket')
			if (!BUILD_ID.test(id)) refuse('the build id')
			if (!Number.isSafeInteger(cursor) || cursor < 0) refuse('the cursor')
			const operation = 'CloudStorage.ReadBuildLog'
			let answer: Awaited<ReturnType<typeof googleAnswer>>
			try {
				answer = await googleAnswer(options, operation, {
					method: 'GET',
					service: 'cloudStorage',
					path: ['b', logsBucket, 'o'],
					objectName: `log-${id}.txt`,
					query: [['alt', 'media']],
					range: { first: cursor, last: cursor + BUILD_LOG_PAGE_BYTES - 1 },
				}, signal)
			} catch (error) {
				if (isNotFound(error)) return null
				// The range starts past what the log holds: nothing new.
				if (error instanceof GoogleError && error.status === 416) return { lines: [], cursor, atEnd: true }
				throw error
			}
			const bytes = answer.body
			if (bytes === null) throw new GoogleError(operation, 'answer_too_large', answer.status, false)
			const range = CONTENT_RANGE.exec(answer.headers.get('content-range') ?? '')
			// Any other bytes than those asked for would repeat or lose lines.
			if (answer.status !== 206 || range === null || Number(range[1]) !== cursor || Number(range[2]) !== cursor + bytes.byteLength - 1) {
				throw new GoogleError(operation, 'invalid_answer', answer.status, false, 'range')
			}
			const next = cursor + bytes.byteLength
			const atEnd = range[3] === '*' ? bytes.byteLength < BUILD_LOG_PAGE_BYTES : next >= Number(range[3])
			const wholeLines = bytes.lastIndexOf(NEWLINE) + 1
			// Everything goes out when the log ends here, and when one line fills the page: it would be read again for good.
			const used = (ended && atEnd) || (wholeLines === 0 && bytes.byteLength >= BUILD_LOG_PAGE_BYTES) ? bytes.byteLength : wholeLines
			const text = new TextDecoder().decode(bytes.subarray(0, used))
			const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n')
			return { lines, cursor: cursor + used, atEnd }
		},
	}
}
