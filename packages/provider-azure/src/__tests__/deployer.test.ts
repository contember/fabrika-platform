// The sidecar workflow's identity: who may take it, that it holds what an upgrade calls and nothing that would widen it,
// and the ids its sign-in names.

import { githubJobSubject } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import { IDENTITY_API_VERSION } from '../azure/placement'
import {
	AZURE_DEPLOYER_IDENTITY,
	azureDeployerTemplate,
	DEPLOYER_ACTIONS,
	DEPLOYER_DATA_ACTIONS,
	DEPLOYER_IDENTITY_ACTIONS,
	readAzureDeployer,
} from '../installation/deployer'
import { REGISTRY_BUILD_ACTIONS, REPOSITORY_WRITER_ROLE } from '../installation/template'
import { armError, FAKE_SCOPE, fakeArm } from './helpers/fake-arm'

const SUBJECT = githubJobSubject({ ownerId: '7654321', repositoryId: '123456789' }, 'production')
const template = (controlIdentity: string) =>
	azureDeployerTemplate({
		location: 'germanywestcentral',
		resourceGroup: 'fabrika-prod',
		registry: 'fabrikaprod',
		control: {
			clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
			identityId:
				`/subscriptions/00000000-1111-4222-8333-444444444444/resourceGroups/fabrika-prod-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${controlIdentity}`,
		},
	}, SUBJECT)
const TEMPLATE = template('fabrika-control')
const TEXT = JSON.stringify(TEMPLATE)
/** Every action a role in `value` allows, on resources and on data. */
const actionsOf = (value: unknown): readonly string[] =>
	[...JSON.stringify(value).matchAll(/"(?:actions|dataActions)":\[([^\]]*)\]/g)].flatMap(([, list]) =>
		[...(list ?? '').matchAll(/"([^"]+)"/g)].map(([, action]) => action ?? '')
	)
const ofType = (type: string) => TEMPLATE.resources.filter((resource) => resource['type'] === type)

describe("the deployer's template", () => {
	test('lets in one job alone: GitHub, the repository by its ids, and its Environment', () => {
		expect(ofType('Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials')).toMatchObject([{
			name: `${AZURE_DEPLOYER_IDENTITY}/github`,
			properties: {
				issuer: 'https://token.actions.githubusercontent.com',
				subject: 'repository_owner_id:7654321:repository_id:123456789:environment:production',
				audiences: ['api://AzureADTokenExchange'],
			},
		}])
	})

	test('grants no wildcard, no delete, no role assignment and no federated credential', () => {
		// Read off the template, every role's actions and data actions alike.
		const actions = actionsOf(TEMPLATE)
		expect(actions).toEqual(expect.arrayContaining([...DEPLOYER_ACTIONS, ...DEPLOYER_DATA_ACTIONS, ...REGISTRY_BUILD_ACTIONS]))
		for (const action of actions) {
			expect(action).not.toContain('*')
			expect(action).not.toContain('/delete')
			expect(action).not.toContain('Microsoft.Authorization')
			expect(action).not.toContain('federatedIdentityCredentials')
		}
		for (const type of ['Microsoft.Network', 'Microsoft.DBforPostgreSQL', 'Microsoft.Storage', 'registries/write']) {
			expect(actions.filter((action) => action.includes(type))).toEqual([])
		}
		// Of a vault a secret read and set, nothing else.
		expect(actions.filter((action) => action.startsWith('Microsoft.KeyVault/'))).toEqual([...DEPLOYER_DATA_ACTIONS])
		// The one built-in role it is given: the platform's repositories.
		const builtIn = new Set([...TEXT.matchAll(/roleDefinitions', '([0-9a-f-]{36})'/g)].map(([, id]) => id))
		expect([...builtIn]).toEqual([REPOSITORY_WRITER_ROLE])
	})

	test("attaches the five services' identities to an app, and never its own", () => {
		const holders = ofType('Microsoft.Authorization/roleDefinitions').filter((role) =>
			actionsOf(role).some((action) => action.endsWith('/assign/action'))
		)
		expect(holders).toHaveLength(1)
		expect(actionsOf(holders[0])).toEqual([...DEPLOYER_IDENTITY_ACTIONS])
		const roleId = `[resourceId('Microsoft.Authorization/roleDefinitions', ${String(holders[0]?.['name']).slice(1, -1)})]`
		const assigned = ofType('Microsoft.Authorization/roleAssignments').filter((assignment) =>
			JSON.stringify(assignment).includes(JSON.stringify(roleId))
		)
		expect(assigned.map((assignment) => assignment['scope'])).toEqual(
			['fabrika-control', 'fabrika-iam', 'fabrika-operations', 'fabrika-proxy', 'fabrika-setup'].map((name) =>
				`Microsoft.ManagedIdentity/userAssignedIdentities/${name}`
			),
		)
		expect(() => template(AZURE_DEPLOYER_IDENTITY)).toThrow("Control's identity is named fabrika-deployer")
	})

	test("holds its registry rights to a build and the platform's repositories, in the applications' group", () => {
		const [nested, ...others] = ofType('Microsoft.Resources/deployments')
		expect(others).toEqual([])
		expect(nested).toMatchObject({ resourceGroup: 'fabrika-prod', properties: { mode: 'Incremental' } })
		const text = JSON.stringify(nested)
		expect(text).toContain("StringStartsWithIgnoreCase 'fabrika/platform/'")
		expect(text).not.toContain('fabrika/apps/')
		// Every assignment there is on the registry, none on the group.
		expect(text.split('Microsoft.Authorization/roleAssignments').length).toBe(
			text.split('"scope":"Microsoft.ContainerRegistry/registries/fabrikaprod"').length,
		)
	})
})

test("its sign-in is the identity's two ids, and there is none before it is deployed", async () => {
	const path =
		`/subscriptions/${FAKE_SCOPE.subscriptionId}/resourceGroups/${FAKE_SCOPE.resourceGroup}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${AZURE_DEPLOYER_IDENTITY}`
	const ids = { clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', tenantId: '11111111-2222-4333-8444-555555555555' }
	const there = fakeArm(IDENTITY_API_VERSION, {
		[`GET ${path}`]: () => ({ properties: { ...ids, principalId: '22222222-2222-4333-8444-555555555555' } }),
	})
	expect(await readAzureDeployer(there.options, FAKE_SCOPE)).toEqual(ids)
	const none = fakeArm(IDENTITY_API_VERSION, { [`GET ${path}`]: () => armError('ResourceNotFound', 404) })
	expect(await readAzureDeployer(none.options, FAKE_SCOPE)).toBeNull()
})
