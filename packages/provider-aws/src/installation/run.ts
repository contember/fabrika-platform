// `fabrika platform install --provider=aws` and `upgrade` (the AWS idea's checklist, step 11, the commands' step): the
// one run of `apply.ts`, with the operator's own credentials, its images (`images-build.ts`) and its parameters
// (`parameters.ts`) from the release and the installation's choices.
//
// - **The account the credentials belong to is the one named**, checked first (STS `GetCallerIdentity`): credentials
//   of another account exported by mistake stop the run before it reads or writes anything there.
// - **Install or upgrade, never mistaken for each other.** The services' stack is the last thing a run applies, so it
//   tells them apart: `install` refuses an account whose services' stack exists (a second install would be a second
//   bring-up over the operator's choices), and resumes one that stopped before it; `upgrade` refuses one that has
//   none. An install that stopped once its services' stack was created is finished by `upgrade`, which the refusal
//   says.
// - **The installation's choices from its record** (`record.ts`): an install writes them before its first stack and
//   is resumed against them; an upgrade takes every choice the operator leaves out from it. A changed network range,
//   host or environment name is refused; a changed certificate or MCP authoring is named before the one question.
// - **The certificates first** (`certificates.ts`): each exactly its host's, in the account and region, and issued. An
//   install finds or, after a question of its own, requests the ones not named, and stops, printing the DNS records,
//   until every one is issued; an upgrade requests none and refuses one not issued.
// - **The account's ECS service-linked role** (`../aws/iam.ts`) is ensured after the confirmation and before any
//   stack, on install and upgrade alike: ECS places every service's tasks with it, and no stack may own it.
// - **One confirmation**, before any stack or parameter is written; `--yes` answers it for a run nobody watches.
// - **The database's availability and backups, the task count and the buckets' versioning** are the stacks' own
//   (`database.ts`, `services.ts`, `runtime.ts`): every run applies them, so an upgrade that names a new value changes
//   it, and one that names none renders the same templates as the run before.
// - **AWS Backup** (`backup.ts`), when chosen: its two stacks, the copy region's through CloudFormation in that region.
//   What an upgrade may not undo, and whether a compliance-mode lock is new, is read from the backup stack the account
//   holds, never from the record alone. A new compliance-mode lock takes a confirmation of its own, which says that
//   nobody can lift it once its grace period ends.
// - **The log retention on Control's groups** (`log-retention.ts`): once the stacks are applied, every application
//   environment's and namespace proxy's log group takes the installation's retention, on install and upgrade alike.
// - **The operator's credentials** from the standard variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
//   `AWS_SESSION_TOKEN`), as `aws configure export-credentials --format env` prints them; never logged.
//
// UNVERIFIED: the whole run against an account; the live check (step 13) is its first.

import type { Confirmations } from '@fabrika/installation-init'
import type { SchemaReconciler } from '@fabrika/provider-contract'
import { z } from 'zod'
import { ACM, type AcmPlatformCertificates, acmPlatformCertificates } from '../aws/acm'
import { type CloudFormationClient, cloudFormationClient } from '../aws/cloudformation'
import { codeBuildClient } from '../aws/codebuild'
import { ecrClient } from '../aws/ecr'
import { ecsPlatformTasks } from '../aws/ecs'
import {
	AWS_IAM_ORIGIN,
	AWS_IAM_SIGNING_REGION,
	ECS_SERVICE_LINKED_ROLE,
	type IamGithubIdentity,
	iamGithubIdentity,
	type IamServiceLinkedRoles,
	iamServiceLinkedRoles,
} from '../aws/iam'
import { CODEBUILD, ECR, ECS, LOGS, SSM } from '../aws/json'
import { type LogsClient, logsClient } from '../aws/logs'
import { CLOUDFORMATION, RDS } from '../aws/query'
import { type RdsInstances, rdsInstances } from '../aws/rds'
import { s3BucketOrigin, s3PartWriter } from '../aws/s3'
import { type SsmPlatformSecrets, ssmPlatformSecrets } from '../aws/ssm'
import { STS, type StsClient, stsClient } from '../aws/sts'
import { type AwsClientOptions, type AwsCredentialSource, awsServiceOrigin } from '../aws/transport'
import { readStackOutputs } from '../stack'
import { awsSourcesBucket } from './access'
import { AwsIamUnreachableError, awsProvisioningKey, awsSchemaReconciler, registerAwsPlatformApps } from './admin'
import { applyAwsPlatform, type AwsPlatformApplied, type AwsPlatformApplyInput, type AwsPlatformPlan } from './apply'
import { AWS_BACKUP_COMPLIANCE_GRACE_DAYS, AWS_BACKUP_STACK } from './backup'
import { AWS_BALANCERS_STACK, awsInstallationHosts, awsPlatformHostsTarget } from './balancers'
import { AWS_AUDIT_TRAIL, AWS_CEILINGS_STACK } from './ceilings'
import {
	awsCertificatesIssued,
	type AwsCertificateSlot,
	type AwsCertificatesWhere,
	awsPlanCertificates,
	type AwsSlotCertificate,
	checkedAwsCertificates,
	everyAwsCertificate,
	requestAwsCertificates,
	settleAwsCertificates,
} from './certificates'
import { AWS_DATABASE_STACK } from './database'
import { type AwsImagesBuildRun, buildAwsPlatformImages } from './images-build'
import { convergeAwsLogRetention } from './log-retention'
import { AWS_NETWORK_STACKS, type AwsNetworkSide } from './network'
import {
	AWS_BACKUP_DETAIL_KEYS,
	AWS_CHOICE_KEYS,
	awsChoiceFlag,
	awsChoicesFrom,
	type AwsCommonOptions,
	awsInstallChoices,
	type AwsInstallOptions,
	type AwsUpgradeOptions,
} from './options'
import { writeAwsParameters } from './parameters'
import { awsPlatformManifest } from './platform-manifest'
import {
	AWS_INSTALLATION_RECORD,
	awsChoiceChanges,
	type AwsInstallationChoices,
	encodeAwsInstallationRecord,
	parseAwsInstallationRecord,
} from './record'
import { AWS_RUNTIME_STACK, awsPlatformParameters } from './runtime'
import { AWS_SERVICES_STACK } from './services'

/** The operator's credentials from the environment, read per call; refused, by name, when a key is missing. */
export function environmentCredentials(env: Readonly<Record<string, string | undefined>>): AwsCredentialSource {
	return {
		current: async () => {
			const accessKeyId = env['AWS_ACCESS_KEY_ID']?.trim() ?? ''
			const secretAccessKey = env['AWS_SECRET_ACCESS_KEY']?.trim() ?? ''
			const sessionToken = env['AWS_SESSION_TOKEN']?.trim() ?? ''
			if (accessKeyId === '' || secretAccessKey === '') {
				throw new Error("aws: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required: the operator's own credentials")
			}
			return sessionToken === '' ? { accessKeyId, secretAccessKey } : { accessKeyId, secretAccessKey, sessionToken }
		},
	}
}

/** The clients a run makes its calls with. */
export interface AwsPlatformClients {
	readonly sts: Pick<StsClient, 'callerAccount'>
	readonly acm: Pick<AcmPlatformCertificates, 'describeCertificate' | 'findCertificates' | 'requestCertificate'>
	readonly iam: IamServiceLinkedRoles
	/** GitHub's OIDC provider, which `init` ensures for the deployer. */
	readonly githubIdentity: IamGithubIdentity
	readonly cloudFormation: AwsPlatformApplyInput['cloudFormation']
	/** CloudFormation in another region: AWS Backup's copy region. */
	readonly cloudFormationIn: AwsPlatformApplyInput['cloudFormationIn']
	readonly tasks: AwsPlatformApplyInput['tasks']
	readonly secrets: SsmPlatformSecrets
	readonly codeBuild: AwsImagesBuildRun['codeBuild']
	readonly ecr: AwsImagesBuildRun['ecr']
	readonly manifestWriter: AwsImagesBuildRun['manifestWriter']
	/** The log groups Control's stacks made, set to the installation's retention (`log-retention.ts`). */
	readonly logs: Pick<LogsClient, 'listLogGroups' | 'setRetention'>
}

/** Each client over the operator's credentials, at its service's endpoint in the installation's region. */
export function awsPlatformClients(where: Pick<AwsCommonOptions, 'accountId' | 'region'>, credentials: AwsCredentialSource): AwsPlatformClients {
	const { region } = where
	const options = (service: { readonly service: string }): AwsClientOptions => ({ origin: awsServiceOrigin(service, region), region, credentials })
	const bucket = awsSourcesBucket(where.accountId)
	return {
		sts: stsClient(options(STS)),
		acm: acmPlatformCertificates(options(ACM)),
		// IAM is global: one endpoint, signed for its own region whatever the installation's.
		iam: iamServiceLinkedRoles({ origin: AWS_IAM_ORIGIN, region: AWS_IAM_SIGNING_REGION, credentials }),
		githubIdentity: iamGithubIdentity({ origin: AWS_IAM_ORIGIN, region: AWS_IAM_SIGNING_REGION, credentials }),
		cloudFormation: cloudFormationClient(options(CLOUDFORMATION)),
		cloudFormationIn: (other) => cloudFormationClient({ origin: awsServiceOrigin(CLOUDFORMATION, other), region: other, credentials }),
		tasks: ecsPlatformTasks(options(ECS)),
		secrets: ssmPlatformSecrets(options(SSM)),
		codeBuild: codeBuildClient(options(CODEBUILD)),
		ecr: ecrClient(options(ECR)),
		manifestWriter: (key) =>
			s3PartWriter({ origin: s3BucketOrigin(bucket, region), region, credentials }, { bucket, region, accountId: where.accountId, key }),
		logs: logsClient(options(LOGS)),
	}
}

/** `platform restore`'s own clients over the operator's credentials, in the installation's region. */
export function awsRestoreClients(
	where: Pick<AwsCommonOptions, 'region'>,
	credentials: AwsCredentialSource,
): { readonly cloudFormation: CloudFormationClient; readonly rds: RdsInstances } {
	const options = (service: { readonly service: string }): AwsClientOptions => ({
		origin: awsServiceOrigin(service, where.region),
		region: where.region,
		credentials,
	})
	return { cloudFormation: cloudFormationClient(options(CLOUDFORMATION)), rds: rdsInstances(options(RDS)) }
}

interface AwsPlatformRunShared {
	readonly clients: AwsPlatformClients
	readonly confirmations: Confirmations
	readonly signal: AbortSignal
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
	readonly log: (line: string) => void
	/** The run itself; `applyAwsPlatform` but in a test. */
	readonly apply?: (input: AwsPlatformApplyInput) => Promise<AwsPlatformApplied>
	/** IAM's provisioning surface; `@fabrika/auth`'s but in a test. */
	readonly reconcile?: SchemaReconciler
}

export type AwsPlatformRunInput =
	| (AwsPlatformRunShared & { readonly kind: 'install'; readonly options: AwsInstallOptions })
	| (AwsPlatformRunShared & { readonly kind: 'upgrade'; readonly options: AwsUpgradeOptions })

/** The installation's record, `null` when the account holds none. */
async function readRecord(secrets: Pick<SsmPlatformSecrets, 'readSecret'>, signal: AbortSignal): Promise<AwsInstallationChoices | null> {
	const text = await secrets.readSecret(AWS_INSTALLATION_RECORD, signal)
	return text === null ? null : parseAwsInstallationRecord(text)
}

/** Where the last run wrote the hosts and the environment's name, which a lost record's write-back is compared against. */
const HELD_HOSTS_PARAMETER = `${awsPlatformParameters('control')}FABRIKA_AWS_INSTALLATION_HOSTS`
const HELD_ENVIRONMENT_PARAMETER = `${awsPlatformParameters('iam')}ENVIRONMENT`
/** Where the last run wrote the retentions; the audit one only when the installation keeps its events for a time. */
const HELD_AUTH_LOG_PARAMETER = `${awsPlatformParameters('iam')}FABRIKA_IAM_AUTH_LOG_RETENTION_DAYS`
const HELD_AUDIT_PARAMETER = `${awsPlatformParameters('iam')}FABRIKA_IAM_AUDIT_RETENTION_DAYS`
const HELD_LOG_RETENTION_PARAMETER = `${awsPlatformParameters('control')}FABRIKA_AWS_LOG_RETENTION_DAYS`

/** The parts of the templates the last run applied that hold the choices no parameter records. */
const HELD_TEMPLATES = {
	database: z.object({
		Resources: z.object({
			Database: z.object({
				Properties: z.object({ MultiAZ: z.boolean(), BackupRetentionPeriod: z.number(), AutomaticBackupReplicationRegion: z.string().optional() }),
			}),
		}),
	}),
	runtime: z.object({
		Resources: z.object({
			OperationsBucket: z.object({
				Properties: z.object({ VersioningConfiguration: z.object({ Status: z.enum(['Enabled', 'Suspended']) }).optional() }),
			}),
		}),
	}),
	services: z.object({ Resources: z.object({ IamService: z.object({ Properties: z.object({ DesiredCount: z.number() }) }) }) }),
	backup: z.object({
		Resources: z.object({
			Vault: z.object({
				Properties: z.object({ LockConfiguration: z.object({ MinRetentionDays: z.number(), ChangeableForDays: z.number().optional() }) }),
			}),
			Plan: z.object({
				Properties: z.object({
					BackupPlan: z.object({
						BackupPlanRule: z.array(z.object({ CopyActions: z.array(z.object({ DestinationBackupVaultArn: z.string() })).length(1) })).length(1),
					}),
				}),
			}),
		}),
	}),
	// A ceilings template an earlier release applied has no audit bucket, and always the trail.
	ceilings: z.object({
		Resources: z.object({
			AuditBucket: z.object({
				Properties: z.object({ ObjectLockConfiguration: z.object({ Rule: z.object({ DefaultRetention: z.object({ Days: z.number() }) }) }) }),
			}).optional(),
			Trail: z.object({ Type: z.literal('AWS::CloudTrail::Trail') }).optional(),
		}),
	}),
	// The platform's own balancer, the shared one's target group, or both (`balancers.ts`).
	balancers: z.object({
		Resources: z.object({
			PlatformBalancer: z.object({ Type: z.literal('AWS::ElasticLoadBalancingV2::LoadBalancer') }).optional(),
			SharedProxyTargetGroup: z.object({ Type: z.literal('AWS::ElasticLoadBalancingV2::TargetGroup') }).optional(),
		}),
	}),
}

/** The template `stack` was last applied with, read through `schema`, or an error naming the stack. */
async function heldTemplate<T>(
	cloudFormation: AwsPlatformClients['cloudFormation'],
	stack: string,
	schema: z.ZodType<T>,
	signal: AbortSignal,
): Promise<T> {
	const body = await cloudFormation.getTemplate(stack, signal)
	let parsed: unknown
	try {
		parsed = JSON.parse(body)
	} catch {
		parsed = null
	}
	const read = schema.safeParse(parsed)
	if (!read.success) throw new Error(`aws: the template of ${stack} is not one this release reads, so what it holds cannot be checked`)
	return read.data
}

/** The database's settings, the task count and the buckets' versioning, as the stacks the last run applied hold them. */
async function heldStackChoices(
	clients: AwsPlatformClients,
	signal: AbortSignal,
): Promise<
	Pick<AwsPlatformPlan, 'database' | 'platformTasks' | 'bucketVersioning' | 'backup' | 'auditBucketDays' | 'cloudTrail' | 'platformBalancer'>
> {
	const database = (await heldTemplate(clients.cloudFormation, AWS_DATABASE_STACK, HELD_TEMPLATES.database, signal)).Resources.Database.Properties
	const bucket = (await heldTemplate(clients.cloudFormation, AWS_RUNTIME_STACK, HELD_TEMPLATES.runtime, signal)).Resources.OperationsBucket.Properties
	const services = (await heldTemplate(clients.cloudFormation, AWS_SERVICES_STACK, HELD_TEMPLATES.services, signal)).Resources.IamService.Properties
	const status = bucket.VersioningConfiguration?.Status
	const ceilings = (await heldTemplate(clients.cloudFormation, AWS_CEILINGS_STACK, HELD_TEMPLATES.ceilings, signal)).Resources
	const audit = ceilings.AuditBucket
	const balancers = (await heldTemplate(clients.cloudFormation, AWS_BALANCERS_STACK, HELD_TEMPLATES.balancers, signal)).Resources
	const own = balancers.PlatformBalancer !== undefined
	return {
		platformBalancer: own && balancers.SharedProxyTargetGroup !== undefined ? 'both' : own ? 'own' : 'shared',
		backup: await heldBackup(clients, signal),
		database: {
			multiAz: database.MultiAZ,
			backupDays: database.BackupRetentionPeriod,
			backupCopyRegion: database.AutomaticBackupReplicationRegion ?? null,
		},
		platformTasks: services.DesiredCount,
		bucketVersioning: status === undefined ? 'off' : status === 'Enabled' ? 'on' : 'suspended',
		auditBucketDays: audit?.Properties.ObjectLockConfiguration.Rule.DefaultRetention.Days ?? null,
		cloudTrail: ceilings.Trail !== undefined,
	}
}

/** AWS Backup as the backup stack the last run applied holds it; `null` when the installation has none. */
async function heldBackup(clients: AwsPlatformClients, signal: AbortSignal): Promise<AwsPlatformPlan['backup']> {
	if ((await clients.cloudFormation.findStack(AWS_BACKUP_STACK, signal)) === null) return null
	const { Vault, Plan } = (await heldTemplate(clients.cloudFormation, AWS_BACKUP_STACK, HELD_TEMPLATES.backup, signal)).Resources
	const copy = Plan.Properties.BackupPlan.BackupPlanRule[0]?.CopyActions[0]?.DestinationBackupVaultArn ?? ''
	const lock = Vault.Properties.LockConfiguration
	return {
		lock: lock.ChangeableForDays === undefined ? 'governance' : 'compliance',
		days: lock.MinRetentionDays,
		// `arn:aws:backup:<region>:<account>:backup-vault:<name>`
		copyRegion: copy.split(':')[3] ?? '',
	}
}

/**
 * An upgrade's choices when the record is gone: every one named, none defaulted (MCP authoring too), and each one the
 * record refuses to change compared against what the installation holds: the two ranges against the network stacks,
 * the hosts, the environment's name and the retentions against the parameters the last run wrote, the database's
 * settings, the task count and the buckets' versioning against the templates it applied. A lost record is never written back
 * with a value the installation does not have, which every later upgrade would then refuse to correct.
 */
async function rebuiltChoices(input: AwsPlatformRunInput & { readonly kind: 'upgrade' }): Promise<AwsInstallationChoices> {
	const { options, clients, signal } = input
	const named = input.options.named
	// With AWS Backup named off, nothing more of it is named.
	const unnamed = named.awsBackup === 'off' ? AWS_BACKUP_DETAIL_KEYS : []
	const missing = AWS_CHOICE_KEYS.filter((key) => named[key] === undefined && !unnamed.includes(key))
	if (missing.length > 0) {
		throw new Error(
			`aws: the installation in account ${options.accountId}, ${options.region} has no record at ${AWS_INSTALLATION_RECORD}; restore it from the keys' backup, or name every choice to write it back (missing: ${
				missing.map(awsChoiceFlag).join(', ')
			})`,
		)
	}
	const choices = awsChoicesFrom(options, named)
	for (const side of ['apps', 'platform'] satisfies AwsNetworkSide[]) {
		const outputs = await readStackOutputs(clients.cloudFormation, AWS_NETWORK_STACKS[side], signal)
		const held = outputs?.['VpcCidr']
		if (held !== choices.plan.vpcCidrs[side]) {
			throw new Error(`aws: the ${side} network holds ${held ?? 'no range'}, not the ${choices.plan.vpcCidrs[side]} named; name the range it holds`)
		}
	}
	const held = [
		{
			what: "the hosts (IAM, Control, Operations, the applications' default)",
			parameter: HELD_HOSTS_PARAMETER,
			named: awsInstallationHosts(choices.plan),
		},
		{ what: "the environment's name", parameter: HELD_ENVIRONMENT_PARAMETER, named: choices.environment },
	]
	for (const { what, parameter, named: value } of held) {
		const holds = await clients.secrets.readSecret(parameter, signal)
		if (holds === null) throw new Error(`aws: ${parameter} is missing, so ${what} cannot be checked; restore the record from the keys' backup`)
		if (holds !== value) throw new Error(`aws: the installation holds ${holds} as ${what} (${parameter}), not the ${value} named; name what it holds`)
	}
	// A retention named by mistake would delete what the installation keeps. A parameter an earlier release never wrote
	// holds the value that release ran with.
	const { authLogDays, auditDays } = choices.iamRetention
	const retentions = [
		{ what: "IAM's sign-in log retention", parameter: HELD_AUTH_LOG_PARAMETER, named: String(authLogDays), absent: '30' },
		{ what: "IAM's audit retention", parameter: HELD_AUDIT_PARAMETER, named: auditDays === null ? 'forever' : String(auditDays), absent: 'forever' },
		{ what: "the log groups' retention", parameter: HELD_LOG_RETENTION_PARAMETER, named: String(choices.plan.logRetentionDays), absent: '30' },
	]
	for (const { what, parameter, named: value, absent } of retentions) {
		const holds = (await clients.secrets.readSecret(parameter, signal)) ?? absent
		if (holds !== value) throw new Error(`aws: the installation holds ${holds} as ${what} (${parameter}), not the ${value} named; name what it holds`)
	}
	// Fewer backup days or no copy region named by mistake would delete backups; the others are checked alike.
	const stacks = await heldStackChoices(clients, signal)
	const versioning = (state: AwsPlatformPlan['bucketVersioning']) => (state === 'on' ? 'on' : 'off')
	const settings = [
		{ what: "the database's Multi-AZ standby", holds: stacks.database.multiAz ? 'on' : 'off', value: choices.plan.database.multiAz ? 'on' : 'off' },
		{ what: "the database's backup days", holds: String(stacks.database.backupDays), value: String(choices.plan.database.backupDays) },
		{
			what: "the database's backup copy region",
			holds: stacks.database.backupCopyRegion ?? 'none',
			value: choices.plan.database.backupCopyRegion ?? 'none',
		},
		{ what: "the platform's task count", holds: String(stacks.platformTasks), value: String(choices.plan.platformTasks) },
		{ what: "the buckets' versioning", holds: versioning(stacks.bucketVersioning), value: versioning(choices.plan.bucketVersioning) },
		{ what: 'AWS Backup', holds: backupText(stacks.backup), value: backupText(choices.plan.backup) },
		{
			what: 'the audit bucket',
			holds: stacks.auditBucketDays === null ? 'off' : String(stacks.auditBucketDays),
			value: choices.plan.auditBucketDays === null ? 'off' : String(choices.plan.auditBucketDays),
		},
		{ what: "the installation's own CloudTrail trail", holds: stacks.cloudTrail ? 'on' : 'off', value: choices.plan.cloudTrail ? 'on' : 'off' },
		{ what: "the platform's balancer", holds: stacks.platformBalancer, value: choices.plan.platformBalancer },
	]
	for (const { what, holds, value } of settings) {
		if (holds !== value) {
			throw new Error(`aws: the installation holds ${holds} as ${what} (its stacks' templates), not the ${value} named; name what it holds`)
		}
	}
	// A bucket versioned once and turned off is suspended, which `off` names too.
	return { ...choices, plan: { ...choices.plan, bucketVersioning: stacks.bucketVersioning } }
}

/** AWS Backup in words, as a lost record's checks compare it and the run names it. */
function backupText(backup: AwsPlatformPlan['backup']): string {
	return backup === null ? 'off' : `a ${backup.lock}-mode lock of ${backup.days} days, copied to ${backup.copyRegion}`
}

/** Each slot's certificate ARN. */
function certificateArns(certificates: readonly AwsSlotCertificate[]): Record<AwsCertificateSlot, string> {
	const arns: Partial<Record<AwsCertificateSlot, string>> = {}
	for (const { slot, certificate } of certificates) arns[slot] = certificate.arn
	const { iam, control, operations, apps } = arns
	if (iam === undefined || control === undefined || operations === undefined || apps === undefined) {
		throw new Error('aws: a certificate of the installation was not settled')
	}
	return { iam, control, operations, apps }
}

/**
 * An install's certificates, each issued, or `null` once the run has said what is still missing: the record's or the
 * named ones, else one the account holds for exactly the host (issued first, then the newest), else one requested
 * after its own question.
 * Nothing waits for a DNS record: the run stops, and run again, it finds the same certificates.
 */
async function installCertificates(
	input: AwsPlatformRunInput & { readonly kind: 'install' },
	held: AwsInstallationChoices | null,
	acm: AwsCertificatesWhere,
): Promise<Record<AwsCertificateSlot, string> | null> {
	const { options, log } = input
	if (held !== null) {
		// A resumed install with another host, range or environment is refused for that, before any certificate is read
		// against a host the installation does not have.
		const refused = awsChoiceChanges(held, awsInstallChoices(options, awsPlanCertificates(held.plan))).refused
		if (refused.length > 0) throw resumedWithOtherChoices(refused)
	}
	// A resumed install takes the record's certificate wherever it names none: never a new one.
	const chosen = held === null ? options.certificates : { ...awsPlanCertificates(held.plan), ...options.certificates }
	const settled = await settleAwsCertificates(acm, options.hosts, chosen)
	let certificates = everyAwsCertificate(settled)
	if (certificates === null) {
		const missing = settled.filter((entry) => entry.certificate === null)
		log(`aws: the account holds no certificate for exactly ${missing.map((entry) => entry.host).join(', ')}`)
		const agreed = await input.confirmations.confirm('Request a public certificate, validated by DNS, for each of these hosts?')
		if (!agreed) {
			log('aws: nothing was changed; name a certificate for each host instead')
			return null
		}
		certificates = await requestAwsCertificates({ ...acm, sleep: input.sleep, log }, settled)
	}
	if (awsCertificatesIssued(certificates, log)) return certificateArns(certificates)
	log('aws: add each record above in the zone of its host, and keep it there: ACM renews the certificate with it. Run this')
	log('aws: install again once ACM has issued every certificate; it finds them and goes on')
	return null
}

/** A resumed install's refusal, naming each choice that differs from the record. */
function resumedWithOtherChoices(refused: readonly string[]): Error {
	return new Error(`aws: an install that stopped part way is resumed with its own choices, and these differ: ${refused.join('; ')}`)
}

/** The choices this run applies, refused where they would change what may not change; the changes it names. */
async function settledChoices(
	input: AwsPlatformRunInput,
	held: AwsInstallationChoices | null,
	certificates: Readonly<Record<AwsCertificateSlot, string>> | null,
	appliedBackup: AwsPlatformPlan['backup'],
): Promise<{ readonly choices: AwsInstallationChoices; readonly named: readonly string[] }> {
	const { options } = input
	if (input.kind === 'install') {
		if (certificates === null) throw new Error("aws: an install's certificates are settled before its choices")
		const choices = awsInstallChoices(input.options, certificates)
		if (held === null) return { choices, named: [] }
		const changes = awsChoiceChanges(held, choices)
		if (changes.refused.length > 0) throw resumedWithOtherChoices(changes.refused)
		return { choices, named: changes.named }
	}
	if (held === null) return { choices: await rebuiltChoices(input), named: [`the installation record, written back from the choices named`] }
	const choices = awsChoicesFrom(options, input.options.named, held, appliedBackup)
	const changes = awsChoiceChanges(held, choices)
	if (changes.refused.length > 0) {
		throw new Error(`aws: an upgrade does not change ${changes.refused.join('; ')}; leave those flags out to keep the installation's own`)
	}
	return { choices, named: changes.named }
}

/** Installs or upgrades the platform: refuses the wrong account and the wrong command, asks once, then runs every stack. */
export async function runAwsPlatform(input: AwsPlatformRunInput): Promise<AwsPlatformApplied | null> {
	const { kind, options, clients, signal, log } = input
	const where = `account ${options.accountId}, ${options.region}`
	const caller = await clients.sts.callerAccount(signal)
	if (caller !== options.accountId) {
		throw new Error(`aws: the credentials in the environment are account ${caller}'s, not account ${options.accountId}'s; export the named account's`)
	}
	const exists = (await clients.cloudFormation.findStack(AWS_SERVICES_STACK, signal)) !== null
	if (kind === 'install' && exists) {
		throw new Error(
			`aws: ${where} already holds an installation; \`platform upgrade\` moves it to a release, and finishes an install that stopped once its services were created`,
		)
	}
	if (kind === 'upgrade' && !exists) throw new Error(`aws: ${where} holds no installation yet; \`platform install\` makes one`)
	const held = await readRecord(clients.secrets, signal)
	const acm: AwsCertificatesWhere = { accountId: options.accountId, region: options.region, acm: clients.acm, signal }
	let installed: Record<AwsCertificateSlot, string> | null = null
	if (input.kind === 'install') {
		installed = await installCertificates(input, held, acm)
		if (installed === null) return null
	}
	// What the account's backup stack holds, not the record: a run may have stopped before applying it.
	const appliedBackup = await heldBackup(clients, signal)
	const { choices, named } = await settledChoices(input, held, installed, appliedBackup)
	const { plan } = choices
	if (input.kind === 'upgrade') {
		// An upgrade requests nothing and waits for nothing: each certificate is the record's or the one named, issued.
		if (!awsCertificatesIssued(await checkedAwsCertificates(acm, plan), log)) {
			throw new Error('aws: an upgrade takes issued certificates alone; add the record above, and run it again once ACM has issued it')
		}
	}
	const bringUp = input.kind === 'install' ? input.options.bringUp : undefined
	const manifest = awsPlatformManifest(plan, { mcp: choices.mcpAuthoring })
	log(`aws: ${kind === 'install' ? 'installing' : 'upgrading'} the platform in ${where}`)
	log(`aws: release ${options.release.repository} ${options.release.commitSha}`)
	log(`aws: hosts ${plan.hosts.iam}, ${plan.hosts.control}, ${plan.hosts.operations}; applications' default ${plan.appsDefault.host}`)
	log(`aws: networks ${plan.vpcCidrs.apps} (applications) and ${plan.vpcCidrs.platform} (platform); environment ${choices.environment}`)
	const { authLogDays, auditDays } = choices.iamRetention
	log(
		`aws: IAM keeps sign-ins ${authLogDays} days and audit events ${
			auditDays === null ? 'forever' : `${auditDays} days`
		}; log groups keep events ${plan.logRetentionDays} days`,
	)
	const { multiAz, backupDays, backupCopyRegion } = plan.database
	log(
		`aws: the database runs ${multiAz ? 'with a standby in a second zone' : 'in one zone'} and keeps backups ${backupDays} days${
			backupCopyRegion === null ? '' : `, copied to ${backupCopyRegion}`
		}; ${plan.platformTasks} task(s) per service; buckets ${
			plan.bucketVersioning === 'on' ? 'versioned' : plan.bucketVersioning === 'suspended' ? 'with versioning suspended' : 'unversioned'
		}`,
	)
	log(`aws: AWS Backup ${plan.backup === null ? 'off' : `on: daily, in vaults with ${backupText(plan.backup)}`}`)
	log(
		plan.auditBucketDays === null
			? 'aws: IAM exports its audit records to the log group /fabrika/audit/iam'
			: `aws: IAM exports its audit records to the audit bucket, which keeps each object ${plan.auditBucketDays} days under Object Lock`,
	)
	log(
		plan.cloudTrail
			? `aws: the installation's own CloudTrail trail ${AWS_AUDIT_TRAIL} records every management event of the account`
			: `aws: no CloudTrail trail of the installation's own: the account's trail, or CloudTrail's 90 days of event history, records the account's management events (--cloudtrail=on adds one)`,
	)
	for (const change of named) log(`aws: changing ${change}`)
	if (plan.backup?.lock === 'compliance' && appliedBackup?.lock !== 'compliance') {
		log(
			`aws: WARNING: a compliance-mode Vault Lock. ${AWS_BACKUP_COMPLIANCE_GRACE_DAYS} days after it is set, nobody (no administrator, not the account's root user, not AWS)`,
		)
		log(
			`aws: can lift it, delete a backup before its ${plan.backup.days} days end, shorten those days, or delete either vault while it holds a backup;`,
		)
		log('aws: every backup is paid for until its days end, and an erasure request cannot reach the backups before then')
		const locked = await input.confirmations.confirm('Lock the backup vaults in compliance mode, for good once the grace period ends?')
		if (!locked) {
			log('aws: nothing was changed')
			return null
		}
	}
	const agreed = await input.confirmations.confirm(
		kind === 'install'
			? 'Create the networks, balancers, database, images and services of a new installation in this account?'
			: 'Apply this release to the installation: its images, database setup, parameters and services?',
	)
	if (!agreed) {
		log('aws: nothing was changed')
		return null
	}
	const recordText = encodeAwsInstallationRecord(choices)
	if (held === null || encodeAwsInstallationRecord(held) !== recordText) await clients.secrets.putSecret(AWS_INSTALLATION_RECORD, recordText, signal)
	// Before any service: ECS places every service's tasks with it, Control's included, and no stack may own it.
	const role = await clients.iam.ensureEcsServiceLinkedRole(signal)
	log(
		role === 'created'
			? `aws: created the account's ECS service-linked role (${ECS_SERVICE_LINKED_ROLE})`
			: `aws: the account's ECS service-linked role (${ECS_SERVICE_LINKED_ROLE}) exists`,
	)
	const apply = input.apply ?? applyAwsPlatform
	const applied = await apply({
		plan,
		cloudFormation: clients.cloudFormation,
		cloudFormationIn: clients.cloudFormationIn,
		tasks: clients.tasks,
		secrets: clients.secrets,
		images: (state) =>
			buildAwsPlatformImages({
				state,
				release: options.release,
				manifest,
				codeBuild: clients.codeBuild,
				ecr: clients.ecr,
				manifestWriter: clients.manifestWriter,
				signal,
				sleep: input.sleep,
				log,
			}),
		parameters: (state) =>
			writeAwsParameters({
				state,
				environment: choices.environment,
				...(bringUp === undefined ? {} : { bringUp }),
				iamRetention: choices.iamRetention,
				manifest: manifest.deployed,
				release: options.release,
				baseImage: options.baseImage,
				secrets: clients.secrets,
				signal,
				log,
			}),
		signal,
		sleep: input.sleep,
		log,
	})
	await convergeAwsLogRetention({ logs: clients.logs, retentionDays: plan.logRetentionDays, signal, log })
	if (kind === 'upgrade') {
		// A release may change the console's vocabulary or IAM's: registered once the services it describes serve. An
		// upgrade that finishes a stopped install may run before the hosts point anywhere; IAM giving no answer then is
		// the next step, not a failed run. An answer from IAM that refuses still fails it.
		try {
			await registerAwsPlatformApps({
				plan,
				provisioningKey: await awsProvisioningKey(clients.secrets, signal),
				reconcile: input.reconcile ?? awsSchemaReconciler,
				signal,
				log,
			})
		} catch (error) {
			if (!(error instanceof AwsIamUnreachableError)) throw error
			log(`${error.message}; the release is applied, but the console and IAM's vocabulary are not registered`)
			log(
				`aws: next, point the hosts at ${
					awsPlatformHostsTarget(applied.balancers, applied.plan.platformBalancer)
				}, then \`platform admin --provider=aws\` registers them`,
			)
		}
	} else {
		log(
			`aws: next, point the hosts at ${
				awsPlatformHostsTarget(applied.balancers, applied.plan.platformBalancer)
			}, then \`platform admin --provider=aws\` registers the console and`,
		)
		log('aws: admits the first administrator')
	}
	return applied
}
