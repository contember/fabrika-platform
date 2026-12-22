// A namespace's database server over fakes of Azure: what is sent for it, that it is recorded before it is asked for,
// made only where an application needs one, and never replaced by an empty one.

import { ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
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
import { azureDatabasePassword, checkAzureDatabaseKey, followAzureDatabase, needsAzureDatabase, startAzureDatabase } from '../namespace-database'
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

describe("a namespace's database server", () => {
	test('is made for a table and for nothing else', async () => {
		expect(needsAzureDatabase([member(), member({ access: undefined })])).toBe(false)
		expect(needsAzureDatabase([member(), withTable()])).toBe(true)
		const { calls, input } = setup(null, { members: [member()] })
		await startAzureDatabase(input(PLANNED))
		expect((await followAzureDatabase(input(PLANNED))).state).toBe('none')
		expect(calls).toEqual([])
	})

	test('is recorded before it is asked for, in the size the plan chose', async () => {
		const { calls, specs, events, input } = setup(null)
		expect(targetOf(await startAzureDatabase(input(PLANNED)))).toEqual(REQUESTED)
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
			expect(targetOf(await startAzureDatabase(input(PLANNED)))).toEqual(REQUESTED)
			expect(targetOf(await startAzureDatabase(input(SERVED)))).toEqual(SERVED)
			expect(calls).not.toContain(`putServer ${NAME}`)
		}
	})

	test('a request that meets an earlier one is waited for, any other refusal is not', async () => {
		const refused = (status: number) => new AzureError('FlexibleServers.CreateOrUpdate', 'Refused', status, null, false)
		const conflict = setup(null, { refused: refused(409) })
		expect(targetOf(await startAzureDatabase(conflict.input(PLANNED)))).toEqual(REQUESTED)
		const other = setup(null, { refused: refused(400) })
		expect(await failure(startAzureDatabase(other.input(PLANNED)))).toMatchObject({ status: 400 })
	})

	test('one that served and is gone is not replaced by an empty one', async () => {
		const { calls, input } = setup(null)
		const error = await failure(startAzureDatabase(input(SERVED)))
		expect(error).toBeInstanceOf(ProviderNamespaceError)
		expect(error).toMatchObject({ code: 'azureDatabase', retryable: false })
		expect(error.message).toContain('restore it under the same name')
		expect(calls).toEqual([`getServer ${NAME}`])
	})

	test('is waited for until it serves, which is recorded once', async () => {
		for (const server of [null, { state: 'working', location: INSTALLATION.location } as const]) {
			const { events, input } = setup(server)
			expect((await followAzureDatabase(input(REQUESTED))).state).toBe('pending')
			expect(events.targets).toEqual([])
		}
		const { events, input } = setup(READY)
		const followed = await followAzureDatabase(input(REQUESTED))
		expect(followed.state).toBe('ready')
		await followAzureDatabase(input(targetOf(followed.namespace)))
		expect(events.targets).toEqual([SERVED])
	})

	test('a server of the same name that is not the one asked for is refused', async () => {
		const cases: readonly (readonly [DatabaseServer, string])[] = [
			[{ ...READY, location: 'westeurope' }, 'another location'],
			[{ ...READY, subnetId: '/subnets/other' }, 'database subnet'],
			[{ state: 'ready', location: READY.location, administrator: NAMESPACE_DATABASE_ADMIN }, 'database subnet'],
			[{ ...READY, administrator: 'postgres' }, 'another administrator'],
			[{ ...READY, state: 'down' }, 'start it in Azure'],
		]
		for (const [server, message] of cases) {
			const { events, input } = setup(server)
			expect((await failure(followAzureDatabase(input(REQUESTED)))).message).toContain(message)
			expect(events.targets).toEqual([])
		}
	})
})
