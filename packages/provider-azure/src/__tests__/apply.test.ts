// The order the platform is brought up and upgraded in, and what stops a run before it changes anything. Azure, the
// vaults and DNS are in memory; every effect is recorded in the order it happened.

import type { InstallationAuthentication } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import { armResourcePath, AzureError } from '../azure/arm'
import type { BoundHost, JobExecution } from '../azure/container-apps'
import type { KeyVaultClient, VaultSecret } from '../azure/key-vault'
import { type HostCertificate, platformEdgeClient } from '../azure/platform-edge'
import { applyAzurePlatform, type AzurePlatformApplyInput, type AzurePlatformOperation } from '../installation/apply'
import type { AzureCoordinates } from '../installation/coordinates'
import { DEPLOYER_ACTIONS } from '../installation/deployer'
import type { AzureGroupTemplate } from '../installation/group-template'
import { azureProxyCertificateName } from '../installation/platform-proxy'
import { AZURE_RECORD_SECRET, parseAzureRecord } from '../installation/record'
import { runAzurePlatform } from '../installation/run'
import { armError, FAKE_SCOPE, fakeArm } from './helpers/fake-arm'

const GROUP = '/subscriptions/00000000-1111-4222-8333-444444444444/resourceGroups/fabrika-prod-platform/providers'
const COORDINATES: AzureCoordinates = {
	subscriptionId: '00000000-1111-4222-8333-444444444444',
	resourceGroup: 'fabrika-prod',
	platformResourceGroup: 'fabrika-prod-platform',
	location: 'germanywestcentral',
	registry: 'fabrikaprod',
	virtualNetwork: 'fabrika',
	databaseServer: 'fabrikaprod-platform',
	storageAccount: 'fabrikaprod',
	filesAccount: 'fabrikaprodfiles',
	keyVaultPrefix: 'fabrikaprod',
	control: {
		clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
		identityId: `${GROUP}/Microsoft.ManagedIdentity/userAssignedIdentities/fabrika-control`,
	},
}
const HOSTS = { iam: 'id.apps.example.com', control: 'console.apps.example.com', operations: 'ops.apps.example.com' }
const SERVICES = ['iam', 'control', 'operations'] as const
const DOMAIN = 'calmsea-12ab34cd.germanywestcentral.azurecontainerapps.io'
const VERIFICATION = 'ABCDEF0123456789ABCDEF0123456789'
const DIGEST = `sha256:${'a'.repeat(64)}`
const INSTALL: AzurePlatformOperation = {
	kind: 'install',
	choices: { environment: 'production', hosts: HOSTS, mcp: false },
	bringUp: { authentication: { passwordEnabled: true }, email: { kind: 'none' } },
	databaseAdminPassword: `Admin${'0'.repeat(40)}`,
}

/** A subscription with the foundation deployed and the hosts' records made. */
function subscription() {
	const events: string[] = []
	const lines: string[] = []
	const secrets = new Map<string, VaultSecret>()
	const apps = new Map<string, { latest: number; ready: number }>()
	const certificates = new Map<string, HostCertificate>()
	const records = new Map<string, readonly string[]>()
	for (const host of Object.values(HOSTS)) {
		records.set(`CNAME ${host}`, [`Proxy.${DOMAIN}.`])
		records.set(`TXT asuid.${host}`, ['another=value', VERIFICATION])
	}
	const executions: { name: string; states: JobExecution['state'][] }[] = []
	const state: {
		foundation: boolean
		boundElsewhere: boolean
		certificateState: HostCertificate['state']
		setup: JobExecution['state']
		neverReady: string
	} = {
		foundation: true,
		boundElsewhere: false,
		certificateState: 'issued',
		setup: 'succeeded',
		neverReady: '',
	}
	const templates = new Map<string, AzureGroupTemplate>()
	let boundHosts: readonly BoundHost[] = []
	let time = 0
	const execution = (entry: { name: string; states: JobExecution['state'][] }): JobExecution => {
		const [current = 'unknown', ...rest] = entry.states
		if (rest.length > 0) entry.states = rest
		return { name: entry.name, state: current, images: [] }
	}
	const input = (operation: AzurePlatformOperation): AzurePlatformApplyInput => ({
		coordinates: COORDINATES,
		operation,
		baseImage: `docker.io/oven/bun@${DIGEST}`,
		commitSha: 'c'.repeat(40),
		deployments: {
			deploy: ({ name, template }) => {
				const bound = JSON.stringify(template).split('SniEnabled').length - 1
				events.push(name === 'fabrika-proxy' ? `${name} with ${bound} bound` : name)
				templates.set(name, template)
				if (name === 'fabrika-proxy') {
					boundHosts = SERVICES.filter((service) => JSON.stringify(template).includes(`/${azureProxyCertificateName(service, HOSTS[service])}`))
						.map((service) => ({ host: HOSTS[service], certificate: azureProxyCertificateName(service, HOSTS[service]) }))
				}
				for (const { type, name: resource } of template.resources) {
					if (type === 'Microsoft.App/containerApps') {
						const app = apps.get(String(resource)) ?? { latest: 0, ready: 0 }
						apps.set(String(resource), { ...app, latest: app.latest + 1 })
					}
				}
				if (name === 'fabrika-certificates') {
					for (const service of SERVICES) {
						certificates.set(azureProxyCertificateName(service, HOSTS[service]), { host: HOSTS[service], state: state.certificateState })
					}
				}
				return Promise.resolve()
			},
		},
		containerApps: {
			getContainerApp: (name) => {
				const app = apps.get(name)
				if (app === undefined) return Promise.resolve(null)
				const answer = {
					provisioningState: 'succeeded',
					latestRevisionName: `${name}--${app.latest}`,
					...(app.ready === 0 ? {} : { latestReadyRevisionName: `${name}--${app.ready}` }),
					...(name === 'proxy' ? { boundHosts: state.boundElsewhere ? [{ host: HOSTS.iam, certificate: 'bought' }] : boundHosts } : {}),
				} as const
				// Ready at the next read.
				if (state.neverReady !== name) app.ready = app.latest
				return Promise.resolve(answer)
			},
			startJob: () => {
				events.push('setup runs')
				executions.push({ name: `setup-${executions.length}`, states: ['running', state.setup] })
				return Promise.resolve(`setup-${executions.length - 1}`)
			},
			listJobExecutions: () => Promise.resolve(executions.map((entry) => ({ name: entry.name, state: entry.states[0] ?? 'unknown', images: [] }))),
			getJobExecution: (_, name) => {
				const entry = executions.find((candidate) => candidate.name === name)
				if (entry === undefined) return Promise.resolve(null)
				const read = execution(entry)
				if (read.state !== 'running' && read.state !== 'unknown') events.push(`${name} ended`)
				return Promise.resolve(read)
			},
		},
		edge: {
			getEdge: () => Promise.resolve(state.foundation ? { defaultDomain: DOMAIN, verificationId: VERIFICATION } : null),
			getCertificate: (_, name) => Promise.resolve(certificates.get(name) ?? null),
		},
		vault: (vault): KeyVaultClient => ({
			readSecret: (name) => Promise.resolve(secrets.get(`${vault}/${name}`) ?? null),
			writeSecret: (name, value) => {
				const version = (secrets.size + 1).toString(16).padStart(32, '0')
				secrets.set(`${vault}/${name}`, { value, version })
				if (name === AZURE_RECORD_SECRET) events.push('record')
				return Promise.resolve(version)
			},
		}),
		lookup: (type, name) => Promise.resolve(records.get(`${type} ${name}`) ?? []),
		images: ({ hosts, manifest }) => {
			events.push('images')
			expect(manifest.json).toContain(hosts.iam)
			return Promise.resolve({ servicesDigest: DIGEST, proxyDigest: DIGEST })
		},
		log: (line) => void lines.push(line),
		now: () => time,
		sleep: (ms) => {
			time += ms
			return Promise.resolve()
		},
	})
	const run = async (operation: AzurePlatformOperation, more: Partial<AzurePlatformApplyInput> = {}): Promise<readonly string[]> => {
		events.length = 0
		await applyAzurePlatform({ ...input(operation), ...more })
		return [...events]
	}
	return { input, run, events, lines, secrets, apps, certificates, records, executions, state, templates }
}

async function failure(call: Promise<unknown>): Promise<string> {
	try {
		await call
	} catch (error) {
		if (error instanceof Error) return error.message
		throw error
	}
	throw new Error('the call did not fail')
}

describe('an install', () => {
	test('sets the database up before the services, and binds the hosts once their certificates are issued', async () => {
		expect(await subscription().run(INSTALL)).toEqual([
			'record',
			'images',
			'fabrika-setup',
			'setup runs',
			'setup-0 ended',
			'fabrika-services',
			'fabrika-proxy with 0 bound',
			'fabrika-certificates',
			'fabrika-proxy with 3 bound',
		])
	})

	// The templates' resource types only. The calls the clients make are not compared: `DEPLOYER_ACTIONS` is kept by hand.
	test("its templates hold no resource type the sidecar's deployer may not write", async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		const types = new Set([...azure.templates.values()].flatMap(({ resources }) => resources.map((resource) => String(resource['type']))))
		expect(types.size).toBeGreaterThan(2)
		for (const type of types) expect(DEPLOYER_ACTIONS).toContain(`${type}/write`)
	})

	test('registers the console and IAM with IAM once everything serves, and so does an upgrade', async () => {
		const azure = subscription()
		// The console's and IAM's app ids.
		const registered = async (operation: AzurePlatformOperation): Promise<readonly string[]> => {
			azure.events.length = 0
			await runAzurePlatform({
				options: { coordinatesFile: 'outputs.json', baseImage: `docker.io/oven/bun@${DIGEST}`, unattended: true, operation },
				coordinates: COORDINATES,
				release: { directory: '/checkout', commitSha: 'a'.repeat(40) },
				confirmations: { confirm: () => Promise.resolve(true) },
				log: (line) => void azure.lines.push(line),
				tokensFor: () => ({ token: () => Promise.resolve('a-token') }),
				clients: () => azure.input(operation),
				register: ({ app, adminKey }) => {
					const key = azure.secrets.get('fabrikaprod-iam/fabrika-iam-provisioning-key')?.value
					azure.events.push(`register ${app}${adminKey === key ? '' : ' with another key'}`)
					return Promise.resolve()
				},
			})
			return azure.events.slice(-3)
		}
		expect(await registered(INSTALL)).toEqual(['fabrika-proxy with 3 bound', 'register vozka', 'register propustka'])
		expect(azure.lines.at(-1)).toContain('`platform admin --provider=azure`')
		expect(await registered({ kind: 'upgrade' })).toEqual(['fabrika-proxy with 3 bound', 'register vozka', 'register propustka'])
	})

	test('that stopped before its services goes on, and takes away the claims a sign-in must carry only when told to', async () => {
		const azure = subscription()
		const oidc = { issuer: 'https://login.example.com', clientId: 'fabrika', clientSecret: 'the-oidc-secret' }
		const named = { passwordEnabled: false, oidc: { ...oidc, requiredClaims: '{"hd":"example.com"}' } } as const
		const install = (authentication: InstallationAuthentication, removesRequiredClaims = false): AzurePlatformOperation => ({
			...INSTALL,
			bringUp: { authentication, email: { kind: 'none' } },
			removesRequiredClaims,
		})
		const stopping = { images: () => Promise.reject(new Error('the build failed')) }
		expect(await failure(azure.run(install(named), stopping))).toBe('the build failed')
		expect(azure.events).toEqual(['record'])
		const approve = () => Promise.reject(new Error('the operator was asked'))
		expect(await failure(azure.run(install({ passwordEnabled: false, oidc }), { approve }))).toContain('--remove-oidc-required-claims')
		expect(azure.events).toEqual([])
		const recordKey = `fabrikaprod-setup/${AZURE_RECORD_SECRET}`
		const claims = async (operation: AzurePlatformOperation) => {
			expect(await failure(azure.run(operation, stopping))).toBe('the build failed')
			return parseAzureRecord(azure.secrets.get(recordKey)?.value ?? '').bringUp.iam.values['OIDC_REQUIRED_CLAIMS']
		}
		expect(await claims(install(named))).toBe('{"hd":"example.com"}')
		const requiring = azure.secrets.get(recordKey)
		expect(await claims(install({ passwordEnabled: false, oidc }, true))).toBeUndefined()
		// Claims written into the record while the question stands count too.
		const edited = () => {
			if (requiring !== undefined) azure.secrets.set(recordKey, requiring)
			return Promise.resolve(true)
		}
		expect(await failure(azure.run(install({ passwordEnabled: false, oidc }), { approve: edited }))).toContain('--remove-oidc-required-claims')
		expect(azure.events).toEqual([])
		expect(azure.secrets.get(recordKey)).toBe(requiring)
	})

	test('stops before anything is written or built while a DNS record is missing, and names every one', async () => {
		const azure = subscription()
		azure.records.delete(`TXT asuid.${HOSTS.iam}`)
		azure.records.set(`CNAME ${HOSTS.control}`, ['elsewhere.example.net'])
		const message = await failure(azure.run(INSTALL))
		expect(message.split('\n').slice(1)).toEqual([
			`  TXT asuid.${HOSTS.iam} -> ${VERIFICATION}`,
			`  CNAME ${HOSTS.control} -> proxy.${DOMAIN}`,
		])
		expect([azure.events, azure.secrets.size]).toEqual([[], 0])
	})

	test('stops without the foundation, and where the services already run', async () => {
		const azure = subscription()
		azure.state.foundation = false
		expect(await failure(azure.run(INSTALL))).toContain('deploy the foundation first')
		azure.state.foundation = true
		await azure.run(INSTALL)
		expect(await failure(azure.run(INSTALL))).toContain('`upgrade` changes it')
		expect(azure.events).toEqual([])
	})

	test('goes no further than a setup that failed, and is run again as an install', async () => {
		const azure = subscription()
		azure.state.setup = 'failed'
		expect(await failure(azure.run(INSTALL))).toContain('the database setup setup-0 ended as failed')
		expect(azure.events.at(-1)).toBe('setup-0 ended')
		azure.state.setup = 'succeeded'
		expect((await azure.run(INSTALL)).at(-1)).toBe('fabrika-proxy with 3 bound')
	})

	test('whose certificates are not issued says so, and an upgrade finishes it', async () => {
		const azure = subscription()
		azure.state.certificateState = 'failed'
		const message = await failure(azure.run(INSTALL))
		expect(message).toContain(HOSTS.operations)
		expect(message).toContain('run `upgrade`')
		azure.state.certificateState = 'issued'
		expect((await azure.run({ kind: 'upgrade' })).at(-1)).toBe('fabrika-proxy with 3 bound')
	})
})

describe('an upgrade', () => {
	test('keeps every host bound and asks for no certificate', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		expect(await azure.run({ kind: 'upgrade' })).toEqual([
			'images',
			'fabrika-setup',
			'setup runs',
			'setup-1 ended',
			'fabrika-services',
			'fabrika-proxy with 3 bound',
		])
	})

	test('waits for a setup an earlier run left running before it starts its own', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		azure.executions.push({ name: 'setup-left', states: ['running', 'running', 'failed'] })
		const events = await azure.run({ kind: 'upgrade' })
		expect(events.slice(1, 5)).toEqual(['fabrika-setup', 'setup-left ended', 'setup runs', 'setup-2 ended'])
	})

	test('an earlier setup in a state Azure does not know is waited for, until the job has ended it', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		azure.executions.push({ name: 'setup-left', states: ['unknown', 'running', 'succeeded'] })
		expect((await azure.run({ kind: 'upgrade' })).slice(1, 4)).toEqual(['fabrika-setup', 'setup-left ended', 'setup runs'])
		azure.executions.push({ name: 'setup-lost', states: ['unknown'] })
		expect((await azure.run({ kind: 'upgrade' })).at(-1)).toBe('fabrika-proxy with 3 bound')
		expect(azure.lines.at(-1)).toContain('the platform serves')
	})

	test('never unbinds a host that serves, whatever state its certificate shows', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		const name = azureProxyCertificateName('iam', HOSTS.iam)
		for (const state of ['pending', 'failed'] as const) {
			azure.certificates.set(name, { host: HOSTS.iam, state })
			const events = await azure.run({ kind: 'upgrade' })
			expect(events.filter((event) => /proxy|certificates/.test(event))).toEqual(['fabrika-proxy with 3 bound'])
			expect(azure.lines).toContain(`azure: warning: ${HOSTS.iam} keeps its certificate, which Azure shows as ${state}`)
		}
	})

	test('stops before anything changes where a host serves with a certificate of somebody else', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		azure.state.boundElsewhere = true
		expect(await failure(azure.run({ kind: 'upgrade' }))).toContain(`${HOSTS.iam} with a certificate that is not the installation's own`)
		expect(azure.events).toEqual([])
	})

	test('only warns of a record that is missing or cannot be looked up once the host is certified', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		const warning = `azure: warning: a DNS record the certificate's renewal needs was not found: CNAME ${HOSTS.iam} -> proxy.${DOMAIN}`
		azure.records.delete(`CNAME ${HOSTS.iam}`)
		await azure.run({ kind: 'upgrade' })
		expect(azure.lines.filter((line) => line.includes('warning'))).toEqual([warning])
		azure.lines.length = 0
		await azure.run({ kind: 'upgrade' }, { lookup: () => Promise.reject(new Error('no answer')) })
		expect(azure.lines.filter((line) => line.includes('warning'))).toHaveLength(6)
		// An install needs an answer.
		expect(await failure(subscription().run(INSTALL, { lookup: () => Promise.reject(new Error('no answer')) }))).toBe('no answer')
	})

	test('changes MCP authoring when it is told to, and keeps it otherwise', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		const recorded = () => azure.secrets.get(`fabrikaprod-setup/${AZURE_RECORD_SECRET}`)?.value
		await azure.run({ kind: 'upgrade', mcp: true })
		expect(recorded()).toContain('"mcp":true')
		expect(await azure.run({ kind: 'upgrade' })).not.toContain('record')
		expect(recorded()).toContain('"mcp":true')
	})

	test('stops without an installation, and where the services lost their record', async () => {
		const azure = subscription()
		expect(await failure(azure.run({ kind: 'upgrade' }))).toContain('run `install`')
		await azure.run(INSTALL)
		azure.secrets.delete(`fabrikaprod-setup/${AZURE_RECORD_SECRET}`)
		for (const operation of [INSTALL, { kind: 'upgrade' }] as const) {
			expect(await failure(azure.run(operation))).toContain("recover the record's secret")
		}
		expect(azure.events).toEqual([])
	})

	test('leaves the proxy alone when a service never gets ready', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		azure.state.neverReady = 'control'
		expect(await failure(azure.run({ kind: 'upgrade' }))).toContain('no new revision of control was ready in 15 minutes')
		expect(azure.events.at(-1)).toBe('fabrika-services')
	})

	test('a read that failed for a moment is read again; one refused stops the run', async () => {
		const azure = subscription()
		await azure.run(INSTALL)
		let failures = 0
		const failing = (code: string, retryable: boolean): Partial<AzurePlatformApplyInput> => ({
			containerApps: {
				getContainerApp: (name) => {
					failures += 1
					// The first five are the run's own checks, before anything is deployed.
					if (failures === 6) return Promise.reject(new AzureError('ContainerApps.Get', code, 503, null, retryable))
					const app = azure.apps.get(name)
					return Promise.resolve({
						provisioningState: 'succeeded',
						latestRevisionName: `${name}--${app?.latest}`,
						latestReadyRevisionName: `${name}--${app?.latest}`,
					})
				},
				startJob: () => Promise.resolve('setup-1'),
				listJobExecutions: () => Promise.resolve([]),
				getJobExecution: (_, name) => Promise.resolve({ name, state: 'succeeded', images: [] }),
			},
		})
		await azure.run({ kind: 'upgrade' }, failing('ServiceUnavailable', true))
		failures = 0
		expect(await failure(azure.run({ kind: 'upgrade' }, failing('AuthorizationFailed', false)))).toContain('AuthorizationFailed')
	})
})

describe("the platform's edge", () => {
	const ENVIRONMENT = armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['managedEnvironments', 'fabrika-platform'])
	const CERTIFICATE = `${ENVIRONMENT}/managedCertificates/iam-0123456789ab`
	const client = (handlers: Parameters<typeof fakeArm>[1]) => platformEdgeClient(fakeArm('2026-07-01', handlers).options, FAKE_SCOPE)

	test("is the environment's domain and verification code", async () => {
		const properties = { defaultDomain: DOMAIN, customDomainConfiguration: { customDomainVerificationId: VERIFICATION } }
		expect(await client({ [`GET ${ENVIRONMENT}`]: () => ({ properties }) }).getEdge('fabrika-platform')).toEqual({
			defaultDomain: DOMAIN,
			verificationId: VERIFICATION,
		})
		expect(await client({ [`GET ${ENVIRONMENT}`]: () => armError('ResourceNotFound', 404) }).getEdge('fabrika-platform')).toBeNull()
	})

	test('reads a certificate as issued only when Azure says that it succeeded', async () => {
		const read = (provisioningState?: string) =>
			client({ [`GET ${CERTIFICATE}`]: () => ({ properties: { subjectName: HOSTS.iam, provisioningState } }) })
				.getCertificate('fabrika-platform', 'iam-0123456789ab')
		expect(await read('Succeeded')).toEqual({ host: HOSTS.iam, state: 'issued' })
		for (const pending of ['Pending', 'AWordNobodyListed', undefined]) expect(await read(pending)).toMatchObject({ state: 'pending' })
		expect(await read('Failed')).toMatchObject({ state: 'failed' })
	})

	test('asks for a certificate Azure validates by the CNAME', async () => {
		const { options, calls } = fakeArm('2026-07-01', { [`PUT ${CERTIFICATE}`]: () => ({ properties: { subjectName: HOSTS.iam } }) })
		const edge = platformEdgeClient(options, FAKE_SCOPE)
		await edge.putCertificate('fabrika-platform', 'iam-0123456789ab', { host: HOSTS.iam, location: 'germanywestcentral' })
		expect(calls.map(({ body }) => body)).toEqual([
			{ location: 'germanywestcentral', properties: { subjectName: HOSTS.iam, domainControlValidation: 'CNAME' } },
		])
		const bad = edge.putCertificate('fabrika-platform', 'iam-0123456789ab', { host: 'not a host', location: 'germanywestcentral' })
		expect(await bad.then(() => '', String)).toContain('not a host')
		expect(calls).toHaveLength(1)
	})
})
