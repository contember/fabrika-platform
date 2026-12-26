// The Worker's cron handler as Cloudflare calls it: the composition in `scheduled()`, over the real maintenance pass, the
// SQL schema, the vault and the ops channel's wire. Only the network is a stand-in.

import {
	opsKeyDigest,
	parseOpsExportRequest,
	parseOpsImportRequest,
	parseOpsInspectRequest,
	parseOpsOperation,
	parseOpsStateRequest,
} from '@fabrika/auth-core'
import { SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { type OpsTarget, startBackup } from '../data-operations'
import { opsKeyPurpose } from '../ops-key'
import type { WorkerBindings } from '../platform-cf'
import { RESTART_GRACE_S } from '../run-lifecycle'
import { Vault } from '../vault'
import { createHarness, type Harness } from './helpers/harness'
import { FakeEnvironments, GATED, key } from './helpers/ops-environments'
import { providerEnvironment } from './helpers/provider'

// See `worker-queue.test.ts`: bun's module mocks are process-wide, so the stub offers every export another suite's does.
mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
	DurableObject: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
}))

const { Vozka } = await import('../index')

const TARGET: OpsTarget = { appId: 'crm', env: 'prod' }
const DOMAIN = 'prod.crm.example.com'
const OPS_KEY = 'ok_scheduled_test'

const unexpected = (): never => {
	throw new Error('unexpected binding access')
}

function bindings(harness: Harness, vaultKey: string): WorkerBindings {
	return {
		ENVIRONMENT: 'stage',
		DB: harness.d1,
		ASSETS: { fetch: unexpected, connect: unexpected },
		RUN_LOGS: {
			head: unexpected,
			get: unexpected,
			put: unexpected,
			createMultipartUpload: unexpected,
			resumeMultipartUpload: unexpected,
			delete: unexpected,
			list: unexpected,
		},
		DEPLOY_QUEUE: { send: unexpected, sendBatch: unexpected, metrics: unexpected },
		FABRIKA_CONTROL_VAULT_KEY: vaultKey,
		CLOUDFLARE_ACCOUNT_ID: 'account',
		CLOUDFLARE_API_TOKEN: 'token',
	}
}

/** Serves the fake environment at its domain over the ops channel's wire; any other request fails the test. */
function opsNetwork(environments: FakeEnvironments) {
	const refused: string[] = []
	const answer = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		if (url.host !== DOMAIN || request.headers.get('authorization') !== `Bearer ${OPS_KEY}`) {
			refused.push(request.url)
			return new Response(null, { status: 404 })
		}
		const body: unknown = await request.json()
		const operation = parseOpsOperation(url.pathname)
		const inspect = operation === 'inspect' ? parseOpsInspectRequest(body) : null
		if (inspect !== null) {
			const inspected = await environments.inspect(TARGET, inspect)
			return inspected.kind === 'ok' ? Response.json(inspected.value.view) : new Response(null, { status: 500 })
		}
		const state = operation === 'state' ? parseOpsStateRequest(body) : null
		const exporting = operation === 'export' ? parseOpsExportRequest(body) : null
		const importing = operation === 'import' ? parseOpsImportRequest(body) : null
		const answered = state !== null
			? await environments.state(TARGET, state)
			: exporting !== null
			? await environments.export(TARGET, exporting)
			: importing !== null
			? await environments.import(TARGET, importing)
			: null
		if (answered?.kind === 'ok') return Response.json(answered.value)
		refused.push(`${request.url}: ${answered?.kind ?? 'unparsed'}`)
		return new Response(null, { status: 500 })
	}
	const fetching = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(answer, { preconnect: fetch.preconnect }))
	return { refused, restore: () => fetching.mockRestore() }
}

let harness: Harness
let restore: (() => void)[] = []

beforeEach(() => {
	harness = createHarness()
	restore = [spyOn(console, 'info').mockImplementation(() => {}), spyOn(console, 'warn').mockImplementation(() => {})]
		.map((spy) => () => spy.mockRestore())
})

afterEach(() => {
	for (const undo of restore) undo()
	harness.sqlite.close()
})

test('scheduled() carries on a backup that is running, over the ops channel, to its end', async () => {
	const vaultKey = randomBytes(32).toString('base64')
	const { repositories, d1 } = harness
	await repositories.registry.createApp({ id: TARGET.appId, repoUrl: 'github.com/acme/crm' })
	await repositories.registry.upsertAppEnv({ ...providerEnvironment(TARGET.appId, TARGET.env, { domain: DOMAIN }), provider: 'cloudflare' })
	await d1.prepare('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ? WHERE app_id = ?')
		.bind(uuidv7(), JSON.stringify({ version: 1, contract: notesArtifact, migrations: [], checker: GATED }), TARGET.appId).run()
	const keyId = uuidv7()
	const { scope, label } = opsKeyPurpose(TARGET.appId, TARGET.env, keyId)
	const valueRef = await (await Vault.create(d1, vaultKey)).putSecret(scope, label, OPS_KEY)
	await d1.prepare(`INSERT INTO app_env_ops_keys (app_id, env, key_id, value_ref, digest, handed_by, created_at, domain)
		VALUES (?, ?, ?, ?, ?, 'run-1', 1, ?)`).bind(TARGET.appId, TARGET.env, keyId, valueRef, opsKeyDigest(OPS_KEY), DOMAIN).run()

	const environments = new FakeEnvironments()
	const started = await startBackup({ repositories, lock: new SqlDeployLocks(d1), ops: environments }, { ...TARGET, actor: 'user:test' })
	expect(started).toMatchObject({ kind: 'started', operation: { state: 'running' } })

	const network = opsNetwork(environments)
	restore.push(network.restore)
	const worker: unknown = Reflect.construct(Vozka, [{ waitUntil: () => {} }, bindings(harness, vaultKey)])
	if (!(worker instanceof Vozka)) throw new Error('failed to construct the mocked Worker entrypoint')
	await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now(), noRetry: () => {} })

	expect(network.refused).toEqual([])
	expect(await repositories.backups.listForEnvironment(TARGET.appId, TARGET.env, { limit: 10 }))
		.toMatchObject([{ state: 'succeeded', rehearsal: 'passed', parts: 3 }])
	expect(environments.published.get(key(TARGET, 'application'))?.mode).toBe('open')
})

test('scheduled() settles a run its invocation left behind', async () => {
	const { repositories, d1 } = harness
	await repositories.registry.createApp({ id: TARGET.appId, repoUrl: 'github.com/acme/crm' })
	await repositories.registry.upsertAppEnv({ ...providerEnvironment(TARGET.appId, TARGET.env), provider: 'cloudflare' })
	await repositories.runs.createRun({
		id: 'run-1',
		appId: TARGET.appId,
		env: TARGET.env,
		ref: 'refs/heads/main',
		trigger: 'manual',
		actor: 'user:test',
	})
	// Past the restart grace and short of the stale sweep's age, so only the provider reconcile settles it.
	const started = Math.floor(Date.now() / 1000) - (RESTART_GRACE_S + 60)
	await d1.prepare(`UPDATE runs SET status = 'running', created_at = ?, started_at = ?`).bind(started, started).run()

	const network = opsNetwork(new FakeEnvironments())
	restore.push(network.restore)
	const worker: unknown = Reflect.construct(Vozka, [{ waitUntil: () => {} }, bindings(harness, randomBytes(32).toString('base64'))])
	if (!(worker instanceof Vozka)) throw new Error('failed to construct the mocked Worker entrypoint')
	await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now(), noRetry: () => {} })

	expect(network.refused).toEqual([])
	expect((await repositories.runs.getRun('run-1'))?.status).toBe('failed')
})
