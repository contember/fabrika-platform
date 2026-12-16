import { describe, expect, test } from 'bun:test'
import { OUTPUTS, platformState } from '../../installation/__tests__/platform-fixture'
import { AWS_BALANCERS_STACK } from '../../installation/balancers'
import { AWS_DATABASE_STACK } from '../../installation/database'
import { AWS_NETWORK_STACKS } from '../../installation/network'
import { AWS_RUNTIME_STACK } from '../../installation/runtime'
import { parseAwsCoordinates, readTofuCoordinates } from '../coordinates'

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
		databaseAdmin: { user: 'fabrika_admin', passwordParameter: '/operator/database/master' },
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
			databaseAdmin: { user: 'fabrika_admin', passwordParameter: '/operator/database/master' },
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

	test('refuse a database admin that is not a name, or a parameter that is not a path', () => {
		const user = envelope()
		user.payload.databaseAdmin = { ...user.payload.databaseAdmin, user: 'admin; drop' }
		expect(() => parseAwsCoordinates(user)).toThrow(/databaseAdmin\.user/)
		const parameter = envelope()
		parameter.payload.databaseAdmin = { ...parameter.payload.databaseAdmin, passwordParameter: 'plain-password' }
		expect(() => parseAwsCoordinates(parameter)).toThrow(/databaseAdmin\.passwordParameter/)
	})
})
