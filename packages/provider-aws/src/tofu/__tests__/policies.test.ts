import { describe, expect, test } from 'bun:test'
import { awsAppsBoundaryStatements } from '../../installation/access'
import { awsPlatformBoundaryStatements } from '../../installation/ceilings'
import { awsBootstrapPolicies, staleBootstrapPolicies } from '../policies'

describe('the bootstrap module policy templates', () => {
	test('are current with the CloudFormation renderers (bun run tofu:policies rewrites them)', async () => {
		expect(await staleBootstrapPolicies()).toEqual([])
	})

	test('hold the ceilings the CloudFormation path renders', () => {
		const input = { account_id: '123456789012', region: 'eu-central-1', repository_owner_id: '11', repository_id: '22', environment: 'production' }
		const policies = awsBootstrapPolicies(input)
		expect(policies['platform-boundary']).toEqual({ Version: '2012-10-17', Statement: awsPlatformBoundaryStatements('123456789012') })
		expect(policies['apps-boundary']).toEqual({
			Version: '2012-10-17',
			Statement: [...awsAppsBoundaryStatements({ accountId: '123456789012', region: 'eu-central-1' })],
		})
	})
})
