// A namespace's database server over fakes of Azure: what is sent for it, that it is recorded before it is asked for,
// made only where an application needs one, and never replaced by an empty one.

import type { ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { armResourcePath, AzureError } from '../azure/arm'
import {
	type DatabaseServer,
	type DatabaseServerSpec,
	DEFAULT_DATABASE_SKU,
	NAMESPACE_DATABASE_ADMIN,
	POSTGRES_API_VERSION,
	type PostgresClient,
	postgresClient,
} from '../azure/postgres'
import type { AzureNamespaceTarget } from '../codecs'
import {
	azureDatabasePassword,
	type AzureDatabaseStep,
	checkAzureDatabaseKey,
	contractHasDatabase,
	followAzureDatabase,
	needsAzureDatabase,
	startAzureDatabase,
} from '../namespace-database'
import { azureDatabaseRefusalText } from '../namespace-database-refusal'
import { azureNamespaceDatabaseServer } from '../resources'
import { armAnswer, armError, FAKE_SCOPE, fakeArm, type FakeArmHandler } from './helpers/fake-arm'
import { INSTALLATION, member, namespaceOf, PLANNED, PROXY_SOURCE, recorder, targetOf } from './helpers/namespace-proxy'

const KEY = '0123456789abcdef'.repeat(4)
const NAME = azureNamespaceDatabaseServer(INSTALLATION, { id: 'shared', env: 'prod' })
const PASSWORD = azureDatabasePassword(KEY, NAME)

async function failure(call: Promise<unknown>): Promise<Error> {
	const error: unknown = await call.then(() => null, (caught: unknown) => caught)
	if (error instanceof Error) return error
	throw new Error('the call did not fail')
}

describe('the PostgreSQL client', () => {
	const PATH = armResourcePath(FAKE_SCOPE, 'Microsoft.DBforPostgreSQL', ['flexibleServers', NAME])
	const SUBNET = armResourcePath(FAKE_SCOPE, 'Microsoft.Network', ['virtualNetworks', 'fabrika', 'subnets', 'databases'])
	const client = (handlers: Readonly<Record<string, FakeArmHandler>>) => {
		const { options, calls } = fakeArm(POSTGRES_API_VERSION, handlers)
		return { databases: postgresClient(options, FAKE_SCOPE), calls }
	}
	const spec: DatabaseServerSpec = { location: 'germanywestcentral', sku: DEFAULT_DATABASE_SKU, virtualNetwork: 'fabrika', password: PASSWORD }

	test('asks for a private server of the smallest size, with its backups and no public endpoint', async () => {
		const { databases, calls } = client({ [`PUT ${PATH}`]: () => armAnswer(202) })
		await databases.putServer(NAME, spec)
		expect(calls.map(({ body }) => body)).toEqual([{
			location: 'germanywestcentral',
			sku: { name: 'Standard_B1ms', tier: 'Burstable' },
			properties: {
				version: '18',
				administratorLogin: 'fabrika_admin',
				administratorLoginPassword: PASSWORD,
				authConfig: { passwordAuth: 'Enabled', activeDirectoryAuth: 'Disabled' },
				storage: { storageSizeGB: 32, autoGrow: 'Enabled' },
				backup: { backupRetentionDays: 7, geoRedundantBackup: 'Disabled' },
				highAvailability: { mode: 'Disabled' },
				network: {
					delegatedSubnetResourceId: SUBNET,
					privateDnsZoneArmResourceId: armResourcePath(FAKE_SCOPE, 'Microsoft.Network', [
						'privateDnsZones',
						'fabrika-applications.private.postgres.database.azure.com',
					]),
				},
			},
		}])
	})

	test('names the tier of each size', async () => {
		const { databases, calls } = client({ [`PUT ${PATH}`]: () => armAnswer(202) })
		for (const sku of ['Standard_B2s', 'Standard_D2ds_v5', 'Standard_E4ds_v5']) await databases.putServer(NAME, { ...spec, sku })
		for (const [index, tier] of ['Burstable', 'GeneralPurpose', 'MemoryOptimized'].entries()) {
			expect(calls[index]?.body).toMatchObject({ sku: { tier } })
		}
	})

	test('reads a server and whether it serves', async () => {
		const states = [['Ready', 'ready'], ['Provisioning', 'working'], [undefined, 'working'], ['Stopped', 'down'], ['Dropping', 'down']] as const
		for (const [state, expected] of states) {
			const properties = { state, administratorLogin: 'fabrika_admin', network: { delegatedSubnetResourceId: SUBNET } }
			const { databases } = client({ [`GET ${PATH}`]: () => ({ location: 'Germany West Central', properties }) })
			expect(await databases.getServer(NAME)).toEqual({
				state: expected,
				location: 'germanywestcentral',
				subnetId: SUBNET,
				administrator: 'fabrika_admin',
			})
		}
		expect(await client({ [`GET ${PATH}`]: () => armError('ResourceNotFound', 404) }).databases.getServer(NAME)).toBeNull()
	})

	test('refuses what is no server before anything is sent, and shows a password in no error', async () => {
		const { databases, calls } = client({ [`PUT ${PATH}`]: () => armError('ServerNameInvalid', 400) })
		for (const change of [{ sku: 'Standard_M8' }, { location: 'a/b' }, { virtualNetwork: 'a/b' }, { password: 'short-not-to-leak' }]) {
			expect((await failure(databases.putServer(NAME, { ...spec, ...change }))).message).not.toContain('not-to-leak')
		}
		expect((await failure(databases.putServer('No_Server', spec))).message).toContain("the server's name")
		expect(calls).toEqual([])
		expect((await failure(databases.putServer(NAME, spec))).message).not.toContain(PASSWORD)
		expect(calls).toHaveLength(1)
	})
})

test("a server's password is derived from the key and its name alone, in a form Azure takes", () => {
	expect(azureDatabasePassword(KEY, NAME)).toBe(PASSWORD)
	expect(PASSWORD).toMatch(/^Fd1[0-9a-f]{64}$/)
	expect(azureDatabasePassword(KEY, 'other-0123456789ab')).not.toBe(PASSWORD)
	// What the operator's `openssl dgst -sha256 -hmac` prints for this pair (docs/reference/restoring-on-azure.md).
	expect(azureDatabasePassword('ab'.repeat(32), 'pg-example')).toBe('Fd14dfbd04c58621d751b4fd6c29ec275e508e2c57e8e1a64490688fc394f496baa')
	expect(azureDatabasePassword('f'.repeat(64), NAME)).not.toBe(PASSWORD)
	expect(() => checkAzureDatabaseKey('not-to-leak')).toThrow('the database key is not 64 hexadecimal digits')
})

const SUBNET_ID = '/subnets/databases'
const READY: DatabaseServer = {
	state: 'ready',
	location: INSTALLATION.location,
	subnetId: SUBNET_ID.toUpperCase(),
	administrator: NAMESPACE_DATABASE_ADMIN,
}
/** The member, with a table in its approved contract. */
function withTable(): ProviderNamespaceMember {
	const plain = member()
	if (plain.access === undefined) throw new Error('the member has no approved access')
	const contract = { ...plain.access.contract, tables: notesArtifact.tables }
	return { ...plain, access: { ...plain.access, contract } }
}

function setup(server: DatabaseServer | null, change: { refused?: AzureError; members?: readonly ProviderNamespaceMember[] } = {}) {
	const calls: string[] = []
	const specs: DatabaseServerSpec[] = []
	const events = recorder(calls)
	const databases: PostgresClient = {
		subnetId: () => SUBNET_ID,
		getServer: async (name) => {
			calls.push(`getServer ${name}`)
			return server
		},
		putServer: async (name, spec) => {
			calls.push(`putServer ${name}`)
			specs.push(spec)
			if (change.refused !== undefined) throw change.refused
		},
	}
	const input = (target: AzureNamespaceTarget) => ({
		namespace: namespaceOf(target),
		members: change.members ?? [withTable()],
		installation: INSTALLATION,
		proxySource: PROXY_SOURCE,
		virtualNetwork: 'fabrika',
		databaseKey: KEY,
		clients: { databases },
		events,
		signal: new AbortController().signal,
	})
	return { calls, specs, events, input }
}
const REQUESTED: AzureNamespaceTarget = { ...PLANNED, databaseState: 'requested' }
const SERVED: AzureNamespaceTarget = { ...PLANNED, databaseState: 'ready' }
const stepOf = ({ namespace, settled }: AzureDatabaseStep) => [targetOf(namespace), settled] as const

describe("a namespace's database server", () => {
	test('is made for a table or for what the framework keeps in its own, and for nothing else', async () => {
		expect(needsAzureDatabase([member(), member({ access: undefined })])).toBe(false)
		expect(needsAzureDatabase([member(), withTable()])).toBe(true)
		const none = { tables: {}, jobs: {}, files: {}, mounts: {} }
		const github = notesArtifact.mounts['github']
		if (github?.kind !== 'webhook') throw new Error('the fixture has no webhook')
		const procedure = (perClient: number | null) => ({
			'api.notes.list': { rate: { perClient, perCaller: null, perEndpoint: null, bytesPerHour: null }, challenge: null, timeoutMs: 1000 },
		})
		expect(contractHasDatabase({ ...none, procedures: procedure(null) })).toBe(false)
		const needing: readonly Parameters<typeof contractHasDatabase>[0][] = [
			{ ...none, jobs: notesArtifact.jobs },
			{ ...none, files: notesArtifact.files },
			{ ...none, fileKinds: { invoice: { types: ['application/pdf'], maxBytes: 1000 } } },
			{ ...none, mounts: { github } },
			{ ...none, mounts: { files: { kind: 'relay', prefix: '/files', methods: ['GET'], timeoutMs: 1000, steps: {} } } },
			{ ...none, procedures: procedure(60) },
			{ ...none, notifications: true },
		]
		for (const contract of needing) expect(contractHasDatabase(contract)).toBe(true)
		const { calls, input } = setup(null, { members: [member()] })
		for (const step of [startAzureDatabase, followAzureDatabase]) expect((await step(input(PLANNED))).settled).toBe(true)
		expect(calls).toEqual([])
	})

	test('is recorded before it is asked for, in the size the plan chose', async () => {
		const { calls, specs, events, input } = setup(null)
		expect(stepOf(await startAzureDatabase(input(PLANNED)))).toEqual([REQUESTED, false])
		expect(calls).toEqual([`getServer ${NAME}`, 'checkpoint', 'boundary', `putServer ${NAME}`])
		expect(events.targets).toEqual([REQUESTED])
		await startAzureDatabase(input({ ...REQUESTED, databaseSku: 'Standard_D2ds_v5' }))
		const common = { location: INSTALLATION.location, virtualNetwork: 'fabrika', password: PASSWORD }
		expect(specs).toEqual([{ ...common, sku: 'Standard_B1ms' }, { ...common, sku: 'Standard_D2ds_v5' }])
		// The password is in no record.
		expect(JSON.stringify(events.targets)).not.toContain(PASSWORD)
	})

	test('one that exists is never put again, whatever its state', async () => {
		for (const state of ['ready', 'working', 'down'] as const) {
			const { calls, input } = setup({ ...READY, state })
			expect(stepOf(await startAzureDatabase(input(PLANNED)))).toEqual([REQUESTED, false])
			expect(stepOf(await startAzureDatabase(input(SERVED)))).toEqual([SERVED, false])
			expect(calls).not.toContain(`putServer ${NAME}`)
		}
	})

	const answer = (code: string, status: number, retryable = false) => new AzureError('FlexibleServers.CreateOrUpdate', code, status, null, retryable)

	test('a refusal is recorded beside the request and asked again by the next pass, which clears it', async () => {
		const REFUSED: AzureNamespaceTarget = { ...REQUESTED, databaseRefusal: 'SkuNotAvailable' }
		const { events, input } = setup(null, { refused: answer('SkuNotAvailable', 400) })
		expect(stepOf(await startAzureDatabase(input(PLANNED)))).toEqual([REFUSED, true])
		expect(stepOf(await startAzureDatabase(input(REFUSED)))).toEqual([REFUSED, true])
		expect(events.targets).toEqual([REQUESTED, REFUSED])
		expect(stepOf(await startAzureDatabase(setup(null).input(REFUSED)))).toEqual([REQUESTED, false])
	})

	test('a request that meets an earlier one, or may be taken later, is waited for', async () => {
		for (const refused of [answer('Conflict', 409), answer('ServerBusy', 503, true)]) {
			expect(stepOf(await startAzureDatabase(setup(null, { refused }).input(PLANNED)))).toEqual([REQUESTED, false])
		}
	})

	test('the last look of a pass that waited settles what Azure does not show, and nothing it shows being made', async () => {
		const look = async (server: DatabaseServer | null, notTaken?: string, target = REQUESTED) =>
			stepOf(await followAzureDatabase(setup(server).input(target), { notTaken }))
		expect(await look(null)).toEqual([{ ...REQUESTED, databaseRefusal: 'ServerNotMade' }, true])
		expect(await look(null, 'Conflict')).toEqual([{ ...REQUESTED, databaseRefusal: 'Conflict' }, true])
		expect(await look(null, 'Conflict', SERVED)).toEqual([{ ...SERVED, databaseRefusal: 'ServerGone' }, true])
		expect(await look({ state: 'working', location: INSTALLATION.location })).toEqual([REQUESTED, false])
		// One that cannot be read is waited for, and settled by the last look too.
		const unread = setup(null).input(REQUESTED)
		const databases: PostgresClient = { ...unread.clients.databases, getServer: () => Promise.reject(answer('ServerBusy', 503, true)) }
		const input = { ...unread, clients: { databases } }
		expect(stepOf(await followAzureDatabase(input))).toEqual([REQUESTED, false])
		expect(stepOf(await followAzureDatabase(input, {}))).toEqual([{ ...REQUESTED, databaseRefusal: 'ServerBusy' }, true])
	})

	test('a refusal goes with the last member that needs a server', async () => {
		const { calls, input } = setup(null, { members: [member()] })
		expect(stepOf(await startAzureDatabase(input({ ...REQUESTED, databaseRefusal: 'SkuNotAvailable' })))).toEqual([REQUESTED, true])
		expect(calls).toEqual(['checkpoint'])
	})

	test('a pass that is cut off records no refusal', async () => {
		const { events, input } = setup(null, { refused: answer('aborted', 0) })
		expect((await failure(startAzureDatabase({ ...input(PLANNED), signal: AbortSignal.abort() }))).message).toContain('aborted')
		expect(events.targets).toEqual([REQUESTED])
	})

	test('one that served and is gone is not replaced by an empty one', async () => {
		const { calls, input } = setup(null)
		expect(stepOf(await startAzureDatabase(input(SERVED)))).toEqual([{ ...SERVED, databaseRefusal: 'ServerGone' }, true])
		expect(calls).toEqual([`getServer ${NAME}`, 'checkpoint'])
		expect(azureDatabaseRefusalText(NAME, 'ServerGone')).toContain('restore it under the same name')
		expect(azureDatabaseRefusalText(NAME, 'SkuNotAvailable')).toContain('(SkuNotAvailable)')
	})

	test('is waited for until it serves, which is recorded once', async () => {
		for (const server of [null, { state: 'working', location: INSTALLATION.location } as const]) {
			const { events, input } = setup(server)
			expect((await followAzureDatabase(input(REQUESTED))).settled).toBe(false)
			expect(events.targets).toEqual([])
		}
		const { events, input } = setup(READY)
		const followed = await followAzureDatabase(input({ ...REQUESTED, databaseRefusal: 'ServerDown' }))
		expect(stepOf(followed)).toEqual([SERVED, true])
		await followAzureDatabase(input(targetOf(followed.namespace)))
		expect(events.targets).toEqual([SERVED])
	})

	test('a server of the same name that is not the one asked for is refused', async () => {
		const cases: readonly (readonly [DatabaseServer, string])[] = [
			[{ ...READY, location: 'westeurope' }, 'ServerInOtherLocation'],
			[{ ...READY, subnetId: '/subnets/other' }, 'ServerInOtherSubnet'],
			[{ state: 'ready', location: READY.location, administrator: NAMESPACE_DATABASE_ADMIN }, 'ServerInOtherSubnet'],
			[{ ...READY, administrator: 'postgres' }, 'ServerOfOtherAdministrator'],
			[{ ...READY, state: 'down' }, 'ServerDown'],
		]
		for (const [server, databaseRefusal] of cases) {
			expect(stepOf(await followAzureDatabase(setup(server).input(REQUESTED)))).toEqual([{ ...REQUESTED, databaseRefusal }, true])
		}
	})
})
