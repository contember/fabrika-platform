import {
	type AppSchema,
	BUILTIN_ROLE_KEYS,
	declaredActions,
	dimensionValuesProblem,
	displayNameProblem,
	isActionAllowed,
	isCanonicalPath,
	isOwnWorkloadName,
	isReservedScopeType,
	LOCALES,
	mailTemplateFormProblems,
	type MessageKind,
	relationOnlyActions,
	terminalIdentifyProblem,
	WORKLOAD_NAME,
} from '@fabrika/auth-core'
import { z } from 'zod'

/** Quote an untrusted fragment for an error message a run log may carry. */
const quote = (value: string): string => `\`${value.slice(0, 80)}\``

// `record[key] = …` would reach the prototype setter, so `__proto__` is refused rather than assigned.
const keySchema = z.string().min(1).refine((key) => key !== '__proto__')

const scopeSchema = z.object({
	type: z.string().min(1).refine((type) => !isReservedScopeType(type), 'a scope type never starts with ~ (IAM reserves it)'),
	label: z.string().min(1).optional(),
	in: z.string().min(1).optional(),
	creator: z.string().min(1).optional(),
	members: z.object({ manage: z.string().min(1), list: z.string().min(1) }).optional(),
	directory: z.literal('labels').optional(),
	lookups: z.array(z.string().min(1)).optional(),
	values: z.array(z.object({ value: z.string(), label: z.string().optional() }).strict()).superRefine((values, ctx) => {
		const problem = dimensionValuesProblem(values)
		if (problem !== null) ctx.addIssue({ code: 'custom', message: `the scope ${problem}` })
	}).optional(),
	valueSource: z.object({
		endpoint: z.string().min(1),
		path: z.string().startsWith('/').refine(isCanonicalPath, { message: 'is not a canonical path' }),
		action: z.string().min(1),
	}).strict().optional(),
})
const actionSchema = z.object({ action: z.string().min(1), description: z.string().min(1).optional() })
const consentActionSchema = actionSchema.extend({ held: z.literal('relation').optional() })
const roleSchema = z.object({
	name: z.string().min(1),
	description: z.string().min(1).optional(),
	permissions: z.array(z.string().min(1)),
	member: z.object({ scope: z.string().min(1), assignableBy: z.array(z.string().min(1)).optional() }).optional(),
	external: z.literal(true).optional(),
	via: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).optional(),
})
/** A link lives at most a year; the mount's `maxDays` is the bound a contract states below that. */
const MAX_LINK_DAYS = 365
const linkSchema = z.object({
	dimension: z.string().min(1),
	grants: z.array(z.string().min(1)).min(1),
	issuedBy: z.string().min(1),
	maxDays: z.number().int().min(1).max(MAX_LINK_DAYS),
})
const delegationSchema = z.object({
	action: z.string().min(1),
	dimension: z.string().min(1),
	purpose: z.enum(['members', 'creates']),
})

/**
 * A job or webhook name of a contract; a public procedure is named by its endpoint id, an `app` workload by the
 * consuming application's id.
 */
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const workloadSchema = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('job'),
		name: z.string().regex(WORKLOAD_NAME),
		actions: z.array(z.string().min(1)),
		issues: z.string().min(1).optional(),
		finishesSignOuts: z.literal(true).optional(),
		memberChanges: z.literal(true).optional(),
	}),
	z.object({ kind: z.literal('webhook'), name: z.string().regex(WORKLOAD_NAME), actions: z.array(z.string().min(1)) }),
	z.object({
		kind: z.literal('public'),
		name: z.string().refine((name) => isOwnWorkloadName('public', name), 'a public procedure is named by its endpoint id'),
		actions: z.array(z.string().min(1)).min(1),
	}),
	z.object({ kind: z.literal('app'), name: z.string().regex(APP_ID), actions: z.array(z.string().min(1)) }),
])

type Issue = { path: (string | number)[]; message: string }

/** The names of the declared actions, by how a person holds them. */
function heldNames(schema: z.infer<typeof appSchemaShape>): { ordinary: string[]; relationOnly: string[] } {
	const ordinary = declaredActions(schema).filter(({ held }) => held === undefined).map(({ action }) => action)
	return { ordinary, relationOnly: relationOnlyActions(schema) }
}

/** The membership and link declarations IAM acts on. Every name must resolve inside the same body. */
function membershipIssues(schema: z.infer<typeof appSchemaShape>): Issue[] {
	const issues: Issue[] = []
	const { ordinary, relationOnly } = heldNames(schema)
	const catalog = new Set(ordinary)
	const dimensions = new Map(schema.scopes.map((scope) => [scope.type, scope]))
	const exactAction = (path: (string | number)[], action: string): void => {
		if (relationOnly.includes(action)) {
			issues.push({ path, message: `${quote(action)} is held through a relation only, and this names it directly` })
		} else if (!catalog.has(action)) issues.push({ path, message: `${quote(action)} is not an exact action of the catalog` })
	}
	const named = new Set(schema.actions.map(({ action }) => action))
	const marked = [
		{ list: 'relationActions', actions: schema.relationActions ?? [], mark: 'held through a relation only' },
		{ list: 'consentActions', actions: schema.consentActions ?? [], mark: 'an agent holds only by name' },
	]
	for (const { list, actions, mark } of marked) {
		for (const [index, { action }] of actions.entries()) {
			const path = [list, index, 'action']
			if (schema.contract !== true) issues.push({ path, message: `only a contract application declares actions ${mark}` })
			if (action.includes('*')) issues.push({ path, message: `an action ${mark} is exact, not ${quote(action)}` })
			if (named.has(action)) issues.push({ path, message: `action ${quote(action)} is declared twice` })
			named.add(action)
		}
	}
	const membershipRoleOf = (key: string, dimension: string): boolean => {
		const role = Object.hasOwn(schema.roles, key) ? schema.roles[key] : undefined
		return role?.member?.scope === dimension
	}
	// IAM counts an application-wide role (no `member`) held globally as an assigner in every value (ADR-0022 rule 6).
	const assignerOf = (key: string, dimension: string): boolean => {
		const role = Object.hasOwn(schema.roles, key) ? schema.roles[key] : undefined
		return role !== undefined && !BUILTIN_ROLE_KEYS.includes(key) && (role.member === undefined || role.member.scope === dimension)
	}

	for (const [index, scope] of schema.scopes.entries()) {
		if (scope.in !== undefined && (scope.in === scope.type || !dimensions.has(scope.in))) {
			issues.push({ path: ['scopes', index, 'in'], message: `scope ${quote(scope.type)} is in an undeclared scope: ${quote(scope.in)}` })
		}
		if (scope.creator !== undefined && !membershipRoleOf(scope.creator, scope.type)) {
			issues.push({
				path: ['scopes', index, 'creator'],
				message: `the creator of scope ${quote(scope.type)} must be a membership role of that scope: ${quote(scope.creator)}`,
			})
		}
		if (scope.members !== undefined) {
			exactAction(['scopes', index, 'members', 'manage'], scope.members.manage)
			exactAction(['scopes', index, 'members', 'list'], scope.members.list)
		}
		if (scope.lookups !== undefined && scope.members === undefined) {
			issues.push({ path: ['scopes', index, 'lookups'], message: `scope ${quote(scope.type)} declares lookups without members` })
		}
		for (const [lookup, action] of (scope.lookups ?? []).entries()) {
			exactAction(['scopes', index, 'lookups', lookup], action)
		}
	}
	if (schema.members !== undefined) {
		exactAction(['members', 'manage'], schema.members.manage)
		exactAction(['members', 'list'], schema.members.list)
		if (schema.members.signOut !== undefined) {
			exactAction(['members', 'signOut'], schema.members.signOut)
			if (!(schema.workloads ?? []).some((workload) => workload.kind === 'job' && workload.finishesSignOuts === true)) {
				issues.push({ path: ['members', 'signOut'], message: 'the application signs its members out and declares no job that finishes a sign-out' })
			}
		}
	}
	if (schema.directory !== undefined && schema.members === undefined) {
		issues.push({ path: ['directory'], message: 'the application declares a directory without members' })
	}
	for (const scope of schema.scopes) {
		const seen = new Set<string>([scope.type])
		for (let next = scope.in; next !== undefined; next = dimensions.get(next)?.in) {
			if (seen.has(next)) {
				issues.push({ path: ['scopes'], message: `scope ${quote(scope.type)} contains itself` })
				break
			}
			seen.add(next)
		}
	}
	for (const [key, role] of Object.entries(schema.roles)) {
		if (BUILTIN_ROLE_KEYS.includes(key) && (role.member !== undefined || schema.contract === true)) {
			issues.push({
				path: ['roles', key, 'name'],
				message: `role ${quote(key)} is a built-in IAM role; a membership role or a contract application role needs another key`,
			})
		}
		if (role.external === true && role.member === undefined) {
			issues.push({ path: ['roles', key, 'external'], message: `role ${quote(key)} is declared external and is not a membership role` })
		}
		for (const [index, assigner] of (role.member?.assignableBy ?? []).entries()) {
			if (role.member !== undefined && !assignerOf(assigner, role.member.scope)) {
				issues.push({
					path: ['roles', key, 'member', 'assignableBy', index],
					message: `role ${quote(key)} is assignable only by a membership role of its scope or an application-wide role, not ${quote(assigner)}`,
				})
			}
		}
	}
	for (const [mount, link] of Object.entries(schema.links ?? {})) {
		if (!dimensions.has(link.dimension)) {
			issues.push({ path: ['links', mount, 'dimension'], message: `link mount ${quote(mount)} names an undeclared scope: ${quote(link.dimension)}` })
		}
		for (const [index, grant] of link.grants.entries()) exactAction(['links', mount, 'grants', index], grant)
		exactAction(['links', mount, 'issuedBy'], link.issuedBy)
	}
	const workloads = new Set<string>()
	let hearing: string | null = null
	for (const [index, workload] of (schema.workloads ?? []).entries()) {
		if (schema.contract !== true) {
			issues.push({ path: ['workloads', index, 'kind'], message: 'only a contract application declares workloads' })
		}
		const key = `${workload.kind}:${workload.name}`
		if (workloads.has(key)) issues.push({ path: ['workloads', index, 'name'], message: `workload ${quote(key)} is declared twice` })
		workloads.add(key)
		for (const [position, action] of workload.actions.entries()) {
			// A job runs without a person, so it alone holds such an action by itself.
			if (workload.kind === 'job' && relationOnly.includes(action)) continue
			exactAction(['workloads', index, 'actions', position], action)
		}
		if (workload.kind === 'job' && workload.memberChanges === true) {
			if (hearing !== null) {
				issues.push({
					path: ['workloads', index, 'memberChanges'],
					message: `one job hears of access changes: ${quote(hearing)} and ${quote(workload.name)} both declare memberChanges`,
				})
			}
			hearing ??= workload.name
		}
		if (workload.kind === 'job' && workload.issues !== undefined) {
			const link = Object.hasOwn(schema.links ?? {}, workload.issues) ? schema.links?.[workload.issues] : undefined
			if (link === undefined) {
				issues.push({
					path: ['workloads', index, 'issues'],
					message: `job ${quote(workload.name)} issues an undeclared link mount: ${quote(workload.issues)}`,
				})
			} else if (![link.issuedBy, ...link.grants].every((action) => workload.actions.includes(action))) {
				issues.push({
					path: ['workloads', index, 'issues'],
					message: `job ${quote(workload.name)} issues links of ${quote(workload.issues)} without holding its issuedBy and every grant`,
				})
			}
		}
	}
	// A role change would otherwise widen what anyone may reach through a public procedure, unseen by its approval.
	const granted = new Set(Object.values(schema.roles).flatMap((role) => role.permissions))
	for (const [index, workload] of (schema.workloads ?? []).entries()) {
		if (workload.kind !== 'public') continue
		for (const [position, action] of workload.actions.entries()) {
			if (granted.has(action)) {
				issues.push({
					path: ['workloads', index, 'actions', position],
					message: `public procedure ${quote(workload.name)} holds ${quote(action)}, which a role grants; a public action is held by no role`,
				})
			}
		}
	}
	for (const [endpoint, delegation] of Object.entries(schema.delegations ?? {})) {
		const dimension = dimensions.get(delegation.dimension)
		exactAction(['delegations', endpoint, 'action'], delegation.action)
		if (dimension === undefined) {
			issues.push({
				path: ['delegations', endpoint, 'dimension'],
				message: `endpoint ${quote(endpoint)} names an undeclared scope: ${quote(delegation.dimension)}`,
			})
		} else if (delegation.purpose === 'members' && dimension.members?.manage !== delegation.action) {
			issues.push({
				path: ['delegations', endpoint, 'action'],
				message: `endpoint ${quote(endpoint)} manages members only with the members.manage action of ${quote(delegation.dimension)}`,
			})
		} else if (delegation.purpose === 'creates' && (dimension.creator === undefined || dimension.in !== undefined)) {
			issues.push({
				path: ['delegations', endpoint, 'dimension'],
				message: `endpoint ${quote(endpoint)} creates ${quote(delegation.dimension)}, which needs a creator role and no containing scope`,
			})
		}
	}
	return issues
}

const appSchemaShape = z.object({
	scopes: z.array(scopeSchema),
	actions: z.array(actionSchema),
	roles: z.record(keySchema, roleSchema),
	contract: z.boolean().optional(),
	links: z.record(keySchema, linkSchema).optional(),
	delegations: z.record(keySchema, delegationSchema).optional(),
	workloads: z.array(workloadSchema).optional(),
	relationActions: z.array(actionSchema).optional(),
	consentActions: z.array(consentActionSchema).optional(),
	locale: z.enum(LOCALES).optional(),
	displayName: z.string().superRefine((value, ctx) => {
		const problem = displayNameProblem(value)
		if (problem !== null) ctx.addIssue({ code: 'custom', message: `the display name ${problem}` })
	}).optional(),
	mail: z.object({
		invitation: mailLocales('invitation'),
		enrollment: mailLocales('enrollment'),
		reset: mailLocales('reset'),
		signIn: mailLocales('signIn'),
	}).strict().partial()
		.optional(),
	members: z.object({ manage: z.string().min(1), list: z.string().min(1), signOut: z.string().min(1).optional() }).optional(),
	directory: z.literal('labels').optional(),
	terminal: z.object({
		identify: z.string().superRefine((value, ctx) => {
			const problem = terminalIdentifyProblem(value)
			if (problem !== null) ctx.addIssue({ code: 'custom', message: `the terminal's identification path ${problem}` })
		}),
	}).strict().optional(),
	agentCallers: z.boolean().optional(),
})

/** One message's templates by language, each held to its form; IAM words the message itself for one it does not send. */
function mailLocales(kind: MessageKind) {
	const template = z.object({ subject: z.string(), text: z.string(), html: z.string().optional() }).strict()
	return z.record(z.enum(LOCALES), template).superRefine((templates, ctx) => {
		for (const [locale, value] of Object.entries(templates)) {
			for (const problem of mailTemplateFormProblems(kind, value)) {
				ctx.addIssue({ code: 'custom', path: [locale], message: `mail.${kind}.${locale}: ${problem}` })
			}
		}
	})
}

/**
 * An app's authz vocabulary, as an app declares it and IAM reconciles it. Every role permission must
 * name an action the same body declares — IAM's own rule, checked wherever the vocabulary is read. A
 * contract application's roles list exact actions, and a membership role names a declared scope. The
 * membership and link declarations name only scopes, roles and exact actions of the same body. An action held through a
 * relation only (`relationActions`, ADR-0103) is named by a role's `via` and by a job, and nowhere else. One an agent's
 * grant must name (`consentActions`, ADR-0109) is named as its `held` says.
 */
export const appSchemaSchema = appSchemaShape.superRefine((schema, ctx) => {
	const { ordinary: catalog, relationOnly } = heldNames(schema)
	const scopes = schema.scopes.map((scope) => scope.type)
	for (const [key, role] of Object.entries(schema.roles)) {
		for (const [index, pattern] of role.permissions.entries()) {
			if (relationOnly.includes(pattern)) {
				ctx.addIssue({
					code: 'custom',
					path: ['roles', key, 'permissions', index],
					message: `role ${quote(key)} grants ${quote(pattern)}, which is held through a relation only; name it under via`,
				})
			} else if (!isActionAllowed(pattern, catalog)) {
				ctx.addIssue({
					code: 'custom',
					path: ['roles', key, 'permissions', index],
					message: `role ${quote(key)} references unknown action: ${quote(pattern)}`,
				})
			} else if (schema.contract === true && pattern.includes('*')) {
				ctx.addIssue({
					code: 'custom',
					path: ['roles', key, 'permissions', index],
					message: `role ${quote(key)} of a contract application lists the wildcard ${quote(pattern)}; list exact actions`,
				})
			}
		}
		for (const [relation, actions] of Object.entries(role.via ?? {})) {
			if (role.external === true) {
				ctx.addIssue({
					code: 'custom',
					path: ['roles', key, 'via'],
					message: `role ${quote(key)} holds actions via a relation and is an external role`,
				})
			}
			if (relation.includes(':')) {
				// A grant at a value carries `~relin` `<relation>:<dimension>:<value>`, which a ':' in the name would misread.
				ctx.addIssue({
					code: 'custom',
					path: ['roles', key, 'via', relation],
					message: `role ${quote(key)} holds actions via ${quote(relation)}, a relation name with ':'`,
				})
			}
			for (const [index, action] of actions.entries()) {
				if (!catalog.includes(action) && !relationOnly.includes(action)) {
					ctx.addIssue({
						code: 'custom',
						path: ['roles', key, 'via', relation, index],
						message: `role ${quote(key)} holds an unknown action via ${quote(relation)}: ${quote(action)}`,
					})
				}
			}
		}
		if (role.member !== undefined && !scopes.includes(role.member.scope)) {
			ctx.addIssue({
				code: 'custom',
				path: ['roles', key, 'member', 'scope'],
				message: `membership role ${quote(key)} names an undeclared scope: ${quote(role.member.scope)}`,
			})
		}
	}
	for (const [index, scope] of schema.scopes.entries()) {
		const sourceAction = scope.valueSource?.action
		if (sourceAction !== undefined && (sourceAction.includes('*') || !catalog.includes(sourceAction))) {
			ctx.addIssue({
				code: 'custom',
				path: ['scopes', index, 'valueSource', 'action'],
				message: `scope ${quote(scope.type)} names a value source of ${quote(sourceAction)}, which is not an exact action of the catalog`,
			})
		}
		// The key IAM issues for the call carries this action; the members' action would carry a membership delegation.
		if (sourceAction !== undefined && sourceAction === scope.members?.manage) {
			ctx.addIssue({
				code: 'custom',
				path: ['scopes', index, 'valueSource', 'action'],
				message: `scope ${quote(scope.type)} names a value source of ${quote(sourceAction)}, which manages its members`,
			})
		}
	}
	for (const issue of membershipIssues(schema)) {
		ctx.addIssue({ code: 'custom', ...issue })
	}
}) satisfies z.ZodType<AppSchema, z.ZodTypeDef, unknown>
