// The bootstrap of an application that owns its database (ADR-0098 rule 8), run by the deploy before a version is
// reserved: a throwaway service in the application's project, built from the same commit, whose one init command runs
// `runtime.owned.bootstrap` with the PostgreSQL superuser. It runs on the first deploy and whenever its declaration
// changes: the command, the logins, or the database service (its hostname and id, so a recreated one reruns). The deploy
// service's plain `FABRIKA_OWNED_BOOTSTRAP_DIGEST` holds the fingerprint of the one that last reached `ACTIVE`; a deploy
// with an equal one skips the bootstrap, a due one removes it before it imports anything, and deleting the variable
// forces a rerun. The leftover sweep runs either way.
// The step deletes the service it imported on success, failure and cancel. It survives, holding the superuser, when the
// lease is lost first (ADR-0044), when its deletion fails or times out, when the import request fails after the
// platform created it, and when the invocation stops inside the step: Control settles such a run, which recorded no
// external id, without calling the provider. The registration's
// claim keeps the name this environment's, but the claim does not prove what stands under it: the next deploy deletes
// a leftover only when it carries the marker the step's import writes and looks like one (`assertBootLeftover`), and
// otherwise stops until an operator removes it.

import {
	awaitSettlement,
	followLeaseLoss,
	isLeaseLoss,
	ProviderInvocationAbort,
	type ProviderRunEvents,
	type RunObservation,
} from '@fabrika/provider-contract'
import {
	waitForProcess,
	ZEROPS_ACTIVE,
	ZEROPS_PROCESS_FINISHED,
	ZEROPS_PROCESS_TERMINAL,
	ZEROPS_TERMINAL,
	type ZeropsApi,
	ZeropsApiError,
	type ZeropsAppVersion,
	type ZeropsLogAccess,
	type ZeropsProcess,
	type ZeropsService,
	type ZeropsServiceEnv,
} from './api'
import { readableContent } from './api/service-env-response'
import type { Sleeper } from './collaborators'
import { ENV_ISOLATION, renderYaml } from './compile'
import type { PreparedZeropsDescriptor } from './descriptor'
import { isBootServiceVariableName, OWNED_BOOTSTRAP_DIGEST, OWNED_BOOTSTRAP_MARKER, ownedBootHostname } from './owned-database'
import { zeropsRunAttempt } from './run-attempt'
import { isZeropsUploadDestination } from './source'
import type { ZeropsSourcePort, ZeropsSourcePrivateBinding } from './source/port'
import type { ZeropsSourceRepository } from './source/types'

/** How often the boot version's status is read. */
const BOOT_POLL_INTERVAL_MS = 3000

/** The newest build records each relay read asks for. */
const BOOT_LOG_WINDOW = 2000

/** A label for the app versions the step creates; Zerops never returns it, so nothing may depend on it. */
const BOOT_VERSION_PREFIX = 'fabrika-bootstrap-'

/** The service variable type the platform itself sets (`zeropsSubdomain`); every other record was written for the service. */
const SYSTEM_VARIABLE_TYPE = 'SYSTEM'

/** The record Zerops writes, as a USER variable, for the import's own `envIsolation: service`. */
const IMPORT_ISOLATION_VARIABLE = 'envIsolation'

/** How long one read of the optional build-log relay may take. */
const BOOT_LOG_TIMEOUT_MS = 10_000

/**
 * How long deleting the boot service and waiting for its deletion may take. Not the run's deadline: a bootstrap that ran
 * out of time still deletes the service, whose environment holds the superuser.
 */
const BOOT_DELETE_TIMEOUT_MS = 6 * 60_000

/** What the bootstrap's fingerprint covers; nothing in it is secret. */
export interface OwnedBootstrapDeclaration {
	readonly bootstrap: string
	readonly logins: { readonly migrate: string; readonly serve: string }
	readonly database: { readonly hostname: string; readonly serviceId: string }
}

/** `sha256:<hex>` of the declaration as canonical JSON: every key in a fixed order, no whitespace. */
export async function ownedBootstrapFingerprint(declaration: OwnedBootstrapDeclaration): Promise<string> {
	const canonical = JSON.stringify({
		bootstrap: declaration.bootstrap,
		database: { hostname: declaration.database.hostname, serviceId: declaration.database.serviceId },
		logins: { migrate: declaration.logins.migrate, serve: declaration.logins.serve },
	})
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)))
	return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

/** What `ownedBootstrapFingerprint` returns; a stored value of any other shape is never quoted. */
const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/

/** The fingerprint's first hex characters, for a log line. */
const shortDigest = (fingerprint: string): string => fingerprint.slice('sha256:'.length, 'sha256:'.length + 12)

/** Whether the bootstrap runs: unless the deploy service holds, readable, the fingerprint of this very declaration. */
export const ownedBootstrapDue = (stored: ZeropsServiceEnv | undefined, fingerprint: string): boolean => readableContent(stored) !== fingerprint

/** What the gate decided, and why, in words for the run log. */
export interface OwnedBootstrapGate {
	readonly due: boolean
	readonly reason: string
	/** Null when the database service does not exist yet, which only a dry run before the first import meets. */
	readonly fingerprint: string | null
	/** The deploy service's digest record a due bootstrap removes before it imports anything, when there is one. */
	readonly staleDigestId: string | null
}

/**
 * Read the gate: the database service's id and the deploy service's stored digest. `bound` runs each request (the step's
 * deadline, or the bare signal of a dry run). Reads only.
 */
export async function readOwnedBootstrapGate(input: {
	readonly api: Pick<ZeropsApi, 'findService' | 'listServiceEnv'>
	readonly projectId: string
	readonly deployServiceId: string
	readonly declaration: OwnedBootstrapRun['declaration']
	readonly bound: <T>(request: (signal: AbortSignal) => Promise<T>) => Promise<T>
}): Promise<OwnedBootstrapGate> {
	const { api, declaration } = input
	const database = await input.bound((signal) => api.findService({ projectId: input.projectId, hostname: declaration.databaseHostname, signal }))
	if (database === null) {
		return { due: true, reason: `the database service ${declaration.databaseHostname} does not exist yet`, fingerprint: null, staleDigestId: null }
	}
	const fingerprint = await ownedBootstrapFingerprint({
		bootstrap: declaration.bootstrap,
		logins: declaration.logins,
		database: { hostname: declaration.databaseHostname, serviceId: database.id },
	})
	const records = await input.bound((signal) => api.listServiceEnv({ serviceId: input.deployServiceId, signal }))
	const stored = records.find((record) => record.key === OWNED_BOOTSTRAP_DIGEST)
	if (!ownedBootstrapDue(stored, fingerprint)) {
		return { due: false, reason: `bootstrap declaration unchanged (${shortDigest(fingerprint)})`, fingerprint, staleDigestId: null }
	}
	const previous = readableContent(stored)
	const reason = stored === undefined
		? 'no bootstrap has run on this deploy service'
		: previous === undefined
		? `${OWNED_BOOTSTRAP_DIGEST} is not readable`
		: !FINGERPRINT_PATTERN.test(previous)
		? `${OWNED_BOOTSTRAP_DIGEST} is not a fingerprint`
		: `the bootstrap declaration changed (${shortDigest(previous)} → ${shortDigest(fingerprint)})`
	return { due: true, reason, fingerprint, staleDigestId: stored?.id ?? null }
}

/**
 * The services-only import of the boot service: one container of the deploy service's type, isolated like every service
 * fabrika creates. `override: false`, unlike a steady-state import: a service that appeared under the name since the
 * leftover check fails the import instead of being adopted, deployed with the superuser and deleted.
 */
export const renderOwnedBootImportYaml = (deployService: Pick<OwnedBootstrapRun['deployService'], 'hostname' | 'type' | 'minRam'>): string =>
	renderYaml({
		services: [{
			hostname: ownedBootHostname(deployService.hostname),
			type: deployService.type,
			envIsolation: ENV_ISOLATION,
			override: false,
			minContainers: 1,
			maxContainers: 1,
			verticalAutoscaling: { minRam: deployService.minRam },
			// Not secret: `envSecrets` is the only way an import writes a variable with the service, in one step.
			envSecrets: { [OWNED_BOOTSTRAP_MARKER]: deployService.hostname },
		}],
	})

/** Everything one bootstrap run needs; the deploy step and the live test pass the same. */
export interface OwnedBootstrapRun {
	readonly api: Pick<
		ZeropsApi,
		| 'findService'
		| 'listServiceEnv'
		| 'putServiceEnv'
		| 'deleteServiceEnv'
		| 'deleteService'
		| 'importServices'
		| 'getProcess'
		| 'createAppVersion'
		| 'buildAndDeployAppVersion'
		| 'getAppVersion'
		| 'deleteAppVersion'
		| 'cancelBuild'
		| 'getLogAccess'
		| 'readBuildLog'
	>
	readonly source: ZeropsSourcePort
	readonly sleep: Sleeper
	readonly projectId: string
	/**
	 * The deploy service's hostname and declared type, and the minimum RAM its boot service starts with
	 * (`ownedBootMinRam`): the boot service is `ownedBootHostname(hostname)`, of the same type.
	 */
	readonly deployService: { readonly hostname: string; readonly serviceId: string; readonly type: string; readonly minRam: number }
	/** What the fingerprint covers but the database service's id, which the step reads. */
	readonly declaration: {
		readonly bootstrap: string
		readonly logins: OwnedBootstrapDeclaration['logins']
		readonly databaseHostname: string
	}
	/** `renderOwnedBootstrapDescriptor`'s output. Never logged: it names the superuser. */
	readonly descriptor: PreparedZeropsDescriptor
	/** The commit the deploy builds, uploaded the way `upload-source` uploads it; the boot version is named after `runId`. */
	readonly upload: {
		readonly runId: string
		readonly repository: ZeropsSourceRepository
		readonly commitSha: string
		readonly descriptorSha256: string
		readonly privateBinding?: ZeropsSourcePrivateBinding
	}
	readonly events: ProviderRunEvents
	readonly signal: AbortSignal
	/** Throws when the run was cancelled or lost its lease. */
	readonly assertRunning: (signal: AbortSignal) => void
	/** Every request of the step but the deletion of the boot service ends by this instant, and so does the step. */
	readonly deadlineMs: number
	readonly log: (line: string) => void
}

/**
 * Run the bootstrap on a throwaway service: delete a leftover, import the service, build the commit on it with the boot
 * descriptor, wait for the version, and delete the service. Only the build's log is relayed: the runtime log holds the
 * bootstrap's own output, whose environment holds the superuser, and Control cannot scrub it.
 */
export async function runOwnedBootstrap(input: OwnedBootstrapRun): Promise<void> {
	const { api, signal, log, projectId } = input
	const hostname = ownedBootHostname(input.deployService.hostname)
	input.assertRunning(signal)
	const leftover = await bounded(input, signal, (bound) => api.findService({ projectId, hostname, signal: bound }))
	if (leftover !== null) {
		await assertBootLeftover(input, hostname, leftover)
		log(`  deleting ${hostname}, the bootstrap service an interrupted deploy left`)
		await input.events.boundary()
		input.assertRunning(signal)
		await bounded(input, signal, (bound) => deleteBootService(input, leftover.id, hostname, bound))
	}
	// After the sweep: a leftover may hold the superuser whether or not a bootstrap is due.
	const gate = await readOwnedBootstrapGate({
		api,
		projectId,
		deployServiceId: input.deployService.serviceId,
		declaration: input.declaration,
		bound: (request) => bounded(input, signal, request),
	})
	if (!gate.due) {
		log(`  ${gate.reason}; skipped`)
		return
	}
	const { fingerprint } = gate
	if (fingerprint === null) throw new Error(`zerops: the bootstrap cannot run: ${gate.reason}`)
	log(`  the bootstrap runs: ${gate.reason}`)
	// A bootstrap that ran without recording its digest left the database ahead of the stored one, which a rollback to
	// that declaration would then skip. Remove it first; the final write only warns.
	if (gate.staleDigestId !== null) await invalidateDigest(input, gate.staleDigestId)
	const imported: BootImport = { requested: false, serviceId: null }
	let failure: { readonly error: unknown } | null = null
	try {
		await bootstrapOnce(input, hostname, imported)
		await recordDigest(input, fingerprint)
	} catch (error) {
		failure = { error }
	}
	// A lost lease gives no permission to touch the work (ADR-0044): the next deploy deletes the service first.
	const leaseLost = isLeaseLoss(signal.reason) || (failure !== null && isLeaseLoss(failure.error))
	const removal = leaseLost || imported.serviceId === null ? null : await removeBootService(input, hostname, imported.serviceId)
	if (leaseLost || isLeaseLoss(removal)) log(`  [warn] the lease was lost: ${hostname} stays until the next deploy deletes it`)
	else if (removal !== null && failure !== null) {
		log(`  [warn] ${removal instanceof Error ? removal.message : 'the bootstrap service could not be deleted'}`)
	} else if (imported.requested && imported.serviceId === null) {
		log(`  [warn] the import of ${hostname} did not answer with the service; one it created stays until the next deploy deletes it`)
	}
	if (failure !== null) throw failure.error
	if (removal !== null) throw removal
	assertBeforeDeadline(input)
	log(`  the bootstrap ran; ${hostname} is deleted`)
}

/** Remove the stored digest before anything is imported; a failure fails the step, and the next deploy tries again. */
const invalidateDigest = async (input: OwnedBootstrapRun, envId: string): Promise<void> => {
	await input.events.boundary()
	input.assertRunning(input.signal)
	try {
		await bounded(input, input.signal, (bound) => input.api.deleteServiceEnv({ envId, signal: bound }))
	} catch (error) {
		// A cancel, a lost lease or the deadline fails as itself.
		input.assertRunning(input.signal)
		assertBeforeDeadline(input)
		throw new Error(
			`zerops: ${OWNED_BOOTSTRAP_DIGEST} could not be removed before the bootstrap (${
				error instanceof Error ? error.message : 'unknown error'
			}); nothing was imported, so deploy again`,
		)
	}
}

/**
 * Record the fingerprint on the deploy service once the boot version is `ACTIVE`, plain so the next deploy can compare it.
 * A failed write only warns: the bootstrap succeeded, and running it again on the next deploy is safe.
 */
const recordDigest = async (input: OwnedBootstrapRun, fingerprint: string): Promise<void> => {
	try {
		await input.api.putServiceEnv({
			serviceId: input.deployService.serviceId,
			key: OWNED_BOOTSTRAP_DIGEST,
			value: fingerprint,
			sensitive: false,
			signal: within(input, followLeaseLoss(input.signal)),
		})
		input.log(`  ${OWNED_BOOTSTRAP_DIGEST}: ${shortDigest(fingerprint)}`)
	} catch (error) {
		input.log(
			`  [warn] ${OWNED_BOOTSTRAP_DIGEST} was not written (${
				error instanceof Error ? error.message : 'unknown error'
			}); the next deploy runs the bootstrap again`,
		)
	}
}

/** The part of a service type before its version: `alpine/bun` of `alpine/bun@1.3`. */
const typeFamily = (type: string): string => type.split('@', 1)[0] ?? type

/**
 * Refuse a service under the boot hostname that does not look like one a deploy left. The claim only reserves the name:
 * an environment that declared a service of that name before it owned its database, or an adopted project, can hold a
 * persistent one. A leftover is the deploy service's runtime family, carries the marker the step's import writes (its
 * key; the value is never read), and holds no variable but the marker and those the boot descriptor writes. Anything
 * else stops the run: an operator removes or renames the service.
 */
const assertBootLeftover = async (input: OwnedBootstrapRun, hostname: string, leftover: ZeropsService): Promise<void> => {
	const refuse = (reason: string): never => {
		throw new Error(
			`zerops: the project holds a service \`${hostname}\` that is not a bootstrap service a deploy left (${reason}); the name is reserved for the bootstrap of the application's database, so an operator must remove or rename that service`,
		)
	}
	const family = typeFamily(input.deployService.type)
	if (leftover.base === undefined || typeFamily(leftover.base) !== family) {
		refuse(`its type is ${leftover.base ?? 'unknown'}, not one of ${family}`)
	}
	const { api, signal } = input
	const records = await bounded(input, signal, (bound) => api.listServiceEnv({ serviceId: leftover.id, signal: bound }))
	if (!records.some((record) => record.key === OWNED_BOOTSTRAP_MARKER)) refuse(`it carries no ${OWNED_BOOTSTRAP_MARKER}`)
	const foreign = records.filter((record) =>
		record.type !== SYSTEM_VARIABLE_TYPE && record.key !== IMPORT_ISOLATION_VARIABLE && !isBootServiceVariableName(record.key)
	)
	if (foreign.length > 0) refuse(`it holds ${foreign.length} variable(s) the bootstrap does not write`)
}

/** The boot service this run imported: only the id the import answered is ever deleted. */
interface BootImport {
	requested: boolean
	serviceId: string | null
}

const assertBeforeDeadline = (input: OwnedBootstrapRun): void => {
	if (pastDeadline(input)) throw new Error('zerops: the database bootstrap did not finish before the run deadline')
}

const pastDeadline = (input: OwnedBootstrapRun): boolean => Date.now() >= input.deadlineMs

/**
 * The step's sleeper, which never sleeps past the deadline, and its status reads, which refuse to start past it: a
 * timeout signal aborts asynchronously, so a poll that crosses the deadline would otherwise send one more request.
 */
const sleepWithin = (input: OwnedBootstrapRun): Sleeper => (ms, signal) =>
	input.sleep(Math.max(0, Math.min(ms, input.deadlineMs - Date.now())), signal)

const processWithin = (input: OwnedBootstrapRun): Pick<ZeropsApi, 'getProcess'> => ({
	getProcess: (request) => {
		assertBeforeDeadline(input)
		return input.api.getProcess(request)
	},
})

/** `signal`, also aborted at the step's deadline, or after `ms` when that comes first. */
const within = (input: OwnedBootstrapRun, signal: AbortSignal, ms = Number.POSITIVE_INFINITY): AbortSignal =>
	AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.min(ms, input.deadlineMs - Date.now())))])

/** One request under the step's deadline. A failed one fails as the cancel or lost lease, or the deadline, that cut it. */
const bounded = async <T>(input: OwnedBootstrapRun, signal: AbortSignal, request: (bound: AbortSignal) => Promise<T>): Promise<T> => {
	assertBeforeDeadline(input)
	try {
		return await request(within(input, signal))
	} catch (error) {
		input.assertRunning(signal)
		assertBeforeDeadline(input)
		throw error
	}
}

/** Import the boot service, build the commit on it and wait until the version is active; throws on anything else. */
const bootstrapOnce = async (input: OwnedBootstrapRun, hostname: string, imported: BootImport): Promise<void> => {
	const { api, signal, log, events } = input
	await events.boundary()
	input.assertRunning(signal)
	imported.requested = true
	const answer = await bounded(input, signal, (bound) =>
		api.importServices({
			projectId: input.projectId,
			yaml: renderOwnedBootImportYaml(input.deployService),
			signal: bound,
		}))
	const service = answer.services.find((candidate) => candidate.name === hostname)
	if (service === undefined) throw new Error(`zerops: the import of ${hostname} did not report the service`)
	imported.serviceId = service.id
	log(`  imported ${hostname} (${service.id})`)
	// A cancel does not interrupt a create; the service is deleted once it exists. Only a lost lease stops the wait.
	const settling = followLeaseLoss(signal)
	for (const process of service.processes) {
		await bounded(
			input,
			settling,
			(bound) =>
				waitForProcess({
					api: processWithin(input),
					processId: process.id,
					sleep: sleepWithin(input),
					signal: bound,
					label: `the import of ${hostname}`,
				}),
		)
	}

	await events.boundary()
	input.assertRunning(signal)
	const version = await bounded(
		input,
		signal,
		(bound) => api.createAppVersion({ serviceId: service.id, name: `${BOOT_VERSION_PREFIX}${input.upload.runId}`, signal: bound }),
	)
	// The upload URL carries its own credential; it is checked here and never put in an error.
	if (!isZeropsUploadDestination(version.uploadUrl)) throw new Error('zerops: the bootstrap app version has an unexpected upload destination')
	const { upload } = input
	const uploaded = await bounded(input, signal, (bound) =>
		input.source.upload({
			repository: upload.repository,
			commitSha: upload.commitSha,
			descriptorSha256: upload.descriptorSha256,
			archive: {
				kind: 'application',
				...(upload.privateBinding === undefined
					? {}
					: { privateBinding: { connectionId: upload.privateBinding.connectionId, installationId: upload.privateBinding.installationId } }),
			},
			uploadUrl: version.uploadUrl,
			signal: bound,
		}))
	if (uploaded.commitSha !== upload.commitSha || uploaded.descriptorSha256 !== upload.descriptorSha256) {
		throw new Error('zerops: the bootstrap source upload returned different coordinates')
	}
	log(`  uploaded ${upload.commitSha} to ${version.id} on ${hostname}`)

	await events.boundary()
	input.assertRunning(signal)
	let process: ZeropsProcess
	try {
		process = await bounded(input, signal, (bound) =>
			api.buildAndDeployAppVersion({
				appVersionId: version.id,
				zeropsYaml: input.descriptor.contents,
				zeropsYamlSetup: input.descriptor.setup,
				signal: bound,
			}))
	} catch (error) {
		if (error instanceof ZeropsApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
			throw new Error(`zerops: the bootstrap build was refused (${error.code === '' ? error.status : error.code})`)
		}
		throw error
	}
	log(`  triggered the bootstrap, app-version ${version.id}`)
	await awaitBootVersion(input, hostname, service.id, version.id, process.id)
}

/**
 * Poll the boot version until it is active, relaying its build log. `readBuildLog` without `since` reads the build
 * window alone (`tags=zbuilder@<version>`): the runtime window would carry the bootstrap's output.
 */
const awaitBootVersion = async (
	input: OwnedBootstrapRun,
	hostname: string,
	serviceId: string,
	appVersionId: string,
	processId: string,
): Promise<void> => {
	const { api, log } = input
	const access = await openLog(input)
	const seen = new Set<string>()
	let previous: string | undefined
	const observe = async (signal: AbortSignal): Promise<RunObservation> => {
		let process: ZeropsProcess
		let version: ZeropsAppVersion
		// No status request past the deadline: the wait then gives up on its own check.
		if (pastDeadline(input)) return { state: 'unobservable', cause: new Error('the run deadline passed') }
		try {
			process = await api.getProcess({ processId, signal: within(input, signal) })
			if (pastDeadline(input)) return { state: 'unobservable', cause: new Error('the run deadline passed') }
			version = await api.getAppVersion({ appVersionId, signal: within(input, signal) })
		} catch (cause) {
			log(`  ${appVersionId}: status observation unavailable; retrying`)
			return { state: 'unobservable', cause }
		}
		if (signal.aborted) return { state: 'pending' }
		if (version.id !== appVersionId || (version.serviceStackId !== undefined && version.serviceStackId !== serviceId) || process.id !== processId) {
			throw new Error('zerops: the bootstrap status observation has different coordinates')
		}
		if (version.status !== previous) {
			log(`  ${appVersionId}: ${version.status ?? 'unknown'}`)
			previous = version.status
		}
		await relayBuildLog(input, access, seen, serviceId, appVersionId, signal)
		if (version.status === ZEROPS_ACTIVE) {
			// The bootstrap ran, but the deploy has no time left to build and activate its own version.
			if (pastDeadline(input)) {
				return { state: 'failed', reason: `zerops: the database bootstrap finished after the run deadline (app-version ${appVersionId} of ${hostname})` }
			}
			return { state: 'active' }
		}
		const processFailed = process.status !== undefined && ZEROPS_PROCESS_TERMINAL.has(process.status) && process.status !== ZEROPS_PROCESS_FINISHED
		if (processFailed || (version.status !== undefined && ZEROPS_TERMINAL.has(version.status))) {
			return { state: 'failed', reason: bootstrapFailure(hostname, appVersionId, version.status) }
		}
		return { state: 'pending' }
	}
	await awaitSettlement({
		attempt: zeropsRunAttempt(api, () => serviceId),
		checkpoint: { appVersionId, triggered: true },
		events: input.events,
		signal: input.signal,
		giveUpAtMs: input.deadlineMs,
		intervalMs: BOOT_POLL_INTERVAL_MS,
		sleep: sleepWithin(input),
		observe,
	})
}

const bootstrapFailure = (hostname: string, appVersionId: string, status: string | undefined): string => {
	const failed = `zerops: the database bootstrap failed: app-version ${appVersionId} of ${hostname} is ${status ?? 'in an unknown state'}`
	if (status === 'BUILD_FAILED' || status === 'BUILD_VALIDATION_FAILED') return `${failed}; the build lines above show why`
	return `${failed}. The bootstrap's own output is in that service's runtime log, which is not relayed because its environment holds the PostgreSQL superuser, and the service is deleted; run runtime.owned.bootstrap locally to debug it`
}

const openLog = async (input: OwnedBootstrapRun): Promise<ZeropsLogAccess | null> => {
	if (pastDeadline(input)) return null
	try {
		return await input.api.getLogAccess({ projectId: input.projectId, signal: within(input, input.signal, BOOT_LOG_TIMEOUT_MS) })
	} catch (error) {
		input.log(`  [warn] build-log relay unavailable: ${error instanceof Error ? error.message : 'unknown error'}`)
		return null
	}
}

/** Relay the boot version's build lines; a log service never fails the step. */
const relayBuildLog = async (
	input: OwnedBootstrapRun,
	access: ZeropsLogAccess | null,
	seen: Set<string>,
	serviceId: string,
	appVersionId: string,
	signal: AbortSignal,
): Promise<void> => {
	if (access === null || pastDeadline(input)) return
	try {
		// No `since`: that would add the runtime window, which holds the bootstrap's output.
		const lines = await input.api.readBuildLog({
			access,
			serviceId,
			appVersionId,
			limit: BOOT_LOG_WINDOW,
			signal: within(input, signal, BOOT_LOG_TIMEOUT_MS),
		})
		for (const line of lines) {
			const key = `${line.timestamp ?? ''}\u0000${line.message}`
			if (seen.has(key)) continue
			seen.add(key)
			input.log(`  │ ${line.message}`)
		}
	} catch (error) {
		input.log(`  [warn] build-log relay unavailable: ${error instanceof Error ? error.message : 'unknown error'}`)
	}
}

/**
 * Delete the boot service this run imported whatever ended the step, a cancel included; answers what failed (a lost lease
 * too), or null. After a cancel the run's signal stays aborted and cannot report a later lease loss, so the boundary, which
 * reads the lease, fences the deletion: only a held lease (a pending cancel request included) deletes.
 */
const removeBootService = async (input: OwnedBootstrapRun, hostname: string, serviceId: string): Promise<unknown> => {
	const fence: unknown = await input.events.boundary().then(() => null, (error: unknown) => error)
	if (isLeaseLoss(fence)) return fence
	if (fence !== null && !isCancelRequest(fence)) {
		return new Error(
			`zerops: ${hostname} was not deleted, because the run's lease could not be confirmed (${
				fence instanceof Error ? fence.message : 'unknown error'
			}); its environment holds the PostgreSQL superuser, so delete it now (the next deploy deletes it too)`,
		)
	}
	const signal = AbortSignal.any([followLeaseLoss(input.signal), AbortSignal.timeout(BOOT_DELETE_TIMEOUT_MS)])
	try {
		await deleteBootService(input, serviceId, hostname, signal)
		return null
	} catch (error) {
		if (isLeaseLoss(signal.reason)) return signal.reason
		return new Error(
			`zerops: ${hostname} could not be deleted (${
				error instanceof Error ? error.message : 'unknown error'
			}); its environment holds the PostgreSQL superuser, so delete it now (the next deploy deletes it too)`,
		)
	}
}

const isCancelRequest = (reason: unknown): boolean => reason instanceof ProviderInvocationAbort && reason.kind === 'cancel_requested'

/** Delete one service and wait until the platform has. An already absent service counts as deleted. */
const deleteBootService = async (input: OwnedBootstrapRun, serviceId: string, hostname: string, signal: AbortSignal): Promise<void> => {
	const process = await input.api.deleteService({ serviceId, signal })
	if (process === null) return
	await waitForProcess({ api: input.api, processId: process.id, sleep: input.sleep, signal, label: `the deletion of ${hostname}` })
}
