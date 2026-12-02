// AWS Backup of the platform's database, an installation's opt-in choice: a locked backup vault in the installation's
// region, a daily backup plan with its role and a selection of the database instance, and a copy of every recovery point
// to a locked vault in a second region. It sits beside RDS's own automated backups (`database.ts`), which the account
// can still delete; these it cannot, before their retention ends.
//
// - **Two stacks, the operator's alone.** `fabrika-platform-backup` (the vault, the plan, its role, the selection) in the
//   installation's region and `fabrika-platform-backup-copy` (the copy's vault) in the copy region. The platform's
//   ceiling (`ceilings.ts`) lets the deployer and every platform role only read them, as it does the ceilings stack, and
//   denies the AWS Backup calls that would undo them directly: removing or changing a vault's lock, deleting a vault, a
//   recovery point, a plan or a selection, stopping a job, shortening a recovery point's lifecycle, a vault's access
//   policy, the region's opt-in. Only the operator restores from them: a restore passes a role to AWS Backup, which the
//   ceiling allows no platform role. So the sidecar workflow cannot loosen what the operator set, and the run applies these stacks
//   with the operator's own credentials: an unchanged stack is only read, a changed one under the workflow's role is
//   refused and names the operator's run.
// - **Governance mode unless compliance is chosen.** Both vaults carry a Vault Lock whose minimum and maximum retention
//   are the backup days, so no recovery point is kept shorter or longer. Governance mode: whoever holds
//   `backup:DeleteBackupVaultLockConfiguration` outside the ceiling (the operator) can lift it. Compliance mode: after
//   `AWS_BACKUP_COMPLIANCE_GRACE_DAYS` nobody can, not the root user, not AWS, and no recovery point is deleted before its
//   retention ends; a vault holding one is never deleted. A compliance lock and its days therefore never change once
//   set, and an installation's AWS Backup is never turned off by an upgrade (`options.ts`).
// - **The vaults are kept** (`DeletionPolicy: Retain`) whatever happens to their stack: a locked vault with recovery
//   points cannot be deleted anyway.
// - **The instance by its ARN**, from the database's endpoint, whose first label is its identifier: `platform restore`
//   keeps that identifier, so the selection follows the restored copy.
//
// UNVERIFIED: the resources' properties and their update behaviour follow the CloudFormation reference for
// `AWS::Backup::*`; that a lock whose minimum and maximum are both the plan's `DeleteAfterDays` admits its recovery
// points (the bounds inclusive); that RDS's default region opt-in covers the instance; that RDS refuses to delete a
// snapshot AWS Backup manages; and that AWS's managed backup policy needs none of the calls the ceiling denies. None was
// checked against an account.

import type { JsonValue } from '@fabrika/provider-contract'
import type { AwsStack } from '../stack'
import { AWS_PLATFORM_PATH, awsPlatformBoundaryArn } from './access'
import type { AwsDatabaseOutputs } from './database'
import { AWS_ACCOUNT_ID_FORM, AWS_REGION_FORM } from './runtime'

/** The stack in the installation's region: the vault, the plan, its role and the selection. */
export const AWS_BACKUP_STACK = 'fabrika-platform-backup'
/** The stack in the copy region: the copy's vault. */
export const AWS_BACKUP_COPY_STACK = 'fabrika-platform-backup-copy'
/** Both vaults' name, one per region. */
export const AWS_BACKUP_VAULT = 'fabrika-platform'
/** The role AWS Backup takes to back the instance up and copy it. */
export const AWS_BACKUP_ROLE = 'fabrika-platform-backup'
/** How long a compliance lock may still be removed after it is set. AWS takes 3 at least; a week leaves time to notice. */
export const AWS_BACKUP_COMPLIANCE_GRACE_DAYS = 7
/** The days of backups an installation keeps unless it names others, and the bounds it may name. */
export const AWS_DEFAULT_BACKUP_DAYS = 35
export const AWS_MIN_BACKUP_DAYS = 7
export const AWS_MAX_BACKUP_DAYS = 3650
/** When the daily backup starts, in UTC. */
const SCHEDULE = 'cron(0 3 * * ? *)'
const MANAGED_BACKUP_POLICY = 'arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup'

export type AwsBackupLock = 'governance' | 'compliance'
export const AWS_BACKUP_LOCKS: readonly AwsBackupLock[] = ['governance', 'compliance']

/** An installation's AWS Backup, as it chose it. */
export interface AwsBackupSettings {
	readonly lock: AwsBackupLock
	/** How many days each recovery point and its copy are kept, and the lock's bounds. */
	readonly days: number
	/** The region every recovery point is copied to: never the installation's own. */
	readonly copyRegion: string
}

/** Whether `days` is a retention an installation may name: a whole number from 7 to 3650. */
export function isAwsBackupDays(days: number): boolean {
	return Number.isInteger(days) && days >= AWS_MIN_BACKUP_DAYS && days <= AWS_MAX_BACKUP_DAYS
}

/** Where the backups are: the installation's account and region. */
export interface AwsBackupWhere {
	readonly accountId: string
	readonly region: string
}

/** `settings` once checked against where the installation is, or an error naming what is of another form. */
function checked(where: AwsBackupWhere, settings: AwsBackupSettings): AwsBackupSettings {
	if (!AWS_ACCOUNT_ID_FORM.test(where.accountId) || !AWS_REGION_FORM.test(where.region)) {
		throw new Error("aws: AWS Backup takes the installation's account id and region")
	}
	if (!AWS_BACKUP_LOCKS.includes(settings.lock)) throw new Error("aws: AWS Backup's lock is governance or compliance")
	if (!isAwsBackupDays(settings.days)) {
		throw new Error(`aws: AWS Backup's days are not a whole number from ${AWS_MIN_BACKUP_DAYS} to ${AWS_MAX_BACKUP_DAYS}`)
	}
	if (!AWS_REGION_FORM.test(settings.copyRegion)) throw new Error("aws: AWS Backup's copy region is not a region name")
	if (settings.copyRegion === where.region) throw new Error("aws: AWS Backup's copy region is the installation's own; name another")
	return settings
}

/** The vault's ARN in `region`. */
export function awsBackupVaultArn(accountId: string, region: string): string {
	return `arn:aws:backup:${region}:${accountId}:backup-vault:${AWS_BACKUP_VAULT}`
}

/** The backup role's ARN, which the platform's ceiling keeps out of every platform role's reach. */
export function awsBackupRoleArn(accountId: string): string {
	return `arn:aws:iam::${accountId}:role${AWS_PLATFORM_PATH}${AWS_BACKUP_ROLE}`
}

/** A vault, locked as chosen, kept when its stack goes. */
function vault(settings: AwsBackupSettings): JsonValue {
	return {
		Type: 'AWS::Backup::BackupVault',
		DeletionPolicy: 'Retain',
		UpdateReplacePolicy: 'Retain',
		Properties: {
			BackupVaultName: AWS_BACKUP_VAULT,
			// Without `ChangeableForDays` the lock is in governance mode; with it, in compliance mode once that many days pass.
			LockConfiguration: {
				MinRetentionDays: settings.days,
				MaxRetentionDays: settings.days,
				...(settings.lock === 'compliance' ? { ChangeableForDays: AWS_BACKUP_COMPLIANCE_GRACE_DAYS } : {}),
			},
			BackupVaultTags: { 'fabrika:platform': 'backup' },
		},
	}
}

/** The copy region's stack: the copy's vault alone. */
export function awsBackupCopyStack(where: AwsBackupWhere, chosen: AwsBackupSettings): AwsStack {
	const settings = checked(where, chosen)
	return {
		stackName: AWS_BACKUP_COPY_STACK,
		template: {
			AWSTemplateFormatVersion: '2010-09-09',
			Description: "fabrika: the copy of the installation's database backups, changed with the operator's own credentials alone",
			Resources: { Vault: vault(settings) },
		},
		tags: { 'fabrika:platform': 'backup' },
	}
}

/** The instance's ARN: an RDS endpoint's first label is the instance's identifier. */
export function awsDatabaseInstanceArn(where: AwsBackupWhere, database: Pick<AwsDatabaseOutputs, 'host'>): string {
	const identifier = database.host.split('.')[0] ?? ''
	if (!/^[a-z][a-z0-9-]{0,62}$/.test(identifier)) throw new Error("aws: the database's host does not start with an instance identifier")
	return `arn:aws:rds:${where.region}:${where.accountId}:db:${identifier}`
}

/** The installation region's stack: the vault, the daily plan with its copy, the role AWS Backup takes and the selection. */
export function awsBackupStack(where: AwsBackupWhere, database: Pick<AwsDatabaseOutputs, 'host'>, chosen: AwsBackupSettings): AwsStack {
	const settings = checked(where, chosen)
	const lifecycle = { DeleteAfterDays: settings.days }
	return {
		stackName: AWS_BACKUP_STACK,
		template: {
			AWSTemplateFormatVersion: '2010-09-09',
			Description: "fabrika: the installation's database backups, changed with the operator's own credentials alone",
			Resources: {
				Vault: vault(settings),
				Role: {
					Type: 'AWS::IAM::Role',
					Properties: {
						RoleName: AWS_BACKUP_ROLE,
						Path: AWS_PLATFORM_PATH,
						Description: "fabrika: AWS Backup's role for the platform database",
						PermissionsBoundary: awsPlatformBoundaryArn(where.accountId),
						AssumeRolePolicyDocument: {
							Version: '2012-10-17',
							Statement: [{
								Effect: 'Allow',
								Principal: { Service: 'backup.amazonaws.com' },
								Action: 'sts:AssumeRole',
							}],
						},
						ManagedPolicyArns: [MANAGED_BACKUP_POLICY],
					},
				},
				Plan: {
					Type: 'AWS::Backup::BackupPlan',
					Properties: {
						BackupPlan: {
							BackupPlanName: AWS_BACKUP_VAULT,
							BackupPlanRule: [{
								RuleName: 'daily',
								TargetBackupVault: { Ref: 'Vault' },
								ScheduleExpression: SCHEDULE,
								Lifecycle: lifecycle,
								CopyActions: [{ DestinationBackupVaultArn: awsBackupVaultArn(where.accountId, settings.copyRegion), Lifecycle: lifecycle }],
							}],
						},
						BackupPlanTags: { 'fabrika:platform': 'backup' },
					},
				},
				Selection: {
					Type: 'AWS::Backup::BackupSelection',
					Properties: {
						BackupPlanId: { Ref: 'Plan' },
						BackupSelection: {
							SelectionName: 'fabrika-platform-database',
							IamRoleArn: { 'Fn::GetAtt': ['Role', 'Arn'] },
							Resources: [awsDatabaseInstanceArn(where, database)],
						},
					},
				},
			},
		},
		tags: { 'fabrika:platform': 'backup' },
	}
}
