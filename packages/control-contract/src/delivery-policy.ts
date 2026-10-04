import { BUILDER_CONNECTION_IDENTIFIER } from './builder-connections.js'

export interface DeliveryAutomationRuleDto {
	readonly enabled: boolean
	readonly approvalRequired: boolean
}

export interface DeliveryAutomationRulesDto {
	readonly pullRequest: DeliveryAutomationRuleDto
	readonly merge: DeliveryAutomationRuleDto
	/** Missing environments deny deployment at the platform ceiling. */
	readonly deployments: Readonly<Record<string, DeliveryAutomationRuleDto>>
}

export interface PlatformDeliveryPolicyDto {
	readonly version: 1
	readonly revision: number
	readonly organization: string
	readonly rules: DeliveryAutomationRulesDto
	readonly updatedAt: number
	readonly updatedBy: string
}

export interface ProjectDeliveryPolicyDto {
	readonly version: 1
	readonly revision: number
	readonly appId: string
	/** Omitted restrictions inherit the platform rule; they never grant permission. */
	readonly restrictions: {
		readonly pullRequest?: DeliveryAutomationRuleDto
		readonly merge?: DeliveryAutomationRuleDto
		readonly deployments: Readonly<Record<string, DeliveryAutomationRuleDto>>
	}
	readonly updatedAt: number
	readonly updatedBy: string
}

export interface DeliveryPolicyRevisionDto {
	readonly platformRevision: number
	readonly projectRevision: number | null
}

export interface EffectiveDeliveryPolicyDto {
	readonly version: 1
	readonly appId: string
	readonly organization: string
	readonly revision: DeliveryPolicyRevisionDto
	readonly rules: DeliveryAutomationRulesDto
}

export interface SetPlatformDeliveryPolicyRequest {
	/** Null creates the first policy. Every update uses compare-and-set. */
	readonly expectedRevision: number | null
	readonly organization: string
	readonly rules: DeliveryAutomationRulesDto
}

export interface SetProjectDeliveryPolicyRequest {
	readonly appId: string
	readonly expectedRevision: number | null
	readonly expectedPlatformRevision: number
	readonly restrictions: ProjectDeliveryPolicyDto['restrictions']
}

export interface GetDeliveryPolicyRequest {
	readonly appId: string
}

export interface DeliveryPolicySnapshotDto {
	readonly platform: PlatformDeliveryPolicyDto
	readonly project: ProjectDeliveryPolicyDto | null
	readonly effective: EffectiveDeliveryPolicyDto
}

export function defaultDeliveryAutomationRules(): DeliveryAutomationRulesDto {
	return {
		pullRequest: { enabled: true, approvalRequired: false },
		merge: { enabled: false, approvalRequired: false },
		deployments: {},
	}
}

/** Boolean capabilities are reduced independently; approval requirements can only be added. */
export function resolveDeliveryPolicy(
	platform: PlatformDeliveryPolicyDto,
	appId: string,
	project: ProjectDeliveryPolicyDto | null = null,
): EffectiveDeliveryPolicyDto {
	if (project !== null && project.appId !== appId) throw new Error('project policy app mismatch')
	const restrict = (ceiling: DeliveryAutomationRuleDto, restriction?: DeliveryAutomationRuleDto): DeliveryAutomationRuleDto => ({
		enabled: ceiling.enabled && (restriction?.enabled ?? true),
		approvalRequired: ceiling.approvalRequired || (restriction?.approvalRequired ?? false),
	})
	const deployments: Record<string, DeliveryAutomationRuleDto> = {}
	for (const env of new Set([...Object.keys(platform.rules.deployments), ...Object.keys(project?.restrictions.deployments ?? {})])) {
		Object.defineProperty(deployments, env, {
			value: restrict(
				deliveryEnvironmentRule(platform.rules.deployments, env) ?? { enabled: false, approvalRequired: false },
				project === null ? undefined : deliveryEnvironmentRule(project.restrictions.deployments, env),
			),
			enumerable: true,
		})
	}
	return {
		version: 1,
		appId,
		organization: platform.organization,
		revision: { platformRevision: platform.revision, projectRevision: project?.revision ?? null },
		rules: {
			pullRequest: restrict(platform.rules.pullRequest, project?.restrictions.pullRequest),
			merge: restrict(platform.rules.merge, project?.restrictions.merge),
			deployments,
		},
	}
}

/** Reject a looser project edit; resolution still fails closed after a later platform tightening. */
export function assertProjectDeliveryRestrictions(
	platform: PlatformDeliveryPolicyDto,
	restrictions: ProjectDeliveryPolicyDto['restrictions'],
): void {
	const check = (ceiling: DeliveryAutomationRuleDto, restriction?: DeliveryAutomationRuleDto): void => {
		if (restriction === undefined) return
		if (restriction.enabled && !ceiling.enabled) throw new Error('project cannot enable automation beyond the platform ceiling')
		if (restriction.enabled && ceiling.approvalRequired && !restriction.approvalRequired) {
			throw new Error('project cannot remove platform approval requirements')
		}
	}
	check(platform.rules.pullRequest, restrictions.pullRequest)
	check(platform.rules.merge, restrictions.merge)
	for (const [env, restriction] of Object.entries(restrictions.deployments)) {
		check(deliveryEnvironmentRule(platform.rules.deployments, env) ?? { enabled: false, approvalRequired: false }, restriction)
	}
}

export function parsePlatformDeliveryPolicy(value: unknown): PlatformDeliveryPolicyDto {
	const data = deliveryObject(value, ['version', 'revision', 'organization', 'rules', 'updatedAt', 'updatedBy'])
	deliveryVersion(data)
	return {
		version: 1,
		revision: deliveryInteger(data, 'revision', 1),
		organization: deliveryOrganization(data, 'organization'),
		rules: parseDeliveryAutomationRules(Reflect.get(data, 'rules')),
		updatedAt: deliveryInteger(data, 'updatedAt'),
		updatedBy: deliveryString(data, 'updatedBy'),
	}
}

export function parseProjectDeliveryPolicy(value: unknown): ProjectDeliveryPolicyDto {
	const data = deliveryObject(value, ['version', 'revision', 'appId', 'restrictions', 'updatedAt', 'updatedBy'])
	deliveryVersion(data)
	return {
		version: 1,
		revision: deliveryInteger(data, 'revision', 1),
		appId: deliveryIdentifier(data, 'appId'),
		restrictions: parseDeliveryRestrictions(Reflect.get(data, 'restrictions')),
		updatedAt: deliveryInteger(data, 'updatedAt'),
		updatedBy: deliveryString(data, 'updatedBy'),
	}
}

export function parseSetPlatformDeliveryPolicyRequest(value: unknown): SetPlatformDeliveryPolicyRequest {
	const data = deliveryObject(value, ['expectedRevision', 'organization', 'rules'])
	return {
		expectedRevision: deliveryNullableRevision(data, 'expectedRevision'),
		organization: deliveryOrganization(data, 'organization'),
		rules: parseDeliveryAutomationRules(Reflect.get(data, 'rules')),
	}
}

export function parseSetProjectDeliveryPolicyRequest(value: unknown): SetProjectDeliveryPolicyRequest {
	const data = deliveryObject(value, ['appId', 'expectedRevision', 'expectedPlatformRevision', 'restrictions'])
	return {
		appId: deliveryIdentifier(data, 'appId'),
		expectedRevision: deliveryNullableRevision(data, 'expectedRevision'),
		expectedPlatformRevision: deliveryInteger(data, 'expectedPlatformRevision', 1),
		restrictions: parseDeliveryRestrictions(Reflect.get(data, 'restrictions')),
	}
}

export function parseDeliveryAutomationRules(value: unknown): DeliveryAutomationRulesDto {
	const data = deliveryObject(value, ['pullRequest', 'merge', 'deployments'])
	return {
		pullRequest: parseRule(Reflect.get(data, 'pullRequest')),
		merge: parseRule(Reflect.get(data, 'merge')),
		deployments: parseDeployments(Reflect.get(data, 'deployments')),
	}
}

function parseDeliveryRestrictions(value: unknown): ProjectDeliveryPolicyDto['restrictions'] {
	const data = deliveryObject(value, ['pullRequest', 'merge', 'deployments'])
	const pullRequest = Reflect.get(data, 'pullRequest')
	const merge = Reflect.get(data, 'merge')
	return {
		...(pullRequest === undefined ? {} : { pullRequest: parseRule(pullRequest) }),
		...(merge === undefined ? {} : { merge: parseRule(merge) }),
		deployments: parseDeployments(Reflect.get(data, 'deployments')),
	}
}

function parseRule(value: unknown): DeliveryAutomationRuleDto {
	const data = deliveryObject(value, ['enabled', 'approvalRequired'])
	const enabled: unknown = Reflect.get(data, 'enabled')
	const approvalRequired: unknown = Reflect.get(data, 'approvalRequired')
	if (typeof enabled !== 'boolean' || typeof approvalRequired !== 'boolean') throw new Error('invalid automation rule')
	return { enabled, approvalRequired }
}

function parseDeployments(value: unknown): Readonly<Record<string, DeliveryAutomationRuleDto>> {
	const data = deliveryObject(value)
	if (Object.keys(data).length > 100) throw new Error('too many deployment policy environments')
	const result: Record<string, DeliveryAutomationRuleDto> = {}
	for (const env of Object.keys(data).sort()) {
		if (!BUILDER_CONNECTION_IDENTIFIER.test(env) || ['__proto__', 'constructor', 'prototype'].includes(env)) {
			throw new Error('invalid deployment policy environment')
		}
		Object.defineProperty(result, env, { value: parseRule(Reflect.get(data, env)), enumerable: true })
	}
	return result
}

export function parseDeliveryPolicyRevision(value: unknown): DeliveryPolicyRevisionDto {
	const data = deliveryObject(value, ['platformRevision', 'projectRevision'])
	return {
		platformRevision: deliveryInteger(data, 'platformRevision', 1),
		projectRevision: deliveryNullableRevision(data, 'projectRevision'),
	}
}

export function parseGetDeliveryPolicyRequest(value: unknown): GetDeliveryPolicyRequest {
	const data = deliveryObject(value, ['appId'])
	return { appId: deliveryIdentifier(data, 'appId') }
}

export function deliveryEnvironmentRule(
	rules: Readonly<Record<string, DeliveryAutomationRuleDto>>,
	env: string,
): DeliveryAutomationRuleDto | undefined {
	return Object.hasOwn(rules, env) ? rules[env] : undefined
}

function deliveryNullableRevision(value: object, key: string): number | null {
	return Reflect.get(value, key) === null ? null : deliveryInteger(value, key, 1)
}

export function deliveryObject(value: unknown, keys?: readonly string[]): object {
	if (
		typeof value !== 'object' || value === null || Array.isArray(value)
		|| (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
		|| (keys !== undefined && Object.keys(value).some((key) => !keys.includes(key)))
	) throw new Error('invalid delivery object')
	return value
}

export function deliveryString(value: object, key: string, maxLength = 128): string {
	const result: unknown = Reflect.get(value, key)
	if (typeof result !== 'string' || result.length === 0 || result.length > maxLength) {
		throw new Error(`invalid delivery ${key}`)
	}
	for (const character of result) {
		const code = character.charCodeAt(0)
		if (code < 32 || code === 127) throw new Error(`invalid delivery ${key}`)
	}
	return result
}

export function deliveryIdentifier(value: object, key: string): string {
	const result = deliveryString(value, key)
	if (!BUILDER_CONNECTION_IDENTIFIER.test(result)) throw new Error(`invalid delivery ${key}`)
	return result
}

export function deliveryOrganization(value: object, key: string): string {
	const result = deliveryString(value, key, 39)
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(result)) throw new Error(`invalid delivery ${key}`)
	return result.toLowerCase()
}

export function deliveryInteger(value: object, key: string, minimum = 0): number {
	const result: unknown = Reflect.get(value, key)
	if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < minimum) throw new Error(`invalid delivery ${key}`)
	return result
}

export function deliveryVersion(value: object): void {
	if (Reflect.get(value, 'version') !== 1) throw new Error('unsupported delivery version')
}
