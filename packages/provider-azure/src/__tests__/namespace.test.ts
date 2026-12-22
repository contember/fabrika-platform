// The namespace capability against fakes of the placement client: a pass makes what is absent and nothing that
// exists, refuses what exists otherwise, and hands an environment still being set up to a reconcile.

import {
	type ProviderDeploymentNamespace,
	ProviderNamespaceError,
	type ProviderNamespaceEvents,
	type ProviderNamespacePlanInput,
	type ProviderRegistration,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { AzureError } from '../azure/arm'
import type { ManagedEnvironment, PlacementClient, PlacementState, Subnet } from '../azure/placement'
import { type AzureAppTarget, type AzureNamespaceTarget, azureNamespaceTargetCodec } from '../codecs'
import { AZURE_ENVIRONMENT_POLLS, AZURE_SUBNET_POLLS, azureNamespaceCapabilities } from '../namespace'
import { azureNamespaceDatabaseServer } from '../resources'

const installation: AzureAppTarget = {
	subscriptionId: '0f1e2d3c-4b5a-4968-8776-655443322110',
	resourceGroup: 'fabrika-prod',
	location: 'germanywestcentral',
	registry: 'fabrikaprod',
}
const PREFIX = '10.20.1.0/27'
const NAME = 'n6-shared-prod'
const DATABASE = azureNamespaceDatabaseServer(installation, { id: 'shared', env: 'prod' })
const SUBNET_ID = `/subnets/${NAME}`
const PRINCIPAL = '25cc773c-7f05-40fc-a104-32d2300754ad'
const PROXY_SOURCE = { repository: 'contember/fabrika-platform', commitSha: 'd'.repeat(40) }
/** What every pass over a ready managed environment ends with: its logs, and the proxy's right to pull its image. */
const SETTLED = [
	`putEnvironmentLogs ${NAME} fabrika-applications`,
	'putIdentity fabrika-proxy-6-shared-prod germanywestcentral',
	`putRepositoryRead fabrikaprod fabrika/apps/namespace_proxy/${NAME} ${PRINCIPAL}`,
]

interface Scenario {
	subnet?: Subnet | null
	environment?: ManagedEnvironment | null
	/** The states the environment is read with after it was made, in order; the last one repeats. */
	states?: PlacementState[]
	/** The states the subnet is read with after its PUT answered `inProgress`, in order; the last one repeats. */
	subnetStates?: PlacementState[]
	putSubnetError?: Error
}

function setup(scenario: Scenario = {}) {
	const calls: string[] = []
	let subnet = scenario.subnet ?? null
	let environment = scenario.environment ?? null
	const states = [...(scenario.states ?? ['succeeded'])]
	const subnetStates = scenario.subnetStates === undefined ? null : [...scenario.subnetStates]
	const placement: PlacementClient = {
		subnetId: () => SUBNET_ID,
		getSubnet: async (_network, name) => {
			calls.push(`getSubnet ${name}`)
			if (subnet === null || subnetStates === null) return subnet
			const [state = 'failed'] = subnetStates
			if (subnetStates.length > 1) subnetStates.shift()
			subnet = { ...subnet, state }
			return subnet
		},
		putSubnet: async (network, name, addressPrefix) => {
			calls.push(`putSubnet ${network}/${name} ${addressPrefix}`)
			if (scenario.putSubnetError !== undefined) throw scenario.putSubnetError
			subnet = { addressPrefix, delegated: true, state: subnetStates === null ? 'succeeded' : 'inProgress' }
			return subnet
		},
		getManagedEnvironment: async (name) => {
			calls.push(`getManagedEnvironment ${name}`)
			if (environment === null) return null
			const [state = 'failed'] = states
			if (states.length > 1) states.shift()
			environment = { ...environment, state }
			return environment
		},
		putManagedEnvironment: async (name, spec) => {
			calls.push(`putManagedEnvironment ${name} ${spec.location} ${spec.subnetId}`)
			environment = { location: spec.location, subnetId: spec.subnetId.toUpperCase(), state: 'inProgress' }
			return environment
		},
		putEnvironmentLogs: async (name, workspace) => {
			calls.push(`putEnvironmentLogs ${name} ${workspace}`)
		},
		getIdentity: async (name) => {
			calls.push(`getIdentity ${name}`)
			return null
		},
		putIdentity: async (name, location) => {
			calls.push(`putIdentity ${name} ${location}`)
			return { principalId: PRINCIPAL, clientId: '4024ab25-56a8-4370-aea6-6389221caf29' }
		},
		putRepositoryRead: async (registry, repository, principalId) => {
			calls.push(`putRepositoryRead ${registry} ${repository} ${principalId}`)
		},
	}
	const capabilities = azureNamespaceCapabilities({
		installation,
		virtualNetwork: 'fabrika',
		proxySource: PROXY_SOURCE,
		clients: {
			placement,
			apps: {
				getContainerApp: async (name) => {
					calls.push(`getContainerApp ${name}`)
					return { provisioningState: 'succeeded' }
				},
				getJob: async (name) => {
					calls.push(`getJob ${name}`)
					return null
				},
			},
			databases: {
				getServer: async (name) => {
					calls.push(`getServer ${name}`)
					return { state: 'ready', location: installation.location }
				},
			},
		},
		sleep: async () => {
			calls.push('sleep')
		},
	})
	return { capabilities, calls }
}

const events: ProviderNamespaceEvents = { checkpoint: async () => {}, boundary: async () => {} }
const planned = (capabilities: ReturnType<typeof setup>['capabilities']): ProviderDeploymentNamespace => {
	const plan = capabilities.operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap', options: { subnetPrefix: PREFIX } })
	if (plan === undefined) throw new Error('the provider offers no plan')
	return plan.namespace
}
const mutation = (namespace: ProviderDeploymentNamespace) => ({ namespace, members: [], signal: new AbortController().signal, events })

async function failure(call: Promise<unknown>): Promise<ProviderNamespaceError> {
	try {
		await call
	} catch (error) {
		if (error instanceof ProviderNamespaceError) return error
		throw error
	}
	throw new Error('the call did not fail')
}

describe('an Azure namespace', () => {
	test("is planned with the installation's coordinates, its derived names and the operator's subnet prefix", () => {
		const { capabilities } = setup()
		const namespace = planned(capabilities)
		expect(azureNamespaceTargetCodec.decode(namespace.target.payload)).toEqual({
			subscriptionId: installation.subscriptionId,
			resourceGroup: installation.resourceGroup,
			location: installation.location,
			managedEnvironment: NAME,
			sizing: 'cheap',
			subnetPrefix: PREFIX,
			proxyRepository: PROXY_SOURCE.repository,
			proxyCommitSha: PROXY_SOURCE.commitSha,
		})
		expect(capabilities.normalize(namespace)).toEqual(namespace)
		expect(capabilities.namespaceResourceClaims(namespace)).toEqual([
			`subnet:${NAME}`,
			`environment:${NAME}`,
			'app:p6-shared-prod',
			'identity:fabrika-proxy-6-shared-prod',
			`database:${DATABASE}`,
		])
		const input: ProviderNamespacePlanInput = { id: 'shared', env: 'prod', preset: 'cheap' }
		const plan = (change: Partial<ProviderNamespacePlanInput>) => () => capabilities.operator?.plan({ ...input, ...change })
		expect(plan({})).toThrow('subnetPrefix')
		expect(plan({ options: { subnetPrefix: PREFIX, more: 1 } })).toThrow('subnetPrefix')
		expect(plan({ options: { subnetPrefix: '10.0.0.0/8' } })).toThrow()
		expect(plan({ options: { subnetPrefix: '10.20.1.5/27' } })).toThrow('network address')
		expect(plan({ preset: 'full', options: { subnetPrefix: PREFIX } })).toThrow('cheap')
	})

	test("the size of its database server is the operator's choice, and a server is shown only once there is one", () => {
		const { capabilities } = setup()
		const plan = (options: Readonly<Record<string, unknown>>) =>
			capabilities.operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap', options: { subnetPrefix: PREFIX, ...options } })
		const facts = (namespace: ProviderDeploymentNamespace | undefined) =>
			namespace === undefined ? [] : capabilities.operator?.present(namespace).facts.filter(({ label }) => label.startsWith('Database'))
		expect(facts(plan({})?.namespace)).toEqual([{ label: 'Database size', value: 'Standard_B1ms when it is made' }])
		const larger = plan({ databaseSku: 'Standard_D2ds_v5' })?.namespace
		if (larger === undefined) throw new Error('the provider offers no plan')
		expect(capabilities.normalize(larger)).toEqual(larger)
		const target = azureNamespaceTargetCodec.decode(larger.target.payload)
		expect(target.databaseSku).toBe('Standard_D2ds_v5')
		const made = { ...larger, target: { ...larger.target, payload: azureNamespaceTargetCodec.encode({ ...target, databaseState: 'ready' }) } }
		expect(facts(made)).toContainEqual({ label: 'Database server', value: DATABASE, resource: true })
		expect(() => capabilities.normalize(made)).toThrow('never submitted')
		const refused = azureNamespaceTargetCodec.encode({ ...target, databaseState: 'requested', databaseRefusal: 'SkuNotAvailable' })
		const shown = capabilities.operator?.present({ ...larger, target: { ...larger.target, payload: refused } })
		expect(shown?.instructions.join(' ')).toContain('(SkuNotAvailable)')
		for (const databaseSku of ['Standard_M8', 'B1ms', 2]) expect(() => plan({ databaseSku })).toThrow('databaseSku')
	})

	test('a target of another installation, environment name or without a prefix is refused', () => {
		const { capabilities } = setup()
		const namespace = planned(capabilities)
		const target = azureNamespaceTargetCodec.decode(namespace.target.payload)
		const withTarget = (changed: AzureNamespaceTarget): ProviderDeploymentNamespace => ({
			...namespace,
			target: { ...namespace.target, payload: azureNamespaceTargetCodec.encode(changed) },
		})
		expect(() => capabilities.normalize(withTarget({ ...target, resourceGroup: 'another' }))).toThrow('another subscription or resource group')
		expect(() => capabilities.normalize(withTarget({ ...target, location: 'westeurope' }))).toThrow('another location')
		expect(() => capabilities.normalize(withTarget({ ...target, managedEnvironment: 'someone-elses' }))).toThrow('another managed environment')
		const { subnetPrefix: _prefix, ...withoutPrefix } = target
		expect(() => capabilities.normalize(withTarget(withoutPrefix))).toThrow('no subnet prefix')
	})

	test('a caller chooses neither the proxy pin nor what is built of it, and a stored pin and image outlive a pass', async () => {
		const { capabilities } = setup()
		const namespace = planned(capabilities)
		const target = azureNamespaceTargetCodec.decode(namespace.target.payload)
		const withTarget = (change: Partial<AzureNamespaceTarget>): ProviderDeploymentNamespace => ({
			...namespace,
			target: { ...namespace.target, payload: azureNamespaceTargetCodec.encode({ ...target, ...change }) },
		})
		const older = { proxyCommitSha: 'e'.repeat(40) }
		const image = { proxyImageDigest: `sha256:${'a'.repeat(64)}`, proxyImageManifestSha256: 'b'.repeat(64) }
		expect(() => capabilities.normalize(withTarget(older))).toThrow('not one a caller chooses')
		const revision = { proxyAppFingerprint: 'c'.repeat(64), proxyAppToken: '0f8fad5b-d9cb-469f-a165-70867728950e' }
		expect(() => capabilities.normalize(withTarget(image))).toThrow('never submitted')
		expect(() => capabilities.normalize(withTarget(revision))).toThrow('never submitted')
		expect(() => capabilities.normalize(withTarget({ proxyHosts: [{ host: 'notes.example.com', state: 'served' }] }))).toThrow('never submitted')
		expect(() => capabilities.normalize(withTarget({ proxyRepository: 'someone/else' }))).toThrow('another repository')
		const stored = withTarget({ ...older, ...image, ...revision })
		expect(await capabilities.reconcile(mutation(stored))).toEqual(stored)
	})

	test('provisions the subnet, then the managed environment in it, and waits for it', async () => {
		const { capabilities, calls } = setup({ states: ['inProgress', 'succeeded'] })
		const namespace = planned(capabilities)
		expect(await capabilities.provision(mutation(namespace))).toEqual(namespace)
		expect(calls).toEqual([
			`getSubnet ${NAME}`,
			`putSubnet fabrika/${NAME} ${PREFIX}`,
			`getManagedEnvironment ${NAME}`,
			`putManagedEnvironment ${NAME} germanywestcentral ${SUBNET_ID}`,
			'sleep',
			`getManagedEnvironment ${NAME}`,
			'sleep',
			`getManagedEnvironment ${NAME}`,
			...SETTLED,
		])
	})

	test('a subnet Azure is still writing is read until it settles, and one that never does is left to a reconcile', async () => {
		const settled = setup({ subnetStates: ['inProgress', 'succeeded'] })
		await settled.capabilities.provision(mutation(planned(settled.capabilities)))
		expect(settled.calls.slice(0, 7)).toEqual([
			`getSubnet ${NAME}`,
			`putSubnet fabrika/${NAME} ${PREFIX}`,
			'sleep',
			`getSubnet ${NAME}`,
			'sleep',
			`getSubnet ${NAME}`,
			`getManagedEnvironment ${NAME}`,
		])

		const stuck = setup({ subnetStates: ['inProgress'] })
		const error = await failure(stuck.capabilities.provision(mutation(planned(stuck.capabilities))))
		expect(error).toMatchObject({ code: 'azureEnvironmentPending', retryable: true })
		expect(stuck.calls.filter((call) => call === 'sleep')).toHaveLength(AZURE_SUBNET_POLLS)
		expect(stuck.calls.filter((call) => call.startsWith('getManagedEnvironment'))).toHaveLength(0)
	})

	test('a network busy with another write is retried, any other refusal is not', async () => {
		const refusal = (code: string) => new AzureError('Subnets.CreateOrUpdate', code, 409, null, false)
		const provisioned = (code: string): Promise<ProviderNamespaceError> => {
			const { capabilities } = setup({ putSubnetError: refusal(code) })
			return failure(capabilities.provision(mutation(planned(capabilities))))
		}
		expect(await provisioned('AnotherOperationInProgress')).toMatchObject({ code: 'azureCall', retryable: true })
		expect(await provisioned('NetcfgSubnetRangesOverlap')).toMatchObject({ code: 'azureCall', retryable: false })
	})

	test("writes nothing that exists but the logs' setting and the proxy's right to pull, which change nothing again", async () => {
		const subnet: Subnet = { addressPrefix: PREFIX, delegated: true, state: 'succeeded' }
		const environment: ManagedEnvironment = { location: 'germanywestcentral', subnetId: SUBNET_ID, state: 'succeeded' }
		const { capabilities, calls } = setup({ subnet, environment })
		await capabilities.reconcile(mutation(planned(capabilities)))
		expect(calls).toEqual([`getSubnet ${NAME}`, `getManagedEnvironment ${NAME}`, ...SETTLED])
	})

	test('an environment still being set up when the wait ends is left to a reconcile', async () => {
		const { capabilities, calls } = setup({ states: ['inProgress'] })
		const error = await failure(capabilities.provision(mutation(planned(capabilities))))
		expect(error).toMatchObject({ code: 'azureEnvironmentPending', retryable: true })
		expect(calls.filter((call) => call === 'sleep')).toHaveLength(AZURE_ENVIRONMENT_POLLS)
		expect(calls.filter((call) => call.startsWith('putManagedEnvironment'))).toHaveLength(1)
	})

	test('what exists otherwise is refused, never moved', async () => {
		const subnet: Subnet = { addressPrefix: PREFIX, delegated: true, state: 'succeeded' }
		const environment: ManagedEnvironment = { location: 'germanywestcentral', subnetId: SUBNET_ID, state: 'succeeded' }
		const cases: readonly (readonly [Scenario, string])[] = [
			[{ subnet: { ...subnet, addressPrefix: '10.20.9.0/27' } }, 'another address prefix'],
			[{ subnet: { ...subnet, delegated: false } }, 'not delegated'],
			[{ subnet: { ...subnet, state: 'failed' } }, 'failed to provision'],
			[{ subnet, environment: { ...environment, subnetId: '/subnets/another' } }, 'another subnet'],
			[{ subnet, environment: { ...environment, location: 'westeurope' } }, 'another location'],
			[{ subnet, environment, states: ['failed'] }, 'failed to provision'],
		]
		for (const [scenario, message] of cases) {
			const { capabilities, calls } = setup(scenario)
			const error = await failure(capabilities.provision(mutation(planned(capabilities))))
			expect(error.message).toContain(message)
			expect(error.retryable).toBe(false)
			expect(calls.filter((call) => call.startsWith('put'))).toEqual([])
		}
	})
})

describe('a registration', () => {
	const registration: ProviderRegistration = {
		app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes', ref: 'main' } },
		environment: {
			appId: 'notes',
			env: 'prod',
			target: { provider: 'azure', version: 1, payload: {} },
			artifact: { provider: 'azure', version: 1, payload: {} },
		},
	}

	test("is prepared with the environment's pull identity and its right to read its own repository", async () => {
		const { capabilities, calls } = setup()
		const prepared = await capabilities.prepareRegistration?.({ registration, signal: new AbortController().signal })
		expect(prepared).toBe(registration)
		expect(calls).toEqual([
			'putIdentity fabrika-app-5-notes-prod germanywestcentral',
			`putRepositoryRead fabrikaprod fabrika/apps/notes/prod ${PRINCIPAL}`,
		])
		expect(capabilities.registrationResourceClaims(registration)).toEqual([
			'app:e5-notes-prod',
			'job:j5-notes-prod',
			'identity:fabrika-app-5-notes-prod',
			'identity:fabrika-files-5-notes-prod',
		])
	})

	test('a claimed resource is read, never deleted: one answer per key, and an unknown kind is no answer', async () => {
		const { capabilities, calls } = setup()
		const signal = new AbortController().signal
		const namespace = planned(capabilities)
		const resourceKeys = ['app:e5-notes-prod', 'job:j5-notes-prod', 'identity:fabrika-app-5-notes-prod', `subnet:${NAME}`, `environment:${NAME}`]
		resourceKeys.push(`database:${DATABASE}`)
		const answers = await capabilities.claimedResources?.({ namespace, resourceKeys, signal })
		expect(answers?.map((answer) => answer.exists)).toEqual([true, false, false, false, false, true])
		expect(calls.every((call) => call.startsWith('get'))).toBe(true)
		const unknown = capabilities.claimedResources?.({ namespace, resourceKeys: ['bucket:x'], signal })
		expect(await unknown?.then(() => 'answered', () => 'refused')).toBe('refused')
	})
})
