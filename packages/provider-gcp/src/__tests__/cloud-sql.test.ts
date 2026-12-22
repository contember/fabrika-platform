// Cloud SQL's client against the fake Google APIs: what the create sends, how an instance is read, and what is refused.

import { describe, expect, test } from 'bun:test'
import { cloudSqlClient } from '../google/cloud-sql'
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
		expect(await client.getInstance('ready')).toEqual({ state: 'ready', region: 'europe-west3', labels: { team: 'x' }, connected: true })
		expect(await client.getInstance('stopped')).toMatchObject({ state: 'down' })
		expect(await client.getInstance('creating')).toMatchObject({ state: 'working', connected: false })
		expect(await client.getInstance('failed')).toMatchObject({ state: 'down' })
		expect(await client.getInstance('elsewhere')).toMatchObject({ connected: false })
		expect(await client.getInstance('numbered')).toMatchObject({ connected: true })
		expect(await client.getInstance('missing')).toBeNull()
		await expect(client.getInstance('odd')).rejects.toMatchObject({ code: 'invalid_answer' })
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
