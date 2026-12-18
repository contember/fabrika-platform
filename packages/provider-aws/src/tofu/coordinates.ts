// The coordinates of infrastructure the operator owns (ADR-0092 §3): where the networks, the balancers, the database and
// the runtime's groups are, which fabrika's own stacks answer as their outputs today. Version 1 carries each stack's
// outputs under the keys those stacks use, read by the same parsers, so an operator's module hands the applier exactly
// what a CloudFormation installation does. It also names the database's master user, never its password: version 1 reads
// that from `AWS_DATABASE_ADMIN_PASSWORD_PARAMETER`, as the CloudFormation path does. What the stacks do not answer (the
// buckets, the cluster, the roles, that parameter) keeps fabrika's own names, as on the CloudFormation path; a module
// that names them otherwise needs a later version.
//
// Not wired into `platform install` yet: nothing reads an operator's coordinates until the install takes them.

import { z } from 'zod'
import { type AwsBalancersOutputs, awsBalancersOutputs } from '../installation/balancers'
import { type AwsDatabaseOutputs, awsDatabaseOutputs } from '../installation/database'
import { type AwsNetworkOutputs, awsNetworkOutputs, checkAwsNetworksApart } from '../installation/network'
import { AWS_ACCOUNT_ID_FORM, AWS_REGION_FORM, type AwsRuntimeOutputs, awsRuntimeOutputs } from '../installation/runtime'

export const AWS_COORDINATES_VERSION = 1
/** The root module's output `platform install` reads (ADR-0092 §3). */
export const AWS_COORDINATES_OUTPUT = 'fabrika_coordinates'

export interface AwsCoordinates {
	readonly accountId: string
	readonly region: string
	readonly networks: { readonly apps: AwsNetworkOutputs; readonly platform: AwsNetworkOutputs }
	readonly balancers: AwsBalancersOutputs
	readonly database: AwsDatabaseOutputs
	/**
	 * The database's master user, which the setup connects as. Its password is the SecureString at
	 * `AWS_DATABASE_ADMIN_PASSWORD_PARAMETER`, the one parameter the setup's task definition takes it from, under a
	 * path no grant of Control's names.
	 */
	readonly databaseAdmin: { readonly user: string }
	readonly runtime: AwsRuntimeOutputs
}

/**
 * The output keys each stack answers, which its parser reads; any other key is refused. Every value is a string, as
 * CloudFormation answers an output: a list comma-joined (`TaskSubnetIds`), a number in digits (`DatabasePort`).
 */
export const AWS_COORDINATES_OUTPUT_KEYS = {
	network: ['VpcId', 'VpcCidr', 'PublicRouteTableId', 'TaskSubnetIds', 'TaskSubnetCidrs', 'BalancerSubnetIds', 'BalancerSubnetCidrs'],
	balancers: [
		'AppsBalancerGroupId',
		'AppsHttpsListenerArn',
		'AppsBalancerDnsName',
		'PlatformBalancerGroupId',
		'PlatformProxyTargetGroupArn',
		'PlatformBalancerDnsName',
		'SharedProxyTargetGroupArn',
		'SharedRuleArns',
	],
	database: ['DatabaseHost', 'DatabasePort', 'DatabaseClientGroupId'],
	runtime: ['NamespaceArn', 'IamGroupId', 'ControlGroupId', 'OperationsGroupId', 'ProxyGroupId', 'SetupGroupId'],
} as const

/** The balancers' outputs that come together, each answered only with its balancer: the platform's own, and the shared one. */
export const AWS_COORDINATES_BALANCER_GROUPS = [
	['PlatformBalancerGroupId', 'PlatformProxyTargetGroupArn', 'PlatformBalancerDnsName'],
	['SharedProxyTargetGroupArn', 'SharedRuleArns'],
] as const

const outputs = (keys: readonly string[]) =>
	z.record(z.string().max(2048)).refine((value) => Object.keys(value).every((key) => keys.includes(key)), {
		message: 'an output key it does not take',
	})

/** A Postgres role name, as RDS takes a master user's. */
const DATABASE_USER = /^[A-Za-z][A-Za-z0-9_]{0,62}$/

const envelopeSchema = z.object({
	provider: z.literal('aws'),
	version: z.literal(AWS_COORDINATES_VERSION),
	payload: z.object({
		accountId: z.string().regex(AWS_ACCOUNT_ID_FORM),
		region: z.string().regex(AWS_REGION_FORM),
		outputs: z.object({
			appsNetwork: outputs(AWS_COORDINATES_OUTPUT_KEYS.network),
			platformNetwork: outputs(AWS_COORDINATES_OUTPUT_KEYS.network),
			balancers: outputs(AWS_COORDINATES_OUTPUT_KEYS.balancers),
			database: outputs(AWS_COORDINATES_OUTPUT_KEYS.database),
			runtime: outputs(AWS_COORDINATES_OUTPUT_KEYS.runtime),
		}).strict(),
		databaseAdmin: z.object({ user: z.string().regex(DATABASE_USER) }).strict(),
	}).strict(),
}).strict()

/** The fields a refused envelope fails on, never their values: the coordinates came from outside fabrika. */
function refusedFields(error: z.ZodError): string {
	return [...new Set(error.issues.map((issue) => issue.path.join('.') || '(the envelope)'))].join(', ')
}

/**
 * Reads a coordinates envelope strictly: another provider, another version, a missing or an extra field fails, and so
 * does a balancer whose outputs come in part, two networks that overlap, or an ARN of another account or region.
 */
export function parseAwsCoordinates(value: unknown): AwsCoordinates {
	const parsed = envelopeSchema.safeParse(value)
	if (!parsed.success) throw new Error(`aws: the coordinates are refused at ${refusedFields(parsed.error)}`)
	const { accountId, region, outputs: stacks, databaseAdmin } = parsed.data.payload
	for (const group of AWS_COORDINATES_BALANCER_GROUPS) {
		const given = group.filter((key) => Object.hasOwn(stacks.balancers, key)).length
		if (given !== 0 && given !== group.length) {
			throw new Error(`aws: the coordinates are refused at payload.outputs.balancers: ${group.join(', ')} come together`)
		}
	}
	const networks = { apps: awsNetworkOutputs(stacks.appsNetwork), platform: awsNetworkOutputs(stacks.platformNetwork) }
	checkAwsNetworksApart(networks.apps, networks.platform)
	const balancers = awsBalancersOutputs(stacks.balancers)
	const runtime = awsRuntimeOutputs(stacks.runtime)
	const arns = [
		balancers.appsListenerArn,
		balancers.platformProxyTargetGroupArn,
		balancers.sharedProxyTargetGroupArn,
		...(balancers.sharedRuleArns ?? []),
		runtime.namespaceArn,
	]
	// arn:<partition>:<service>:<region>:<account>:<resource>, each form already checked by its parser.
	if (!arns.every((arn) => arn === undefined || (arn.split(':')[3] === region && arn.split(':')[4] === accountId))) {
		throw new Error("aws: the coordinates are refused at payload.outputs: an ARN of another account or region than the payload's")
	}
	return { accountId, region, networks, balancers, database: awsDatabaseOutputs(stacks.database), databaseAdmin, runtime }
}

/** One output as `tofu output -json` prints it; a field a later OpenTofu adds is ignored. */
const tofuOutputSchema = z.object({ sensitive: z.boolean(), type: z.union([z.string(), z.array(z.unknown())]), value: z.unknown() })

/**
 * The coordinates in what `tofu output -json` (or `terraform output -json`) prints: the `fabrika_coordinates` output
 * alone, its other outputs ignored. A sensitive output is refused, because the command prints its value in clear and
 * coordinates never carry a secret.
 */
export function readTofuCoordinates(printed: string): AwsCoordinates {
	let document: unknown
	try {
		document = JSON.parse(printed)
	} catch {
		throw new Error('aws: the module outputs are not JSON')
	}
	if (typeof document !== 'object' || document === null || Array.isArray(document) || !Object.hasOwn(document, AWS_COORDINATES_OUTPUT)) {
		throw new Error(`aws: the module has no ${AWS_COORDINATES_OUTPUT} output`)
	}
	const output = tofuOutputSchema.safeParse(Reflect.get(document, AWS_COORDINATES_OUTPUT))
	if (!output.success) throw new Error(`aws: the ${AWS_COORDINATES_OUTPUT} output is not one tofu printed`)
	if (output.data.sensitive) {
		throw new Error(`aws: the ${AWS_COORDINATES_OUTPUT} output is sensitive; coordinates hold no secret, so mark it not sensitive`)
	}
	return parseAwsCoordinates(output.data.value)
}
