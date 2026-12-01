// The RDS calls the operator's `platform restore` makes, over the query protocol (`query.ts`): read one instance,
// restore one to a point in time, and modify one (its identifier, its backup retention). Nothing here reads an error's
// message: an instance's absence is RDS's `DBInstanceNotFound` code alone.
//
// - Every identifier is checked before anything is sent: RDS's form, 1 to 63 letters, digits and single hyphens,
//   starting with a letter.
// - A status RDS documents is read into one of three kinds: `available`, `failed` (one an operator must repair: a
//   restore that cannot finish, storage that is full, a key it lost, an instance stopped or being deleted) and `busy`
//   (every other documented one, which settles by itself). A status of another form is `invalid_answer`.
// - Every modification is applied at once (`ApplyImmediately`): a restore waits for no maintenance window.
//
// UNVERIFIED: the actions, their parameters (`VpcSecurityGroupIds.VpcSecurityGroupId.N`, `Tags.Tag.N.Key`), the
// answers' element names, the error code and the statuses follow RDS's API reference; none was checked against an
// account.

import { awsQueryClient, RDS } from './query'
import { type AwsClientOptions, AwsError } from './transport'
import { xmlChildren, type XmlElement, xmlOne, xmlOptional, xmlText } from './xml'

/** An instance's identifier: a letter, then letters, digits and single hyphens, at most 63, not ending in a hyphen. */
export const DB_INSTANCE_ID = /^[a-zA-Z](?:-?[a-zA-Z0-9]){0,62}$/
const SUBNET_GROUP = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,254}$/
const PARAMETER_GROUP = /^[a-zA-Z][a-zA-Z0-9.-]{0,254}$/
const SECURITY_GROUP = /^sg-[0-9a-f]{8,17}$/
const INSTANCE_CLASS = /^db\.[a-z0-9]{1,16}\.[a-z0-9]{1,16}$/
const STORAGE_TYPE = /^(?:standard|gp2|gp3|io1|io2)$/
const RESOURCE_ID = /^db-[A-Z0-9]{10,64}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/
/** At most this many security groups on one instance, and tags on one restore: RDS's quotas. */
const MAX_SECURITY_GROUPS = 5
const MAX_TAGS = 50

/** The statuses that settle by themselves, and the ones an operator must repair, as RDS's user guide lists them. */
const BUSY = new Set([
	'backing-up',
	'configuring-enhanced-monitoring',
	'configuring-iam-database-auth',
	'configuring-log-exports',
	'converting-to-vpc',
	'creating',
	'maintenance',
	'modifying',
	'moving-to-vpc',
	'rebooting',
	'renaming',
	'resetting-master-credentials',
	'starting',
	'storage-config-upgrade',
	'storage-initialization',
	'storage-optimization',
	'upgrading',
])
const FAILED = new Set([
	'delete-precheck',
	'deleting',
	'failed',
	'inaccessible-encryption-credentials',
	'inaccessible-encryption-credentials-recoverable',
	'incompatible-network',
	'incompatible-option-group',
	'incompatible-parameters',
	'incompatible-restore',
	'insufficient-capacity',
	'restore-error',
	'stopped',
	'stopping',
	'storage-full',
])

export type DbInstanceState = 'available' | 'busy' | 'failed'

/** One instance as the restore reads it: what a restored copy is made like, and what tells two copies apart. */
export interface DbInstance {
	readonly identifier: string
	/** RDS's own id of the instance, which a rename keeps. */
	readonly resourceId: string
	readonly status: string
	readonly state: DbInstanceState
	readonly instanceClass: string
	readonly subnetGroup: string
	readonly securityGroupIds: readonly string[]
	readonly parameterGroup: string | null
	readonly storageType: string
	readonly maxAllocatedStorage: number | null
	readonly multiAz: boolean
	readonly publiclyAccessible: boolean
	readonly autoMinorVersionUpgrade: boolean
	readonly deletionProtection: boolean
	readonly backupRetentionDays: number
	/** The latest time a point-in-time restore can reach; `null` while RDS has none (a new instance, backups off). */
	readonly latestRestorableTime: Date | null
	/** The endpoint's host, `null` while it is created or renamed. */
	readonly host: string | null
}

/** A copy of `source` as it was at `restoreTime`, made like `like`, under `target`. */
export interface DbPointInTimeRestore {
	readonly source: string
	readonly target: string
	readonly restoreTime: Date
	readonly like: DbInstance
	readonly tags: Readonly<Record<string, string>>
}

export interface RdsInstances {
	/** The instance `identifier`, `null` when RDS has none of that name. */
	describeInstance(identifier: string, signal?: AbortSignal): Promise<DbInstance | null>
	/** Starts the restore; answers the new instance as RDS first describes it. */
	restoreToPointInTime(restore: DbPointInTimeRestore, signal?: AbortSignal): Promise<DbInstance>
	/** Starts renaming `identifier` to `to`, applied at once. */
	renameInstance(identifier: string, to: string, signal?: AbortSignal): Promise<void>
	/** Starts setting the instance's backup retention to `days`, applied at once. */
	setBackupRetention(identifier: string, days: number, signal?: AbortSignal): Promise<void>
}

function refuse(operation: string): never {
	throw new AwsError(operation, 'invalid_request', 0, null, false)
}

const bool = (element: XmlElement, name: string): boolean => {
	const text = xmlText(element, name)
	if (text !== 'true' && text !== 'false') throw new Error(`${name} is not a boolean`)
	return text === 'true'
}

function matching(element: XmlElement, name: string, form: RegExp): string {
	const text = xmlText(element, name) ?? ''
	if (!form.test(text)) throw new Error(`${name} of another form`)
	return text
}

/** One `DBInstance` element, strictly. */
export function readDbInstance(element: XmlElement): DbInstance {
	const status = matching(element, 'DBInstanceStatus', /^[a-z][a-z-]{0,63}$/)
	const state: DbInstanceState | null = status === 'available' ? 'available' : BUSY.has(status) ? 'busy' : FAILED.has(status) ? 'failed' : null
	if (state === null) throw new Error('a status of another form')
	const groups = xmlOptional(element, 'VpcSecurityGroups')
	const memberships = groups === null ? [] : xmlChildren(groups, 'VpcSecurityGroupMembership')
	if (memberships.length > MAX_SECURITY_GROUPS) throw new Error('more security groups than RDS takes')
	const securityGroupIds = memberships.map((membership) => matching(membership, 'VpcSecurityGroupId', SECURITY_GROUP))
	const parameterGroups = xmlOptional(element, 'DBParameterGroups')
	const [parameterGroup, ...moreGroups] = parameterGroups === null ? [] : xmlChildren(parameterGroups, 'DBParameterGroup')
	if (moreGroups.length > 0) throw new Error('more than one parameter group')
	const max = xmlText(element, 'MaxAllocatedStorage')
	const maxAllocatedStorage = max === null ? null : Number(max)
	if (maxAllocatedStorage !== null && (!Number.isInteger(maxAllocatedStorage) || maxAllocatedStorage < 1)) throw new Error('a storage of another form')
	const days = Number(xmlText(element, 'BackupRetentionPeriod') ?? '')
	if (!Number.isInteger(days) || days < 0 || days > 35) throw new Error('a retention of another form')
	const latest = xmlText(element, 'LatestRestorableTime')
	if (latest !== null && !TIMESTAMP.test(latest)) throw new Error('a time of another form')
	const endpoint = xmlOptional(element, 'Endpoint')
	const host = endpoint === null ? null : xmlText(endpoint, 'Address')
	if (host !== null && !/^[a-z0-9.-]{1,253}$/.test(host)) throw new Error('a host of another form')
	return {
		identifier: matching(element, 'DBInstanceIdentifier', DB_INSTANCE_ID),
		resourceId: matching(element, 'DbiResourceId', RESOURCE_ID),
		status,
		state,
		instanceClass: matching(element, 'DBInstanceClass', INSTANCE_CLASS),
		subnetGroup: matching(xmlOne(element, 'DBSubnetGroup'), 'DBSubnetGroupName', SUBNET_GROUP),
		securityGroupIds,
		parameterGroup: parameterGroup === undefined ? null : matching(parameterGroup, 'DBParameterGroupName', PARAMETER_GROUP),
		storageType: matching(element, 'StorageType', STORAGE_TYPE),
		maxAllocatedStorage,
		multiAz: bool(element, 'MultiAZ'),
		publiclyAccessible: bool(element, 'PubliclyAccessible'),
		autoMinorVersionUpgrade: bool(element, 'AutoMinorVersionUpgrade'),
		deletionProtection: bool(element, 'DeletionProtection'),
		backupRetentionDays: days,
		latestRestorableTime: latest === null ? null : new Date(latest),
		host,
	}
}

/** The one `DBInstance` an answer that describes an instance holds. */
function oneInstance(result: XmlElement | null): DbInstance {
	if (result === null) throw new Error('no result')
	return readDbInstance(xmlOne(result, 'DBInstance'))
}

/** RDS's time form: UTC, whole seconds. */
export function rdsTime(time: Date): string {
	return time.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function rdsInstances(options: AwsClientOptions): RdsInstances {
	const query = awsQueryClient(RDS, options)
	return {
		async describeInstance(identifier, signal) {
			const operation = 'DescribeDBInstances'
			if (!DB_INSTANCE_ID.test(identifier)) refuse(operation)
			try {
				return await query.call(operation, { DBInstanceIdentifier: identifier }, (result) => {
					const listed = result === null ? null : xmlOptional(result, 'DBInstances')
					const [only, ...more] = listed === null ? [] : xmlChildren(listed, 'DBInstance')
					if (only === undefined || more.length > 0) throw new Error('not one instance')
					const instance = readDbInstance(only)
					// An answer about another instance is no answer about this one (identifiers compare without case).
					if (instance.identifier.toLowerCase() !== identifier.toLowerCase()) throw new Error('another instance')
					return instance
				}, signal)
			} catch (error) {
				if (error instanceof AwsError && error.code === 'DBInstanceNotFound') return null
				throw error
			}
		},

		async restoreToPointInTime(restore, signal) {
			const operation = 'RestoreDBInstanceToPointInTime'
			const { like } = restore
			if (!DB_INSTANCE_ID.test(restore.source) || !DB_INSTANCE_ID.test(restore.target)) refuse(operation)
			if (Number.isNaN(restore.restoreTime.getTime())) refuse(operation)
			const tags = Object.entries(restore.tags)
			if (
				tags.length > MAX_TAGS || tags.some(([key, value]) => !/^[A-Za-z0-9 _.:/=+@-]{1,128}$/.test(key) || key.startsWith('aws:') || value.length > 256)
			) {
				refuse(operation)
			}
			const parameters: Record<string, string> = {
				SourceDBInstanceIdentifier: restore.source,
				TargetDBInstanceIdentifier: restore.target,
				RestoreTime: rdsTime(restore.restoreTime),
				DBInstanceClass: like.instanceClass,
				DBSubnetGroupName: like.subnetGroup,
				MultiAZ: String(like.multiAz),
				PubliclyAccessible: String(like.publiclyAccessible),
				AutoMinorVersionUpgrade: String(like.autoMinorVersionUpgrade),
				StorageType: like.storageType,
				DeletionProtection: String(like.deletionProtection),
				CopyTagsToSnapshot: 'true',
			}
			if (like.parameterGroup !== null) parameters['DBParameterGroupName'] = like.parameterGroup
			if (like.maxAllocatedStorage !== null) parameters['MaxAllocatedStorage'] = String(like.maxAllocatedStorage)
			like.securityGroupIds.forEach((id, index) => {
				parameters[`VpcSecurityGroupIds.VpcSecurityGroupId.${index + 1}`] = id
			})
			tags.forEach(([key, value], index) => {
				parameters[`Tags.Tag.${index + 1}.Key`] = key
				parameters[`Tags.Tag.${index + 1}.Value`] = value
			})
			const created = await query.call(operation, parameters, oneInstance, signal)
			if (created.identifier.toLowerCase() !== restore.target.toLowerCase()) throw new AwsError(operation, 'invalid_answer', 200, null, false)
			return created
		},

		async renameInstance(identifier, to, signal) {
			const operation = 'ModifyDBInstance'
			if (!DB_INSTANCE_ID.test(identifier) || !DB_INSTANCE_ID.test(to)) refuse(operation)
			await query.call(operation, { DBInstanceIdentifier: identifier, NewDBInstanceIdentifier: to, ApplyImmediately: 'true' }, oneInstance, signal)
		},

		async setBackupRetention(identifier, days, signal) {
			const operation = 'ModifyDBInstance'
			if (!DB_INSTANCE_ID.test(identifier) || !Number.isInteger(days) || days < 1 || days > 35) refuse(operation)
			await query.call(
				operation,
				{ DBInstanceIdentifier: identifier, BackupRetentionPeriod: String(days), ApplyImmediately: 'true' },
				oneInstance,
				signal,
			)
		},
	}
}
