import {
	type DeliveryRegistrationIdentityDto,
	type DeliverySourceBindingDto,
	parseDeliveryRegistrationIdentity,
	parseDeliverySourceBinding,
} from '@fabrika/control-contract'
import { z } from 'zod'
import type { ControlRepositories } from './db'
import { deliveryRegistrationIdentity } from './delivery-registration'
import type { Env } from './env'
import { parseGitHubRepo } from './repo-source'

export interface HostedDeliveryBinding {
	readonly bindingId: string
	readonly registration: DeliveryRegistrationIdentityDto
	readonly source: DeliverySourceBindingDto
}

const bindingSchema = z.object({
	bindingId: z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
	registration: z.unknown().transform(parseDeliveryRegistrationIdentity),
	source: z.unknown().transform(parseDeliverySourceBinding),
}).strict()

export function parseHostedDeliveryBinding(value: unknown): HostedDeliveryBinding {
	const binding = bindingSchema.parse(value)
	if (binding.source.provider !== binding.registration.provider) throw new Error('hosted binding provider mismatch')
	return binding
}

export function parseHostedDeliveryBindingsConfig(raw: string | undefined): readonly HostedDeliveryBinding[] {
	if (raw === undefined) return []
	if (new TextEncoder().encode(raw).byteLength > 65536) throw new Error('hosted binding configuration exceeds byte limit')
	const value: unknown = JSON.parse(raw)
	const bindings = z.array(bindingSchema).max(256).parse(value).map(parseHostedDeliveryBinding)
	const ids = new Set<string>()
	const pairs = new Set<string>()
	for (const binding of bindings) {
		const pair = JSON.stringify([binding.registration.appId, binding.registration.env])
		if (ids.has(binding.bindingId) || pairs.has(pair)) throw new Error('duplicate hosted binding configuration')
		ids.add(binding.bindingId)
		pairs.add(pair)
	}
	return bindings
}

/** Private composition/provisioning authority only; no public or model-authorized enrollment route. */
export async function enrollTrustedHostedDeliveryBinding(repositories: ControlRepositories, value: unknown): Promise<HostedDeliveryBinding> {
	const binding = parseHostedDeliveryBinding(value)
	const { registration, source } = binding
	const fence = await repositories.delivery.workflow.captureHostedEnrollmentFence(registration.appId, registration.env)
	const live = await deliveryRegistrationIdentity(repositories, registration.appId, registration.env)
	const app = await repositories.registry.getApp(registration.appId)
	const repository = app === null ? null : parseGitHubRepo(app.repo_url)
	if (
		JSON.stringify(live) !== JSON.stringify(registration) || app === null || repository === null
		|| repository.owner.toLowerCase() !== source.owner.toLowerCase() || repository.repo.toLowerCase() !== source.repository.toLowerCase()
		|| app.github_installation_id !== source.installationId || source.baseRef !== `refs/heads/${app.default_branch}`
		|| (source.provider === 'zerops' && source.connectionId !== app.github_connection_id)
	) throw new Error('hosted binding does not match the existing source registration')
	await repositories.delivery.enrollHostedBinding(binding, fence)
	return binding
}

export async function enrollConfiguredHostedDeliveryBindings(env: Pick<Env, 'REPOSITORIES' | 'FABRIKA_CONTROL_HOSTED_BINDINGS'>): Promise<void> {
	for (const binding of parseHostedDeliveryBindingsConfig(env.FABRIKA_CONTROL_HOSTED_BINDINGS)) {
		await enrollTrustedHostedDeliveryBinding(env.REPOSITORIES, binding)
	}
}
