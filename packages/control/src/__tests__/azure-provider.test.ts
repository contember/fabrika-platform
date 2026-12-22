// The Azure composition reads Control's own variables: each is required, a malformed coordinate fails at start, and
// the provider it composes carries the namespace capability over the installation's network.

import type { AzureSourcePort } from '@fabrika/provider-azure'
import { describe, expect, test } from 'bun:test'
import { azureControlProvider } from '../azure/provider'

const variables: Readonly<Record<string, string>> = {
	IDENTITY_ENDPOINT: 'http://localhost:42356/msi/token',
	IDENTITY_HEADER: 'identity-header-value',
	FABRIKA_AZURE_CLIENT_ID: '4024ab25-56a8-4370-aea6-6389221caf29',
	FABRIKA_AZURE_BASE_IMAGE: `oven/bun:1.4.4-alpine@sha256:${'b'.repeat(64)}`,
	FABRIKA_AZURE_SUBSCRIPTION_ID: '0f1e2d3c-4b5a-4968-8776-655443322110',
	FABRIKA_AZURE_RESOURCE_GROUP: 'fabrika-prod',
	FABRIKA_AZURE_LOCATION: 'germanywestcentral',
	FABRIKA_AZURE_REGISTRY: 'fabrikaprod',
	FABRIKA_AZURE_VIRTUAL_NETWORK: 'fabrika',
	FABRIKA_AZURE_PROXY_REPOSITORY: 'https://github.com/contember/fabrika-platform',
	FABRIKA_AZURE_PROXY_COMMIT_SHA: 'd'.repeat(40),
	FABRIKA_AZURE_PROXY_IAM_URL: 'https://iam.example.com',
	FABRIKA_AZURE_PROXY_IAM_KEY: 'px_proxy_placeholder',
	FABRIKA_AZURE_DATABASE_KEY: 'ab'.repeat(32),
	FABRIKA_AZURE_FILES_ACCOUNT: 'fabrikaprodfiles',
}
const source: AzureSourcePort = {
	resolve: async () => ({ commitSha: 'c'.repeat(40) }),
	upload: async (input) => ({ commitSha: input.commitSha }),
}

describe('the Azure composition', () => {
	test('composes the provider with its namespace capability, calling nothing', () => {
		const provider = azureControlProvider(variables, source)
		expect(provider.id).toBe('azure')
		const plan = provider.namespaces?.operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap', options: { subnetPrefix: '10.20.1.0/27' } })
		expect(plan?.presentation.facts).toContainEqual({ label: 'Subnet', value: 'fabrika/n6-shared-prod', resource: true })
		expect(plan?.presentation.facts).toContainEqual({ label: 'Proxy source', value: `contember/fabrika-platform@${'d'.repeat(40)}` })
	})

	test('names the variable that is missing or blank', () => {
		for (const name of Object.keys(variables)) {
			expect(() => azureControlProvider({ ...variables, [name]: ' ' }, source)).toThrow(`${name} is required by the Azure provider`)
		}
	})

	test('refuses a malformed coordinate at start, not at the first deploy', () => {
		expect(() => azureControlProvider({ ...variables, FABRIKA_AZURE_SUBSCRIPTION_ID: 'not-a-subscription' }, source)).toThrow()
		expect(() => azureControlProvider({ ...variables, FABRIKA_AZURE_REGISTRY: 'Has-Dashes' }, source)).toThrow()
		expect(() => azureControlProvider({ ...variables, FABRIKA_AZURE_CLIENT_ID: 'not-a-client' }, source)).toThrow()
		expect(() => azureControlProvider({ ...variables, FABRIKA_AZURE_FILES_ACCOUNT: 'has-dashes' }, source)).toThrow('not a storage account')
		expect(() => azureControlProvider({ ...variables, FABRIKA_AZURE_PROXY_COMMIT_SHA: 'main' }, source)).toThrow('not a full commit')
		expect(() => azureControlProvider({ ...variables, FABRIKA_AZURE_PROXY_IAM_URL: 'http://iam.example.com' }, source)).toThrow('not an https URL')
	})
})
