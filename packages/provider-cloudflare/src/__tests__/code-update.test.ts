// A rollback deploy (`ProviderDeployInput.rollback`) resets the application's Durable Objects onto the rollback at once:
// once the runner succeeded, Control deploys the version the application Worker serves again with
// `code_update_strategy: immediate`. Every other deploy keeps Cloudflare's deferred update, and a failed code update
// never fails the rollback, whose deferred update still arrives.

import { contractDigest, parseManagedEnvironment } from '@fabrika/auth-core'
import type { ProviderDeployInput } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { cloudflareArtifact, cloudflareArtifactCodec, cloudflareStoredTargetCodec, createCloudflareControlProvider } from '..'
import { IMMEDIATE_UPDATE_MESSAGE } from '../code-update'
import type { CloudflareRunOutcome } from '../control'

const TOKEN = 'cf-account-token-of-the-suite'
const API = 'https://api.cloudflare.com/client/v4/accounts/account-1/workers/scripts'
const RUN_ID = '0192f0c9-4d5e-7a10-9c3b-1f2e3d4c5b6a'
const ROLLBACK_VERSION = '5a1c2b3d-0000-4000-8000-00000000000b'

interface Sent {
	readonly method: string
	readonly url: string
	readonly authorization: string | null
	readonly redirect: RequestRedirect | undefined
	readonly body: unknown
}

const SERVING_ONE = { deployments: [{ id: 'd2', versions: [{ version_id: ROLLBACK_VERSION, percentage: 100 }] }, { id: 'd1', versions: [] }] }

function cloudflare(
	options: {
		deployments?: unknown
		answer?: (url: string, method: string, signal: AbortSignal | null | undefined) => Response | Promise<Response> | null
		outcome?: CloudflareRunOutcome
	} = {},
) {
	const sent: Sent[] = []
	const results: Record<string, unknown> = {
		[`${API}/prod-notes-proxy/settings`]: { bindings: [{ type: 'service', name: 'APP', service: 'prod-notes' }] },
		[`${API}/prod-notes/deployments`]: options.deployments ?? SERVING_ONE,
	}
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const method = init.method ?? 'GET'
		sent.push({
			method,
			url,
			authorization: new Headers(init.headers).get('authorization'),
			redirect: init.redirect,
			body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
		})
		const answered = (await options.answer?.(url, method, init.signal)) ?? null
		if (answered !== null) return answered
		if (method === 'POST') return Response.json({ success: true, result: { id: 'd3' }, errors: [] })
		const result = results[url]
		return result === undefined
			? Response.json({ success: false, result: null, errors: [{ code: 10007, message: 'not found' }] }, { status: 404 })
			: Response.json({ success: true, result, errors: [] })
	}
	const provider = createCloudflareControlProvider({
		accountId: 'account-1',
		apiToken: TOKEN,
		runnerKey: 'runner-key',
		resolveSource: async () => ({ commitSha: 'a'.repeat(40) }),
		prepareClone: async (source) => ({ repoUrl: source.repoUrl }),
		startRun: async () => options.outcome ?? { state: 'succeeded' },
		cancelRun: async () => {},
		recoverRun: async () => options.outcome ?? { state: 'succeeded' },
		cloudflareFetch: fetch,
		codeUpdateTimeoutMs: 50,
	})
	const logs: string[] = []
	const deploy = (overrides: Partial<ProviderDeployInput> = {}) => provider.deploy({ ...deployInput(logs), ...overrides })
	const reconcile = (rollback: boolean) => {
		if (provider.reconcile === undefined) throw new Error('the Cloudflare provider reconciles runs')
		return provider.reconcile({
			runId: RUN_ID,
			externalId: RUN_ID,
			environment: deployInput(logs).environment,
			signal: new AbortController().signal,
			log: async (line) => {
				logs.push(line)
			},
			...(rollback ? { rollback: true } : {}),
		})
	}
	return { sent, logs, deploy, reconcile }
}

const deployInput = (logs: string[]): ProviderDeployInput => ({
	runId: RUN_ID,
	app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes.git', ref: 'a'.repeat(40) } },
	environment: {
		appId: 'notes',
		env: 'prod',
		domain: 'notes.example.com',
		target: { provider: 'cloudflare', version: cloudflareStoredTargetCodec.version, payload: cloudflareStoredTargetCodec.encode({}) },
		artifact: {
			provider: 'cloudflare',
			version: cloudflareArtifactCodec.version,
			payload: cloudflareArtifactCodec.encode(cloudflareArtifact('fabrika.config.ts')),
		},
		access: {
			contract: notesArtifact,
			contractDigest: contractDigest(notesArtifact),
			schema: schemaFromContract(notesArtifact),
			checker: '0.9.0',
			framework: '0.9.0',
		},
	},
	secrets: {},
	vars: {},
	managedEnvironment: parseManagedEnvironment({}),
	dryRun: false,
	signal: new AbortController().signal,
	events: {
		log: (line) => logs.push(line),
		externalId: async () => {},
		checkpoint: async () => {},
		boundary: async () => {},
	},
})

describe("a rollback deploy updates the application's Durable Object code at once", () => {
	test('deploys the serving version again with an immediate code update, with the token, no redirect followed', async () => {
		const api = cloudflare()
		expect(await api.deploy({ rollback: true })).toEqual({ state: 'succeeded', replacedRunning: true })
		expect(api.sent.map((sent) => `${sent.method} ${sent.url}`)).toEqual([
			`GET ${API}/prod-notes-proxy/settings`,
			`GET ${API}/prod-notes/deployments`,
			`POST ${API}/prod-notes/deployments`,
		])
		for (const sent of api.sent) {
			expect(sent.authorization).toBe(`Bearer ${TOKEN}`)
			expect(sent.redirect).toBe('manual')
		}
		expect(api.sent[2]?.body).toEqual({
			strategy: 'percentage',
			versions: [{ version_id: ROLLBACK_VERSION, percentage: 100 }],
			annotations: { 'workers/message': IMMEDIATE_UPDATE_MESSAGE },
			code_update_strategy: { mode: 'immediate' },
		})
		expect(api.logs).toEqual([`rollback: deployed version ${ROLLBACK_VERSION} again with an immediate Durable Object code update`])
	})

	test('an ordinary deploy, a failed rollback and a dry rollback keep the deferred update', async () => {
		const ordinary = cloudflare()
		expect(await ordinary.deploy()).toEqual({ state: 'succeeded' })
		expect(ordinary.sent).toEqual([])

		const failed = cloudflare({ outcome: { state: 'failed', exitCode: 1 } })
		expect((await failed.deploy({ rollback: true })).state).toBe('failed')
		expect(failed.sent).toEqual([])

		const dry = cloudflare()
		await dry.deploy({ rollback: true, dryRun: true })
		expect(dry.sent).toEqual([])
	})

	test('a Worker serving a split is never deployed again; the rollback still succeeds', async () => {
		const split = {
			deployments: [{ versions: [{ version_id: ROLLBACK_VERSION, percentage: 50 }, { version_id: 'other', percentage: 50 }] }],
		}
		const api = cloudflare({ deployments: split })
		expect(await api.deploy({ rollback: true })).toEqual({ state: 'succeeded' })
		expect(api.sent.map((sent) => sent.method)).toEqual(['GET', 'GET'])
		expect(api.logs).toEqual([
			'rollback: the immediate Durable Object code update failed (cloudflare: prod-notes serves no single version at 100%); the objects take the rollback up within 300 s',
		])
	})

	test("a refused code update names the status and Cloudflare's code, never its message or the token; the rollback still succeeds", async () => {
		const api = cloudflare({
			answer: (_url, method) =>
				method === 'POST'
					? Response.json({ success: false, result: null, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 })
					: null,
		})
		expect(await api.deploy({ rollback: true })).toEqual({ state: 'succeeded' })
		expect(api.logs).toEqual([
			'rollback: the immediate Durable Object code update failed (cloudflare: deploying prod-notes with an immediate code update failed (HTTP 403, Cloudflare error 10000)); the objects take the rollback up within 300 s',
		])
		expect(api.logs.join('\n')).not.toContain(TOKEN)
	})

	test('a successor that settles the rollback through reconcile updates the objects too; an ordinary run does not', async () => {
		const rollback = cloudflare()
		expect(await rollback.reconcile(true)).toEqual({ state: 'succeeded' })
		expect(rollback.sent.map((sent) => sent.method)).toEqual(['GET', 'GET', 'POST'])
		expect(rollback.logs).toEqual([`rollback: deployed version ${ROLLBACK_VERSION} again with an immediate Durable Object code update`])

		const ordinary = cloudflare()
		expect(await ordinary.reconcile(false)).toEqual({ state: 'succeeded' })
		expect(ordinary.sent).toEqual([])
	})

	test('a code update that never answers is abandoned at its timeout; the rollback still succeeds', async () => {
		const api = cloudflare({
			answer: (_url, method, signal) =>
				method === 'POST'
					? new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
					: null,
		})
		expect(await api.deploy({ rollback: true })).toEqual({ state: 'succeeded' })
		expect(api.sent.map((sent) => sent.method)).toEqual(['GET', 'GET', 'POST'])
		expect(api.logs).toHaveLength(1)
		expect(api.logs[0]).toStartWith('rollback: the immediate Durable Object code update failed (')
	})
})
