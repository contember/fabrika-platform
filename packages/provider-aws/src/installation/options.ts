// What `fabrika platform install --provider=aws` and `upgrade` take. Each value comes from its flag or the variable
// beside it; a credential (the OIDC client's secret, a mailer's key, the operator's AWS keys) from the environment
// only. Errors name flags and variables, never a value.
//
// - **Both** name the account and the region (checked here, before any call) and the release: its commit, its
//   repository, the applications' base image.
// - **An install** names every choice of the installation (`record.ts`): its two networks' ranges, its hosts, its
//   environment's name, MCP authoring, the SES identity its roles may send as (`mail.ts`; by default the sender's
//   domain when the mail goes through SES with the task role), the retentions (IAM's sign-in log and audit events, the
//   log groups'), the database's availability and backups, the platform's task count, the buckets' versioning and AWS
//   Backup (`backup.ts`); and how people sign in and the outbound mail. A certificate left out is the run's to find or
//   request for exactly its host (`certificates.ts`); a retention left out is IAM's default (30 days of sign-ins, every
//   audit event) or 30 days of log groups; the database left out is a single-zone one with 7 days of backups in the
//   installation's region alone, the task count one, the buckets unversioned, and no AWS Backup. Whether the
//   installation keeps a CloudTrail trail of its own (`--cloudtrail`) has no default: it is required (ADR-0095). AWS
//   Backup named takes a copy region, and a governance-mode lock and 35 days unless named. The platform's hosts go on
//   the applications' balancer (`--platform-balancer=shared`) unless the operator names `own` (ADR-0095).
// - **AWS Backup is never undone by an upgrade.** It is not turned off, its copy region does not move (the locked vault
//   there keeps its recovery points), and a compliance-mode lock is never loosened nor its days changed: AWS refuses
//   both once the lock's grace period ends. Governance mode may become compliance mode, and its days may change.
// - **An upgrade** names only what it changes: every choice it leaves out is the installation's own, read from its
//   record. It takes no sign-in method and no mailer, which stay as the install or an operator set them.

import { builtinEmailProviders } from '@fabrika/email/providers'
import {
	type AuthMethods,
	checkedOidcIssuer,
	describeArgument,
	EMAIL_FLAGS,
	type InstallationAuthentication,
	type InstallationEmail,
	MCP_AUTHORING_VARIABLE,
	OIDC_CLIENT_ID_FLAG,
	OIDC_CLIENT_ID_INPUT,
	OIDC_CLIENT_SECRET_INPUT,
	OIDC_ISSUER_FLAG,
	OIDC_ISSUER_INPUT,
	parseMcpAuthoring,
	readAuthMethods,
	readEnv,
	readInstallationEmail,
	refuseFlags,
	requiredSetting,
	setting,
	UNATTENDED_FLAG,
} from '@fabrika/installation-init'
import { parseLogRetentionDays } from '../aws/logs'
import { AWS_LOG_RETENTION_DAYS } from '../environment-stack'
import {
	AWS_DEFAULT_BACKUP_DAYS,
	AWS_MAX_BACKUP_DAYS,
	AWS_MIN_BACKUP_DAYS,
	type AwsBackupLock,
	type AwsBackupSettings,
	isAwsBackupDays,
} from './backup'
import { AWS_PLATFORM_BALANCERS } from './balancers'
import { AWS_MAX_AUDIT_BUCKET_DAYS, isAwsAuditBucketDays } from './ceilings'
import { AWS_CERTIFICATE_SLOTS, type AwsCertificateSlot } from './certificates'
import { AWS_DATABASE_MAX_BACKUP_DAYS, AWS_DEFAULT_DATABASE_SETTINGS, isAwsDatabaseBackupDays } from './database'
import { AWS_SES_IDENTITY_FLAG, AWS_SES_IDENTITY_NONE, AWS_SES_IDENTITY_VARIABLE, isAwsSesIdentity } from './mail'
import { AWS_DEFAULT_PLATFORM_VPC_CIDR, AWS_DEFAULT_VPC_CIDR } from './network'
import { AWS_DEFAULT_IAM_RETENTION, type AwsInstallationChoices } from './record'
import { AWS_ACCOUNT_ID_FORM, AWS_REGION_FORM } from './runtime'
import { AWS_DEFAULT_PLATFORM_TASKS, AWS_MAX_PLATFORM_TASKS, isAwsPlatformTaskCount } from './services'

type Env = Readonly<Record<string, string | undefined>>

/** The public repository whose releases an installation runs, unless the operator names a fork. */
export const AWS_PLATFORM_REPOSITORY = 'contember/fabrika-platform'

/** The flags both commands take, with the variable each may come from instead. */
const COMMON_FLAGS = {
	accountId: ['--account-id', 'FABRIKA_AWS_ACCOUNT_ID'],
	region: ['--region', 'FABRIKA_AWS_REGION'],
	repository: ['--repository', 'FABRIKA_PLATFORM_REPOSITORY'],
	commit: ['--commit', 'FABRIKA_PLATFORM_COMMIT'],
	baseImage: ['--base-image', 'FABRIKA_AWS_BASE_IMAGE'],
} satisfies Record<string, readonly [string, string]>
/** The installation's choices: every one an install names, the ones an upgrade changes. */
const CHOICE_FLAGS = {
	appsVpcCidr: ['--apps-vpc-cidr', 'FABRIKA_AWS_APPS_VPC_CIDR'],
	platformVpcCidr: ['--platform-vpc-cidr', 'FABRIKA_AWS_PLATFORM_VPC_CIDR'],
	iamHost: ['--iam-host', 'FABRIKA_PLATFORM_IAM_HOST'],
	controlHost: ['--control-host', 'FABRIKA_PLATFORM_CONTROL_HOST'],
	operationsHost: ['--operations-host', 'FABRIKA_PLATFORM_OPERATIONS_HOST'],
	iamCertificate: ['--iam-certificate', 'FABRIKA_AWS_IAM_CERTIFICATE'],
	controlCertificate: ['--control-certificate', 'FABRIKA_AWS_CONTROL_CERTIFICATE'],
	operationsCertificate: ['--operations-certificate', 'FABRIKA_AWS_OPERATIONS_CERTIFICATE'],
	appsHost: ['--apps-host', 'FABRIKA_AWS_APPS_HOST'],
	appsCertificate: ['--apps-certificate', 'FABRIKA_AWS_APPS_CERTIFICATE'],
	environment: ['--environment', 'FABRIKA_PLATFORM_ENVIRONMENT'],
	mcpAuthoring: ['--mcp-authoring', MCP_AUTHORING_VARIABLE],
	sesIdentity: [AWS_SES_IDENTITY_FLAG, AWS_SES_IDENTITY_VARIABLE],
	// IAM's own variables' names: the values IAM reads (`packages/iam/src/retention.ts`).
	iamAuthLogRetention: ['--iam-auth-log-retention-days', 'FABRIKA_IAM_AUTH_LOG_RETENTION_DAYS'],
	iamAuditRetention: ['--iam-audit-retention-days', 'FABRIKA_IAM_AUDIT_RETENTION_DAYS'],
	// Control's variable's name: the retention it renders every environment's and namespace's log groups with.
	logRetention: ['--log-retention-days', 'FABRIKA_AWS_LOG_RETENTION_DAYS'],
	databaseMultiAz: ['--database-multi-az', 'FABRIKA_AWS_DATABASE_MULTI_AZ'],
	databaseBackupDays: ['--database-backup-days', 'FABRIKA_AWS_DATABASE_BACKUP_DAYS'],
	databaseBackupCopyRegion: ['--database-backup-copy-region', 'FABRIKA_AWS_DATABASE_BACKUP_COPY_REGION'],
	platformTasks: ['--platform-tasks', 'FABRIKA_AWS_PLATFORM_TASKS'],
	bucketVersioning: ['--bucket-versioning', 'FABRIKA_AWS_BUCKET_VERSIONING'],
	awsBackup: ['--aws-backup', 'FABRIKA_AWS_BACKUP'],
	awsBackupLock: ['--aws-backup-lock', 'FABRIKA_AWS_BACKUP_LOCK'],
	awsBackupDays: ['--aws-backup-days', 'FABRIKA_AWS_BACKUP_DAYS'],
	awsBackupCopyRegion: ['--aws-backup-copy-region', 'FABRIKA_AWS_BACKUP_COPY_REGION'],
	auditBucket: ['--audit-bucket-retention-days', 'FABRIKA_AWS_AUDIT_BUCKET_RETENTION_DAYS'],
	cloudTrail: ['--cloudtrail', 'FABRIKA_AWS_CLOUDTRAIL'],
	platformBalancer: ['--platform-balancer', 'FABRIKA_AWS_PLATFORM_BALANCER'],
} satisfies Record<string, readonly [string, string]>
type CommonKey = keyof typeof COMMON_FLAGS
type ChoiceKey = keyof typeof CHOICE_FLAGS
/** Every choice, in the order the usage names them. */
export const AWS_CHOICE_KEYS: readonly ChoiceKey[] = Object.keys(CHOICE_FLAGS).filter((name): name is ChoiceKey => name in CHOICE_FLAGS)
/** The flag a choice is named by. */
export const awsChoiceFlag = (key: ChoiceKey): string => CHOICE_FLAGS[key][0]
/** The choices that name what AWS Backup does once it is on. */
export const AWS_BACKUP_DETAIL_KEYS: readonly ChoiceKey[] = ['awsBackupLock', 'awsBackupDays', 'awsBackupCopyRegion']
/** The flags an install takes beyond the choices: how people sign in, and the mail. */
const INSTALL_FLAGS = ['--auth-methods', OIDC_ISSUER_FLAG, OIDC_CLIENT_ID_FLAG, ...EMAIL_FLAGS]

/** A release's full commit, a Bun image by digest, an environment's name, a repository. */
const COMMIT = /^[0-9a-f]{40}$/
const IMAGE_BY_DIGEST = /^[a-z0-9.-]{1,255}(?::\d{1,5})?\/[a-z0-9._/-]{1,256}@sha256:[0-9a-f]{64}$/
/** The base image's form, which `init` writes into the sidecar's Environment for the workflow's upgrades. */
export const AWS_BASE_IMAGE_FORM: RegExp = IMAGE_BY_DIGEST
const ENVIRONMENT = /^[a-z][a-z0-9-]{0,31}$/
/** A retention IAM takes: whole days, 1 to 99999 (`packages/iam/src/retention.ts`). */
const IAM_DAYS = /^[1-9]\d{0,4}$/
/** The audit retention that keeps every audit event, IAM's default. */
export const AWS_AUDIT_RETENTION_FOREVER = 'forever'
/** A choice that is on or off. */
const ON_OFF = /^(?:on|off)$/
/** A Vault Lock's mode. */
const BACKUP_LOCK = /^(?:governance|compliance)$/
/** The audit bucket's choice that names none: an install's default. */
export const AWS_AUDIT_BUCKET_OFF = 'off'
/** The backup copy region that keeps the backups in the installation's region alone. */
export const AWS_BACKUP_COPY_NONE = 'none'
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/

/** What both commands take. */
export interface AwsCommonOptions {
	readonly accountId: string
	readonly region: string
	readonly release: { readonly repository: string; readonly commitSha: string }
	readonly baseImage: string
	/** Every confirmation answered yes, the question still printed: `--yes`. */
	readonly unattended: boolean
}

/**
 * An install: every choice but the certificates, which it may leave to the run (`certificates.ts`), and how people sign
 * in and the mail.
 */
export interface AwsInstallOptions extends AwsCommonOptions {
	/** The choices named; every one but the certificates is there, or the parse refused. */
	readonly named: Readonly<Partial<Record<ChoiceKey, string>>>
	/** Each certificate's host. */
	readonly hosts: Readonly<Record<AwsCertificateSlot, string>>
	/** The certificates named; the run finds or requests the others. */
	readonly certificates: Readonly<Partial<Record<AwsCertificateSlot, string>>>
	readonly bringUp: { readonly authentication: InstallationAuthentication; readonly email: InstallationEmail }
}

/** Each slot's host and certificate among the choices. */
const SLOT_KEYS: Readonly<Record<AwsCertificateSlot, { readonly host: ChoiceKey; readonly certificate: ChoiceKey }>> = {
	iam: { host: 'iamHost', certificate: 'iamCertificate' },
	control: { host: 'controlHost', certificate: 'controlCertificate' },
	operations: { host: 'operationsHost', certificate: 'operationsCertificate' },
	apps: { host: 'appsHost', certificate: 'appsCertificate' },
}

/** An install's choices once each certificate is settled: the named ones over the settled ones. */
export function awsInstallChoices(
	options: AwsInstallOptions,
	certificates: Readonly<Record<AwsCertificateSlot, string>>,
): AwsInstallationChoices {
	const named: Partial<Record<ChoiceKey, string>> = { ...options.named }
	for (const slot of AWS_CERTIFICATE_SLOTS) named[SLOT_KEYS[slot].certificate] = options.certificates[slot] ?? certificates[slot]
	return awsChoicesFrom(options, named)
}

/** An upgrade: the choices it names, every other one the installation's own. */
export interface AwsUpgradeOptions extends AwsCommonOptions {
	readonly named: Readonly<Partial<Record<ChoiceKey, string>>>
}

const read = (argv: readonly string[], env: Env, [flag, variable]: readonly [string, string]): string | undefined =>
	setting(argv, env, flag, variable)
const required = (argv: readonly string[], env: Env, pair: readonly [string, string]): string =>
	requiredSetting(read(argv, env, pair), pair[0], pair[1])
const checked = (raw: string, form: RegExp, flag: string, what: string): string => {
	if (!form.test(raw)) throw new Error(`${flag} is not ${what}`)
	return raw
}

/** Refuses an argument the command does not take, naming it and never its value. */
function assertKnownArguments(argv: readonly string[], flags: readonly string[]): void {
	const known = new Set([...flags, UNATTENDED_FLAG])
	const unknown = argv.find((arg) => !known.has(arg.split('=')[0] ?? ''))
	if (unknown !== undefined) throw new Error(`${describeArgument(unknown)} is not an argument of this command`)
}

function readCommon(argv: readonly string[], env: Env): AwsCommonOptions {
	const flag = (key: CommonKey) => COMMON_FLAGS[key]
	return {
		accountId: checked(required(argv, env, flag('accountId')), AWS_ACCOUNT_ID_FORM, '--account-id', 'an account id (12 digits)'),
		region: checked(required(argv, env, flag('region')), AWS_REGION_FORM, '--region', 'a region name (eu-central-1)'),
		release: {
			repository: checked(read(argv, env, flag('repository')) ?? AWS_PLATFORM_REPOSITORY, REPOSITORY, '--repository', 'owner/name'),
			commitSha: checked(required(argv, env, flag('commit')), COMMIT, '--commit', "the release's full commit id"),
		},
		baseImage: checked(
			required(argv, env, flag('baseImage')),
			IMAGE_BY_DIGEST,
			'--base-image',
			'an image by digest (<registry>/<name>@sha256:<64 hex>)',
		),
		unattended: argv.includes(UNATTENDED_FLAG),
	}
}

/** The choices the operator names, each checked as the run takes it: hosts lower-case, MCP `on` or `off`. */
function readNamedChoices(argv: readonly string[], env: Env): Partial<Record<ChoiceKey, string>> {
	const named: Partial<Record<ChoiceKey, string>> = {}
	for (const key of AWS_CHOICE_KEYS) {
		const [flag] = CHOICE_FLAGS[key]
		let value = read(argv, env, CHOICE_FLAGS[key])
		if (value === undefined) continue
		if (key.endsWith('Host')) value = value.toLowerCase()
		if (key === 'environment') checked(value, ENVIRONMENT, flag, 'an environment name (a-z, 0-9, -)')
		if (key === 'mcpAuthoring') parseMcpAuthoring(value, flag)
		if (key === 'iamAuthLogRetention') checked(value, IAM_DAYS, flag, 'a whole number of days from 1 to 99999')
		if (key === 'iamAuditRetention' && value !== AWS_AUDIT_RETENTION_FOREVER) {
			checked(value, IAM_DAYS, flag, `a whole number of days from 1 to 99999, or ${AWS_AUDIT_RETENTION_FOREVER}`)
		}
		if (key === 'logRetention') value = String(parseLogRetentionDays(value, flag))
		if (key === 'databaseMultiAz' || key === 'bucketVersioning' || key === 'awsBackup' || key === 'cloudTrail') {
			checked(value, ON_OFF, flag, 'on or off')
		}
		if (key === 'awsBackupLock') checked(value, BACKUP_LOCK, flag, 'governance or compliance')
		if (key === 'platformBalancer') checked(value, /^(?:own|both|shared)$/, flag, 'own, both or shared')
		if (key === 'awsBackupDays' && !isAwsBackupDays(wholeNumber(value))) {
			throw new Error(`${flag} is not a whole number of days from ${AWS_MIN_BACKUP_DAYS} to ${AWS_MAX_BACKUP_DAYS}`)
		}
		if (key === 'awsBackupCopyRegion') checked(value, AWS_REGION_FORM, flag, 'a region name (eu-west-1)')
		if (key === 'databaseBackupDays' && !isAwsDatabaseBackupDays(wholeNumber(value))) {
			throw new Error(`${flag} is not a whole number of days from 1 to ${AWS_DATABASE_MAX_BACKUP_DAYS}`)
		}
		if (key === 'databaseBackupCopyRegion' && value !== AWS_BACKUP_COPY_NONE) {
			checked(value, AWS_REGION_FORM, flag, `a region name (eu-west-1), or ${AWS_BACKUP_COPY_NONE}`)
		}
		if (key === 'auditBucket' && value !== AWS_AUDIT_BUCKET_OFF && !isAwsAuditBucketDays(wholeNumber(value))) {
			throw new Error(`${flag} is not a whole number of days from 1 to ${AWS_MAX_AUDIT_BUCKET_DAYS}, or ${AWS_AUDIT_BUCKET_OFF}`)
		}
		if (key === 'platformTasks' && !isAwsPlatformTaskCount(wholeNumber(value))) {
			throw new Error(`${flag} is not a whole number from 1 to ${AWS_MAX_PLATFORM_TASKS}`)
		}
		if (key === 'sesIdentity') {
			value = value.toLowerCase()
			if (value !== AWS_SES_IDENTITY_NONE && !isAwsSesIdentity(value)) {
				throw new Error(`${flag} is not an SES identity (a domain or an address), or ${AWS_SES_IDENTITY_NONE}`)
			}
		}
		named[key] = value
	}
	return named
}

/** `raw` as a whole number written in decimal digits alone, or `NaN`. */
function wholeNumber(raw: string): number {
	return /^\d{1,6}$/.test(raw) ? Number(raw) : Number.NaN
}

/**
 * The installation's choices: the operator's named ones over `base`, every one required where `base` has none.
 * `appliedBackup` is AWS Backup as the account's backup stack holds it, which an upgrade may not undo (`backupFrom`).
 */
export function awsChoicesFrom(
	common: Pick<AwsCommonOptions, 'accountId' | 'region'>,
	named: Readonly<Partial<Record<ChoiceKey, string>>>,
	base?: AwsInstallationChoices,
	appliedBackup: AwsBackupSettings | null = null,
): AwsInstallationChoices {
	const pick = (key: ChoiceKey, held: string | undefined, fallback?: string): string => {
		const value = named[key] ?? held ?? fallback
		if (value === undefined) throw new Error(`${CHOICE_FLAGS[key][0]}=<value> or ${CHOICE_FLAGS[key][1]} is required`)
		return value
	}
	const held = base?.plan
	const sesIdentity = named.sesIdentity === undefined ? held?.sesIdentity : named.sesIdentity === AWS_SES_IDENTITY_NONE ? undefined : named.sesIdentity
	const heldIam = base?.iamRetention ?? AWS_DEFAULT_IAM_RETENTION
	const audit = named.iamAuditRetention
	const heldDatabase = held?.database ?? AWS_DEFAULT_DATABASE_SETTINGS
	const copy = named.databaseBackupCopyRegion
	const backupCopyRegion = copy === undefined ? heldDatabase.backupCopyRegion : copy === AWS_BACKUP_COPY_NONE ? null : copy
	if (backupCopyRegion === common.region) {
		throw new Error(`${CHOICE_FLAGS.databaseBackupCopyRegion[0]} is the installation's own region; name another, or ${AWS_BACKUP_COPY_NONE}`)
	}
	const heldVersioning = held?.bucketVersioning ?? 'off'
	// A bucket once versioned is suspended, never unversioned again.
	const bucketVersioning = named.bucketVersioning === undefined
		? heldVersioning
		: named.bucketVersioning === 'on'
		? 'on'
		: heldVersioning === 'off'
		? 'off'
		: 'suspended'
	// Object Lock is never taken off a bucket, and its objects stay: an audit bucket once made is not turned off.
	const heldAudit = held?.auditBucketDays ?? null
	if (named.auditBucket === AWS_AUDIT_BUCKET_OFF && heldAudit !== null) {
		throw new Error(`${CHOICE_FLAGS.auditBucket[0]}: the installation has an audit bucket, which stays; name its days instead`)
	}
	const auditBucketDays = named.auditBucket === undefined || named.auditBucket === AWS_AUDIT_BUCKET_OFF ? heldAudit : Number(named.auditBucket)
	// A new install shares one balancer; an upgrade keeps the record's. From `own`, `shared` only through `both`: the
	// platform's hosts still point at its own balancer until the operator moves them (ADR-0095).
	const platformBalancer = AWS_PLATFORM_BALANCERS.find((mode) => mode === named.platformBalancer) ?? held?.platformBalancer ?? 'shared'
	if (held?.platformBalancer === 'own' && platformBalancer === 'shared') {
		throw new Error(
			`${
				CHOICE_FLAGS.platformBalancer[0]
			}=shared: the platform's hosts still point at its own balancer; upgrade with both, move them to the shared balancer, then name shared`,
		)
	}
	// The other way, likewise through `both`: `own` deletes the shared rules while the hosts point at the shared balancer.
	if (held?.platformBalancer === 'shared' && platformBalancer === 'own') {
		throw new Error(
			`${
				CHOICE_FLAGS.platformBalancer[0]
			}=own: the platform's hosts point at the shared balancer; upgrade with both, move them to the platform's own balancer, then name own`,
		)
	}
	return {
		plan: {
			accountId: common.accountId,
			region: common.region,
			vpcCidrs: {
				apps: pick('appsVpcCidr', held?.vpcCidrs.apps, AWS_DEFAULT_VPC_CIDR),
				platform: pick('platformVpcCidr', held?.vpcCidrs.platform, AWS_DEFAULT_PLATFORM_VPC_CIDR),
			},
			hosts: {
				iam: pick('iamHost', held?.hosts.iam),
				control: pick('controlHost', held?.hosts.control),
				operations: pick('operationsHost', held?.hosts.operations),
			},
			certificates: {
				iam: pick('iamCertificate', held?.certificates.iam),
				control: pick('controlCertificate', held?.certificates.control),
				operations: pick('operationsCertificate', held?.certificates.operations),
			},
			appsDefault: { host: pick('appsHost', held?.appsDefault.host), certificate: pick('appsCertificate', held?.appsDefault.certificate) },
			...(sesIdentity === undefined ? {} : { sesIdentity }),
			logRetentionDays: named.logRetention === undefined ? held?.logRetentionDays ?? AWS_LOG_RETENTION_DAYS : Number(named.logRetention),
			database: {
				multiAz: named.databaseMultiAz === undefined ? heldDatabase.multiAz : named.databaseMultiAz === 'on',
				backupDays: named.databaseBackupDays === undefined ? heldDatabase.backupDays : Number(named.databaseBackupDays),
				backupCopyRegion,
			},
			platformTasks: named.platformTasks === undefined ? held?.platformTasks ?? AWS_DEFAULT_PLATFORM_TASKS : Number(named.platformTasks),
			bucketVersioning,
			backup: backupFrom(common.region, named, held?.backup ?? null, appliedBackup),
			auditBucketDays,
			// An install names it (`parseAwsInstallArgs`); an upgrade keeps the record's (ADR-0095).
			cloudTrail: named.cloudTrail === undefined ? held?.cloudTrail ?? false : named.cloudTrail === 'on',
			platformBalancer,
		},
		environment: pick('environment', base?.environment),
		mcpAuthoring: parseMcpAuthoring(named.mcpAuthoring, CHOICE_FLAGS.mcpAuthoring[0]) ?? base?.mcpAuthoring ?? false,
		iamRetention: {
			authLogDays: named.iamAuthLogRetention === undefined ? heldIam.authLogDays : Number(named.iamAuthLogRetention),
			auditDays: audit === undefined ? heldIam.auditDays : audit === AWS_AUDIT_RETENTION_FOREVER ? null : Number(audit),
		},
	}
}

/**
 * AWS Backup as named over the record's (`held`), refused where it would undo what the account's backup stack holds
 * (`applied`, the header): a run that stopped before that stack leaves the record ahead of the account, and only what
 * the account holds is locked.
 */
function backupFrom(
	region: string,
	named: Readonly<Partial<Record<ChoiceKey, string>>>,
	held: AwsBackupSettings | null,
	applied: AwsBackupSettings | null,
): AwsBackupSettings | null {
	const flag = (key: ChoiceKey) => CHOICE_FLAGS[key][0]
	const on = named.awsBackup === undefined ? held !== null : named.awsBackup === 'on'
	if (!on) {
		if (applied !== null) {
			throw new Error(
				`aws: ${flag('awsBackup')}=off: an upgrade does not turn AWS Backup off; its locked vaults keep every recovery point until its days end`,
			)
		}
		const stray = AWS_BACKUP_DETAIL_KEYS.filter((key) => named[key] !== undefined)
		if (stray.length > 0) throw new Error(`aws: ${stray.map(flag).join(', ')} named while AWS Backup is off; add ${flag('awsBackup')}=on`)
		return null
	}
	const lock: AwsBackupLock = named.awsBackupLock === undefined
		? held?.lock ?? 'governance'
		: named.awsBackupLock === 'compliance'
		? 'compliance'
		: 'governance'
	const days = named.awsBackupDays === undefined ? held?.days ?? AWS_DEFAULT_BACKUP_DAYS : Number(named.awsBackupDays)
	const copyRegion = named.awsBackupCopyRegion ?? held?.copyRegion
	if (copyRegion === undefined) {
		throw new Error(`${flag('awsBackupCopyRegion')}=<region> or ${CHOICE_FLAGS.awsBackupCopyRegion[1]} is required with AWS Backup`)
	}
	if (copyRegion === region) throw new Error(`${flag('awsBackupCopyRegion')} is the installation's own region; name another`)
	if (applied !== null) {
		if (copyRegion !== applied.copyRegion) {
			throw new Error(
				`aws: an upgrade does not move AWS Backup's copy from ${applied.copyRegion}, whose locked vault keeps its recovery points; leave ${
					flag('awsBackupCopyRegion')
				} out`,
			)
		}
		if (applied.lock === 'compliance' && (lock !== 'compliance' || days !== applied.days)) {
			throw new Error(
				`aws: AWS Backup's vaults are locked in compliance mode for ${applied.days} days, which AWS never loosens or changes once the grace period ends; leave ${
					flag('awsBackupLock')
				} and ${flag('awsBackupDays')} out`,
			)
		}
	}
	return { lock, days, copyRegion }
}

/** What an install names when it names no method: password sign-in alone. */
const PASSWORD_ONLY: AuthMethods = { oidcEnabled: false, passwordEnabled: true }

/** The sign-in methods and, with OIDC, its client; the client's secret from the environment alone. */
function readAuthentication(argv: readonly string[], env: Env): InstallationAuthentication {
	const methods = readAuthMethods(argv, env, PASSWORD_ONLY)
	if (!methods.oidcEnabled) {
		refuseFlags(argv, [OIDC_ISSUER_FLAG, OIDC_CLIENT_ID_FLAG], 'OIDC is not among the IAM authentication methods')
		return { passwordEnabled: methods.passwordEnabled }
	}
	const clientSecret = readEnv(env, OIDC_CLIENT_SECRET_INPUT)
	if (clientSecret === undefined) throw new Error(`${OIDC_CLIENT_SECRET_INPUT} is required in the environment (it has no flag)`)
	const oidc = {
		issuer: checkedOidcIssuer(requiredSetting(setting(argv, env, OIDC_ISSUER_FLAG, OIDC_ISSUER_INPUT), OIDC_ISSUER_FLAG, OIDC_ISSUER_INPUT)),
		clientId: requiredSetting(setting(argv, env, OIDC_CLIENT_ID_FLAG, OIDC_CLIENT_ID_INPUT), OIDC_CLIENT_ID_FLAG, OIDC_CLIENT_ID_INPUT),
		clientSecret,
	}
	return methods.passwordEnabled ? { passwordEnabled: true, oidc } : { passwordEnabled: false, oidc }
}

const flagNames = (flags: Readonly<Record<string, readonly [string, string]>>) => Object.values(flags).map(([flag]) => flag)

/**
 * `install`'s arguments and environment: every choice named but the certificates, which the run finds or requests
 * when left out, a range unnamed taking its default.
 */
export function parseAwsInstallArgs(argv: readonly string[], env: Env): AwsInstallOptions {
	assertKnownArguments(argv, [...flagNames(COMMON_FLAGS), ...flagNames(CHOICE_FLAGS), ...INSTALL_FLAGS])
	const common = readCommon(argv, env)
	const named = readNamedChoices(argv, env)
	const present = (key: ChoiceKey): string => {
		const value = named[key]
		if (value === undefined) throw new Error(`${CHOICE_FLAGS[key][0]}=<value> or ${CHOICE_FLAGS[key][1]} is required`)
		return value
	}
	present('environment')
	// No default: off saves money only where the account already has a trail, and where it has none (a dedicated
	// account) it gives up everything past 90 days. The operator knows which; the run does not guess (ADR-0095).
	if (named.cloudTrail === undefined) {
		throw new Error(
			`${CHOICE_FLAGS.cloudTrail[0]}=<on|off> or ${
				CHOICE_FLAGS.cloudTrail[1]
			} is required: on where the account and its organization keep no trail of management events, off where one already records them`,
		)
	}
	const hosts = { iam: present('iamHost'), control: present('controlHost'), operations: present('operationsHost'), apps: present('appsHost') }
	const certificates: Partial<Record<AwsCertificateSlot, string>> = {}
	for (const slot of AWS_CERTIFICATE_SLOTS) {
		const arn = named[SLOT_KEYS[slot].certificate]
		if (arn !== undefined) certificates[slot] = arn
	}
	const email = readInstallationEmail(argv, env, { registry: builtinEmailProviders, required: false })
	const sesIdentity = named.sesIdentity ?? taskRoleSesIdentity(email)
	return {
		...common,
		named: { ...named, ...(sesIdentity === undefined ? {} : { sesIdentity }) },
		hosts,
		certificates,
		bringUp: { authentication: readAuthentication(argv, env), email },
	}
}

/**
 * The SES identity an install grants when it names none: the sender's domain, when the mail goes through SES with the
 * task role, which can send nothing without the grant. With keys, the key's own user holds the grant.
 */
function taskRoleSesIdentity(email: InstallationEmail): string | undefined {
	if (email.kind !== 'provider') return undefined
	if (email.variables.get('FABRIKA_EMAIL_PROVIDER') !== 'ses' || email.variables.get('FABRIKA_EMAIL_SES_CREDENTIALS') !== 'task-role') return undefined
	// The transport was already read whole, so the sender is an address or `Name <address>`.
	const from = email.variables.get('FABRIKA_EMAIL_FROM') ?? ''
	const address = (/<([^<>]+)>$/.exec(from)?.[1] ?? from).toLowerCase()
	const domain = address.slice(address.lastIndexOf('@') + 1)
	return isAwsSesIdentity(domain) ? domain : undefined
}

/** `upgrade`'s: the choices it names alone; the run takes every other from the installation's record. */
export function parseAwsUpgradeArgs(argv: readonly string[], env: Env): AwsUpgradeOptions {
	assertKnownArguments(argv, [...flagNames(COMMON_FLAGS), ...flagNames(CHOICE_FLAGS)])
	return { ...readCommon(argv, env), named: readNamedChoices(argv, env) }
}
