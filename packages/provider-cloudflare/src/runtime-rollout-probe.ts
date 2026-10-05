import {
	nativeCandidateProof,
	nativeCanonical,
	nativeDigestText,
	nativeObject,
	nativeProbeInput,
	nativeRolloutRefused,
	nativeText,
	nativeWait,
	nativeWorkerReceipt,
	proofFor,
} from './runtime-rollout-native'
import type {
	NativeProbeRouterConfiguration,
	NativeProbeRoutingInput,
	NativeProbeRoutingNamespace,
	NativeProbeRoutingReceipt,
	NativeProbeRoutingState,
} from './runtime-rollout-probe-contract'

export const RUNTIME_PROBE_ROUTER_CUSTODY_SQL = `
CREATE TABLE runtime_probe_router_owners (
 account_id TEXT NOT NULL, router_name TEXT NOT NULL, scope TEXT NOT NULL, proxy_name TEXT NOT NULL,
 PRIMARY KEY(account_id, router_name), UNIQUE(account_id, scope)
);
CREATE TRIGGER runtime_probe_router_owner_immutable BEFORE UPDATE ON runtime_probe_router_owners
WHEN NEW.account_id <> OLD.account_id OR NEW.router_name <> OLD.router_name OR NEW.scope <> OLD.scope OR NEW.proxy_name <> OLD.proxy_name
BEGIN SELECT RAISE(ABORT, 'probe router owner is immutable'); END;
CREATE TRIGGER runtime_probe_router_owner_no_delete BEFORE DELETE ON runtime_probe_router_owners
BEGIN SELECT RAISE(ABORT, 'probe router owner is immutable'); END;`

export function nativeProbeResourceName(accountId: string, routerName: string): string {
	return nativeCanonical({ accountId, routerName })
}

export function nativeProbeRoutingInput(value: unknown): NativeProbeRoutingInput {
	const { operation, accountId, routerName, scope, proxyName, expectedPriorVersion, candidate } = nativeObject(value, [
		'operation',
		'accountId',
		'routerName',
		'scope',
		'proxyName',
		'expectedPriorVersion',
		'candidate',
	])
	const parsed = {
		operation: nativeText(operation),
		accountId: nativeText(accountId),
		routerName: nativeText(routerName),
		scope: nativeText(scope),
		proxyName: nativeText(proxyName),
		expectedPriorVersion: expectedPriorVersion === null ? null : nativeText(expectedPriorVersion),
		candidate: nativeProbeInput(candidate),
	}
	if (
		parsed.operation !== parsed.candidate.operation || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(parsed.routerName)
		|| !parsed.scope.startsWith(`${parsed.accountId}/`)
		|| [parsed.candidate.trusted.name, parsed.candidate.generated.name, parsed.proxyName].includes(parsed.routerName)
	) throw nativeRolloutRefused()
	return parsed
}

export function nativeProbeRoutingReceipt(value: unknown): NativeProbeRoutingReceipt {
	const { operation, accountId, routerName, scope, proxyName, admission, router, candidate, proof } = nativeObject(value, [
		'operation',
		'accountId',
		'routerName',
		'scope',
		'proxyName',
		'admission',
		'router',
		'candidate',
		'proof',
	])
	const input = nativeProbeRoutingInput({ operation, accountId, routerName, scope, proxyName, expectedPriorVersion: null, candidate })
	const parsed = {
		operation: input.operation,
		accountId: input.accountId,
		routerName: input.routerName,
		scope: input.scope,
		proxyName: input.proxyName,
		admission: nativeDigestText(admission),
		router: nativeWorkerReceipt(router),
		candidate: input.candidate,
		proof: nativeCandidateProof(proof),
	}
	if (parsed.router.name !== parsed.routerName || nativeCanonical(parsed.proof) !== nativeCanonical(proofFor(parsed.candidate))) {
		throw nativeRolloutRefused()
	}
	return parsed
}

export function nativeProbeRoutingState(value: unknown): NativeProbeRoutingState {
	const { accountId, routerName, scope, proxyName, pending, routerVersion, receipt } = nativeObject(value, [
		'accountId',
		'routerName',
		'scope',
		'proxyName',
		'pending',
		'routerVersion',
		'receipt',
	])
	let parsedPending: NativeProbeRoutingState['pending'] = null
	if (pending !== null) {
		const { admission, input, uploaded } = nativeObject(pending, ['admission', 'input', 'uploaded'])
		let parsedUpload = null
		if (uploaded !== null) {
			const { router, predecessorVersion } = nativeObject(uploaded, ['router', 'predecessorVersion'])
			parsedUpload = { router: nativeWorkerReceipt(router), predecessorVersion: nativeText(predecessorVersion) }
		}
		parsedPending = { admission: nativeDigestText(admission), input: nativeProbeRoutingInput(input), uploaded: parsedUpload }
	}
	const state = {
		accountId: nativeText(accountId),
		routerName: nativeText(routerName),
		scope: nativeText(scope),
		proxyName: nativeText(proxyName),
		pending: parsedPending,
		routerVersion: routerVersion === null ? null : nativeText(routerVersion),
		receipt: receipt === null ? null : nativeProbeRoutingReceipt(receipt),
	}
	for (const identity of [state.receipt, state.pending?.input]) {
		if (
			identity != null
			&& (identity.accountId !== state.accountId || identity.routerName !== state.routerName || identity.scope !== state.scope
				|| identity.proxyName !== state.proxyName)
		) throw nativeRolloutRefused()
	}
	if (state.receipt !== null && state.receipt.router.version !== state.routerVersion) throw nativeRolloutRefused()
	return state
}

export function createNativeProbeRoutingClient(options: {
	readonly accountId: string
	readonly key: string
	readonly router: NativeProbeRouterConfiguration
	readonly namespace: NativeProbeRoutingNamespace
}) {
	const router = structuredClone(options.router)
	const stub = () => options.namespace.get(options.namespace.idFromName(nativeProbeResourceName(options.accountId, router.name)))
	async function inspect(signal: AbortSignal) {
		try {
			const raw = await nativeWait(signal, () => stub().inspect(options.key, { accountId: options.accountId, routerName: router.name }))
			return raw === null ? null : nativeProbeRoutingState(raw)
		} catch {
			throw nativeRolloutRefused()
		}
	}
	return {
		inspect,
		async route(input: Omit<NativeProbeRoutingInput, 'accountId' | 'routerName' | 'expectedPriorVersion'>, signal: AbortSignal) {
			try {
				const state = await inspect(signal)
				if (state !== null && (state.pending !== null || state.scope !== input.scope || state.proxyName !== input.proxyName)) throw nativeRolloutRefused()
				const request = nativeProbeRoutingInput({
					...input,
					accountId: options.accountId,
					routerName: router.name,
					expectedPriorVersion: state === null ? router.initialVersion : state.routerVersion,
				})
				const receipt = nativeProbeRoutingReceipt(await nativeWait(signal, () => stub().route(options.key, request)))
				if (
					receipt.operation !== request.operation || receipt.accountId !== request.accountId || receipt.routerName !== request.routerName
					|| receipt.scope !== request.scope
					|| receipt.proxyName !== request.proxyName || nativeCanonical(receipt.candidate) !== nativeCanonical(request.candidate)
				) throw nativeRolloutRefused()
				return receipt
			} catch {
				throw nativeRolloutRefused()
			}
		},
		async verify(value: NativeProbeRoutingReceipt, signal: AbortSignal) {
			try {
				const receipt = nativeProbeRoutingReceipt(value)
				if (receipt.accountId !== options.accountId || receipt.routerName !== router.name) throw nativeRolloutRefused()
				const proof = nativeCandidateProof(await nativeWait(signal, () => stub().verify(options.key, receipt)))
				if (nativeCanonical(proof) !== nativeCanonical(receipt.proof)) throw nativeRolloutRefused()
				return proof
			} catch {
				throw nativeRolloutRefused()
			}
		},
	}
}
