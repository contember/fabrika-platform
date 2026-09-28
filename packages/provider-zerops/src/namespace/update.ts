import {
	PROVIDER_NAMESPACE_IMMUTABLE,
	PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED,
	type ProviderDeploymentNamespace,
	type ProviderEnvelope,
	type ProviderNamespaceUpdateInput,
	type ProviderNamespaceUpdatePlan,
	type ProviderNamespaceUpdates,
} from '@fabrika/provider-contract'
import { waitForProcess, ZeropsApiError, type ZeropsProcess } from '../api'
import { defaultSleep } from '../collaborators'
import { decodeEnvelope, envelope, normalizeTarget } from './codec'
import { asNamespaceError, namespaceError, ZEROPS_NAMESPACE_CANCELLED } from './errors'
import type { NormalizedZeropsNamespaceTarget, ZeropsNamespaceOptions, ZeropsNamespacePostgres, ZeropsNamespaceTarget } from './types'
import { validateService } from './validation'

// Budget: ≤ 60 s waiting on the autoscaling process plus ≤ 30 s of read-back, well under the Node server's 255 s idle timeout.
const PROCESS_POLL_INTERVAL_MS = 2_000
const PROCESS_POLL_ATTEMPTS = 30
const READBACK_INTERVAL_MS = 3_000
/** UNVERIFIED: how soon `autoscalingProfileId` reads the new profile after the PUT and its process finish. */
const READBACK_ATTEMPTS = 10

type FixedField = Exclude<keyof ZeropsNamespaceTarget, 'postgres'>

/** Every target field except `postgres`, whose profile is the one thing an update may move. A new field fails to compile until listed. */
const FIXED_FIELDS: { readonly [K in FixedField]: (target: ZeropsNamespaceTarget) => ZeropsNamespaceTarget[K] } = {
	corePackage: (target) => target.corePackage,
	managed: (target) => target.managed,
	projectId: (target) => target.projectId,
	projectName: (target) => target.projectName,
	postgresServiceId: (target) => target.postgresServiceId,
	proxyAppVersionId: (target) => target.proxyAppVersionId,
	proxyBaselineSequence: (target) => target.proxyBaselineSequence,
	proxyBuildFromGit: (target) => target.proxyBuildFromGit,
	proxyConfigured: (target) => target.proxyConfigured,
	proxyHosts: (target) => target.proxyHosts,
	proxyServiceId: (target) => target.proxyServiceId,
	publicAccess: (target) => target.publicAccess,
	ready: (target) => target.ready,
}

const immutable = (message: string) => namespaceError(PROVIDER_NAMESPACE_IMMUTABLE, message, false)

/**
 * Merge `requested` over the stored target — a caller may send only `{ postgres }` — and refuse every
 * difference except the PostgreSQL profile, naming the fields.
 */
const planUpdate = (
	namespace: ProviderDeploymentNamespace,
	requested: ProviderEnvelope,
	options: ZeropsNamespaceOptions,
): ProviderNamespaceUpdatePlan => {
	const current = normalizeTarget(namespace, options)
	const stated = decodeEnvelope(requested)
	const merged: NormalizedZeropsNamespaceTarget = { ...current, ...stated }
	const changed = Object.entries(FIXED_FIELDS)
		.filter(([, read]) => JSON.stringify(read(current)) !== JSON.stringify(read(merged)))
		.map(([field]) => field)
	if (changed.length > 0) {
		throw immutable(`Zerops namespace ${namespace.id} cannot change ${changed.join(', ')} in place; only the PostgreSQL profile can`)
	}
	const was = current.postgres
	const wanted = stated.postgres
	const unchanged: ProviderNamespaceUpdatePlan = { namespace: { ...namespace, target: envelope(current) }, change: null }
	if (wanted === undefined) {
		return unchanged
	}
	if (was === undefined) {
		throw immutable(`Zerops namespace ${namespace.id} has no PostgreSQL service, and one cannot be added in place`)
	}
	if (was.type !== wanted.type) {
		throw immutable(`Zerops namespace ${namespace.id} cannot change its PostgreSQL type from ${was.type} to ${wanted.type} in place`)
	}
	if (wanted.profile === undefined) {
		if (was.profile === undefined) return unchanged
		throw immutable(`Zerops namespace ${namespace.id} cannot return its PostgreSQL service to the platform default profile in place`)
	}
	if (wanted.profile === was.profile) {
		return unchanged
	}
	return {
		namespace: { ...namespace, target: envelope({ ...current, postgres: wanted }) },
		change: { field: 'postgres.profile', from: was.profile ?? null, to: wanted.profile },
	}
}

const unconfirmed = (serviceId: string, profile: string, cause: unknown) =>
	namespaceError(
		PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED,
		`Zerops PostgreSQL service ${serviceId} was asked to move to profile ${profile}, and the change is not confirmed`,
		true,
		cause instanceof Error ? cause.message : undefined,
	)

/** A platform refusal answered before anything was accepted; everything else after the PUT is ambiguous. */
const refusedOutright = (cause: unknown): boolean =>
	cause instanceof ZeropsApiError && cause.status >= 400 && cause.status < 500 && cause.status !== 429

const readBack = async (serviceId: string, profile: string, options: ZeropsNamespaceOptions, signal: AbortSignal): Promise<void> => {
	const sleep = options.sleep ?? defaultSleep
	for (let attempt = 0;; attempt += 1) {
		if (signal.aborted) {
			throw namespaceError(ZEROPS_NAMESPACE_CANCELLED, 'Zerops namespace update was cancelled', true)
		}
		const live = (await options.api.getService({ serviceId, signal })).autoscalingProfileId
		if (live === profile) {
			return
		}
		if (attempt >= READBACK_ATTEMPTS) {
			throw new Error(`the service still reads ${live ?? 'no profile'}`)
		}
		await sleep(READBACK_INTERVAL_MS, signal)
	}
}

const applyProfile = async (
	target: NormalizedZeropsNamespaceTarget,
	postgres: ZeropsNamespacePostgres,
	profile: string,
	options: ZeropsNamespaceOptions,
	signal: AbortSignal,
): Promise<void> => {
	const projectId = target.projectId
	const serviceId = target.postgresServiceId
	if (projectId === undefined || serviceId === undefined) {
		throw new Error('Zerops namespace has no PostgreSQL service id')
	}
	const service = await options.api.getService({ serviceId, signal })
	validateService(service, projectId, postgres.type, false, undefined, {
		...(target.postgres?.profile === undefined ? {} : { declared: target.postgres.profile }),
		changingTo: profile,
	})
	if (service.autoscalingProfileId !== profile) {
		let process: ZeropsProcess | null
		try {
			process = await options.api.configureAutoscaling({ serviceId, autoscalingProfileId: profile, signal })
		} catch (cause) {
			if (refusedOutright(cause)) throw cause
			throw unconfirmed(serviceId, profile, cause)
		}
		try {
			if (process !== null && process.id !== '') {
				await waitForProcess({
					api: options.api,
					processId: process.id,
					sleep: options.sleep ?? defaultSleep,
					signal,
					label: 'the PostgreSQL autoscaling change',
					intervalMs: PROCESS_POLL_INTERVAL_MS,
					attempts: PROCESS_POLL_ATTEMPTS,
				})
			}
		} catch (cause) {
			throw unconfirmed(serviceId, profile, cause)
		}
	}
	try {
		await readBack(serviceId, profile, options, signal)
	} catch (cause) {
		throw unconfirmed(serviceId, profile, cause)
	}
}

const applyUpdate = async (input: ProviderNamespaceUpdateInput, options: ZeropsNamespaceOptions): Promise<ProviderDeploymentNamespace> => {
	const current = normalizeTarget(input.namespace, options)
	if (!current.ready) {
		throw new Error(`Zerops namespace ${input.namespace.id} is not ready`)
	}
	const plan = planUpdate(input.namespace, input.next.target, options)
	const wanted = normalizeTarget(plan.namespace, options).postgres
	// Checked even with no planned change: after an unconfirmed update, confirming the live service is
	// what lets core return the namespace to ready.
	if (wanted === undefined || wanted.profile === undefined) {
		return plan.namespace
	}
	await applyProfile(current, wanted, wanted.profile, options, input.signal)
	return plan.namespace
}

/** Move a ready namespace's PostgreSQL service to another profile — the one field Zerops changes in place. */
export const createZeropsNamespaceUpdates = (options: ZeropsNamespaceOptions): ProviderNamespaceUpdates => ({
	plan: (namespace, requested) => planUpdate(namespace, requested, options),
	apply: async (input) => {
		try {
			return await applyUpdate(input, options)
		} catch (cause) {
			throw asNamespaceError(cause, 'update')
		}
	},
})
