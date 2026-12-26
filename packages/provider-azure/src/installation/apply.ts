// Brings the platform up on Azure, or to another release, in the order each step needs the one before: what
// `platform install` and `platform upgrade` both run, with the operator's own credentials. The foundation is not in it:
// the operator deploys that themselves, and its coordinates name everything here. Every step is idempotent, so a run
// that stopped part way is run again.
//
// 0. **What stops a run before it changes anything**: a foundation that is not there, an install of a platform whose
//    services exist, an upgrade of one without a record, and DNS records that are missing. The records come first of
//    all because Azure takes a host on an app only once they are there, and a run that found out at the proxy would
//    have built two images for nothing. A host whose certificate is issued only gets a warning, since it serves.
// 1. **The vaults and the record** (`platform-secrets.ts`). Nothing reads a new version before a template names it.
// 2. **The images** (`images-build.ts`).
// 3. **The database setup**: its template, then its job, waited for to its end. One an earlier run left running is
//    waited for first, so two never race on one database user. On an upgrade it runs before any service moves.
// 4. **The services**, until the newest revision of each is ready: its migration ran and its probes pass. The old
//    revision serves until then, and goes on serving when the new one never gets ready.
// 5. **The proxy**, each host bound where its certificate is issued or the proxy serves with it already. If one is not:
//    the certificates, then the proxy again with every host bound.
//
// **A run knows an installation by its record and its services.** The record is written before the first service, so
// services without a record mean that the record was lost. An install stopped once its services exist is finished by an
// upgrade, which its refusal says.
//
// UNVERIFIED: the whole run against a subscription; that an app names its new revision by the time its deployment ends;
// and that a deployment of a managed certificate lasts until Azure has issued or refused it, which is why its state is
// read again afterwards.

import { checkRequiredClaimsKept, IAM_OIDC_REQUIRED_CLAIMS_VARIABLE, type PlatformProxyService } from '@fabrika/installation-init'
import { AzureError } from '../azure/arm'
import type { ContainerAppsClient, JobExecution } from '../azure/container-apps'
import type { DeploymentsClient } from '../azure/deployments'
import type { PlatformEdgeClient } from '../azure/platform-edge'
import { describeHostRecord, type HostRecordLookup, hostRecords, lenientLookup, missingHostRecords } from '../host-records'
import type { AzureCoordinates } from './coordinates'
import type { AzureGroupTemplate } from './group-template'
import type { AzureImagesBuildInput, AzurePlatformImages } from './images-build'
import { AZURE_RENDERED_SERVICES } from './platform-model'
import {
	AZURE_PROXY_APP,
	azurePlatformManifest,
	azureProxyCertificateName,
	azureProxyCertificatesTemplate,
	azureProxyTemplate,
} from './platform-proxy'
import { azureAdminPassword, azureNoRecord, type AzureSecretsInput, writeAzureSecrets } from './platform-secrets'
import { AZURE_SETUP_JOB, AZURE_SETUP_TIMEOUT_SECONDS, azureServicesTemplate, azureSetupTemplate } from './platform-services'
import { AZURE_PLATFORM_RESOURCE } from './platform-template'
import { platformVaultName } from './platform-vaults'
import { type AzureInstallationRecord, readAzureRecord } from './record'

/** The deployments in the platform's group, one name for each template. */
export const AZURE_DEPLOYMENTS = {
	setup: 'fabrika-setup',
	services: 'fabrika-services',
	proxy: 'fabrika-proxy',
	certificates: 'fabrika-certificates',
} as const

const MINUTE = 60_000
/** How long a template's deployment is waited for, and the certificates', whose validation is DigiCert's. */
export const AZURE_DEPLOYMENT_TIMEOUT_MS = 20 * MINUTE
export const AZURE_CERTIFICATES_TIMEOUT_MS = 45 * MINUTE
/** How long the setup's execution is waited for: its own limit, and the image's pull before it. */
export const AZURE_SETUP_WAIT_MS = AZURE_SETUP_TIMEOUT_SECONDS * 1000 + 5 * MINUTE
/** How long a new revision is waited for: the image's pull, and the five minutes its startup probe gives a migration. */
export const AZURE_READY_TIMEOUT_MS = 15 * MINUTE
export const AZURE_APPLY_POLL_MS = 10_000

const FRONTED: readonly PlatformProxyService[] = ['iam', 'control', 'operations']

export type AzurePlatformOperation =
	| {
		readonly kind: 'install'
		readonly choices: AzureSecretsInput['choices']
		readonly bringUp: NonNullable<AzureSecretsInput['bringUp']>
		/** The operator said that the run takes away the claims a sign-in must carry, where an earlier run of this install required any. */
		readonly removesRequiredClaims?: boolean
		/** Left out where an earlier run of this install wrote it. */
		readonly databaseAdminPassword?: string
	}
	/** The choices are the record's, but for the one an upgrade may change. */
	| { readonly kind: 'upgrade'; readonly mcp?: boolean }

export interface AzurePlatformApplyInput {
	readonly coordinates: AzureCoordinates
	readonly operation: AzurePlatformOperation
	/** The Bun image an application's build starts from, by digest. */
	readonly baseImage: string
	/** The release's commit, which the images are built from. */
	readonly commitSha: string
	/** Clients of the platform's group, with the operator's tokens. */
	readonly deployments: DeploymentsClient
	readonly containerApps: Pick<ContainerAppsClient, 'getContainerApp' | 'startJob' | 'listJobExecutions' | 'getJobExecution'>
	readonly edge: Pick<PlatformEdgeClient, 'getEdge' | 'getCertificate'>
	readonly vault: AzureSecretsInput['vault']
	readonly lookup: HostRecordLookup
	/** Builds the release's two images (`buildAzurePlatformImages`). */
	readonly images: (input: Pick<AzureImagesBuildInput, 'coordinates' | 'hosts' | 'manifest'>) => Promise<AzurePlatformImages>
	readonly log: (line: string) => void
	/** Asked once every check has passed and nothing has changed; an answer of `false` ends the run there. */
	readonly approve?: (choices: AzureSecretsInput['choices']) => Promise<boolean>
	readonly signal?: AbortSignal
	readonly sleep?: (ms: number) => Promise<void>
	readonly now?: () => number
}

/** What a run settled before it changed anything. */
interface Settled {
	readonly record: AzureInstallationRecord | null
	readonly choices: AzureSecretsInput['choices']
	readonly certified: Readonly<Record<PlatformProxyService, boolean>>
}

/**
 * Reads until `done` answers something: every `AZURE_APPLY_POLL_MS`, a read that failed for a moment read again. Throws
 * `late` past the deadline.
 */
async function until<T>(
	input: AzurePlatformApplyInput,
	timeoutMs: number,
	late: () => string,
	done: () => Promise<T | undefined>,
): Promise<T> {
	const now = input.now ?? Date.now
	const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms))
	const deadline = now() + timeoutMs
	for (;;) {
		input.signal?.throwIfAborted()
		try {
			const result = await done()
			if (result !== undefined) return result
		} catch (error) {
			if (!(error instanceof AzureError && error.retryable)) throw error
		}
		if (now() >= deadline) throw new Error(late())
		await sleep(AZURE_APPLY_POLL_MS)
	}
}

/**
 * Which hosts are deployed bound: those whose certificate is issued, and those the proxy serves with it now, whatever
 * Azure calls its state. Nothing says which state a renewal shows, and unbinding a host that serves takes its TLS away.
 * A certificate Azure gave up on is an error only once it is waited for.
 */
async function certifiedHosts(input: AzurePlatformApplyInput, hosts: Settled['choices']['hosts']): Promise<Settled['certified']> {
	const boundHosts = (await input.containerApps.getContainerApp(AZURE_PROXY_APP, input.signal))?.boundHosts ?? []
	const certified = async (service: PlatformProxyService): Promise<boolean> => {
		const host = hosts[service]
		const name = azureProxyCertificateName(service, host)
		const bound = boundHosts.find((entry) => entry.host === host)
		if (bound !== undefined && bound.certificate !== name) {
			throw new Error(`azure: the proxy serves ${host} with a certificate that is not the installation's own, which this run would take away`)
		}
		const certificate = await input.edge.getCertificate(AZURE_PLATFORM_RESOURCE, name, input.signal)
		if (certificate?.state === 'issued' && certificate.host === host) return true
		if (bound === undefined) return false
		input.log(`azure: warning: ${host} keeps its certificate, which Azure shows as ${certificate?.state ?? 'missing'}`)
		return true
	}
	return { iam: await certified('iam'), control: await certified('control'), operations: await certified('operations') }
}

/** An install writes its record over an earlier run's, whose required claims it takes away only where the operator said so. */
function checkClaimsKept(operation: AzurePlatformOperation, record: AzureInstallationRecord | null): void {
	if (operation.kind !== 'install') return
	const held = record?.bringUp.iam.values[IAM_OIDC_REQUIRED_CLAIMS_VARIABLE]
	checkRequiredClaimsKept(held, operation.bringUp.authentication, operation.removesRequiredClaims)
}

/** The run's choices, or an error naming the command to run instead. */
async function settledChoices(input: AzurePlatformApplyInput, record: AzureInstallationRecord | null): Promise<Settled['choices']> {
	const { operation } = input
	const deployed = await Promise.all(
		[...AZURE_RENDERED_SERVICES, AZURE_PROXY_APP].map((name) => input.containerApps.getContainerApp(name, input.signal)),
	)
	const running = deployed.some((app) => app !== null)
	if (record === null && running) {
		throw new Error("azure: the platform's services exist and the setup's vault has no record of their installation: recover the record's secret")
	}
	if (operation.kind === 'install') {
		if (running) throw new Error('azure: the platform is already installed here: `upgrade` changes it, and finishes an install that stopped')
		checkClaimsKept(operation, record)
		return operation.choices
	}
	if (record === null) throw new Error(azureNoRecord(input.coordinates.keyVaultPrefix))
	return { environment: record.environment, hosts: record.hosts, mcp: operation.mcp ?? record.mcp }
}

/** Everything that may stop the run, before it changes anything. */
async function settle(input: AzurePlatformApplyInput): Promise<Settled> {
	const { coordinates, operation, signal, log } = input
	const edge = await input.edge.getEdge(AZURE_PLATFORM_RESOURCE, signal)
	if (edge === null) throw new Error(`azure: ${coordinates.platformResourceGroup} has no managed environment: deploy the foundation first`)
	const setupVault = input.vault(platformVaultName(coordinates.keyVaultPrefix, 'setup'))
	const record = await readAzureRecord(setupVault, signal)
	const choices = await settledChoices(input, record)
	// Refuses hosts of another form, before one is looked up.
	azurePlatformManifest(choices.hosts, { mcp: choices.mcp })
	await azureAdminPassword(operation.kind === 'install' ? operation.databaseAdminPassword : undefined, (name) => setupVault.readSecret(name, signal))
	const certified = await certifiedHosts(input, choices.hosts)
	const recordsOf = (withCertificate: boolean) =>
		FRONTED.filter((service) => certified[service] === withCertificate).flatMap((service) => hostRecords(choices.hosts[service], AZURE_PROXY_APP, edge))
	const needed = await missingHostRecords(recordsOf(false), input.lookup)
	if (needed.length > 0) {
		const lines = needed.map((needs) => `  ${describeHostRecord(needs)}`)
		throw new Error(['azure: these DNS records are missing or hold something else. Make them, then run this again:', ...lines].join('\n'))
	}
	// Nothing of this run depends on these, so a resolver that gives no answer is no reason to stop.
	for (const lost of await missingHostRecords(recordsOf(true), lenientLookup(input.lookup))) {
		log(`azure: warning: a DNS record the certificate's renewal needs was not found: ${describeHostRecord(lost)}`)
	}
	return { record, choices, certified }
}

/** Runs the setup's job once and waits for it to succeed. */
async function runSetup(input: AzurePlatformApplyInput): Promise<void> {
	const { containerApps, signal, log } = input
	const now = input.now ?? Date.now
	const ended = (name: string, earlier: boolean): Promise<JobExecution> => {
		const limit = now() + AZURE_SETUP_TIMEOUT_SECONDS * 1000
		const late = (): string => `azure: the database setup ${name} did not end in ${AZURE_SETUP_WAIT_MS / MINUTE} minutes`
		return until(input, AZURE_SETUP_WAIT_MS, late, async () => {
			const execution = await containerApps.getJobExecution(AZURE_SETUP_JOB, name, signal)
			// An earlier one whose state Azure never learns would stop every later run; the job's own limit has ended it.
			if (earlier && execution?.state === 'unknown' && now() >= limit) return execution
			// Not listed yet, or in a state Azure does not know: neither is an end.
			return execution === null || execution.state === 'running' || execution.state === 'unknown' ? undefined : execution
		})
	}
	for (const { name, state } of await containerApps.listJobExecutions(AZURE_SETUP_JOB, signal)) {
		if (state !== 'running' && state !== 'unknown') continue
		log(`azure: waiting for the database setup ${name}, which an earlier run started`)
		await ended(name, true)
	}
	const name = await containerApps.startJob(AZURE_SETUP_JOB, undefined, signal)
	if (name === null) throw new Error('azure: the database setup was started and Azure did not say under which name: run again')
	log(`azure: setting the database up (${name})`)
	const { state } = await ended(name, false)
	if (state !== 'succeeded') throw new Error(`azure: the database setup ${name} ended as ${state}: the platform's workspace has its log`)
}

/** Waits until the newest revision of each app is the one that serves. */
async function ready(input: AzurePlatformApplyInput, apps: readonly string[]): Promise<void> {
	const waiting = new Set(apps)
	const late = (): string =>
		`azure: no new revision of ${[...waiting].join(', ')} was ready in ${AZURE_READY_TIMEOUT_MS / MINUTE} minutes: the platform's workspace has its log`
	await until(input, AZURE_READY_TIMEOUT_MS, late, async () => {
		for (const app of [...waiting]) {
			const state = await input.containerApps.getContainerApp(app, input.signal)
			if (state === null) throw new Error(`azure: ${app} is gone after its deployment`)
			if (state.latestRevisionName === undefined || state.latestRevisionName !== state.latestReadyRevisionName) continue
			waiting.delete(app)
			input.log(`azure: ${app} is ready`)
		}
		return waiting.size === 0 ? true : undefined
	})
}

/** Installs the platform over its foundation, or upgrades it. `false` when `approve` refused it. */
export async function applyAzurePlatform(input: AzurePlatformApplyInput): Promise<boolean> {
	const { coordinates, operation, signal, log } = input
	const { record, choices, certified } = await settle(input)
	if (input.approve !== undefined && !(await input.approve(choices))) return false
	// Looked at again: the operator may have edited the record while the question stood.
	const setupVault = input.vault(platformVaultName(coordinates.keyVaultPrefix, 'setup'))
	if (operation.kind === 'install') checkClaimsKept(operation, await readAzureRecord(setupVault, signal))
	const { hosts } = choices
	const deploy = async (name: string, template: AzureGroupTemplate, timeoutMs = AZURE_DEPLOYMENT_TIMEOUT_MS): Promise<void> => {
		log(`azure: deploying ${name}`)
		await input.deployments.deploy({ name, template, timeoutMs, ...(signal === undefined ? {} : { signal }) })
	}

	const written = await writeAzureSecrets({
		coordinates,
		choices,
		record,
		vault: input.vault,
		log,
		...(operation.kind === 'install' ? { bringUp: operation.bringUp } : {}),
		...(operation.kind === 'install' && operation.databaseAdminPassword !== undefined
			? { databaseAdminPassword: operation.databaseAdminPassword }
			: {}),
		...(signal === undefined ? {} : { signal }),
	})
	const { servicesDigest, proxyDigest } = await input.images({ coordinates, hosts, manifest: written.manifest })

	await deploy(AZURE_DEPLOYMENTS.setup, azureSetupTemplate({ coordinates, servicesDigest, secretVersions: written.setup }))
	await runSetup(input)

	const { iam, control, operations, proxy } = written.variables
	const variables = { iam, control, operations }
	await deploy(
		AZURE_DEPLOYMENTS.services,
		azureServicesTemplate({ coordinates, servicesDigest, baseImage: input.baseImage, commitSha: input.commitSha, variables }),
	)
	await ready(input, AZURE_RENDERED_SERVICES)

	const deployProxy = async (bound: Settled['certified']): Promise<void> => {
		await deploy(AZURE_DEPLOYMENTS.proxy, azureProxyTemplate({ coordinates, proxyDigest, hosts, certified: bound, variables: proxy }))
		await ready(input, [AZURE_PROXY_APP])
	}
	await deployProxy(certified)
	if (FRONTED.some((service) => !certified[service])) {
		await deploy(AZURE_DEPLOYMENTS.certificates, azureProxyCertificatesTemplate({ coordinates, hosts }), AZURE_CERTIFICATES_TIMEOUT_MS)
		const issued = await certifiedHosts(input, hosts)
		const without = FRONTED.filter((service) => !issued[service]).map((service) => hosts[service])
		if (without.length > 0) {
			throw new Error(`azure: Azure has not issued the certificate of ${without.join(', ')}: check the DNS records and run \`upgrade\``)
		}
		await deployProxy(issued)
	}
	log(`azure: the platform serves at https://${hosts.control}`)
	return true
}
