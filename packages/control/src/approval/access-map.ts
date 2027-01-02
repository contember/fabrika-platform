import {
	type AccessForm,
	type CapabilityAccessForm,
	type ContractArtifact,
	type EndpointRow,
	type FileCollectionArtifact,
	matchAction,
	type RoleDef,
	tableActions,
	type TablePolicyArtifact,
} from '@fabrika/auth-core'
import type { AccessMapActionDto, AccessMapDto, AccessMapEndpointDto, AccessMapRoleDto, GivenOnRoleDto } from '@fabrika/control-contract'
import { type AccessSnapshot, compareText } from './snapshot'

/** A snapshot's access by role: what each role holds, and what each of those actions reaches. Empty without a contract. */
export function snapshotAccessMap(snapshot: AccessSnapshot): AccessMapDto {
	const contract = snapshot.contract
	return contract === null ? { roles: [], actions: [], memberEndpoints: [] } : accessMap(contract)
}

type GivingRole = Pick<RoleDef, 'permissions' | 'via' | 'member'>

/** What decides whom a holder of some access may give which role, of a contract or of the schema IAM holds. */
export interface Giving {
	readonly roles: ReadonlyMap<string, GivingRole>
	/** The action whose holder gives the application's people its application-wide roles; null where none does. */
	readonly manage: string | null
	readonly relationOnly: readonly string[]
	/** The actions that create a value of a dimension, each with the role its creator gets there. */
	readonly creates: readonly { readonly action: string; readonly role: string }[]
}

/** Access somebody holds: what it permits, and the role it is of, null for actions named one by one. */
export interface Giver {
	readonly role: string | null
	readonly permissions: readonly string[]
	/** Whether it counts application-wide, not in one place only. */
	readonly global: boolean
}

export type Gives = Pick<AccessMapRoleDto, 'mayGive' | 'mayCreate' | 'managesPeople'>

export function givingOf(contract: ContractArtifact): Giving {
	return {
		roles: new Map(
			Object.entries(contract.roles).map(([role, { grants, via, member }]): [string, GivingRole] => [role, {
				permissions: [...grants],
				via: Object.fromEntries(Object.entries(via ?? {}).map(([relation, actions]) => [relation, [...actions]])),
				...(member === null ? {} : { member: { scope: member.scope, assignableBy: [...member.assignableBy] } }),
			}]),
		),
		manage: contract.members?.manage ?? null,
		relationOnly: contract.relationActions ?? [],
		creates: contract.endpoints.flatMap(({ requirement }) => {
			if (requirement?.kind !== 'action' || requirement.access.form !== 'creates') return []
			const role = contract.dimensions[requirement.access.dimension]?.creator ?? null
			return role === null ? [] : [{ action: requirement.action, role }]
		}),
	}
}

const giverOf = (role: string, { permissions, member }: GivingRole): Giver => ({ role, permissions, global: member === undefined })

/**
 * The roles somebody may give others by this access alone, and those that whoever gets one may give in turn, as IAM
 * decides it (`roleAuthorityProblem`, `grantableRoles`, `createScope`). A membership role counts once its `assignableBy`
 * names the giver, though IAM also asks for its actions: another role of the person's may hold them.
 */
export function givesOf({ roles, manage, relationOnly, creates }: Giving, giver: Giver): Gives {
	const may = (from: Giver, action: string): boolean => from.permissions.some((held) => matchAction(held, action))
	const manages = (from: Giver): boolean => manage !== null && from.global && may(from, manage)
	const givenBy = (from: Giver): string[] =>
		[...roles].filter(([, { member, permissions, via }]) =>
			member !== undefined
				? from.role !== null && member.assignableBy?.includes(from.role) === true
				: manages(from) && [...permissions, ...Object.values(via ?? {}).flat()].every((action) => relationOnly.includes(action) || may(from, action))
		).map(([role]) => role)
	const giversOf = (keys: Iterable<string>): Giver[] =>
		[...keys].flatMap((key) => {
			const role = roles.get(key)
			return role === undefined ? [] : [giverOf(key, role)]
		})
	const closed = (first: Iterable<string>): Set<string> => {
		const reached = new Set(first)
		for (const role of reached) for (const from of giversOf([role])) for (const next of givenBy(from)) reached.add(next)
		return reached
	}
	const given = closed(givenBy(giver))
	// Who creates a place holds its creator's role there, and gives others what that role assigns.
	const creating = [giver, ...giversOf(given)].filter(({ global }) => global)
	const creators = new Set(creates.filter(({ action }) => creating.some((from) => may(from, action))).map(({ role }) => role))
	const created = closed(giversOf(creators).flatMap(givenBy))
	const described = (role: string, inCreated: boolean): GivenOnRoleDto => {
		const { permissions = [], via, member } = roles.get(role) ?? {}
		const through = Object.entries(via ?? {}).flatMap(([relation, actions]) => actions.map((action) => `${action} through ${relation}`))
		return {
			role,
			scope: member?.scope ?? null,
			...(inCreated ? { created: true } : {}),
			may: [...permissions, ...through].sort(compareText),
		}
	}
	const mayGive = [...new Set([...given, ...created])].sort(compareText).map((role) => described(role, !given.has(role)))
	const mayCreate = [...creators].sort(compareText).map((role) => described(role, true))
	return {
		...(mayGive.length === 0 ? {} : { mayGive }),
		...(mayCreate.length === 0 ? {} : { mayCreate }),
		...(manages(giver) ? { managesPeople: true } : {}),
	}
}

/** What the role `key` lets its holder give; nothing for one that is not there. */
export function roleGives(giving: Giving, key: string): Gives {
	const role = giving.roles.get(key)
	return role === undefined ? {} : givesOf(giving, giverOf(key, role))
}

export function accessMap(contract: ContractArtifact): AccessMapDto {
	const giving = givingOf(contract)
	const roles = Object.entries(contract.roles)
		.sort(([left], [right]) => compareText(left, right))
		.map(([role, artifact]): AccessMapRoleDto => ({
			role,
			scope: artifact.member?.scope ?? null,
			assignableBy: [...(artifact.member?.assignableBy ?? [])].sort(compareText),
			creatorOf: Object.entries(contract.dimensions)
				.filter(([, dimension]) => dimension.creator === role)
				.map(([dimension]) => dimension)
				.sort(compareText),
			external: artifact.external === true,
			...roleGives(giving, role),
			actions: [...artifact.grants].sort(compareText),
			via: Object.entries(artifact.via ?? {})
				.sort(([left], [right]) => compareText(left, right))
				.flatMap(([relation, actions]) => {
					const declared = contract.relations?.[relation]
					return declared === undefined ? [] : [{
						relation,
						dimension: declared.dimension,
						actions: [...actions].sort(compareText),
						conferredBy: conferredBy(contract, relation),
					}]
				}),
		}))
	const held = new Set(roles.flatMap((role) => [...role.actions, ...role.via.flatMap((via) => via.actions)]))
	const relationsOf = (action: string): ReadonlySet<string> =>
		new Set(roles.flatMap((role) => role.via.filter((via) => via.actions.includes(action)).map((via) => via.relation)))
	const actions = [...held].sort(compareText).map((action): AccessMapActionDto => ({
		action,
		description: contract.actions[action] ?? '',
		...(contract.relationActions?.includes(action) === true ? { held: 'relation' as const } : {}),
		...(contract.consentActions?.includes(action) === true ? { consent: 'explicit' as const } : {}),
		endpoints: byPath(contract.endpoints.flatMap((row) => requiredAccess(row, action))),
		members: memberReach(contract, action),
		links: Object.entries(contract.mounts)
			.sort(([left], [right]) => compareText(left, right))
			.flatMap(([mount, artifact]) =>
				artifact.kind === 'link' && artifact.issuedBy === action
					? [`issue share links of ${mount} to a ${artifact.dimension}, which grant ${artifact.grants.join(', ')}`]
					: []
			),
		tables: Object.entries(contract.tables)
			.sort(([left], [right]) => compareText(left, right))
			.flatMap(([table, policy]) => {
				const operations = tableOperations(policy, action)
				const also = otherReach(policy, action, relationsOf(action), operations.length > 0)
				return operations.length === 0 && also.length === 0 ? [] : [{ table, lies: whereRowsLie(policy), operations, also }]
			}),
		files: Object.entries(contract.files)
			.sort(([left], [right]) => compareText(left, right))
			.flatMap(([name, files]) => fileReach(name, files, action)),
	}))
	const memberEndpoints = byPath(
		contract.endpoints.flatMap((row) => {
			const callers = roleCallers(row)
			return row.requirement?.kind === 'member' && callers.length > 0
				? [reached(row, 'any member', callers)]
				: []
		}),
	)
	const roleWords = Object.fromEntries(
		Object.entries(contract.roles).flatMap(([role, { label, description }]) =>
			label === undefined && description === undefined
				? []
				: [[role, { ...(label === undefined ? {} : { label }), ...(description === undefined ? {} : { description }) }]]
		),
	)
	return {
		roles,
		actions,
		memberEndpoints,
		...(Object.keys(roleWords).length === 0 ? {} : { roleWords }),
		...(contract.database === 'owned' ? { ownsDatabase: true } : {}),
	}
}

function byPath(endpoints: AccessMapEndpointDto[]): AccessMapEndpointDto[] {
	return endpoints.sort((left, right) => compareText(left.path, right.path) || compareText(left.method, right.method))
}

/**
 * The callers of `row` that hold roles: a person, a person's agent (with the person's roles, ADR-0090) and a script's key.
 * A share link and another application hold none.
 */
function roleCallers(row: EndpointRow): string[] {
	return row.callers.filter((caller) => caller === 'human' || caller === 'agent' || caller === 'machine')
}

/** The tables whose rows confer `relation`, and who writes such a row. */
function conferredBy(contract: ContractArtifact, relation: string): string[] {
	return Object.entries(contract.tables)
		.sort(([left], [right]) => compareText(left, right))
		.flatMap(([table, policy]) => {
			const confers = policy.confers?.[relation]
			if (confers === undefined) return []
			const assign = confers.assign === null
				? 'no handler inserts one'
				: `an insert delegates it${confers.assign.maxDays === null ? '' : ` for at most ${confers.assign.maxDays} days`}${
					confers.assign.self ? ', to its writer too' : ''
				}`
			return [`a row of ${table} naming ${confers.principal} at ${confers.node}; ${assign}`]
		})
}

/** What `action` does to people: the members of a dimension's values it manages or lists, or the application's own. */
function memberReach(contract: ContractArtifact, action: string): string[] {
	const dimensions = Object.entries(contract.dimensions).sort(([left], [right]) => compareText(left, right))
	return [
		...(contract.members?.manage === action ? ["manage the application's members"] : []),
		...(contract.members?.list === action ? ["list the application's members"] : []),
		...(contract.members?.signOut === action ? ["sign the application's members out of the installation"] : []),
		...dimensions.flatMap(([dimension, artifact]) => [
			...(artifact.members?.manage === action ? [`manage the members of each ${dimension}`] : []),
			...(artifact.members?.list === action ? [`list the members of each ${dimension}`] : []),
		]),
	]
}

/** Each capability of `row` that names `action`, with where it is held and every other capability the row also needs. */
function requiredAccess(row: EndpointRow, action: string): AccessMapEndpointDto[] {
	const requirement = row.requirement
	const callers = roleCallers(row)
	if (requirement === null || requirement.kind === 'member' || callers.length === 0) return []
	if (requirement.kind === 'anyOf') {
		// Any one listed action admits the caller, application-wide; the others stand in for it, none is needed beside it.
		if (!requirement.actions.includes(action)) return []
		const others = requirement.actions.filter((other) => other !== action)
		return [reached(row, `app-wide, or with ${others.join(' or ')} instead`, callers)]
	}
	const capabilities = requirement.kind === 'action' ? [requirement] : Object.values(requirement.capabilities)
	const phrases = capabilities.flatMap((capability, index) => {
		if (capability.action !== action) return []
		const others = capabilities.filter((_, other) => other !== index).map((other) => `${other.action} ${accessPhrase(other.access)}`)
		return [`${accessPhrase(capability.access)}${others.length === 0 ? '' : `, with also ${others.join(', ')}`}`]
	})
	return [...new Set(phrases)].map((access) => reached(row, access, callers))
}

function reached(row: EndpointRow, access: string, callers: string[]): AccessMapEndpointDto {
	return { id: row.id, method: row.method, path: row.path, access, callers, ...(row.session === undefined ? {} : { session: row.session }) }
}

function accessPhrase(access: AccessForm | CapabilityAccessForm): string {
	return access.form === 'app' ? 'app-wide' : `${access.form} ${access.dimension}`
}

/** What `action` does in the table: its operations, the app-wide reads, and each column it alone reads or writes. */
function tableOperations(policy: TablePolicyArtifact, action: string): string[] {
	const { actions } = policy
	const named = (artifact: TablePolicyArtifact['actions']['read'] | null): boolean => tableActions(artifact).includes(action)
	const columns = Object.entries(policy.columns).sort(([left], [right]) => compareText(left, right))
	return [
		...(named(actions.read) ? ['read'] : []),
		...(named(actions.insert) ? ['insert'] : []),
		...(named(actions.update) ? ['update'] : []),
		...(named(actions.delete) ? ['delete'] : []),
		...(actions.appRead?.includes(action) === true ? ['read every row'] : []),
		...(actions.appCount?.includes(action) === true ? ['count every row'] : []),
		...columns.flatMap(([column, own]) => [
			...(tableActions(own.read ?? null).includes(action) ? [`read ${column}`] : []),
			...(tableActions(own.write ?? null).includes(action) ? [`write ${column}`] : []),
		]),
	]
}

/**
 * The table's other terms for `action`: the paths and reveals through which a grant reaches rows outside its own scope,
 * the access views and the conditions that decide which rows a grant or a relation reaches, in `diff.ts`'s words.
 */
function otherReach(policy: TablePolicyArtifact, action: string, relations: ReadonlySet<string>, operates: boolean): string[] {
	const reads = tableActions(policy.actions.read).includes(action)
	const sorted = <T>(record: Readonly<Record<string, T>> | undefined): [string, T][] =>
		Object.entries(record ?? {}).sort(([left], [right]) => compareText(left, right))
	return [
		...sorted(policy.readThrough).flatMap(([dimension, column]) =>
			reads ? [`a read over a ${dimension} also reaches the rows its ${column} names`] : []
		),
		...sorted(policy.writeThrough).flatMap(([dimension, actions]) => {
			const column = policy.readThrough?.[dimension]
			return actions.includes(action)
				? [
					`held on a row by a grant at the ${dimension} its ${column ?? 'path'} names, writes included; whoever inserts ${
						column ?? 'the path'
					} must hold it there`,
				]
				: []
		}),
		...sorted(policy.memberReveals).flatMap(([dimension, reveal]) => {
			const column = policy.readThrough?.[dimension]
			const where = column === undefined ? `its ${dimension}` : `the ${dimension} its ${column} names`
			return reveal.actions.includes(action) ? [`a row reveals its ${reveal.to} to a holder of it at ${where}`] : []
		}),
		...sorted(policy.reveals).flatMap(([relation, reveal]) =>
			reveal.actions.includes(action) ? [`a row relation ${relation} reaches reveals its ${reveal.to} for it`] : []
		),
		...sorted(policy.access).flatMap(([relation, view]) =>
			relations.has(relation) ? [`through relation ${relation}, the rows view ${view.view} lists: its SQL decides`] : []
		),
		...(operates && policy.when?.[action] !== undefined ? ['only a row its condition holds'] : []),
		...sorted(policy.relationWhen).flatMap(([relation, conditions]) =>
			relations.has(relation) && conditions[action] !== undefined ? [`through relation ${relation}, only a row its condition holds`] : []
		),
	]
}

/** What `action` does to a file collection's stored files, and whether share links to their owner reach them. */
function fileReach(name: string, files: FileCollectionArtifact, action: string): string[] {
	const operations = [
		...(files.read === action ? ['read'] : []),
		...(files.write === action ? ['upload'] : []),
		...(files.delete === action ? ['delete'] : []),
	]
	if (operations.length === 0) return []
	const links = files.link === false || files.read !== action
		? ''
		: files.link === true
		? '; share links to a row reach them too'
		: `; share links of ${files.link.join(', ')} reach them too`
	return [`${operations.join(', ')} the files of ${name} (rows of ${files.owner})${links}`]
}

/** Where a table's rows lie: a dimension's values (in their container), under a parent table, or app-wide. */
function whereRowsLie(policy: TablePolicyArtifact): string {
	const scope = policy.scope
	switch (scope.mode) {
		case 'dimension':
			return scope.container === null ? `one row per ${scope.dimension}` : `one row per ${scope.dimension}, inside its ${scope.container.dimension}`
		case 'child':
			return `child rows of ${scope.parent}`
		case 'app':
			return 'app-wide'
		case 'reference':
			return 'shared by every scope, read-only'
		case 'inbox':
			return `the inbox of ${scope.form}`
	}
}
