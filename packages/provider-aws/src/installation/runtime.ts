// The platform services' foundation (the AWS idea's checklist, step 11, the services' step): what the task
// definitions of IAM, Control, Operations, the platform proxy and the database setup name, from one stack the operator
// applies before the access stack and the services.
//
// - **One task, one identity.** Each task family (`fabrika_platform_<task>`) has an execution role of its own, which
//   pulls its own image, writes its own log group and reads its own parameters alone: `/fabrika/platform/<task>/*`. A
//   secret two services share (IAM's RPC key, the proxy key, the sync key) is written once per reader under each one's
//   path, so no role reads another's. A service's database URL is one of its own parameters, which the operator's
//   command derives from the service's password under the database's path and is the only writer of. The setup alone
//   reads the database's path: the master's password, and the services' passwords, which it sets.
// - **The task roles.** Control's is the access stack's (`fabrika-control`); Operations' reaches its blob bucket alone;
//   IAM's holds nothing but, with an SES identity, sending mail as it (`mail.ts`); the proxy and the setup call no
//   AWS API and take none.
// - **One security group per task, rules exact.** The platform proxy admits only the platform balancer's group, on its
//   request and health ports, and dials the three services on their port. Each service admits only who calls it: IAM
//   the proxy, Control (its RPC) and Operations (its RPC); Control the proxy and IAM (the mail relay); Operations the
//   proxy and Control (the catalog sync). Every service and the setup reach the database's subnets on 5432 and the
//   internet on 443 (AWS's endpoints, GitHub, the OIDC provider, the platform's own public hosts), nothing else. Each
//   group's default egress is replaced, as the database's is.
// - **Service Connect of its own.** The services address each other as `iam:3000`, `control:3000` and
//   `operations:3000` in the `fabrika-platform` namespace, as on Zerops. Control's role is denied naming it on any
//   service it creates or updates (`access.ts`, by its ARN, an output here), so no application's task joins it.
// - **Two buckets**, private and TLS only: Control's run logs, which the access stack grants Control's role, and
//   Operations' blobs. With versioning on (an installation's choice), an object overwritten or deleted keeps its earlier
//   version as many days as the database keeps its backups, so the blobs can be recovered as far back as the database.
//   No role holds `s3:DeleteObjectVersion`: a task's delete leaves a delete marker. S3 never takes a versioned bucket
//   back to unversioned, so versioning turned off is suspended, and the earlier versions still expire.
//
// Everything is under `fabrika/platform/`, `fabrika-platform-` and `fabrika_platform_`, out of Control's reach, and no
// resource carries a tag key Control's grants read.
//
// UNVERIFIED: the resources' properties follow the CloudFormation reference (the lifecycle rule's noncurrent expiration
// beside `ExpiredObjectDeleteMarker` among them), and that the VPC's DNS resolver is
// reached whatever a task's group allows follows the VPC documentation; none was checked against an account.

import { PLATFORM_PROXY_HEALTH_PORT, PLATFORM_PROXY_PORT, PLATFORM_SERVICE_PORT } from '@fabrika/installation-init'
import type { JsonValue } from '@fabrika/provider-contract'
import { checkLogRetentionDays } from '../aws/logs'
import { isNetworkAddress, VPC_CIDR } from '../cidr'
import { allow, policy, trust } from '../environment-stack'
import type { AwsStack } from '../stack'
import { AWS_PLATFORM_FAMILY_PREFIX, AWS_PLATFORM_NAMESPACE, AWS_PLATFORM_PATH, awsPlatformBoundaryArn, awsRunLogsBucket } from './access'
import type { AwsBalancersOutputs } from './balancers'
import { AWS_DATABASE_PARAMETERS, awsDatabaseSubnetCidrs, isAwsDatabaseBackupDays } from './database'
import { AWS_PLATFORM_PROXY_REPOSITORY, AWS_SERVICES_REPOSITORY } from './images'
import { awsSesSendStatement } from './mail'
import type { AwsNetworkOutputs } from './network'

/** The foundation's stack: under `fabrika-platform-`, which no grant of Control's role names. */
export const AWS_RUNTIME_STACK = 'fabrika-platform-runtime'
export { AWS_PLATFORM_NAMESPACE, awsRunLogsBucket }
/** The port IAM, Control and Operations listen on: the installation model's (ADR-0092), as on Zerops. */
export const AWS_PLATFORM_SERVICE_PORT = PLATFORM_SERVICE_PORT
/** The platform proxy's request port and its health route's, as a namespace proxy's: the installation model's. */
export const AWS_PLATFORM_PROXY_PORT = PLATFORM_PROXY_PORT
export const AWS_PLATFORM_PROXY_HEALTH_PORT = PLATFORM_PROXY_HEALTH_PORT
const POSTGRES_PORT = 5432
const HTTPS_PORT = 443

/** A task of the platform's: the three services, their proxy, and the database setup. */
export type AwsPlatformTask = 'iam' | 'control' | 'operations' | 'proxy' | 'setup'
export const AWS_PLATFORM_TASKS: readonly AwsPlatformTask[] = ['iam', 'control', 'operations', 'proxy', 'setup']
/** The three services: each a long-running ECS service with a database of its own. */
export type AwsPlatformServiceTask = 'iam' | 'control' | 'operations'
export const AWS_PLATFORM_SERVICE_TASKS: readonly AwsPlatformServiceTask[] = ['iam', 'control', 'operations']
const SERVICE_TASKS = AWS_PLATFORM_SERVICE_TASKS

/** A task's family: under the prefix Control is denied every task definition action on. */
export function awsPlatformTaskFamily(task: AwsPlatformTask): string {
	return `${AWS_PLATFORM_FAMILY_PREFIX}${task}`
}

/** The Parameter Store path a task's own variables and secrets are written under, which its execution role alone reads. */
export function awsPlatformParameters(task: AwsPlatformTask): string {
	return `${AWS_PLATFORM_PATH}${task}/`
}

/** A task's log group. */
export function awsPlatformLogGroup(task: AwsPlatformTask): string {
	return `/fabrika/platform/${task}`
}

/** A task's execution role, under the platform's path. */
export function awsPlatformExecutionRole(task: AwsPlatformTask): string {
	return `fabrika-platform-${task}-execution`
}

/** Operations' task role. */
export const AWS_OPERATIONS_TASK_ROLE = 'fabrika-platform-operations'
/** IAM's task role: it appends to the audit export's stream and, with an SES identity, sends mail as it. */
export const AWS_IAM_TASK_ROLE = 'fabrika-platform-iam'
/**
 * The audit export's log group and its one stream (IAM's `FABRIKA_IAM_AUDIT_EXPORT`, ADR-0094). Outside the prefixes
 * whose retention a run converges, and with no retention of its own: it keeps the records after IAM prunes them.
 */
export const AWS_IAM_AUDIT_LOG_GROUP = '/fabrika/audit/iam'
export const AWS_IAM_AUDIT_LOG_STREAM = 'export'
/** The prefix of every log group the platform's boundary keeps from deletion and from a change of retention. */
export const AWS_AUDIT_LOG_GROUP_PREFIX = '/fabrika/audit/'
/** The prefix IAM exports under in the audit bucket (`awsAuditBucket`, the ceilings stack's, ADR-0094). */
export const AWS_AUDIT_BUCKET_PREFIX = 'iam/'

/** IAM's task role, the one principal that writes the audit export (`ceilings.ts` refuses every other). */
export function awsIamTaskRoleArn(accountId: string): string {
	return `arn:aws:iam::${accountId}:role${AWS_PLATFORM_PATH}${AWS_IAM_TASK_ROLE}`
}

/** The audit bucket under Object Lock, which the ceilings stack makes where the operator chose one. */
export function awsAuditBucket(accountId: string): string {
	return `fabrika-audit-${accountId}`
}

/** Operations' blob bucket. */
export function awsOperationsBucket(accountId: string): string {
	return `fabrika-operations-${accountId}`
}

export interface AwsRuntimeInput {
	readonly accountId: string
	readonly region: string
	/** The platform's network (`network.ts`), the only one any of these tasks runs in. */
	readonly platform: AwsNetworkOutputs
	/**
	 * What the platform proxy admits, and nothing else: the platform balancer's group while there is one, and the shared
	 * balancer's subnets in the applications' VPC, over the peering, while there is that (`balancers.ts`). At least one.
	 */
	readonly balancers: Pick<AwsBalancersOutputs, 'platformBalancerGroupId'> & { readonly sharedBalancerSubnetCidrs?: readonly string[] }
	/** How long each task's log group keeps its events: the installation's retention. */
	readonly logRetentionDays: number
	/** The SES identity IAM may send as (`mail.ts`): with one, IAM's task role holds that grant alone. */
	readonly sesIdentity?: string
	/** The two buckets' versioning. */
	readonly bucketVersioning: AwsBucketVersioning
	/** How many days an overwritten or deleted object's earlier version is kept: the database's backup days. */
	readonly noncurrentVersionDays: number
	/** Whether the ceilings stack holds the audit bucket, which IAM then exports to (`awsAuditBucket`). */
	readonly auditBucket: boolean
}

/**
 * The platform's buckets' versioning: never turned on, on, or turned off after it was on, which S3 keeps as suspended
 * (a versioned bucket never returns to unversioned).
 */
export type AwsBucketVersioning = 'off' | 'on' | 'suspended'

/** An account id and a region as AWS names them, the forms every stack of the platform checks. */
export const AWS_ACCOUNT_ID_FORM = /^\d{12}$/
export const AWS_REGION_FORM = /^[a-z]{2}(?:-[a-z]+)+-\d$/
const SECURITY_GROUP_ID = /^sg-[0-9a-f]{8,17}$/

const GROUPS: Readonly<Record<AwsPlatformTask, string>> = {
	iam: 'IamGroup',
	control: 'ControlGroup',
	operations: 'OperationsGroup',
	proxy: 'ProxyGroup',
	setup: 'SetupGroup',
}

const name = (value: string): JsonValue => [{ Key: 'Name', Value: value }]
const groupId = (task: AwsPlatformTask): JsonValue => ({ 'Fn::GetAtt': [GROUPS[task], 'GroupId'] })

/**
 * A grant on a bucket of this account alone (`s3:ResourceAccount`): a bucket's name is global, so a grant by name would
 * reach another account's bucket of that name if this one were ever gone.
 */
function ownBucket(actions: readonly string[], resources: readonly string[], accountId: string): JsonValue {
	return { Effect: 'Allow', Action: [...actions], Resource: [...resources], Condition: { StringEquals: { 's3:ResourceAccount': accountId } } }
}

/** A bucket's versioning and the lifecycle rule that expires its earlier versions; nothing for a bucket never versioned. */
function versioningProperties(versioning: AwsBucketVersioning, noncurrentDays: number): Record<string, JsonValue> {
	if (versioning === 'off') return {}
	return {
		VersioningConfiguration: { Status: versioning === 'on' ? 'Enabled' : 'Suspended' },
		LifecycleConfiguration: {
			Rules: [{ Id: 'versions', Status: 'Enabled', NoncurrentVersionExpiration: { NoncurrentDays: noncurrentDays }, ExpiredObjectDeleteMarker: true }],
		},
	}
}

/** The private, TLS-only, encrypted bucket `bucket`, with `properties` and the bucket policy's `statements` beside its own. */
export function awsPrivateBucketResources(
	logical: string,
	bucket: string,
	properties: Record<string, JsonValue>,
	statements: readonly JsonValue[] = [],
): Record<string, JsonValue> {
	return {
		[logical]: {
			Type: 'AWS::S3::Bucket',
			// Kept when the stack goes: its name is global and predictable, so a deleted one could be another account's next.
			DeletionPolicy: 'Retain',
			UpdateReplacePolicy: 'Retain',
			Properties: {
				BucketName: bucket,
				PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
				OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
				BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
				...properties,
			},
		},
		[`${logical}Policy`]: {
			Type: 'AWS::S3::BucketPolicy',
			Properties: {
				Bucket: { Ref: logical },
				PolicyDocument: {
					Version: '2012-10-17',
					Statement: [{
						Effect: 'Deny',
						Principal: '*',
						Action: 's3:*',
						Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`],
						Condition: { Bool: { 'aws:SecureTransport': 'false' } },
					}, ...statements],
				},
			},
		},
	}
}

/** The foundation's stack: the namespace, the groups and their rules, the log groups, the roles and the buckets. */
export function awsRuntimeStack(input: AwsRuntimeInput): AwsStack {
	const { accountId: a, region: r, platform } = input
	if (!AWS_ACCOUNT_ID_FORM.test(a) || !AWS_REGION_FORM.test(r)) throw new Error('aws: the account id or region is of another form')
	const { platformBalancerGroupId, sharedBalancerSubnetCidrs } = input.balancers
	if (platformBalancerGroupId !== undefined && !SECURITY_GROUP_ID.test(platformBalancerGroupId)) {
		throw new Error("aws: the platform balancer's group id is of another form")
	}
	if (sharedBalancerSubnetCidrs !== undefined && !sharedBalancerSubnetCidrs.every((cidr) => VPC_CIDR.test(cidr) && isNetworkAddress(cidr))) {
		throw new Error("aws: the shared balancer's subnets are not network ranges")
	}
	if (platformBalancerGroupId === undefined && sharedBalancerSubnetCidrs === undefined) {
		throw new Error('aws: the platform proxy is admitted from no balancer')
	}
	const databaseSubnets = awsDatabaseSubnetCidrs(platform)
	const logRetentionDays = checkLogRetentionDays(input.logRetentionDays)
	if (!isAwsDatabaseBackupDays(input.noncurrentVersionDays)) throw new Error("aws: the buckets' earlier versions are not kept 1 to 35 days")
	const versioning = versioningProperties(input.bucketVersioning, input.noncurrentVersionDays)
	const resources: Record<string, JsonValue> = {
		Namespace: {
			Type: 'AWS::ServiceDiscovery::HttpNamespace',
			Properties: { Name: AWS_PLATFORM_NAMESPACE, Description: 'fabrika: the platform services' },
		},
	}

	for (const task of AWS_PLATFORM_TASKS) {
		resources[GROUPS[task]] = {
			Type: 'AWS::EC2::SecurityGroup',
			Properties: {
				// No apostrophe in any description here: EC2 takes a group's and a rule's in a-z, A-Z, 0-9, spaces and
				// `._-:/()#,@[]+=&;{}!$*` alone.
				GroupDescription: `fabrika: the platform ${task} task`,
				VpcId: platform.vpcId,
				// The default egress replaced: the rules below are all it reaches.
				SecurityGroupEgress: [{ IpProtocol: '-1', CidrIp: '127.0.0.1/32', Description: 'none' }],
				Tags: name(`fabrika-platform-${task}`),
			},
		}
	}

	let rule = 0
	const ingress = (task: AwsPlatformTask, port: number, source: JsonValue, description: string): void => {
		resources[`Ingress${rule++}`] = {
			Type: 'AWS::EC2::SecurityGroupIngress',
			Properties: { GroupId: groupId(task), IpProtocol: 'tcp', FromPort: port, ToPort: port, SourceSecurityGroupId: source, Description: description },
		}
	}
	const egress = (task: AwsPlatformTask, port: number, to: { readonly group: JsonValue } | { readonly cidr: string }, description: string): void => {
		resources[`Egress${rule++}`] = {
			Type: 'AWS::EC2::SecurityGroupEgress',
			Properties: {
				GroupId: groupId(task),
				IpProtocol: 'tcp',
				FromPort: port,
				ToPort: port,
				...('group' in to ? { DestinationSecurityGroupId: to.group } : { CidrIp: to.cidr }),
				Description: description,
			},
		}
	}
	/** `from` dials `to` on the services' port: one egress rule on the caller and one ingress rule on the callee. */
	const dials = (from: AwsPlatformTask, to: AwsPlatformServiceTask, why: string): void => {
		egress(from, AWS_PLATFORM_SERVICE_PORT, { group: groupId(to) }, `to ${to}, ${why}`)
		ingress(to, AWS_PLATFORM_SERVICE_PORT, groupId(from), `from ${from}, ${why}`)
	}

	// The platform proxy: from the balancers alone, to the three services. The platform balancer's rules keep their
	// logical ids, so a stack that gains or loses the shared balancer's renames none of the others.
	for (const port of [AWS_PLATFORM_PROXY_PORT, AWS_PLATFORM_PROXY_HEALTH_PORT]) {
		if (platformBalancerGroupId === undefined) {
			rule += 1
			continue
		}
		ingress('proxy', port, platformBalancerGroupId, port === AWS_PLATFORM_PROXY_PORT ? 'the platform balancer' : 'the balancer health checks')
	} // The shared balancer's nodes sit in the applications' VPC, whose groups a rule here does not name, so their subnets
	// are admitted: nothing but the balancers' nodes runs in them (`network.ts`), and the platform's VPC routes back to
	// them alone (`balancers.ts`). An application's task, though its VPC routes to the peering, is admitted by no rule.

	;(sharedBalancerSubnetCidrs ?? []).forEach((cidr, index) => {
		for (const port of [AWS_PLATFORM_PROXY_PORT, AWS_PLATFORM_PROXY_HEALTH_PORT]) {
			resources[`SharedBalancerIngress${index}${port === AWS_PLATFORM_PROXY_PORT ? 'Requests' : 'Health'}`] = {
				Type: 'AWS::EC2::SecurityGroupIngress',
				Properties: {
					GroupId: groupId('proxy'),
					IpProtocol: 'tcp',
					FromPort: port,
					ToPort: port,
					CidrIp: cidr,
					Description: port === AWS_PLATFORM_PROXY_PORT ? 'the shared balancer' : 'the shared balancer health checks',
				},
			}
		}
	})
	for (const service of SERVICE_TASKS) dials('proxy', service, 'behind the proxy')
	dials('control', 'iam', 'its RPC')
	dials('operations', 'iam', 'its RPC')
	dials('iam', 'control', 'the mail relay')
	dials('control', 'operations', 'the catalog sync')
	// Everyone: the internet on HTTPS; the services and the setup the database's subnets.
	for (const task of AWS_PLATFORM_TASKS) egress(task, HTTPS_PORT, { cidr: '0.0.0.0/0' }, 'HTTPS')
	for (const task of [...SERVICE_TASKS, 'setup'] satisfies AwsPlatformTask[]) {
		for (const cidr of databaseSubnets) egress(task, POSTGRES_PORT, { cidr }, 'the database')
	}

	const repository = (name: string) => `arn:aws:ecr:${r}:${a}:repository/${name}`
	const parameter = (path: string) => `arn:aws:ssm:${r}:${a}:parameter${path}`
	for (const task of AWS_PLATFORM_TASKS) {
		const logGroup = awsPlatformLogGroup(task)
		resources[`${GROUPS[task].replace('Group', '')}LogGroup`] = {
			Type: 'AWS::Logs::LogGroup',
			Properties: { LogGroupName: logGroup, RetentionInDays: logRetentionDays },
		}
		const parameters = [parameter(`${awsPlatformParameters(task)}*`)]
		// A service reads its whole database URL from its own path; the setup alone reads the database's path.
		if (task === 'setup') parameters.push(parameter(`${AWS_DATABASE_PARAMETERS}*`))
		resources[`${GROUPS[task].replace('Group', '')}ExecutionRole`] = {
			Type: 'AWS::IAM::Role',
			Properties: {
				RoleName: awsPlatformExecutionRole(task),
				Path: AWS_PLATFORM_PATH,
				PermissionsBoundary: awsPlatformBoundaryArn(a),
				AssumeRolePolicyDocument: trust('ecs-tasks.amazonaws.com', a, { like: `arn:aws:ecs:${r}:${a}:*` }),
				Policies: [
					policy('execution', [
						allow(['ecr:GetAuthorizationToken'], ['*']),
						allow(
							['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage'],
							[repository(task === 'proxy' ? AWS_PLATFORM_PROXY_REPOSITORY : AWS_SERVICES_REPOSITORY)],
						),
						allow(['logs:CreateLogStream', 'logs:PutLogEvents'], [`arn:aws:logs:${r}:${a}:log-group:${logGroup}:*`]),
						allow(['ssm:GetParameters'], parameters),
					]),
				],
			},
		}
	}

	Object.assign(
		resources,
		awsPrivateBucketResources('RunLogsBucket', awsRunLogsBucket(a), versioning),
		awsPrivateBucketResources('OperationsBucket', awsOperationsBucket(a), versioning),
	)
	resources['OperationsTaskRole'] = {
		Type: 'AWS::IAM::Role',
		Properties: {
			RoleName: AWS_OPERATIONS_TASK_ROLE,
			Path: AWS_PLATFORM_PATH,
			PermissionsBoundary: awsPlatformBoundaryArn(a),
			AssumeRolePolicyDocument: trust('ecs-tasks.amazonaws.com', a, { like: `arn:aws:ecs:${r}:${a}:*` }),
			Policies: [
				policy('blobs', [
					ownBucket(['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'], [`arn:aws:s3:::${awsOperationsBucket(a)}/*`], a),
					ownBucket(['s3:ListBucket'], [`arn:aws:s3:::${awsOperationsBucket(a)}`], a),
				]),
			],
		},
	}

	// Kept when the stack goes, like the buckets: it is the copy that outlives the database.
	resources['IamAuditLogGroup'] = {
		Type: 'AWS::Logs::LogGroup',
		DeletionPolicy: 'Retain',
		UpdateReplacePolicy: 'Retain',
		// Deletion protection refuses a deletion by anyone until it is turned off; the boundary keeps the platform's roles
		// from deleting it at all (`ceilings.ts`).
		Properties: { LogGroupName: AWS_IAM_AUDIT_LOG_GROUP, DeletionProtectionEnabled: true },
	}
	resources['IamAuditLogStream'] = {
		Type: 'AWS::Logs::LogStream',
		// Its events are the copy: deleting the stream deletes them, whatever the group keeps.
		DeletionPolicy: 'Retain',
		UpdateReplacePolicy: 'Retain',
		Properties: { LogGroupName: { Ref: 'IamAuditLogGroup' }, LogStreamName: AWS_IAM_AUDIT_LOG_STREAM },
	}
	// Always there, so IAM's task definition always names a role that exists: removing the mail grant drops that policy
	// alone, and an IAM task ECS starts meanwhile still gets its role, whatever stack of the run comes between.
	resources['IamTaskRole'] = {
		Type: 'AWS::IAM::Role',
		Properties: {
			RoleName: AWS_IAM_TASK_ROLE,
			Path: AWS_PLATFORM_PATH,
			PermissionsBoundary: awsPlatformBoundaryArn(a),
			AssumeRolePolicyDocument: trust('ecs-tasks.amazonaws.com', a, { like: `arn:aws:ecs:${r}:${a}:*` }),
			Policies: [
				// Appending and reading the stream's last event (IAM's restart reads it back); never deleting either.
				policy('audit-export', [
					allow(
						['logs:PutLogEvents', 'logs:GetLogEvents'],
						[`arn:aws:logs:${r}:${a}:log-group:${AWS_IAM_AUDIT_LOG_GROUP}:log-stream:${AWS_IAM_AUDIT_LOG_STREAM}`],
					),
				]),
				// Writing and reading its own prefix of the audit bucket; Object Lock keeps every object, so it deletes nothing.
				...(input.auditBucket
					? [policy('audit-bucket', [
						ownBucket(['s3:PutObject', 's3:GetObject'], [`arn:aws:s3:::${awsAuditBucket(a)}/${AWS_AUDIT_BUCKET_PREFIX}*`], a),
						{
							Effect: 'Allow',
							Action: ['s3:ListBucket'],
							Resource: [`arn:aws:s3:::${awsAuditBucket(a)}`],
							Condition: { StringEquals: { 's3:ResourceAccount': a, 's3:prefix': AWS_AUDIT_BUCKET_PREFIX } },
						},
					])]
					: []),
				...(input.sesIdentity === undefined ? [] : [policy('mail', [awsSesSendStatement(a, input.sesIdentity)])]),
			],
		},
	}

	const outputs: Record<string, JsonValue> = { NamespaceArn: { Value: { 'Fn::GetAtt': ['Namespace', 'Arn'] } } }
	for (const task of AWS_PLATFORM_TASKS) outputs[`${GROUPS[task]}Id`] = { Value: groupId(task) }
	return {
		stackName: AWS_RUNTIME_STACK,
		template: {
			AWSTemplateFormatVersion: '2010-09-09',
			Description: "fabrika: the platform services' foundation",
			Resources: resources,
			Outputs: outputs,
		},
		tags: { 'fabrika:platform': 'runtime' },
	}
}

/** What the foundation's stack created under names AWS chose. */
export interface AwsRuntimeOutputs {
	/** The platform's Service Connect namespace, which Control's role is denied naming. */
	readonly namespaceArn: string
	/** Each task's security group. */
	readonly groupIds: Readonly<Record<AwsPlatformTask, string>>
}

/** A Cloud Map namespace's ARN. */
const NAMESPACE_ARN = /^arn:aws(?:-[a-z]{1,10}){0,2}:servicediscovery:[a-z0-9-]{1,32}:\d{12}:namespace\/ns-[a-z0-9]{1,64}$/

/** The foundation's outputs as the stack answers them, or an error naming the output of another form. */
export function awsRuntimeOutputs(outputs: Readonly<Record<string, string>>): AwsRuntimeOutputs {
	const read = (key: string, form: RegExp): string => {
		const value = outputs[key] ?? ''
		if (!form.test(value)) throw new Error(`aws: the runtime stack's ${key} output is of another form`)
		return value
	}
	const group = (task: AwsPlatformTask): string => read(`${GROUPS[task]}Id`, SECURITY_GROUP_ID)
	const groupIds = { iam: group('iam'), control: group('control'), operations: group('operations'), proxy: group('proxy'), setup: group('setup') }
	if (new Set(Object.values(groupIds)).size !== AWS_PLATFORM_TASKS.length) throw new Error("aws: the runtime stack's outputs name one group twice")
	return { namespaceArn: read('NamespaceArn', NAMESPACE_ARN), groupIds }
}
