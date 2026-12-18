import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { OUTPUTS, PLAN, platformState } from '../../installation/__tests__/platform-fixture'
import { AWS_BALANCERS_STACK, AWS_PLATFORM_BALANCERS, awsBalancersStack, type AwsPlatformBalancer } from '../../installation/balancers'
import {
	AWS_DATABASE_ADMIN_PASSWORD_PARAMETER,
	AWS_DATABASE_STACK,
	AWS_DEFAULT_DATABASE_SETTINGS,
	awsDatabaseStack,
} from '../../installation/database'
import { AWS_NETWORK_STACKS, awsNetworkLayout, type AwsNetworkSide, awsNetworkStack } from '../../installation/network'
import { AWS_RUNTIME_STACK, awsRuntimeStack } from '../../installation/runtime'
import type { AwsStack } from '../../stack'
import { AWS_COORDINATES_BALANCER_GROUPS, AWS_COORDINATES_OUTPUT_KEYS, parseAwsCoordinates, readTofuCoordinates } from '../coordinates'

const stack = (name: string): Readonly<Record<string, string>> => OUTPUTS[name] ?? {}

const envelope = () => ({
	provider: 'aws',
	version: 1,
	payload: {
		accountId: '123456789012',
		region: 'eu-central-1',
		outputs: {
			appsNetwork: { ...stack(AWS_NETWORK_STACKS.apps) },
			platformNetwork: { ...stack(AWS_NETWORK_STACKS.platform) },
			balancers: { ...stack(AWS_BALANCERS_STACK) },
			database: { ...stack(AWS_DATABASE_STACK) },
			runtime: { ...stack(AWS_RUNTIME_STACK) },
		},
		databaseAdmin: { user: 'fabrika_admin' },
	},
})

const printed = (value: unknown, sensitive = false): string =>
	JSON.stringify({
		other_output: { sensitive: true, type: 'string', value: 'not read' },
		fabrika_coordinates: { sensitive, type: ['object', {}], value },
	})

describe('the AWS coordinates', () => {
	test('read the stacks outputs with the parsers a CloudFormation installation uses', () => {
		const state = platformState()
		expect(parseAwsCoordinates(envelope())).toEqual({
			accountId: '123456789012',
			region: 'eu-central-1',
			networks: { apps: state.apps, platform: state.platform },
			balancers: state.balancers,
			database: state.database,
			databaseAdmin: { user: 'fabrika_admin' },
			runtime: state.runtime,
		})
	})

	test('are read from tofu output -json by the fabrika_coordinates output alone', () => {
		expect(readTofuCoordinates(printed(envelope())).runtime).toEqual(platformState().runtime)
	})

	test('refuse a sensitive output, a missing one, and output that is not JSON', () => {
		expect(() => readTofuCoordinates(printed(envelope(), true))).toThrow(/sensitive/)
		expect(() => readTofuCoordinates(JSON.stringify({ other: { sensitive: false, type: 'string', value: 'x' } }))).toThrow(/no fabrika_coordinates/)
		expect(() => readTofuCoordinates('not json')).toThrow(/not JSON/)
	})

	test('refuse another provider, another version, a missing field and an extra one, naming fields only', () => {
		const cases: [unknown, RegExp][] = [
			[{ ...envelope(), provider: 'azure' }, /provider/],
			[{ ...envelope(), version: 2 }, /version/],
			[{ ...envelope(), payload: { ...envelope().payload, region: undefined } }, /payload\.region/],
			[{ ...envelope(), extra: true }, /the envelope/],
			[{ ...envelope(), payload: { ...envelope().payload, outputs: { ...envelope().payload.outputs, extra: {} } } }, /payload\.outputs/],
		]
		for (const [value, field] of cases) expect(() => parseAwsCoordinates(value)).toThrow(field)
	})

	test('refuse an output key no stack answers, and a value its parser refuses', () => {
		const unknownKey = envelope()
		unknownKey.payload.outputs.database = { ...unknownKey.payload.outputs.database, DatabasePassword: 'hunter2-secret' }
		expect(() => parseAwsCoordinates(unknownKey)).toThrow(/payload\.outputs\.database/)
		expect(() => parseAwsCoordinates(unknownKey)).not.toThrow(/hunter2/)

		const badVpc = envelope()
		badVpc.payload.outputs.appsNetwork = { ...badVpc.payload.outputs.appsNetwork, VpcId: 'not-a-vpc' }
		expect(() => parseAwsCoordinates(badVpc)).toThrow(/VpcId output is not a VPC id/)
	})

	test('refuse a balancer named in part, one network on both sides, and an ARN of another account or region', () => {
		const shared = envelope()
		shared.payload.outputs.balancers = { ...shared.payload.outputs.balancers, SharedRuleArns: 'invalid' }
		expect(() => parseAwsCoordinates(shared)).toThrow(/SharedProxyTargetGroupArn, SharedRuleArns come together/)
		const own = envelope()
		const { PlatformBalancerDnsName: _, ...withoutDnsName } = own.payload.outputs.balancers
		own.payload.outputs.balancers = withoutDnsName
		expect(() => parseAwsCoordinates(own)).toThrow(/PlatformBalancerDnsName come together/)

		const oneNetwork = envelope()
		oneNetwork.payload.outputs.platformNetwork = { ...oneNetwork.payload.outputs.appsNetwork }
		expect(() => parseAwsCoordinates(oneNetwork)).toThrow(/VPC ranges overlap/)

		for (const payload of [{ accountId: '210987654321' }, { region: 'eu-west-1' }]) {
			const elsewhere = envelope()
			elsewhere.payload = { ...elsewhere.payload, ...payload }
			expect(() => parseAwsCoordinates(elsewhere)).toThrow(/an ARN of another account or region/)
		}
	})

	test('read the output with or without a field a later OpenTofu adds, never without its type', () => {
		const output = { sensitive: false, type: ['object', {}], value: envelope() }
		expect(readTofuCoordinates(JSON.stringify({ fabrika_coordinates: { ...output, deprecated: null } })).region).toBe('eu-central-1')
		const { type: _, ...untyped } = output
		expect(() => readTofuCoordinates(JSON.stringify({ fabrika_coordinates: untyped }))).toThrow(/not one tofu printed/)
	})

	test('refuse a database admin that is not a name, and any parameter for its password', () => {
		const user = envelope()
		user.payload.databaseAdmin = { ...user.payload.databaseAdmin, user: 'admin; drop' }
		expect(() => parseAwsCoordinates(user)).toThrow(/databaseAdmin\.user/)
		// An application's execution role reads `/fabrika/apps/*/env/`, and Control writes under `/fabrika/apps/`.
		for (const passwordParameter of ['/fabrika/apps/notes/prod/env/DATABASE_PASSWORD', AWS_DATABASE_ADMIN_PASSWORD_PARAMETER]) {
			const parameter = envelope()
			expect(() => parseAwsCoordinates({ ...parameter, payload: { ...parameter.payload, databaseAdmin: { user: 'fabrika_admin', passwordParameter } } }))
				.toThrow(/payload\.databaseAdmin/)
		}
	})

	test("take exactly the output keys each stack's renderer answers, the balancers' optional ones included", () => {
		const keys = (stack: AwsStack): string[] => {
			const template: unknown = JSON.parse(JSON.stringify(stack.template))
			const outputs = z.object({ Outputs: z.record(z.unknown()) }).parse(template).Outputs
			return Object.keys(outputs).sort()
		}
		const sorted = (list: readonly string[]) => [...list].sort()
		const state = platformState()
		const sides: readonly AwsNetworkSide[] = ['apps', 'platform']
		for (const side of sides) {
			expect(keys(awsNetworkStack(awsNetworkLayout(PLAN.vpcCidrs[side]), side))).toEqual(sorted(AWS_COORDINATES_OUTPUT_KEYS.network))
		}
		const where = { accountId: PLAN.accountId, region: PLAN.region }
		expect(keys(awsDatabaseStack(state.platform, where, AWS_DEFAULT_DATABASE_SETTINGS))).toEqual(sorted(AWS_COORDINATES_OUTPUT_KEYS.database))
		const runtime = awsRuntimeStack({
			...where,
			platform: state.platform,
			balancers: { platformBalancerGroupId: state.balancers.platformBalancerGroupId },
			logRetentionDays: PLAN.logRetentionDays,
			bucketVersioning: 'off',
			noncurrentVersionDays: 7,
			auditBucket: false,
		})
		expect(keys(runtime)).toEqual(sorted(AWS_COORDINATES_OUTPUT_KEYS.runtime))

		const balancers = (platformBalancer: AwsPlatformBalancer) =>
			keys(
				awsBalancersStack({
					apps: state.apps,
					platform: state.platform,
					hosts: PLAN.hosts,
					certificates: PLAN.certificates,
					appsDefault: PLAN.appsDefault,
					platformBalancer,
				}),
			)
		const each = AWS_PLATFORM_BALANCERS.map(balancers)
		expect([...new Set(each.flat())].sort()).toEqual(sorted(AWS_COORDINATES_OUTPUT_KEYS.balancers))
		// The keys some renderings leave out, grouped by the renderings that answer them, are exactly the groups that come together.
		const optional = AWS_COORDINATES_OUTPUT_KEYS.balancers.filter((key) => !each.every((rendered) => rendered.includes(key)))
		const byRenderings = new Map<string, string[]>()
		for (const key of optional) {
			const renderings = each.map((rendered) => rendered.includes(key)).join()
			byRenderings.set(renderings, [...(byRenderings.get(renderings) ?? []), key])
		}
		const groups = (list: readonly (readonly string[])[]) => list.map(sorted).map((group) => group.join()).sort()
		expect(groups([...byRenderings.values()])).toEqual(groups(AWS_COORDINATES_BALANCER_GROUPS))
	})
})
