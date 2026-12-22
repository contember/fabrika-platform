import { describe, expect, test } from 'bun:test'
import { REPOSITORY_READER_ROLE } from '../../azure/placement'
import { AZURE_COORDINATES_VERSION } from '../../installation/coordinates'
import {
	CONTROL_ACTIONS,
	REPOSITORY_WRITER_ROLE,
	repositoryWriteCondition,
	ROLE_ASSIGNER_ROLE,
	roleAssignerCondition,
} from '../../installation/template'
import { azureFoundationFacts, isFoundationFileStale } from '../foundation'

describe("the OpenTofu module's facts", () => {
	test('are current with the template renderer (bun run --filter @fabrika/provider-azure tofu:foundation rewrites them)', async () => {
		expect(await isFoundationFileStale()).toBe(false)
	})

	test("hold the template's role, conditions and registry settings", () => {
		expect(azureFoundationFacts()).toEqual({
			control_role: { description: "What fabrika's Control calls in its installation's applications' resource group.", actions: CONTROL_ACTIONS },
			role_assigner: { role_id: ROLE_ASSIGNER_ROLE, condition: roleAssignerCondition(), condition_version: '2.0' },
			repository_writer: { role_id: REPOSITORY_WRITER_ROLE, condition: repositoryWriteCondition(), condition_version: '2.0' },
			repository_reader_role_id: REPOSITORY_READER_ROLE,
			registry: { sku: 'Basic', admin_enabled: false, anonymous_pull_enabled: false, role_assignment_mode: 'AbacRepositoryPermissions' },
			platform: {
				name: 'fabrika-platform',
				environment_subnet: { name: 'environment', delegation: 'Microsoft.App/environments', default_outbound_access: true },
				workload_profile: { name: 'Consumption', type: 'Consumption' },
				logs_destination: 'azure-monitor',
				workspace: { sku: 'PerGB2018', retention_days: 30, local_authentication: false },
				log_categories: ['ContainerAppConsoleLogs', 'ContainerAppSystemLogs'],
			},
			coordinates_version: AZURE_COORDINATES_VERSION,
		})
	})
})
