// The hosts of a namespace's proxy over a fake of Azure that keeps an app's hosts and its certificates: a host goes on the
// app once its records are there, is bound once its certificate is issued, and holds up no other.

import { describe, expect, test } from 'bun:test'
import { AzureError } from '../azure/arm'
import type { AppHost, ContainerApp, ContainerAppSpec } from '../azure/container-apps'
import type { HostCertificate } from '../azure/platform-edge'
import type { AzureNamespaceTarget, AzureProxyHost } from '../codecs'
import type { HostRecordLookup } from '../host-records'
import { AZURE_HOSTS_WAIT_MS, recordAzureProxyRecords, settleAzureProxyHosts } from '../proxy-hosts'
import { azureProxyHostsPresentation } from '../proxy-hosts-presentation'
import { azureNamespaceCertificateName, azureRevisionSuffix } from '../resources'
import { INSTALLATION, member, namespaceOf, PLANNED, PROXY_SOURCE, recorder, targetOf } from './helpers/namespace-proxy'

const DOMAIN = 'calmsea-12ab34cd.germanywestcentral.azurecontainerapps.io'
const VERIFICATION = 'A1B2'.repeat(16)
const TOKEN = '0f8fad5b-d9cb-469f-a165-70867728950e'
const NOTES = 'notes.example.com'
const TASKS = 'tasks.example.com'
const RESOURCES = { managedEnvironment: 'n6-shared-prod', proxyApp: 'p6-shared-prod' }
const SERVING: AzureNamespaceTarget = {
	...PLANNED,
	proxyImageDigest: `sha256:${'a'.repeat(64)}`,
	proxyImageManifestSha256: 'b'.repeat(64),
	proxyAppFingerprint: 'c'.repeat(64),
	proxyAppToken: TOKEN,
	proxyDomain: DOMAIN,
	proxyVerificationId: VERIFICATION,
}
const certificateId = (host: string): string =>
	`/subscriptions/${INSTALLATION.subscriptionId}/resourceGroups/${INSTALLATION.resourceGroup}/providers/Microsoft.App/managedEnvironments/n6-shared-prod/managedCertificates/${
		azureNamespaceCertificateName(host)
	}`

interface Scenario {
	/** The hosts on the app as the pass begins. */
	readonly live?: readonly AppHost[]
	/** The certificates there are, by host. */
	readonly certificates?: Readonly<Record<string, HostCertificate['state']>>
	/** The hosts whose DNS records are in place; every one when absent. */
	readonly inDns?: readonly string[]
	/** The state a certificate is read with once it was asked for. */
	readonly issues?: HostCertificate['state']
	/** What the app's PUT does with the hosts it is given: an error it throws, or `ignored`. */
	readonly put?: (hosts: readonly AppHost[]) => AzureError | 'ignored' | undefined
	/** Whether the app is still at work whenever it is read. */
	readonly busy?: boolean
	readonly signal?: AbortSignal
}

function setup(scenario: Scenario = {}) {
	const calls: string[] = []
	const events = recorder([])
	const specs: ContainerAppSpec[] = []
	const certificates = new Map(Object.entries(scenario.certificates ?? {}))
	let live = scenario.live ?? []
	let clock = 0
	const nameOf = (hosts: readonly AppHost[]): string => hosts.map(({ host, certificateId: id }) => (id === undefined ? host : `${host}+`)).join(' ')
	const lookup: HostRecordLookup = async (type, name) => {
		const host = name.replace(/^asuid\./, '')
		if (scenario.inDns !== undefined && !scenario.inDns.includes(host)) return []
		return [type === 'CNAME' ? `p6-shared-prod.${DOMAIN}.` : VERIFICATION]
	}
	const settle = (target: AzureNamespaceTarget, domains: readonly string[], wait: 'started' | 'active' = 'active') =>
		settleAzureProxyHosts({
			namespace: namespaceOf(target),
			members: domains.map((domain, index) => member({ appId: `app${index}`, domain })),
			installation: INSTALLATION,
			proxySource: PROXY_SOURCE,
			iam: { issuer: 'https://iam.example.com', key: 'px_iam_key_not_to_leak' },
			clients: {
				apps: {
					getContainerApp: async (): Promise<ContainerApp> => ({
						provisioningState: scenario.busy === true ? 'inProgress' : 'succeeded',
						...(live.length === 0 ? {} : { hosts: live }),
					}),
					putContainerApp: async (_name, spec) => {
						specs.push(spec)
						const hosts = spec.ingress.hosts ?? []
						calls.push(`put ${nameOf(hosts)}`.trim())
						const answer = scenario.put?.(hosts)
						if (answer instanceof AzureError) throw answer
						if (answer === undefined) live = hosts
						return { provisioningState: 'inProgress' }
					},
					getRevision: async () => null,
				},
				edge: {
					getCertificate: async (_environment, name) => {
						const found = [...certificates].find(([host]) => azureNamespaceCertificateName(host) === name)
						return found === undefined ? null : { host: found[0], state: found[1] }
					},
					putCertificate: async (environment, name, { host, location }) => {
						expect([environment, name, location]).toEqual(['n6-shared-prod', azureNamespaceCertificateName(host), INSTALLATION.location])
						calls.push(`certificate ${host}`)
						certificates.set(host, scenario.issues ?? 'issued')
					},
				},
			},
			lookup,
			events,
			signal: scenario.signal ?? new AbortController().signal,
			wait,
			sleep: async (ms) => {
				clock += ms
			},
			now: () => clock,
		})
	return { calls, events, specs, settle, live: () => live, waited: () => clock }
}
const refusal = (code: string, status = 400) => new AzureError('ContainerApps.CreateOrUpdate', code, status, null, false)

/** The hosts a pass left recorded. */
const recordedOf = async (pass: ReturnType<ReturnType<typeof setup>['settle']>): Promise<readonly AzureProxyHost[] | undefined> =>
	targetOf((await pass).namespace).proxyHosts

describe("the hosts of a namespace's proxy", () => {
	test('a host is put on the app, gets its certificate and is bound with it; the next pass changes nothing', async () => {
		const { calls, live, settle, specs } = setup()
		const first = await settle(SERVING, [NOTES])
		expect(first.settled).toBe(true)
		expect(calls).toEqual([`put ${NOTES}`, `certificate ${NOTES}`, `put ${NOTES}+`])
		expect(live()).toEqual([{ host: NOTES, certificateId: certificateId(NOTES) }])
		expect(targetOf(first.namespace).proxyHosts).toEqual([{ host: NOTES, state: 'served' }])
		// The revision that serves is named again, so the hosts make none.
		expect(new Set(specs.map(({ revisionSuffix }) => revisionSuffix))).toEqual(new Set([azureRevisionSuffix(TOKEN)]))
		await settle(targetOf(first.namespace), [NOTES])
		expect(calls).toHaveLength(3)
	})

	test('a host without its DNS records is not put on the app, and holds up no other', async () => {
		const { calls, settle, waited } = setup({ inDns: [TASKS] })
		expect(await recordedOf(settle(SERVING, [NOTES, TASKS]))).toEqual([{ host: NOTES, state: 'records' }, { host: TASKS, state: 'served' }])
		expect(calls.filter((call) => call.includes(NOTES))).toEqual([])
		expect(waited()).toBeLessThan(AZURE_HOSTS_WAIT_MS)
	})

	test("a host Azure refuses is recorded with Azure's code, and the others are served", async () => {
		const { calls, settle } = setup({
			put: (hosts) => hosts.some(({ host }) => host === NOTES) ? refusal('InvalidCustomHostNameValidation') : undefined,
		})
		const pass = await settle(SERVING, [NOTES, TASKS])
		expect(pass.settled).toBe(true)
		expect(targetOf(pass.namespace).proxyHosts).toEqual([
			{ host: NOTES, state: 'refused', reason: 'InvalidCustomHostNameValidation' },
			{ host: TASKS, state: 'served' },
		])
		expect(calls.filter((call) => call === `put ${NOTES}`)).toHaveLength(1)
		// It is tried again by the next pass, not left out for good.
		await settle(targetOf(pass.namespace), [NOTES, TASKS])
		expect(calls.filter((call) => call.startsWith(`put ${NOTES}`) || call.endsWith(` ${NOTES}`))).toHaveLength(2)
	})

	test('a PUT Azure takes and does not apply is not sent for ever', async () => {
		const { calls, settle } = setup({ put: () => 'ignored' })
		expect(await recordedOf(settle(SERVING, [NOTES]))).toEqual([{ host: NOTES, state: 'refused', reason: 'NotApplied' }])
		expect(calls).toEqual([`put ${NOTES}`])
	})

	test('a PUT that meets another operation is sent again later', async () => {
		let conflicts = 1
		const { calls, settle } = setup({ put: () => conflicts-- > 0 ? refusal('ContainerAppOperationInProgress', 409) : undefined })
		expect(await recordedOf(settle(SERVING, [NOTES]))).toEqual([{ host: NOTES, state: 'served' }])
		expect(calls.slice(0, 2)).toEqual([`put ${NOTES}`, `put ${NOTES}`])
	})

	test('a host bound by hand keeps its certificate, and one that left is taken off', async () => {
		const byHand = { host: NOTES, certificateId: certificateId(NOTES).replace(/managedCertificates\/.*/, 'certificates/wildcard') }
		const { calls, live, settle } = setup({ live: [byHand, { host: TASKS, certificateId: certificateId(TASKS) }] })
		expect(await recordedOf(settle(SERVING, [NOTES]))).toEqual([{ host: NOTES, state: 'served' }])
		expect(calls).toEqual([`put ${NOTES}+`])
		expect(live()).toEqual([byHand])
		// The last member's host goes the same way, and nothing of the hosts is recorded any more.
		expect(await recordedOf(settle(SERVING, []))).toBeUndefined()
		expect(live()).toEqual([])
	})

	test('a certificate that failed is shown and not asked for again', async () => {
		const { calls, settle, waited } = setup({ live: [{ host: NOTES }], certificates: { [NOTES]: 'failed' } })
		const pass = await settle(SERVING, [NOTES])
		expect(pass.settled).toBe(true)
		expect(targetOf(pass.namespace).proxyHosts).toEqual([{ host: NOTES, state: 'failed' }])
		expect([calls, waited()]).toEqual([[], 0])
	})

	test('a pass waits for the certificate it asked for, and not for an older one', async () => {
		const asked = setup({ issues: 'pending' })
		const pass = await asked.settle(SERVING, [NOTES])
		expect([pass.settled, asked.waited()]).toEqual([false, AZURE_HOSTS_WAIT_MS])
		expect(targetOf(pass.namespace).proxyHosts).toEqual([{ host: NOTES, state: 'certificate' }])
		const older = setup({ live: [{ host: NOTES }], certificates: { [NOTES]: 'pending' } })
		expect((await older.settle(SERVING, [NOTES])).settled).toBe(true)
		expect(older.waited()).toBe(0)
	})

	test('a host bound with a certificate Azure chose is served, and is left as it is', async () => {
		const { calls, settle } = setup({ live: [{ host: NOTES, auto: true }] })
		expect(await recordedOf(settle(SERVING, [NOTES]))).toEqual([{ host: NOTES, state: 'served' }])
		expect(calls).toEqual([])
	})

	test('a pass that is cut off records no refusal of the host it was at', async () => {
		const controller = new AbortController()
		const { events, settle } = setup({
			signal: controller.signal,
			put: () => {
				controller.abort()
				return refusal('aborted', 0)
			},
		})
		expect(await settle(SERVING, [NOTES]).then(() => '', String)).toContain('aborted')
		expect(events.targets.flatMap(({ proxyHosts }) => proxyHosts ?? []).map(({ state }) => state)).not.toContain('refused')
	})

	test('a pass that may not wait makes one change and answers unsettled', async () => {
		const { calls, settle, waited } = setup()
		expect((await settle(SERVING, [NOTES], 'started')).settled).toBe(false)
		expect([calls, waited()]).toEqual([[`put ${NOTES}`], 0])
		const busy = setup({ busy: true })
		expect((await busy.settle(SERVING, [NOTES], 'started')).settled).toBe(false)
		expect(busy.calls).toEqual([])
	})
})

describe("the DNS records of a namespace's hosts", () => {
	const record = async (target: AzureNamespaceTarget, domains: readonly string[], known = true) => {
		const calls: string[] = []
		const namespace = await recordAzureProxyRecords({
			namespace: namespaceOf(target),
			members: domains.map((domain, index) => member({ appId: `app${index}`, domain })),
			installation: INSTALLATION,
			proxySource: PROXY_SOURCE,
			clients: { edge: { getEdge: async () => known ? { defaultDomain: DOMAIN, verificationId: VERIFICATION } : null } },
			events: recorder(calls),
			signal: new AbortController().signal,
		})
		return { target: targetOf(namespace), calls }
	}

	test('are recorded with the hosts nothing is known of yet, once', async () => {
		const first = await record({ ...PLANNED }, [TASKS, NOTES])
		expect(first.target).toMatchObject({ proxyDomain: DOMAIN, proxyVerificationId: VERIFICATION })
		expect(first.target.proxyHosts).toEqual([{ host: NOTES, state: 'records' }, { host: TASKS, state: 'records' }])
		expect(first.calls).toEqual(['checkpoint'])
		expect((await record(first.target, [TASKS, NOTES])).calls).toEqual([])
		// What a pass found of a host stays until the next one looks.
		const served = { ...first.target, proxyHosts: [{ host: NOTES, state: 'served' }] } as const
		expect((await record(served, [NOTES, TASKS])).target.proxyHosts).toEqual([{ host: NOTES, state: 'served' }, { host: TASKS, state: 'records' }])
	})

	test('an environment that is gone fails the pass', async () => {
		expect(await record(PLANNED, [NOTES], false).then(() => '', String)).toContain('is gone')
	})

	test('are shown to the operator with what each host needs', () => {
		const hosts: readonly AzureProxyHost[] = [
			{ host: NOTES, state: 'records' },
			{ host: TASKS, state: 'refused', reason: 'InvalidCustomHostNameValidation' },
		]
		const { facts, instructions } = azureProxyHostsPresentation({ ...SERVING, proxyHosts: hosts }, RESOURCES)
		expect(facts.slice(0, 3)).toEqual([
			{ label: `Host ${NOTES}`, value: 'waiting for its DNS records' },
			{ label: `DNS CNAME ${NOTES}`, value: `p6-shared-prod.${DOMAIN}` },
			{ label: `DNS TXT asuid.${NOTES}`, value: VERIFICATION },
		])
		expect(instructions[0]).toContain('reconcile the namespace')
		expect(instructions[1]).toContain('(InvalidCustomHostNameValidation)')
		const failed = azureProxyHostsPresentation({ ...SERVING, proxyHosts: [{ host: NOTES, state: 'failed' }] }, RESOURCES)
		expect(failed.instructions[0]).toContain(azureNamespaceCertificateName(NOTES))
		expect(azureProxyHostsPresentation(PLANNED, RESOURCES)).toEqual({ facts: [], instructions: [] })
	})
})
