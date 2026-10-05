import type { D1Database, DurableObjectNamespace } from '@cloudflare/workers-types'
import { DurableObject } from 'cloudflare:workers'
import type { WorkerReceipt } from './runtime-rollout-contract'
import type {
	NativeCandidateProbeService,
	NativeProxyActivation,
	NativeProxyCurrentVersionInput,
	NativeProxyInitialVersion,
} from './runtime-rollout-native'
import {
	NATIVE_CANDIDATE_PROBE_PATH,
	nativeBoundedText,
	nativeCandidateProof,
	nativeCanonical,
	nativeDigest,
	nativeObject,
	nativeProxyActivation,
	nativeProxyCurrentVersionInput,
	nativeProxyResourceName,
	nativeRolloutRefused,
	nativeText,
	nativeWait,
	nativeWorkerReceipt,
	requireNativeRolloutKey,
} from './runtime-rollout-native'
import { nativeProbeResourceName } from './runtime-rollout-probe'
import type { NativeProbeRoutingNamespace } from './runtime-rollout-probe-contract'

export { createNativeProxyActivator } from './runtime-rollout-native'
export type { NativeProxyActivation } from './runtime-rollout-native'
export { NativeRuntimeProbeRouting } from './runtime-rollout-native-probe-worker'
export type { NativeRuntimeProbeRouterBinding, NativeRuntimeProbeRoutingEnv } from './runtime-rollout-native-probe-worker'

export interface NativeRuntimeRolloutEnv {
	readonly FABRIKA_ROLLOUT_KEY: string
	readonly CLOUDFLARE_ACCOUNT_ID: string
	readonly CLOUDFLARE_API_TOKEN: string
	readonly RUNTIME_ROLLOUT_DB: D1Database
	readonly RUNTIME_CANDIDATE_PROBE?: NativeCandidateProbeService
	readonly RUNTIME_PROBE_ROUTING?: NativeProbeRoutingNamespace
	readonly RUNTIME_PROXY_SELECTIONS: DurableObjectNamespace<NativeRuntimeProxySelection>
	readonly RUNTIME_PROXY_SELECTION_CONFIG?: string
}

interface SelectionState {
	readonly accountId: string
	readonly proxyName: string
	readonly scope: string
	readonly pending: string | null
	readonly selectedVersion: string | null
}

function selectionState(value: unknown): SelectionState {
	const { accountId, proxyName, scope, pending, selectedVersion } = nativeObject(value, [
		'accountId',
		'proxyName',
		'scope',
		'pending',
		'selectedVersion',
	])
	return {
		accountId: nativeText(accountId),
		proxyName: nativeText(proxyName),
		scope: nativeText(scope),
		pending: pending === null ? null : nativeText(pending),
		selectedVersion: selectedVersion === null ? null : nativeText(selectedVersion),
	}
}

function apiObject(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw nativeRolloutRefused()
	return Object.fromEntries(Object.entries(value))
}

function storedJson(value: unknown): unknown {
	if (typeof value !== 'string' || value.length > 16_384) throw nativeRolloutRefused()
	return JSON.parse(value)
}

export class NativeRuntimeProxySelection extends DurableObject<NativeRuntimeRolloutEnv> {
	#tail: Promise<void> = Promise.resolve()
	#writers = 0

	override async fetch(): Promise<Response> {
		return new Response(null, { status: 404 })
	}

	async currentVersion(key: string, value: unknown): Promise<string> {
		try {
			await requireNativeRolloutKey(this.env.FABRIKA_ROLLOUT_KEY, key)
			const input = nativeProxyCurrentVersionInput(value)
			if (this.#writers > 0) throw nativeRolloutRefused()
			if (
				input.accountId !== this.env.CLOUDFLARE_ACCOUNT_ID || !this.env.CLOUDFLARE_API_TOKEN
				|| !this.ctx.id.equals(this.env.RUNTIME_PROXY_SELECTIONS.idFromName(nativeProxyResourceName(input.accountId, input.proxyName)))
			) throw nativeRolloutRefused()
			await this.#readState(input)
			const result = this.#tail.then(() => this.#currentVersion(input))
			this.#tail = result.then(() => {}, () => {})
			return await result
		} catch {
			throw nativeRolloutRefused()
		}
	}

	async #readState(input: NativeProxyCurrentVersionInput): Promise<SelectionState | null> {
		const raw = await this.ctx.storage.get<unknown>('selection')
		if (raw === undefined) return null
		const state = selectionState(raw)
		if (state.accountId !== input.accountId || state.proxyName !== input.proxyName || state.scope !== input.scope || state.pending !== null) {
			throw nativeRolloutRefused()
		}
		return state
	}

	#initialVersion(input: NativeProxyCurrentVersionInput): NativeProxyInitialVersion | null {
		const source = this.env.RUNTIME_PROXY_SELECTION_CONFIG
		if (source === undefined) return null
		if (typeof source !== 'string' || source.length > 65_536) throw nativeRolloutRefused()
		const raw: unknown = JSON.parse(source)
		if (!Array.isArray(raw) || raw.length < 1 || raw.length > 128) throw nativeRolloutRefused()
		const entries = raw.map(value => {
			const { scope, proxyName, initialVersion } = nativeObject(value, ['scope', 'proxyName', 'initialVersion'])
			const parsed = nativeProxyCurrentVersionInput({ accountId: input.accountId, scope, proxyName })
			return { scope: parsed.scope, proxyName: parsed.proxyName, initialVersion: nativeText(initialVersion) }
		})
		const matches = entries.filter(entry => entry.proxyName === input.proxyName)
		const [entry] = matches
		if (matches.length !== 1 || entry === undefined || entry.scope !== input.scope) throw nativeRolloutRefused()
		return entry
	}

	async #readPredecessor(input: NativeProxyCurrentVersionInput): Promise<string> {
		if (this.#writers > 0) throw nativeRolloutRefused()
		const state = await this.#readState(input)
		const initial = this.#initialVersion(input)
		const rawOwner = await this.env.RUNTIME_ROLLOUT_DB.prepare('SELECT scope FROM runtime_proxy_owners WHERE account_id = ? AND proxy_name = ?')
			.bind(input.accountId, input.proxyName).first<unknown>()
		if (rawOwner === null) {
			if (state !== null || initial === null) throw nativeRolloutRefused()
		} else {
			const { scope } = nativeObject(rawOwner, ['scope'])
			if (scope !== input.scope) throw nativeRolloutRefused()
		}
		const pending = await this.env.RUNTIME_ROLLOUT_DB.prepare(`SELECT revision FROM runtime_rollouts
WHERE scope = ? AND json_extract(record, '$.intent.accountId') = ? AND json_extract(record, '$.intent.proxyName') = ? AND json_extract(record, '$.pending') = 1`)
			.bind(input.scope, input.accountId, input.proxyName).first<unknown>()
		if (pending !== null) throw nativeRolloutRefused()
		const expected = state?.selectedVersion ?? initial?.initialVersion
		if (expected === undefined) throw nativeRolloutRefused()
		return expected
	}

	async #currentVersion(input: NativeProxyCurrentVersionInput): Promise<string> {
		const expected = await this.#readPredecessor(input)
		const actual = await this.#active(input.proxyName, AbortSignal.timeout(30_000))
		if (actual !== expected || await this.#readPredecessor(input) !== expected) throw nativeRolloutRefused()
		return actual
	}

	async activate(key: string, value: unknown): Promise<string> {
		try {
			await requireNativeRolloutKey(this.env.FABRIKA_ROLLOUT_KEY, key)
			const input = nativeProxyActivation(value)
			if (
				input.accountId !== this.env.CLOUDFLARE_ACCOUNT_ID || !this.env.CLOUDFLARE_API_TOKEN
				|| !this.ctx.id.equals(this.env.RUNTIME_PROXY_SELECTIONS.idFromName(nativeProxyResourceName(input.accountId, input.candidate.name)))
			) {
				throw nativeRolloutRefused()
			}
			this.#writers++
			const result = this.#tail.then(() => this.#activate(input)).finally(() => {
				this.#writers--
			})
			this.#tail = result.then(() => {}, () => {})
			return await result
		} catch {
			throw nativeRolloutRefused()
		}
	}

	async #authorized(input: NativeProxyActivation, signal?: AbortSignal): Promise<void> {
		const {
			account_id: accountId,
			proxy_name: proxyName,
			predecessor,
			proof,
			candidate,
			trusted,
			generated,
			bootstrap: rawBootstrap,
			dataset_name: datasetName,
			logical_dataset_id: logicalDatasetId,
			probe_route: probeRoute,
		} = nativeObject(
			await this.env.RUNTIME_ROLLOUT_DB.prepare(`SELECT
json_extract(r.record, '$.intent.accountId') AS account_id,
json_extract(r.record, '$.intent.proxyName') AS proxy_name,
json_extract(r.record, '$.intent.expectedProxyVersion') AS predecessor,
json_extract(r.record, '$.proof') AS proof,
json_extract(r.record, '$.proxy') AS candidate,
json_extract(r.record, '$.trusted') AS trusted,
json_extract(r.record, '$.generated') AS generated,
json_extract(r.record, '$.bootstrap') AS bootstrap,
json_extract(r.record, '$.intent.datasetName') AS dataset_name,
json_extract(r.record, '$.intent.logicalDatasetId') AS logical_dataset_id,
json_extract(r.record, '$.probeRoute') AS probe_route
FROM runtime_rollouts r JOIN runtime_proxy_owners o ON o.scope = r.scope
WHERE r.scope = ? AND r.operation = ? AND r.revision = ? AND o.account_id = ? AND o.proxy_name = ?
AND json_extract(r.record, '$.intent.operation') = r.operation AND json_extract(r.record, '$.intent.revision') = r.revision
AND json_extract(r.record, '$.completed') = 7 AND json_extract(r.record, '$.pending') = 1`)
				.bind(input.scope, input.operation, input.proof.revision, input.accountId, input.candidate.name).first<unknown>(),
			[
				'account_id',
				'proxy_name',
				'predecessor',
				'proof',
				'candidate',
				'trusted',
				'generated',
				'bootstrap',
				'dataset_name',
				'logical_dataset_id',
				'probe_route',
			],
		)
		if (
			accountId !== input.accountId || proxyName !== input.candidate.name || predecessor !== input.expectedPriorVersion
			|| nativeCanonical(nativeCandidateProof(storedJson(proof))) !== nativeCanonical(input.proof)
		) throw nativeRolloutRefused()
		if (this.env.RUNTIME_PROBE_ROUTING !== undefined) {
			if (input.probeRoute === undefined || probeRoute === null || nativeCanonical(storedJson(probeRoute)) !== nativeCanonical(input.probeRoute)) {
				throw nativeRolloutRefused()
			}
			if (signal !== undefined) {
				const routing = this.env.RUNTIME_PROBE_ROUTING.get(
					this.env.RUNTIME_PROBE_ROUTING.idFromName(nativeProbeResourceName(input.accountId, input.probeRoute.routerName)),
				)
				const receipt = input.probeRoute
				const proof = await nativeWait(signal, () => routing.verify(this.env.FABRIKA_ROLLOUT_KEY, receipt))
				if (nativeCanonical(nativeCandidateProof(proof)) !== nativeCanonical(input.proof)) throw nativeRolloutRefused()
			}
		} else if (input.probeRoute !== undefined) throw nativeRolloutRefused()
		for (
			const [stored, expected] of [[candidate, input.candidate], [trusted, input.trusted], [generated, input.generated]] satisfies Array<
				[unknown, WorkerReceipt]
			>
		) {
			if (nativeCanonical(nativeWorkerReceipt(storedJson(stored))) !== nativeCanonical(expected)) throw nativeRolloutRefused()
		}
		if (signal !== undefined && this.env.RUNTIME_PROBE_ROUTING === undefined) {
			const bootstrap = nativeWorkerReceipt(storedJson(rawBootstrap))
			const service = this.env.RUNTIME_CANDIDATE_PROBE
			if (service === undefined) throw nativeRolloutRefused()
			const response = await nativeWait(
				signal,
				() =>
					service.fetch(
						new Request(`https://candidate.invalid${NATIVE_CANDIDATE_PROBE_PATH}`, {
							method: 'POST',
							signal,
							redirect: 'error',
							headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': this.env.FABRIKA_ROLLOUT_KEY },
							body: JSON.stringify({
								operation: input.operation,
								registration: {
									revision: input.proof.revision,
									logicalDatasetId: nativeText(logicalDatasetId),
									datasetName: nativeText(datasetName),
									actionModelDigest: input.proof.actionModelDigest,
									bootstrapDigest: bootstrap.digest,
									trustedDigest: input.trusted.digest,
									generatedDigest: input.generated.digest,
									iamGeneration: input.proof.iamGeneration,
								},
								datasetId: input.proof.datasetId,
								trusted: input.trusted,
								generated: input.generated,
							}),
						}),
					),
			)
			if (
				response.status !== 200
				|| nativeCanonical(nativeCandidateProof(JSON.parse(await nativeWait(signal, () => nativeBoundedText(response.body, 16_384)))))
					!== nativeCanonical(input.proof)
			) {
				throw nativeRolloutRefused()
			}
		}
	}

	async #api(name: string, signal: AbortSignal, init: RequestInit = {}): Promise<unknown> {
		const response = await nativeWait(
			signal,
			() =>
				fetch(
					`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.env.CLOUDFLARE_ACCOUNT_ID)}/workers/scripts/${
						encodeURIComponent(name)
					}/deployments`,
					{
						...init,
						signal,
						redirect: 'error',
						headers: { 'content-type': 'application/json', Authorization: `Bearer ${this.env.CLOUDFLARE_API_TOKEN}` },
					},
				),
		)
		if (!response.ok) throw nativeRolloutRefused()
		const { success, result } = apiObject(JSON.parse(await nativeWait(signal, () => nativeBoundedText(response.body, 65_536))))
		if (success !== true) throw nativeRolloutRefused()
		return result
	}

	async #active(name: string, signal: AbortSignal): Promise<string> {
		const { deployments } = apiObject(await this.#api(name, signal))
		if (!Array.isArray(deployments) || deployments.length === 0) throw nativeRolloutRefused()
		const { versions } = apiObject(deployments[0])
		if (!Array.isArray(versions) || versions.length !== 1) throw nativeRolloutRefused()
		const { percentage, version_id: versionId } = apiObject(versions[0])
		if (percentage !== 100) throw nativeRolloutRefused()
		return nativeText(versionId)
	}

	async #activate(input: NativeProxyActivation): Promise<string> {
		const fingerprint = await nativeDigest(nativeCanonical(input))
		const raw = await this.ctx.storage.get<unknown>('selection')
		let state: SelectionState = raw === undefined
			? { accountId: input.accountId, proxyName: input.candidate.name, scope: input.scope, pending: null, selectedVersion: null }
			: selectionState(raw)
		if (state.accountId !== input.accountId || state.proxyName !== input.candidate.name || state.scope !== input.scope || state.pending !== null) {
			throw nativeRolloutRefused()
		}
		const receipt = await this.ctx.storage.get<unknown>(`receipt:${fingerprint}`)
		if (receipt !== undefined) {
			if (nativeText(receipt) !== input.candidate.version) throw nativeRolloutRefused()
			return input.candidate.version
		}
		await this.#authorized(input)
		if (state.selectedVersion !== null && state.selectedVersion !== input.expectedPriorVersion) throw nativeRolloutRefused()
		if (this.env.RUNTIME_PROBE_ROUTING !== undefined) state = { ...state, pending: fingerprint }
		await this.ctx.storage.put('selection', state)
		const signal = AbortSignal.timeout(30_000)
		if (
			await this.#active(input.trusted.name, signal) !== input.trusted.version
			|| await this.#active(input.generated.name, signal) !== input.generated.version
			|| await this.#active(input.candidate.name, signal) !== input.expectedPriorVersion
		) throw nativeRolloutRefused()
		await this.#authorized(input, signal)
		state = { ...state, pending: fingerprint }
		await this.ctx.storage.put('selection', state)
		await this.#api(input.candidate.name, signal, {
			method: 'POST',
			body: JSON.stringify({ strategy: 'percentage', versions: [{ version_id: input.candidate.version, percentage: 100 }] }),
		})
		if (await this.#active(input.candidate.name, signal) !== input.candidate.version) throw nativeRolloutRefused()
		await this.ctx.storage.transaction(async transaction => {
			await transaction.put(`receipt:${fingerprint}`, input.candidate.version)
			await transaction.put('selection', { ...state, pending: null, selectedVersion: input.candidate.version })
		})
		return input.candidate.version
	}
}
