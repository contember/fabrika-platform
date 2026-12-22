// The installation's database: private subnets of its own apart from the tasks' and the balancers', reached only
// from the clients' group, its passwords read from Parameter Store under the platform's path and never in the template,
// kept on delete; its outputs read back; and the URL each service connects with. The setup of the services' users and
// databases is `@fabrika/platform-node`'s, and tested there.

import { describe, expect, test } from 'bun:test'
import { blocksOverlap } from '../../cidr'
import { awsControlPolicies } from '../access'
import {
	AWS_DATABASE_ADMIN_PASSWORD_PARAMETER,
	AWS_DATABASE_SERVICES,
	AWS_DATABASE_STACK,
	AWS_DEFAULT_DATABASE_SETTINGS,
	awsDatabaseAdminUrl,
	awsDatabaseOutputs,
	awsDatabasePasswordParameter,
	type AwsDatabaseService,
	awsDatabaseStack,
	awsDatabaseSubnetCidrs,
	awsDatabaseUrl,
} from '../database'
import { awsNetworkOutputs } from '../network'

// The platform's network: the database is never in the applications'.
const network = awsNetworkOutputs({
	VpcId: 'vpc-0123456789abcdef9',
	VpcCidr: '10.81.0.0/16',
	TaskSubnetIds: 'subnet-0123456789abcdef4,subnet-0123456789abcdef5',
	TaskSubnetCidrs: '10.81.0.0/20,10.81.16.0/20',
	BalancerSubnetIds: 'subnet-0123456789abcdef6,subnet-0123456789abcdef7',
	BalancerSubnetCidrs: '10.81.240.0/24,10.81.241.0/24',
})
const OUTPUTS = {
	DatabaseHost: 'fabrika-database-abcdefgh.c1a2b3c4d5e6.eu-central-1.rds.amazonaws.com',
	DatabasePort: '5432',
	DatabaseClientGroupId: 'sg-0123456789abcdef4',
}

describe("the installation's database", () => {
	const where = { accountId: '123456789012', region: 'eu-central-1' }
	const stack = awsDatabaseStack(network, where, AWS_DEFAULT_DATABASE_SETTINGS)
	const resources = JSON.parse(JSON.stringify(stack.template)).Resources

	test("its two subnets lie apart from the tasks' and the balancers', with no route of their own", () => {
		const cidrs = awsDatabaseSubnetCidrs(network)
		expect(cidrs).toEqual(['10.81.32.0/24', '10.81.33.0/24'])
		for (const cidr of cidrs) {
			for (const other of [...network.taskSubnetCidrs, ...network.balancerSubnetCidrs]) expect(blocksOverlap(cidr, other)).toBe(false)
		}
		expect(resources.DatabaseSubnet1.Properties).toMatchObject({ VpcId: network.vpcId, CidrBlock: '10.81.33.0/24', MapPublicIpOnLaunch: false })
		expect(Object.values(resources).some((resource) => JSON.stringify(resource).includes('SubnetRouteTableAssociation'))).toBe(false)
		// A task's subnet over where the database's go is refused, not overlapped.
		expect(() => awsDatabaseSubnetCidrs({ ...network, taskSubnetCidrs: ['10.81.0.0/20', '10.81.32.0/20'] })).toThrow('overlap')
	})

	test("PostgreSQL is reached from the clients' group alone, and the database's group starts nothing", () => {
		expect(resources.DatabaseGroup.Properties.SecurityGroupIngress).toEqual([{
			IpProtocol: 'tcp',
			FromPort: 5432,
			ToPort: 5432,
			SourceSecurityGroupId: { 'Fn::GetAtt': ['DatabaseClientGroup', 'GroupId'] },
			Description: 'the platform services',
		}])
		expect(resources.DatabaseGroup.Properties.SecurityGroupEgress).toEqual([{ IpProtocol: '-1', CidrIp: '127.0.0.1/32', Description: 'none' }])
		expect(resources.DatabaseClientGroup.Properties.SecurityGroupIngress).toBeUndefined()
		// Its members carry it beside their own group, and a task's groups add up: an allow-all egress here would open
		// every member's.
		expect(resources.DatabaseClientGroup.Properties.SecurityGroupEgress).toEqual([{ IpProtocol: '-1', CidrIp: '127.0.0.1/32', Description: 'none' }])
	})

	test('the instance: private, encrypted, backed up, protected from deletion, its passwords references Control cannot read', () => {
		expect(stack.stackName).toBe(AWS_DATABASE_STACK)
		expect(resources.Database).toMatchObject({ DeletionPolicy: 'Snapshot', UpdateReplacePolicy: 'Snapshot' })
		expect(resources.Database.Properties).toMatchObject({
			Engine: 'postgres',
			PubliclyAccessible: false,
			StorageEncrypted: true,
			DeletionProtection: true,
			BackupRetentionPeriod: 7,
			MasterUsername: 'fabrika_admin',
			MasterUserPassword: '{{resolve:ssm-secure:/fabrika/platform/database/admin-password}}',
		})
		expect(resources.Database.Properties.DBName).toBeUndefined()
		for (const parameter of [AWS_DATABASE_ADMIN_PASSWORD_PARAMETER, ...AWS_DATABASE_SERVICES.map(awsDatabasePasswordParameter)]) {
			expect(parameter.startsWith('/fabrika/platform/database/')).toBe(true)
		}
		// No grant of Control's role reaches the platform's parameters.
		const grants = JSON.stringify(
			awsControlPolicies({
				accountId: '123456789012',
				region: 'eu-central-1',
				appsListenerArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/fabrika-apps/0123456789abcdef/fedcba9876543210',
				// Control's: the applications' network.
				vpcId: 'vpc-0123456789abcdef0',
				taskSubnetIds: ['subnet-0123456789abcdef0'],
				installationHosts: ['iam.example.com'],
				platformNamespaceArn: 'arn:aws:servicediscovery:eu-central-1:123456789012:namespace/ns-0123456789abcdef',
			}).map((managed) => managed.statements.filter((statement) => JSON.stringify(statement).includes('"Allow"'))),
		)
		expect(grants).not.toContain('parameter/fabrika/platform')
	})

	test("by default the instance an earlier release made: one zone, 7 days of backups, in the installation's region alone", () => {
		expect(resources.Database.Properties).toMatchObject({ MultiAZ: false, BackupRetentionPeriod: 7 })
		expect(Object.keys(resources.Database.Properties).filter((key) => key.startsWith('AutomaticBackupReplication'))).toEqual([])
	})

	test('the chosen availability and backups: a standby, the days kept, and the backups replicated under the region key', () => {
		const chosen = awsDatabaseStack(network, where, { multiAz: true, backupDays: 35, backupCopyRegion: 'eu-west-1' })
		const properties = JSON.parse(JSON.stringify(chosen.template)).Resources.Database.Properties
		expect(properties).toMatchObject({
			MultiAZ: true,
			BackupRetentionPeriod: 35,
			AutomaticBackupReplicationRegion: 'eu-west-1',
			// The instance is encrypted: its replicated backups take the AWS-managed key of the region they go to.
			AutomaticBackupReplicationKmsKeyId: 'arn:aws:kms:eu-west-1:123456789012:alias/aws/rds',
		})
		// The replicated backups are kept as many days as the installation's own, also after the days change.
		expect(properties.AutomaticBackupReplicationRetentionPeriod).toBe(35)
	})

	test('backup days RDS would read as no backups or refuse, and a copy region that is no other region, are refused', () => {
		const settings = AWS_DEFAULT_DATABASE_SETTINGS
		for (const backupDays of [0, 36, 7.5]) {
			expect(() => awsDatabaseStack(network, where, { ...settings, backupDays })).toThrow('not a whole number from 1 to 35')
		}
		expect(() => awsDatabaseStack(network, where, { ...settings, backupCopyRegion: 'eu-central-1' })).toThrow("the installation's own")
		expect(() => awsDatabaseStack(network, where, { ...settings, backupCopyRegion: 'Europe' })).toThrow('not a region name')
		expect(() => awsDatabaseStack(network, { ...where, accountId: '1234' }, settings)).toThrow('account id')
	})

	test('the outputs are read back, one of another form refused, and each URL names its own user and database over TLS', () => {
		const outputs = awsDatabaseOutputs(OUTPUTS)
		expect(outputs).toEqual({ host: OUTPUTS.DatabaseHost, port: 5432, clientGroupId: 'sg-0123456789abcdef4' })
		expect(() => awsDatabaseOutputs({ ...OUTPUTS, DatabaseHost: 'example.com' })).toThrow('DatabaseHost')
		expect(() => awsDatabaseOutputs({ ...OUTPUTS, DatabasePort: 'x' })).toThrow('DatabasePort')
		expect(() => awsDatabaseOutputs({ ...OUTPUTS, DatabaseClientGroupId: '' })).toThrow('DatabaseClientGroupId')
		expect(awsDatabaseUrl(outputs, 'iam', PASSWORDS.iam)).toBe(
			`postgres://fabrika_iam:${PASSWORDS.iam}@${OUTPUTS.DatabaseHost}:5432/fabrika_iam?sslmode=require`,
		)
		expect(awsDatabaseUrl(outputs, 'operations', PASSWORDS.operations)).toContain('/fabrika_operations?sslmode=require')
		expect(awsDatabaseAdminUrl(outputs, ADMIN_PASSWORD)).toBe(
			`postgres://fabrika_admin:${ADMIN_PASSWORD}@${OUTPUTS.DatabaseHost}:5432/postgres?sslmode=require`,
		)
		// Letters and digits alone, 32 at least: nothing to escape in a literal or a URL.
		expect(() => awsDatabaseUrl(outputs, 'iam', 'short')).toThrow('32 to 128 letters and digits')
		expect(() => awsDatabaseUrl(outputs, 'iam', `${PASSWORDS.iam}'`)).toThrow('letters and digits')
	})
})

const PASSWORDS: Readonly<Record<AwsDatabaseService, string>> = {
	iam: 'Iam0123456789abcdefghijABCDEFGHIJ',
	control: 'Control0123456789abcdefghijABCDE',
	operations: 'Operations0123456789abcdefghijAB',
}
const ADMIN_PASSWORD = 'Admin0123456789abcdefghijABCDEFG'
