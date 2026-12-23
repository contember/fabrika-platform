// The client of the applications' files' containers against a fake Resource Manager: a container closed to anonymous
// reads, and a right whose scope is that one container, which nothing but this client holds it to.

import { describe, expect, test } from 'bun:test'
import { armResourcePath } from '../azure/arm'
import { blobContainersClient } from '../azure/blob-containers'
import { ROLE_ASSIGNMENT_API_VERSION, roleAssignmentName } from '../azure/placement'
import { BLOB_CONTRIBUTOR_ROLE, STORAGE_API_VERSION } from '../installation/platform-storage'
import { FAKE_SCOPE, fakeArm, type FakeArmHandler } from './helpers/fake-arm'

const PRINCIPAL = '25cc773c-7f05-40fc-a104-32d2300754ad'
const CONTAINER = ['storageAccounts', 'fabrikaprodfiles', 'blobServices', 'default', 'containers', 'e5-notes-prod'] as const

function client(version: string, handlers: Readonly<Record<string, FakeArmHandler>>) {
	const { options, calls } = fakeArm(version, handlers)
	return { containers: blobContainersClient(options, FAKE_SCOPE), calls }
}

describe("an environment's container", () => {
	test('is made with no anonymous access', async () => {
		const path = armResourcePath(FAKE_SCOPE, 'Microsoft.Storage', CONTAINER)
		const { containers, calls } = client(STORAGE_API_VERSION, { [`PUT ${path}`]: () => ({ name: 'e5-notes-prod' }) })
		await containers.putContainer('fabrikaprodfiles', 'e5-notes-prod')
		expect(calls.map(({ method, path: sent, body }) => ({ method, path: sent, body }))).toEqual([
			{ method: 'PUT', path, body: { properties: { publicAccess: 'None' } } },
		])
	})

	test('is opened to one principal by a role on it alone, never on the account', async () => {
		const { subscriptionId, resourceGroup } = FAKE_SCOPE
		const name = await roleAssignmentName([subscriptionId, resourceGroup, 'fabrikaprodfiles', 'e5-notes-prod', PRINCIPAL, BLOB_CONTRIBUTOR_ROLE])
		const path = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Storage/storageAccounts/fabrikaprodfiles`
			+ `/blobServices/default/containers/e5-notes-prod/providers/Microsoft.Authorization/roleAssignments/${name}`
		const { containers, calls } = client(ROLE_ASSIGNMENT_API_VERSION, { [`PUT ${path}`]: () => ({ name }) })
		await containers.putContainerAccess('fabrikaprodfiles', 'e5-notes-prod', PRINCIPAL)
		await containers.putContainerAccess('fabrikaprodfiles', 'e5-notes-prod', PRINCIPAL)
		expect(calls.map((call) => call.path)).toEqual([path, path])
		expect(calls[0]?.body).toEqual({
			properties: {
				roleDefinitionId: `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${BLOB_CONTRIBUTOR_ROLE}`,
				principalId: PRINCIPAL,
				principalType: 'ServicePrincipal',
			},
		})
	})

	test('of another form of name, or for no principal, is refused before a call', async () => {
		const { containers, calls } = client(ROLE_ASSIGNMENT_API_VERSION, {})
		const refused = [
			() => containers.putContainer('Files', 'e5-notes-prod'),
			() => containers.putContainer('fabrikaprodfiles', '../run-logs'),
			() => containers.putContainer('fabrikaprodfiles', 'e5--notes'),
			// An empty container would leave the whole account as the scope.
			() => containers.putContainerAccess('fabrikaprodfiles', '', PRINCIPAL),
			() => containers.putContainerAccess('fabrikaprodfiles', 'e5-notes-prod', 'everyone'),
		]
		for (const call of refused) expect(await call().then(() => 'sent', () => 'refused')).toBe('refused')
		expect(calls).toEqual([])
	})
})
