import type {
	NativeRuntimeDeployment,
	NativeTrustedCandidateDeployment,
	RolloutIntent,
	RolloutRecord,
	RuntimeRolloutCustody,
	RuntimeRolloutExecutionRecipe,
	WorkerReceipt,
} from './runtime-rollout-contract'
import { canonical, parseRecord, refuse, text, validateProof } from './runtime-rollout-native-http'

export const RUNTIME_ROLLOUT_STEPS = [
	'prepare-candidate',
	'create-dataset',
	'initialize-dataset',
	'bootstrap-trusted',
	'deploy-generated',
	'deploy-trusted',
	'verify-candidate',
	'upload-proxy',
	'select-proxy',
]

export function assertRuntimeRolloutRecord(record: RolloutRecord, intent: RolloutIntent, recipe: RuntimeRolloutExecutionRecipe): void {
	if (canonical(record.intent) !== canonical(intent)) throw refuse('revision or operation already has different immutable input')
	for (
		const [receipt, item] of [
			[record.bootstrap, recipe.bootstrap],
			[record.generated, recipe.generated],
			[record.trusted, recipe.trusted],
			[record.proxy, recipe.proxy],
		] satisfies Array<[WorkerReceipt | null, RuntimeRolloutExecutionRecipe['trusted']]>
	) {
		if (receipt !== null && (receipt.name !== item.name || receipt.digest !== item.digest)) {
			throw refuse('persisted receipt differs from immutable artifact')
		}
	}
	if (record.proof !== null) {
		if (record.datasetId === null || record.trusted === null || record.generated === null) throw refuse('persisted proof lacks candidate receipts')
		validateProof(record.proof, intent.operation, recipe.registration, record.datasetId, record.trusted, record.generated)
	}
	if (
		record.probeRoute !== undefined
		&& (record.probeRoute.operation !== intent.operation || record.probeRoute.scope !== intent.scope || record.probeRoute.proxyName !== intent.proxyName
			|| canonical(record.probeRoute.proof) !== canonical(record.proof)
			|| canonical(record.probeRoute.candidate.trusted) !== canonical(record.trusted)
			|| canonical(record.probeRoute.candidate.generated) !== canonical(record.generated))
	) throw refuse('persisted route differs from candidate proof')
}

export function createRuntimeRolloutExecution(
	intent: RolloutIntent,
	recipe: RuntimeRolloutExecutionRecipe,
	initial: RolloutRecord,
	ports: { readonly custody: RuntimeRolloutCustody; readonly deployment: NativeRuntimeDeployment },
	signal: AbortSignal,
) {
	let record = parseRecord(initial)
	assertRuntimeRolloutRecord(record, intent, recipe)
	return {
		async execute(index: number): Promise<RolloutRecord> {
			if (signal.aborted) throw refuse('cancelled')
			if (!Number.isInteger(index) || index < 1 || index > 8) throw refuse('unknown rollout step')
			if (record.pending) throw refuse('remote effect outcome unknown; reconciliation required, predecessor retained')
			if (record.completed >= index) return structuredClone(record)
			if (record.completed !== index - 1) throw refuse('rollout step is out of order')
			const pending: RolloutRecord = { ...record, pending: true }
			if (!await ports.custody.compareAndSet(record, pending)) throw refuse('rollout is owned by another executor')
			record = pending
			let next = pending
			try {
				if (index === 1) next = { ...next, datasetId: text(await ports.deployment.createDataset(intent.datasetName, signal)) }
				else {
					const datasetId = record.datasetId
					if (datasetId === null) throw refuse('missing candidate dataset receipt')
					if (index === 2) await ports.deployment.initializeDataset(datasetId, recipe.migrations, signal)
					else if (index === 3 || index === 4 || index === 5 || index === 7) {
						const item = index === 3 ? recipe.bootstrap : index === 4 ? recipe.generated : index === 5 ? recipe.trusted : recipe.proxy
						const deployed = index === 5 ? { ...item, priorVersion: record.bootstrap?.version ?? null } : item
						let candidate: NativeTrustedCandidateDeployment | undefined
						if (index === 5) {
							if (record.bootstrap === null || record.generated === null) throw refuse('trusted upload lacks predecessor and generated receipts')
							candidate = { operation: intent.operation, registration: recipe.registration, bootstrap: record.bootstrap, generated: record.generated }
						}
						const receipt = await ports.deployment.deployCandidate(deployed, datasetId, index === 5 ? recipe.secrets : {}, signal, candidate)
						if (receipt.name !== item.name || receipt.digest !== item.digest || !receipt.version) throw refuse('native upload receipt mismatch')
						if (index === 3) next = { ...next, bootstrap: receipt }
						if (index === 4) next = { ...next, generated: receipt }
						if (index === 5) next = { ...next, trusted: receipt }
						if (index === 7) next = { ...next, proxy: receipt }
					} else {
						const { trusted, generated } = record
						if (trusted === null || generated === null) throw refuse('missing candidate version receipts')
						if (index === 6) {
							const input = { operation: intent.operation, registration: recipe.registration, datasetId, trusted, generated }
							const route = ports.deployment.routeCandidate === undefined
								? undefined
								: await ports.deployment.routeCandidate({ ...input, scope: intent.scope, proxyName: intent.proxyName }, signal)
							const proof = route === undefined ? await ports.deployment.verifyCandidate(input, signal) : route.proof
							validateProof(proof, intent.operation, recipe.registration, datasetId, trusted, generated)
							next = { ...next, proof, ...(route === undefined ? {} : { probeRoute: route }) }
						} else {
							const { proof, proxy } = record
							if (proof === null || proxy === null) throw refuse('selection requires a positive health proof')
							validateProof(proof, intent.operation, recipe.registration, datasetId, trusted, generated)
							const selectedVersion = await ports.deployment.selectProxy({
								operation: intent.operation,
								scope: intent.scope,
								expectedPriorVersion: intent.expectedProxyVersion,
								candidate: proxy,
								proof,
								trusted,
								generated,
								...(record.probeRoute === undefined ? {} : { probeRoute: record.probeRoute }),
							}, signal)
							if (selectedVersion !== proxy.version) throw refuse('proxy selection has no positive read-back proof')
							next = { ...next, selectedVersion }
						}
					}
				}
			} catch {
				throw refuse('remote effect failed or outcome unknown; reconciliation required, predecessor retained')
			}
			const completed = { ...next, pending: false, completed: index }
			if (!await ports.custody.compareAndSet(pending, completed)) throw refuse('effect completed but persistence unknown; reconciliation required')
			record = completed
			return structuredClone(record)
		},
	}
}
