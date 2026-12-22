// The placement client against a fake Resource Manager: the bodies it sends, the states it reads, and that a pull
// right names one repository. Each resource provider has its own API version, so each case makes its own fake.

import { describe, expect, test } from 'bun:test'
import { armResourcePath } from '../azure/arm'
import {
	DIAGNOSTIC_SETTING_API_VERSION,
	IDENTITY_API_VERSION,
	MANAGED_ENVIRONMENT_API_VERSION,
	NETWORK_API_VERSION,
	placementClient,
	REPOSITORY_READER_ROLE,
	repositoryReadCondition,
	ROLE_ASSIGNMENT_API_VERSION,
	roleAssignmentName,
} from '../azure/placement'
import { armError, FAKE_SCOPE, fakeArm, type FakeArmHandler } from './helpers/fake-arm'

const SUBNET = armResourcePath(FAKE_SCOPE, 'Microsoft.Network', ['virtualNetworks', 'fabrika', 'subnets', 'n6-shared-prod'])
const ENVIRONMENT = armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['managedEnvironments', 'n6-shared-prod'])
const IDENTITY = armResourcePath(FAKE_SCOPE, 'Microsoft.ManagedIdentity', ['userAssignedIdentities', 'fabrika-app-5-notes-prod'])
const PRINCIPAL = '25cc773c-7f05-40fc-a104-32d2300754ad'
const REPOSITORY = 'fabrika/apps/notes/prod'

function client(version: string, handlers: Readonly<Record<string, FakeArmHandler>>) {
	const { options, calls } = fakeArm(version, handlers)
	return { placement: placementClient(options, FAKE_SCOPE), calls }
}

async function refusal(call: Promise<unknown>): Promise<string> {
	try {
		await call
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the call did not fail')
}

describe('a subnet', () => {
	const delegated = [{ name: 'fabrika-environment', properties: { serviceName: 'Microsoft.App/environments' } }]

	test('is made with its prefix and one delegation to Container Apps, and read with its state', async () => {
		const { placement, calls } = client(NETWORK_API_VERSION, {
			[`PUT ${SUBNET}`]: () => ({ properties: { addressPrefix: '10.20.1.0/27', delegations: delegated, provisioningState: 'Updating' } }),
			[`GET ${SUBNET}`]: () => ({ properties: { addressPrefix: '10.20.1.0/27', delegations: delegated, provisioningState: 'Succeeded' } }),
			[`GET ${SUBNET.replace('n6-shared-prod', 'gone')}`]: () => armError('NotFound', 404),
			[`GET ${SUBNET.replace('n6-shared-prod', 'plain')}`]: () => ({ properties: { addressPrefix: '10.20.2.0/27', provisioningState: 'Canceled' } }),
		})
		expect(await placement.putSubnet('fabrika', 'n6-shared-prod', '10.20.1.0/27')).toEqual({
			addressPrefix: '10.20.1.0/27',
			delegated: true,
			state: 'inProgress',
		})
		expect(calls[0]?.body).toEqual({ properties: { addressPrefix: '10.20.1.0/27', delegations: delegated } })
		expect(await placement.getSubnet('fabrika', 'n6-shared-prod')).toEqual({ addressPrefix: '10.20.1.0/27', delegated: true, state: 'succeeded' })
		expect(await placement.getSubnet('fabrika', 'gone')).toBeNull()
		expect(await placement.getSubnet('fabrika', 'plain')).toEqual({ addressPrefix: '10.20.2.0/27', delegated: false, state: 'failed' })
		expect(placement.subnetId('fabrika', 'n6-shared-prod')).toBe(SUBNET)
	})

	test('of another size or form is refused before a call', async () => {
		const { placement, calls } = client(NETWORK_API_VERSION, {})
		for (const prefix of ['10.20.1.0/28', '10.20.0.0/16', '10.20.1.0', '300.1.1.0/27', '10.20.1.0/27 ']) {
			expect(await refusal(placement.putSubnet('fabrika', 'n6-shared-prod', prefix))).toContain('subnet prefix')
		}
		expect(await refusal(placement.putSubnet('fabrika', 'Not/A/Name', '10.20.1.0/27'))).toContain('subnet is not a name')
		expect(calls).toEqual([])
	})
})

describe('a managed environment', () => {
	test('is made in its subnet on the Consumption profile, and a state no reference lists keeps a caller waiting', async () => {
		const answer = (provisioningState: string) => ({
			location: 'Germany West Central',
			properties: { provisioningState, vnetConfiguration: { infrastructureSubnetId: SUBNET } },
		})
		const { placement, calls } = client(MANAGED_ENVIRONMENT_API_VERSION, {
			[`PUT ${ENVIRONMENT}`]: () => answer('Waiting'),
			[`GET ${ENVIRONMENT}`]: () => answer('Succeeded'),
			[`GET ${ENVIRONMENT.replace('n6-shared-prod', 'odd')}`]: () => answer('SomethingNew'),
			[`GET ${ENVIRONMENT.replace('n6-shared-prod', 'broken')}`]: () => answer('UpgradeFailed'),
			[`GET ${ENVIRONMENT.replace('n6-shared-prod', 'gone')}`]: () => armError('ResourceNotFound', 404),
		})
		const made = await placement.putManagedEnvironment('n6-shared-prod', { location: 'germanywestcentral', subnetId: SUBNET })
		expect(made).toEqual({ location: 'germanywestcentral', subnetId: SUBNET, state: 'inProgress' })
		expect(calls[0]?.body).toEqual({
			location: 'germanywestcentral',
			properties: {
				vnetConfiguration: { infrastructureSubnetId: SUBNET, internal: false },
				workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }],
				appLogsConfiguration: { destination: 'azure-monitor' },
				zoneRedundant: false,
			},
		})
		expect((await placement.getManagedEnvironment('n6-shared-prod'))?.state).toBe('succeeded')
		expect((await placement.getManagedEnvironment('odd'))?.state).toBe('inProgress')
		expect((await placement.getManagedEnvironment('broken'))?.state).toBe('failed')
		expect(await placement.getManagedEnvironment('gone')).toBeNull()
	})
})

test("a managed environment's logs go to a workspace of its group, by one setting", async () => {
	const path = `${ENVIRONMENT}/providers/Microsoft.Insights/diagnosticSettings/fabrika-logs`
	const { placement, calls } = client(DIAGNOSTIC_SETTING_API_VERSION, { [`PUT ${path}`]: () => ({ name: 'fabrika-logs' }) })
	await placement.putEnvironmentLogs('n6-shared-prod', 'fabrika-applications')
	await placement.putEnvironmentLogs('n6-shared-prod', 'fabrika-applications')
	expect(calls.map((call) => call.path)).toEqual([path, path])
	expect(calls[0]?.body).toEqual({
		properties: {
			workspaceId: armResourcePath(FAKE_SCOPE, 'Microsoft.OperationalInsights', ['workspaces', 'fabrika-applications']),
			logs: [{ category: 'ContainerAppConsoleLogs', enabled: true }, { category: 'ContainerAppSystemLogs', enabled: true }],
		},
	})
	expect(await refusal(placement.putEnvironmentLogs('n6-shared-prod', '../another'))).toContain('workspace is not a name')
})

describe('a pull identity', () => {
	test('is made in the location and answers its principal and client id', async () => {
		const clientId = '4024ab25-56a8-4370-aea6-6389221caf29'
		const { placement, calls } = client(IDENTITY_API_VERSION, {
			[`PUT ${IDENTITY}`]: () => ({ properties: { principalId: PRINCIPAL, clientId } }),
			[`GET ${IDENTITY}`]: () => armError('ResourceNotFound', 404),
		})
		expect(await placement.putIdentity('fabrika-app-5-notes-prod', 'germanywestcentral')).toEqual({ principalId: PRINCIPAL, clientId })
		expect(calls[0]?.body).toEqual({ location: 'germanywestcentral' })
		expect(await placement.getIdentity('fabrika-app-5-notes-prod')).toBeNull()
	})

	test("reads its environment's repository and no other: one assignment, named by what it assigns", async () => {
		const { subscriptionId, resourceGroup } = FAKE_SCOPE
		const name = await roleAssignmentName([subscriptionId, resourceGroup, 'fabrikaprod', REPOSITORY, PRINCIPAL, REPOSITORY_READER_ROLE])
		expect(name).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
		const assignment = ['providers', 'Microsoft.Authorization', 'roleAssignments', name]
		const path = armResourcePath(FAKE_SCOPE, 'Microsoft.ContainerRegistry', ['registries', 'fabrikaprod', ...assignment])
		const { placement, calls } = client(ROLE_ASSIGNMENT_API_VERSION, { [`PUT ${path}`]: () => ({ name }) })
		await placement.putRepositoryRead('fabrikaprod', REPOSITORY, PRINCIPAL)
		await placement.putRepositoryRead('fabrikaprod', REPOSITORY, PRINCIPAL)
		expect(calls.map((call) => call.path)).toEqual([path, path])
		expect(calls[0]?.body).toEqual({
			properties: {
				roleDefinitionId: `/subscriptions/${FAKE_SCOPE.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${REPOSITORY_READER_ROLE}`,
				principalId: PRINCIPAL,
				principalType: 'ServicePrincipal',
				condition: repositoryReadCondition(REPOSITORY),
				conditionVersion: '2.0',
			},
		})
		// Another repository or principal is another assignment.
		expect(await roleAssignmentName(['a', 'b'])).not.toBe(await roleAssignmentName(['a', 'c']))
	})

	test('the condition names the repository in its one form, and a name that could leave its quotes is refused', async () => {
		expect(repositoryReadCondition(REPOSITORY)).toBe(
			"((!(ActionMatches{'Microsoft.ContainerRegistry/registries/repositories/content/read'}) AND !(ActionMatches{'Microsoft.ContainerRegistry/registries/repositories/metadata/read'})) OR (@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringEqualsIgnoreCase 'fabrika/apps/notes/prod'))",
		)
		for (const name of ["a' OR 'b", 'Upper', 'a b', '']) expect(() => repositoryReadCondition(name)).toThrow('not a repository name')
		const { placement, calls } = client(ROLE_ASSIGNMENT_API_VERSION, {})
		expect(await refusal(placement.putRepositoryRead('fabrikaprod', REPOSITORY, 'not-a-principal'))).toContain('principal')
		expect(calls).toEqual([])
	})
})
