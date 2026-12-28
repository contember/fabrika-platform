// What Control does on an installation with a data jurisdiction (ADR-0113): what a job carries, where it says an
// environment's objects are, and which bucket a request of its own reaches. Without the setting nothing changes.

import { type ContractArtifact, contractDigest } from '@fabrika/auth-core'
import type { ProviderDeployInput } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import {
	cloudflareArtifact,
	cloudflareArtifactCodec,
	type CloudflareControlOptions,
	type CloudflareRunnerJob,
	cloudflareStoredTargetCodec,
	createCloudflareControlProvider,
} from '..'
import { cloudflareRunnerJobSchema } from '../control'
import type { DataJurisdictionSetting } from '../data-jurisdiction'
import { createCloudflareDumpUploads } from '../dump-uploads'
import { OBJECT_JURISDICTION_SINCE } from '../jurisdiction-gate'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const ISSUER = 'https://iam.example.com'
const NOW = new Date('2027-01-15T12:00:00Z')
const signal = new AbortController().signal
const exception = (resource: string, until = '2027-06-30') => ({ resource, reason: 'kept for now', by: 'ops', until })
const EU: DataJurisdictionSetting = { jurisdiction: 'eu', exceptions: [] }

const deployInput = (framework: string = OBJECT_JURISDICTION_SINCE): ProviderDeployInput => {
	const contract: ContractArtifact = notesArtifact
	return {
		runId: '0192f0c9-4d5e-7a10-9c3b-1f2e3d4c5b6a',
		app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes.git', ref: 'a'.repeat(40) } },
		environment: {
			appId: 'notes',
			env: 'prod',
			target: { provider: 'cloudflare', version: 1, payload: cloudflareStoredTargetCodec.encode({}) },
			artifact: { provider: 'cloudflare', version: 1, payload: cloudflareArtifactCodec.encode(cloudflareArtifact()) },
			access: { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.0', framework },
		},
		secrets: {},
		vars: {},
		managedEnvironment: {},
		dryRun: false,
		signal,
		events: { log: () => {}, externalId: async () => {}, checkpoint: async () => {}, boundary: async () => {} },
	}
}

function control(options: Partial<CloudflareControlOptions> = {}) {
	const jobs: CloudflareRunnerJob[] = []
	const clones: string[] = []
	const provider = createCloudflareControlProvider({
		accountId: 'account',
		apiToken: 'token',
		runnerKey: 'key',
		now: () => NOW,
		installationApps: async () => [{ app: 'notes', env: 'prod' }, { app: 'crm', env: 'prod' }],
		resolveSource: async () => ({ commitSha: 'a'.repeat(40) }),
		prepareClone: async ({ repoUrl }) => {
			clones.push(repoUrl)
			return { repoUrl }
		},
		startRun: async (job) => {
			jobs.push(job)
			return { state: 'succeeded' }
		},
		cancelRun: async () => {},
		...options,
	})
	return { provider, jobs, clones }
}

describe('the job of an installation with a data jurisdiction', () => {
	test("carries the setting, only the environment's exceptions, and where its objects are", async () => {
		const own = [
			exception('r2_bucket:prod-notes-files'),
			exception('kv_namespace:shared-cache'),
			exception('durable_object:notes@prod'),
			exception(`durable_object:notes@prod/${'a'.repeat(64)}`),
			exception('workers-logs'),
		]
		const others = [
			exception('r2_bucket:prod-crm-files'),
			exception('durable_object:crm@prod'),
			exception('durable_object:notes@stage'),
			exception('postgres:crm@prod'),
			exception('email:resend'),
		]
		const { provider, jobs } = control({ dataJurisdiction: { jurisdiction: 'eu', exceptions: [...own, ...others] } })
		await provider.deploy(deployInput())
		expect(jobs[0]?.approvedAccess).toMatchObject({ dataJurisdiction: { jurisdiction: 'eu', exceptions: own } })
		expect(jobs[0]?.approvedAccess).not.toHaveProperty('objectJurisdiction')

		const held = control({ dataJurisdiction: EU })
		await held.provider.deploy({ ...deployInput(), objectJurisdiction: 'eu' })
		expect(held.jobs[0]?.approvedAccess).toMatchObject({ dataJurisdiction: EU, objectJurisdiction: 'eu' })
		expect(held.jobs[0]?.approvedAccess).not.toHaveProperty('objectsMovedFrom')
		await held.provider.deploy({ ...deployInput(), objectJurisdiction: 'eu', objectsMovedFrom: 'none' })
		expect(held.jobs[1]?.approvedAccess).toMatchObject({ objectJurisdiction: 'eu', objectsMovedFrom: 'none' })
		expect(cloudflareRunnerJobSchema.safeParse(held.jobs[0]).success).toBe(true)
	})

	test('is the job it always was without the setting', async () => {
		const plain = control()
		await plain.provider.deploy(deployInput())
		expect(plain.jobs[0]?.approvedAccess).not.toHaveProperty('dataJurisdiction')
		expect(plain.jobs[0]?.approvedAccess).not.toHaveProperty('objectJurisdiction')
		expect(plain.provider.objectJurisdiction).toBeUndefined()
	})

	test('an ended setting holds nothing, and objects already in the jurisdiction are still reached there', async () => {
		const { provider, jobs } = control({ dataJurisdiction: { jurisdiction: null, exceptions: [] } })
		await provider.deploy({ ...deployInput(), objectJurisdiction: 'eu' })
		expect(jobs[0]?.approvedAccess).not.toHaveProperty('dataJurisdiction')
		expect(jobs[0]?.approvedAccess).toMatchObject({ objectJurisdiction: 'eu' })
	})

	test('is refused before the clone for objects outside, and for an exception that ended', async () => {
		const refused = async (setting: DataJurisdictionSetting | undefined, input: ProviderDeployInput): Promise<string> => {
			const { provider, jobs, clones } = control(setting === undefined ? {} : { dataJurisdiction: setting })
			const message = await provider.deploy(input).then(() => 'deployed', (error: unknown) => String(error))
			expect([jobs, clones]).toEqual([[], []])
			return message
		}
		expect(await refused(EU, deployInput())).toContain('durable_object:notes@prod')
		const ended: DataJurisdictionSetting = { jurisdiction: 'eu', exceptions: [exception('durable_object:notes@prod', '2027-01-14')] }
		expect(await refused(ended, deployInput())).toContain('2027-01-14')
		// Whatever the setting: this release would open other, empty objects.
		expect(await refused(undefined, { ...deployInput('0.9.0-dev.50'), objectJurisdiction: 'eu' })).toContain('cannot reach them there')
		expect(await refused(EU, { ...deployInput(), objectJurisdiction: 'mars' })).toContain('not one this release knows')
		expect(await refused(EU, { ...deployInput(), objectJurisdiction: 'eu', objectsMovedFrom: 'mars' })).toContain('does not know that place')
	})
})

describe("where Control says an environment's objects are", () => {
	const PROXY = [{ type: 'service', name: 'APP', service: 'prod-notes' }]
	const deployed = (variables: readonly { type: string; name: string; text: string }[] = []): FakeCloudflareAccount => ({
		workers: { 'prod-notes-proxy': ISSUER, 'prod-notes': ISSUER },
		workerBindings: { 'prod-notes-proxy': PROXY, 'prod-notes': variables },
	})
	const placed = (account: FakeCloudflareAccount, setting: DataJurisdictionSetting = EU, framework?: string): Promise<string | null> => {
		const { provider } = control({ dataJurisdiction: setting, cloudflareFetch: fakeCloudflareApi(account) })
		if (provider.objectJurisdiction === undefined) throw new Error('an installation with the setting answers it')
		return provider.objectJurisdiction({ environment: deployInput(framework).environment, signal })
	}

	test('in the jurisdiction for a new environment, beside other deployments', async () => {
		expect(await placed({})).toBe('eu')
		expect(await placed({ namespaces: [{ id: 'n', script: 'prod-crm', class: 'FabrikaApplication' }] })).toBe('eu')
		expect(await placed({}, { jurisdiction: null, exceptions: [] })).toBeNull()
	})

	test('outside for one deployed before the setting, and wherever its own Worker says', async () => {
		expect(await placed(deployed())).toBeNull()
		const variable = { type: 'plain_text', name: 'FABRIKA_APPLICATION_JURISDICTION', text: 'eu' }
		expect(await placed(deployed([variable]))).toBe('eu')
		expect(await placed(deployed([variable]), { jurisdiction: null, exceptions: [] })).toBe('eu')
		await expect(placed(deployed([{ ...variable, text: 'mars' }]))).rejects.toThrow('names no jurisdiction')
	})

	test('outside for a new environment on a release that cannot reach it, which only an exception then deploys', async () => {
		expect(await placed({}, EU, '0.9.0-dev.50')).toBeNull()
	})

	test("by the Worker the environment's proxy binds, whatever its config named it", async () => {
		const account: FakeCloudflareAccount = {
			workers: { 'prod-notes-proxy': ISSUER, 'prod-legacy': ISSUER },
			workerBindings: { 'prod-notes-proxy': [{ type: 'service', name: 'APP', service: 'prod-legacy' }] },
		}
		expect(await placed(account)).toBeNull()
	})

	test('a move needs exceptions that hold a day beyond now, for its deploy back', () => {
		const refusal = (until: string) => {
			const exceptions = ['durable_object:notes@prod', 'r2_bucket:prod-notes-files'].map((resource) => exception(resource, until))
			const { provider } = control({ dataJurisdiction: { jurisdiction: 'eu', exceptions } })
			return provider.filesRelocation?.moveRefusal?.({
				target: { appId: 'notes', env: 'prod' },
				framework: OBJECT_JURISDICTION_SINCE,
				source: 'prod-notes-files',
			})
		}
		const day = (offset: number) => new Date(NOW.getTime() + offset * 86_400_000).toISOString().slice(0, 10)
		expect(refusal(day(1))).toBeNull()
		expect(refusal(day(0))).toBe('no_way_back')
	})

	test('nowhere it can name when a Worker holds objects and no proxy names it', async () => {
		await expect(placed({ namespaces: [{ id: 'n', script: 'prod-notes', class: 'FabrikaApplication' }] })).rejects.toThrow('cannot tell')
	})
})

describe('the buckets Control reaches itself', () => {
	const ACCOUNT = '0123456789abcdef0123456789abcdef'
	const uploads = (account: FakeCloudflareAccount, bucketJurisdictions?: readonly 'eu'[]) => {
		const api = fakeCloudflareApi(account)
		return createCloudflareDumpUploads({
			accountId: ACCOUNT,
			apiToken: 'token',
			...(bucketJurisdictions === undefined ? {} : { bucketJurisdictions }),
			fetch: async (url, init) =>
				url.endsWith('/tokens/verify') ? Response.json({ success: true, result: { id: 'f'.repeat(32), status: 'active' }, errors: [] }) : api(url, init),
		})
	}
	const hostOf = async (target: ReturnType<typeof uploads>): Promise<string> =>
		new URL(await target.uploadUrl('prod-notes-files', 'dump/manifest.json', 600, signal)).host

	test("a bucket in the jurisdiction is reached at the jurisdiction's own host, any other where it was", async () => {
		const seen: string[] = []
		const inside = uploads({ r2: ['prod-notes-files'], jurisdictions: { 'r2_bucket:prod-notes-files': 'eu' }, seen }, ['eu'])
		expect(await hostOf(inside)).toBe(`${ACCOUNT}.eu.r2.cloudflarestorage.com`)
		const asked = seen.length
		await hostOf(inside)
		expect(seen).toHaveLength(asked)
		expect(await hostOf(uploads({ r2: ['prod-notes-files'] }, ['eu']))).toBe(`${ACCOUNT}.r2.cloudflarestorage.com`)

		const untold: string[] = []
		expect(await hostOf(uploads({ seen: untold }))).toBe(`${ACCOUNT}.r2.cloudflarestorage.com`)
		expect(untold).toEqual([])
	})

	test('an import finds a source bucket in the jurisdiction, and none where there is none', async () => {
		const account = { r2: ['prod-notes-files'], jurisdictions: { 'r2_bucket:prod-notes-files': 'eu' } }
		const { provider } = control({ dataJurisdiction: EU, cloudflareFetch: fakeCloudflareApi(account) })
		expect(await provider.filesRelocation?.location('prod-notes-files', signal)).toBe('eu')
		expect(await provider.filesRelocation?.location('prod-crm-files', signal)).toBeNull()
	})

	test('a bucket left in the jurisdiction counts as what remains of an environment', async () => {
		const account = { r2: ['prod-notes-files'], jurisdictions: { 'r2_bucket:prod-notes-files': 'eu' } }
		const { provider } = control({ dataJurisdiction: EU, cloudflareFetch: fakeCloudflareApi(account) })
		expect(await provider.environmentRemains?.({ environment: deployInput().environment, signal })).toBe('the R2 bucket `prod-notes-files`')
	})

	test('no relocation starts or creates a bucket while a jurisdiction is in force', async () => {
		const sent: string[] = []
		const { provider } = control({ dataJurisdiction: EU, locationHint: 'weur', cloudflareFetch: fakeCloudflareApi({ seen: sent }) })
		expect(provider.filesRelocation?.locationHint).toBeNull()
		await expect(provider.filesRelocation?.create('prod-notes-files-weur', 'weur', signal)).rejects.toThrow('outside')
		expect(sent).toEqual([])
		const ended = control({ dataJurisdiction: { jurisdiction: null, exceptions: [] }, locationHint: 'weur' })
		expect(ended.provider.filesRelocation?.locationHint).toBe('weur')
	})
})
