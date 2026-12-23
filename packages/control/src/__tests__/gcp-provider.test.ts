// The Google Cloud composition reads Control's own variables: each is required, a malformed one fails at start, and no
// variable turns deploys on before the build's live check.

import { contractDigest } from '@fabrika/auth-core'
import type { ProviderDeployInput } from '@fabrika/provider-contract'
import type { GcpSourcePort } from '@fabrika/provider-gcp'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { gcpControlVariables } from '../../../provider-gcp/src/installation/coordinates'
import { gcpControlProvider } from '../gcp/provider'

const variables: Readonly<Record<string, string>> = {
	KUBERNETES_SERVICE_HOST: '10.0.0.1',
	KUBERNETES_SERVICE_PORT: '443',
	FABRIKA_GCP_BASE_IMAGE: `oven/bun:1.4.4-alpine@sha256:${'b'.repeat(64)}`,
	FABRIKA_GCP_PROJECT_ID: 'fabrika-prod',
	FABRIKA_GCP_REGION: 'europe-west3',
	FABRIKA_GCP_CLUSTER: 'fabrika',
	FABRIKA_GCP_REPOSITORY: 'fabrika',
	FABRIKA_GCP_BUILD_SERVICE_ACCOUNT: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com',
	FABRIKA_GCP_SOURCES_BUCKET: 'fabrika-prod-sources',
	FABRIKA_GCP_BUILD_LOGS_BUCKET: 'fabrika-prod-build-logs',
	FABRIKA_GCP_PROXY_REPOSITORY: 'https://github.com/example/platform',
	FABRIKA_GCP_PROXY_COMMIT_SHA: 'd'.repeat(40),
	FABRIKA_GCP_PROXY_IAM_URL: 'https://iam.example.com',
	FABRIKA_GCP_PROXY_IAM_KEY: 'iam-key-value',
	FABRIKA_GCP_BALANCER_ADDRESS: '203.0.113.7',
	FABRIKA_GCP_GATEWAY: 'fabrika/public',
	FABRIKA_GCP_CONTROL_SERVICE_ACCOUNT: 'fabrika/control',
	FABRIKA_GCP_NETWORK: 'fabrika',
	FABRIKA_GCP_DATABASE_KEY: '5'.repeat(64),
	FABRIKA_GCP_DATABASE_RANGE: '10.64.16.0/24',
	FABRIKA_GCP_CERTIFICATE_MAP: 'fabrika',
	FABRIKA_GCP_INSTALLATION_HOSTS: 'iam.example.com, console.example.com',
}
const source: GcpSourcePort = {
	resolve: async () => ({ commitSha: 'c'.repeat(40) }),
	upload: async (input) => ({ commitSha: input.commitSha }),
}

/** A deploy of an application this provider takes, so only the live check stands in its way. */
function deployInput(): ProviderDeployInput {
	const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {} }
	const digest = contractDigest(contract)
	const envelope = (payload: Readonly<Record<string, string>>) => ({ provider: 'gcp', version: 1, payload })
	const place = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika' }
	const pin = { proxyRepository: 'example/platform', proxyCommitSha: 'd'.repeat(40) }
	return {
		runId: '01900000-0000-7000-8000-000000000009',
		app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes', ref: 'c'.repeat(40) } },
		environment: {
			appId: 'notes',
			env: 'prod',
			target: envelope({ ...place, repository: 'fabrika' }),
			artifact: envelope({ contractDigest: digest, healthPath: '/healthz' }),
			access: { contract, contractDigest: digest, schema: schemaFromContract(contract), checker: '0.9.1' },
			namespace: { id: 'shared', env: 'prod', target: envelope({ ...place, kubernetesNamespace: 'n6-shared-prod', sizing: 'cheap', ...pin }) },
		},
		secrets: {},
		vars: {},
		managedEnvironment: {},
		dryRun: false,
		signal: new AbortController().signal,
		events: { log: () => {}, externalId: async () => {}, checkpoint: async () => {}, boundary: async () => {} },
	}
}

describe('the Google Cloud composition', () => {
	test('composes the provider, calling nothing', () => {
		expect(gcpControlProvider(variables, source).id).toBe('gcp')
	})

	test("the installation's coordinates name variables this composition reads, with the values it takes", () => {
		const named = gcpControlVariables({
			projectId: 'fabrika-prod',
			region: 'europe-west3',
			network: 'fabrika',
			cluster: 'fabrika',
			repository: 'fabrika',
			buildServiceAccount: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com',
			sourcesBucket: 'fabrika-prod-sources',
			buildLogsBucket: 'fabrika-prod-build-logs',
			runLogsBucket: 'fabrika-prod-run-logs',
			operationsBucket: 'fabrika-prod-operations',
			databaseInstance: 'fabrika-platform',
			databaseRange: '10.64.16.0/24',
			credentialsSecret: 'fabrika-platform',
			certificateMap: 'fabrika',
			balancer: { name: 'fabrika-balancer', address: '203.0.113.7', sslPolicy: 'fabrika-balancer' },
			control: { namespace: 'fabrika', serviceAccount: 'control' },
			deployer: {
				serviceAccount: 'fabrika-deployer@fabrika-prod.iam.gserviceaccount.com',
				identityPool: 'projects/123456789012/locations/global/workloadIdentityPools/fabrika-deployer',
			},
		})
		expect(variables).toMatchObject(named)
		for (const name of Object.keys(named)) {
			expect(() => gcpControlProvider({ ...variables, ...named, [name]: undefined }, source)).toThrow(name)
		}
		expect(gcpControlProvider({ ...variables, ...named }, source).id).toBe('gcp')
	})

	test('deploys no application before the live check of the build, and no variable changes that', async () => {
		const provider = gcpControlProvider({ ...variables, GCP_BUILD_ISOLATION_CHECKED: 'true', FABRIKA_GCP_BUILD_ISOLATION_CHECKED: 'true' }, source)
		let refusal: unknown
		try {
			await provider.deploy(deployInput())
		} catch (error) {
			refusal = error
		}
		expect(refusal instanceof Error ? refusal.message : 'no refusal').toContain('no application is deployed on Google Cloud yet')
		// The input itself is one the provider takes: its dry run passes.
		expect(await provider.deploy({ ...deployInput(), dryRun: true })).toMatchObject({ state: 'succeeded' })
	})

	test('names the variable that is missing or blank', () => {
		for (const name of Object.keys(variables)) {
			expect(() => gcpControlProvider({ ...variables, [name]: ' ' }, source)).toThrow(`${name} is required by the Google Cloud provider`)
		}
	})

	test('refuses a malformed value at start, not at the first deploy', () => {
		const malformed = {
			KUBERNETES_SERVICE_HOST: 'not a host',
			FABRIKA_GCP_PROJECT_ID: 'Has_Underscores',
			FABRIKA_GCP_REGION: 'nowhere',
			FABRIKA_GCP_BUILD_SERVICE_ACCOUNT: 'someone@example.com',
			FABRIKA_GCP_SOURCES_BUCKET: 'Not_A_Bucket',
			FABRIKA_GCP_BUILD_LOGS_BUCKET: 'fabrika-prod-sources',
			FABRIKA_GCP_PROXY_REPOSITORY: 'https://example.com/example/platform',
			FABRIKA_GCP_PROXY_COMMIT_SHA: 'main',
			FABRIKA_GCP_PROXY_IAM_URL: 'http://iam.example.com',
			FABRIKA_GCP_BALANCER_ADDRESS: '0.0.0.0/0',
			FABRIKA_GCP_GATEWAY: 'public',
			FABRIKA_GCP_CONTROL_SERVICE_ACCOUNT: 'fabrika/control/token',
			FABRIKA_GCP_NETWORK: 'networks/fabrika',
			FABRIKA_GCP_DATABASE_KEY: 'a password',
			FABRIKA_GCP_CERTIFICATE_MAP: 'maps/fabrika',
			FABRIKA_GCP_INSTALLATION_HOSTS: 'iam.example.com,',
		}
		for (const [name, value] of Object.entries(malformed)) {
			expect(() => gcpControlProvider({ ...variables, [name]: value }, source)).toThrow()
		}
	})
})
