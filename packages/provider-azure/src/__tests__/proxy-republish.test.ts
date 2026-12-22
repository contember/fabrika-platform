// A namespace proxy's app and its republish over fakes of Azure: the one app with a public ingress, a revision recorded
// before it is put and named the same on every retry, and a reconcile that drives the proxy to its members.

import { appEnvironmentId, proxySecretVariable, sha256Hex } from '@fabrika/auth-core'
import { type ProviderNamespaceCapabilities, ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { AzureError } from '../azure/arm'
import type { BlobBlockWriter } from '../azure/blob-upload'
import { type AppHost, checkWorkloadSpecs, type ContainerAppSpec, type ProvisioningState, type Revision } from '../azure/container-apps'
import { NAMESPACE_DATABASE_ADMIN, type PostgresClient } from '../azure/postgres'
import type { AzureNamespaceTarget } from '../codecs'
import { azurePlatformModel } from '../installation/platform-model'
import {
	AZURE_PROXY_HEALTH_PATH,
	AZURE_PROXY_HEALTH_PORT,
	AZURE_PROXY_PORT,
	AZURE_PROXY_ROLLOUT_FAILED,
	azureProxyApp,
	azureProxyAppFingerprint,
	type AzureProxyIam,
	checkAzureProxyIam,
	ensureAzureProxyApp,
} from '../proxy-app'
import { azureProxyManifestFile } from '../proxy-attempt'
import { AZURE_PROXY_PENDING, AZURE_PROXY_WAIT_MS, type AzureProxyRepublishContext, withAzureProxyRepublish } from '../proxy-republish'
import { azureRevisionSuffix } from '../resources'
import { INSTALLATION, member, namespaceOf, PLANNED, PROXY_REPOSITORY, PROXY_SOURCE, recorder, targetOf } from './helpers/namespace-proxy'

const DIGEST = `sha256:${'a'.repeat(64)}`
const TOKEN = '0f8fad5b-d9cb-469f-a165-70867728950e'
const APP = 'p6-shared-prod'
const IAM: AzureProxyIam = { issuer: 'https://iam.example.com', key: 'px_iam_key_not_to_leak' }
const MEMBERS = [member()]
const MEMBER_SECRET = proxySecretVariable(appEnvironmentId('notes', 'prod'))
const BUILT: AzureNamespaceTarget = {
	...PLANNED,
	proxyImageDigest: DIGEST,
	proxyImageManifestSha256: sha256Hex(azureProxyManifestFile('shared', MEMBERS)),
}
const appOf = (members: readonly ProviderNamespaceMember[] = MEMBERS, iam = IAM) =>
	azureProxyApp({ namespace: { id: 'shared', env: 'prod' }, installation: INSTALLATION, imageDigest: DIGEST, iam, members })
const SET: AzureNamespaceTarget = { ...BUILT, proxyAppFingerprint: azureProxyAppFingerprint(appOf()), proxyAppToken: TOKEN }
const SERVING: Revision = { provisioningState: 'provisioned', runningState: 'running', healthState: 'healthy', active: true, trafficWeight: 100 }

async function failure(call: Promise<unknown>): Promise<ProviderNamespaceError> {
	const error: unknown = await call.then(() => null, (caught: unknown) => caught)
	if (error instanceof ProviderNamespaceError) return error
	throw new Error('the call did not fail as a namespace does')
}

describe("a namespace proxy's app", () => {
	test('is the one app with a public ingress, on the listeners of the platform proxy', () => {
		const app = appOf()
		checkWorkloadSpecs({ ...app, revisionSuffix: azureRevisionSuffix(TOKEN) }, null)
		expect(app.ingress).toEqual({ external: true, targetPort: AZURE_PROXY_PORT })
		expect(app).toMatchObject({ managedEnvironment: 'n6-shared-prod', identity: 'fabrika-proxy-6-shared-prod' })
		expect(app.containers[0]?.image).toBe(`fabrikaprod.azurecr.io/${PROXY_REPOSITORY}@${DIGEST}`)
		// The two proxies are one image, so its ports are the installation model's.
		const { health, ports } = azurePlatformModel.services.proxy
		expect(health).toEqual({ port: AZURE_PROXY_HEALTH_PORT, path: AZURE_PROXY_HEALTH_PATH })
		expect(ports.find(({ name }) => name === 'http')?.port).toBe(AZURE_PROXY_PORT)
	})

	test("holds the IAM key and each routed member's proxy secret as secrets, and shows neither", () => {
		const app = appOf([member(), member({ appId: 'pending', access: undefined, proxySecret: 'of-a-member-not-routed' })])
		expect(app.secrets.map(({ value }) => value).sort()).toEqual(['member-secret-not-to-leak', IAM.key])
		const env = app.containers[0]?.env ?? []
		expect(env.map(({ name }) => name)).toEqual(['FABRIKA_IAM_ISSUER', ...['FABRIKA_IAM_KEY', MEMBER_SECRET].sort()])
		for (const secret of [IAM.key, 'member-secret-not-to-leak']) expect(JSON.stringify(app.containers)).not.toContain(secret)
	})

	test('a new key, issuer or member secret is another revision with the same image', () => {
		const of = (...input: Parameters<typeof appOf>) => azureProxyAppFingerprint(appOf(...input))
		expect(of()).toBe(of())
		const others = [
			of(MEMBERS, { ...IAM, key: 'px_new' }),
			of(MEMBERS, { ...IAM, issuer: 'https://id.example.com' }),
			of([member({ proxySecret: 'new' })]),
		]
		expect(new Set([of(), ...others]).size).toBe(4)
	})

	test('the IAM of the proxies is an https origin with a key', () => {
		expect(checkAzureProxyIam({ ...IAM, issuer: 'https://iam.example.com/' })).toEqual(IAM)
		expect(checkAzureProxyIam({ ...IAM, issuer: 'http://localhost:3000' }).issuer).toBe('http://localhost:3000')
		for (const issuer of ['iam.example.com', 'http://iam.example.com', 'https://me:word@iam.example.com']) {
			expect(() => checkAzureProxyIam({ ...IAM, issuer })).toThrow('IAM issuer')
		}
		expect(() => checkAzureProxyIam({ ...IAM, key: ' ' })).toThrow('IAM key is empty')
	})
})

/** An Azure whose proxy app has `revision` and `app`, and which takes the PUT unless `refused`. */
function setup(change: { revision?: Revision | null; app?: ProvisioningState | null; hosts?: readonly AppHost[]; refused?: AzureError } = {}) {
	const calls: string[] = []
	const events = recorder(calls)
	const specs: ContainerAppSpec[] = []
	const apps = {
		putContainerApp: async (name: string, spec: ContainerAppSpec) => {
			calls.push(`putContainerApp ${name} ${spec.revisionSuffix}`)
			specs.push(spec)
			if (change.refused !== undefined) throw change.refused
			return { provisioningState: 'inProgress' as const }
		},
		getContainerApp: async () =>
			change.app === undefined || change.app === null
				? null
				: { provisioningState: change.app, ...(change.hosts === undefined ? {} : { hosts: change.hosts }) },
		getRevision: async (name: string, suffix: string) => {
			calls.push(`getRevision ${name} ${suffix}`)
			return change.revision === undefined ? SERVING : change.revision
		},
	}
	const ensure = (target: AzureNamespaceTarget) =>
		ensureAzureProxyApp({
			namespace: namespaceOf(target),
			members: MEMBERS,
			installation: INSTALLATION,
			proxySource: PROXY_SOURCE,
			iam: IAM,
			clients: { apps },
			events,
			signal: new AbortController().signal,
			newToken: () => TOKEN,
		})
	return { calls, events, specs, apps, ensure }
}
const PUT = `putContainerApp ${APP} ${azureRevisionSuffix(TOKEN)}`

describe("the rollout of a namespace proxy's app", () => {
	test('records the revision before it asks for it, and settles once that revision serves', async () => {
		const { calls, events, ensure } = setup()
		const first = await ensure(BUILT)
		expect(calls).toEqual(['checkpoint', 'boundary', PUT])
		expect(events.targets).toEqual([SET])
		expect(first.state).toBe('pending')
		expect((await ensure(targetOf(first.namespace))).state).toBe('serving')
		expect(calls.filter((call) => call === PUT)).toHaveLength(1)
		// Another fingerprint than the recorded one is a new revision, whatever runs.
		await ensure({ ...SET, proxyAppFingerprint: 'f'.repeat(64) })
		expect(calls.filter((call) => call === PUT)).toHaveLength(2)
	})

	test('puts the same revision again where Azure shows none, and waits while the app is at work', async () => {
		for (const [app, puts] of [[null, 1], ['succeeded', 1], ['inProgress', 0]] as const) {
			const { calls, events, ensure } = setup({ revision: null, app })
			expect((await ensure(SET)).state).toBe('pending')
			expect(calls.filter((call) => call === PUT)).toHaveLength(puts)
			expect(events.targets).toEqual([])
		}
	})

	test("a new revision keeps the members' hosts the app has, certificates and all, and no other", async () => {
		const hosts: readonly AppHost[] = [{ host: 'notes.example.com', certificateId: '/a/certificate' }]
		// One added by hand, of a form the client refuses, must not stop the revision.
		const { specs, ensure } = setup({ app: 'succeeded', hosts: [...hosts, { host: '*.example.com' }] })
		await ensure(BUILT)
		expect(specs.map(({ ingress }) => ingress)).toEqual([{ external: true, targetPort: AZURE_PROXY_PORT, hosts }])
	})

	test('a PUT that meets another operation on the app is waited for, any other refusal is not', async () => {
		const refused = (status: number) => new AzureError('ContainerApps.CreateOrUpdate', 'Refused', status, null, false)
		expect((await setup({ refused: refused(409) }).ensure(BUILT)).state).toBe('pending')
		expect(await failure(setup({ refused: refused(400) }).ensure(BUILT))).toMatchObject({ code: 'azureCall', retryable: false })
	})

	test('a revision that failed is forgotten, so the next reconcile makes another', async () => {
		const cases = [
			{ change: { revision: { ...SERVING, runningState: 'failed' } }, retryable: false },
			// Azure refused the app itself: most likely the pull, whose right it did not know yet.
			{ change: { revision: null, app: 'failed' }, retryable: true },
		] as const
		for (const { change, retryable } of cases) {
			const { events, ensure } = setup(change)
			expect(await failure(ensure(SET))).toMatchObject({ code: AZURE_PROXY_ROLLOUT_FAILED, retryable })
			expect(events.targets).toEqual([BUILT])
		}
	})
})

describe("a namespace proxy's republish", () => {
	const writer: BlobBlockWriter = { partBytes: 4, writePart: async () => {}, complete: async () => {}, abort: async () => {} }
	/** An Azure that builds what it is asked for in two looks and then serves it. */
	function capabilities(change: { revision?: Revision | null; app?: ProvisioningState; databases?: PostgresClient } = {}) {
		const { calls, events, specs, apps } = setup(change)
		let clock = 0
		let image = ''
		let looks = 0
		const context: AzureProxyRepublishContext = {
			installation: INSTALLATION,
			proxySource: PROXY_SOURCE,
			iam: IAM,
			virtualNetwork: 'fabrika',
			databaseKey: 'ab'.repeat(32),
			clients: {
				apps,
				edge: {
					getEdge: async () => ({ defaultDomain: 'calmsea-12ab34cd.germanywestcentral.azurecontainerapps.io', verificationId: 'A1'.repeat(16) }),
					getCertificate: async () => null,
					putCertificate: async () => {},
				},
				databases: change.databases
					?? { subnetId: () => '', getServer: () => Promise.reject(new Error('no member needs a database')), putServer: async () => {} },
				blobWriter: () => writer,
				acr: {
					sourceUploadUrl: async () => ({ uploadUrl: 'https://store.example/upload', relativePath: 'source/abc.tar.gz' }),
					scheduleRun: async (request) => {
						calls.push('scheduleRun')
						image = request.kind === 'encodedTask' ? (request.values.find(({ name }) => name === 'image')?.value ?? '') : ''
						return { runId: 'cf1', state: 'queued', images: [] }
					},
					getRun: async (runId) => {
						calls.push('getRun')
						const [repository = '', tag = ''] = image.split(':')
						return looks++ === 0 ? { runId, state: 'running', images: [] } : { runId, state: 'succeeded', images: [{ repository, tag, digest: DIGEST }] }
					},
					cancelRun: async () => true,
				},
			},
			source: { upload: async ({ commitSha, dataFile }) => ({ commitSha, dataFileSha256: sha256Hex(dataFile.contents) }) },
			// The hosts' records are missing, so no host is put on the app: `proxy-hosts.test.ts` takes them further.
			lookup: async () => [],
			sleep: async (ms) => {
				clock += ms
			},
			now: () => clock,
		}
		const base: ProviderNamespaceCapabilities = {
			normalize: (namespace) => namespace,
			namespaceResourceClaims: () => [],
			registrationResourceClaims: () => [],
			provision: async ({ namespace }) => namespace,
			reconcile: async ({ namespace }) => {
				calls.push('base reconcile')
				return namespace
			},
		}
		const input = (target: AzureNamespaceTarget, members: readonly ProviderNamespaceMember[] = MEMBERS) => ({
			namespace: namespaceOf(target),
			members,
			events,
			signal: new AbortController().signal,
		})
		return { calls, specs, input, waited: () => clock, wrapped: withAzureProxyRepublish(base, context) }
	}

	test('a reconcile builds the proxy, waits for it and runs it; the next one only looks', async () => {
		const { calls, specs, input, wrapped } = capabilities()
		const target = targetOf(await wrapped.reconcile(input(PLANNED)))
		expect(target).toMatchObject({ proxyImageDigest: DIGEST, proxyAppFingerprint: SET.proxyAppFingerprint })
		expect(target.proxyRunId).toBeUndefined()
		const made = calls.filter((call) => call !== 'boundary' && call !== 'checkpoint').map((call) => call.split(' ')[0])
		expect(made).toEqual(['base', 'scheduleRun', 'getRun', 'getRun', 'putContainerApp', 'getRevision'])
		expect(specs).toHaveLength(1)
		calls.length = 0
		await wrapped.reconcile(input(target))
		expect(calls.map((call) => call.split(' ')[0])).toEqual(['base', 'getRevision'])
	})

	test('a pin moved by the operator is built by the next reconcile, though the members are the same', async () => {
		const { calls, specs, input, wrapped } = capabilities()
		const { namespace, members } = input({ ...SET, proxyCommitSha: 'b'.repeat(40) })
		const plan = wrapped.updates?.plan(namespace, { ...namespace.target, payload: { proxySource: 'current' } })
		if (plan === undefined) throw new Error('the provider moves no pin')
		const rebuilt = targetOf(await wrapped.reconcile(input(targetOf(plan.namespace), members)))
		expect(calls.filter((call) => call === 'scheduleRun')).toHaveLength(1)
		expect(rebuilt).toMatchObject({ proxyCommitSha: PROXY_SOURCE.commitSha, proxyImageDigest: DIGEST })
		// The registry of this test answers the old image's digest again, which is the revision that serves already.
		expect(specs).toHaveLength(0)
	})

	test('a proxy whose last member left is rebuilt after its pin moved, so no departed route stays', async () => {
		const { calls, input, wrapped } = capabilities()
		const { proxyImageDigest: _digest, proxyImageManifestSha256: _manifest, ...moved } = SET
		const emptied = targetOf(await wrapped.reconcile(input(moved, [])))
		expect(calls).toContain('scheduleRun')
		expect(emptied.proxyImageManifestSha256).toBe(sha256Hex(azureProxyManifestFile('shared', [])))
	})

	test("the hosts' DNS records are recorded before anything is built", async () => {
		const { input, wrapped } = capabilities()
		const result = await wrapped.republish?.({ ...input(PLANNED), wait: 'started' })
		expect(result === undefined ? undefined : targetOf(result.namespace)).toMatchObject({
			proxyRunId: 'cf1',
			proxyVerificationId: 'A1'.repeat(16),
			proxyHosts: [{ host: 'notes.example.com', state: 'records' }],
		})
	})

	test('more applications than the app holds secrets for are refused before a build', async () => {
		const { calls, input, wrapped } = capabilities()
		const members = Array.from({ length: 100 }, (_, index) => member({ appId: `app${index}`, domain: `app${index}.example.com` }))
		expect((await failure(wrapped.reconcile(input(PLANNED, members)))).message).toContain('at most 99 applications')
		expect(calls).toEqual(['base reconcile'])
	})

	test("Control's republish may answer once the build is started", async () => {
		const { input, waited, wrapped } = capabilities()
		const result = await wrapped.republish?.({ ...input(PLANNED), wait: 'started' })
		expect(result?.settled).toBe(false)
		expect(result === undefined ? undefined : targetOf(result.namespace).proxyRunId).toBe('cf1')
		expect(waited()).toBe(0)
	})

	test('a reconcile whose wait ran out is retryable, and goes on from what is recorded', async () => {
		const { calls, input, waited, wrapped } = capabilities({ revision: null, app: 'inProgress' })
		expect(await failure(wrapped.reconcile(input(SET)))).toMatchObject({ code: AZURE_PROXY_PENDING, retryable: true })
		expect(waited()).toBe(AZURE_PROXY_WAIT_MS)
		expect(calls).not.toContain('scheduleRun')
	})

	/** The member, with a table in its approved contract. */
	const withTable = (): ProviderNamespaceMember => {
		const plain = member()
		if (plain.access === undefined) throw new Error('the member has no approved access')
		return { ...plain, access: { ...plain.access, contract: { ...plain.access.contract, tables: notesArtifact.tables } } }
	}

	test('a database server is asked for before the proxy is built, and a reconcile ends once both serve', async () => {
		const seen: string[] = []
		const server = { location: INSTALLATION.location, subnetId: '/subnets/databases', administrator: NAMESPACE_DATABASE_ADMIN }
		let looks = 0
		const { calls, input, wrapped } = capabilities({
			databases: {
				subnetId: () => '/subnets/databases',
				// Not there, then being made, then ready.
				getServer: async () => {
					looks++
					return looks === 1 ? null : { ...server, state: looks === 2 ? 'working' : 'ready' }
				},
				putServer: async () => {
					seen.push(...calls)
				},
			},
		})
		const target = targetOf(await wrapped.reconcile(input(PLANNED, [withTable()])))
		expect(seen).not.toContain('scheduleRun')
		expect(looks).toBe(3)
		expect(target.databaseState).toBe('ready')
		expect(target.proxyImageDigest).toBe(DIGEST)
	})

	test('a server Azure refuses is recorded, and fails neither a reconcile nor the republish before a deploy', async () => {
		const refusal = new AzureError('FlexibleServers.CreateOrUpdate', 'SkuNotAvailable', 400, null, false)
		const { input, waited, wrapped } = capabilities({
			databases: { subnetId: () => '', getServer: async () => null, putServer: () => Promise.reject(refusal) },
		})
		const target = targetOf(await wrapped.reconcile(input(PLANNED, [withTable()])))
		expect(target).toMatchObject({ databaseState: 'requested', databaseRefusal: 'SkuNotAvailable', proxyImageDigest: DIGEST })
		const before = waited()
		expect((await wrapped.republish?.({ ...input(target, [withTable()]), wait: 'active' }))?.settled).toBe(true)
		// Nothing more is waited for.
		expect(waited()).toBe(before)
	})

	test('a server Azure never shows holds the namespace for one wait, and is then recorded as refused', async () => {
		const taken = new AzureError('FlexibleServers.CreateOrUpdate', 'ServerNameTaken', 409, null, false)
		const cases = [[async () => {}, 'ServerNotMade'], [() => Promise.reject(taken), 'ServerNameTaken']] as const
		for (const [putServer, databaseRefusal] of cases) {
			const { input, waited, wrapped } = capabilities({ databases: { subnetId: () => '', getServer: async () => null, putServer } })
			const target = targetOf(await wrapped.reconcile(input(PLANNED, [withTable()])))
			expect(target).toMatchObject({ databaseState: 'requested', databaseRefusal, proxyImageDigest: DIGEST })
			expect(waited()).toBe(AZURE_PROXY_WAIT_MS)
			// A pass that does not wait cannot tell a server that is late from one that never comes.
			const { databaseRefusal: _, ...before } = target
			const started = await wrapped.republish?.({ ...input(before, [withTable()]), wait: 'started' })
			expect(started?.settled).toBe(false)
			expect(started === undefined ? undefined : targetOf(started.namespace).databaseRefusal).toBeUndefined()
		}
	})

	test("a namespace without a member gets no proxy, and one whose last member left gets that member's route taken away", async () => {
		const { calls, input, wrapped } = capabilities()
		await wrapped.reconcile(input(PLANNED, []))
		expect(calls).toEqual(['base reconcile'])
		const emptied = targetOf(await wrapped.reconcile(input(SET, [])))
		expect(emptied.proxyImageManifestSha256).toBe(sha256Hex(azureProxyManifestFile('shared', [])))
		expect(calls).toContain('scheduleRun')
	})

	test("Control learns a member's hosts by the manifest's own rule", () => {
		expect(capabilities().wrapped.memberHosts?.(member({ domain: 'Notes.example.com' }))).toEqual(['notes.example.com'])
	})
})
