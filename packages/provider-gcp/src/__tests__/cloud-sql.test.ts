// Cloud SQL's client against the fake Google APIs: what the create sends, how an instance is read, and what is refused.

import { describe, expect, test } from 'bun:test'
import { cloudSqlClient } from '../google/cloud-sql'
import { TEST_AUTHORITY, TEST_LEAF } from './helpers/certificates'
import { fakeGoogle, FakeGoogleAnswer, legacyGoogleError } from './helpers/fake-google'

const ROOT = 'https://sqladmin.googleapis.com/v1/projects/fabrika-prod/instances'
const NETWORK = 'projects/fabrika-prod/global/networks/fabrika'
const SCOPE = { projectId: 'fabrika-prod', network: 'fabrika' }
const PASSWORD = `Fd1${'a'.repeat(64)}`
const request = { region: 'europe-west3', labels: { 'managed-by': 'fabrika' }, password: PASSWORD }

describe('a database instance', () => {
	test('is asked for with no public address, TLS only, the affordable edition and its backups', async () => {
		const { options, calls } = fakeGoogle({ [`POST ${ROOT}`]: () => ({ kind: 'sql#operation', status: 'PENDING' }) })
		await cloudSqlClient(options, SCOPE).createInstance('n6-shared-prod', request)
		expect(calls).toHaveLength(1)
		expect(calls[0]?.body).toMatchObject({
			name: 'n6-shared-prod',
			region: 'europe-west3',
			databaseVersion: 'POSTGRES_18',
			rootPassword: PASSWORD,
			settings: {
				edition: 'ENTERPRISE',
				tier: 'db-custom-1-3840',
				deletionProtectionEnabled: true,
				backupConfiguration: { enabled: true, pointInTimeRecoveryEnabled: true, transactionLogRetentionDays: 7 },
				ipConfiguration: {
					ipv4Enabled: false,
					sslMode: 'ENCRYPTED_ONLY',
					serverCaMode: 'GOOGLE_MANAGED_CAS_CA',
					pscConfig: {
						pscEnabled: true,
						allowedConsumerProjects: ['fabrika-prod'],
						pscAutoConnections: [{ consumerProject: 'fabrika-prod', consumerNetwork: NETWORK }],
						pscAutoDnsEnabled: true,
					},
				},
			},
		})
	})

	test('says what it can be restored to, or nothing yet', async () => {
		const read = (answer: Readonly<Record<string, unknown>>) => {
			const { options } = fakeGoogle({ [`GET ${ROOT}/n6-shared-prod/getLatestRecoveryTime`]: () => answer })
			return cloudSqlClient(options, SCOPE).readRecoveryWindow('n6-shared-prod')
		}
		expect(await read({ earliestRecoveryTime: '2026-12-01T00:00:00Z', latestRecoveryTime: '2026-12-02T00:00:00.648821586Z' })).toEqual({
			fromMs: Date.UTC(2026, 11, 1),
			toMs: Date.UTC(2026, 11, 2) + 648,
		})
		for (const answer of [{}, { latestRecoveryTime: '2026-12-02T00:00:00Z' }, { earliestRecoveryTime: 'soon', latestRecoveryTime: 'now' }]) {
			expect(await read(answer)).toBeNull()
		}
	})

	test('whose name is taken is no failure of the create; any other refusal is, and quotes no password', async () => {
		const taken = fakeGoogle({ [`POST ${ROOT}`]: () => legacyGoogleError(409, 'instanceAlreadyExists') })
		await cloudSqlClient(taken.options, SCOPE).createInstance('n6-shared-prod', request)
		const refused = fakeGoogle({ [`POST ${ROOT}`]: () => legacyGoogleError(403, 'quotaExceeded') })
		const error: unknown = await cloudSqlClient(refused.options, SCOPE).createInstance('n6-shared-prod', request).catch((thrown: unknown) => thrown)
		expect(error).toMatchObject({ code: 'quotaExceeded', retryable: false })
		expect(String(error)).not.toContain(PASSWORD)
	})

	test('is read with its state, labels and endpoint, and one that is not there is null', async () => {
		const endpoint = { consumerNetwork: NETWORK, ipAddress: '10.0.0.7' }
		const answer = (state: string, activationPolicy = 'ALWAYS', endpoints: readonly unknown[] = [endpoint]) => () => ({
			state,
			region: 'europe-west3',
			settings: { activationPolicy, userLabels: { team: 'x' }, ipConfiguration: { pscConfig: { pscAutoConnections: endpoints } } },
		})
		const { options } = fakeGoogle({
			[`GET ${ROOT}/ready`]: answer('RUNNABLE'),
			[`GET ${ROOT}/stopped`]: answer('RUNNABLE', 'NEVER'),
			[`GET ${ROOT}/creating`]: answer('PENDING_CREATE', 'ALWAYS', []),
			[`GET ${ROOT}/failed`]: answer('FAILED'),
			[`GET ${ROOT}/elsewhere`]: answer('RUNNABLE', 'ALWAYS', [{ ...endpoint, consumerNetwork: 'projects/other/global/networks/fabrika' }]),
			[`GET ${ROOT}/numbered`]: answer('RUNNABLE', 'ALWAYS', [{ ...endpoint, consumerNetwork: 'projects/123456789012/global/networks/fabrika' }]),
			[`GET ${ROOT}/missing`]: () => legacyGoogleError(404, 'instanceDoesNotExist'),
			[`GET ${ROOT}/odd`]: () => new FakeGoogleAnswer(200, { state: 'RUNNABLE' }),
		})
		const client = cloudSqlClient(options, SCOPE)
		expect(await client.getInstance('ready')).toEqual({
			state: 'ready',
			region: 'europe-west3',
			labels: { team: 'x' },
			address: '10.0.0.7',
			host: null,
		})
		expect(await client.getInstance('stopped')).toMatchObject({ state: 'down' })
		expect(await client.getInstance('creating')).toMatchObject({ state: 'working', address: null })
		expect(await client.getInstance('failed')).toMatchObject({ state: 'down' })
		expect(await client.getInstance('elsewhere')).toMatchObject({ address: null })
		expect(await client.getInstance('numbered')).toMatchObject({ address: '10.0.0.7' })
		expect(await client.getInstance('missing')).toBeNull()
		await expect(client.getInstance('odd')).rejects.toMatchObject({ code: 'invalid_answer' })
	})

	test("is reached under its own Private Service Connect name in Google's zone, and under no other", async () => {
		const own = { name: '1a23b4cd5e67.1a2b345c6d27.europe-west3.sql.goog.', connectionType: 'PRIVATE_SERVICE_CONNECT', dnsScope: 'INSTANCE' }
		const cases = [
			[[{ ...own, connectionType: 'PUBLIC', name: 'other.europe-west3.sql.goog' }, own], '1a23b4cd5e67.1a2b345c6d27.europe-west3.sql.goog'],
			[[{ ...own, dnsScope: 'CLUSTER' }], null],
			[[{ ...own, connectionType: 'PRIVATE_SERVICES_ACCESS' }], null],
			[[{ ...own, name: 'database.example.com' }], null],
			[[{ ...own, name: 'a@evil.sql.goog' }], null],
			[undefined, null],
		] as const
		for (const [dnsNames, host] of cases) {
			const answer = { state: 'RUNNABLE', region: 'europe-west3', settings: {}, ...(dnsNames === undefined ? {} : { dnsNames }) }
			const { options } = fakeGoogle({ [`GET ${ROOT}/ready`]: () => answer })
			expect(await cloudSqlClient(options, SCOPE).getInstance('ready')).toMatchObject({ host })
		}
	})

	test("is verified by the region's published authorities, read without the bearer and only if they are authorities", async () => {
		const read = async (response: Response) => {
			const requests: { url: string; init: RequestInit }[] = []
			const options = {
				tokens: { token: () => Promise.reject(new Error('the bearer was asked for')) },
				fetch: (url: string, init: RequestInit) => {
					requests.push({ url, init })
					return Promise.resolve(response)
				},
			}
			const answer: unknown = await cloudSqlClient(options, SCOPE).readAuthorities('europe-west3').catch((error: unknown) => error)
			return { answer, requests }
		}
		const { answer, requests } = await read(new Response(`# a comment\r\n${TEST_AUTHORITY.replaceAll('\n', '\r\n')}\r\n${TEST_AUTHORITY}\n`))
		expect(answer).toEqual([TEST_AUTHORITY])
		expect(requests.map(({ url }) => url)).toEqual(['https://storage.googleapis.com/cloudsql-ca-bundles/europe-west3.pem'])
		expect([requests[0]?.init.redirect, new Headers(requests[0]?.init.headers).has('authorization')]).toEqual(['manual', false])
		for (const text of ['', '<html>', `${TEST_AUTHORITY}\n${TEST_LEAF}`, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----']) {
			expect((await read(new Response(text))).answer).toMatchObject({ code: 'invalid_answer' })
		}
		expect((await read(new Response(null, { status: 302, headers: { location: 'https://example.com' } }))).answer).toMatchObject({ code: 'redirect' })
		expect((await read(new Response('', { status: 503 }))).answer).toMatchObject({ status: 503, retryable: true })
	})

	test('of a malformed name, region or password is refused before anything is sent', async () => {
		const { options, calls } = fakeGoogle({})
		const client = cloudSqlClient(options, SCOPE)
		await expect(client.getInstance('a/b')).rejects.toThrow('name')
		await expect(client.createInstance('n1', { ...request, region: 'nowhere' })).rejects.toThrow('region')
		await expect(client.createInstance('n1', { ...request, password: 'short' })).rejects.toThrow('the password')
		expect(() => cloudSqlClient(options, { ...SCOPE, network: 'a/b' })).toThrow('network')
		expect(calls).toEqual([])
	})
})
