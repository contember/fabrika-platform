// What the installation's IAM must do before a version that rests on it is published (ADR-0104, ADR-0062). The pinned
// framework is checked from the snapshot (`approval/enforcement.ts`) and a proxy refuses a manifest it cannot read; only
// IAM itself says what its tokens carry, and under an older one the endpoints would refuse every person.

import type { ContractArtifact } from '@fabrika/auth-core'
import type { IamFeature } from '@fabrika/iam-contract'
import { iamProvisioningClient, type IamProvisioningOptions } from './iam-provisioning'

export interface IamFeaturesPort {
	/** The `IAM_FEATURES` IAM answers; none from an IAM older than the first of them. */
	read(signal: AbortSignal): Promise<readonly string[]>
}

const READ_TIMEOUT_MS = 10_000

export const iamFeatures = (options: IamProvisioningOptions): IamFeaturesPort => ({
	read: async (signal) => (await iamProvisioningClient(options, AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)])).me()).features ?? [],
})

/** What `contract` needs of IAM, with the first thing in it that does, as a refusal names it. */
function neededFeatures(contract: ContractArtifact | null): { readonly feature: IamFeature; readonly by: string; readonly why: string }[] {
	if (contract === null) return []
	const live = contract.endpoints.find((row) => row.session !== undefined)
	const [signsOut] = Object.entries(contract.declared ?? {}).find(([, reach]) => reach.signsOut !== undefined) ?? []
	return [
		...(live === undefined
			? []
			: [{ feature: 'session-id', by: `endpoint ${live.id} declares \`session\``, why: 'does not name the session in its tokens yet' } as const]),
		...(signsOut === undefined
			? []
			: [{ feature: 'sign-outs', by: `${signsOut} declares \`signsOut\``, why: 'does not sign a person out for an application yet' } as const]),
	]
}

/**
 * Throws when IAM does not do what `contract` needs, or does not answer: the deploy then publishes nothing and the running
 * version serves. A contract that needs nothing asks nothing.
 */
export async function assertIamServes(port: IamFeaturesPort | undefined, contract: ContractArtifact | null, signal: AbortSignal): Promise<void> {
	const needed = neededFeatures(contract)
	if (needed.length === 0) return
	let features: readonly string[]
	try {
		if (port === undefined) throw new Error('this Control names no IAM')
		features = await port.read(signal)
	} catch (error) {
		signal.throwIfAborted()
		const why = error instanceof Error ? error.message : String(error)
		throw new Error(
			`IAM did not say whether it serves the contract (${needed.map(({ by }) => by).join(', ')}), so the version is not published: ${why}`,
		)
	}
	const missing = needed.find(({ feature }) => !features.includes(feature))
	if (missing !== undefined) {
		throw new Error(`${missing.by}, and this installation's IAM ${missing.why}, so the version is not published; upgrade the platform first`)
	}
}
