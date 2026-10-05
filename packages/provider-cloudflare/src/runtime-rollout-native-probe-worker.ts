import type { D1Database, DurableObjectNamespace } from '@cloudflare/workers-types'
import { DurableObject } from 'cloudflare:workers'
import {
	nativeBoundedText,
	type NativeCandidateProbeService,
	nativeCandidateProof,
	nativeCanonical,
	nativeDigest,
	nativeObject,
	nativeRolloutRefused,
	nativeText,
	nativeWait,
	proofFor,
	requireNativeRolloutKey,
} from './runtime-rollout-native'
import { createD1RuntimeRolloutCustody, createNativeProbeRouterDeployment } from './runtime-rollout-native-http'
import { nativeProbeResourceName, nativeProbeRoutingInput, nativeProbeRoutingReceipt, nativeProbeRoutingState } from './runtime-rollout-probe'
import type { NativeProbeRoutingInput, NativeProbeRoutingReceipt, NativeProbeRoutingState } from './runtime-rollout-probe-contract'

export { RUNTIME_PROBE_ROUTER_CUSTODY_SQL } from './runtime-rollout-probe'

export interface NativeRuntimeProbeRouterBinding {
	readonly scope: string
	readonly proxyName: string
	readonly routerName: string
	readonly binding: string
	readonly initialVersion: string | null
}

export interface NativeRuntimeProbeRoutingEnv {
	readonly FABRIKA_ROLLOUT_KEY: string
	readonly FABRIKA_PROBE_KEY: string
	readonly CLOUDFLARE_ACCOUNT_ID: string
	readonly CLOUDFLARE_API_TOKEN: string
	readonly RUNTIME_ROLLOUT_DB: D1Database
	readonly RUNTIME_PROBE_ROUTING: DurableObjectNamespace<NativeRuntimeProbeRouting>
	readonly RUNTIME_PROBE_ROUTER_CONFIG: string
	readonly [binding: string]: unknown
}

function boundService(value: unknown): value is NativeCandidateProbeService {
	return typeof value === 'object' && value !== null && 'fetch' in value && typeof value.fetch === 'function'
}

function routerBindings(source: string): NativeRuntimeProbeRouterBinding[] {
	if (typeof source !== 'string' || source.length > 65_536) throw nativeRolloutRefused()
	const value: unknown = JSON.parse(source)
	if (!Array.isArray(value) || value.length < 1 || value.length > 128) throw nativeRolloutRefused()
	return value.map(value => {
		const { scope, proxyName, routerName, binding, initialVersion } = nativeObject(value, [
			'scope',
			'proxyName',
			'routerName',
			'binding',
			'initialVersion',
		])
		return {
			scope: nativeText(scope),
			proxyName: nativeText(proxyName),
			routerName: nativeText(routerName),
			binding: nativeText(binding),
			initialVersion: initialVersion === null ? null : nativeText(initialVersion),
		}
	})
}

export class NativeRuntimeProbeRouting extends DurableObject<NativeRuntimeProbeRoutingEnv> {
	#tail: Promise<void> = Promise.resolve()
	override async fetch(): Promise<Response> {
		return new Response(null, { status: 404 })
	}

	async #exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
		try {
			await requireNativeRolloutKey(this.env.FABRIKA_ROLLOUT_KEY, key)
			const result = this.#tail.then(work)
			this.#tail = result.then(() => {}, () => {})
			return await result
		} catch {
			throw nativeRolloutRefused()
		}
	}

	#binding(accountId: string, routerName: string): { configuration: NativeRuntimeProbeRouterBinding; service: NativeCandidateProbeService } {
		if (
			accountId !== this.env.CLOUDFLARE_ACCOUNT_ID || this.env.FABRIKA_PROBE_KEY === this.env.FABRIKA_ROLLOUT_KEY
			|| this.env.FABRIKA_PROBE_KEY.length < 32
			|| !this.ctx.id.equals(this.env.RUNTIME_PROBE_ROUTING.idFromName(nativeProbeResourceName(accountId, routerName)))
		) throw nativeRolloutRefused()
		const matches = routerBindings(this.env.RUNTIME_PROBE_ROUTER_CONFIG).filter(item => item.routerName === routerName)
		const [configuration] = matches
		if (matches.length !== 1 || configuration === undefined) throw nativeRolloutRefused()
		const service = this.env[configuration.binding]
		if (!boundService(service)) throw nativeRolloutRefused()
		return { configuration, service }
	}

	async #state(): Promise<NativeProbeRoutingState | null> {
		const value = await this.ctx.storage.get<unknown>('routing')
		return value === undefined ? null : nativeProbeRoutingState(value)
	}

	async inspect(key: string, value: unknown): Promise<NativeProbeRoutingState | null> {
		return this.#exclusive(key, async () => {
			const { accountId, routerName } = nativeObject(value, ['accountId', 'routerName'])
			this.#binding(nativeText(accountId), nativeText(routerName))
			const state = await this.#state()
			if (state !== null && (state.accountId !== accountId || state.routerName !== routerName)) throw nativeRolloutRefused()
			return state
		})
	}

	async #authorize(
		input: NativeProbeRoutingInput,
		operation: { readonly mode: 'route' } | { readonly mode: 'verify'; readonly receipt: NativeProbeRoutingReceipt },
	): Promise<string> {
		const { configuration } = this.#binding(input.accountId, input.routerName)
		if (configuration.scope !== input.scope || configuration.proxyName !== input.proxyName) throw nativeRolloutRefused()
		const record = await createD1RuntimeRolloutCustody(this.env.RUNTIME_ROLLOUT_DB).inspect(
			input.scope,
			input.operation,
			input.candidate.registration.revision,
		)
		if (
			record === null || record.intent.operation !== input.operation || record.intent.accountId !== input.accountId
			|| record.intent.scope !== input.scope
			|| record.intent.revision !== input.candidate.registration.revision
			|| record.intent.logicalDatasetId !== input.candidate.registration.logicalDatasetId
			|| record.intent.proxyName !== input.proxyName || record.intent.datasetName !== input.candidate.registration.datasetName
			|| record.datasetId !== input.candidate.datasetId || record.bootstrap?.digest !== input.candidate.registration.bootstrapDigest
			|| record.bootstrap.name !== input.candidate.trusted.name
			|| nativeCanonical(record.trusted) !== nativeCanonical(input.candidate.trusted)
			|| nativeCanonical(record.generated) !== nativeCanonical(input.candidate.generated)
		) throw nativeRolloutRefused()
		const { scope: proxyScope } = nativeObject(
			await this.env.RUNTIME_ROLLOUT_DB.prepare('SELECT scope FROM runtime_proxy_owners WHERE account_id = ? AND proxy_name = ?')
				.bind(input.accountId, input.proxyName).first<unknown>(),
			['scope'],
		)
		if (proxyScope !== input.scope) throw nativeRolloutRefused()
		const rawRouterOwner = await this.env.RUNTIME_ROLLOUT_DB.prepare(
			'SELECT scope, proxy_name FROM runtime_probe_router_owners WHERE account_id = ? AND router_name = ?',
		)
			.bind(input.accountId, input.routerName).first<unknown>()
		if (rawRouterOwner === null) {
			if (operation.mode === 'verify') throw nativeRolloutRefused()
		} else {
			const { scope: routerScope, proxy_name: proxyName } = nativeObject(rawRouterOwner, ['scope', 'proxy_name'])
			if (routerScope !== input.scope || proxyName !== input.proxyName) throw nativeRolloutRefused()
		}
		if (operation.mode === 'route') {
			if (!record.pending || record.completed !== 5) throw nativeRolloutRefused()
			return record.intent.expectedProxyVersion
		}
		if (
			record.proxy?.name !== input.proxyName
			|| nativeCanonical(record.probeRoute) !== nativeCanonical(operation.receipt)
			|| nativeCanonical(record.proof) !== nativeCanonical(operation.receipt.proof)
			|| nativeCanonical(record.proof) !== nativeCanonical(proofFor(input.candidate))
		) throw nativeRolloutRefused()
		if (record.pending && record.completed === 7 && record.selectedVersion === null) return record.intent.expectedProxyVersion
		if (!record.pending && record.completed === 8 && record.selectedVersion === record.proxy.version) return record.selectedVersion
		throw nativeRolloutRefused()
	}

	async #probe(input: NativeProbeRoutingInput, receipt: NativeProbeRoutingReceipt['router'], signal: AbortSignal, proxyVersion?: string) {
		const deployment = createNativeProbeRouterDeployment({
			accountId: input.accountId,
			apiToken: this.env.CLOUDFLARE_API_TOKEN,
			key: this.env.FABRIKA_PROBE_KEY,
		})
		await deployment.assertActive(input, receipt, signal)
		if (proxyVersion !== undefined) await deployment.assertProxyVersion(input.proxyName, proxyVersion, signal)
		const { service } = this.#binding(input.accountId, input.routerName)
		const response = await nativeWait(signal, () =>
			service.fetch(
				new Request('https://router.invalid/__fabrika/private/candidate-probe', {
					method: 'POST',
					redirect: 'error',
					signal,
					headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': this.env.FABRIKA_PROBE_KEY },
					body: JSON.stringify(input.candidate),
				}),
			))
		if (
			response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/json'
			|| response.headers.get('x-fabrika-probe-router-name') !== input.routerName
			|| response.headers.get('x-fabrika-probe-router-version') !== receipt.version
		) throw nativeRolloutRefused()
		const proof = nativeCandidateProof(JSON.parse(await nativeWait(signal, () => nativeBoundedText(response.body, 16_384))))
		if (nativeCanonical(proof) !== nativeCanonical(proofFor(input.candidate))) throw nativeRolloutRefused()
		await deployment.assertActive(input, receipt, signal)
		if (proxyVersion !== undefined) await deployment.assertProxyVersion(input.proxyName, proxyVersion, signal)
		return proof
	}

	async route(key: string, value: unknown): Promise<NativeProbeRoutingReceipt> {
		let input: NativeProbeRoutingInput
		try {
			await requireNativeRolloutKey(this.env.FABRIKA_ROLLOUT_KEY, key)
			input = nativeProbeRoutingInput(value)
			await this.#authorize(input, { mode: 'route' })
		} catch {
			throw nativeRolloutRefused()
		}
		return this.#exclusive(key, async () => {
			const { configuration } = this.#binding(input.accountId, input.routerName)
			const admission = await nativeDigest(nativeCanonical(input))
			let state = await this.#state()
			if (
				state !== null
				&& (state.pending !== null || state.scope !== input.scope || state.proxyName !== input.proxyName || state.accountId !== input.accountId
					|| state.routerName !== input.routerName)
			) throw nativeRolloutRefused()
			const prior = await this.ctx.storage.get<unknown>(`receipt:${admission}`)
			if (prior !== undefined) return nativeProbeRoutingReceipt(prior)
			await this.#authorize(input, { mode: 'route' })
			const owner = await this.env.RUNTIME_ROLLOUT_DB.prepare(`INSERT INTO runtime_probe_router_owners(account_id, router_name, scope, proxy_name)
VALUES (?, ?, ?, ?) ON CONFLICT(account_id, router_name) DO UPDATE SET scope = excluded.scope, proxy_name = excluded.proxy_name`)
				.bind(input.accountId, input.routerName, input.scope, input.proxyName).run()
			if (!owner.success) throw nativeRolloutRefused()
			if (input.expectedPriorVersion !== (state === null ? configuration.initialVersion : state.routerVersion)) throw nativeRolloutRefused()
			state = {
				accountId: input.accountId,
				routerName: input.routerName,
				scope: input.scope,
				proxyName: input.proxyName,
				routerVersion: input.expectedPriorVersion,
				receipt: state?.receipt ?? null,
				pending: { admission, input, uploaded: null },
			}
			await this.ctx.storage.put('routing', state)
			const signal = AbortSignal.timeout(30_000)
			const deployment = createNativeProbeRouterDeployment({
				accountId: input.accountId,
				apiToken: this.env.CLOUDFLARE_API_TOKEN,
				key: this.env.FABRIKA_PROBE_KEY,
			})
			const uploaded = await deployment.upload(input, signal)
			const router = uploaded.router
			state = { ...state, pending: { admission, input, uploaded } }
			await this.ctx.storage.put('routing', state)
			await deployment.activate(input, uploaded, signal)
			const proof = await this.#probe(input, router, signal)
			const receipt: NativeProbeRoutingReceipt = {
				operation: input.operation,
				accountId: input.accountId,
				routerName: input.routerName,
				scope: input.scope,
				proxyName: input.proxyName,
				admission,
				router,
				candidate: input.candidate,
				proof,
			}
			await this.ctx.storage.transaction(async transaction => {
				await transaction.put(`receipt:${admission}`, receipt)
				await transaction.put('routing', { ...state, pending: null, routerVersion: router.version, receipt })
			})
			return receipt
		})
	}

	async verify(key: string, value: unknown) {
		return this.#exclusive(key, async () => {
			const receipt = nativeProbeRoutingReceipt(value)
			const state = await this.#state()
			if (
				state === null || state.pending !== null || state.routerVersion !== receipt.router.version || state.scope !== receipt.scope
				|| state.accountId !== receipt.accountId || state.routerName !== receipt.routerName || state.proxyName !== receipt.proxyName
				|| nativeCanonical(state.receipt) !== nativeCanonical(receipt)
			) throw nativeRolloutRefused()
			const stored = await this.ctx.storage.get<unknown>(`receipt:${receipt.admission}`)
			if (stored === undefined || nativeCanonical(nativeProbeRoutingReceipt(stored)) !== nativeCanonical(receipt)) throw nativeRolloutRefused()
			const input = nativeProbeRoutingInput({
				operation: receipt.operation,
				accountId: receipt.accountId,
				routerName: receipt.routerName,
				scope: receipt.scope,
				proxyName: receipt.proxyName,
				expectedPriorVersion: receipt.router.version,
				candidate: receipt.candidate,
			})
			const proxyVersion = await this.#authorize(input, { mode: 'verify', receipt })
			await this.ctx.storage.put('routing', {
				...state,
				pending: {
					admission: await nativeDigest(crypto.randomUUID()),
					input,
					uploaded: { router: receipt.router, predecessorVersion: receipt.router.version },
				},
			})
			const proof = await this.#probe(input, receipt.router, AbortSignal.timeout(30_000), proxyVersion)
			if (await this.#authorize(input, { mode: 'verify', receipt }) !== proxyVersion) throw nativeRolloutRefused()
			await this.ctx.storage.put('routing', state)
			return proof
		})
	}
}
