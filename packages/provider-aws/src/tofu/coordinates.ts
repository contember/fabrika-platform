// The coordinates of infrastructure the operator owns (ADR-0092 §3): where the networks, the balancers, the database and
// the runtime's groups are, which fabrika's own stacks answer as their outputs today. Version 1 carries each stack's
// outputs under the keys those stacks use, read by the same parsers, so an operator's module hands the applier exactly
// what a CloudFormation installation does. It also names, never holds, the database's master credential.
//
// Not wired into `platform install` yet: nothing reads an operator's coordinates until the install takes them.

import { z } from 'zod'
import { type AwsBalancersOutputs, awsBalancersOutputs } from '../installation/balancers'
import { type AwsDatabaseOutputs, awsDatabaseOutputs } from '../installation/database'
import { type AwsNetworkOutputs, awsNetworkOutputs } from '../installation/network'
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
	/** The database's master user, which the setup connects as, and the SecureString parameter its password is read from. */
	readonly databaseAdmin: { readonly user: string; readonly passwordParameter: string }
	readonly runtime: AwsRuntimeOutputs
}

/** The output keys each stack answers, which its parser reads; any other key is refused. */
const OUTPUT_KEYS = {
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

const outputs = (keys: readonly string[]) =>
	z.record(z.string().max(2048)).refine((value) => Object.keys(value).every((key) => keys.includes(key)), {
		message: 'an output key it does not take',
	})

/** A Postgres role name, as RDS takes a master user's. */
const DATABASE_USER = /^[A-Za-z][A-Za-z0-9_]{0,62}$/
/** A Parameter Store name: a path of letters, digits and `_.-/`, at most 1011 characters with its leading slash. */
const PARAMETER_NAME = /^\/[A-Za-z0-9_.\-/]{1,1010}$/

const envelopeSchema = z.object({
	provider: z.literal('aws'),
	version: z.literal(AWS_COORDINATES_VERSION),
	payload: z.object({
		accountId: z.string().regex(AWS_ACCOUNT_ID_FORM),
		region: z.string().regex(AWS_REGION_FORM),
		outputs: z.object({
			appsNetwork: outputs(OUTPUT_KEYS.network),
			platformNetwork: outputs(OUTPUT_KEYS.network),
			balancers: outputs(OUTPUT_KEYS.balancers),
			database: outputs(OUTPUT_KEYS.database),
			runtime: outputs(OUTPUT_KEYS.runtime),
		}).strict(),
		databaseAdmin: z.object({ user: z.string().regex(DATABASE_USER), passwordParameter: z.string().regex(PARAMETER_NAME) }).strict(),
	}).strict(),
}).strict()

/** The fields a refused envelope fails on, never their values: the coordinates came from outside fabrika. */
function refusedFields(error: z.ZodError): string {
	return [...new Set(error.issues.map((issue) => issue.path.join('.') || '(the envelope)'))].join(', ')
}

/** Reads a coordinates envelope strictly: another provider, another version, a missing or an extra field fails. */
export function parseAwsCoordinates(value: unknown): AwsCoordinates {
	const parsed = envelopeSchema.safeParse(value)
	if (!parsed.success) throw new Error(`aws: the coordinates are refused at ${refusedFields(parsed.error)}`)
	const { accountId, region, outputs: stacks, databaseAdmin } = parsed.data.payload
	return {
		accountId,
		region,
		networks: { apps: awsNetworkOutputs(stacks.appsNetwork), platform: awsNetworkOutputs(stacks.platformNetwork) },
		balancers: awsBalancersOutputs(stacks.balancers),
		database: awsDatabaseOutputs(stacks.database),
		databaseAdmin,
		runtime: awsRuntimeOutputs(stacks.runtime),
	}
}

const tofuOutputSchema = z.object({ sensitive: z.boolean(), type: z.unknown(), value: z.unknown() }).strict()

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
