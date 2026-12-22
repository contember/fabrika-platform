// The foundation's coordinates: one envelope, answered by the template's deployment and by the OpenTofu module, read
// strictly from what either tool prints.

import { describe, expect, test } from 'bun:test'
import {
	AZURE_COORDINATES_OUTPUT,
	azureControlVariables,
	type AzureCoordinates,
	parseAzureCoordinates,
	readAzureCoordinates,
} from '../installation/coordinates'
import { azureInstallationModel } from '../installation/model'
import { azureFoundationTemplate } from '../installation/template'

const SUBSCRIPTION = '00000000-1111-4222-8333-444444444444'
const CLIENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const IDENTITY =
	`/subscriptions/${SUBSCRIPTION}/resourceGroups/fabrika-prod-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/fabrika-control`

const COORDINATES: AzureCoordinates = {
	subscriptionId: SUBSCRIPTION,
	resourceGroup: 'fabrika-prod',
	platformResourceGroup: 'fabrika-prod-platform',
	location: 'germanywestcentral',
	registry: 'fabrikaprod',
	virtualNetwork: 'fabrika',
	databaseServer: 'fabrikaprod-platform',
	storageAccount: 'fabrikaprod',
	filesAccount: 'fabrikaprodfiles',
	keyVaultPrefix: 'fabrikaprod',
	control: { clientId: CLIENT, identityId: IDENTITY },
}
const ENVELOPE = { provider: 'azure', version: 1, payload: COORDINATES }

/** The message a refused value fails with. */
function refusal(value: unknown): string {
	try {
		parseAzureCoordinates(value)
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the coordinates were not refused')
}

describe('the coordinates', () => {
	test('are read as the envelope holds them', () => {
		expect(parseAzureCoordinates(ENVELOPE)).toEqual(COORDINATES)
		// Resource Manager answers a group's name in the case it chose; the identity's path may spell it otherwise.
		const shouted = { ...COORDINATES, control: { clientId: CLIENT, identityId: IDENTITY.replace('fabrika-prod-platform', 'FABRIKA-PROD-PLATFORM') } }
		expect(parseAzureCoordinates({ ...ENVELOPE, payload: shouted })).toEqual(shouted)
	})

	test('refuse another provider, another version, a missing or an extra field, naming fields and never values', () => {
		expect(refusal({ ...ENVELOPE, provider: 'aws' })).toContain('provider')
		expect(refusal({ ...ENVELOPE, version: 2 })).toContain('version')
		expect(refusal({ ...ENVELOPE, extra: true })).toContain('(the envelope)')
		const { registry: _, ...withoutRegistry } = COORDINATES
		expect(refusal({ ...ENVELOPE, payload: withoutRegistry })).toContain('payload.registry')
		expect(refusal({ ...ENVELOPE, payload: { ...COORDINATES, key: 'secret-value' } })).not.toContain('secret-value')
		expect(refusal({ ...ENVELOPE, payload: { ...COORDINATES, registry: 'Not-A-Registry' } })).not.toContain('Not-A-Registry')
	})

	test("refuse an identity outside the payload's subscription or platform's group", () => {
		const identities = [
			IDENTITY.replace(SUBSCRIPTION, CLIENT),
			IDENTITY.replace('fabrika-prod-platform', 'other'),
			// The applications' group is Control's role's: its identity is never there.
			IDENTITY.replace('fabrika-prod-platform', 'fabrika-prod'),
			`${IDENTITY}/extra`,
			'fabrika-control',
		]
		for (const identityId of identities) {
			const payload = { ...COORDINATES, control: { clientId: CLIENT, identityId } }
			expect(refusal({ ...ENVELOPE, payload })).toContain('payload.control.identityId')
		}
	})

	test('refuse one group for both, told apart by case alone', () => {
		const payload = { ...COORDINATES, platformResourceGroup: 'FABRIKA-PROD' }
		expect(refusal({ ...ENVELOPE, payload })).toContain('payload.platformResourceGroup')
	})

	test('are read from what tofu prints and from what a deployment prints, other outputs ignored', () => {
		const tofu = {
			other: { sensitive: false, type: 'string', value: 'x' },
			[AZURE_COORDINATES_OUTPUT]: { sensitive: false, type: ['object', {}], value: ENVELOPE },
		}
		expect(readAzureCoordinates(JSON.stringify(tofu))).toEqual(COORDINATES)
		const deployment = {
			FABRIKA_AZURE_REGISTRY: { type: 'String', value: 'fabrikaprod' },
			[AZURE_COORDINATES_OUTPUT]: { type: 'Object', value: ENVELOPE },
		}
		expect(readAzureCoordinates(JSON.stringify(deployment))).toEqual(COORDINATES)
	})

	test('refuse a sensitive output, a missing one and text that is not JSON', () => {
		const sensitive = { [AZURE_COORDINATES_OUTPUT]: { sensitive: true, type: ['object', {}], value: ENVELOPE } }
		expect(() => readAzureCoordinates(JSON.stringify(sensitive))).toThrow('sensitive')
		expect(() => readAzureCoordinates('{}')).toThrow(`no ${AZURE_COORDINATES_OUTPUT}`)
		expect(() => readAzureCoordinates('not json')).toThrow('not JSON')
	})

	test("name Control's variables", () => {
		expect(azureControlVariables(COORDINATES)).toEqual({
			FABRIKA_AZURE_CLIENT_ID: CLIENT,
			FABRIKA_AZURE_SUBSCRIPTION_ID: SUBSCRIPTION,
			FABRIKA_AZURE_RESOURCE_GROUP: 'fabrika-prod',
			FABRIKA_AZURE_LOCATION: 'germanywestcentral',
			FABRIKA_AZURE_REGISTRY: 'fabrikaprod',
			FABRIKA_AZURE_VIRTUAL_NETWORK: 'fabrika',
			FABRIKA_AZURE_FILES_ACCOUNT: 'fabrikaprodfiles',
		})
	})

	test("the template answers the envelope, each expression where the deployment's value goes", () => {
		const model = azureInstallationModel({ location: 'germanywestcentral', resourceGroup: 'fabrika-prod', registry: 'fabrikaprod' })
		const template = azureFoundationTemplate(model)
		const output = template.outputs[AZURE_COORDINATES_OUTPUT]
		expect(output?.type).toBe('object')
		// What the deployment answers for each expression, as Resource Manager would evaluate it at the subscription.
		const evaluated = JSON.parse(
			JSON.stringify(output?.value)
				.replace('[subscription().subscriptionId]', SUBSCRIPTION)
				.replace(/\[reference\([^"]*\)\.outputs\.controlClientId\.value\]/, CLIENT)
				.replace(/\[reference\([^"]*\)\.outputs\.controlIdentityId\.value\]/, IDENTITY),
		)
		expect(parseAzureCoordinates(evaluated)).toEqual(COORDINATES)
		// The per-variable outputs stay, and name what the envelope does.
		expect(template.outputs['FABRIKA_AZURE_REGISTRY']?.value).toBe('fabrikaprod')
	})
})
