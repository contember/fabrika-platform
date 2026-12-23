import { describe, expect, test } from 'bun:test'
import { REPOSITORY_READER_ROLE } from '../../azure/placement'
import { AZURE_COORDINATES_VERSION } from '../../installation/coordinates'
import { BLOB_CONTRIBUTOR_ROLE } from '../../installation/platform-storage'
import { VAULT_READER_ROLE } from '../../installation/platform-vaults'
import {
	CONTROL_ACTIONS,
	platformReadCondition,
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
			role_assigner: {
				role_id: ROLE_ASSIGNER_ROLE,
				condition: roleAssignerCondition(REPOSITORY_READER_ROLE, ['PLATFORM_PRINCIPALS']),
				condition_version: '2.0',
			},
			files_role_assigner: {
				role_id: ROLE_ASSIGNER_ROLE,
				condition: roleAssignerCondition(BLOB_CONTRIBUTOR_ROLE, ['PLATFORM_PRINCIPALS']),
				condition_version: '2.0',
			},
			repository_writer: { role_id: REPOSITORY_WRITER_ROLE, condition: repositoryWriteCondition(), condition_version: '2.0' },
			repository_reader_role_id: REPOSITORY_READER_ROLE,
			registry: { sku: 'Basic', admin_enabled: false, anonymous_pull_enabled: false, role_assignment_mode: 'AbacRepositoryPermissions' },
			applications_workspace: { name: 'fabrika-applications', sku: 'PerGB2018', retention_days: 30, local_authentication: false },
			platform: {
				name: 'fabrika-platform',
				environment_subnet: {
					name: 'environment',
					delegation_name: 'fabrika-environment',
					delegation: 'Microsoft.App/environments',
					default_outbound_access: true,
					service_endpoints: [],
				},
				workload_profile: { name: 'Consumption', type: 'Consumption' },
				logs_destination: 'azure-monitor',
				workspace: { sku: 'PerGB2018', retention_days: 30, local_authentication: false },
				log_categories: ['ContainerAppConsoleLogs', 'ContainerAppSystemLogs'],
			},
			namespace_databases: {
				subnet: {
					name: 'databases',
					delegation_name: 'fabrika-database',
					delegation: 'Microsoft.DBforPostgreSQL/flexibleServers',
					default_outbound_access: true,
					service_endpoints: ['Microsoft.Storage'],
				},
				zone: 'fabrika-applications.private.postgres.database.azure.com',
			},
			database: {
				subnet: {
					name: 'database',
					delegation_name: 'fabrika-database',
					delegation: 'Microsoft.DBforPostgreSQL/flexibleServers',
					default_outbound_access: true,
					service_endpoints: ['Microsoft.Storage'],
				},
				zone: 'fabrika-platform.private.postgres.database.azure.com',
				admin: 'fabrika_admin',
				version: '17',
				sku: 'B_Standard_B2s',
				storage_mb: 32768,
				auto_grow: true,
				backup_days: 7,
				password_min_length: 32,
				password_max_length: 128,
				lock: {
					name: 'fabrika-database',
					level: 'CanNotDelete',
					notes: 'The fabrika installation: its users, applications and run history. The backups go with the server.',
				},
			},
			identities: { iam: 'fabrika-iam', operations: 'fabrika-operations', proxy: 'fabrika-proxy', setup: 'fabrika-setup' },
			platform_reader: { role_id: REPOSITORY_READER_ROLE, condition: platformReadCondition(), condition_version: '2.0' },
			storage: {
				kind: 'StorageV2',
				tier: 'Standard',
				replication: 'LRS',
				access_tier: 'Hot',
				shared_access_key: false,
				public_blobs: false,
				cross_tenant_replication: false,
				local_users: false,
				min_tls_version: 'TLS1_2',
				https_only: true,
				public_network_access: 'Enabled',
				blob_retention_days: 7,
				container_retention_days: 7,
				role_id: BLOB_CONTRIBUTOR_ROLE,
				containers: { 'run-logs': 'control', operations: 'operations' },
			},
			vaults: {
				sku: 'standard',
				soft_delete_days: 90,
				purge_protection: true,
				public_network_access: true,
				role_id: VAULT_READER_ROLE,
				suffixes: { control: 'control', iam: 'iam', operations: 'ops', proxy: 'proxy', setup: 'setup' },
			},
			coordinates_version: AZURE_COORDINATES_VERSION,
		})
	})
})
