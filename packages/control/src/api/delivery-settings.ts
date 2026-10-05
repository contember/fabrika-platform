import type { AuthContext } from '@fabrika/auth'
import {
	assertProjectDeliveryRestrictions,
	defaultDeliveryAutomationRules,
	type DeliveryPolicySnapshotDto,
	type PlatformDeliveryPolicyDto,
	type ProjectDeliveryPolicyDto,
	resolveDeliveryPolicy,
	type SetPlatformDeliveryPolicyRequest,
	type SetProjectDeliveryPolicyRequest,
} from '@fabrika/control-contract'
import { ACTIONS } from '../actions'
import { type ControlRepositories, DeliveryPolicyConflict } from '../db'
import { appScope } from '../iam'
import { parseGitHubRepo } from '../repo-source'
import { fail } from './domain'

export interface DeliverySettingsContext {
	readonly auth: AuthContext
	readonly repositories: ControlRepositories
	readonly now?: () => number
}

export function requireInteractivePrincipal(auth: AuthContext): string {
	if (auth.principal?.type !== 'user' || auth.authentication?.kind !== 'session') {
		fail(403, 'a verified interactive session is required')
	}
	return auth.principal.id
}

export async function getPlatformDeliveryPolicy(c: DeliverySettingsContext): Promise<PlatformDeliveryPolicyDto> {
	if (!c.auth.can(ACTIONS.DELIVERY_POLICY_READ)) fail(403, 'not authorized: delivery.policy.read')
	return livePlatformPolicy(c)
}

export async function setPlatformDeliveryPolicy(
	c: DeliverySettingsContext,
	input: SetPlatformDeliveryPolicyRequest,
): Promise<PlatformDeliveryPolicyDto> {
	const principalId = requireInteractivePrincipal(c.auth)
	if (!c.auth.can(ACTIONS.DELIVERY_POLICY_MANAGE)) fail(403, 'not authorized: delivery.policy.manage')
	const organization = await connectedOrganization(c.repositories)
	if (input.organization !== organization) fail(409, 'delivery organization must match the connected platform organization')
	const policy: PlatformDeliveryPolicyDto = {
		version: 1,
		revision: (input.expectedRevision ?? 0) + 1,
		organization,
		rules: input.rules,
		updatedAt: (c.now ?? epochSeconds)(),
		updatedBy: principalId,
	}
	const stored = await policyWrite(() => c.repositories.delivery.setPlatform(policy, input.expectedRevision))
	await c.auth.audit({
		action: ACTIONS.DELIVERY_POLICY_MANAGE,
		resourceType: 'delivery-policy',
		resourceId: organization,
		metadata: { revision: stored.revision },
	})
	return stored
}

export async function getProjectDeliveryPolicy(c: DeliverySettingsContext, appId: string): Promise<DeliveryPolicySnapshotDto> {
	const app = await c.repositories.registry.getApp(appId)
	if (app === null || !c.auth.can(ACTIONS.DELIVERY_POLICY_READ, appScope(app.id))) fail(404, 'app not found')
	const platform = await livePlatformPolicy(c)
	assertProjectOrganization(app.repo_url, platform.organization)
	const project = await c.repositories.delivery.getProject(app.id)
	return { platform, project, effective: resolveDeliveryPolicy(platform, app.id, project) }
}

export async function setProjectDeliveryPolicy(
	c: DeliverySettingsContext,
	input: SetProjectDeliveryPolicyRequest,
): Promise<ProjectDeliveryPolicyDto> {
	const principalId = requireInteractivePrincipal(c.auth)
	const app = await c.repositories.registry.getApp(input.appId)
	if (app === null || !c.auth.can(ACTIONS.DELIVERY_PROJECT_POLICY_MANAGE, appScope(app.id))) fail(404, 'app not found')
	const owner = await c.repositories.delivery.getProjectOwner(app.id)
	if (owner !== principalId && !c.auth.can(ACTIONS.DELIVERY_POLICY_MANAGE)) fail(404, 'app not found')
	const platform = await livePlatformPolicy(c)
	assertProjectOrganization(app.repo_url, platform.organization)
	if (platform.revision !== input.expectedPlatformRevision) fail(409, 'delivery policy revision changed')
	try {
		assertProjectDeliveryRestrictions(platform, input.restrictions)
	} catch {
		fail(400, 'project policy exceeds the platform ceiling')
	}
	const policy: ProjectDeliveryPolicyDto = {
		version: 1,
		revision: (input.expectedRevision ?? 0) + 1,
		appId: app.id,
		restrictions: input.restrictions,
		updatedAt: (c.now ?? epochSeconds)(),
		updatedBy: principalId,
	}
	const stored = await policyWrite(() => c.repositories.delivery.setProject(policy, input.expectedRevision, input.expectedPlatformRevision))
	await c.auth.audit({
		action: ACTIONS.DELIVERY_PROJECT_POLICY_MANAGE,
		resourceType: 'app',
		resourceId: app.id,
		metadata: { revision: stored.revision, platformRevision: platform.revision },
	})
	return stored
}

export async function livePlatformPolicy(c: Pick<DeliverySettingsContext, 'repositories' | 'now'>): Promise<PlatformDeliveryPolicyDto> {
	const existing = await c.repositories.delivery.getPlatform()
	if (existing !== null) return existing
	const organization = await connectedOrganization(c.repositories)
	try {
		return await c.repositories.delivery.setPlatform({
			version: 1,
			revision: 1,
			organization,
			rules: defaultDeliveryAutomationRules(),
			updatedAt: (c.now ?? epochSeconds)(),
			updatedBy: 'platform-default',
		}, null)
	} catch (cause) {
		if (!(cause instanceof DeliveryPolicyConflict)) throw cause
		const winner = await c.repositories.delivery.getPlatform()
		if (winner === null) throw cause
		return winner
	}
}

async function connectedOrganization(repositories: ControlRepositories): Promise<string> {
	const connections = await repositories.githubConnections.listConnections({ limit: 2 })
	if (connections.items.length !== 1 || connections.nextCursor !== null) fail(409, 'delivery automation requires exactly one connected organization')
	const connection = connections.items.at(0)
	if (connection === undefined) fail(409, 'delivery organization is unavailable')
	return connection.appOwner.toLowerCase()
}

function assertProjectOrganization(repoUrl: string, organization: string): void {
	if (parseGitHubRepo(repoUrl)?.owner.toLowerCase() !== organization) fail(409, 'project source does not belong to the platform organization')
}

async function policyWrite<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write()
	} catch (cause) {
		if (cause instanceof DeliveryPolicyConflict) fail(409, cause.message)
		throw cause
	}
}

function epochSeconds(): number {
	return Math.floor(Date.now() / 1000)
}
