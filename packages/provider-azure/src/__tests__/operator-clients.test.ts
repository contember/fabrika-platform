// What the operator's command stands on: a template's deployment waited for, a key vault's secrets, and the operator's
// tokens from the Azure CLI. The fakes check each request's form; nothing leaves the process.

import { describe, expect, test } from 'bun:test'
import { armResourcePath, AzureError, AzureSignInError } from '../azure/arm'
import { DEPLOYMENTS_API_VERSION, deploymentsClient } from '../azure/deployments'
import { KEY_VAULT_DATA_API_VERSION, keyVaultClient, MAX_VAULT_SECRET_BYTES } from '../azure/key-vault'
import { type AzureCliRunner, azureOperatorTokens } from '../installation/operator-tokens'
import { platformGroupTemplate } from '../installation/platform-services'
import { armError, FAKE_SCOPE, fakeArm, type FakeArmResult } from './helpers/fake-arm'

async function failure(call: Promise<unknown>): Promise<Error> {
	try {
		await call
	} catch (error) {
		if (error instanceof Error) return error
		throw error
	}
	throw new Error('the call did not fail')
}

const TEMPLATE = platformGroupTemplate([])

describe('a deployment', () => {
	const PATH = armResourcePath(FAKE_SCOPE, 'Microsoft.Resources', ['deployments', 'fabrika-services'])
	const state = (provisioningState: string, correlationId = 'ours', error?: unknown) => ({
		properties: { provisioningState, correlationId, ...(error === undefined ? {} : { error }) },
	})

	/** A client whose reads answer `reads` in turn, the last one again and again, and whose clock moves with its sleeps. */
	function deployments(reads: readonly FakeArmResult[], put: FakeArmResult = state('Accepted')) {
		let read = 0
		let time = 0
		const { options, calls } = fakeArm(DEPLOYMENTS_API_VERSION, {
			[`GET ${PATH}`]: () => reads[Math.min(read++, reads.length - 1)] ?? armError('DeploymentNotFound', 404),
			[`PUT ${PATH}`]: () => put,
		})
		const client = deploymentsClient({
			...options,
			now: () => time,
			sleep: (ms) => {
				time += ms
				return Promise.resolve()
			},
		}, FAKE_SCOPE)
		return { deploy: () => client.deploy({ name: 'fabrika-services', template: TEMPLATE, timeoutMs: 60_000 }), calls }
	}
	const missing = armError('DeploymentNotFound', 404)
	const methods = (calls: readonly { readonly method: string }[]) => calls.map((call) => call.method)

	test('is sent as an incremental one and waited for until it succeeds', async () => {
		const { deploy, calls } = deployments([missing, state('Running'), armError('ServiceUnavailable', 503), state('Succeeded')])
		await deploy()
		expect(methods(calls)).toEqual(['GET', 'PUT', 'GET', 'GET', 'GET'])
		expect(calls[1]?.body).toEqual({ properties: { mode: 'Incremental', template: TEMPLATE, parameters: {} } })
	})

	test('waits for one an earlier run left running, whatever its result, and then starts its own', async () => {
		const { deploy, calls } = deployments([state('Running', 'earlier'), state('Failed', 'earlier'), state('Succeeded')])
		await deploy()
		expect(methods(calls)).toEqual(['GET', 'GET', 'PUT', 'GET'])
	})

	test('a failure names the deployment and every nested code, never a message', async () => {
		const error = {
			code: 'DeploymentFailed',
			message: 'a message with a-secret',
			details: [{
				code: 'ResourceDeploymentFailure',
				details: [{ code: 'ContainerAppOperationError', message: 'a-secret' }, { code: 'not a code: a-secret' }],
			}],
		}
		const { deploy } = deployments([missing, state('Failed', 'ours', error)])
		const failed = await failure(deploy())
		expect(failed).toBeInstanceOf(AzureError)
		expect(failed.message).toContain('fabrika-services: DeploymentFailed, ResourceDeploymentFailure, ContainerAppOperationError')
		expect(failed.message).not.toContain('a-secret')
	})

	test('stops when another run replaced it, when it was canceled, and at its deadline', async () => {
		expect(await failure(deployments([missing, state('Succeeded', 'theirs')]).deploy())).toMatchObject({ code: 'replaced' })
		expect(await failure(deployments([missing, state('Canceled')]).deploy())).toMatchObject({ code: 'canceled' })
		expect(await failure(deployments([missing, state('Running')]).deploy())).toMatchObject({ code: 'timeout' })
	})

	test('a template with a parameter is refused before anything is sent', async () => {
		const { options, calls } = fakeArm(DEPLOYMENTS_API_VERSION, {})
		const template = { ...TEMPLATE, parameters: { password: { type: 'securestring' } } } as const
		const failed = await failure(deploymentsClient(options, FAKE_SCOPE).deploy({ name: 'fabrika-services', template, timeoutMs: 1 }))
		expect(failed.message).toContain('takes parameters')
		expect(calls).toEqual([])
	})

	test('a refused template fails at once, and so does a read refused for good', async () => {
		const refused = deployments([missing], armError('InvalidTemplate', 400))
		expect(await failure(refused.deploy())).toMatchObject({ code: 'InvalidTemplate' })
		const forbidden = deployments([armError('AuthorizationFailed', 403)])
		expect(await failure(forbidden.deploy())).toMatchObject({ code: 'AuthorizationFailed' })
		expect(methods(forbidden.calls)).toEqual(['GET'])
	})
})

describe("a key vault's secrets", () => {
	const ORIGIN = 'https://fabrikaprod-iam.vault.azure.net'
	const VERSION = 'c'.repeat(32)
	const PATH = '/secrets/fabrika-iam-rpc-key'
	const vault = (handlers: Parameters<typeof fakeArm>[1]) => {
		const { options, calls } = fakeArm(KEY_VAULT_DATA_API_VERSION, handlers, ORIGIN)
		return { client: keyVaultClient(options, 'fabrikaprod-iam'), calls }
	}

	test('are read and written at the vault, each answer with its version', async () => {
		const id = `${ORIGIN}${PATH}/${VERSION}`
		const { client, calls } = vault({ [`GET ${PATH}`]: () => ({ id, value: 'v1' }), [`PUT ${PATH}`]: () => ({ id, value: 'v2' }) })
		expect(await client.readSecret('fabrika-iam-rpc-key')).toEqual({ value: 'v1', version: VERSION })
		expect(await client.writeSecret('fabrika-iam-rpc-key', 'v2')).toBe(VERSION)
		expect(calls[1]?.body).toEqual({ value: 'v2' })
	})

	test('one never written reads as null; any other refusal is an error, a 404 of another code too', async () => {
		const reading = (code: string, status: number) => vault({ [`GET ${PATH}`]: () => armError(code, status) }).client.readSecret('fabrika-iam-rpc-key')
		expect(await reading('SecretNotFound', 404)).toBeNull()
		expect(await failure(reading('VaultNotFound', 404))).toMatchObject({ code: 'VaultNotFound' })
		expect(await failure(reading('Forbidden', 403))).toMatchObject({ code: 'Forbidden' })
	})

	test('a write refused because the secret was deleted says how to recover it', async () => {
		const { client } = vault({ [`PUT ${PATH}`]: () => armError('Conflict', 409) })
		const failed = await failure(client.writeSecret('fabrika-iam-rpc-key', 'a-value'))
		expect(failed).toMatchObject({ code: 'Conflict', status: 409, retryable: false })
		expect(failed.message).toContain('az keyvault secret recover')
		expect(failed.message).not.toContain('a-value')
	})

	test('an answer about another secret or without a version is none', async () => {
		for (const id of [`${ORIGIN}/secrets/other/${VERSION}`, `${ORIGIN}${PATH}`, `https://other.vault.azure.net${PATH}/${VERSION}`]) {
			const { client } = vault({ [`PUT ${PATH}`]: () => ({ id }) })
			expect(await failure(client.writeSecret('fabrika-iam-rpc-key', 'v'))).toMatchObject({ code: 'invalid_answer', detail: 'id' })
		}
	})

	test('refuses a name, a vault or a value of another form before anything is sent, never quoting the value', async () => {
		const { client, calls } = vault({})
		for (const name of ['', 'a/b', '../x', 'UPPER', 'a?b']) expect((await failure(client.readSecret(name))).message).toContain('name')
		expect((await failure(client.writeSecret('a', ''))).message).toContain('empty')
		const large = 'x'.repeat(MAX_VAULT_SECRET_BYTES + 1)
		expect((await failure(client.writeSecret('a', large))).message).not.toContain('xxx')
		expect(calls).toEqual([])
		for (const name of ['a.b', 'evil.example/x', 'ab', 'x'.repeat(25)]) {
			expect(() => keyVaultClient({ tokens: { token: () => Promise.resolve('') } }, name)).toThrow('vault')
		}
	})
})

describe("the operator's tokens", () => {
	const TOKEN = 'header.payload.signature-0123456789'
	const NOW = 1_800_000_000_000
	const answer = (more: Readonly<Record<string, unknown>> = {}) =>
		JSON.stringify({ accessToken: TOKEN, expires_on: NOW / 1000 + 3600, subscription: FAKE_SCOPE.subscriptionId, tokenType: 'Bearer', ...more })
	const tokens = (run: AzureCliRunner, now: () => number = () => NOW) =>
		azureOperatorTokens({ subscriptionId: FAKE_SCOPE.subscriptionId, resource: 'https://vault.azure.net', run, now })

	test("are the CLI's for the subscription and the resource, held until shortly before they expire", async () => {
		const runs: (readonly string[])[] = []
		let time = NOW
		const source = tokens((args) => {
			runs.push(args)
			return Promise.resolve({ exitCode: 0, stdout: answer({ expires_on: time / 1000 + 3600 }) })
		}, () => time)
		expect(await Promise.all([source.token(), source.token()])).toEqual([TOKEN, TOKEN])
		time += 57 * 60_000
		await source.token()
		expect(runs).toEqual([[
			'account',
			'get-access-token',
			'--subscription',
			FAKE_SCOPE.subscriptionId,
			'--resource',
			'https://vault.azure.net',
			'--output',
			'json',
		]])
		time += 2 * 60_000
		await source.token()
		expect(runs).toHaveLength(2)
	})

	test('a CLI that is missing, signed out, or answers something else is an error that says what to do, without the token', async () => {
		const cases: readonly (readonly [AzureCliRunner, string])[] = [
			[() => Promise.reject(new Error('ENOENT')), 'install it'],
			[() => Promise.resolve({ exitCode: 1, stdout: '' }), 'az login'],
			[() => Promise.resolve({ exitCode: 0, stdout: 'not json' }), 'no token'],
			[() => Promise.resolve({ exitCode: 0, stdout: answer({ expires_on: undefined }) }), 'expires_on'],
			[() => Promise.resolve({ exitCode: 0, stdout: answer({ subscription: 'another' }) }), 'another subscription'],
			[() => Promise.resolve({ exitCode: 0, stdout: answer({ expires_on: NOW / 1000 + 60 }) }), 'about to expire'],
		]
		for (const [run, expected] of cases) {
			const { message } = await failure(tokens(run).token())
			expect(message).toContain(expected)
			expect(message).not.toContain(TOKEN)
		}
	})

	test('a sign-in lost while a deployment is waited for ends the wait at once, and says what to do', async () => {
		const path = armResourcePath(FAKE_SCOPE, 'Microsoft.Resources', ['deployments', 'fabrika-services'])
		const running = { properties: { provisioningState: 'Running', correlationId: 'ours' } }
		const { options, calls } = fakeArm(DEPLOYMENTS_API_VERSION, { [`GET ${path}`]: () => running })
		let sleeps = 0
		const signedOut = tokens(() => Promise.resolve({ exitCode: 1, stdout: '' }))
		const client = deploymentsClient({
			...options,
			tokens: { token: () => (sleeps === 0 ? options.tokens.token() : signedOut.token()) },
			now: () => 0,
			sleep: () => {
				sleeps += 1
				return Promise.resolve()
			},
		}, FAKE_SCOPE)
		const failed = await failure(client.deploy({ name: 'fabrika-services', template: TEMPLATE, timeoutMs: 60_000 }))
		expect(failed).toBeInstanceOf(AzureSignInError)
		expect(failed.message).toContain('az login')
		expect([sleeps, calls.length]).toEqual([1, 1])
	})

	test('a failed read is not held: the next request asks again', async () => {
		let signedIn = false
		const source = tokens(() => Promise.resolve(signedIn ? { exitCode: 0, stdout: answer() } : { exitCode: 1, stdout: '' }))
		await failure(source.token())
		signedIn = true
		expect(await source.token()).toBe(TOKEN)
	})
})
