// The installation's record: the choices an install made (its two networks' ranges, its hosts and their certificates,
// its environment's name, whether MCP authoring is on), kept in Parameter Store so an upgrade takes them from the
// installation itself rather than from the operator again.
//
// - **Written by the run, read before it.** An install writes it before its first stack, so a run that stopped part
//   way is resumed against the choices it started with. An upgrade reads it, takes every choice the operator does not
//   name from it, and compares the ones the operator names.
// - **What may change, and what may not.** A network's range is refused: CloudFormation replaces a VPC whose range
//   changes, and everything in it after. A host or the environment's name is refused too: either rewrites what the
//   services derive and the balancers route, which an upgrade does not do by the way. A certificate, MCP authoring,
//   the SES identity, the retentions (IAM's sign-in and audit logs, the log groups'), the database's availability and
//   backups, the platform's task count, the buckets' versioning, AWS Backup and the installation's own CloudTrail trail
//   may change on purpose, and the run names
//   each change before it asks; what of AWS Backup may not change is refused where the choices are read (`options.ts`).
// - **A record an earlier release wrote** holds none of the later choices: its installation kept the defaults then
//   fixed, which the record reads as its choice: IAM's retentions (30 days of sign-ins, every audit event), 30 days of
//   log groups, a single-zone database with 7 days of backups in its own region, one task per service, buckets never
//   versioned, no AWS Backup, and a CloudTrail trail of its own (which every release made until ADR-0095).
// - **Not a secret, and no task's.** It sits under `/fabrika/platform/installation/`, which no task's execution role
//   and no grant of Control's names.

import { z } from 'zod'
import { RETENTION_DAYS } from '../aws/logs'
import { AWS_LOG_RETENTION_DAYS } from '../environment-stack'
import type { AwsPlatformPlan } from './apply'
import { isAwsBackupDays } from './backup'
import { isAwsAuditBucketDays } from './ceilings'
import { AWS_DEFAULT_DATABASE_SETTINGS, isAwsDatabaseBackupDays } from './database'
import { AWS_REGION_FORM } from './runtime'
import { AWS_DEFAULT_PLATFORM_TASKS, isAwsPlatformTaskCount } from './services'

/** Where the record lives, read and written with the operator's credentials alone. */
export const AWS_INSTALLATION_RECORD = '/fabrika/platform/installation/record'

/** How long IAM keeps its sign-in log and its audit events, in days (IAM's `src/retention.ts`). */
export interface AwsIamRetention {
	readonly authLogDays: number
	/** `null` keeps every audit event. */
	readonly auditDays: number | null
}

/** IAM's own defaults, which an install takes unless the operator names a retention. */
export const AWS_DEFAULT_IAM_RETENTION: AwsIamRetention = { authLogDays: 30, auditDays: null }

/** The choices an install makes and an upgrade keeps. */
export interface AwsInstallationChoices {
	readonly plan: AwsPlatformPlan
	readonly environment: string
	readonly mcpAuthoring: boolean
	readonly iamRetention: AwsIamRetention
}

/** A retention in whole days as IAM takes one: 1 to 99999. */
const days = z.number().int().min(1).max(99_999)

const record = z.object({
	version: z.literal(1),
	plan: z.object({
		accountId: z.string(),
		region: z.string(),
		vpcCidrs: z.object({ apps: z.string(), platform: z.string() }),
		hosts: z.object({ iam: z.string(), control: z.string(), operations: z.string() }),
		certificates: z.object({ iam: z.string(), control: z.string(), operations: z.string() }),
		appsDefault: z.object({ host: z.string(), certificate: z.string() }),
		// Absent in a record an earlier release wrote: that installation sends no mail through SES with its roles.
		sesIdentity: z.string().optional(),
		// Absent in a record an earlier release wrote: that installation kept its log groups 30 days.
		logRetentionDays: z.number().refine((value) => RETENTION_DAYS.has(value)).optional(),
		// Absent in a record an earlier release wrote: `AWS_DEFAULT_DATABASE_SETTINGS`, one task each, never versioned.
		database: z.object({
			multiAz: z.boolean(),
			backupDays: z.number().refine(isAwsDatabaseBackupDays),
			backupCopyRegion: z.string().regex(AWS_REGION_FORM).nullable(),
		}).optional(),
		platformTasks: z.number().refine(isAwsPlatformTaskCount).optional(),
		bucketVersioning: z.enum(['off', 'on', 'suspended']).optional(),
		// Absent in a record an earlier release wrote: no AWS Backup.
		backup: z.object({
			lock: z.enum(['governance', 'compliance']),
			days: z.number().refine(isAwsBackupDays),
			copyRegion: z.string().regex(AWS_REGION_FORM),
		}).nullable().optional(),
		// Absent in a record an earlier release wrote: that installation has no audit bucket.
		auditBucketDays: z.number().refine(isAwsAuditBucketDays).nullable().optional(),
		// Absent in a record an earlier release wrote: every earlier release made the installation's own trail, which an
		// upgrade keeps until the operator names `--cloudtrail=off` (ADR-0095).
		cloudTrail: z.boolean().optional(),
		// Absent in a record an earlier release wrote: every earlier release gave the platform a balancer of its own.
		platformBalancer: z.enum(['own', 'both', 'shared']).optional(),
	}),
	environment: z.string(),
	mcpAuthoring: z.boolean(),
	// Absent in a record an earlier release wrote: that installation kept IAM's defaults.
	iamRetention: z.object({ authLogDays: days, auditDays: days.nullable() }).optional(),
})

/** The record's text, as the run writes it. */
export function encodeAwsInstallationRecord(choices: AwsInstallationChoices): string {
	return JSON.stringify({
		version: 1,
		plan: choices.plan,
		environment: choices.environment,
		mcpAuthoring: choices.mcpAuthoring,
		iamRetention: choices.iamRetention,
	})
}

/** The record's choices, or an error naming the parameter when its text is of another form. */
export function parseAwsInstallationRecord(text: string): AwsInstallationChoices {
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		parsed = null
	}
	const read = record.safeParse(parsed)
	if (!read.success) throw new Error(`aws: ${AWS_INSTALLATION_RECORD} is not an installation record this release reads`)
	const {
		plan: { sesIdentity, logRetentionDays, database, platformTasks, bucketVersioning, backup, auditBucketDays, cloudTrail, platformBalancer, ...held },
		environment,
		mcpAuthoring,
		iamRetention,
	} = read.data
	return {
		plan: {
			...held,
			...(sesIdentity === undefined ? {} : { sesIdentity }),
			logRetentionDays: logRetentionDays ?? AWS_LOG_RETENTION_DAYS,
			database: database ?? AWS_DEFAULT_DATABASE_SETTINGS,
			platformTasks: platformTasks ?? AWS_DEFAULT_PLATFORM_TASKS,
			bucketVersioning: bucketVersioning ?? 'off',
			backup: backup ?? null,
			auditBucketDays: auditBucketDays ?? null,
			cloudTrail: cloudTrail ?? true,
			platformBalancer: platformBalancer ?? 'own',
		},
		environment,
		mcpAuthoring,
		iamRetention: iamRetention ?? AWS_DEFAULT_IAM_RETENTION,
	}
}

/** One choice as the operator names it, and how a difference from the record is taken. */
interface ChoiceField {
	readonly name: string
	readonly of: (choices: AwsInstallationChoices) => string
	/** `refused`: a difference stops the run; `named`: the run names it and goes on. */
	readonly change: 'refused' | 'named'
}

const FIELDS: readonly ChoiceField[] = [
	{ name: 'the applications network range', of: (c) => c.plan.vpcCidrs.apps, change: 'refused' },
	{ name: 'the platform network range', of: (c) => c.plan.vpcCidrs.platform, change: 'refused' },
	{ name: "IAM's host", of: (c) => c.plan.hosts.iam, change: 'refused' },
	{ name: "Control's host", of: (c) => c.plan.hosts.control, change: 'refused' },
	{ name: "Operations' host", of: (c) => c.plan.hosts.operations, change: 'refused' },
	{ name: "the applications' default host", of: (c) => c.plan.appsDefault.host, change: 'refused' },
	{ name: 'the environment name', of: (c) => c.environment, change: 'refused' },
	{ name: "IAM's certificate", of: (c) => c.plan.certificates.iam, change: 'named' },
	{ name: "Control's certificate", of: (c) => c.plan.certificates.control, change: 'named' },
	{ name: "Operations' certificate", of: (c) => c.plan.certificates.operations, change: 'named' },
	{ name: "the applications' default certificate", of: (c) => c.plan.appsDefault.certificate, change: 'named' },
	{ name: 'MCP authoring', of: (c) => (c.mcpAuthoring ? 'on' : 'off'), change: 'named' },
	{ name: 'the SES identity', of: (c) => c.plan.sesIdentity ?? 'none', change: 'named' },
	{ name: "IAM's sign-in log retention", of: (c) => `${c.iamRetention.authLogDays} days`, change: 'named' },
	{ name: "IAM's audit retention", of: (c) => (c.iamRetention.auditDays === null ? 'forever' : `${c.iamRetention.auditDays} days`), change: 'named' },
	{ name: "the log groups' retention", of: (c) => `${c.plan.logRetentionDays} days`, change: 'named' },
	{ name: "the database's Multi-AZ standby", of: (c) => (c.plan.database.multiAz ? 'on' : 'off'), change: 'named' },
	{ name: "the database's backup days", of: (c) => `${c.plan.database.backupDays} days`, change: 'named' },
	{ name: "the database's backup copy region", of: (c) => c.plan.database.backupCopyRegion ?? 'none', change: 'named' },
	{ name: "the platform's task count", of: (c) => `${c.plan.platformTasks} per service`, change: 'named' },
	// Suspended is off as the operator names it.
	{ name: "the buckets' versioning", of: (c) => (c.plan.bucketVersioning === 'on' ? 'on' : 'off'), change: 'named' },
	{ name: "AWS Backup's vault lock", of: (c) => (c.plan.backup === null ? 'off' : `${c.plan.backup.lock} mode`), change: 'named' },
	{ name: "AWS Backup's days", of: (c) => (c.plan.backup === null ? 'none' : `${c.plan.backup.days} days`), change: 'named' },
	{ name: "AWS Backup's copy region", of: (c) => c.plan.backup?.copyRegion ?? 'none', change: 'named' },
	{ name: 'the audit bucket', of: (c) => (c.plan.auditBucketDays === null ? 'none' : `${c.plan.auditBucketDays} days`), change: 'named' },
	{ name: "the installation's own CloudTrail trail", of: (c) => (c.plan.cloudTrail ? 'on' : 'off'), change: 'named' },
	{ name: "the platform's balancer", of: (c) => c.plan.platformBalancer, change: 'named' },
]

/**
 * How `wanted` differs from what the installation `held`: the changes a run refuses, and the ones it names and makes.
 * Each says what changes from what to what; none of these values is a secret.
 */
export function awsChoiceChanges(
	held: AwsInstallationChoices,
	wanted: AwsInstallationChoices,
): { readonly refused: readonly string[]; readonly named: readonly string[] } {
	const refused: string[] = []
	const named: string[] = []
	for (const field of FIELDS) {
		const from = field.of(held)
		const to = field.of(wanted)
		if (from === to) continue
		const change = `${field.name} from ${from} to ${to}`
		if (field.change === 'refused') refused.push(change)
		else named.push(change)
	}
	return { refused, named }
}
