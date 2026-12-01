// The RDS client against the fake query endpoint: an instance read strictly (absent only for `DBInstanceNotFound`), a
// point-in-time restore made like its source, a rename and a retention applied at once, and every input of another
// form refused before anything is sent. No error carries the answer's message.

import { describe, expect, test } from 'bun:test'
import { RDS } from '../aws/query'
import { type DbInstance, rdsInstances, rdsTime } from '../aws/rds'
import { FakeAwsError } from './helpers/fake-aws'
import { fakeAwsQuery } from './helpers/fake-aws-query'

const ID = 'fabrika-platform-database-database-1a2b3c'

function instanceXml(fields: { identifier?: string; status?: string; groups?: readonly string[]; latest?: string | null } = {}): string {
	const groups = (fields.groups ?? ['sg-0123456789abcdef0']).map((id) =>
		`<VpcSecurityGroupMembership><VpcSecurityGroupId>${id}</VpcSecurityGroupId><Status>active</Status></VpcSecurityGroupMembership>`
	).join('')
	const latest = fields.latest === undefined ? '<LatestRestorableTime>2026-12-01T10:15:00.000Z</LatestRestorableTime>' : fields.latest === null
		? ''
		: `<LatestRestorableTime>${fields.latest}</LatestRestorableTime>`
	return `<DBInstance><DBInstanceIdentifier>${fields.identifier ?? ID}</DBInstanceIdentifier>`
		+ `<DbiResourceId>db-ABCDEFGHIJKLMNOPQRSTUVWXYZ</DbiResourceId><DBInstanceStatus>${fields.status ?? 'available'}</DBInstanceStatus>`
		+ '<DBInstanceClass>db.t4g.micro</DBInstanceClass><Engine>postgres</Engine><EngineVersion>17.6</EngineVersion>'
		+ '<DBSubnetGroup><DBSubnetGroupName>fabrika-platform-database-databasesubnets-x</DBSubnetGroupName><VpcId>vpc-0123456789abcdef0</VpcId></DBSubnetGroup>'
		+ `<VpcSecurityGroups>${groups}</VpcSecurityGroups>`
		+ '<DBParameterGroups><DBParameterGroup><DBParameterGroupName>default.postgres17</DBParameterGroupName></DBParameterGroup></DBParameterGroups>'
		+ '<StorageType>gp3</StorageType><AllocatedStorage>20</AllocatedStorage><MaxAllocatedStorage>100</MaxAllocatedStorage>'
		+ '<MultiAZ>false</MultiAZ><PubliclyAccessible>false</PubliclyAccessible><AutoMinorVersionUpgrade>true</AutoMinorVersionUpgrade>'
		+ `<DeletionProtection>true</DeletionProtection><BackupRetentionPeriod>7</BackupRetentionPeriod>${latest}`
		+ `<Endpoint><Address>${fields.identifier ?? ID}.c0abcdefghij.eu-central-1.rds.amazonaws.com</Address><Port>5432</Port></Endpoint></DBInstance>`
}

describe('rdsInstances', () => {
	test('reads an instance: what a copy is made like, its RDS id and its latest restorable time', async () => {
		const { options, calls } = fakeAwsQuery(RDS, { DescribeDBInstances: () => `<DBInstances>${instanceXml()}</DBInstances>` })
		const instance = await rdsInstances(options).describeInstance(ID)
		expect(instance).toEqual({
			identifier: ID,
			resourceId: 'db-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
			status: 'available',
			state: 'available',
			instanceClass: 'db.t4g.micro',
			subnetGroup: 'fabrika-platform-database-databasesubnets-x',
			securityGroupIds: ['sg-0123456789abcdef0'],
			parameterGroup: 'default.postgres17',
			storageType: 'gp3',
			maxAllocatedStorage: 100,
			multiAz: false,
			publiclyAccessible: false,
			autoMinorVersionUpgrade: true,
			deletionProtection: true,
			backupRetentionDays: 7,
			latestRestorableTime: new Date('2026-12-01T10:15:00Z'),
			host: `${ID}.c0abcdefghij.eu-central-1.rds.amazonaws.com`,
		})
		expect(calls[0]?.parameters).toEqual({ DBInstanceIdentifier: ID })
	})

	test('sorts each documented status into available, busy or failed; one of another form is an invalid answer', async () => {
		const read = async (status: string) => {
			const { options } = fakeAwsQuery(RDS, { DescribeDBInstances: () => `<DBInstances>${instanceXml({ status })}</DBInstances>` })
			return (await rdsInstances(options).describeInstance(ID))?.state
		}
		expect(await read('renaming')).toBe('busy')
		expect(await read('backing-up')).toBe('busy')
		expect(await read('incompatible-restore')).toBe('failed')
		expect(await read('storage-full')).toBe('failed')
		await expect(read('half-restored')).rejects.toMatchObject({ code: 'invalid_answer' })
	})

	test('no instance of the name is null, and only for DBInstanceNotFound; an answer about another one is invalid', async () => {
		const none = fakeAwsQuery(RDS, { DescribeDBInstances: () => new FakeAwsError('DBInstanceNotFound', 404) })
		expect(await rdsInstances(none.options).describeInstance(ID)).toBeNull()
		const denied = fakeAwsQuery(RDS, { DescribeDBInstances: () => new FakeAwsError('AccessDenied', 403) })
		const error = await rdsInstances(denied.options).describeInstance(ID).catch((caught: unknown) => caught)
		expect(error).toMatchObject({ code: 'AccessDenied' })
		expect(String(error)).not.toContain('sk_live_quoted_input')
		const other = fakeAwsQuery(RDS, { DescribeDBInstances: () => `<DBInstances>${instanceXml({ identifier: 'fabrika-other' })}</DBInstances>` })
		await expect(rdsInstances(other.options).describeInstance(ID)).rejects.toMatchObject({ code: 'invalid_answer' })
	})

	test('restores a copy at a whole second, made like the instance it replaces, tagged, deletion-protected', async () => {
		const target = 'fabrika-restore-20261201-101500'
		const { options, calls } = fakeAwsQuery(RDS, {
			DescribeDBInstances: () => `<DBInstances>${instanceXml({ groups: ['sg-0123456789abcdef0', 'sg-0fedcba9876543210'] })}</DBInstances>`,
			RestoreDBInstanceToPointInTime: () => instanceXml({ identifier: target, status: 'creating', latest: null }),
		})
		const rds = rdsInstances(options)
		const like = await rds.describeInstance(ID)
		if (like === null) throw new Error('no instance')
		const created = await rds.restoreToPointInTime({
			source: ID,
			target,
			restoreTime: new Date('2026-12-01T10:15:00.999Z'),
			like,
			tags: { Name: 'fabrika', 'fabrika:restored-from': ID },
		})
		expect(created.state).toBe('busy')
		expect(calls[1]?.parameters).toEqual({
			SourceDBInstanceIdentifier: ID,
			TargetDBInstanceIdentifier: target,
			RestoreTime: '2026-12-01T10:15:00Z',
			DBInstanceClass: 'db.t4g.micro',
			DBSubnetGroupName: 'fabrika-platform-database-databasesubnets-x',
			MultiAZ: 'false',
			PubliclyAccessible: 'false',
			AutoMinorVersionUpgrade: 'true',
			BackupRetentionPeriod: '7',
			DeletionProtection: 'true',
			CopyTagsToSnapshot: 'true',
			DBParameterGroupName: 'default.postgres17',
			MaxAllocatedStorage: '100',
			'VpcSecurityGroupIds.VpcSecurityGroupId.1': 'sg-0123456789abcdef0',
			'VpcSecurityGroupIds.VpcSecurityGroupId.2': 'sg-0fedcba9876543210',
			'Tags.Tag.1.Key': 'Name',
			'Tags.Tag.1.Value': 'fabrika',
			'Tags.Tag.2.Key': 'fabrika:restored-from',
			'Tags.Tag.2.Value': ID,
		})
		// gp3 is the restore's default and is not sent; another storage type is.
		await rds.restoreToPointInTime({
			source: ID,
			target,
			restoreTime: new Date('2026-12-01T10:15:00Z'),
			like: { ...like, storageType: 'gp2' },
			tags: {},
		})
		expect(calls[2]?.parameters['StorageType']).toBe('gp2')
	})

	test('renames at once; refuses an identifier or a tag of another form before sending', async () => {
		const { options, calls } = fakeAwsQuery(RDS, { ModifyDBInstance: () => instanceXml({ status: 'renaming' }) })
		const rds = rdsInstances(options)
		await rds.renameInstance(ID, 'fabrika-replaced-20261201-101500')
		expect(calls.map((call) => call.parameters)).toEqual([
			{ DBInstanceIdentifier: ID, NewDBInstanceIdentifier: 'fabrika-replaced-20261201-101500', ApplyImmediately: 'true' },
		])
		await expect(rds.renameInstance(ID, 'ends-with-')).rejects.toMatchObject({ code: 'invalid_request' })
		await expect(rds.renameInstance(ID, 'two--hyphens')).rejects.toMatchObject({ code: 'invalid_request' })
		const like: DbInstance = {
			identifier: ID,
			resourceId: 'db-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
			status: 'available',
			state: 'available',
			instanceClass: 'db.t4g.micro',
			subnetGroup: 'group',
			securityGroupIds: [],
			parameterGroup: null,
			storageType: 'gp3',
			maxAllocatedStorage: null,
			multiAz: false,
			publiclyAccessible: false,
			autoMinorVersionUpgrade: true,
			deletionProtection: true,
			backupRetentionDays: 7,
			latestRestorableTime: null,
			host: null,
		}
		await expect(rds.restoreToPointInTime({ source: ID, target: 'fabrika-restore-x', restoreTime: new Date(), like, tags: { 'aws:own': 'x' } })).rejects
			.toMatchObject({ code: 'invalid_request' })
		expect(calls).toHaveLength(1)
	})

	test('writes RDS time in UTC at whole seconds', () => {
		expect(rdsTime(new Date('2026-12-01T11:15:00.250+01:00'))).toBe('2026-12-01T10:15:00Z')
	})
})
