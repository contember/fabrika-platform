// The containers of one storage account over Resource Manager: an application environment's own container in the account
// of the applications' files, and one identity's right to its blobs. No blob is read or written here, and Control's
// identity holds no right to one: the application's process does both, as the identity named here.
//
// UNVERIFIED, from Microsoft's REST reference and none checked against a subscription:
// - a container's PUT (`Microsoft.Storage`, 2026-09-01) answers `200` for one that exists and leaves its blobs;
// - a role assignment at a container's scope, made under the condition of Control's assigner role on the account.

import { z } from 'zod'
import { BLOB_CONTRIBUTOR_ROLE, STORAGE_API_VERSION } from '../installation/platform-storage'
import { armClient, type ArmClientOptions, armResourcePath, type ArmScope } from './arm'
import { ROLE_ASSIGNMENT_API_VERSION, roleAssignmentName } from './placement'

const ACCOUNT = /^[a-z0-9]{3,24}$/
/** A container's name: 3 to 63 lowercase letters, digits and single hyphens. */
const CONTAINER = /^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
const PRINCIPAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const anything = z.object({}).passthrough()

export interface BlobContainersClient {
	/** Makes the container, closed to anonymous reads. The same call again changes nothing in it. */
	putContainer(account: string, container: string, signal?: AbortSignal): Promise<void>
	/** Lets `principalId` read, write and delete the blobs of this one container. The same call again changes nothing. */
	putContainerAccess(account: string, container: string, principalId: string, signal?: AbortSignal): Promise<void>
}

/** A client of the containers in `scope`. It builds its own Resource Manager client. */
export function blobContainersClient(options: ArmClientOptions, scope: ArmScope): BlobContainersClient {
	const arm = armClient(options)
	const containerPath = (account: string, container: string, ...extension: readonly string[]): string => {
		if (!ACCOUNT.test(account)) throw new Error('blob containers: the storage account is not a name')
		if (!CONTAINER.test(container)) throw new Error('blob containers: the container is not a name')
		return armResourcePath(scope, 'Microsoft.Storage', [
			'storageAccounts',
			account,
			'blobServices',
			'default',
			'containers',
			container,
			...extension,
		])
	}
	return {
		async putContainer(account, container, signal) {
			const body = { properties: { publicAccess: 'None' } }
			const request = { method: 'PUT', path: containerPath(account, container), apiVersion: STORAGE_API_VERSION, body } as const
			await arm.call('BlobContainers.Create', request, anything, signal)
		},
		async putContainerAccess(account, container, principalId, signal) {
			if (!PRINCIPAL_ID.test(principalId)) throw new Error('blob containers: the principal is not an id')
			const { subscriptionId, resourceGroup } = scope
			const name = await roleAssignmentName([subscriptionId, resourceGroup, account, container, principalId, BLOB_CONTRIBUTOR_ROLE])
			// The scope is the container, never the account: the condition Control assigns under does not tell them apart.
			const path = containerPath(account, container, 'providers', 'Microsoft.Authorization', 'roleAssignments', name)
			const body = {
				properties: {
					roleDefinitionId: `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${BLOB_CONTRIBUTOR_ROLE}`,
					principalId,
					// Named, so Azure does not look the principal up in a directory that may not show a new identity yet.
					principalType: 'ServicePrincipal',
				},
			}
			await arm.call('RoleAssignments.Create', { method: 'PUT', path, apiVersion: ROLE_ASSIGNMENT_API_VERSION, body }, anything, signal)
		},
	}
}
