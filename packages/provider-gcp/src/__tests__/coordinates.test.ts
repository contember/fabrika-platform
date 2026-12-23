// The installation's coordinates: one envelope, answered by the OpenTofu module, read strictly from what tofu prints.

import { describe, expect, test } from 'bun:test'
import { GCP_COORDINATES_OUTPUT, parseGcpCoordinates, readGcpCoordinates } from '../installation/coordinates'
import { COORDINATES } from './helpers/coordinates'

const ENVELOPE = { provider: 'gcp', version: 1, payload: COORDINATES }

/** The message a refused value fails with. */
function refusal(value: unknown): string {
	try {
		parseGcpCoordinates(value)
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the coordinates were not refused')
}
const withPayload = (changed: Readonly<Record<string, unknown>>): unknown => ({ ...ENVELOPE, payload: { ...COORDINATES, ...changed } })

describe('the coordinates', () => {
	test('are read as the envelope holds them', () => {
		expect(parseGcpCoordinates(ENVELOPE)).toEqual(COORDINATES)
	})

	test('refuse another provider, another version, a missing or an extra field, naming fields and never values', () => {
		expect(refusal({ ...ENVELOPE, provider: 'aws' })).toContain('provider')
		expect(refusal({ ...ENVELOPE, version: 2 })).toContain('version')
		expect(refusal({ ...ENVELOPE, extra: true })).toContain('(the envelope)')
		expect(refusal(withPayload({ repository: undefined }))).toContain('payload.repository')
		expect(refusal(withPayload({ key: 'secret-value' }))).not.toContain('secret-value')
		expect(refusal(withPayload({ cluster: 'Not-A-Cluster' }))).toBe('gcp: the coordinates are refused at payload.cluster')
		expect(refusal(withPayload({ balancer: { ...COORDINATES.balancer, address: '2001:db8::1' } }))).toContain('payload.balancer.address')
	})

	test("refuse a databases' range that is no block, or most of the internet", () => {
		for (const databaseRange of ['10.64.16.0', '0.0.0.0/0', 'fd00::/64']) {
			expect(refusal(withPayload({ databaseRange }))).toBe('gcp: the coordinates are refused at payload.databaseRange')
		}
	})

	test("refuse one bucket named twice, and another project's build account", () => {
		expect(refusal(withPayload({ buildLogsBucket: COORDINATES.sourcesBucket }))).toContain('payload.buildLogsBucket')
		expect(refusal(withPayload({ runLogsBucket: COORDINATES.buildLogsBucket }))).toContain('payload.runLogsBucket')
		expect(refusal(withPayload({ operationsBucket: COORDINATES.runLogsBucket }))).toContain('payload.operationsBucket')
		expect(refusal(withPayload({ buildServiceAccount: 'fabrika-build@other-project.iam.gserviceaccount.com' }))).toContain(
			'payload.buildServiceAccount',
		)
	})

	test("refuse another project's deployer, one that is the builds' account, and a pool that is none", () => {
		const { deployer } = COORDINATES
		for (const serviceAccount of ['fabrika-deployer@other-project.iam.gserviceaccount.com', COORDINATES.buildServiceAccount]) {
			expect(refusal(withPayload({ deployer: { ...deployer, serviceAccount } }))).toContain('payload.deployer.serviceAccount')
		}
		expect(refusal(withPayload({ deployer: { ...deployer, identityPool: 'fabrika-deployer' } }))).toContain('payload.deployer.identityPool')
	})

	test("refuse a namespace of Control's and a database that an application's namespace could take", () => {
		expect(refusal(withPayload({ databaseInstance: 'n6-shared-prod' }))).toContain('payload.databaseInstance')
		expect(refusal(withPayload({ control: { namespace: 'n6-shared-prod', serviceAccount: 'control' } }))).toContain('payload.control.namespace')
	})

	test("refuse an account of Control's that another pod of its namespace runs as", () => {
		for (const serviceAccount of ['default', 'iam', 'operations', 'proxy']) {
			expect(refusal(withPayload({ control: { namespace: 'fabrika', serviceAccount } }))).toContain('payload.control.serviceAccount')
		}
	})

	test('are read from what tofu prints, other outputs ignored', () => {
		const printed = {
			other: { sensitive: true, type: 'string', value: 'x' },
			[GCP_COORDINATES_OUTPUT]: { sensitive: false, type: ['object', {}], value: ENVELOPE },
		}
		expect(readGcpCoordinates(JSON.stringify(printed))).toEqual(COORDINATES)
	})

	test('refuse a sensitive output, a missing one and text that is not JSON', () => {
		const sensitive = { [GCP_COORDINATES_OUTPUT]: { sensitive: true, type: ['object', {}], value: ENVELOPE } }
		expect(() => readGcpCoordinates(JSON.stringify(sensitive))).toThrow('is sensitive')
		expect(() => readGcpCoordinates('{}')).toThrow(`no ${GCP_COORDINATES_OUTPUT}`)
		expect(() => readGcpCoordinates('null')).toThrow(`no ${GCP_COORDINATES_OUTPUT}`)
		expect(() => readGcpCoordinates('not json')).toThrow('not JSON')
	})
})
