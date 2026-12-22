// Certificate Manager's client against the fake Google APIs: what each create sends, how a resource is read, and which
// answers it refuses.

import { describe, expect, test } from 'bun:test'
import { certificateManagerClient } from '../google/certificate-manager'
import { fakeGoogle, googleError } from './helpers/fake-google'

const ROOT = 'https://certificatemanager.googleapis.com/v1/projects/fabrika-prod/locations/global'
const RESOURCES = 'projects/fabrika-prod/locations/global'
const ENTRIES = `${ROOT}/certificateMaps/fabrika/certificateMapEntries`
const SCOPE = { projectId: 'fabrika-prod', certificateMap: 'fabrika' }
const labels = { 'managed-by': 'fabrika', 'fabrika-namespace': 'shared' }
const request = { name: 'host-1', host: 'notes.example.com', labels }

describe("a host's resources", () => {
	test('are created under the given name, each naming the one before it', async () => {
		const operation = () => ({ name: `${RESOURCES}/operations/x`, done: false })
		const { options, calls } = fakeGoogle({
			[`POST ${ROOT}/dnsAuthorizations`]: operation,
			[`POST ${ROOT}/certificates`]: operation,
			[`POST ${ENTRIES}`]: operation,
		})
		const client = certificateManagerClient(options, SCOPE)
		await client.createAuthorization(request)
		await client.createCertificate(request)
		await client.createMapEntry(request)
		expect(calls.map(({ query, body }) => ({ query, body }))).toEqual([
			{ query: { dnsAuthorizationId: 'host-1' }, body: { labels, domain: 'notes.example.com', type: 'PER_PROJECT_RECORD' } },
			{
				query: { certificateId: 'host-1' },
				body: { labels, managed: { domains: ['notes.example.com'], dnsAuthorizations: [`${RESOURCES}/dnsAuthorizations/host-1`] } },
			},
			{
				query: { certificateMapEntryId: 'host-1' },
				body: { labels, hostname: 'notes.example.com', certificates: [`${RESOURCES}/certificates/host-1`] },
			},
		])
	})

	test('a name that is taken is no failure of a create, any other refusal is', async () => {
		const { options } = fakeGoogle({
			[`POST ${ROOT}/dnsAuthorizations`]: () => googleError(409, 'ALREADY_EXISTS'),
			[`POST ${ROOT}/certificates`]: () => googleError(403, 'PERMISSION_DENIED'),
		})
		const client = certificateManagerClient(options, SCOPE)
		await client.createAuthorization(request)
		await expect(client.createCertificate(request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
	})

	test('are read with their host, labels and state, and one that is not there is null', async () => {
		const { options } = fakeGoogle({
			[`GET ${ROOT}/dnsAuthorizations/host-1`]: () => ({
				domain: 'notes.example.com',
				labels,
				dnsResourceRecord: { name: '_acme-challenge_x.notes.example.com.', type: 'CNAME', data: '1.authorize.certificatemanager.goog.' },
			}),
			[`GET ${ROOT}/certificates/host-1`]: () => ({
				labels,
				managed: {
					domains: ['notes.example.com'],
					state: 'PROVISIONING',
					provisioningIssue: { reason: 'AUTHORIZATION_ISSUE' },
					authorizationAttemptInfo: [{ domain: 'notes.example.com', state: 'FAILED', failureReason: 'CAA', details: 'text' }],
				},
			}),
			// The project by its number, as Google may write it.
			[`GET ${ENTRIES}/host-1`]: () => ({
				hostname: 'notes.example.com',
				labels,
				state: 'PENDING',
				certificates: ['projects/123456/locations/global/certificates/host-1'],
			}),
			[`GET ${ROOT}/certificates/host-2`]: () => googleError(404, 'NOT_FOUND'),
		})
		const client = certificateManagerClient(options, SCOPE)
		const host = 'notes.example.com'
		expect(await client.getAuthorization('host-1')).toEqual({
			host,
			labels,
			record: { name: '_acme-challenge_x.notes.example.com.', value: '1.authorize.certificatemanager.goog.' },
		})
		expect(await client.getCertificate('host-1')).toEqual({ host, labels, state: 'provisioning', issue: 'CAA' })
		expect(await client.getMapEntry('host-1')).toEqual({ host, labels, certificates: ['host-1'], active: false })
		expect(await client.getCertificate('host-2')).toBeNull()
	})

	test('a record that is not a CNAME of its form is refused, not shown', async () => {
		for (const record of [{ type: 'TXT' }, { data: 'goog. ; rm -rf' }, { name: 'a b' }]) {
			const { options } = fakeGoogle({
				[`GET ${ROOT}/dnsAuthorizations/host-1`]: () => ({
					domain: 'notes.example.com',
					dnsResourceRecord: { name: '_acme-challenge.notes.example.com', type: 'CNAME', data: 'x.goog', ...record },
				}),
			})
			await expect(certificateManagerClient(options, SCOPE).getAuthorization('host-1')).rejects.toMatchObject({ code: 'invalid_answer' })
		}
	})

	test('a host, a name or a label of another form is refused before any call', async () => {
		const { options, calls } = fakeGoogle({})
		const client = certificateManagerClient(options, SCOPE)
		for (const change of [{ host: '*.example.com' }, { host: 'localhost' }, { name: 'a/b' }, { labels: { 'fabrika/namespace': 'x' } }]) {
			await expect(client.createAuthorization({ ...request, ...change })).rejects.toThrow('Certificate Manager')
		}
		expect(() => certificateManagerClient(options, { ...SCOPE, certificateMap: 'a/b' })).toThrow('certificate map')
		expect(calls).toEqual([])
	})
})
