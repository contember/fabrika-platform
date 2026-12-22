// The Container Registry client: each call's path and body as the Tasks REST reference gives them, the answers it reads,
// and what it refuses before anything is sent.

import { describe, expect, test } from 'bun:test'
import { ACR_API_VERSION, ACR_RUN_API_VERSION, acrClient, type AcrDockerBuild, type AcrEncodedTask } from '../azure/acr'
import { armResourcePath, AzureError } from '../azure/arm'
import { armAnswer, armError, FAKE_SCOPE, fakeArm, type FakeArmHandler } from './helpers/fake-arm'

const REGISTRY = 'fabrikaprod'
const BASE = armResourcePath(FAKE_SCOPE, 'Microsoft.ContainerRegistry', ['registries', REGISTRY])
const TOKEN = '11111111-2222-4333-8444-555555555555'
const DIGEST = `sha256:${'a'.repeat(64)}`
const UPLOAD_URL = 'https://acrtaskprodweu042.blob.core.windows.net/c/source/archive.tar.gz?sv=2023-11-03&sig=c2lnbmF0dXJl'

const build: AcrDockerBuild = {
	kind: 'dockerBuild',
	sourcePath: 'source/202612090000/archive.tar.gz',
	timeoutSeconds: 1800,
	dockerfilePath: 'Dockerfile',
	images: [{ repository: 'apps/notes-prod', tag: TOKEN }],
	arguments: [
		{ name: 'BUN_VERSION', value: '1.4.4', secret: false },
		{ name: 'UPLOAD_BEARER', value: 'bearer-not-to-log', secret: true },
	],
}

/** A run resource as the registry answers one. */
function run(runId: string, status: string, outputImages?: readonly Record<string, string>[]): Readonly<Record<string, unknown>> {
	return {
		id: `${BASE}/runs/${runId}`,
		name: runId,
		type: 'Microsoft.ContainerRegistry/registries/runs',
		properties: { runId, status, provisioningState: 'Succeeded', ...(outputImages === undefined ? {} : { outputImages }) },
	}
}

/**
 * A client against `handlers`, each of which answers only at its call's own version: the run request at the preview,
 * every other call at the stable one. A call sent at the other version is refused, so every test pins its version.
 */
function client(handlers: Readonly<Record<string, FakeArmHandler>>): { readonly acr: ReturnType<typeof acrClient>; readonly calls: unknown[] } {
	const pinned: Record<string, FakeArmHandler> = {}
	for (const [route, handler] of Object.entries(handlers)) {
		const version = route === `POST ${BASE}/scheduleRun` ? ACR_RUN_API_VERSION : ACR_API_VERSION
		pinned[route] = (call, calls) => {
			if (call.apiVersion !== version) return armError('UnexpectedApiVersion', 400)
			return handler(call, calls)
		}
	}
	const { options, calls } = fakeArm([ACR_API_VERSION, ACR_RUN_API_VERSION], pinned)
	return { acr: acrClient(options, FAKE_SCOPE, REGISTRY), calls }
}

/** The message a rejected call fails with. */
async function refusal(call: Promise<unknown>): Promise<string> {
	try {
		await call
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the call did not fail')
}

describe('the Container Registry client', () => {
	test('asks where to upload a source, with a POST and no body', async () => {
		const { acr, calls } = client({
			[`POST ${BASE}/listBuildSourceUploadUrl`]: () => ({ uploadUrl: UPLOAD_URL, relativePath: 'source/202612090000/archive.tar.gz' }),
		})
		expect(await acr.sourceUploadUrl()).toEqual({ uploadUrl: UPLOAD_URL, relativePath: 'source/202612090000/archive.tar.gz' })
		expect(calls).toEqual([{ method: 'POST', path: `${BASE}/listBuildSourceUploadUrl`, apiVersion: '2019-04-01', query: {}, body: undefined }])
	})

	test('a relative path that could leave the upload location is an invalid answer, and the URL is not quoted', async () => {
		const { acr } = client({ [`POST ${BASE}/listBuildSourceUploadUrl`]: () => ({ uploadUrl: UPLOAD_URL, relativePath: '../other/archive.tar.gz' }) })
		const message = await refusal(acr.sourceUploadUrl())
		expect(message).toContain('invalid_answer')
		expect(message).toContain('relativePath')
		expect(message).not.toContain('c2lnbmF0dXJl')
	})

	test('schedules a Docker build for linux/amd64 as its caller, pushed under its images, secret arguments marked', async () => {
		const { acr, calls } = client({ [`POST ${BASE}/scheduleRun`]: () => run('cf1', 'Queued') })
		expect(await acr.scheduleRun({ ...build, cpu: 2, noCache: true })).toEqual({ runId: 'cf1', state: 'queued', images: [] })
		expect(calls).toEqual([
			{
				method: 'POST',
				path: `${BASE}/scheduleRun`,
				// The one call at the preview version: the first whose run request names the identity it pushes as.
				apiVersion: '2025-03-01-preview',
				query: {},
				body: {
					type: 'DockerBuildRequest',
					sourceLocation: 'source/202612090000/archive.tar.gz',
					timeout: 1800,
					platform: { os: 'Linux', architecture: 'amd64' },
					agentConfiguration: { cpu: 2 },
					credentials: { sourceRegistry: { identity: '[caller]' } },
					dockerFilePath: 'Dockerfile',
					imageNames: [`apps/notes-prod:${TOKEN}`],
					isPushEnabled: true,
					noCache: true,
					arguments: [
						{ name: 'BUN_VERSION', value: '1.4.4', isSecret: false },
						{ name: 'UPLOAD_BEARER', value: 'bearer-not-to-log', isSecret: true },
					],
				},
			},
		])
	})

	test('schedules a task whose definition travels encoded, with its values', async () => {
		const task: AcrEncodedTask = {
			kind: 'encodedTask',
			sourcePath: build.sourcePath,
			timeoutSeconds: 600,
			taskYaml: 'version: v1.1.0\nsteps:\n  - build: -t $Registry/apps/notes-prod:{{.Values.tag}} .\n',
			values: [{ name: 'tag', value: TOKEN, secret: false }],
		}
		const { acr, calls } = client({ [`POST ${BASE}/scheduleRun`]: () => run('cf2', 'Started') })
		expect(await acr.scheduleRun(task)).toMatchObject({ runId: 'cf2', state: 'running' })
		expect(calls).toMatchObject([
			{
				apiVersion: ACR_RUN_API_VERSION,
				body: {
					type: 'EncodedTaskRunRequest',
					sourceLocation: build.sourcePath,
					timeout: 600,
					platform: { os: 'Linux', architecture: 'amd64' },
					// A registry in the ABAC mode gives a quick run no access to itself unless it names an identity.
					credentials: { sourceRegistry: { identity: '[caller]' } },
					encodedTaskContent: btoa(task.taskYaml),
					values: [{ name: 'tag', value: TOKEN, isSecret: false }],
				},
			},
		])
	})

	test('an accepted request that names no run answers null: the caller finds the run', async () => {
		const { acr } = client({ [`POST ${BASE}/scheduleRun`]: () => armAnswer(202) })
		expect(await acr.scheduleRun(build)).toBeNull()
	})

	test('refuses a request of another form before anything is sent, without quoting a value', async () => {
		const { acr, calls } = client({})
		const secret = { name: 'UPLOAD_BEARER', value: 'bearer-not-to-log', secret: true }
		const requests: readonly (readonly [AcrDockerBuild | AcrEncodedTask, string])[] = [
			[{ ...build, sourcePath: '../archive.tar.gz' }, 'source path'],
			[{ ...build, sourcePath: 'https://github.com/owner/repo/tarball/main?token=x' }, 'source path'],
			[{ ...build, timeoutSeconds: 60 }, 'timeout'],
			[{ ...build, timeoutSeconds: 86_400 }, 'timeout'],
			[{ ...build, cpu: 0 }, 'cores'],
			[{ ...build, dockerfilePath: '/etc/passwd' }, 'Dockerfile'],
			[{ ...build, images: [] }, 'images'],
			[{ ...build, images: [{ repository: 'Apps/Notes', tag: TOKEN }] }, 'image'],
			[{ ...build, images: [{ repository: 'apps/notes', tag: 'a:b' }] }, 'image'],
			[{ ...build, arguments: [{ ...secret, name: 'not a name' }] }, 'name'],
			[{ ...build, arguments: [secret, secret] }, 'twice'],
			[{ ...build, arguments: [{ ...secret, value: 'x'.repeat(9000) }] }, 'too long'],
			[{ kind: 'encodedTask', sourcePath: build.sourcePath, timeoutSeconds: 600, taskYaml: '', values: [] }, 'task definition'],
		]
		for (const [request, part] of requests) {
			const message = await refusal(acr.scheduleRun(request))
			expect(message).toContain(part)
			expect(message).not.toContain('bearer-not-to-log')
		}
		expect(calls).toHaveLength(0)
		expect(() => acrClient(fakeArm(ACR_API_VERSION, {}).options, FAKE_SCOPE, 'my-registry')).toThrow('registry')
	})

	test("reads a run's state and the images it pushed", async () => {
		const pushed = [{ registry: 'fabrikaprod.azurecr.io', repository: 'apps/notes-prod', tag: TOKEN, digest: DIGEST }]
		const { acr } = client({
			[`GET ${BASE}/runs/cf1`]: () => run('cf1', 'Succeeded', pushed),
			[`GET ${BASE}/runs/cf2`]: () => run('cf2', 'Running'),
			[`GET ${BASE}/runs/cf3`]: () => run('cf3', 'Timeout'),
			[`GET ${BASE}/runs/cf4`]: () => run('cf4', 'Error'),
			[`GET ${BASE}/runs/cf5`]: () => run('cf5', 'Canceled'),
			[`GET ${BASE}/runs/gone`]: () => armError('ResourceNotFound', 404),
		})
		const images = [{ repository: 'apps/notes-prod', tag: TOKEN, digest: DIGEST }]
		expect(await acr.getRun('cf1')).toEqual({ runId: 'cf1', state: 'succeeded', images })
		expect(await acr.getRun('cf2')).toMatchObject({ state: 'running' })
		expect(await acr.getRun('cf3')).toMatchObject({ state: 'timedOut' })
		expect(await acr.getRun('cf4')).toMatchObject({ state: 'failed' })
		expect(await acr.getRun('cf5')).toMatchObject({ state: 'canceled' })
		expect(await acr.getRun('gone')).toBeNull()
	})

	test('a state the reference does not list is an invalid answer, never a guess; an image of another form is left out', async () => {
		const { acr } = client({
			[`GET ${BASE}/runs/cf1`]: () => run('cf1', 'Paused'),
			[`GET ${BASE}/runs/cf2`]: () => run('cf2', 'Succeeded', [{ repository: 'apps/notes-prod', tag: TOKEN, digest: 'md5:abc' }, { tag: TOKEN }]),
		})
		const message = await refusal(acr.getRun('cf1'))
		expect(message).toContain('invalid_answer')
		expect(message).toContain('properties.status')
		expect(await acr.getRun('cf2')).toEqual({ runId: 'cf2', state: 'succeeded', images: [] })
	})

	test('a failure that is not "unknown run" is thrown as it is', async () => {
		const { acr } = client({ [`GET ${BASE}/runs/cf1`]: () => armError('AuthorizationFailed', 403) })
		try {
			await acr.getRun('cf1')
			throw new Error('the call did not fail')
		} catch (error) {
			expect(error).toBeInstanceOf(AzureError)
			expect(error).toMatchObject({ operation: 'Runs.Get', code: 'AuthorizationFailed', status: 403 })
		}
	})

	test("lists the registry's newest runs, bounded", async () => {
		const { acr, calls } = client({ [`GET ${BASE}/runs`]: () => ({ value: [run('cf2', 'Running'), run('cf1', 'Failed')], nextLink: 'https://x/' }) })
		expect(await acr.listRuns(20)).toEqual([
			{ runId: 'cf2', state: 'running', images: [] },
			{ runId: 'cf1', state: 'failed', images: [] },
		])
		expect(calls).toMatchObject([{ method: 'GET', query: { $top: '20' } }])
		expect(await refusal(acr.listRuns(0))).toContain('out of range')
		expect(await refusal(acr.listRuns(101))).toContain('out of range')
		// The next page's link is never followed: one request.
		expect(calls).toHaveLength(1)
	})

	test('a run the client cannot read is left out of the listing, never a failure of the whole', async () => {
		const later = { properties: { runId: 'cf3', status: 'Paused' } }
		const odd = { properties: { runId: 'not a run id', status: 'Running' } }
		const { acr } = client({ [`GET ${BASE}/runs`]: () => ({ value: [later, run('cf2', 'Running'), odd, 'text'] }) })
		expect(await acr.listRuns(20)).toEqual([{ runId: 'cf2', state: 'running', images: [] }])
	})

	test('cancels a run, and an unknown one needs no cancel', async () => {
		const { acr, calls } = client({
			[`POST ${BASE}/runs/cf1/cancel`]: () => armAnswer(202),
			[`POST ${BASE}/runs/gone/cancel`]: () => armError('ResourceNotFound', 404),
		})
		expect(await acr.cancelRun('cf1')).toBe(true)
		expect(await acr.cancelRun('gone')).toBe(false)
		expect(await refusal(acr.cancelRun('a/b'))).toContain('run id')
		expect(calls).toHaveLength(2)
	})

	test("answers where a run's log is", async () => {
		const logLink = 'https://acrtaskprodweu042.blob.core.windows.net/logs/cf1/rawtext.log?sv=2023-11-03&sig=bG9n'
		const { acr } = client({
			[`POST ${BASE}/runs/cf1/listLogSasUrl`]: () => ({ logLink }),
			[`POST ${BASE}/runs/gone/listLogSasUrl`]: () => armError('ResourceNotFound', 404),
		})
		expect(await acr.runLogUrl('cf1')).toBe(logLink)
		expect(await acr.runLogUrl('gone')).toBeNull()
	})
})
