// AWS Backup's two stacks as rendered: each vault locked with the backup days as its bounds, in governance mode unless
// compliance is chosen (then with its grace period), kept when its stack goes; the daily plan copying every recovery
// point to the copy region's vault for as long; the role AWS Backup alone takes, under the platform's ceiling; and the
// database instance selected by the identifier its endpoint carries. Settings of another form are refused.

import { describe, expect, test } from 'bun:test'
import { awsPlatformBoundaryArn } from '../access'
import {
	AWS_BACKUP_COPY_STACK,
	AWS_BACKUP_STACK,
	awsBackupCopyStack,
	type AwsBackupSettings,
	awsBackupStack,
	awsDatabaseInstanceArn,
} from '../backup'
import { platformState } from './platform-fixture'

const WHERE = { accountId: '123456789012', region: 'eu-central-1' }
const GOVERNANCE: AwsBackupSettings = { lock: 'governance', days: 35, copyRegion: 'eu-west-1' }
const DATABASE = platformState().database
const resources = (template: unknown) => JSON.parse(JSON.stringify(template)).Resources

describe("AWS Backup's stacks", () => {
	test('governance mode: both vaults locked to the backup days with no grace period, kept when their stack goes', () => {
		const copy = awsBackupCopyStack(WHERE, GOVERNANCE)
		const main = awsBackupStack(WHERE, DATABASE, GOVERNANCE)
		expect([copy.stackName, main.stackName]).toEqual([AWS_BACKUP_COPY_STACK, AWS_BACKUP_STACK])
		expect(Object.keys(resources(copy.template))).toEqual(['Vault'])
		for (const vault of [resources(copy.template).Vault, resources(main.template).Vault]) {
			expect(vault).toEqual({
				Type: 'AWS::Backup::BackupVault',
				DeletionPolicy: 'Retain',
				UpdateReplacePolicy: 'Retain',
				Properties: {
					BackupVaultName: 'fabrika-platform',
					LockConfiguration: { MinRetentionDays: 35, MaxRetentionDays: 35 },
					BackupVaultTags: { 'fabrika:platform': 'backup' },
				},
			})
		}
	})

	test('compliance mode only when chosen: a grace period of a week, after which nobody lifts it', () => {
		const compliance: AwsBackupSettings = { ...GOVERNANCE, lock: 'compliance', days: 90 }
		for (const template of [awsBackupCopyStack(WHERE, compliance).template, awsBackupStack(WHERE, DATABASE, compliance).template]) {
			expect(resources(template).Vault.Properties.LockConfiguration).toEqual({ MinRetentionDays: 90, MaxRetentionDays: 90, ChangeableForDays: 7 })
		}
	})

	test('a daily plan into the vault, each recovery point copied to the copy region for as long, of the database instance alone', () => {
		const { Plan, Selection, Role } = resources(awsBackupStack(WHERE, DATABASE, GOVERNANCE).template)
		expect(Plan.Properties.BackupPlan.BackupPlanRule).toEqual([{
			RuleName: 'daily',
			TargetBackupVault: { Ref: 'Vault' },
			ScheduleExpression: 'cron(0 3 * * ? *)',
			Lifecycle: { DeleteAfterDays: 35 },
			CopyActions: [{
				DestinationBackupVaultArn: 'arn:aws:backup:eu-west-1:123456789012:backup-vault:fabrika-platform',
				Lifecycle: { DeleteAfterDays: 35 },
			}],
		}])
		expect(Selection.Properties).toEqual({
			BackupPlanId: { Ref: 'Plan' },
			BackupSelection: {
				SelectionName: 'fabrika-platform-database',
				IamRoleArn: { 'Fn::GetAtt': ['Role', 'Arn'] },
				Resources: ['arn:aws:rds:eu-central-1:123456789012:db:fabrika-database-abcdefgh'],
			},
		})
		// AWS Backup alone takes the role, for this account alone, under the platform's ceiling.
		expect(Role.Properties).toMatchObject({
			RoleName: 'fabrika-platform-backup',
			Path: '/fabrika/platform/',
			PermissionsBoundary: awsPlatformBoundaryArn('123456789012'),
			ManagedPolicyArns: ['arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup'],
		})
		expect(Role.Properties.AssumeRolePolicyDocument.Statement).toEqual([{
			Effect: 'Allow',
			Principal: { Service: 'backup.amazonaws.com' },
			Action: 'sts:AssumeRole',
			Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } },
		}])
	})

	test("settings of another form are refused, the installation's own region as the copy among them", () => {
		const refused = (settings: AwsBackupSettings) => () => awsBackupCopyStack(WHERE, settings)
		expect(refused({ ...GOVERNANCE, copyRegion: 'eu-central-1' })).toThrow("copy region is the installation's own")
		expect(refused({ ...GOVERNANCE, copyRegion: 'Europe' })).toThrow('is not a region name')
		for (const days of [6, 3651, 30.5]) expect(refused({ ...GOVERNANCE, days })).toThrow('from 7 to 3650')
		expect(() => awsDatabaseInstanceArn(WHERE, { host: '-x.c1.eu-central-1.rds.amazonaws.com' })).toThrow('instance identifier')
	})
})
