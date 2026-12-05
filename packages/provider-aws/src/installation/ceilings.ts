// The installation's two ceilings, in one stack only the operator's own credentials change (the AWS idea's checklist,
// step 11; decided 2026-11-27 with the deployer, "administrator access with safeguards", the safeguards to hold):
//
// - **The platform's ceiling** (`fabrika-platform-boundary`, P): the permissions boundary of every platform role
//   (Control's, the certificate broker's, the task runner's, the images build's, each task's execution role,
//   Operations' task role) and of the deployer, the role the sidecar workflow takes (`deployer.ts`).
// - **The applications' ceiling** (`fabrika-apps-boundary`, A): the boundary of every role Control's stacks create
//   (`access.ts`'s `awsAppsBoundaryStatements`). It moved here from the access stack, which an upgrade applies: under
//   the deployer, a ceiling an upgrade could rewrite would be no ceiling.
//
// P allows everything but what follows, so it holds whatever a role's own policies say, and it propagates: a role a
// P-bound role writes must itself carry P or A.
//
// - **Roles carry a ceiling.** Creating a role, writing or removing its policies, or setting its boundary only where
//   `iam:PermissionsBoundary` is P or A, and only under `/fabrika/`; removing a boundary nowhere. Re-trusting, tagging or
//   untagging a role only under `/fabrika/` (IAM evaluates no boundary key for those).
// - **The ceilings, the deployer and GitHub's provider are out of reach.** No new version or deletion of P or A; no
//   policy made, versioned, set back to an older version or deleted outside `/fabrika/`; no IAM action on the deployer's role or GitHub's OIDC provider; nothing but
//   reads on the ceilings' and the deployer's stacks.
// - **The database's AWS Backup is the operator's** (`backup.ts`): nothing but reads on its two stacks, no IAM action on
//   its role, and none of the AWS Backup calls that lift or change a vault's lock, delete a vault, a recovery point, the
//   plan or its selection, stop a backup or copy job, shorten a lifecycle, set a vault's access policy or the region's
//   opt-in.
// - **No other way in.** No IAM user, group or long-lived credential (access keys, passwords, service credentials,
//   signing certificates, SSH keys, an MFA device turned off); no identity provider made, changed or deleted (OIDC,
//   SAML, IAM Roles Anywhere, IAM Identity Center and its identity store, Cognito identity pools).
// - **Roles passed to the installation's services alone.** `iam:PassRole` only on a role under `/fabrika/`, and only to
//   ECS tasks, CodeBuild or Lambda: never to CloudFormation as a stack's service role, nor to EC2 or another service.
// - **No role assumed.** No platform role and no upgrade assumes one, so a role made under P is no way past it.
// - **Not the account.** Nothing on the account or its organization, its alias or its password policy.
// - **Not the audit trail** (ADR-0094). The audit export's log groups (`/fabrika/audit/`) are neither deleted nor given
//   another retention, key or data protection policy, and only IAM's task role appends to them; no CloudTrail trail of
//   the account (the installation's own where it keeps one, and the account's, which an installation without one
//   relies on, ADR-0095) and no CloudTrail Lake event data store is stopped, deleted or changed; the trail's and the
//   audit export's buckets keep their policy, lock, versioning, lifecycle and ownership, and no object in them is
//   deleted or has its retention changed. The audit bucket's own policy lets IAM's task role alone write. The
//   installation's trail and both buckets are this stack's, so only the operator's credentials change them.
//
// What no IAM condition holds, the remaining reach, stated in the operator's guide with the GitHub Environment's
// protection and a dedicated account:
//
// - **A trust pointing outside.** A role under `/fabrika/` may be created or re-trusted to anyone (no condition key
//   reads a trust policy). Whoever then takes it gets P, never more.
// - **Another workload's code.** In an account shared with other workloads, P does not keep the deployer from running
//   code under their existing roles (updating a function's code, a build project, a command on an instance). The
//   installation's account should hold nothing else.
// - **A role made by hand.** A role someone else creates under `/fabrika/` without a ceiling, re-trusted and passed, is
//   past P. Nothing in the installation makes one.
//
// UNVERIFIED: that IAM evaluates `iam:PermissionsBoundary` on each role write named here, `iam:PassedToService` on
// every pass a stack makes, and the actions each service's handlers call; the live check (step 13) settles them.

import type { JsonValue } from '@fabrika/provider-contract'
import { githubOidcProviderArn } from '../aws/iam'
import { awsAppsPermissionsBoundary } from '../environment-stack'
import type { AwsStack } from '../stack'
import { AWS_PLATFORM_BOUNDARY, AWS_PLATFORM_PATH, awsAppsBoundaryStatements, awsPlatformBoundaryArn } from './access'
import { AWS_BACKUP_COPY_STACK, AWS_BACKUP_STACK, awsBackupRoleArn } from './backup'
import {
	AWS_ACCOUNT_ID_FORM,
	AWS_AUDIT_LOG_GROUP_PREFIX,
	AWS_REGION_FORM,
	awsAuditBucket,
	awsIamTaskRoleArn,
	awsPrivateBucketResources,
} from './runtime'

export const AWS_CEILINGS_STACK = 'fabrika-platform-ceilings'
/** The deployer's stack and role (`deployer.ts`), named here so the ceiling keeps them out of reach. */
export const AWS_DEPLOYER_STACK = 'fabrika-platform-deployer'
export const AWS_DEPLOYER_ROLE = 'fabrika-platform-deployer'
/** The services the installation passes roles to: ECS tasks, its builds, its two functions. */
export const AWS_PASSED_TO_SERVICES: readonly string[] = ['ecs-tasks.amazonaws.com', 'codebuild.amazonaws.com', 'lambda.amazonaws.com']

/**
 * The installation's CloudTrail trail, where it keeps one (`--cloudtrail=on`): every management event of the account,
 * in every region. An install names it, with no default: an account's first trail of management events is free, a
 * second copy is not, and only the operator knows whether the account already has one (ADR-0095).
 */
export const AWS_AUDIT_TRAIL = 'fabrika-platform'
/** The most days an audit bucket's Object Lock keeps an object: a hundred years, S3's own bound. */
export const AWS_MAX_AUDIT_BUCKET_DAYS = 36_500

/** The trail's bucket: one installation per account, so the account names it. */
export function awsTrailBucket(accountId: string): string {
	return `fabrika-trail-${accountId}`
}

/** Whether `days` is a default retention the audit bucket takes. */
export function isAwsAuditBucketDays(days: number): boolean {
	return Number.isInteger(days) && days >= 1 && days <= AWS_MAX_AUDIT_BUCKET_DAYS
}

/** The deployer's role ARN in `accountId`. */
export function awsDeployerRoleArn(accountId: string): string {
	return `arn:aws:iam::${accountId}:role${AWS_PLATFORM_PATH}${AWS_DEPLOYER_ROLE}`
}

const deny = (actions: readonly string[], resources: readonly string[], condition?: JsonValue): JsonValue => ({
	Effect: 'Deny',
	Action: [...actions],
	Resource: [...resources],
	...(condition === undefined ? {} : { Condition: condition }),
})

/** The platform's ceiling: everything, but for the denials above. */
export function awsPlatformBoundaryStatements(accountId: string): JsonValue[] {
	const a = accountId
	const ceilings = [awsPlatformBoundaryArn(a), awsAppsPermissionsBoundary(a)]
	const fabrikaRoles = `arn:aws:iam::${a}:role/fabrika/*`
	const stacks = [AWS_CEILINGS_STACK, AWS_DEPLOYER_STACK, AWS_BACKUP_STACK, AWS_BACKUP_COPY_STACK].map((name) =>
		`arn:aws:cloudformation:*:${a}:stack/${name}/*`
	)
	const auditBuckets = [awsTrailBucket(a), awsAuditBucket(a)]
	const auditGroups = `arn:aws:logs:*:${a}:log-group:${AWS_AUDIT_LOG_GROUP_PREFIX}*`
	return [
		{ Effect: 'Allow', Action: '*', Resource: '*' },
		deny(
			['iam:CreateRole', 'iam:PutRolePolicy', 'iam:AttachRolePolicy', 'iam:DetachRolePolicy', 'iam:DeleteRolePolicy', 'iam:PutRolePermissionsBoundary'],
			['*'],
			{ StringNotEquals: { 'iam:PermissionsBoundary': ceilings } },
		),
		deny(['iam:DeleteRolePermissionsBoundary'], ['*']),
		// Outside `/fabrika/`, no role is written at all, ceiling or not; re-trusting and tagging take no boundary key.
		{
			Effect: 'Deny',
			Action: [
				'iam:CreateRole',
				'iam:PutRolePolicy',
				'iam:AttachRolePolicy',
				'iam:DetachRolePolicy',
				'iam:DeleteRolePolicy',
				'iam:PutRolePermissionsBoundary',
				'iam:UpdateAssumeRolePolicy',
				'iam:TagRole',
				'iam:UntagRole',
			],
			NotResource: [fabrikaRoles],
		},
		deny(['iam:CreatePolicyVersion', 'iam:DeletePolicyVersion', 'iam:SetDefaultPolicyVersion', 'iam:DeletePolicy'], ceilings),
		// Outside `/fabrika/`, no policy is made, given a version, or set back to an older one.
		{
			Effect: 'Deny',
			Action: ['iam:CreatePolicy', 'iam:CreatePolicyVersion', 'iam:SetDefaultPolicyVersion', 'iam:DeletePolicyVersion', 'iam:DeletePolicy'],
			NotResource: [`arn:aws:iam::${a}:policy/fabrika/*`],
		},
		deny(['iam:*'], [awsDeployerRoleArn(a), githubOidcProviderArn(a), awsBackupRoleArn(a)]),
		{ Effect: 'Deny', NotAction: ['cloudformation:Describe*', 'cloudformation:Get*', 'cloudformation:List*'], Resource: stacks },
		// What would undo the database's AWS Backup (`backup.ts`) without its stacks, on every vault of the account.
		deny(
			[
				'backup:DeleteBackupVaultLockConfiguration',
				'backup:PutBackupVaultLockConfiguration',
				'backup:DeleteBackupVault',
				'backup:PutBackupVaultAccessPolicy',
				'backup:DeleteBackupVaultAccessPolicy',
				'backup:DeleteRecoveryPoint',
				'backup:UpdateRecoveryPointLifecycle',
				'backup:DisassociateRecoveryPoint',
				'backup:UpdateBackupPlan',
				'backup:DeleteBackupPlan',
				'backup:DeleteBackupSelection',
				'backup:StopBackupJob',
				'backup:StopCopyJob',
				'backup:UpdateRegionSettings',
			],
			['*'],
		),
		deny(
			[
				'iam:CreateUser',
				'iam:CreateGroup',
				'iam:AddUserToGroup',
				'iam:AttachUserPolicy',
				'iam:PutUserPolicy',
				'iam:AttachGroupPolicy',
				'iam:PutGroupPolicy',
				'iam:PutUserPermissionsBoundary',
				'iam:DeleteUserPermissionsBoundary',
				'iam:CreateAccessKey',
				'iam:UpdateAccessKey',
				'iam:CreateLoginProfile',
				'iam:UpdateLoginProfile',
				'iam:CreateServiceSpecificCredential',
				'iam:UpdateServiceSpecificCredential',
				'iam:ResetServiceSpecificCredential',
				'iam:UploadSigningCertificate',
				'iam:UploadSSHPublicKey',
				'iam:DeactivateMFADevice',
			],
			['*'],
		),
		deny(
			[
				'iam:CreateOpenIDConnectProvider',
				'iam:DeleteOpenIDConnectProvider',
				'iam:UpdateOpenIDConnectProviderThumbprint',
				'iam:AddClientIDToOpenIDConnectProvider',
				'iam:RemoveClientIDFromOpenIDConnectProvider',
				'iam:CreateSAMLProvider',
				'iam:UpdateSAMLProvider',
				'iam:DeleteSAMLProvider',
				'rolesanywhere:*',
				'sso:*',
				'sso-directory:*',
				'identitystore:*',
				'cognito-identity:*',
			],
			['*'],
		),
		{ Effect: 'Deny', Action: ['iam:PassRole'], NotResource: [fabrikaRoles] },
		deny(['iam:PassRole'], ['*'], { StringNotEquals: { 'iam:PassedToService': [...AWS_PASSED_TO_SERVICES] } }),
		deny(['sts:AssumeRole'], ['*']),
		deny(
			[
				'logs:DeleteLogGroup',
				'logs:DeleteLogStream',
				'logs:PutRetentionPolicy',
				'logs:DeleteRetentionPolicy',
				'logs:AssociateKmsKey',
				'logs:DisassociateKmsKey',
				'logs:PutDataProtectionPolicy',
				'logs:DeleteDataProtectionPolicy',
			],
			[auditGroups],
		),
		// Only IAM writes the export: a line another role appended could carry a later `seq`, which IAM's read-back would
		// take as exported. So a new audit stream, or this one recreated, is applied with the operator's own credentials.
		deny(['logs:PutLogEvents', 'logs:CreateLogStream'], [auditGroups], { ArnNotEquals: { 'aws:PrincipalArn': awsIamTaskRoleArn(a) } }),
		// Every trail of the account, not the installation's alone: an installation without a trail of its own relies on the
		// account's. And every CloudTrail Lake event data store, the other record CloudTrail keeps.
		deny(
			[
				'cloudtrail:StopLogging',
				'cloudtrail:DeleteTrail',
				'cloudtrail:UpdateTrail',
				'cloudtrail:PutEventSelectors',
				'cloudtrail:PutInsightSelectors',
				'cloudtrail:DeleteEventDataStore',
				'cloudtrail:UpdateEventDataStore',
				'cloudtrail:StopEventDataStoreIngestion',
			],
			[`arn:aws:cloudtrail:*:${a}:trail/*`, `arn:aws:cloudtrail:*:${a}:eventdatastore/*`],
		),
		deny(
			[
				's3:DeleteBucket',
				's3:PutBucketPolicy',
				's3:DeleteBucketPolicy',
				's3:PutBucketObjectLockConfiguration',
				's3:PutBucketVersioning',
				's3:PutLifecycleConfiguration',
				's3:PutBucketAcl',
				's3:PutBucketOwnershipControls',
				's3:PutBucketPublicAccessBlock',
				's3:PutEncryptionConfiguration',
			],
			auditBuckets.map((bucket) => `arn:aws:s3:::${bucket}`),
		),
		deny(
			['s3:DeleteObject', 's3:DeleteObjectVersion', 's3:PutObjectRetention', 's3:PutObjectLegalHold', 's3:BypassGovernanceRetention'],
			auditBuckets.map((bucket) => `arn:aws:s3:::${bucket}/*`),
		),
		deny(
			[
				'account:*',
				'organizations:*',
				'iam:CreateAccountAlias',
				'iam:DeleteAccountAlias',
				'iam:UpdateAccountPasswordPolicy',
				'iam:DeleteAccountPasswordPolicy',
			],
			['*'],
		),
	]
}

export interface AwsCeilingsInput {
	readonly accountId: string
	readonly region: string
	/** The audit bucket's default retention under Object Lock, in days; null: no audit bucket (`awsAuditBucket`). */
	readonly auditBucketDays: number | null
	/**
	 * Whether the stack holds the installation's own CloudTrail trail and its bucket. Turned off on an installation that
	 * had them, CloudFormation deletes the trail and leaves the bucket with every file in it (`Retain`); turned on again,
	 * the stack would create that bucket anew and fail on the name, so the operator deletes the old one first.
	 */
	readonly cloudTrail: boolean
}

/**
 * The ceilings stack: the platform's ceiling and the applications', each a managed policy at the ARN every role names;
 * where the operator chose them, the installation's CloudTrail trail and its bucket, and the audit bucket under Object
 * Lock in compliance mode, which IAM exports to. Every bucket is kept when the stack goes.
 */
export function awsCeilingsStack(installation: AwsCeilingsInput): AwsStack {
	const { accountId, region, auditBucketDays, cloudTrail: ownTrail } = installation
	if (!AWS_ACCOUNT_ID_FORM.test(accountId) || !AWS_REGION_FORM.test(region)) throw new Error('aws: the ceilings take an account id and a region name')
	if (auditBucketDays !== null && !isAwsAuditBucketDays(auditBucketDays)) {
		throw new Error(`aws: the audit bucket keeps its objects 1 to ${AWS_MAX_AUDIT_BUCKET_DAYS} days`)
	}
	const trailBucket = awsTrailBucket(accountId)
	const trailArn = `arn:aws:cloudtrail:${region}:${accountId}:trail/${AWS_AUDIT_TRAIL}`
	const cloudTrail = { Service: 'cloudtrail.amazonaws.com' }
	const trail: Record<string, JsonValue> = {
		...awsPrivateBucketResources('TrailBucket', trailBucket, { VersioningConfiguration: { Status: 'Enabled' } }, [
			{
				Effect: 'Allow',
				Principal: cloudTrail,
				Action: 's3:GetBucketAcl',
				Resource: `arn:aws:s3:::${trailBucket}`,
				Condition: { StringEquals: { 'aws:SourceArn': trailArn } },
			},
			{
				Effect: 'Allow',
				Principal: cloudTrail,
				Action: 's3:PutObject',
				Resource: `arn:aws:s3:::${trailBucket}/AWSLogs/${accountId}/*`,
				Condition: { StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control', 'aws:SourceArn': trailArn } },
			},
		]),
		// Every management event of every region, each hour's files signed in a digest, so a changed or removed log
		// file is detected (`aws cloudtrail validate-logs`).
		Trail: {
			Type: 'AWS::CloudTrail::Trail',
			DependsOn: ['TrailBucketPolicy'],
			Properties: {
				TrailName: AWS_AUDIT_TRAIL,
				S3BucketName: { Ref: 'TrailBucket' },
				IsLogging: true,
				IsMultiRegionTrail: true,
				IncludeGlobalServiceEvents: true,
				EnableLogFileValidation: true,
			},
		},
	}
	return {
		stackName: AWS_CEILINGS_STACK,
		template: {
			AWSTemplateFormatVersion: '2010-09-09',
			Description: "fabrika: the installation's ceilings and audit trail, changed with the operator's own credentials alone",
			Resources: {
				PlatformBoundary: {
					Type: 'AWS::IAM::ManagedPolicy',
					Properties: {
						ManagedPolicyName: AWS_PLATFORM_BOUNDARY,
						Path: AWS_PLATFORM_PATH,
						Description: "fabrika: the ceiling of every platform role and of the sidecar workflow's",
						PolicyDocument: { Version: '2012-10-17', Statement: awsPlatformBoundaryStatements(accountId) },
					},
				},
				AppsBoundary: {
					Type: 'AWS::IAM::ManagedPolicy',
					Properties: {
						ManagedPolicyName: 'fabrika-apps-boundary',
						Path: '/fabrika/',
						Description: "fabrika: the ceiling of every role Control's stacks create",
						PolicyDocument: { Version: '2012-10-17', Statement: [...awsAppsBoundaryStatements(installation)] },
					},
				},
				...(ownTrail ? trail : {}),
				...(auditBucketDays === null ? {} : awsPrivateBucketResources('AuditBucket', awsAuditBucket(accountId), {
					// Compliance mode: no version of an object is deleted or changed before its days end, by anyone, the
					// account's root included.
					ObjectLockEnabled: true,
					ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled', Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Days: auditBucketDays } } },
					VersioningConfiguration: { Status: 'Enabled' },
				}, [
					// IAM alone writes: an object another principal planted could carry a later `seq`, which IAM's read-back
					// would take as exported, or a newer version that hides the one IAM wrote. The boundary keeps the platform's
					// roles from changing this policy.
					{
						Effect: 'Deny',
						Principal: '*',
						Action: 's3:PutObject',
						Resource: `arn:aws:s3:::${awsAuditBucket(accountId)}/*`,
						Condition: { ArnNotEquals: { 'aws:PrincipalArn': awsIamTaskRoleArn(accountId) } },
					},
				])),
			},
		},
		tags: { 'fabrika:platform': 'ceilings' },
	}
}
