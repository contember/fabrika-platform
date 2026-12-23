import { describe, expect, test } from 'bun:test'
import {
	assertNoAccountToken,
	assertProvisioningCredentialKept,
	configDatabase,
	findHyperdriveConfig,
	holdsProvisioningCredential,
	hyperdriveConfigName,
	type ProvisioningExposure,
	writeHyperdriveConfig,
} from '../database'
import type { CloudflareApiFetch } from '../worker-secrets'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const PROVISIONING = 'postgres://owner:pr%40vision-secret-0123456789@db.example.com:5432/notes_db'
const ORIGIN = { host: 'db.example.com', port: 5432, database: 'notes_db', user: 'run_notes', password: 'derived-runtime-password' }
const signal = new AbortController().signal

const api = (account: FakeCloudflareAccount, fetch?: CloudflareApiFetch) => ({
	accountId: 'acc-1',
	apiToken: 'tok-1',
	fetch: fetch ?? fakeCloudflareApi(account),
})

describe('the config field that chooses Postgres', () => {
	test('reads exactly `{ kind: postgres, provisioningSecret }`, and none as SQLite', () => {
		expect(configDatabase({ id: 'notes' })).toBeNull()
		expect(configDatabase({ database: { kind: 'postgres', provisioningSecret: 'DATABASE_URL' } })).toEqual({
			kind: 'postgres',
			provisioningSecret: 'DATABASE_URL',
		})
	})

	test('refuses any other shape: a checkout config is not trusted', () => {
		for (
			const database of [
				null,
				'postgres',
				{ kind: 'mysql', provisioningSecret: 'DATABASE_URL' },
				{ kind: 'postgres' },
				{ kind: 'postgres', provisioningSecret: 'not a name' },
				{ kind: 'postgres', provisioningSecret: 'DATABASE_URL', url: 'postgres://x' },
			]
		) {
			expect(() => configDatabase({ database })).toThrow("cloudflare: the config's `database` is not")
		}
	})

	test("names the environment's Hyperdrive config under the installation's prefix", () => {
		expect(hyperdriveConfigName('', { app: 'notes', env: 'stage' })).toBe('stage-notes-database')
		expect(hyperdriveConfigName('stg-', { app: 'notes', env: 'stage' })).toBe('stg-stage-notes-database')
	})
})

describe('the Hyperdrive REST client', () => {
	test('creates a config with caching disabled, then reads it back', async () => {
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [], seen: [], sent: [] }
		const id = await writeHyperdriveConfig(api(account), { name: 'stage-notes-database', existing: null, origin: ORIGIN }, signal)
		expect(id).toMatch(/^[0-9a-f]{32}$/)
		expect(account.hyperdriveWrites).toEqual([{
			method: 'POST',
			id: null,
			body: {
				name: 'stage-notes-database',
				origin: { scheme: 'postgres', ...ORIGIN },
				caching: { disabled: true },
			},
		}])
		expect(account.seen?.map((url) => new URL(url).pathname)).toEqual([
			'/client/v4/accounts/acc-1/hyperdrive/configs',
			`/client/v4/accounts/acc-1/hyperdrive/configs/${id}`,
		])
		// The account token, and no redirect followed.
		expect(account.sent?.every((sent) => sent.authorization === 'Bearer tok-1' && sent.redirect === 'manual')).toBe(true)
	})

	test('replaces an existing config by its id, caching sent again', async () => {
		const existing = 'b'.repeat(32)
		const account: FakeCloudflareAccount = { hyperdrive: [{ id: existing, name: 'stage-notes-database' }], hyperdriveWrites: [] }
		expect(await findHyperdriveConfig(api(account), 'stage-notes-database', signal)).toBe(existing)
		expect(await writeHyperdriveConfig(api(account), { name: 'stage-notes-database', existing, origin: ORIGIN }, signal)).toBe(existing)
		expect(account.hyperdriveWrites?.map(({ method, id }) => [method, id])).toEqual([['PUT', existing]])
		expect(account.hyperdriveWrites?.[0]?.body).toMatchObject({ caching: { disabled: true } })
	})

	test('finds none of another name, and refuses two of one name', async () => {
		const one = { id: 'c'.repeat(32), name: 'stage-notes-database' }
		const configs = [one, { id: 'd'.repeat(32), name: 'stage-notes-database' }]
		expect(await findHyperdriveConfig(api({ hyperdrive: [one] }), 'prod-notes-database', signal)).toBeNull()
		await expect(findHyperdriveConfig(api({ hyperdrive: configs }), 'stage-notes-database', signal)).rejects.toThrow(
			'the account holds 2 Hyperdrive configs named `stage-notes-database`',
		)
	})

	test('a config that does not read back with caching disabled fails', async () => {
		const base = fakeCloudflareApi({ hyperdrive: [] })
		// Cloudflare ignored `caching`: the read-back shows the default.
		const fetch: CloudflareApiFetch = async (url, init) => {
			const response = await base(url, init)
			if (init.method !== 'GET' || !/configs\/[0-9a-f]{32}$/.test(new URL(url).pathname)) return response
			const body: unknown = await response.json()
			const result: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'result') : null
			return Response.json({ success: true, errors: [], result: { ...(typeof result === 'object' ? result : {}), caching: { disabled: false } } })
		}
		await expect(writeHyperdriveConfig(api({}, fetch), { name: 'stage-notes-database', existing: null, origin: ORIGIN }, signal)).rejects.toThrow(
			'does not read back with caching disabled',
		)
	})

	test('a refusal names the status and the error codes, never a message that may echo the password', async () => {
		const fetch: CloudflareApiFetch = async () =>
			Response.json({
				success: false,
				errors: [{ code: 2017, message: `could not connect as run_notes:${ORIGIN.password}` }, { code: 2009, message: 'origin unreachable' }],
				result: null,
			}, { status: 400 })
		const failure = await writeHyperdriveConfig(api({}, fetch), { name: 'stage-notes-database', existing: null, origin: ORIGIN }, signal).then(
			() => null,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		)
		expect(failure).toBe('cloudflare: creating the Hyperdrive config `stage-notes-database` failed (HTTP 400, Cloudflare error 2017, 2009)')
		expect(failure).not.toContain(ORIGIN.password)
	})

	test('an answer that is not the config written fails', async () => {
		const fetch: CloudflareApiFetch = async () => Response.json({ success: true, errors: [], result: { id: 'e'.repeat(32), name: 'other' } })
		await expect(writeHyperdriveConfig(api({}, fetch), { name: 'stage-notes-database', existing: null, origin: ORIGIN }, signal)).rejects.toThrow(
			'unexpected response',
		)
	})
})

describe('the provisioning credential stays in the runner', () => {
	const exposure = (over: Partial<ProvisioningExposure> = {}): ProvisioningExposure => ({
		secret: 'DATABASE_URL',
		provisioningUrl: PROVISIONING,
		declaredSecrets: [],
		declaredVars: [],
		secrets: {},
		vars: {},
		workerVars: {},
		bindings: [],
		...over,
	})

	test('its secret is declared for the Worker under no name', () => {
		for (
			const over of [
				{ declaredSecrets: ['DATABASE_URL'] },
				{ declaredVars: ['DATABASE_URL'] },
				{ workerVars: { DATABASE_URL: 'x' } },
				{ bindings: ['DATABASE_URL'] },
			]
		) {
			expect(() => assertProvisioningCredentialKept(exposure(over))).toThrow("`DATABASE_URL` holds the database's provisioning URL")
		}
	})

	test('its value, or its password raw or decoded, is under no other secret, variable or Worker variable; the refusal names no value', () => {
		const copies: readonly Partial<ProvisioningExposure>[] = [
			{ secrets: { COPY: PROVISIONING } },
			{ vars: { COPY: `prefix ${PROVISIONING}` } },
			{ workerVars: { COPY: 'pr%40vision-secret-0123456789' } },
			{ secrets: { COPY: 'pr@vision-secret-0123456789' } },
			{ vars: { COPY: 'user=owner password=pr@vision-secret-0123456789' } },
			{ workerVars: { COPY: { nested: PROVISIONING } } },
		]
		for (const over of copies) {
			let message = ''
			try {
				assertProvisioningCredentialKept(exposure(over))
			} catch (error) {
				message = error instanceof Error ? error.message : ''
			}
			expect(message).toContain("`COPY` holds the database's provisioning URL or its password")
			expect(message).not.toContain('vision-secret')
		}
	})

	test('ordinary values pass, and a short password only by its whole value', () => {
		expect(() => assertProvisioningCredentialKept(exposure({ secrets: { API_KEY: 'k-1' }, vars: { MODE: 'production' } }))).not.toThrow()
		const short = 'postgres://owner:pw@db.example.com/notes'
		expect(holdsProvisioningCredential('pw', short)).toBe(true)
		expect(holdsProvisioningCredential('upward', short)).toBe(false)
	})

	test("the account token's name is no application's secret or variable", () => {
		expect(() => assertNoAccountToken({ secrets: ['CLOUDFLARE_API_TOKEN'], vars: [] })).toThrow(
			'`CLOUDFLARE_API_TOKEN` is the name of the account token',
		)
		expect(() => assertNoAccountToken({ secrets: [], vars: ['CLOUDFLARE_API_TOKEN'] })).toThrow('`CLOUDFLARE_API_TOKEN`')
		expect(() => assertNoAccountToken({ secrets: ['MY_CLOUDFLARE_API_TOKEN'], vars: [] })).not.toThrow()
	})
})
