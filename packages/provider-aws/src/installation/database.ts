// The installation's database (the AWS idea's checklist, step 11): one RDS PostgreSQL instance that IAM, Control and
// Operations share, from one stack the operator applies.
//
// - **One instance, a database and a user for each.** IAM, Control and Operations each connect as a user of their own
//   (`fabrika_iam`, `fabrika_control`, `fabrika_operations`) that owns a database of the same name and can connect to
//   no other service's (`postgres` and `template1` keep PostgreSQL's default `CONNECT` for `PUBLIC`, and hold nothing),
//   so a misused Control reads none of IAM's tables (its users, sessions and keys) nor Operations'. The
//   instance's master user (`fabrika_admin`) creates them and is no service's: its password is read only by the
//   operator's command, which runs `awsDatabaseSetupSteps` as a one-off task in the platform's network on install and
//   on every upgrade (idempotent: it creates what is missing and sets each password to its parameter's). RDS backs the
//   instance up daily with point-in-time recovery, so one instance serves the three.
// - **Availability and backups are the installation's choices** (`AwsDatabaseSettings`): a standby in a second zone
//   (Multi-AZ), how many days of backups RDS keeps (1 to 35; never 0, which turns backups and point-in-time recovery
//   off), and a second region RDS replicates those backups to, kept as long. The defaults are what every installation
//   had before they were choices, so an upgrade that names none changes nothing. Turning Multi-AZ on or off and changing
//   the backup days are updates RDS makes in place, with a short interruption at most.
// - **In the platform's network** (`network.ts`), which no route joins to the applications': nothing an application or
//   Control places can reach it, whatever group it carries.
// - **Private subnets of its own.** Two /24s of the platform VPC's range, one per zone, apart from its tasks' and its
//   balancer's subnets, with no route out: they use the VPC's main route table, which holds the local route alone.
// - **Reached by the platform's services alone.** The database's group admits PostgreSQL only from the clients' group,
//   which the platform's services carry and no application's stack names.
// - **No password in a template.** The operator's command generates each (the master's and one per service) into a
//   Parameter Store SecureString under `/fabrika/platform/database/`, out of Control's reach; the instance reads the
//   master's through a dynamic reference. Each service's task reads its own parameter alone (the services' step).
//   CloudFormation resolves that reference only when the stack is created or its template changes, so the command
//   writes the master's parameter once, on install, and never overwrites it: a new value there would no longer be the
//   instance's, and the setup could not log in. Rotating it is its own step (the instance's password and the parameter
//   together), not an upgrade's. The services' passwords the setup itself sets, so their parameters may change.
//
// UNVERIFIED: the resources' properties, that `{{resolve:ssm-secure:…}}` is accepted for `MasterUserPassword`, the
// engine version's availability and that RDS enforces TLS by default for PostgreSQL 15 and later follow the RDS and
// CloudFormation references. So do the replication's: that RDS takes the region's AWS-managed `aws/rds` key by its
// alias ARN for an encrypted instance's replicated backups, and that it replicates between the two regions named. That the master may grant itself `SET` and `INHERIT` on a role it created, and so create
// a database that role owns and revoke `PUBLIC`'s privileges on it, follows PostgreSQL 16's rules for `CREATEROLE`, and
// a test runs the setup as a `CREATEROLE CREATEDB` non-superuser on a real PostgreSQL; RDS's `rds_superuser` was not
// checked against an account, which is why the setup's checks assert the result.

import { scramVerifier } from '@fabrika/platform-node/scram'
import type { JsonValue } from '@fabrika/provider-contract'
import type { SQL } from 'bun'
import { blockAt, blocksOverlap } from '../cidr'
import type { AwsStack } from '../stack'
import { AWS_PLATFORM_PATH } from './access'
import { type AwsNetworkOutputs, checkAwsNetworkLayout } from './network'

/** The database's stack's name: under `fabrika-platform-`, which no grant of Control's role names. */
export const AWS_DATABASE_STACK = 'fabrika-platform-database'
/** The instance's master user: it creates the services' users and databases, and no service connects as it. */
export const AWS_DATABASE_ADMIN = 'fabrika_admin'
/** The platform's Parameter Store path of the database's passwords, which no grant of Control's role names. */
export const AWS_DATABASE_PARAMETERS = `${AWS_PLATFORM_PATH}database/`
/** The SecureString the master's password is read from. */
export const AWS_DATABASE_ADMIN_PASSWORD_PARAMETER = `${AWS_DATABASE_PARAMETERS}admin-password`

/** A platform service with a database and a user of its own. */
export type AwsDatabaseService = 'iam' | 'control' | 'operations'
export const AWS_DATABASE_SERVICES: readonly AwsDatabaseService[] = ['iam', 'control', 'operations']

/** A service's user, and the database it owns: the same name. */
export function awsDatabaseRole(service: AwsDatabaseService): string {
	return `fabrika_${service}`
}

/** The SecureString a service's password is read from, by the operator's command and that service's task alone. */
export function awsDatabasePasswordParameter(service: AwsDatabaseService): string {
	return `${AWS_DATABASE_PARAMETERS}${service}-password`
}

/**
 * A password the operator's command generates: letters and digits alone, so it stands in a URL as it is, and RDS
 * takes it for the master (which refuses `/`, `'`, `"` and `@`).
 */
const PASSWORD = /^[A-Za-z0-9]{32,128}$/

function checkPassword(password: string, whose: string): string {
	if (!PASSWORD.test(password)) throw new Error(`aws: ${whose} database password is not 32 to 128 letters and digits`)
	return password
}
/** The engine's major version. */
export const AWS_DATABASE_ENGINE_VERSION = '17'
/** A small installation's instance: burstable, two vCPUs, 1 GiB. */
export const AWS_DATABASE_CLASS = 'db.t4g.micro'
/** Daily backups kept this long, with point-in-time recovery within it, unless the installation chose another. */
export const AWS_DATABASE_BACKUP_DAYS = 7
/** The most days of backups RDS keeps. */
export const AWS_DATABASE_MAX_BACKUP_DAYS = 35

/** The database's availability and backups, as the installation chose them. */
export interface AwsDatabaseSettings {
	/** A synchronous standby in a second zone, which RDS fails over to. */
	readonly multiAz: boolean
	/** How many days of daily backups RDS keeps, with point-in-time recovery within them: 1 to 35. */
	readonly backupDays: number
	/** The region RDS replicates the backups to, kept as many days; `null` keeps them in the installation's alone. */
	readonly backupCopyRegion: string | null
}

/** What every installation had before these were choices. */
export const AWS_DEFAULT_DATABASE_SETTINGS: AwsDatabaseSettings = { multiAz: false, backupDays: AWS_DATABASE_BACKUP_DAYS, backupCopyRegion: null }

/** A region's name as AWS writes it (`eu-central-1`). */
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/

/** Whether `days` is a backup retention RDS takes that keeps backups at all: a whole number from 1 to 35. */
export function isAwsDatabaseBackupDays(days: number): boolean {
	return Number.isInteger(days) && days >= 1 && days <= AWS_DATABASE_MAX_BACKUP_DAYS
}

/** `settings` once checked against the installation's region, or an error naming what is of another form. */
export function checkAwsDatabaseSettings(settings: AwsDatabaseSettings, region: string): AwsDatabaseSettings {
	if (!isAwsDatabaseBackupDays(settings.backupDays)) throw new Error("aws: the database's backup days are not a whole number from 1 to 35")
	const copy = settings.backupCopyRegion
	if (copy !== null && !REGION.test(copy)) throw new Error("aws: the database's backup copy region is not a region name")
	if (copy === region) throw new Error("aws: the database's backup copy region is the installation's own; name another, or none")
	return settings
}

/** The database's subnets, one per zone: two /24s at a fixed place of the VPC's range, apart from every other subnet. */
export function awsDatabaseSubnetCidrs(network: Pick<AwsNetworkOutputs, 'vpcCidr' | 'taskSubnetCidrs' | 'balancerSubnetCidrs'>): readonly string[] {
	checkAwsNetworkLayout(network)
	const cidrs = [0, 1].map((zone) => blockAt(network.vpcCidr, (32 + zone) * 256, 24))
	const others = [...network.taskSubnetCidrs, ...network.balancerSubnetCidrs]
	if (cidrs.some((cidr) => others.some((other) => blocksOverlap(cidr, other)))) {
		throw new Error("aws: the database's subnets would overlap the tasks' or the balancers'")
	}
	return cidrs
}

const name = (value: string): JsonValue => [{ Key: 'Name', Value: value }]

/** Where the database is: its account, for the replicated backups' key, and its region. */
export interface AwsDatabaseWhere {
	readonly accountId: string
	readonly region: string
}

/** The database's stack: its subnets and subnet group, its group and the clients' group, and the instance. */
export function awsDatabaseStack(network: AwsNetworkOutputs, where: AwsDatabaseWhere, chosen: AwsDatabaseSettings): AwsStack {
	const cidrs = awsDatabaseSubnetCidrs(network)
	if (!/^\d{12}$/.test(where.accountId)) throw new Error('aws: the account id is of another form')
	const settings = checkAwsDatabaseSettings(chosen, where.region)
	const copy = settings.backupCopyRegion
	// The instance is encrypted, so its replicated backups need a key in the region they go to: the AWS-managed one.
	const replication: Record<string, JsonValue> = copy === null ? {} : {
		AutomaticBackupReplicationRegion: copy,
		AutomaticBackupReplicationKmsKeyId: `arn:aws:kms:${copy}:${where.accountId}:alias/aws/rds`,
		// Explicit: RDS takes the replica's days from `BackupRetentionPeriod` only when the replication starts.
		AutomaticBackupReplicationRetentionPeriod: settings.backupDays,
	}
	const resources: Record<string, JsonValue> = {}
	cidrs.forEach((cidr, index) => {
		resources[`DatabaseSubnet${index}`] = {
			Type: 'AWS::EC2::Subnet',
			// No route table of its own: the VPC's main table, the local route alone.
			Properties: {
				VpcId: network.vpcId,
				CidrBlock: cidr,
				AvailabilityZone: { 'Fn::Select': [index, { 'Fn::GetAZs': '' }] },
				MapPublicIpOnLaunch: false,
				Tags: name(`fabrika-database-${index}`),
			},
		}
	})
	resources['DatabaseSubnets'] = {
		Type: 'AWS::RDS::DBSubnetGroup',
		Properties: {
			// No apostrophe in any description here: EC2 takes a group's and a rule's in a-z, A-Z, 0-9, spaces and
			// `._-:/()#,@[]+=&;{}!$*` alone.
			DBSubnetGroupDescription: 'fabrika: the platform database subnets',
			SubnetIds: cidrs.map((_, index) => ({ Ref: `DatabaseSubnet${index}` })),
		},
	}
	resources['DatabaseClientGroup'] = {
		Type: 'AWS::EC2::SecurityGroup',
		Properties: {
			GroupDescription: 'fabrika: the platform services, the only database clients',
			VpcId: network.vpcId,
			// No rule of its own: it only names its members to the database's group. Its default egress is replaced too.
			// A task's groups add up, so EC2's allow-all here would open every member's egress whatever its own group
			// says; each member's own group carries its 5432 rule (`runtime.ts`).
			SecurityGroupEgress: [{ IpProtocol: '-1', CidrIp: '127.0.0.1/32', Description: 'none' }],
			Tags: name('fabrika-database-clients'),
		},
	}
	resources['DatabaseGroup'] = {
		Type: 'AWS::EC2::SecurityGroup',
		Properties: {
			GroupDescription: 'fabrika: the platform database',
			VpcId: network.vpcId,
			SecurityGroupIngress: [{
				IpProtocol: 'tcp',
				FromPort: 5432,
				ToPort: 5432,
				SourceSecurityGroupId: { 'Fn::GetAtt': ['DatabaseClientGroup', 'GroupId'] },
				Description: 'the platform services',
			}],
			// It answers; it starts nothing.
			SecurityGroupEgress: [{ IpProtocol: '-1', CidrIp: '127.0.0.1/32', Description: 'none' }],
			Tags: name('fabrika-database'),
		},
	}
	resources['Database'] = {
		Type: 'AWS::RDS::DBInstance',
		// Deleting the stack, or a change that replaces the instance, keeps a final snapshot.
		DeletionPolicy: 'Snapshot',
		UpdateReplacePolicy: 'Snapshot',
		Properties: {
			Engine: 'postgres',
			EngineVersion: AWS_DATABASE_ENGINE_VERSION,
			DBInstanceClass: AWS_DATABASE_CLASS,
			AllocatedStorage: '20',
			MaxAllocatedStorage: 100,
			StorageType: 'gp3',
			StorageEncrypted: true,
			// No initial database: the setup creates one per service, and the master works in `postgres`.
			MasterUsername: AWS_DATABASE_ADMIN,
			MasterUserPassword: `{{resolve:ssm-secure:${AWS_DATABASE_ADMIN_PASSWORD_PARAMETER}}}`,
			DBSubnetGroupName: { Ref: 'DatabaseSubnets' },
			VPCSecurityGroups: [{ 'Fn::GetAtt': ['DatabaseGroup', 'GroupId'] }],
			PubliclyAccessible: false,
			MultiAZ: settings.multiAz,
			BackupRetentionPeriod: settings.backupDays,
			...replication,
			CopyTagsToSnapshot: true,
			DeletionProtection: true,
			AutoMinorVersionUpgrade: true,
			Tags: name('fabrika'),
		},
	}
	return {
		stackName: AWS_DATABASE_STACK,
		template: {
			AWSTemplateFormatVersion: '2010-09-09',
			Description: "fabrika: the installation's database",
			Resources: resources,
			Outputs: {
				DatabaseHost: { Value: { 'Fn::GetAtt': ['Database', 'Endpoint.Address'] } },
				DatabasePort: { Value: { 'Fn::GetAtt': ['Database', 'Endpoint.Port'] } },
				DatabaseClientGroupId: { Value: { 'Fn::GetAtt': ['DatabaseClientGroup', 'GroupId'] } },
			},
		},
		tags: { 'fabrika:platform': 'database' },
	}
}

/** What the database's stack created under names AWS chose. */
export interface AwsDatabaseOutputs {
	readonly host: string
	readonly port: number
	/** The group the platform's services carry to reach the database. */
	readonly clientGroupId: string
}

/** An RDS endpoint's host: `<instance>.<id>.<region>.rds.amazonaws.com`. */
const DATABASE_HOST = /^[a-z][a-z0-9-]{0,62}\.[a-z0-9]{6,32}\.[a-z0-9-]{1,32}\.rds\.amazonaws\.com$/

/** The database's outputs as the stack answers them, or an error naming the output of another form. */
export function awsDatabaseOutputs(outputs: Readonly<Record<string, string>>): AwsDatabaseOutputs {
	const host = outputs['DatabaseHost'] ?? ''
	const port = Number(outputs['DatabasePort'] ?? '')
	const clientGroupId = outputs['DatabaseClientGroupId'] ?? ''
	if (!DATABASE_HOST.test(host)) throw new Error("aws: the database stack's DatabaseHost output is not an RDS endpoint")
	if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("aws: the database stack's DatabasePort output is not a port")
	if (!/^sg-[0-9a-f]{8,17}$/.test(clientGroupId)) throw new Error("aws: the database stack's DatabaseClientGroupId output is not a security group id")
	return { host, port, clientGroupId }
}

/**
 * The URL a service connects with: as its own user, to its own database, TLS required. It holds the password, so it
 * is built where the password is read and never printed.
 */
export function awsDatabaseUrl(outputs: AwsDatabaseOutputs, service: AwsDatabaseService, password: string): string {
	const role = awsDatabaseRole(service)
	return `postgres://${role}:${checkPassword(password, `${service}'s`)}@${outputs.host}:${outputs.port}/${role}?sslmode=require`
}

/** The master's URL, for the setup alone: to the `postgres` database, TLS required. */
export function awsDatabaseAdminUrl(outputs: AwsDatabaseOutputs, password: string): string {
	return `postgres://${AWS_DATABASE_ADMIN}:${checkPassword(password, "the master's")}@${outputs.host}:${outputs.port}/postgres?sslmode=require`
}

/**
 * One step of the setup: a statement; a probe that decides between creating an object and bringing an existing one to
 * the same state; or a check, a probe that must answer no row, which fails the setup when the state it asserts is not
 * the database's. `label` names the object and never a password, so an error can carry it.
 */
export type AwsDatabaseSetupStep =
	| { readonly kind: 'run'; readonly label: string; readonly statement: string }
	| {
		readonly kind: 'ensure'
		readonly label: string
		/** Answers a row when the object exists. */
		readonly probe: string
		readonly params: readonly string[]
		readonly create: string
		readonly update: string
	}
	| {
		readonly kind: 'check'
		readonly label: string
		/** Answers a row when the asserted state does not hold. */
		readonly probe: string
		readonly params: readonly string[]
	}

/**
 * The setup the master runs, connected to `postgres`. For each service:
 *
 * - its user, created or its password set to the parameter's, sent as a SCRAM-SHA-256 verifier so no server log or
 *   statement statistics hold the password (`scramVerifier`);
 * - the master's membership in it, with `SET` (PostgreSQL 16 and later create a database another role owns only for a
 *   role that may `SET ROLE` to it) and `INHERIT` (without it the master is not counted as the database's owner, so the
 *   `REVOKE` below would only warn and revoke nothing, and `ALTER DATABASE … OWNER` could not repair a drifted owner).
 *   The master is the operator's alone, so holding the services' privileges costs nothing;
 * - its database, owned by it;
 * - `CONNECT` and `TEMP` on that database taken from `PUBLIC`, so no other service connects to it;
 * - checks that the owner is the service's user and that `PUBLIC` holds neither, which hold whatever RDS's own changes
 *   to PostgreSQL's ownership rules do.
 *
 * Idempotent, so install and every upgrade run it whole. Role and database names are this module's own; a password is
 * letters and digits alone, and only its verifier is sent.
 */
export function awsDatabaseSetupSteps(passwords: Readonly<Record<AwsDatabaseService, string>>): readonly AwsDatabaseSetupStep[] {
	return AWS_DATABASE_SERVICES.flatMap((service): AwsDatabaseSetupStep[] => {
		const role = awsDatabaseRole(service)
		const verifier = scramVerifier(checkPassword(passwords[service], `${service}'s`))
		return [
			{
				kind: 'ensure',
				label: `the user ${role}`,
				probe: 'SELECT 1 FROM pg_roles WHERE rolname = $1',
				params: [role],
				create: `CREATE ROLE "${role}" WITH LOGIN PASSWORD '${verifier}'`,
				update: `ALTER ROLE "${role}" WITH LOGIN PASSWORD '${verifier}'`,
			},
			{ kind: 'run', label: `the master's membership in ${role}`, statement: `GRANT "${role}" TO CURRENT_USER WITH SET TRUE, INHERIT TRUE` },
			{
				kind: 'ensure',
				label: `the database ${role}`,
				probe: 'SELECT 1 FROM pg_database WHERE datname = $1',
				params: [role],
				create: `CREATE DATABASE "${role}" OWNER "${role}"`,
				update: `ALTER DATABASE "${role}" OWNER TO "${role}"`,
			},
			{ kind: 'run', label: `the database ${role} closed to others`, statement: `REVOKE ALL ON DATABASE "${role}" FROM PUBLIC` },
			{
				kind: 'check',
				label: `the owner of the database ${role}`,
				probe: 'SELECT 1 FROM pg_database WHERE datname = $1 AND datdba IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname = $1)',
				params: [role],
			},
			{
				kind: 'check',
				label: `the database ${role} closed to PUBLIC`,
				probe:
					"SELECT 1 FROM pg_database WHERE datname = $1 AND (has_database_privilege('public', datname, 'CONNECT') OR has_database_privilege('public', datname, 'TEMP'))",
				params: [role],
			},
		]
	})
}

/** The connection the setup runs on: the master's, to `postgres`, one statement at a time and outside a transaction. */
export interface AwsDatabaseSession {
	/** How many rows `text` answers with `params` bound. */
	count(text: string, params: readonly string[]): Promise<number>
	/** Runs one statement that takes no parameter. */
	execute(statement: string): Promise<void>
}

/** A SQLSTATE: five digits or upper-case letters, which never carry a statement's text. */
const SQLSTATE = /^[0-9A-Z]{5}$/

/** The SQLSTATE a driver's error carries (Bun's PostgreSQL client in `errno`, others in `code`), or `null`. */
function sqlState(error: unknown): string | null {
	if (typeof error !== 'object' || error === null) return null
	for (const field of ['errno', 'code']) {
		const value: unknown = Reflect.get(error, field)
		if (typeof value === 'string' && SQLSTATE.test(value)) return value
	}
	return null
}

/**
 * Runs the setup's steps in order. A failing step is reported by its label and the driver's SQLSTATE alone: a
 * statement carries a verifier, and a driver's error may quote it. A check that answers a row fails the setup.
 */
export async function runAwsDatabaseSetup(session: AwsDatabaseSession, steps: readonly AwsDatabaseSetupStep[]): Promise<void> {
	for (const step of steps) {
		let held = true
		try {
			if (step.kind === 'run') await session.execute(step.statement)
			else if (step.kind === 'ensure') await session.execute((await session.count(step.probe, step.params)) > 0 ? step.update : step.create)
			else held = (await session.count(step.probe, step.params)) === 0
		} catch (error) {
			const state = sqlState(error)
			throw new Error(`aws: the database setup failed at ${step.label}${state === null ? '' : ` (SQLSTATE ${state})`}`)
		}
		if (!held) throw new Error(`aws: the database setup's check of ${step.label} does not hold`)
	}
}

/** The setup's session over a Bun PostgreSQL client: the master's, to `postgres`, outside a transaction. */
export function awsDatabaseSession(sql: SQL): AwsDatabaseSession {
	return {
		async count(text, params) {
			const rows: unknown = await sql.unsafe(text, [...params])
			return Array.isArray(rows) ? rows.length : 0
		},
		async execute(statement) {
			await sql.unsafe(statement)
		},
	}
}
