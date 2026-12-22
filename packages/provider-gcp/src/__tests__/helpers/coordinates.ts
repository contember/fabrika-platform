// The coordinates the module answers for a project `fabrika-prod` in `europe-west3` with every default, for a balancer
// Google gave that address. `src/tofu/__tests__/tofu.live.test.ts` holds the module to them.

import type { GcpCoordinates } from '../../installation/coordinates'

export const COORDINATES: GcpCoordinates = {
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
}
