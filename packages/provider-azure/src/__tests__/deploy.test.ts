import type { JsonValue, ProviderRunEvents, RunObservation } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import type { AcrRun, AcrRunRequest } from '../azure/acr'
import { AzureError } from '../azure/arm'
import type { BlobBlockWriter } from '../azure/blob-upload'
import type { ContainerAppSpec, JobExecution, JobExecutionOverride, JobSpec, Revision } from '../azure/container-apps'
import { AZURE_DEPLOY_STEPS, azureDeploy, type AzureDeployInput } from '../deploy'
import { azureEnvironmentResources } from '../resources'

const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
const DIGEST = `sha256:${'ab'.repeat(32)}`
const IMAGE = `fabrikaprod.azurecr.io/fabrika/apps/notes/prod@${DIGEST}`
const UPLOAD_URL = 'https://acrtasks.blob.core.windows.net/source/abc.tar.gz?sig=upload-signature'
const SOURCE_PATH = 'source/201912010000/abc.tar.gz'
const MIGRATE = ['bun', 'fabrika/migrate.generated.ts']
const CHECK = ['sh', 'fabrika/schema-check.generated.sh']
const resources = azureEnvironmentResources('notes', 'prod')
const pushed: AcrRun = { runId: 'cf1', state: 'succeeded', images: [{ repository: resources.repository, tag: `run-${TOKEN}`, digest: DIGEST }] }
const serving: Revision = { provisioningState: 'provisioned', runningState: 'running', healthState: 'healthy', active: true, trafficWeight: 100 }

/** What a scenario changes of an Azure that answers every call well. */
interface Scenario {
	readonly scheduled?: AcrRun | null
	readonly runs?: readonly AcrRun[]
	readonly started?: (index: number) => string | null
	readonly executionState?: JobExecution['state']
	readonly putApp?: () => void
	readonly revision?: Revision | null
	readonly init?: readonly (readonly string[])[]
	readonly dryRun?: boolean
	/** The lines of the next page of the build's log; two or more stand for a page with another behind it, `null` for one that could not be read. */
	readonly log?: (last: boolean) => readonly string[] | null
	readonly signal?: AbortSignal
	/** What each look before the first init command answers, the last one for good. */
	readonly restorePoint?: readonly RunObservation[]
	readonly variables?: Readonly<Record<string, string>>
}

function deployment(scenario: Scenario = {}) {
	const calls: string[] = []
	const lines: string[] = []
	const checkpoints: JsonValue[] = []
	const runs = [...(scenario.runs ?? [pushed])]
	const looks = [...(scenario.restorePoint ?? [])]
	const executions: JobExecution[] = []
	let request: AcrRunRequest | undefined
	let job: JobSpec | undefined
	let app: ContainerAppSpec | undefined
	const overrides: JobExecutionOverride[] = []
	const events: ProviderRunEvents = {
		log: (line) => {
			lines.push(line)
		},
		externalId: async (id, state) => {
			calls.push(`externalId ${id}`)
			if (state !== undefined) checkpoints.push(state)
		},
		checkpoint: async (state) => {
			checkpoints.push(state)
		},
		boundary: async () => {},
	}
	const writer: BlobBlockWriter = { partBytes: 4, writePart: async () => {}, complete: async () => {}, abort: async () => {} }
	const input: AzureDeployInput = {
		appId: 'notes',
		env: 'prod',
		registry: 'fabrikaprod',
		resources,
		image: { dockerfile: 'FROM scratch\n', init: scenario.init ?? [MIGRATE, CHECK], start: ['bun', 'fabrika/server.generated.ts'] },
		sourceMapKey: null,
		workload: {
			location: 'germanywestcentral',
			managedEnvironment: 'ns-acme-prod',
			healthPath: '/__fabrika/health',
			environment: { FABRIKA_APP_ID: 'notes', ...scenario.variables },
			secrets: { FABRIKA_APP_RUNTIME_DATABASE_URL: 'postgres://runtime:runtime-password@db/notes' },
			initSecrets: scenario.init?.length === 0 ? {} : { FABRIKA_APP_DATABASE_URL: 'postgres://owner:owner-password@db/notes' },
			filesIdentity: null,
			cpu: 0.5,
			minReplicas: 1,
			maxReplicas: 1,
		},
		clients: {
			acr: {
				sourceUploadUrl: async () => {
					calls.push('sourceUploadUrl')
					return { uploadUrl: UPLOAD_URL, relativePath: SOURCE_PATH }
				},
				scheduleRun: async (scheduled) => {
					calls.push('scheduleRun')
					request = scheduled
					return scenario.scheduled === undefined ? { runId: 'cf1', state: 'queued', images: [] } : scenario.scheduled
				},
				getRun: async (runId) => {
					calls.push(`getRun ${runId}`)
					return runs.length > 1 ? (runs.shift() ?? null) : (runs[0] ?? null)
				},
				cancelRun: async (runId) => {
					calls.push(`cancelRun ${runId}`)
					return true
				},
			},
			apps: {
				putJob: async (name, spec) => {
					calls.push(`putJob ${name}`)
					job = spec
					return { provisioningState: 'succeeded' }
				},
				getJob: async () => ({ provisioningState: 'succeeded' }),
				startJob: async (name, override) => {
					calls.push(`startJob ${name}`)
					if (override !== undefined) overrides.push(override)
					const index = overrides.length
					executions.push({ name: `${name}-${index}`, state: scenario.executionState ?? 'succeeded', images: [IMAGE] })
					return scenario.started === undefined ? `${name}-${index}` : scenario.started(index)
				},
				getJobExecution: async (_job, execution) => {
					calls.push(`getJobExecution ${execution}`)
					return executions.find((candidate) => candidate.name === execution) ?? null
				},
				putContainerApp: async (name, spec) => {
					calls.push(`putContainerApp ${name}`)
					app = spec
					scenario.putApp?.()
					return { provisioningState: 'inProgress' }
				},
				getRevision: async (name, suffix) => {
					calls.push(`getRevision ${name}--${suffix}`)
					return scenario.revision === undefined ? serving : scenario.revision
				},
			},
			blobWriter: (uploadUrl) => {
				calls.push(uploadUrl === UPLOAD_URL ? 'blobWriter' : 'blobWriter of another URL')
				return writer
			},
			runLog: (runId) => ({
				next: async (last) => {
					const lines = scenario.log === undefined ? [] : scenario.log(last)
					if (lines === null) return { lines: [], state: 'unread' }
					return { lines: lines.map((line) => `${runId} ${line}`), state: lines.length < 2 ? 'end' : 'more' }
				},
			}),
		},
		source: {
			upload: async (parts) => {
				calls.push(parts === writer ? 'upload' : 'upload to another writer')
			},
		},
		events,
		signal: scenario.signal ?? new AbortController().signal,
		...(looks.length === 0 ? {} : {
			restorePoint: async () => {
				calls.push('restorePoint')
				return (looks.length > 1 ? looks.shift() : looks[0]) ?? { state: 'active' }
			},
		}),
		dryRun: scenario.dryRun ?? false,
		startedAtMs: Date.now(),
		pollIntervalMs: 1,
		sleep: async () => {},
		newToken: () => TOKEN,
	}
	return {
		run: () => azureDeploy(input),
		calls,
		lines,
		checkpoints,
		sent: () => ({ request, job, app, overrides }),
	}
}

describe('a deploy', () => {
	test('uploads, builds, runs each init command once, puts the app and waits for its own revision', async () => {
		const deploy = deployment({ runs: [{ runId: 'cf1', state: 'running', images: [] }, pushed] })
		const result = await deploy.run()
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => `${step.id} ${step.status}`)).toEqual(AZURE_DEPLOY_STEPS.map((step) => `${step.id} succeeded`))
		expect(deploy.calls).toEqual([
			`externalId ${TOKEN}`,
			'sourceUploadUrl',
			'blobWriter',
			'upload',
			'scheduleRun',
			'getRun cf1',
			'getRun cf1',
			'putJob j5-notes-prod',
			'startJob j5-notes-prod',
			'getJobExecution j5-notes-prod-1',
			'startJob j5-notes-prod',
			'getJobExecution j5-notes-prod-2',
			'putContainerApp e5-notes-prod',
			'getRevision e5-notes-prod--r019b0d2e7c4a7f3e9a615d2',
		])
		// Each submitting call sits behind its marker, and the app's update behind the run's last one.
		expect(deploy.checkpoints).toEqual([
			{ buildToken: TOKEN },
			{ buildToken: TOKEN, runId: 'cf1' },
			{ buildToken: TOKEN, runId: 'cf1', migrationRequested: true },
			{ buildToken: TOKEN, runId: 'cf1', migrationRequested: true, jobExecution: 'j5-notes-prod-1' },
			{ buildToken: TOKEN, runId: 'cf1', migrationRequested: true },
			{ buildToken: TOKEN, runId: 'cf1', migrationRequested: true, jobExecution: 'j5-notes-prod-2' },
			{ buildToken: TOKEN, runId: 'cf1', migrationRequested: true, jobExecution: 'j5-notes-prod-2', appUpdateRequested: true },
		])
		const { request, job, app, overrides } = deploy.sent()
		expect(request).toMatchObject({ kind: 'encodedTask', sourcePath: SOURCE_PATH })
		expect(request?.kind === 'encodedTask' ? request.values[1] : null).toEqual({
			name: 'image',
			value: `fabrika/apps/notes/prod:run-${TOKEN}`,
			secret: false,
		})
		// The image by the digest the run answered, never by its tag.
		expect(job?.containers[0]).toMatchObject({ image: IMAGE, command: MIGRATE })
		expect(overrides.map((override) => override.containers[0]?.command)).toEqual([MIGRATE, CHECK])
		expect(app).toMatchObject({ revisionSuffix: 'r019b0d2e7c4a7f3e9a615d2', ingress: { external: false, targetPort: 3000 } })
		expect(app?.containers[0]?.image).toBe(IMAGE)
		// The upload URL and the secrets' values reach no log line and no checkpoint.
		const written = JSON.stringify([deploy.lines, deploy.checkpoints])
		for (const secret of ['upload-signature', 'owner-password', 'runtime-password']) expect(written).not.toContain(secret)
	})

	test('as a dry run calls nothing', async () => {
		const deploy = deployment({ dryRun: true })
		expect((await deploy.run()).status).toBe('succeeded')
		expect(deploy.calls).toEqual([])
	})

	test("is refused for what the app's or the job's request would be refused for before anything is recorded or built", async () => {
		const cases: readonly { readonly variables: Readonly<Record<string, string>>; readonly message: string }[] = [
			{ variables: { PORT: '8080' }, message: 'the variable PORT' },
			{ variables: { 'not a name': 'x' }, message: "a variable's name" },
			{ variables: { LONG: 'x'.repeat(100_000) }, message: "a variable's value is too long" },
		]
		for (const { variables, message } of cases) {
			const deploy = deployment({ variables })
			const result = await deploy.run()
			expect(result.status).toBe('failed')
			expect(result.steps.find((step) => step.id === 'token')?.error).toContain(message)
			expect(deploy.calls).toEqual([])
			expect(deploy.checkpoints).toEqual([])
		}
	})

	test('without an init command puts no job', async () => {
		const deploy = deployment({ init: [] })
		expect((await deploy.run()).status).toBe('succeeded')
		expect(deploy.calls.filter((call) => call.includes('Job'))).toEqual([])
		expect(deploy.calls.at(-2)).toBe('putContainerApp e5-notes-prod')
	})
})

describe('a build', () => {
	test('whose schedule named no run fails the run, and nothing is scheduled again', async () => {
		const deploy = deployment({ scheduled: null })
		const result = await deploy.run()
		expect(result.status).toBe('failed')
		expect(result.steps.find((step) => step.id === 'build')?.error).toContain('without naming its run')
		expect(deploy.calls.filter((call) => call === 'scheduleRun')).toHaveLength(1)
		expect(deploy.calls.some((call) => call.startsWith('putContainerApp'))).toBe(false)
	})

	test('that fails fails the run before anything of it runs', async () => {
		const deploy = deployment({ runs: [{ runId: 'cf1', state: 'failed', images: [] }] })
		const result = await deploy.run()
		expect(result.status).toBe('failed')
		expect(result.steps.find((step) => step.id === 'build')?.error).toBe('azure: registry run cf1 is failed')
		// The unsubmitted run is discarded: its registry run is asked to stop, which an ended one ignores.
		expect(deploy.calls.at(-1)).toBe('cancelRun cf1')
		expect(deploy.calls.some((call) => call.startsWith('putJob') || call.startsWith('putContainerApp'))).toBe(false)
	})

	test('has its log in the run log as it runs, and to its end when it failed', async () => {
		const running: AcrRun = { runId: 'cf1', state: 'running', images: [] }
		const pages = [['Step 1/9'], ['Step 2/9', 'compiling'], ['error: no such file']]
		const deploy = deployment({ runs: [running, { ...running, state: 'failed' }], log: () => pages.shift() ?? [] })
		expect((await deploy.run()).status).toBe('failed')
		const relayed = deploy.lines.filter((line) => line.startsWith('  │ '))
		expect(relayed).toEqual(['  │ cf1 Step 1/9', '  │ cf1 Step 2/9', '  │ cf1 compiling', '  │ cf1 error: no such file'])
		expect(pages).toEqual([])
	})

	test('whose log does not end is relayed in part, and says where the rest is', async () => {
		const deploy = deployment({ log: () => ['more', 'and more'] })
		expect((await deploy.run()).status).toBe('succeeded')
		expect(deploy.lines.filter((line) => line.startsWith('  │ '))).toHaveLength(32)
		expect(deploy.lines.some((line) => line.includes('registry run cf1 has all of it'))).toBe(true)
	})

	test('whose last lines could not be read has them asked for again, and says so when they never are', async () => {
		const failed: AcrRun = { runId: 'cf1', state: 'failed', images: [] }
		const pages = [null, null, ['error: no such file']]
		const read = deployment({ runs: [failed], log: () => pages.shift() ?? null })
		expect((await read.run()).status).toBe('failed')
		expect(read.lines).toContain('  │ cf1 error: no such file')
		expect(read.lines.join('\n')).not.toContain('could not be read')
		const unread = deployment({ log: () => null })
		expect((await unread.run()).status).toBe('succeeded')
		expect(unread.lines.join('\n')).toContain("the build's log could not be read to its end; registry run cf1 has all of it")
	})

	test('of a cancelled run keeps the log read until then, and writes nothing after the run ended', async () => {
		const cancel = new AbortController()
		const deploy = deployment({
			runs: [{ runId: 'cf1', state: 'running', images: [] }],
			signal: cancel.signal,
			log: (last) => {
				cancel.abort()
				return last ? ['Step 2/9'] : ['Step 1/9']
			},
		})
		expect((await deploy.run()).status).toBe('failed')
		const { length } = deploy.lines
		await Bun.sleep(1)
		expect(deploy.lines).toHaveLength(length)
		expect(deploy.lines.filter((line) => line.startsWith('  │ '))).toEqual(['  │ cf1 Step 1/9'])
		expect(deploy.calls.some((call) => call.startsWith('putJob'))).toBe(false)
	})

	test('that pushed no image under the run tag fails the run', async () => {
		const deploy = deployment({ runs: [{ ...pushed, images: [{ repository: resources.repository, tag: 'run-other', digest: DIGEST }] }] })
		const result = await deploy.run()
		expect(result.steps.find((step) => step.id === 'build')?.error).toContain('pushed no image tagged')
	})
})

describe('an init command', () => {
	test('that may change stored data starts once the restore point is there, and never without it', async () => {
		const deploy = deployment({ restorePoint: [{ state: 'pending' }, { state: 'active' }] })
		expect((await deploy.run()).status).toBe('succeeded')
		const from = deploy.calls.indexOf('putJob j5-notes-prod')
		// Once for the run, not for each command.
		expect(deploy.calls.slice(from + 1, from + 4)).toEqual(['restorePoint', 'restorePoint', 'startJob j5-notes-prod'])
		expect(deploy.calls.filter((call) => call === 'restorePoint')).toHaveLength(2)

		const refused = deployment({ restorePoint: [{ state: 'failed', reason: 'azure: no backup' }] })
		const result = await refused.run()
		expect(result.steps.find((step) => step.id === 'init')?.error).toBe('azure: no backup')
		expect(refused.calls.some((call) => call.startsWith('startJob') || call.startsWith('putContainerApp'))).toBe(false)
		expect(JSON.stringify(refused.checkpoints)).not.toContain('migrationRequested')
	})

	test('whose start named no execution fails the run: the execution is never guessed, and the app is untouched', async () => {
		const deploy = deployment({ started: () => null })
		const result = await deploy.run()
		expect(result.status).toBe('failed')
		expect(result.steps.find((step) => step.id === 'init')?.error).toContain('named no execution')
		expect(deploy.calls.filter((call) => call.startsWith('startJob'))).toHaveLength(1)
		expect(deploy.calls.some((call) => call.startsWith('getJobExecution') || call.startsWith('putContainerApp'))).toBe(false)
	})

	test('that fails fails the run, the app untouched and the execution never stopped', async () => {
		const deploy = deployment({ executionState: 'failed' })
		const result = await deploy.run()
		expect(result.status).toBe('failed')
		expect(result.steps.find((step) => step.id === 'init')?.error).toBe('azure: init command 1 ended failed (execution j5-notes-prod-1)')
		expect(deploy.calls.filter((call) => call.startsWith('startJob'))).toHaveLength(1)
		expect(deploy.calls.some((call) => call.startsWith('putContainerApp'))).toBe(false)
	})
})

describe("the app's update", () => {
	test('whose answer is unknown is settled by the rollout', async () => {
		const deploy = deployment({
			putApp: () => {
				throw new AzureError('ContainerApps.Put', 'InternalServerError', 500, null, true)
			},
		})
		expect((await deploy.run()).status).toBe('succeeded')
		expect(deploy.lines.some((line) => line.includes("the update's answer is unknown (InternalServerError)"))).toBe(true)
	})

	test('that Azure refuses fails the run, which is submitted and so never discarded', async () => {
		const deploy = deployment({
			putApp: () => {
				throw new AzureError('ContainerApps.Put', 'InvalidParameterValueInContainerTemplate', 400, null, false)
			},
		})
		const result = await deploy.run()
		expect(result.status).toBe('failed')
		expect(result.checkpoint).toMatchObject({ appUpdateRequested: true })
		expect(deploy.calls.some((call) => call.startsWith('cancelRun'))).toBe(false)
	})

	test('whose revision fails fails the run', async () => {
		const deploy = deployment({ revision: { ...serving, provisioningState: 'failed' } })
		const result = await deploy.run()
		expect(result.status).toBe('failed')
		expect(result.steps.find((step) => step.id === 'rollout')?.error).toContain('failed to provision')
	})
})
