// Deleting an application environment revokes its keys at IAM: the deletion queues a revocation of every key its records
// name, its own workloads' and its connector keys at each owner, and the maintenance pass's revocation step has IAM
// revoke them, so none of them exchanges for a token afterwards.

import { schemaFromContract } from '@fabrika/app/contract'
import type { ContractArtifact } from '@fabrika/auth-core'
import { SqlDeployLocks } from '@fabrika/platform'
import { unusedDatabase } from '@fabrika/platform/testing'
import { afterEach, describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import {
	createHarness as createIamHarness,
	type Harness as IamHarness,
	TEST_SIGNING_ENV,
	TEST_SIGNING_KEYS,
} from '../../../iam/src/__tests__/helpers/harness'
import { createIamApp } from '../../../iam/src/app'
import { BUN_PASSWORD_HASHING } from '../../../iam/src/node/password-hashing'
import { mintFromKey } from '../../../iam/src/tokens'
import { AppEnvChangedError, AppEnvLeaseHeldError } from '../db'
import { acquireLease, runLeaseKey } from '../lease'
import { Vault } from '../vault'
import { iamWorkloadKeyIssuer, VaultWorkloadCredentials } from '../workload-credentials'
import { createHarness, queryRows } from './helpers/harness'

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))
const IAM_ORIGIN = 'https://iam.deletion.test'
const PROVISIONING_KEY = `px_${'d'.repeat(43)}`

/** The owner: the notes contract, which exports `products` to `shop`. */
const owner: ContractArtifact = { ...notesArtifact, imports: {} }
/** The consumer `shop`: the notes contract's job and webhook, importing `products` from `notes`, exporting nothing. */
const consumer: ContractArtifact = {
	...notesArtifact,
	exports: {},
	imports: {
		notes: { app: 'notes', export: 'products', version: 1, digest: 'sha256:0000', procedures: ['get'], usedBy: ['api.notes.list'], timeoutMs: 3000 },
	},
}

describe('deleting an application environment', () => {
	let iam: IamHarness | null = null
	afterEach(() => {
		iam?.sqlite.close()
		iam = null
	})

	function iamFetch(h: IamHarness, request: Request): Promise<Response> {
		return createIamApp().fetch(request, {
			DB: unusedDatabase,
			REPOSITORIES: h.repositories,
			PASSWORD_HASHING: BUN_PASSWORD_HASHING,
			HUMAN_EMAIL_DOMAINS: '[]',
			HUMAN_EMAILS: '[]',
			IAM_BOOTSTRAP_ADMINS: '[]',
			ENVIRONMENT: 'stage',
			ISSUER: IAM_ORIGIN,
			FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
			FABRIKA_IAM_PROVISIONING_KEY: PROVISIONING_KEY,
			OIDC_ISSUER: 'https://idp.test',
			OIDC_CLIENT_ID: 'client',
			OIDC_CLIENT_SECRET: 'secret',
			OIDC_SCOPES: '',
			OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
		}, { waitUntil() {} })
	}

	async function putSchema(h: IamHarness, app: string, artifact: ContractArtifact): Promise<void> {
		const response = await iamFetch(
			h,
			new Request(`${IAM_ORIGIN}/admin/apps/${encodeURIComponent(app)}/schema`, {
				method: 'PUT',
				headers: { authorization: `Bearer ${PROVISIONING_KEY}`, 'content-type': 'application/json' },
				body: JSON.stringify(schemaFromContract(artifact)),
			}),
		)
		expect(response.status).toBe(200)
	}

	/** Whether IAM mints a token at `app` from `key`, as it does for a job's, a webhook's and a connector's key. */
	async function exchanges(h: IamHarness, key: string, app: string): Promise<boolean> {
		const { result } = await mintFromKey(h.makeServices({ environment: 'stage', issuer: IAM_ORIGIN }), TEST_SIGNING_ENV, { app, key, requestId: 'r' })
		return result.ok
	}

	async function world() {
		const h = createIamHarness()
		iam = h
		await putSchema(h, 'notes@prod', owner)
		await putSchema(h, 'shop@prod', consumer)
		const harness = createHarness()
		const { registry } = harness.repositories
		for (const app of ['notes', 'shop']) {
			await registry.createApp({ id: app, repoUrl: `github.com/acme/${app}` })
			await registry.upsertAppEnv({
				appId: app,
				env: 'prod',
				namespaceId: null,
				provider: 'test',
				providerTargetJson: JSON.stringify({ provider: 'test', version: 1, payload: {} }),
				providerArtifactJson: JSON.stringify({ provider: 'test', version: 1, payload: {} }),
			})
		}
		const vault = await Vault.create(harness.d1, KEY)
		const issuer = iamWorkloadKeyIssuer({
			origin: IAM_ORIGIN,
			provisioningKey: PROVISIONING_KEY,
			fetch: (input, init) => iamFetch(h, new Request(input, init)),
		})
		const credentials = new VaultWorkloadCredentials(harness.repositories.workloadCredentials, () => Promise.resolve(vault), issuer)
		const lease = await acquireLease(new SqlDeployLocks(harness.d1), runLeaseKey('shop', 'prod'))
		if (lease === null) throw new Error('the environment lease is free')
		const handed = await credentials.reconcile('shop', 'prod', consumer, { fence: () => lease.fence(), signal: lease.signal })
		await lease.release()
		const keys = {
			job: handed.variables.FABRIKA_JOB_PURGE_DELETED_KEY,
			webhook: handed.variables.FABRIKA_WEBHOOK_GITHUB_KEY,
			connector: handed.variables.FABRIKA_CONNECT_NOTES_KEY,
		}
		if (keys.job === undefined || keys.webhook === undefined || keys.connector === undefined) {
			throw new Error('the deploy handed a job, a webhook and a connector key')
		}
		expect(await exchanges(h, keys.job, 'shop@prod')).toBe(true)
		expect(await exchanges(h, keys.webhook, 'shop@prod')).toBe(true)
		expect(await exchanges(h, keys.connector, 'notes@prod')).toBe(true)
		return { h, harness, credentials, keys: { job: keys.job, webhook: keys.webhook, connector: keys.connector } }
	}

	test("revokes the environment's own workload keys and its connector keys at their owner", async () => {
		const { h, harness, credentials, keys } = await world()
		expect(await harness.repositories.registry.deleteAppEnv('shop', 'prod')).toBe(true)
		expect(await credentials.retryRevocations()).toEqual({ revoked: 3, failed: 0 })
		expect(await exchanges(h, keys.job, 'shop@prod')).toBe(false)
		expect(await exchanges(h, keys.webhook, 'shop@prod')).toBe(false)
		expect(await exchanges(h, keys.connector, 'notes@prod')).toBe(false)
		expect(queryRows(harness.sqlite, 'SELECT * FROM app_env_workload_key_revocations')).toEqual([])
	})

	test('deleting the whole application revokes them too', async () => {
		const { h, harness, credentials, keys } = await world()
		expect(await harness.repositories.registry.deleteApp('shop')).toBe(true)
		expect(await credentials.retryRevocations()).toEqual({ revoked: 3, failed: 0 })
		expect(await exchanges(h, keys.job, 'shop@prod')).toBe(false)
		expect(await exchanges(h, keys.connector, 'notes@prod')).toBe(false)
	})

	test('a revocation IAM does not confirm stays queued, and a deletion that does not apply queues none', async () => {
		const { h, harness, credentials } = await world()
		const queued = () => harness.repositories.workloadCredentials.listRevocations()
		// At a generation the environment no longer has, nothing is deleted and nothing is queued.
		const generation = (await harness.repositories.registry.getAppEnv('shop', 'prod'))?.generation ?? 0
		await expect(harness.repositories.registry.deleteAppEnv('shop', 'prod', generation + 1)).rejects.toThrow(AppEnvChangedError)
		expect(await queued()).toEqual([])
		expect(await harness.repositories.registry.deleteAppEnv('shop', 'prod', generation)).toBe(true)
		h.sqlite.close()
		expect(await credentials.retryRevocations()).toEqual({ revoked: 0, failed: 3 })
		expect((await queued()).map(({ owner, kind, name }) => ({ owner, kind, name }))).toEqual([
			{ owner: 'notes', kind: 'app', name: 'shop' },
			{ owner: 'shop', kind: 'job', name: 'purgeDeleted' },
			{ owner: 'shop', kind: 'webhook', name: 'github' },
		])
		// A Control of an earlier release reads every row of this table as a connector's: it holds only connector keys.
		expect(queryRows(harness.sqlite, 'SELECT app_id, env, owner FROM app_env_workload_key_revocations')).toEqual([
			{ app_id: 'shop', env: 'prod', owner: 'notes' },
		])
		iam = null
	})

	test('while a run holds the environment lease, a deletion is refused and queues nothing, so no key it issues escapes', async () => {
		const { h, harness, credentials, keys } = await world()
		const locks = new SqlDeployLocks(harness.d1)
		const run = await acquireLease(locks, runLeaseKey('shop', 'prod'))
		if (run === null) throw new Error('the environment lease is free')
		const protection = queryRows(harness.sqlite, 'SELECT * FROM app_env_protection ORDER BY app_id, env')
		await expect(harness.repositories.registry.deleteAppEnv('shop', 'prod')).rejects.toThrow(AppEnvLeaseHeldError)
		await expect(harness.repositories.registry.deleteApp('shop')).rejects.toThrow(AppEnvLeaseHeldError)
		expect(await harness.repositories.workloadCredentials.listRevocations()).toEqual([])
		// A refused deletion writes nothing, its tombstone included.
		expect(queryRows(harness.sqlite, 'SELECT * FROM app_env_protection ORDER BY app_id, env')).toEqual(protection)
		expect(await harness.repositories.registry.getAppEnv('shop', 'prod')).not.toBeNull()
		await run.release()
		// Once the run released it, the deletion applies and leaves the lease free.
		expect(await harness.repositories.registry.deleteAppEnv('shop', 'prod')).toBe(true)
		expect(queryRows(harness.sqlite, 'SELECT * FROM deploy_locks')).toEqual([])
		expect(await credentials.retryRevocations()).toEqual({ revoked: 3, failed: 0 })
		expect(await exchanges(h, keys.job, 'shop@prod')).toBe(false)
	})
})
