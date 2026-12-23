// Cloud Build's client against the fake Google APIs: what a create sends, how a build is found, read and cancelled, and
// how its log is read by ranges.

import { describe, expect, test } from 'bun:test'
import { BUILD_LOG_PAGE_BYTES, cloudBuildClient, type CloudBuildRequest, FIND_BUILD_PAGES, isUncertainCreate } from '../google/cloud-build'
import { type GoogleClientOptions, GoogleError } from '../google/rest'
import { FAKE_GOOGLE_TOKEN, fakeGoogle, googleError } from './helpers/fake-google'

const SCOPE = { projectId: 'fabrika-prod', region: 'europe-west3' }
const BUILDS = 'https://cloudbuild.googleapis.com/v1/projects/fabrika-prod/locations/europe-west3/builds'
const ID = '7f0c2f0e-5a3b-4c1d-9e8f-0123456789ab'
const TAG = 'run-019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
const DIGEST = `sha256:${'a'.repeat(64)}`
const IMAGE = `europe-west3-docker.pkg.dev/fabrika-prod/fabrika/notes-prod:${TAG}`
const VERSION = 'projects/fabrika-prod/secrets/source-map-key/versions/3'

const REQUEST: CloudBuildRequest = {
	tag: TAG,
	source: { bucket: 'fabrika-sources', name: 'sources/notes/prod/a.tar.gz', generation: '1760000000000001' },
	builder: 'gcr.io/cloud-builders/docker',
	script: 'echo "$FABRIKA_IMAGE" ${KEY:+set}',
	variables: { FABRIKA_IMAGE: IMAGE },
	secrets: {},
	image: IMAGE,
	serviceAccount: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com',
	logsBucket: 'fabrika-build-logs',
	timeoutSeconds: 3600,
	queueSeconds: 900,
}

const working = { id: ID, status: 'WORKING', tags: [TAG] }

async function failure(call: Promise<unknown>): Promise<GoogleError> {
	try {
		await call
	} catch (error) {
		if (!(error instanceof GoogleError)) throw error
		expect(error.message).not.toContain(FAKE_GOOGLE_TOKEN)
		return error
	}
	throw new Error('the call did not fail')
}

describe('a create', () => {
	test('sends the one step, the pinned source and the image to push, and answers the build of the operation', async () => {
		const { options, calls } = fakeGoogle({ [`POST ${BUILDS}`]: () => ({ name: 'operations/x', metadata: { build: { id: ID, status: 'QUEUED' } } }) })
		expect(await cloudBuildClient(options, SCOPE).createBuild(REQUEST)).toEqual({ id: ID, state: 'queued', failure: null, images: [] })
		expect(calls).toEqual([{
			method: 'POST',
			url: BUILDS,
			query: { projectId: 'fabrika-prod' },
			body: {
				source: { storageSource: { bucket: 'fabrika-sources', object: 'sources/notes/prod/a.tar.gz', generation: '1760000000000001' } },
				// Every dollar sign doubled: Google replaces `$NAME` in an argument itself.
				steps: [{
					name: 'gcr.io/cloud-builders/docker',
					entrypoint: 'bash',
					args: ['-c', 'echo "$$FABRIKA_IMAGE" $${KEY:+set}'],
					env: [`FABRIKA_IMAGE=${IMAGE}`],
				}],
				images: [IMAGE],
				tags: [TAG],
				serviceAccount: 'projects/fabrika-prod/serviceAccounts/fabrika-build@fabrika-prod.iam.gserviceaccount.com',
				logsBucket: 'gs://fabrika-build-logs',
				timeout: '3600s',
				queueTtl: '900s',
				options: { logging: 'GCS_ONLY', logStreamingOption: 'STREAM_ON', machineType: 'E2_STANDARD_2' },
			},
		}])
	})

	test('names a secret by its version, never by a value', async () => {
		const { options, calls } = fakeGoogle({ [`POST ${BUILDS}`]: () => ({ metadata: { build: working } }) })
		await cloudBuildClient(options, SCOPE).createBuild({ ...REQUEST, secrets: { KEY: VERSION } })
		expect(calls[0]?.body).toMatchObject({
			steps: [{ secretEnv: ['KEY'] }],
			availableSecrets: { secretManager: [{ versionName: VERSION, env: 'KEY' }] },
		})
	})

	test('refuses what it does not send, before anything is sent and without the value', async () => {
		const { options, calls } = fakeGoogle({})
		const client = cloudBuildClient(options, SCOPE)
		const wrong: readonly (readonly [Partial<CloudBuildRequest>, string])[] = [
			[{ tag: 'a"b' }, 'the tag'],
			[{ source: { ...REQUEST.source, generation: '0' } }, 'the source'],
			[{ source: { ...REQUEST.source, name: 'a/../b' } }, 'the source'],
			[{ builder: 'Docker image' }, 'the builder'],
			[{ script: '' }, 'the script'],
			[{ variables: { A: '$PROJECT_ID' } }, 'a variable'],
			[{ variables: { 'A=B': 'x' } }, 'a variable name'],
			[{ variables: { KEY: 'x' }, secrets: { KEY: VERSION } }, 'a variable name'],
			[{ secrets: { KEY: 'projects/p/secrets/s/versions/latest' } }, 'a secret version'],
			// Another region's, project's or registry's repository.
			[{ image: IMAGE.replace('europe-west3', 'us-central1') }, 'the image'],
			[{ image: IMAGE.replace('fabrika-prod', 'other-project') }, 'the image'],
			[{ image: `docker.io/library/notes:${TAG}` }, 'the image'],
			[{ serviceAccount: 'fabrika-build@other-project.iam.gserviceaccount.com' }, 'the service account'],
			[{ logsBucket: 'logs/path' }, 'the log bucket'],
			[{ timeoutSeconds: 86_401 }, 'the timeout'],
			[{ queueSeconds: 0 }, 'the queue timeout'],
		]
		for (const [over, what] of wrong) {
			await expect(client.createBuild({ ...REQUEST, ...over })).rejects.toThrow(`Cloud Build: ${what} is not one this provider sends`)
		}
		expect(() => cloudBuildClient(options, { ...SCOPE, projectId: 'a/b' })).toThrow('the project')
		expect(calls).toEqual([])
	})

	test('is uncertain after an answer that was lost or not read, never after a refusal', async () => {
		const creating = (respond: () => Promise<Response> | Response): Promise<GoogleError> => {
			const options: GoogleClientOptions = { tokens: { token: () => Promise.resolve(FAKE_GOOGLE_TOKEN) }, fetch: async () => respond() }
			return failure(cloudBuildClient(options, SCOPE).createBuild(REQUEST))
		}
		const status = (code: number) => () => new Response('{}', { status: code })
		for (const respond of [() => Promise.reject(new Error('reset')), status(500), status(503), status(408), status(200)]) {
			expect(isUncertainCreate(await creating(respond))).toBe(true)
		}
		for (const respond of [status(400), status(403), status(429), status(302)]) expect(isUncertainCreate(await creating(respond))).toBe(false)
		const tokenless: GoogleClientOptions = { tokens: { token: () => Promise.reject(new Error('no token')) } }
		expect(isUncertainCreate(await failure(cloudBuildClient(tokenless, SCOPE).createBuild(REQUEST)))).toBe(false)
	})
})

describe('a build', () => {
	const reading = (build: Readonly<Record<string, unknown>>) =>
		cloudBuildClient(fakeGoogle({ [`GET ${BUILDS}/${ID}`]: () => build }).options, SCOPE).getBuild(ID)

	test('is read in every state Google lists; another one is no answer', async () => {
		const states = {
			PENDING: 'queued',
			QUEUED: 'queued',
			WORKING: 'running',
			SUCCESS: 'succeeded',
			FAILURE: 'failed',
			INTERNAL_ERROR: 'failed',
			TIMEOUT: 'timedOut',
			CANCELLED: 'canceled',
			EXPIRED: 'expired',
		} as const
		for (const [status, state] of Object.entries(states)) expect(await reading({ id: ID, status })).toMatchObject({ state })
		expect(await failure(reading({ id: ID, status: 'STATUS_UNKNOWN' }))).toMatchObject({ code: 'invalid_answer' })
		expect(await failure(reading({ id: ID }))).toMatchObject({ code: 'invalid_answer' })
	})

	test('names its images by digest and its failure by type only', async () => {
		const images = [{ name: IMAGE, digest: DIGEST }, { name: IMAGE, digest: 'latest' }, { digest: DIGEST }]
		expect(await reading({ id: ID, status: 'SUCCESS', results: { images } })).toMatchObject({ images: [{ name: IMAGE, digest: DIGEST }] })
		expect(await reading({ id: ID, status: 'FAILURE', failureInfo: { type: 'PUSH_FAILED', detail: 'a text' } })).toMatchObject({
			failure: 'PUSH_FAILED',
		})
		expect(await reading({ id: ID, status: 'FAILURE', failureInfo: { type: 'a text' } })).toMatchObject({ failure: null })
	})

	test('unknown to Google is null; one of another id is no answer', async () => {
		const { options } = fakeGoogle({ [`GET ${BUILDS}/${ID}`]: () => googleError(404, 'NOT_FOUND') })
		expect(await cloudBuildClient(options, SCOPE).getBuild(ID)).toBeNull()
		expect(await failure(reading({ ...working, id: ID.replace('7', '8') }))).toMatchObject({ code: 'invalid_answer', detail: 'id' })
		await expect(cloudBuildClient(options, SCOPE).getBuild('latest')).rejects.toThrow('the build id')
	})

	test('is found by its tag, past empty pages, and never by another tag', async () => {
		const { options, calls } = fakeGoogle({
			[`GET ${BUILDS}`]: (call) =>
				call.query['pageToken'] === 'more'
					? { builds: [{ ...working, tags: ['run-other'] }, { ...working, tags: undefined }, working] }
					: { nextPageToken: 'more' },
		})
		expect(await cloudBuildClient(options, SCOPE).findBuilds(TAG)).toEqual([{ id: ID, state: 'running', failure: null, images: [] }])
		expect(calls.map((call) => call.query)).toEqual([
			{ projectId: 'fabrika-prod', filter: `tags="${TAG}"`, pageSize: '10' },
			{ projectId: 'fabrika-prod', filter: `tags="${TAG}"`, pageSize: '10', pageToken: 'more' },
		])
		const none = fakeGoogle({ [`GET ${BUILDS}`]: () => ({}) })
		expect(await cloudBuildClient(none.options, SCOPE).findBuilds(TAG)).toEqual([])
		// A listing that does not end is no "not found".
		const endless = fakeGoogle({ [`GET ${BUILDS}`]: () => ({ nextPageToken: 'more' }) })
		expect(await failure(cloudBuildClient(endless.options, SCOPE).findBuilds(TAG))).toMatchObject({ detail: 'too many pages' })
		expect(endless.calls).toHaveLength(FIND_BUILD_PAGES)
	})

	test('is cancelled; a refusal is thrown only while the build still runs', async () => {
		const cancel = `POST ${BUILDS}/${ID}:cancel`
		const cancelled = fakeGoogle({ [cancel]: () => ({ ...working, status: 'CANCELLED' }) })
		expect(await cloudBuildClient(cancelled.options, SCOPE).cancelBuild(ID)).toMatchObject({ state: 'canceled' })
		expect(cancelled.calls[0]?.body).toEqual({ projectId: 'fabrika-prod', id: ID })

		const refused = (status: string) =>
			cloudBuildClient(
				fakeGoogle({ [cancel]: () => googleError(400, 'FAILED_PRECONDITION'), [`GET ${BUILDS}/${ID}`]: () => ({ ...working, status }) }).options,
				SCOPE,
			).cancelBuild(ID)
		expect(await refused('SUCCESS')).toMatchObject({ state: 'succeeded' })
		expect(await failure(refused('WORKING'))).toMatchObject({ code: 'FAILED_PRECONDITION' })

		const unknown = fakeGoogle({ [cancel]: () => googleError(404, 'NOT_FOUND') })
		expect(await cloudBuildClient(unknown.options, SCOPE).cancelBuild(ID)).toBeNull()
		const denied = fakeGoogle({ [cancel]: () => googleError(403, 'PERMISSION_DENIED') })
		expect(await failure(cloudBuildClient(denied.options, SCOPE).cancelBuild(ID))).toMatchObject({ code: 'PERMISSION_DENIED' })
		expect(denied.calls).toHaveLength(1)
	})
})

describe("a build's log", () => {
	/** A bucket whose log holds `content()`, answering ranges as Cloud Storage does. */
	const logging = (content: () => Uint8Array | null, answer?: () => Response) => {
		const ranges: string[] = []
		const options: GoogleClientOptions = {
			tokens: { token: () => Promise.resolve(FAKE_GOOGLE_TOKEN) },
			fetch: async (input, init) => {
				expect(input).toBe(`https://storage.googleapis.com/storage/v1/b/fabrika-build-logs/o/log-${ID}.txt?alt=media`)
				const headers = new Headers(init.headers)
				expect(headers.get('authorization')).toBe(`Bearer ${FAKE_GOOGLE_TOKEN}`)
				expect(headers.get('accept-encoding')).toBe('identity')
				expect(init.redirect).toBe('manual')
				const range = headers.get('range') ?? ''
				ranges.push(range)
				if (answer !== undefined) return answer()
				const held = content()
				if (held === null) return new Response('No such object', { status: 404 })
				const [first = 0, last = 0] = range.replace('bytes=', '').split('-').map(Number)
				if (first >= held.byteLength) return new Response('', { status: 416 })
				const part = held.slice(first, last + 1)
				return new Response(part, { status: 206, headers: { 'content-range': `bytes ${first}-${first + part.byteLength - 1}/${held.byteLength}` } })
			},
		}
		return { client: cloudBuildClient(options, SCOPE), ranges }
	}
	const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
	const read = (client: ReturnType<typeof logging>['client'], cursor: number, ended = false) => client.readLog('fabrika-build-logs', ID, cursor, ended)

	test('is read on in whole lines as it grows; the last one goes out once the build ended', async () => {
		let held: Uint8Array | null = null
		const { client, ranges } = logging(() => held)
		expect(await read(client, 0)).toBeNull()
		held = bytes('Step 1\nžlu')
		expect(await read(client, 0)).toEqual({ lines: ['Step 1'], cursor: 7, atEnd: true })
		expect(await read(client, 7)).toEqual({ lines: [], cursor: 7, atEnd: true })
		held = bytes('Step 1\nžluť\n\nDone')
		expect(await read(client, 7)).toEqual({ lines: ['žluť', ''], cursor: 15, atEnd: true })
		expect(await read(client, 15, true)).toEqual({ lines: ['Done'], cursor: 19, atEnd: true })
		expect(await read(client, 19, true)).toEqual({ lines: [], cursor: 19, atEnd: true })
		expect(ranges[0]).toBe(`bytes=0-${BUILD_LOG_PAGE_BYTES - 1}`)
	})

	test('longer than a page is read page by page, a line cut by the page read again whole', async () => {
		const line = `${'x'.repeat(99)}\n`
		const held = bytes(line.repeat(3000))
		const { client } = logging(() => held)
		const lines: string[] = []
		let cursor = 0
		for (let page = 0; page < 5; page += 1) {
			const next = await read(client, cursor, true)
			if (next === null) throw new Error('no log')
			lines.push(...next.lines)
			cursor = next.cursor
			if (next.atEnd) break
			expect(cursor % 100).toBe(0)
		}
		expect(lines).toHaveLength(3000)
		expect(new Set(lines).size).toBe(1)
		expect(cursor).toBe(held.byteLength)
	})

	test('a line that fills a page goes out in pieces, so the read never stands still', async () => {
		const { client } = logging(() => new Uint8Array(BUILD_LOG_PAGE_BYTES + 5).fill(120))
		expect(await read(client, 0)).toMatchObject({ cursor: BUILD_LOG_PAGE_BYTES, atEnd: false })
	})

	test('other bytes than those asked for are refused', async () => {
		const answers = [
			() => new Response('whole'),
			() => new Response('part', { status: 206 }),
			() => new Response('part', { status: 206, headers: { 'content-range': 'bytes 5-8/20' } }),
			() => new Response('part', { status: 206, headers: { 'content-range': 'bytes 0-9/20' } }),
		]
		for (const answer of answers) {
			expect(await failure(read(logging(() => null, answer).client, 0))).toMatchObject({ code: 'invalid_answer', detail: 'range' })
		}
		await expect(read(logging(() => null).client, -1)).rejects.toThrow('the cursor')
	})
})
