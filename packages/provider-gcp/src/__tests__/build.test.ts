// The build of one deploy: the request rendered from a run's inputs, the script run in a real bash, and the create that
// is never sent twice once it may have taken effect.

import { describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	GCP_BUILD_SCRIPT,
	GCP_CREATE_ATTEMPTS,
	GCP_FIND_ATTEMPTS,
	type GcpBuildInput,
	gcpBuildRequest,
	gcpBuiltImage,
	gcpImageRepository,
	MAX_DOCKERFILE_BYTES,
	startGcpBuild,
} from '../build'
import type { CloudBuild } from '../google/cloud-build'
import { GoogleError } from '../google/rest'

const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
const DOCKERFILE = 'FROM oven/bun:1.4.4@sha256:abc\nRUN echo "$HOME" \'${PATH}\'\n'
const REPOSITORY = 'europe-west3-docker.pkg.dev/fabrika-prod/fabrika/notes-prod'
const DIGEST = `sha256:${'a'.repeat(64)}`
const VERSION = 'projects/fabrika-prod/secrets/source-map-key/versions/3'

const input = (over: Partial<GcpBuildInput> = {}): GcpBuildInput => ({
	target: { projectId: 'fabrika-prod', region: 'europe-west3', repository: 'fabrika' },
	buildToken: TOKEN,
	source: { bucket: 'fabrika-sources', name: 'sources/notes/prod/a.tar.gz', generation: '1' },
	dockerfile: DOCKERFILE,
	imageName: 'notes-prod',
	serviceAccount: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com',
	logsBucket: 'fabrika-build-logs',
	sourceMapKeyVersion: null,
	...over,
})

describe('the build request', () => {
	test('is the constant script with the Dockerfile and the image as variables', () => {
		const request = gcpBuildRequest(input())
		expect(request).toMatchObject({
			tag: `run-${TOKEN}`,
			image: `${REPOSITORY}:run-${TOKEN}`,
			script: GCP_BUILD_SCRIPT,
			variables: { FABRIKA_DOCKERFILE: Buffer.from(DOCKERFILE).toString('base64'), FABRIKA_IMAGE: `${REPOSITORY}:run-${TOKEN}` },
			secrets: {},
		})
		expect(gcpBuildRequest(input({ sourceMapKeyVersion: VERSION })).secrets).toEqual({ FABRIKA_SOURCE_MAP_UPLOAD_KEY: VERSION })
	})

	test("never joins the network Google serves the build account's tokens on", () => {
		expect(GCP_BUILD_SCRIPT).not.toContain('--network')
	})

	test('refuses what it cannot build with, naming the argument only', () => {
		const refused = (over: Partial<GcpBuildInput>) => () => gcpBuildRequest(input(over))
		expect(refused({ dockerfile: '' })).toThrow('the Dockerfile')
		expect(refused({ dockerfile: 'x'.repeat(MAX_DOCKERFILE_BYTES + 1) })).toThrow('the Dockerfile')
		expect(refused({ buildToken: 'run-1' })).toThrow('Google Cloud build: the build token is not one this provider builds with')
		for (const imageName of ['Notes', '../notes', 'notes:latest', 'notes/']) expect(refused({ imageName })).toThrow('the image name')
	})

	test("the image is named by the digest of the run's own push", () => {
		const request = gcpBuildRequest(input())
		const build = (name: string): CloudBuild => ({ id: 'b', state: 'succeeded', failure: null, images: [{ name, digest: DIGEST }] })
		expect(gcpImageRepository(input().target, 'notes-prod')).toBe(REPOSITORY)
		expect(gcpBuiltImage(request, build(request.image))).toBe(`${REPOSITORY}@${DIGEST}`)
		expect(() => gcpBuiltImage(request, build(`${REPOSITORY}:other`))).toThrow('pushed no image')
	})
})

describe('the script', () => {
	/** Runs the script in bash with a `docker` that records its arguments. */
	const run = async (variables: Readonly<Record<string, string>>): Promise<string[]> => {
		const directory = await mkdtemp(join(tmpdir(), 'fabrika-gcp-build-'))
		try {
			await writeFile(join(directory, 'docker'), '#!/bin/bash\nprintf "%s\\n" "$@" > "$RECORDED"\n')
			await chmod(join(directory, 'docker'), 0o755)
			const recorded = join(directory, 'arguments')
			// The script's own files go to this test's directory.
			const script = GCP_BUILD_SCRIPT.replaceAll('/tmp/', `${directory}/`)
			const child = Bun.spawn(['bash', '-c', script], {
				env: { ...variables, RECORDED: recorded, PATH: `${directory}:${process.env['PATH'] ?? ''}` },
				stdout: 'ignore',
				stderr: 'inherit',
			})
			expect(await child.exited).toBe(0)
			expect(await readFile(join(directory, 'fabrika-Dockerfile'), 'utf8')).toBe(DOCKERFILE)
			expect(await readFile(join(directory, 'fabrika-Dockerfile.dockerignore'), 'utf8')).toStartWith('# ')
			return (await readFile(recorded, 'utf8')).trimEnd().split('\n').map((argument) => argument.replace(`${directory}/`, '/tmp/'))
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	}
	const { variables, image } = gcpBuildRequest(input())

	test('writes the Dockerfile outside the source and builds the whole of it', async () => {
		expect(await run(variables)).toEqual(['build', '--platform', 'linux/amd64', '--file', '/tmp/fabrika-Dockerfile', '--tag', image, '/workspace'])
	})

	test('hands the bearer over as a BuildKit secret, by its name only', async () => {
		const sent = await run({ ...variables, FABRIKA_SOURCE_MAP_UPLOAD_KEY: 'a bearer' })
		expect(sent).toContain('id=fabrika-source-map-upload-key,env=FABRIKA_SOURCE_MAP_UPLOAD_KEY')
		expect(sent.join(' ')).not.toContain('a bearer')
	})
})

describe('a start', () => {
	const live = new AbortController().signal
	const request = gcpBuildRequest(input())
	const build: CloudBuild = { id: 'b1', state: 'queued', failure: null, images: [] }
	const failed = (code: string, status: number): GoogleError => new GoogleError('CloudBuild.CreateBuild', code, status, true)

	/** What the last start waited, in milliseconds. */
	let waits: number[] = []

	/** Starts against a client that answers in the given order; the log says what was asked. */
	const start = async (creates: readonly (CloudBuild | Error)[], finds: readonly (readonly CloudBuild[] | Error)[], signal = live) => {
		const log: string[] = []
		const next = <T>(what: string, answers: readonly (T | Error)[]): T => {
			const answer = answers[log.filter((entry) => entry === what).length]
			log.push(what)
			if (answer === undefined) throw new Error(`an unexpected ${what}`)
			if (answer instanceof Error) throw answer
			return answer
		}
		const client = {
			createBuild: async () => next('create', creates),
			findBuilds: async (tag: string) => {
				expect(tag).toBe(request.tag)
				return next('find', finds)
			},
		}
		waits = []
		const sleep = async (ms: number): Promise<void> => {
			waits.push(ms)
		}
		const result = await startGcpBuild(client, request, sleep, signal).catch((error: unknown) => error)
		return { result, log }
	}

	test('refused for rate is sent again, a bounded number of times', async () => {
		const throttled = failed('RESOURCE_EXHAUSTED', 429)
		expect(await start([throttled, build], [])).toEqual({ result: build, log: ['create', 'create'] })
		const given = await start(Array.from({ length: GCP_CREATE_ATTEMPTS }, () => throttled), [])
		expect(given.result).toBe(throttled)
		expect(given.log).toHaveLength(GCP_CREATE_ATTEMPTS)
	})

	test('refused for rate waits as long as the answer asks, up to 30 seconds, and never less than its own backoff', async () => {
		const asked = (ms?: number): GoogleError => new GoogleError('CloudBuild.CreateBuild', 'RESOURCE_EXHAUSTED', 429, true, undefined, ms)
		const given = await start([asked(20_000), asked(500), asked(3_600_000), build], [])
		expect(given.result).toEqual(build)
		expect(waits).toEqual([20_000, 2000, 30_000])
		await start([asked(), build], [])
		expect(waits).toEqual([1000])
	})

	test('whose answer was lost is looked for by its tag and never sent twice', async () => {
		const lost = failed('timeout', 0)
		expect(await start([lost], [[], failed('unreachable', 0), [build]])).toEqual({ result: build, log: ['create', 'find', 'find', 'find'] })
		const missing = await start([failed('unknown', 503)], Array.from({ length: GCP_FIND_ATTEMPTS }, () => []))
		expect(missing.result).toMatchObject({ status: 503 })
		expect(missing.log).toEqual(['create', ...Array.from({ length: GCP_FIND_ATTEMPTS }, () => 'find')])
	})

	test('refused, or given up by the caller, looks for nothing', async () => {
		const denied = new GoogleError('CloudBuild.CreateBuild', 'PERMISSION_DENIED', 403, false)
		expect(await start([denied], [])).toEqual({ result: denied, log: ['create'] })
		const aborted = failed('aborted', 0)
		expect(await start([aborted], [], AbortSignal.abort())).toEqual({ result: aborted, log: ['create'] })
	})
})
