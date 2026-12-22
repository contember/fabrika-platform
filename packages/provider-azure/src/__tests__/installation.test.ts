// The installation's foundation: the model's forms, the template rendered from it, and the two commands, neither of
// which calls anything.

import { describe, expect, test } from 'bun:test'
import { REPOSITORY_READER_ROLE } from '../azure/placement'
import { azurePlanOutput, installationCli, parseAzurePlanArgs, readAzureInstallationGuide } from '../installation'
import { type AzureInstallationChoices, azureInstallationModel } from '../installation/model'
import {
	azureFoundationTemplate,
	CONTROL_ACTIONS,
	CONTROL_REPOSITORY_PREFIX,
	REPOSITORY_WRITER_ROLE,
	repositoryWriteCondition,
	ROLE_ASSIGNER_ROLE,
	roleAssignerCondition,
} from '../installation/template'
import { azureEnvironmentResources } from '../resources'

const choices: AzureInstallationChoices = { location: 'germanywestcentral', registry: 'fabrikaprod' }
const ARGV = ['--location=germanywestcentral']

describe('the installation model', () => {
	test('fills the defaults', () => {
		const model = azureInstallationModel(choices)
		expect(model).toEqual({ ...choices, virtualNetwork: 'fabrika', addressSpace: '10.80.0.0/16', controlIdentity: 'fabrika-control' })
	})

	test('refuses a choice outside its form, naming the choice and never its value', () => {
		const cases: readonly (readonly [Partial<AzureInstallationChoices>, string])[] = [
			[{ location: 'Germany West' }, 'location'],
			[{ registry: 'with-dash' }, 'registry'],
			[{ virtualNetwork: "net'); drop" }, 'virtual network'],
			[{ addressSpace: '10.80.0.0/8' }, 'address space'],
			[{ addressSpace: '10.80.1.0/16' }, 'address space'],
			[{ addressSpace: '300.80.0.0/16' }, 'address space'],
			[{ controlIdentity: "id']" }, "Control's identity"],
		]
		for (const [change, named] of cases) {
			let message = 'no refusal'
			try {
				azureInstallationModel({ ...choices, ...change })
			} catch (error) {
				message = error instanceof Error ? error.message : ''
			}
			expect(message).toContain(named)
			for (const value of Object.values(change)) expect(message).not.toContain(value)
		}
		expect(azureInstallationModel({ ...choices, addressSpace: '10.80.4.0/22' }).addressSpace).toBe('10.80.4.0/22')
	})
})

describe('the foundation template', () => {
	const template = azureFoundationTemplate(azureInstallationModel(choices))
	const ofType = (type: string) => template.resources.filter((resource) => resource['type'] === type)

	test('holds the network without a subnet, the registry in the conditioned mode, and the identity', () => {
		expect(template.resources).toHaveLength(7)
		expect(ofType('Microsoft.Network/virtualNetworks')).toMatchObject([
			{ name: 'fabrika', location: 'germanywestcentral', properties: { addressSpace: { addressPrefixes: ['10.80.0.0/16'] } } },
		])
		expect(ofType('Microsoft.ContainerRegistry/registries')).toMatchObject([
			{
				name: 'fabrikaprod',
				sku: { name: 'Basic' },
				properties: { adminUserEnabled: false, anonymousPullEnabled: false, roleAssignmentMode: 'AbacRepositoryPermissions' },
			},
		])
		expect(ofType('Microsoft.ManagedIdentity/userAssignedIdentities')).toMatchObject([{ name: 'fabrika-control' }])
		// Every variable of Control's is answered by the deployment: the subscription and the group are where it ran.
		expect(template.outputs).toMatchObject({
			FABRIKA_AZURE_SUBSCRIPTION_ID: { value: '[subscription().subscriptionId]' },
			FABRIKA_AZURE_RESOURCE_GROUP: { value: '[resourceGroup().name]' },
			FABRIKA_AZURE_LOCATION: { value: 'germanywestcentral' },
			FABRIKA_AZURE_REGISTRY: { value: 'fabrikaprod' },
			FABRIKA_AZURE_VIRTUAL_NETWORK: { value: 'fabrika' },
		})
		expect(Object.keys(template.outputs)).toContain('FABRIKA_AZURE_CLIENT_ID')
		expect(Object.keys(template.outputs)).toContain('controlIdentityId')
	})

	test('gives Control a role of its own calls in the group, and the right to assign one role only', () => {
		const [definition] = ofType('Microsoft.Authorization/roleDefinitions')
		expect(definition).toMatchObject({
			properties: { type: 'CustomRole', permissions: [{ actions: CONTROL_ACTIONS, dataActions: [] }], assignableScopes: ['[resourceGroup().id]'] },
		})
		// No wildcard, no role assignment, and nothing that writes the registry itself or reads a credential of it.
		for (const action of CONTROL_ACTIONS) {
			expect(action).not.toContain('*')
			expect(action).not.toContain('Microsoft.Authorization')
			expect(action).not.toMatch(/registries\/(write|delete|listCredentials|regenerateCredential|tokens|scopeMaps|generateCredentials)/)
			expect(action).not.toMatch(/(listSecrets|listKeys|delete)/i)
		}
		const [contributor, assigner, writer] = ofType('Microsoft.Authorization/roleAssignments')
		const roleName = "guid(resourceGroup().id, 'fabrika-control', 'role')"
		expect(definition?.['name']).toBe(`[${roleName}]`)
		expect(contributor).toMatchObject({
			properties: { roleDefinitionId: `[resourceId('Microsoft.Authorization/roleDefinitions', ${roleName})]`, principalType: 'ServicePrincipal' },
		})
		// The group's role carries no condition and no scope of its own; the registry's carries both.
		expect(contributor).not.toHaveProperty('scope')
		expect(contributor?.['properties']).not.toHaveProperty('condition')
		expect(assigner).toMatchObject({
			scope: 'Microsoft.ContainerRegistry/registries/fabrikaprod',
			properties: {
				roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${ROLE_ASSIGNER_ROLE}')]`,
				principalType: 'ServicePrincipal',
				condition: roleAssignerCondition(),
				conditionVersion: '2.0',
			},
		})
		// A build's run pushes as Control: the writer role on the registry, held to the applications' repositories.
		expect(writer).toMatchObject({
			scope: 'Microsoft.ContainerRegistry/registries/fabrikaprod',
			properties: {
				roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${REPOSITORY_WRITER_ROLE}')]`,
				principalType: 'ServicePrincipal',
				condition: repositoryWriteCondition(),
				conditionVersion: '2.0',
			},
		})
		// No two assignments share a name, and the same model names them the same again.
		expect(new Set([contributor, assigner, writer].map((assignment) => assignment?.['name'])).size).toBe(3)
		expect(JSON.stringify(azureFoundationTemplate(azureInstallationModel(choices)))).toBe(JSON.stringify(template))
	})

	test("the writer's condition holds each of its reads and writes to the applications' repositories", () => {
		const action = (name: string): string => `!(ActionMatches{'Microsoft.ContainerRegistry/registries/repositories/${name}'})`
		const actions = ['content/read', 'metadata/read', 'content/write', 'metadata/write'].map(action).join(' AND ')
		const named = "@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringStartsWithIgnoreCase 'fabrika/apps/'"
		expect(repositoryWriteCondition()).toBe(`((${actions}) OR (${named}))`)
		// The prefix is the one every environment's repository is named under, with its trailing slash.
		expect(azureEnvironmentResources('notes', 'prod').repository.startsWith(CONTROL_REPOSITORY_PREFIX)).toBe(true)
		expect(CONTROL_REPOSITORY_PREFIX.endsWith('/')).toBe(true)
	})

	test('the condition admits a write and a delete for the repository reader and a service principal only', () => {
		const condition = roleAssignerCondition()
		const constrained = (attribute: string): string =>
			`(${attribute}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${REPOSITORY_READER_ROLE}} AND ${attribute}[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'})`
		const guarded = (action: string, attribute: string): string =>
			`((!(ActionMatches{'Microsoft.Authorization/roleAssignments/${action}'})) OR ${constrained(attribute)})`
		expect(condition).toBe([guarded('write', '@Request'), guarded('delete', '@Resource')].join(' AND '))
	})
})

describe('the commands', () => {
	test('plan prints the template as JSON, from its options or their variables, and calls nothing', () => {
		const printed = azurePlanOutput([...ARGV, '--registry=fabrikaprod'], {})
		expect(JSON.parse(printed)).toEqual(JSON.parse(JSON.stringify(azureFoundationTemplate(azureInstallationModel(choices)))))
		expect(azurePlanOutput(ARGV, { FABRIKA_AZURE_REGISTRY: 'fabrikaprod' })).toBe(printed)
		// An option wins over its variable.
		const variables = { FABRIKA_AZURE_REGISTRY: 'fabrikaprod', FABRIKA_AZURE_ADDRESS_SPACE: '10.99.0.0/16' }
		expect(parseAzurePlanArgs(ARGV, variables).addressSpace).toBe('10.99.0.0/16')
		expect(parseAzurePlanArgs([...ARGV, '--address-space=10.90.0.0/16'], variables).addressSpace).toBe('10.90.0.0/16')
	})

	test('plan refuses a missing choice, an unknown argument and one given twice', () => {
		expect(() => parseAzurePlanArgs(ARGV, {})).toThrow('--registry (or FABRIKA_AZURE_REGISTRY) is required')
		expect(() => parseAzurePlanArgs([...ARGV, '--sku=Premium'], {})).toThrow('Unexpected Azure plan argument --sku')
		expect(() => parseAzurePlanArgs([...ARGV, 'fabrikaprod'], {})).toThrow('Unexpected Azure plan argument;')
		expect(() => parseAzurePlanArgs([...ARGV, '--registry=one11', '--registry=two22'], {})).toThrow('given twice')
	})

	test('the installation offers plan and guide, and its guide ships beside it', async () => {
		expect(installationCli.provider).toBe('azure')
		expect(installationCli.commands).toEqual(['plan', 'guide'])
		const guide = await readAzureInstallationGuide()
		expect(guide).toContain('# Installing fabrika on Azure')
		expect(guide).toContain('Under construction')
		expect(guide).not.toContain('—')
	})
})
